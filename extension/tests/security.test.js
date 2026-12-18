const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { spawnSync } = require("node:child_process");

const UrlPolicy = require("../url-policy.js");
const Scanner = require(path.join(__dirname, "..", "..", "scripts", "check-extension-hosts.js"));

const ROOT = path.join(__dirname, "..");
const REPO = path.join(ROOT, "..");
const MANIFEST_PATH = path.join(ROOT, "manifest.json");
const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
const catalogue = JSON.parse(fs.readFileSync(path.join(ROOT, "error-catalogue.json"), "utf8"));
const EXPECTED_EXTENSION_ID = "ckldmdnnfjdpaedipbnddjkgecjlihdn";

function readExtensionFile(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

// Chrome extension IDs are derived from the SHA-256 of the decoded manifest
// "key" (DER-encoded SubjectPublicKeyInfo): first 16 bytes, each nibble mapped
// from 0-9a-f to a-p.
function extensionIdFromManifestKey(keyBase64) {
  const der = Buffer.from(String(keyBase64 || ""), "base64");
  const key = crypto.createPublicKey({ key: der, format: "der", type: "spki" });
  assert.equal(key.type, "public");
  assert.equal(key.asymmetricKeyType, "rsa");
  assert.equal(key.asymmetricKeyDetails.modulusLength, 2048);
  const hash = crypto.createHash("sha256").update(der).digest();
  let id = "";
  for (let i = 0; i < 16; i += 1) {
    id += "abcdefghijklmnop"[hash[i] >> 4];
    id += "abcdefghijklmnop"[hash[i] & 15];
  }
  return id;
}

// ------------------------------------------------------------------ manifest

test("manifest keeps least-privilege permissions and host permissions", () => {
  assert.deepEqual(manifest.permissions, ["storage", "scripting"]);
  assert.deepEqual(manifest.host_permissions, [
    "https://www.youtube.com/*",
    "http://127.0.0.1:8000/*",
  ]);
  assert.equal(manifest.optional_permissions, undefined);
  assert.equal(manifest.optional_host_permissions, undefined);

  const serialized = JSON.stringify(manifest);
  assert.equal(serialized.includes("<all_urls>"), false);
  assert.equal(serialized.includes("localhost"), false);
  assert.equal(manifest.content_scripts.length, 2);
  for (const entry of manifest.content_scripts) {
    assert.deepEqual(entry.matches, ["https://www.youtube.com/*"]);
  }
  for (const entry of manifest.web_accessible_resources || []) {
    assert.deepEqual(entry.matches, ["https://www.youtube.com/*"]);
  }

  // Each declared permission must still be used by the extension source.
  const runtimeJs = ["background.js", "content.js", "popup.js"]
    .map((file) => readExtensionFile(file))
    .join("\n");
  assert.match(runtimeJs, /chrome\.storage\.(?:sync|local)\./);
  assert.match(runtimeJs, /chrome\.scripting\.executeScript\s*\(/);
});

test("manifest pins a valid RSA-2048 public key and stable extension ID", () => {
  assert.equal(typeof manifest.key, "string");
  assert.match(manifest.key, /^[A-Za-z0-9+/]+={0,2}$/);
  const der = Buffer.from(manifest.key, "base64");
  assert.ok(der.length > 200);
  // The manifest key must be public (SPKI) only, never a private key.
  assert.throws(() =>
    crypto.createPrivateKey({ key: der, format: "der", type: "spki" })
  );
  assert.equal(extensionIdFromManifestKey(manifest.key), EXPECTED_EXTENSION_ID);

  // No private-key artifact should live in the extension, scripts or repo root.
  const privateKeyMarker = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
  const rootsToCheck = [
    { dir: ROOT, skip: new Set(["tests"]) },
    { dir: path.join(REPO, "scripts"), skip: new Set() },
  ];
  function walk(dir, skip) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, new Set());
        continue;
      }
      assert.equal(/\.(?:pem|key|p12|pfx|jks)$/i.test(entry.name), false, `private key file present: ${full}`);
      if (/\.(?:js|json|html?|css|md|txt|bat|sh)$/i.test(entry.name)) {
        assert.equal(fs.readFileSync(full, "utf8").includes(privateKeyMarker), false, `private key marker present: ${full}`);
      }
    }
  }
  for (const { dir, skip } of rootsToCheck) {
    if (fs.existsSync(dir)) walk(dir, skip);
  }
  for (const name of fs.readdirSync(REPO)) {
    if (!fs.statSync(path.join(REPO, name)).isFile()) continue;
    assert.equal(/\.(?:pem|key|p12|pfx|jks)$/i.test(name), false, `private key file at repo root: ${name}`);
  }
  const docs = fs.readFileSync(path.join(REPO, "docs", "USAGE.md"), "utf8");
  assert.match(docs, /private key/i);
  assert.ok(docs.includes(EXPECTED_EXTENSION_ID));
});

