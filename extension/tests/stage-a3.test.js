const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const UrlPolicy = require("../url-policy.js");
const { POPUP_STRINGS, translatePopup } = require("../popup-i18n.js");

const ROOT = path.join(__dirname, "..");
const REPO = path.join(ROOT, "..");
const EXPECTED_EXTENSION_ID = "ckldmdnnfjdpaedipbnddjkgecjlihdn";
const catalogue = JSON.parse(fs.readFileSync(path.join(ROOT, "error-catalogue.json"), "utf8"));

function readExtensionFile(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

// ---------------------------------------------------------------- URL policy

test("url-policy exposes an exact method+route backend allowlist and body limit", () => {
  assert.equal(typeof UrlPolicy.isAllowedBackendRequest, "function");
  const allowed = [
    ["GET", "/health"],
    ["GET", "/status"],
    ["GET", "/config"],
    ["POST", "/translate-cues"],
    ["POST", "/generate-subtitles"],
    ["GET", "/generate-subtitles/abc123"],
    ["GET", "/generated-subtitles/dQw4w9WgXcQ"],
    ["POST", "/cache/clear"],
  ];
  for (const [method, p] of allowed) {
    assert.equal(UrlPolicy.isAllowedBackendRequest(method, p), true, `should allow ${method} ${p}`);
  }
  const denied = [
    ["GET", "/translate-cues"],
    ["POST", "/health"],
    ["POST", "/status"],
    ["POST", "/config"],
    ["GET", "/cache/clear"],
    ["DELETE", "/cache/translations/dQw4w9WgXcQ"],
    ["GET", "/jobs/abc"],
    ["POST", "/jobs/abc"],
    ["GET", "/generate-subtitles"],
    ["GET", "/generate-subtitles/"],
    ["GET", "/generate-subtitles/a/b"],
    ["GET", "/generated-subtitles/"],
    ["GET", "/generated-subtitles/a/b"],
    ["GET", "/status?x=1"],
    ["GET", "/status#frag"],
    ["GET", "//evil.example/status"],
    ["GET", "/status/../status"],
    ["get", "/status"],
    [null, "/status"],
    ["GET", 123],
  ];
  for (const [method, p] of denied) {
    assert.equal(UrlPolicy.isAllowedBackendRequest(method, p), false, `should deny ${String(method)} ${String(p)}`);
  }
  assert.equal(Number.isInteger(UrlPolicy.MAX_BACKEND_BODY_BYTES), true);
  assert.ok(UrlPolicy.MAX_BACKEND_BODY_BYTES > 0 && UrlPolicy.MAX_BACKEND_BODY_BYTES <= 2 * 1024 * 1024);
});

test("url-policy validates YouTube origins, senders, channels and timedtext entries", () => {
  assert.equal(UrlPolicy.isAllowedYouTubeOrigin("https://www.youtube.com"), true);
  for (const origin of [
    "http://www.youtube.com",
    "https://youtube.com",
    "https://m.youtube.com",
    "https://www.youtube.com.evil.example",
    "https://evil.example",
    "",
    null,
  ]) {
    assert.equal(UrlPolicy.isAllowedYouTubeOrigin(origin), false, `should deny origin ${String(origin)}`);
  }

  const goodContentSender = {
    id: EXPECTED_EXTENSION_ID,
    tab: { id: 1, url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" },
    url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    frameId: 0,
  };
  assert.equal(UrlPolicy.isAllowedContentScriptSender(goodContentSender, EXPECTED_EXTENSION_ID), true);
  for (const bad of [
    null,
    {},
    { ...goodContentSender, id: "other" },
    { ...goodContentSender, frameId: 1 },
    { ...goodContentSender, frameId: undefined },
    { ...goodContentSender, tab: { id: 1, url: "https://evil.example/" } },
    { ...goodContentSender, url: "https://evil.example/watch?v=dQw4w9WgXcQ" },
    { ...goodContentSender, url: "https://www.youtube.com.evil.example/watch" },
  ]) {
    assert.equal(UrlPolicy.isAllowedContentScriptSender(bad, EXPECTED_EXTENSION_ID), false, JSON.stringify(bad));
  }

  const goodExtensionSender = {
    id: EXPECTED_EXTENSION_ID,
    url: `chrome-extension://${EXPECTED_EXTENSION_ID}/popup.html`,
  };
  assert.equal(UrlPolicy.isAllowedExtensionPageSender(goodExtensionSender, EXPECTED_EXTENSION_ID), true);
  for (const bad of [
    null,
    {},
    { ...goodExtensionSender, id: "other" },
    { ...goodExtensionSender, url: `chrome-extension://other/popup.html` },
    { ...goodExtensionSender, url: "https://www.youtube.com/popup.html" },
    { ...goodExtensionSender, tab: { id: 1, url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" } },
  ]) {
    assert.equal(UrlPolicy.isAllowedExtensionPageSender(bad, EXPECTED_EXTENSION_ID), false, JSON.stringify(bad));
  }

  assert.equal(typeof UrlPolicy.isValidHookChannel, "function");
  const goodChannel = "A".repeat(32);
  assert.equal(UrlPolicy.isValidHookChannel(goodChannel), true);
  for (const bad of ["", "short", "A".repeat(129), "has space".repeat(5), "bad/slash".repeat(5), null, 42]) {
    assert.equal(UrlPolicy.isValidHookChannel(bad), false, String(bad));
  }

  assert.equal(typeof UrlPolicy.sanitizeCaptionUrl, "function");
  assert.equal(typeof UrlPolicy.isAllowedTimedtextForVideo, "function");
  assert.equal(typeof UrlPolicy.normalizeCapturedEntry, "function");
  assert.equal(typeof UrlPolicy.utf8ByteLength, "function");

  const signed = "https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en&kind=asr&pot=SECRET_POT&signature=SECRET_SIG&lsig=SECRET_LSIG&n=SECRET_N&expire=999&extra=EVIL";
  const sanitized = UrlPolicy.sanitizeCaptionUrl(signed);
  const sanitizedUrl = new URL(sanitized);
  assert.equal(sanitizedUrl.origin, "https://www.youtube.com");
  assert.equal(sanitizedUrl.pathname, "/api/timedtext");
  assert.equal(sanitizedUrl.searchParams.get("v"), "dQw4w9WgXcQ");
  assert.equal(sanitizedUrl.searchParams.get("lang"), "en");
  assert.equal(sanitizedUrl.searchParams.get("kind"), "asr");
  for (const secret of ["SECRET_POT", "SECRET_SIG", "SECRET_LSIG", "SECRET_N", "999", "EVIL"]) {
    assert.equal(sanitized.includes(secret), false, `sanitized URL leaked ${secret}`);
  }
  assert.equal(UrlPolicy.sanitizeCaptionUrl("https://evil.example/api/timedtext?v=dQw4w9WgXcQ"), "");
  assert.equal(UrlPolicy.sanitizeCaptionUrl("http://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ"), "");

  assert.equal(UrlPolicy.isAllowedTimedtextForVideo(signed, "dQw4w9WgXcQ"), true);
  assert.equal(UrlPolicy.isAllowedTimedtextForVideo(signed, "otherVideo1"), false);
  assert.equal(UrlPolicy.isAllowedTimedtextForVideo("https://www.youtube.com/api/timedtext?lang=en", "dQw4w9WgXcQ"), false);
  assert.equal(UrlPolicy.isAllowedTimedtextForVideo(signed, ""), false);
  assert.equal(UrlPolicy.isAllowedTimedtextForVideo("https://evil.example/api/timedtext?v=dQw4w9WgXcQ", "dQw4w9WgXcQ"), false);

  const entryText = "1\n00:00:00,000 --> 00:00:01,000\nhi";
  const normalized = UrlPolicy.normalizeCapturedEntry(
    { url: signed, text: entryText, status: 200, at: 123 },
    { videoId: "dQw4w9WgXcQ" }
  );
  assert.ok(normalized);
  assert.equal(normalized.url, sanitized);
  assert.equal(normalized.text, entryText);
  assert.equal(normalized.status, 200);
  assert.equal(normalized.at, 123);
  assert.equal(normalized.bytes, UrlPolicy.utf8ByteLength(entryText));
  for (const bad of [
    null,
    {},
    { url: signed, text: "", status: 200 },
    { url: signed, text: 123, status: 200 },
    { url: signed, text: entryText, status: 500 },
    { url: "https://evil.example/api/timedtext?v=dQw4w9WgXcQ", text: entryText, status: 200 },
    { url: "https://www.youtube.com/api/timedtext?v=otherVideo1&lang=en", text: entryText, status: 200 },
    { url: "https://www.youtube.com/api/timedtext?lang=en", text: entryText, status: 200 },
  ]) {
    assert.equal(
      UrlPolicy.normalizeCapturedEntry(bad, { videoId: "dQw4w9WgXcQ" }),
      null,
      JSON.stringify(bad)
    );
  }
  assert.equal(
    UrlPolicy.normalizeCapturedEntry(
      { url: signed, text: "12345678901", status: 200 },
      { videoId: "dQw4w9WgXcQ", maxTextBytes: 10 }
    ),
    null
  );
  assert.equal(UrlPolicy.normalizeCapturedEntry({ url: signed, text: entryText, status: 200 }, { videoId: "" }), null);
  assert.equal(UrlPolicy.utf8ByteLength("a"), 1);
  assert.equal(UrlPolicy.utf8ByteLength("é"), 2);
  assert.equal(UrlPolicy.utf8ByteLength("😀"), 4);
  assert.ok(UrlPolicy.MAX_CAPTURED_TOTAL_BYTES >= 2 * 1024 * 1024 && UrlPolicy.MAX_CAPTURED_TOTAL_BYTES <= 4 * 1024 * 1024);
  assert.ok(UrlPolicy.MAX_CAPTURED_TEXT_BYTES <= UrlPolicy.MAX_CAPTURED_TOTAL_BYTES);
  assert.ok(UrlPolicy.MAX_CAPTURED_TRACKS > 0 && UrlPolicy.MAX_CAPTURED_TRACKS <= 12);
});

// ------------------------------------------------------- background harness

function createMockResponse(body, { ok = true, status = 200, headers = {} } = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const lower = {};
  for (const [key, value] of Object.entries(headers)) lower[String(key).toLowerCase()] = String(value);
  return {
    ok,
    status,
    headers: {
      get: (name) => {
        const key = String(name).toLowerCase();
        return Object.prototype.hasOwnProperty.call(lower, key) ? lower[key] : null;
      },
    },
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

function loadBackground(options = {}) {
  const calls = [];
  const listeners = [];
  const localData = { ...(options.localStorage || {}) };
  const cacheCalls = { get: 0, put: 0, clear: 0 };
  const cacheStub = {
    CACHE_VERSION: 2,
    cacheGet: async (...args) => {
      cacheCalls.get += 1;
      return options.cacheGet ? options.cacheGet(...args) : null;
    },
    cachePut: async (...args) => {
      cacheCalls.put += 1;
      return options.cachePut ? options.cachePut(...args) : { stored: true, key: "k", evicted: [] };
    },
    cacheClear: async () => {
      cacheCalls.clear += 1;
      return options.cacheClear ? options.cacheClear() : 3;
    },
  };
  const sandbox = {
    console: { info() {}, warn() {}, error() {}, log() {} },
    URL,
    URLSearchParams,
    AbortController,
    setTimeout,
    clearTimeout,
    __cacheStub: cacheStub,
    fetch: async (url, init) => {
      const href = String(url);
      calls.push({ url: href, init });
      if (href.startsWith("chrome-extension://")) return createMockResponse(catalogue);
      if (options.fetchImpl) return options.fetchImpl(href, init);
      if (href.includes("/api/timedtext")) {
        return createMockResponse("1\n00:00:00,000 --> 00:00:01,000\nhello", { ok: true, status: 200 });
      }
      if (href === "http://127.0.0.1:8000/cache/clear") {
        return createMockResponse({
          ok: true,
          scope: "backend",
          cleared: { translations: 2, transcripts: 1, chunks: 3 },
          total: 6,
        });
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
      if (file === "translation-cache.js" && options.useCacheStub) {
        vm.runInContext("globalThis.YTSTTranslationCache = globalThis.__cacheStub;", context, { filename: file });
        continue;
      }
      vm.runInContext(fs.readFileSync(full, "utf8"), context, { filename: file });
    }
  };
  vm.runInContext(readExtensionFile("background.js"), context, { filename: "background.js" });
  assert.equal(listeners.length, 1);

  const contentSender = () => ({
    id: EXPECTED_EXTENSION_ID,
    tab: { id: 7, url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" },
    url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    frameId: 0,
  });
  const extensionSender = () => ({
    id: EXPECTED_EXTENSION_ID,
    url: `chrome-extension://${EXPECTED_EXTENSION_ID}/popup.html`,
  });

  function send(message, sender) {
    return new Promise((resolve, reject) => {
      const keepOpen = listeners[0](message, sender === undefined ? contentSender() : sender, resolve);
      assert.equal(keepOpen, true);
      setTimeout(() => reject(new Error("background response timed out")), 3000).unref?.();
    });
  }

  return {
    send,
    calls,
    cacheCalls: () => cacheCalls,
    contentSender,
    extensionSender,
    networkCalls: () => calls.filter((call) => /^https?:\/\//i.test(call.url)),
  };
}

test("background validates sender id, YouTube tab/frame and extension page shape", async () => {
  const bg = loadBackground();
  const authorised = bg.contentSender();
  const badSenders = [
    {},
    null,
    { id: "wrong", tab: { id: 1, url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" }, url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", frameId: 0 },
    { ...authorised, frameId: 1 },
    { ...authorised, frameId: undefined },
    { ...authorised, tab: { id: 1, url: "https://evil.example/watch?v=dQw4w9WgXcQ" } },
    { ...authorised, url: "https://evil.example/watch?v=dQw4w9WgXcQ" },
    { ...authorised, url: "https://www.youtube.com.evil.example/watch?v=dQw4w9WgXcQ" },
    { ...authorised, tab: { id: "1", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" } },
    { id: EXPECTED_EXTENSION_ID, url: "https://www.youtube.com/popup.html" },
    { id: EXPECTED_EXTENSION_ID, url: "chrome-extension://otherid/popup.html" },
    { id: EXPECTED_EXTENSION_ID, url: `chrome-extension://${EXPECTED_EXTENSION_ID}/popup.html`, tab: authorised.tab },
  ];
  for (const sender of badSenders) {
    const res = await bg.send({ type: "api", method: "GET", path: "/health" }, sender);
    assert.equal(res.ok, false, JSON.stringify(sender));
    assert.equal(res.code, "bad_request", JSON.stringify(sender));
  }
  assert.equal(bg.networkCalls().length, 0);
  const ok = await bg.send({ type: "api", method: "GET", path: "/health" });
  assert.equal(ok.ok, true);
  assert.equal(bg.networkCalls().length, 1);
});

test("background enforces message types, exact backend routes, body limits and payload schemas", async () => {
  const bg = loadBackground({ localStorage: { pairingToken: "pairing-token-a3-123456" }, useCacheStub: true });
  const contentSender = bg.contentSender();
  const extensionSender = bg.extensionSender();

  for (const message of [
    null,
    42,
    [],
    "api",
    {},
    { type: "unknown" },
    { type: "api", method: "DELETE", path: "/status" },
    { type: "api", method: "GET", path: "/jobs/abc" },
    { type: "api", method: "GET", path: "/cache/translations/dQw4w9WgXcQ" },
    { type: "api", method: "POST", path: "/cache/clear" },
    { type: "api", method: "POST", path: "/health" },
    { type: "api", method: "GET", path: "/translate-cues" },
    { type: "api", method: "GET", path: "/generate-subtitles" },
    { type: "api", method: "GET", path: "/generate-subtitles/a/b" },
    { type: "api", method: "GET", path: "/generated-subtitles/" },
    { type: "api", method: "GET", path: "/status?x=1" },
    { type: "api", method: "POST", path: "/translate-cues", body: [] },
    { type: "api", method: "POST", path: "/translate-cues", body: "nope" },
    { type: "api", method: "POST", path: "/translate-cues", body: null },
    { type: "api", method: "GET", path: "/status", body: { x: 1 } },
  ]) {
    const res = await bg.send(message, contentSender);
    assert.equal(res.ok, false, JSON.stringify(message));
    assert.equal(res.code, "bad_request", JSON.stringify(message));
  }

  const tooBig = await bg.send(
    {
      type: "api",
      method: "POST",
      path: "/translate-cues",
      body: {
        video_id: "dQw4w9WgXcQ",
        target_lang: "fa",
        cues: [{ id: 1, start: 0, end: 1, text: "x".repeat(UrlPolicy.MAX_BACKEND_BODY_BYTES) }],
      },
    },
    contentSender
  );
  assert.equal(tooBig.ok, false);
  assert.equal(tooBig.code, "request_too_large");
  assert.equal(tooBig.status, 413);
  assert.equal(bg.networkCalls().length, 0);

  for (const message of [
    { type: "playerResponse" },
    { type: "cacheGet", videoId: "dQw4w9WgXcQ", targetLang: "fa" },
    { type: "cachePut", videoId: "dQw4w9WgXcQ", targetLang: "fa", cues: [] },
    { type: "fetchCaptionTrack", url: "https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en" },
    { type: "api", method: "POST", path: "/translate-cues", body: { video_id: "dQw4w9WgXcQ", target_lang: "fa", cues: [] } },
  ]) {
    const res = await bg.send(message, extensionSender);
    assert.equal(res.ok, false, JSON.stringify(message));
    assert.equal(res.code, "bad_request", JSON.stringify(message));
  }
  const contentClear = await bg.send({ type: "cacheClear" }, contentSender);
  assert.equal(contentClear.ok, false);
  assert.equal(contentClear.code, "bad_request");
  assert.equal(bg.networkCalls().length, 0);

  const validRoutes = [
    { message: { type: "api", method: "GET", path: "/status" }, url: "http://127.0.0.1:8000/status" },
    { message: { type: "api", method: "GET", path: "/config" }, url: "http://127.0.0.1:8000/config" },
    {
      message: { type: "api", method: "POST", path: "/translate-cues", body: { video_id: "dQw4w9WgXcQ", target_lang: "fa", cues: [] } },
      url: "http://127.0.0.1:8000/translate-cues",
    },
    {
      message: { type: "api", method: "POST", path: "/generate-subtitles", body: { video_id: "dQw4w9WgXcQ", target_lang: "fa" } },
      url: "http://127.0.0.1:8000/generate-subtitles",
    },
    { message: { type: "api", method: "GET", path: "/generate-subtitles/abc123" }, url: "http://127.0.0.1:8000/generate-subtitles/abc123" },
    {
      message: { type: "api", method: "GET", path: "/generated-subtitles/dQw4w9WgXcQ" },
      url: "http://127.0.0.1:8000/generated-subtitles/dQw4w9WgXcQ",
    },
  ];
  for (const { message, url } of validRoutes) {
    const res = await bg.send(message, contentSender);
    assert.equal(res.ok, true, JSON.stringify(message));
    assert.equal(bg.networkCalls().at(-1).url, url);
    assert.equal(bg.networkCalls().at(-1).init.headers.Authorization, "Bearer pairing-token-a3-123456");
  }
  const extStatus = await bg.send({ type: "api", method: "GET", path: "/status" }, extensionSender);
  assert.equal(extStatus.ok, true);

  for (const badUrl of [123, "x".repeat(UrlPolicy.MAX_CAPTION_URL_LENGTH + 1), "https://evil.example/api/timedtext?v=dQw4w9WgXcQ"]) {
    const res = await bg.send({ type: "fetchCaptionTrack", url: badUrl }, contentSender);
    assert.equal(res.ok, false, JSON.stringify(badUrl));
    assert.equal(res.code, "bad_request");
  }
  const captionRes = await bg.send(
    { type: "fetchCaptionTrack", url: "https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en" },
    contentSender
  );
  assert.equal(captionRes.ok, true);

  const networkBeforeSchema = bg.calls.length;
  for (const message of [
    { type: "cacheGet", videoId: "../x", targetLang: "fa" },
    { type: "cacheGet", videoId: "dQw4w9WgXcQ", targetLang: "fa;drop" },
    { type: "cacheGet", videoId: "a".repeat(65), targetLang: "fa" },
    { type: "cacheGet", videoId: "dQw4w9WgXcQ", targetLang: "fa", model: "m".repeat(500) },
    { type: "cachePut", videoId: "dQw4w9WgXcQ", targetLang: "fa", cues: "nope" },
    { type: "cachePut", videoId: "dQw4w9WgXcQ", targetLang: "fa", cues: [], translations: [] },
  ]) {
    const res = await bg.send(message, contentSender);
    assert.equal(res.ok, false, JSON.stringify(message));
    assert.equal(res.code, "bad_request", JSON.stringify(message));
  }
  assert.equal(bg.calls.length, networkBeforeSchema);
  assert.equal(bg.cacheCalls().get, 0);
  assert.equal(bg.cacheCalls().put, 0);
  const cacheGet = await bg.send({ type: "cacheGet", videoId: "dQw4w9WgXcQ", targetLang: "fa" }, contentSender);
  assert.equal(cacheGet.ok, true);
  assert.equal(bg.cacheCalls().get, 1);
});

test("background cacheClear clears extension and paired backend caches with per-cache counts", async () => {
  const token = "pairing-token-a3-123456";
  const bg = loadBackground({
    localStorage: { pairingToken: token },
    useCacheStub: true,
    cacheClear: async () => 4,
  });
  const res = await bg.send({ type: "cacheClear" }, bg.extensionSender());
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual({ ...res.cleared }, { extension: 4, translations: 2, transcripts: 1, chunks: 3 });
  assert.equal(res.backend.ok, true);
  assert.equal(bg.cacheCalls().clear, 1);
  const backendCall = bg.networkCalls().find((call) => call.url === "http://127.0.0.1:8000/cache/clear");
  assert.ok(backendCall, JSON.stringify(bg.networkCalls().map((call) => call.url)));
  assert.equal(backendCall.init.method, "POST");
  assert.equal(backendCall.init.headers.Authorization, `Bearer ${token}`);

  const unpaired = loadBackground({ useCacheStub: true, cacheClear: async () => 4 });
  const partial = await unpaired.send({ type: "cacheClear" }, unpaired.extensionSender());
  assert.equal(partial.ok, false);
  assert.equal(partial.partial, true);
  assert.equal(partial.code, "pairing_required");
  assert.equal(partial.cleared.extension, 4);
  assert.equal(partial.cleared.translations, 0);
  assert.equal(partial.backend.ok, false);
  assert.equal(unpaired.networkCalls().length, 0);

  const backendDown = loadBackground({
    localStorage: { pairingToken: token },
    useCacheStub: true,
    cacheClear: async () => 2,
    fetchImpl: (href) => {
      if (href === "http://127.0.0.1:8000/cache/clear") {
        return createMockResponse(
          { detail: { code: "backend_unreachable", message: "Backend is unreachable." } },
          { ok: false, status: 503 }
        );
      }
      return createMockResponse({ ok: true });
    },
  });
  const failed = await backendDown.send({ type: "cacheClear" }, backendDown.extensionSender());
  assert.equal(failed.ok, false);
  assert.equal(failed.partial, true);
  assert.equal(failed.cleared.extension, 2);
  assert.equal(failed.cleared.translations, 0);
  assert.equal(failed.backend.ok, false);
  assert.equal(typeof failed.message, "string");

  const extensionDown = loadBackground({
    localStorage: { pairingToken: token },
    useCacheStub: true,
    cacheClear: async () => {
      throw new Error("idb down");
    },
  });
  const extFail = await extensionDown.send({ type: "cacheClear" }, extensionDown.extensionSender());
  assert.equal(extFail.ok, false);
  assert.equal(extFail.code, "cache_unavailable");
});

// ------------------------------------------------------ caption-hook harness

function loadCaptionHook() {
  const messages = [];
  const listeners = { message: [], pagehide: [] };
  const responses = new Map();
  const location = {
    origin: "https://www.youtube.com",
    pathname: "/watch",
    search: "?v=dQw4w9WgXcQ",
    href: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
  };
  const windowObj = {
    __ytstCaptionHookInstalled: false,
    location,
    postMessage(message, targetOrigin) {
      messages.push({ message, targetOrigin });
    },
    addEventListener(type, fn) {
      (listeners[type] || (listeners[type] = [])).push(fn);
    },
    fetch: async (input) => {
      const url =
        typeof input === "string"
          ? input
          : input && typeof input === "object" && "url" in input
            ? input.url
            : input && typeof input === "object" && "href" in input
              ? input.href
              : String(input || "");
      const response = responses.get(url) || { status: 200, text: "" };
      return {
        status: response.status,
        ok: response.status === 200,
        clone() {
          return { text: async () => response.text };
        },
      };
    },
  };
  const sandbox = {
    window: windowObj,
    location,
    document: { getElementById: () => null, querySelector: () => null },
    URL,
    URLSearchParams,
    Date,
    Math,
    JSON,
    Map,
    Set,
    Uint8Array,
    console: { info() {}, warn() {}, error() {}, log() {} },
    crypto: {
      getRandomValues: (arr) => {
        for (let i = 0; i < arr.length; i += 1) arr[i] = Math.floor(Math.random() * 256);
        return arr;
      },
    },
    setTimeout,
    clearTimeout,
  };
  sandbox.globalThis = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(readExtensionFile("caption-hook.js"), context, { filename: "caption-hook.js" });
  const hook = windowObj.__ytstCaptionHook;
  assert.ok(hook && hook.installed === true);

  function dispatchMessage(event) {
    for (const fn of listeners.message) fn(event);
  }
  function dispatchPageHide() {
    for (const fn of listeners.pagehide) fn({ type: "pagehide", persisted: false });
  }
  async function flush() {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  async function fetchTimedtext(url, text, status = 200) {
    responses.set(url, { status, text });
    await windowObj.fetch(url);
    await flush();
  }
  function hello(options = {}) {
    const origin = options.origin === undefined ? location.origin : options.origin;
    const source = options.source === undefined ? windowObj : options.source;
    const requestId = options.requestId || "hello-1";
    const before = messages.length;
    dispatchMessage({
      source,
      origin,
      data: { source: "ytst-caption-content", type: "hello", requestId },
    });
    const replies = messages
      .slice(before)
      .map((item) => item.message)
      .filter((message) => message && message.source === "ytst-caption-hook" && message.type === "hello" && message.requestId === requestId);
    return replies.length ? replies[0].channel : "";
  }
  function sendContent(data, options = {}) {
    const origin = options.origin === undefined ? location.origin : options.origin;
    const source = options.source === undefined ? windowObj : options.source;
    dispatchMessage({ source, origin, data: { source: "ytst-caption-content", ...data } });
  }
  function getCaptured(channel, videoId, options = {}) {
    const before = messages.length;
    sendContent({ type: "get-captured", channel, videoId }, options);
    return messages
      .slice(before)
      .map((item) => item.message)
      .filter((message) => message && message.source === "ytst-caption-hook" && message.type === "timedtext")
      .map((message) => message.entry);
  }
  function clearCaptured(channel) {
    sendContent({ type: "clear-captures", channel });
  }
  function setVideo(channel, videoId) {
    sendContent({ type: "set-video", channel, videoId });
  }
  return {
    windowObj,
    location,
    messages,
    listeners,
    responses,
    fetchTimedtext,
    flush,
    hello,
    sendContent,
    getCaptured,
    clearCaptured,
    setVideo,
    dispatchMessage,
    dispatchPageHide,
    stats: () => hook.stats(),
    captures: () => hook.captures(),
    timedtextMessages: () =>
      messages.filter((item) => item.message && item.message.source === "ytst-caption-hook" && item.message.type === "timedtext"),
  };
}

test("caption hook requires a per-page channel, checks origin and strips signed URL tokens", async () => {
  const hook = loadCaptionHook();
  assert.equal(hook.hello({ origin: "https://evil.example" }), "");
  assert.equal(hook.hello({ source: {} }), "");
  const channel = hook.hello();
  assert.equal(UrlPolicy.isValidHookChannel(channel), true);
  const other = loadCaptionHook();
  const otherChannel = other.hello();
  assert.equal(UrlPolicy.isValidHookChannel(otherChannel), true);
  assert.notEqual(channel, otherChannel);

  const rawUrl =
    "https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en&kind=asr&pot=SECRET_POT&signature=SECRET_SIG&lsig=SECRET_LSIG&n=SECRET_N&expire=999&extra=EVIL";
  const text = "1\n00:00:00,000 --> 00:00:01,000\nhello caption";
  await hook.fetchTimedtext(rawUrl, text);
  assert.equal(hook.stats().count, 1);
  const live = hook.timedtextMessages();
  assert.equal(live.length, 1);
  assert.equal(live[0].targetOrigin, hook.location.origin);
  const published = live[0].message;
  assert.equal(published.channel, channel);
  const serialized = JSON.stringify(published);
  for (const secret of ["SECRET_POT", "SECRET_SIG", "SECRET_LSIG", "SECRET_N", "EVIL"]) {
    assert.equal(serialized.includes(secret), false, `published message leaked ${secret}`);
  }
  const entryUrl = new URL(published.entry.url);
  assert.equal(entryUrl.origin, "https://www.youtube.com");
  assert.equal(entryUrl.pathname, "/api/timedtext");
  assert.equal(entryUrl.searchParams.get("v"), "dQw4w9WgXcQ");
  assert.equal(entryUrl.searchParams.get("lang"), "en");
  assert.equal(entryUrl.searchParams.get("kind"), "asr");
  for (const key of ["pot", "signature", "lsig", "n", "expire", "extra"]) {
    assert.equal(entryUrl.searchParams.has(key), false, `leaked query key ${key}`);
  }

  assert.deepEqual(hook.getCaptured("wrong-channel", "dQw4w9WgXcQ"), []);
  const replayed = hook.getCaptured(channel, "dQw4w9WgXcQ");
  assert.equal(replayed.length, 1);
  assert.equal(replayed[0].url, published.entry.url);
  assert.equal(replayed[0].text, text);

  const diagnostics = JSON.stringify(hook.captures());
  assert.equal(diagnostics.includes("SECRET"), false);
  assert.equal(diagnostics.includes("hello caption"), false);

  const before = hook.messages.length;
  hook.sendContent(
    { type: "get-captured", channel, videoId: "dQw4w9WgXcQ" },
    { origin: "https://evil.example" }
  );
  assert.equal(
    hook.messages.slice(before).filter((item) => item.message && item.message.type === "timedtext").length,
    0
  );

  const evilUrl = "https://evil.example/api/timedtext?v=dQw4w9WgXcQ&lang=en";
  await hook.fetchTimedtext(evilUrl, text);
  assert.equal(hook.stats().count, 1);
  const httpUrl = "http://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en";
  await hook.fetchTimedtext(httpUrl, text);
  assert.equal(hook.stats().count, 1);
});

test("caption hook caps retained capture count and bytes and clears on command, video change and pagehide", async () => {
  const hook = loadCaptionHook();
  const channel = hook.hello();

  const big = "a".repeat(300000);
  for (let i = 0; i < 15; i += 1) {
    const url = `https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en&tlang=t${i}`;
    await hook.fetchTimedtext(url, big);
  }
  let stats = hook.stats();
  assert.ok(stats.count <= UrlPolicy.MAX_CAPTURED_TRACKS, JSON.stringify(stats));
  assert.ok(stats.bytes <= UrlPolicy.MAX_CAPTURED_TOTAL_BYTES, JSON.stringify(stats));
  assert.ok(stats.bytes > 0);
  const replayed = hook.getCaptured(channel, "dQw4w9WgXcQ");
  assert.equal(replayed.length, stats.count);
  const tlangs = replayed.map((entry) => new URL(entry.url).searchParams.get("tlang"));
  assert.equal(tlangs.includes("t0"), false);
  assert.equal(tlangs.includes("t14"), true);

  hook.clearCaptured(channel);
  assert.equal(hook.stats().count, 0);
  assert.equal(hook.stats().bytes, 0);

  for (let i = 0; i < 20; i += 1) {
    const url = `https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en&tlang=s${i}`;
    await hook.fetchTimedtext(url, "small");
  }
  stats = hook.stats();
  assert.equal(stats.count, UrlPolicy.MAX_CAPTURED_TRACKS);
  const smallTlangs = hook
    .getCaptured(channel, "dQw4w9WgXcQ")
    .map((entry) => new URL(entry.url).searchParams.get("tlang"));
  assert.equal(smallTlangs.includes("s0"), false);
  assert.equal(smallTlangs.includes("s19"), true);

  const oversized = "b".repeat(UrlPolicy.MAX_CAPTURED_TEXT_BYTES + 1);
  await hook.fetchTimedtext("https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en&tlang=tooBig", oversized);
  assert.equal(hook.stats().count, UrlPolicy.MAX_CAPTURED_TRACKS);
  assert.equal(
    hook
      .getCaptured(channel, "dQw4w9WgXcQ")
      .some((entry) => new URL(entry.url).searchParams.get("tlang") === "tooBig"),
    false
  );

  hook.clearCaptured("wrong-channel");
  assert.equal(hook.stats().count, UrlPolicy.MAX_CAPTURED_TRACKS);
  hook.clearCaptured(channel);
  assert.equal(hook.stats().count, 0);

  await hook.fetchTimedtext("https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en", "one");
  assert.equal(hook.stats().count, 1);
  await hook.fetchTimedtext("https://www.youtube.com/api/timedtext?v=otherVideo1&lang=en", "two");
  assert.equal(hook.stats().count, 2);
  hook.setVideo(channel, "otherVideo1");
  const remaining = hook.getCaptured(channel, "otherVideo1");
  assert.equal(remaining.length, 1);
  assert.equal(new URL(remaining[0].url).searchParams.get("v"), "otherVideo1");

  await hook.fetchTimedtext("https://www.youtube.com/api/timedtext?v=otherVideo1&lang=fa", "three");
  assert.equal(hook.stats().count, 2);
  hook.dispatchPageHide();
  assert.equal(hook.stats().count, 0);
  assert.equal(hook.stats().bytes, 0);
});

// -------------------------------------------- content / manifest / popup wiring

test("content script validates hook messages with origin/channel and forwards sanitized captures", () => {
  const content = readExtensionFile("content.js");
  const manifest = JSON.parse(readExtensionFile("manifest.json"));
  assert.ok(content.includes("const UrlPolicy = globalThis.YTSTUrlPolicy;"));
  assert.ok(content.includes("event.origin !== location.origin"));
  assert.ok(content.includes("UrlPolicy.isAllowedYouTubeOrigin(location.origin)"));
  assert.ok(content.includes("UrlPolicy.normalizeCapturedEntry("));
  assert.ok(content.includes("UrlPolicy.MAX_CAPTURED_TOTAL_BYTES"));
  assert.ok(content.includes("capturedTimedtextBytes"));
  assert.ok(content.includes('type: "hello"'));
  assert.ok(content.includes('type: "set-video"'));
  assert.ok(content.includes('type: "clear-captures"'));
  assert.ok(content.includes('"pagehide"'));
  assert.equal(content.includes(', "*")'), false, "content must not postMessage with wildcard targetOrigin");
  assert.equal(content.includes('window.addEventListener("message"'), false);

  const contentEntry = manifest.content_scripts.find((entry) => (entry.js || []).includes("content.js"));
  assert.ok(contentEntry);
  const js = contentEntry.js;
  assert.ok(js.includes("url-policy.js"), "content script must load url-policy.js");
  assert.ok(js.indexOf("url-policy.js") < js.indexOf("content.js"));

  const background = readExtensionFile("background.js");
  assert.ok(background.includes("UrlPolicy.isAllowedBackendRequest("));
  assert.ok(background.includes("UrlPolicy.isAllowedContentScriptSender("));
  assert.ok(background.includes("UrlPolicy.isAllowedExtensionPageSender("));
  assert.ok(background.includes('"/cache/clear"'));
  assert.ok(background.includes('"request_too_large"'));

  const hook = readExtensionFile("caption-hook.js");
  assert.equal(hook.includes(', "*")'), false, "caption hook must not postMessage with wildcard targetOrigin");
  for (const needle of ['"hello"', '"set-video"', '"clear-captures"', '"pagehide"', "channel", "stats()"]) {
    assert.ok(hook.includes(needle), `caption-hook.js missing ${needle}`);
  }
});

test("popup clear-cache copy and README document extension + backend cache scope", () => {
  for (const lang of ["en", "fa"]) {
    const strings = POPUP_STRINGS[lang];
    for (const key of ["cacheHint", "clearCacheAria", "cacheCleared", "cacheClearPartial"]) {
      assert.equal(typeof strings[key], "string", `missing ${lang}.${key}`);
      assert.ok(strings[key].trim().length > 0, `empty ${lang}.${key}`);
    }
    for (const placeholder of ["{extension}", "{translations}", "{transcripts}", "{chunks}"]) {
      assert.ok(strings.cacheCleared.includes(placeholder), `${lang}.cacheCleared missing ${placeholder}`);
    }
    for (const placeholder of ["{extension}", "{message}"]) {
      assert.ok(strings.cacheClearPartial.includes(placeholder), `${lang}.cacheClearPartial missing ${placeholder}`);
    }
    assert.match(strings.cacheHint, lang === "en" ? /backend/i : /بک‌اند/);
  }
  assert.match(POPUP_STRINGS.en.cacheHint, /extension/i);
  assert.match(POPUP_STRINGS.en.clearCacheAria, /extension/i);
  assert.match(POPUP_STRINGS.en.clearCacheAria, /backend/i);

  const cleared = translatePopup("en", "cacheCleared", {
    extension: 4,
    translations: 2,
    transcripts: 1,
    chunks: 3,
  });
  for (const value of ["4", "2", "1", "3"]) {
    assert.ok(cleared.includes(value), `cacheCleared interpolation missing ${value}: ${cleared}`);
  }
  const partial = translatePopup("en", "cacheClearPartial", {
    extension: 4,
    message: "Backend is unreachable.",
  });
  assert.ok(partial.includes("4"));
  assert.ok(partial.includes("Backend is unreachable."));

  const popupJs = readExtensionFile("popup.js");
  assert.ok(popupJs.includes("res.cleared"));
  assert.ok(popupJs.includes("res.partial"));
  assert.ok(popupJs.includes("t(cacheFeedbackState.key, cacheFeedbackState.vars)"));
  assert.ok(popupJs.includes("cacheClearPartial"));
  assert.ok(popupJs.includes("cacheCleared"));

  const popupHtml = readExtensionFile("popup.html");
  assert.match(popupHtml, /data-i18n="cacheHint"[^>]*>[^<]*backend/i);
  assert.match(popupHtml, /data-i18n="cacheHint"[^>]*>[^<]*extension/i);

  const readme = fs.readFileSync(path.join(REPO, "README.md"), "utf8");
  assert.ok(readme.includes("POST /cache/clear"));
  assert.ok(readme.includes("generated_chunks"));
  assert.match(readme, /currently \*\*3\*\*/);
  assert.match(readme, /Clear cache[^\n]*backend/is);
  assert.match(readme, /cleared counts/i);
  assert.match(readme, /STT chunk/i);
});