// ------------------------------------------------------------------------ CSP

test("manifest extension_pages CSP is strict: no remote code, eval or inline scripts", () => {
  const csp = manifest.content_security_policy && manifest.content_security_policy.extension_pages;
  assert.equal(typeof csp, "string");
  assert.ok(csp.length > 0);

  const directives = new Map();
  for (const part of csp.split(";")) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) continue;
    directives.set(tokens[0], tokens.slice(1));
  }
  assert.deepEqual(directives.get("default-src"), ["'self'"]);
  assert.deepEqual(directives.get("script-src"), ["'self'"]);
  assert.deepEqual(directives.get("object-src"), ["'self'"]);
  assert.deepEqual(directives.get("style-src"), ["'self'"]);
  assert.deepEqual(directives.get("img-src"), ["'self'"]);
  assert.deepEqual(directives.get("font-src"), ["'self'"]);
  assert.deepEqual(directives.get("base-uri"), ["'none'"]);
  assert.deepEqual(directives.get("form-action"), ["'none'"]);
  assert.deepEqual(directives.get("connect-src"), [
    "'self'",
    "http://127.0.0.1:8000",
    "https://www.youtube.com",
  ]);

  for (const forbidden of [
    "'unsafe-inline'",
    "'unsafe-eval'",
    "'wasm-unsafe-eval'",
    "unsafe-inline",
    "unsafe-eval",
  ]) {
    assert.equal(
      csp.toLowerCase().includes(forbidden),
      false,
      `CSP must not contain ${forbidden}`
    );
  }
  const schemeWildcards = new Set(["*", "http:", "https:", "ws:", "wss:", "data:", "blob:", "filesystem:"]);
  for (const [name, tokens] of directives) {
    for (const token of tokens) {
      assert.equal(
        schemeWildcards.has(token.toLowerCase()),
        false,
        `${name} must not allow ${token}`
      );
    }
  }
});

test("popup markup has no inline scripts, inline handlers or remote assets", () => {
  const html = readExtensionFile("popup.html").replace(/<!--[\s\S]*?-->/g, " ");
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  const scripts = [];
  let match;
  while ((match = scriptRe.exec(html))) {
    const attrs = match[1];
    const body = match[2];
    assert.equal(body.trim(), "", "popup must not contain inline script bodies");
    const srcMatch = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(attrs);
    assert.ok(srcMatch, "every popup script needs a local src");
    const src = srcMatch[1].trim();
    assert.equal(/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(src), false, `remote script: ${src}`);
    assert.equal(/^data:/i.test(src), false, `data script: ${src}`);
    assert.equal(/^\/\//.test(src), false, `protocol-relative script: ${src}`);
    assert.ok(fs.existsSync(path.join(ROOT, src)), `missing local script: ${src}`);
    scripts.push(src);
  }
  assert.ok(scripts.length >= 4);
  assert.ok(scripts.includes("popup.js"));

  for (const tag of html.match(/<[^>]+>/g) || []) {
    assert.equal(/\son[a-z]+\s*=/i.test(tag), false, `inline event handler not allowed: ${tag.slice(0, 120)}`);
    assert.equal(/\sstyle\s*=/i.test(tag), false, `inline style attribute not allowed: ${tag.slice(0, 120)}`);
  }
  assert.equal(/<style\b/i.test(html), false, "inline <style> blocks are not allowed in popup.html");

  const linkTags = html.match(/<link\b[^>]*>/gi) || [];
  assert.ok(linkTags.length >= 1);
  for (const tag of linkTags) {
    const rel = /\brel\s*=\s*["']([^"']+)["']/i.exec(tag);
    const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(tag);
    assert.ok(rel && href);
    assert.equal(rel[1].toLowerCase(), "stylesheet");
    assert.equal(/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(href[1]), false, `remote stylesheet: ${href[1]}`);
    assert.ok(fs.existsSync(path.join(ROOT, href[1])), `missing local stylesheet: ${href[1]}`);
  }
});

test("popup and runtime scripts avoid dynamic code execution and remote libraries", () => {
  const scan = Scanner.scanExtension(ROOT);
  assert.equal(scan.ok, true, JSON.stringify(scan.violations));
  const jsFiles = scan.filesScanned.filter((file) => file.endsWith(".js"));
  assert.ok(jsFiles.includes("background.js"));
  assert.ok(jsFiles.includes("popup.js"));
  assert.ok(jsFiles.includes("url-policy.js"));

  const forbidden = [
    [/\beval\s*\(/, "eval()"],
    [/\bnew\s+Function\b/, "new Function"],
    [/\bdocument\.write\b/, "document.write"],
    [/\binnerHTML\s*=/, "innerHTML assignment"],
    [/\bouterHTML\s*=/, "outerHTML assignment"],
    [/\binsertAdjacentHTML\b/, "insertAdjacentHTML"],
    [/\bimport\s*\(/, "dynamic import()"],
    [/\bset(?:Timeout|Interval)\s*\(\s*["'`]/, "string timer evaluation"],
    [/\bimportScripts\s*\(\s*["'](?:[a-z]+:)?\/\//i, "remote importScripts"],
  ];
  for (const file of jsFiles) {
    const source = readExtensionFile(file);
    for (const [re, label] of forbidden) {
      assert.equal(re.test(source), false, `${file} must not use ${label}`);
    }
  }

  const css = readExtensionFile("popup.css");
  assert.equal(/@import\b/i.test(css), false, "CSS must not import remote stylesheets");
  const cssUrls = [...css.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)].map((m) => m[1].trim());
  for (const url of cssUrls) {
    assert.equal(/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(url), false, `remote CSS url: ${url}`);
    assert.equal(/^data:/i.test(url), false, `data CSS url: ${url}`);
    assert.ok(fs.existsSync(path.join(ROOT, url)), `missing bundled CSS asset: ${url}`);
  }
  assert.ok(cssUrls.includes("fonts/Vazirmatn-Variable.woff2"));
  const fontPath = path.join(ROOT, "fonts", "Vazirmatn-Variable.woff2");
  assert.ok(fs.existsSync(fontPath));
  assert.ok(fs.statSync(fontPath).size > 1000);
  assert.ok(fs.existsSync(path.join(ROOT, "fonts", "OFL.txt")));
});

// --------------------------------------------------------------- URL policy

test("isAllowedCaptionUrl accepts only HTTPS YouTube /api/timedtext URLs", () => {
  const allowed = [
    "https://www.youtube.com/api/timedtext?v=abc123&lang=en",
    "https://youtube.com/api/timedtext?v=abc123",
    "https://m.youtube.com/api/timedtext?v=abc123",
    "https://music.youtube.com/api/timedtext?v=abc123&fmt=json3",
    "https://www.youtube.com:443/api/timedtext?v=abc123",
    "https://www.youtube.com/api/timedtext/",
    "https://WWW.YOUTUBE.COM/api/timedtext?v=abc123",
    "https://www.youtube.com/api/timedtext?v=abc&pot=token&signature=sig",
  ];
  for (const url of allowed) {
    assert.equal(UrlPolicy.isAllowedCaptionUrl(url), true, `should allow ${url}`);
  }

  const denied = [
    "",
    null,
    undefined,
    123,
    "not a url",
    "http://www.youtube.com/api/timedtext?v=abc",
    "//www.youtube.com/api/timedtext?v=abc",
    "javascript:alert(1)",
    "data:text/plain,hi",
    "file:///api/timedtext",
    "https://www.youtube.com.evil.example/api/timedtext?v=abc",
    "https://evil.example/www.youtube.com/api/timedtext?v=abc",
    "https://evil-youtube.com/api/timedtext?v=abc",
    "https://notyoutube.com/api/timedtext?v=abc",
    "https://youtube.com.evil.example/api/timedtext?v=abc",
    "https://www.youtube.com./api/timedtext?v=abc",
    "https://www.youtube.com:8443/api/timedtext?v=abc",
    "https://www.youtube.com:444/api/timedtext?v=abc",
    "https://user:pass@www.youtube.com/api/timedtext?v=abc",
    "https://www.youtube.com/watch?v=abc",
    "https://www.youtube.com/api/timedtextx?v=abc",
    "https://www.youtube.com/api/timedtext/../watch?v=abc",
    "https://www.youtube.com/api/timedtext%2F..%2Fwatch?v=abc",
    "https://www.youtube.com/",
    "https://www.youtube.com/api/timedtext.evil.example?v=abc",
  ];
  for (const url of denied) {
    assert.equal(UrlPolicy.isAllowedCaptionUrl(url), false, `should deny ${String(url)}`);
  }
});

test("isAllowedBackendUrl and isAllowedBackendPath pin requests to http://127.0.0.1:8000", () => {
  const allowedBackendUrls = [
    "http://127.0.0.1:8000",
    "http://127.0.0.1:8000/",
    "http://127.0.0.1:8000/health",
    "http://127.0.0.1:8000/config",
    "http://127.0.0.1:8000/translate-cues",
    "http://127.0.0.1:8000/cache/translations/abc?target_lang=fa",
  ];
  for (const url of allowedBackendUrls) {
    assert.equal(UrlPolicy.isAllowedBackendUrl(url), true, `should allow ${url}`);
  }

  const deniedBackendUrls = [
    "",
    null,
    "not a url",
    "http://localhost:8000/health",
    "http://127.0.0.1:8001/health",
    "http://127.0.0.1/health",
    "http://127.0.0.2:8000/health",
    "http://[::1]:8000/health",
    "https://127.0.0.1:8000/health",
    "http://user:pass@127.0.0.1:8000/health",
    "http://127.0.0.1:8000.evil.example/health",
    "http://127.0.0.1:8000@evil.example/health",
    "http://evil.example/?url=http://127.0.0.1:8000/health",
    "ws://127.0.0.1:8000/socket",
    "file:///health",
  ];
  for (const url of deniedBackendUrls) {
    assert.equal(UrlPolicy.isAllowedBackendUrl(url), false, `should deny ${String(url)}`);
  }
  // A non-loopback expected origin must never be accepted.
  assert.equal(UrlPolicy.isAllowedBackendUrl("http://127.0.0.1:8000/health", "http://localhost:8000"), false);
  assert.equal(UrlPolicy.isAllowedBackendUrl("http://127.0.0.1:8000/health", "https://evil.example"), false);
  assert.equal(UrlPolicy.BACKEND_ORIGIN, "http://127.0.0.1:8000");

  const allowedPaths = [
    "/",
    "/health",
    "/config",
    "/translate-cues",
    "/generate-subtitles",
    "/jobs/abc",
    "/cache/translations/abc?target_lang=fa",
  ];
  for (const p of allowedPaths) {
    assert.equal(UrlPolicy.isAllowedBackendPath(p), true, `should allow path ${p}`);
  }

  const deniedPaths = [
    "",
    null,
    undefined,
    123,
    "health",
    "//evil.example/health",
    "///evil.example/health",
    "http://evil.example/health",
    "https://evil.example/health",
    "/\\evil.example/health",
    "/health\\..\\x",
    "/health\nHost: evil.example",
    "/health\r\nX: y",
    "../health",
    "/../health",
  ];
  for (const p of deniedPaths) {
    assert.equal(UrlPolicy.isAllowedBackendPath(p), false, `should deny path ${String(p)}`);
  }
});

test("isYoutubeHost only accepts youtube.com and its subdomains", () => {
  for (const host of ["youtube.com", "www.youtube.com", "m.youtube.com", "a.b.youtube.com", "WWW.YOUTUBE.COM"]) {
    assert.equal(UrlPolicy.isYoutubeHost(host), true, `should allow host ${host}`);
  }
  for (const host of [
    "",
    null,
    "evil.example",
    "youtube.com.evil.example",
    "evilyoutube.com",
    "notyoutube.com",
    "youtube.com.",
    ".youtube.com",
    "www.youtube.com ",
    "www.youtube.com\t",
  ]) {
    assert.equal(UrlPolicy.isYoutubeHost(host), false, `should deny host ${String(host)}`);
  }
});

// ------------------------------------------------------ background allowlist

function createMockResponse(body, { ok = true, status = 200 } = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    ok,
    status,
    headers: { get: () => null },
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

function loadBackground(fetchImpl, options = {}) {
  const calls = [];
  const listeners = [];
  const localData = { ...(options.localStorage || {}) };
  const sandbox = {
    console,
    URL,
    URLSearchParams,
    AbortController,
    setTimeout,
    clearTimeout,
    fetch: async (url, init) => {
      const href = String(url);
      calls.push({ url: href, init });
      if (fetchImpl) return fetchImpl(href, init);
      if (href.startsWith("chrome-extension://")) {
        return createMockResponse(catalogue);
      }
      if (href.includes("/api/timedtext")) {
        return createMockResponse("1\n00:00:00,000 --> 00:00:01,000\nhello", { ok: true, status: 200 });
      }
      return createMockResponse({ ok: true });
    },
    chrome: {
      runtime: {
        id: EXPECTED_EXTENSION_ID,
        getURL: (rel) => `chrome-extension://${EXPECTED_EXTENSION_ID}/${rel}`,
        onMessage: { addListener: (fn) => listeners.push(fn) },
      },
      scripting: { executeScript: async () => [{ result: null }] },
      storage: {
        local: {
          get: async (keys) => {
            if (typeof keys === "string") {
              return Object.prototype.hasOwnProperty.call(localData, keys) ? { [keys]: localData[keys] } : {};
            }
            if (Array.isArray(keys)) {
              const out = {};
              for (const key of keys) {
                if (Object.prototype.hasOwnProperty.call(localData, key)) out[key] = localData[key];
              }
              return out;
            }
            return { ...localData };
          },
          set: async (values) => {
            Object.assign(localData, values);
          },
          remove: async (key) => {
            delete localData[key];
          },
        },
        sync: { get: async () => ({}), set: async () => {} },
      },
    },
  };
  const context = vm.createContext(sandbox);
  sandbox.importScripts = (...files) => {
    for (const file of files) {
      assert.ok(!path.isAbsolute(file) && !file.includes(".."), `non-local import: ${file}`);
      const full = path.join(ROOT, file);
      assert.ok(fs.existsSync(full), `missing imported script: ${file}`);
      vm.runInContext(fs.readFileSync(full, "utf8"), context, { filename: file });
    }
  };
  vm.runInContext(readExtensionFile("background.js"), context, { filename: "background.js" });
  assert.equal(listeners.length, 1);

  const contentSender = () => ({
    id: EXPECTED_EXTENSION_ID,
    tab: { id: 1, url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" },
    url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    frameId: 0,
  });

  function send(message, sender = contentSender()) {
    return new Promise((resolve, reject) => {
      const keepOpen = listeners[0](message, sender, resolve);
      assert.equal(keepOpen, true);
      setTimeout(() => reject(new Error("background response timed out")), 2000).unref?.();
    });
  }

  return {
    send,
    calls,
    networkCalls: () => calls.filter((call) => /^https?:\/\//i.test(call.url)),
    context,
  };
}

test("url-policy.js is loaded by background and guards backend/caption requests", async () => {
  const backgroundSource = readExtensionFile("background.js");
  assert.match(backgroundSource, /importScripts\("url-policy\.js"/);
  assert.match(backgroundSource, /UrlPolicy\.isAllowedBackendRequest\(/);
  assert.match(backgroundSource, /function isAllowedCaptionUrl\(raw\)\s*\{\s*return UrlPolicy\.isAllowedCaptionUrl\(raw\);/);
  assert.match(backgroundSource, /if \(!isAllowedCaptionUrl\(url\)\) return apiError\("bad_request"/);

  const bg = loadBackground();
  // Rejected API paths never reach fetch().
  for (const badPath of ["//evil.example/x", "http://evil.example/x", "/x\\..\\y", "health", "/ok\nheader: x"]) {
    const res = await bg.send({ type: "api", method: "GET", path: badPath });
    assert.equal(res.ok, false);
    assert.equal(res.code, "bad_request");
  }
  assert.equal(bg.networkCalls().length, 0);

  const okRes = await bg.send({ type: "api", method: "GET", path: "/health" });
  assert.equal(okRes.ok, true);
  assert.deepEqual(bg.networkCalls().map((call) => call.url), ["http://127.0.0.1:8000/health"]);

  // Rejected caption targets never reach fetch().
  for (const badUrl of [
    "http://www.youtube.com/api/timedtext?v=1",
    "https://www.youtube.com.evil.example/api/timedtext?v=1",
    "https://www.youtube.com/watch?v=1",
    "https://evil.example/api/timedtext?v=1",
    "",
    null,
  ]) {
    const res = await bg.send({ type: "fetchCaptionTrack", url: badUrl });
    assert.equal(res.ok, false);
    assert.equal(res.code, "bad_request", `caption URL should be rejected: ${String(badUrl)}`);
  }
  assert.equal(bg.networkCalls().length, 1);

  const captionUrl = "https://www.youtube.com/api/timedtext?v=abc&lang=en";
  const caption = await bg.send({ type: "fetchCaptionTrack", url: captionUrl });
  assert.equal(caption.ok, true);
  assert.ok(caption.text.includes("hello"));
  const captionCall = bg.networkCalls().at(-1);
  assert.equal(captionCall.url, captionUrl);
  assert.equal(captionCall.init.credentials, "include");
});

// --------------------------------------------------------- pairing token relay

test("background adds Authorization only to protected backend requests", async () => {
  const token = "pairing-token-background-test-123456";
  const bg = loadBackground(null, { localStorage: { pairingToken: token } });

  const health = await bg.send({ type: "api", method: "GET", path: "/health" });
  assert.equal(health.ok, true);
  const healthCall = bg.networkCalls().at(-1);
  assert.equal(healthCall.url, "http://127.0.0.1:8000/health");
  assert.equal(healthCall.init.headers.Authorization, undefined);

  const status = await bg.send({ type: "api", method: "GET", path: "/status" });
  assert.equal(status.ok, true);
  const statusCall = bg.networkCalls().at(-1);
  assert.equal(statusCall.url, "http://127.0.0.1:8000/status");
  assert.equal(statusCall.init.headers.Authorization, `Bearer ${token}`);
  assert.equal(statusCall.init.headers["Content-Type"], undefined);

  const post = await bg.send({
    type: "api",
    method: "POST",
    path: "/translate-cues",
    body: { video_id: "dQw4w9WgXcQ", target_lang: "fa", cues: [] },
  });
  assert.equal(post.ok, true);
  const postCall = bg.networkCalls().at(-1);
  assert.equal(postCall.url, "http://127.0.0.1:8000/translate-cues");
  assert.equal(postCall.init.headers.Authorization, `Bearer ${token}`);
  assert.equal(postCall.init.headers["Content-Type"], "application/json");

  const captionUrl = "https://www.youtube.com/api/timedtext?v=abc&lang=en";
  const caption = await bg.send({ type: "fetchCaptionTrack", url: captionUrl });
  assert.equal(caption.ok, true);
  const captionCall = bg.networkCalls().at(-1);
  assert.equal(captionCall.url, captionUrl);
  assert.equal(captionCall.init.headers, undefined);
  for (const call of bg.networkCalls()) {
    if (call.url !== "http://127.0.0.1:8000/status" && call.url !== "http://127.0.0.1:8000/translate-cues") {
      assert.equal(call.init && call.init.headers && call.init.headers.Authorization, undefined, call.url);
    }
  }
  assert.equal(bg.networkCalls().some((call) => call.url.includes(token)), false);
});

test("background reports pairing_required locally when no token is stored", async () => {
  const bg = loadBackground();
  const res = await bg.send({ type: "api", method: "GET", path: "/status" });
  assert.equal(res.ok, false);
  assert.equal(res.code, "pairing_required");
  assert.equal(res.status, 401);
  assert.match(res.message, /not paired/i);
  assert.equal(bg.networkCalls().length, 0);
});

test("background rejects malformed tokens locally without calling fetch", async () => {
  for (const badToken of [
    "line1\r\nline2",
    "line1\nline2",
    "with space",
    "tab\there",
    "null\u0000byte",
    "   ",
  ]) {
    const bg = loadBackground(null, { localStorage: { pairingToken: badToken } });
    const res = await bg.send({ type: "api", method: "GET", path: "/status" });
    assert.equal(res.ok, false, JSON.stringify(badToken));
    assert.equal(res.code, "pairing_invalid", JSON.stringify(badToken));
    assert.equal(res.status, 403, JSON.stringify(badToken));
    assert.equal(bg.networkCalls().length, 0, JSON.stringify(badToken));
  }
});

test("background passes backend pairing errors through the shared catalogue", async () => {
  const token = "wrong-but-valid-shaped-token";
  const bg = loadBackground(
    (href) => {
      if (href.startsWith("chrome-extension://")) {
        return createMockResponse(catalogue);
      }
      return createMockResponse(
        {
          detail: {
            code: "pairing_invalid",
            message: "The pairing token was rejected by the local backend.",
          },
        },
        { ok: false, status: 403 }
      );
    },
    { localStorage: { pairingToken: token } }
  );
  const res = await bg.send({ type: "api", method: "GET", path: "/config" });
  assert.equal(res.ok, false);
  assert.equal(res.code, "pairing_invalid");
  assert.equal(res.status, 403);
  assert.equal(res.message, "The pairing token was rejected by the local backend.");
});

// ---------------------------------------------------- network target scanner

test("extension source passes the network allowlist scanner", () => {
  const result = Scanner.scanExtension(ROOT);
  assert.equal(result.ok, true, JSON.stringify(result.violations));
  assert.ok(result.filesScanned.includes("manifest.json"));
  assert.ok(result.filesScanned.includes("background.js"));
  assert.ok(result.filesScanned.includes("url-policy.js"));
  assert.ok(result.filesScanned.includes("popup.html"));
  assert.ok(result.calls.length >= 5);
  // Regression: string literals after regexes containing quotes are still found.
  assert.ok(
    result.urls.some((entry) => entry.file === "error-handling.js" && entry.url === "http://127.0.0.1:8000"),
    JSON.stringify(result.urls)
  );
  for (const entry of result.urls) {
    assert.equal(Scanner.isAllowedRuntimeUrl(entry.url), true, entry.url);
    assert.match(entry.url, /^(?:http:\/\/127\.0\.0\.1:8000|https:\/\/[^/]*youtube\.com\/api\/timedtext)/);
  }
});

test("scanner CLI exits 0 and reports the audited extension", () => {
  const scriptPath = path.join(REPO, "scripts", "check-extension-hosts.js");
  const run = spawnSync(process.execPath, [scriptPath], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  assert.match(run.stdout, /Extension network audit OK:/);
  assert.match(run.stdout, /5 network calls/);
  assert.match(run.stdout, /4 URL literals/);
});

test("scanSource accepts allowlisted backend, timedtext, extension and guarded targets", () => {
  const allowedSnippets = [
    'fetch("http://127.0.0.1:8000/health");',
    'fetch("http://127.0.0.1:8000/config?x=1", { cache: "no-store" });',
    'fetch("https://www.youtube.com/api/timedtext?v=abc");',
    'const BACKEND = "http://127.0.0.1:8000";\nfetch(BACKEND + "/health");',
    'const url = chrome.runtime.getURL("error-catalogue.json");\nfetch(url);',
    'async function f(url) {\n  if (!isAllowedCaptionUrl(url)) return;\n  await fetch(url);\n}',
    'async function f(url) {\n  if (!UrlPolicy.isAllowedCaptionUrl(url)) return;\n  await fetch(url);\n}',
    'const xhr = new XMLHttpRequest();\nxhr.open("GET", "http://127.0.0.1:8000/health");',
    'const xhr = new XMLHttpRequest();\nxhr.open("POST", "https://www.youtube.com/api/timedtext?v=1");',
    'importScripts("url-policy.js", "error-handling.js");',
    '// fetch("https://evil.example/ignored-comment");\nfetch("http://127.0.0.1:8000/health");',
    '/* new WebSocket("wss://evil.example/ignored-comment"); */\nfetch("http://127.0.0.1:8000/health");',
    "const re = /\"[^\"]+\"/; fetch(\"http://127.0.0.1:8000/health\");",
  ];
  for (const source of allowedSnippets) {
    const result = Scanner.scanSource(source, "fixture.js");
    assert.deepEqual(result.violations, [], `unexpected violation for: ${source}\n${JSON.stringify(result.violations)}`);
  }
});

test("scanSource rejects unknown hosts and unverified network targets", () => {
  const rejectedSnippets = [
    ['fetch("https://evil.example/steal");', "fetch"],
    ['fetch("http://localhost:8000/health");', "fetch"],
    ['fetch("http://127.0.0.1:8001/health");', "fetch"],
    ['fetch("https://www.youtube.com.evil.example/api/timedtext?v=1");', "fetch"],
    ['fetch("https://www.youtube.com/watch?v=1");', "fetch"],
    ['fetch("https://evil.example/" + path);', "fetch"],
    ["fetch(`https://evil.example/${path}`);", "fetch"],
    ['const API = "https://evil.example";\nfetch(API);', "fetch"],
    ['fetch(target);', "unverified"],
    ['const target = getUrl();\nfetch(target);', "unverified"],
    ['fetch("/relative/path");', "relative"],
    ['await fetch(url);\nif (!isAllowedCaptionUrl(url)) return;', "guard-after"],
    ['new WebSocket("wss://evil.example/socket");', "websocket"],
    ['new WebSocket("ws://127.0.0.1:8000/socket");', "websocket"],
    ['new EventSource("https://evil.example/events");', "eventsource"],
    ['navigator.sendBeacon("https://evil.example/beacon", data);', "sendBeacon"],
    ['new Request("https://evil.example/request");', "request"],
    [
      'const xhr = new XMLHttpRequest();\nxhr.open("GET", "https://evil.example/xhr");',
      "xhr",
    ],
    [
      'const xhr = new XMLHttpRequest();\nxhr.open("POST", "http://localhost:8000/xhr");',
      "xhr",
    ],
    ['const re = /"[^"]+"/;\nfetch("https://evil.example/after-regex");', "after-regex"],
    ['const tpl = `https://www.youtube.com/api/timedtext?v=${id}`;\nfetch(tpl);', "template"],
    ['importScripts("https://evil.example/lib.js");', "importScripts-remote"],
    ['importScripts("../outside.js");', "importScripts-traversal"],
    ['importScripts("/absolute.js");', "importScripts-absolute"],
    ['const u = "https://evil.example/const";', "url-literal"],
  ];
  for (const [source, label] of rejectedSnippets) {
    const result = Scanner.scanSource(source, "fixture.js");
    assert.ok(result.violations.length > 0, `expected a violation (${label}) for: ${source}`);
  }

  // URL literal in a string not used by a sink is still flagged.
  const literalOnly = Scanner.scanSource('const base = "https://evil.example";', "fixture.js");
  assert.equal(literalOnly.violations.length, 1);
  assert.equal(literalOnly.violations[0].type, "url-literal");

  // IndexedDB factory.open(name, version) must not be mistaken for XHR.
  const idb = Scanner.scanSource('const db = factory.open("ytst-translation-cache", 1);', "fixture.js");
  assert.deepEqual(idb.violations, []);
});

test("scanManifest rejects <all_urls>, localhost and other unknown host patterns", () => {
  assert.deepEqual(Scanner.scanManifest(manifest, "manifest.json"), []);

  const bad = Scanner.scanManifest(
    {
      host_permissions: ["<all_urls>"],
      optional_host_permissions: ["https://evil.example/*"],
      content_scripts: [{ matches: ["http://localhost:8000/*", "https://www.youtube.com/*"] }],
      web_accessible_resources: [{ matches: ["*://*/*"] }],
    },
    "bad.json"
  );
  const targets = bad.map((v) => v.target);
  assert.ok(targets.includes("<all_urls>"));
  assert.ok(targets.includes("https://evil.example/*"));
  assert.ok(targets.includes("http://localhost:8000/*"));
  assert.ok(targets.includes("*://*/*"));
  assert.equal(bad.every((v) => v.type === "manifest-host"), true);

  assert.equal(Scanner.isAllowedHostPattern("https://www.youtube.com/*"), true);
  assert.equal(Scanner.isAllowedHostPattern("http://127.0.0.1:8000/*"), true);
  assert.equal(Scanner.isAllowedHostPattern("http://localhost:8000/*"), false);
  assert.equal(Scanner.isAllowedHostPattern("https://www.youtube.com.evil.example/*"), false);
  assert.equal(Scanner.isAllowedHostPattern("<all_urls>"), false);
});

test("scanner detects inline scripts, remote scripts and inline handlers in HTML", () => {
  const inline = Scanner.scanSource("fetch(\"http://127.0.0.1:8000/health\");", "fixture.js");
  assert.equal(inline.violations.length, 0);

  const scanHtml = (html) => {
    const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "ytst-scan-"));
    try {
      fs.writeFileSync(path.join(dir, "popup.html"), html);
      return Scanner.scanExtension(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  const result = scanHtml(
    [
      "<html><head><script src=\"https://cdn.example/lib.js\"></script></head>",
      "<body><script>alert(1)</script>",
      "<button onclick=\"alert(1)\">x</button>",
      "<img src=\"https://evil.example/pixel.png\">",
      "</body></html>",
    ].join("\n")
  );
  const types = new Set(result.violations.map((v) => v.type));
  assert.ok(types.has("remote-script"));
  assert.ok(types.has("inline-script"));
  assert.ok(types.has("inline-handler"));
  assert.ok(result.violations.some((v) => v.type === "url-literal" && v.target.includes("evil.example")));

  const clean = scanHtml('<!doctype html><script src="popup.js"></script>');
  assert.deepEqual(clean.violations, []);
});
