#!/usr/bin/env node
/* Security Stage 1: static network-target audit for the extension source.
 * Scans runtime JS/HTML/CSS and the manifest for fetch/XHR/WebSocket/EventSource/
 * sendBeacon/importScripts targets and URL literals, failing on any host other
 * than the local backend (127.0.0.1:<port>) or the observed YouTube timedtext
 * endpoint. Run: node scripts/check-extension-hosts.js */
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const EXTENSION_DIR = path.join(ROOT, "extension");
const UrlPolicy = require(path.join(EXTENSION_DIR, "url-policy.js"));

const ALLOWED_HOST_PATTERNS = [
  /^https:\/\/www\.youtube\.com\/\*$/,
  /^http:\/\/127\.0\.0\.1:\d+\/\*$/,
];

function isAllowedRuntimeUrl(value) {
  return UrlPolicy.isAllowedBackendUrl(value) || UrlPolicy.isAllowedCaptionUrl(value);
}

function isAllowedHostPattern(pattern) {
  return typeof pattern === "string" && ALLOWED_HOST_PATTERNS.some((re) => re.test(pattern));
}

function isRegexStart(last, word) {
  if (["return", "case", "throw", "typeof", "instanceof", "in", "of", "yield", "await", "void", "delete", "else", "do"].includes(word)) {
    return true;
  }
  if (!last) return true;
  return "([{,;:=!?&|+-*%^~<>".includes(last);
}

function skipQuoted(code, start) {
  const quote = code[start];
  let i = start + 1;
  while (i < code.length) {
    const ch = code[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === quote) return i + 1;
    i += 1;
  }
  return code.length;
}

function skipRegex(code, start) {
  let i = start + 1;
  let inClass = false;
  while (i < code.length) {
    const ch = code[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) {
      i += 1;
      while (i < code.length && /[a-z]/i.test(code[i])) i += 1;
      return i;
    } else if (ch === "\n") {
      return i;
    }
    i += 1;
  }
  return code.length;
}

// Replace // and /* */ comments with spaces while preserving string and regex literals.
function stripComments(source) {
  const code = String(source || "");
  let out = "";
  let i = 0;
  let last = "";
  let word = "";
  while (i < code.length) {
    const ch = code[i];
    const nxt = code[i + 1];
    if (ch === "/" && nxt === "/") {
      i += 2;
      while (i < code.length && code[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }
    if (ch === "/" && nxt === "*") {
      i += 2;
      out += "  ";
      while (i < code.length && !(code[i] === "*" && code[i + 1] === "/")) {
        out += code[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      if (i < code.length) {
        out += "  ";
        i += 2;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const end = skipQuoted(code, i);
      out += code.slice(i, end);
      last = ch;
      word = "";
      i = end;
      continue;
    }
    if (ch === "/" && isRegexStart(last, word)) {
      const end = skipRegex(code, i);
      out += code.slice(i, end);
      last = ")";
      word = "";
      i = end;
      continue;
    }
    out += ch;
    if (/[A-Za-z0-9_$]/.test(ch)) {
      word += ch;
      last = ch;
    } else if (!/\s/.test(ch)) {
      word = "";
      last = ch;
    }
    i += 1;
  }
  return out;
}

function decodeLiteral(raw) {
  return String(raw).replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g, (match, seq) => {
    if (seq === "n") return "\n";
    if (seq === "r") return "\r";
    if (seq === "t") return "\t";
    if (seq === "0") return "\0";
    if (seq.startsWith("u{")) {
      const cp = parseInt(seq.slice(2, -1), 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : "";
    }
    if (seq.startsWith("u") || seq.startsWith("x")) {
      const cp = parseInt(seq.slice(1), 16);
      return Number.isFinite(cp) ? String.fromCharCode(cp) : "";
    }
    return seq;
  });
}

function extractStringLiterals(code) {
  const literals = [];
  let i = 0;
  let last = "";
  let word = "";
  while (i < code.length) {
    const ch = code[i];
    const nxt = code[i + 1];
    if (ch === "/" && nxt === "/") {
      i += 2;
      while (i < code.length && code[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && nxt === "*") {
      i += 2;
      while (i < code.length && !(code[i] === "*" && code[i + 1] === "/")) i += 1;
      i = Math.min(code.length, i + 2);
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const end = skipQuoted(code, i);
      const closed = end > i + 1 && code[end - 1] === ch;
      const raw = code.slice(i + 1, closed ? end - 1 : end);
      literals.push({
        offset: i,
        quote: ch,
        value: decodeLiteral(raw),
        dynamic: ch === "`" && raw.includes("${"),
      });
      i = end;
      last = ch;
      word = "";
      continue;
    }
    if (ch === "/" && isRegexStart(last, word)) {
      i = skipRegex(code, i);
      last = ")";
      word = "";
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(ch)) {
      word += ch;
      last = ch;
    } else if (!/\s/.test(ch)) {
      word = "";
      last = ch;
    }
    i += 1;
  }
  return literals;
}

function parseStringExpression(expr) {
  const text = expr.trim();
  if (!text) return null;
  const quote = text[0];
  if (quote !== '"' && quote !== "'" && quote !== "`") return null;
  const end = skipQuoted(text, 0);
  if (end !== text.length || text[end - 1] !== quote) return null;
  const raw = text.slice(1, -1);
  return {
    quote,
    value: decodeLiteral(raw),
    dynamic: quote === "`" && raw.includes("${"),
  };
}

function extractCallArguments(code, openIndex) {
  const args = [];
  let depth = 0;
  let start = openIndex + 1;
  let i = openIndex;
  let last = "(";
  while (i < code.length) {
    const ch = code[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipQuoted(code, i);
      last = '"';
      continue;
    }
    if (ch === "/" && isRegexStart(last, "")) {
      i = skipRegex(code, i);
      last = ")";
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
      if (depth === 1) start = i + 1;
      last = ch;
      i += 1;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      depth -= 1;
      if (depth === 0) {
        const arg = code.slice(start, i).trim();
        if (arg) args.push(arg);
        return args;
      }
      last = ch;
      i += 1;
      continue;
    }
    if (ch === "," && depth === 1) {
      args.push(code.slice(start, i).trim());
      start = i + 1;
      last = ",";
      i += 1;
      continue;
    }
    if (!/\s/.test(ch)) last = ch;
    i += 1;
  }
  return args;
}

function hasGuard(code, offset, identifier) {
  const before = code.slice(0, offset);
  const escaped = identifier.replace(/[$]/g, "\\$");
  const guard = new RegExp(
    `(?:UrlPolicy\\.)?(?:isAllowedCaptionUrl|isAllowedBackendUrl)\\(\\s*${escaped}\\s*\\)`
  );
  return guard.test(before);
}

function collectBindings(code) {
  const bindings = new Map();
  const extRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*chrome\.runtime\.getURL\s*\(/g;
  let extMatch;
  while ((extMatch = extRe.exec(code))) {
    if (!bindings.has(extMatch[1])) bindings.set(extMatch[1], { extension: true });
  }
  const re = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(["'`])([^"'`\r\n]*)\2/g;
  let match;
  while ((match = re.exec(code))) {
    const value = decodeLiteral(match[3]);
    if (!bindings.has(match[1])) bindings.set(match[1], { value });
  }
  return bindings;
}

function scanSource(source, filename = "<source>") {
  const code = stripComments(source);
  const violations = [];
  const urls = [];
  const calls = [];

  function violation(type, target, message) {
    violations.push({ file: filename, type, target: String(target || ""), message });
  }

  const literals = extractStringLiterals(code);
  for (const lit of literals) {
    if (!/^(?:https?|wss?):\/\//i.test(lit.value)) continue;
    const shown = lit.dynamic ? `${lit.value}...` : lit.value;
    urls.push(shown);
    if (lit.dynamic) {
      violation("url-literal", shown, `dynamic URL template is not allowed`);
    } else if (!isAllowedRuntimeUrl(lit.value)) {
      violation("url-literal", shown, `URL host is not allowlisted`);
    }
  }

  const bindings = collectBindings(code);

  function checkTarget(expression, kind, offset) {
    const expr = String(expression || "").trim();
    calls.push({ file: filename, kind, target: expr.slice(0, 160) });
    if (!expr) {
      violation("network-target", "", `${kind} call has no target`);
      return;
    }
    const literal = parseStringExpression(expr);
    if (literal) {
      if (literal.dynamic) {
        violation("network-target", expr.slice(0, 160), `${kind} uses a dynamic URL template`);
      } else if (!isAllowedRuntimeUrl(literal.value)) {
        violation("network-target", literal.value, `${kind} targets a non-allowlisted URL`);
      }
      return;
    }
    if (kind === "fetch" && /^chrome\.runtime\.getURL\s*\(/.test(expr)) return;
    const identMatch = /^([A-Za-z_$][\w$]*)\b/.exec(expr);
    if (identMatch) {
      const ident = identMatch[1];
      if (bindings.has(ident)) {
        const bound = bindings.get(ident);
        if (bound.extension) {
          if (kind === "fetch") return;
          violation("network-target", expr.slice(0, 160), `${kind} cannot target an extension resource`);
          return;
        }
        if (!/^(?:https?|wss?):\/\//i.test(bound.value) || !isAllowedRuntimeUrl(bound.value)) {
          violation("network-target", expr.slice(0, 160), `${kind} uses non-allowlisted binding ${ident}`);
        }
        return;
      }
      if (/^[A-Za-z_$][\w$]*$/.test(expr) && hasGuard(code, offset, ident)) return;
    }
    violation("network-target", expr.slice(0, 160), `unverified ${kind} target`);
  }

  const sinkPatterns = [
    { kind: "fetch", re: /\bfetch\s*\(/g },
    { kind: "websocket", re: /\bnew\s+WebSocket\s*\(/g },
    { kind: "eventsource", re: /\bnew\s+EventSource\s*\(/g },
    { kind: "sendBeacon", re: /\bnavigator\.sendBeacon\s*\(/g },
    { kind: "request", re: /\bnew\s+Request\s*\(/g },
  ];
  for (const { kind, re } of sinkPatterns) {
    let match;
    while ((match = re.exec(code))) {
      const openIndex = match.index + match[0].length - 1;
      const args = extractCallArguments(code, openIndex);
      checkTarget(args[0], kind, match.index);
    }
  }

  const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
  const xhrOpen = /\.open\s*\(/g;
  let openMatch;
  while ((openMatch = xhrOpen.exec(code))) {
    const openIndex = openMatch.index + openMatch[0].length - 1;
    const args = extractCallArguments(code, openIndex);
    const methodLiteral = args[0] ? parseStringExpression(args[0]) : null;
    const methodName = methodLiteral && !methodLiteral.dynamic ? methodLiteral.value.toUpperCase() : "";
    const beforeDot = code.slice(0, openMatch.index);
    const receiverMatch = /([A-Za-z_$][\w$]*)\s*$/.exec(beforeDot);
    const receiver = receiverMatch ? receiverMatch[1] : "";
    const receiverIsXhr =
      receiver &&
      new RegExp(`\\b${receiver.replace(/[$]/g, "\\$")}\\s*=\\s*new\\s+XMLHttpRequest\\b`).test(code);
    if (!HTTP_METHODS.has(methodName) && !receiverIsXhr) continue; // e.g. IndexedDB factory.open(name, version)
    if (args.length >= 2) {
      checkTarget(args[1], "xhr", openMatch.index);
    } else {
      violation("network-target", args.join(","), "XHR open() has no URL argument");
    }
  }

  const importRe = /\bimportScripts\s*\(/g;
  let importMatch;
  while ((importMatch = importRe.exec(code))) {
    const openIndex = importMatch.index + importMatch[0].length - 1;
    const args = extractCallArguments(code, openIndex);
    for (const arg of args) {
      const literal = parseStringExpression(arg);
      const ok =
        literal &&
        !literal.dynamic &&
        !/^[a-z]+:\/\//i.test(literal.value) &&
        !literal.value.startsWith("//") &&
        !literal.value.startsWith("/") &&
        !literal.value.split("/").includes("..") &&
        /\.js$/i.test(literal.value);
      if (!ok) {
        violation("importScripts", arg.slice(0, 160), "importScripts must reference a local bundled JS file");
      }
    }
  }

  return { violations, urls, calls };
}

function scanMarkupOrCss(content, filename) {
  const violations = [];
  const urls = [];
  let text = String(content || "");
  if (/\.html?$/i.test(filename)) {
    text = text.replace(/<!--[\s\S]*?-->/g, " ");
    const scriptRe = /<script\b([^>]*)>/gi;
    let match;
    while ((match = scriptRe.exec(text))) {
      const attrs = match[1];
      const srcMatch = /\bsrc\s*=\s*["']([^"']*)["']/i.exec(attrs);
      if (!srcMatch) {
        violations.push({
          file: filename,
          type: "inline-script",
          target: match[0].slice(0, 120),
          message: "inline <script> is not allowed by the extension CSP",
        });
        continue;
      }
      const src = srcMatch[1].trim();
      if (/^(?:[a-z]+:)?\/\//i.test(src) || /^data:/i.test(src)) {
        violations.push({
          file: filename,
          type: "remote-script",
          target: src,
          message: "remote script source is not allowed",
        });
      }
    }
    const handlerRe = /<[^>]*\son[a-z]+\s*=\s*["'][^"']*["'][^>]*>/gi;
    let handler;
    while ((handler = handlerRe.exec(text))) {
      violations.push({
        file: filename,
        type: "inline-handler",
        target: handler[0].slice(0, 120),
        message: "inline event handler attribute is not allowed by the extension CSP",
      });
    }
  }
  const urlRe = /(?:https?|wss?):\/\/[^\s"'`)<>]+/gi;
  let urlMatch;
  while ((urlMatch = urlRe.exec(text))) {
    const value = urlMatch[0].replace(/[;,]+$/, "");
    urls.push(value);
    if (!isAllowedRuntimeUrl(value)) {
      violations.push({
        file: filename,
        type: "url-literal",
        target: value,
        message: "URL host is not allowlisted",
      });
    }
  }
  const protocolRelativeRe = /\b(?:src|href|url)\s*[=(]\s*["']?\/\/[^\s"')]+/gi;
  let rel;
  while ((rel = protocolRelativeRe.exec(text))) {
    violations.push({
      file: filename,
      type: "url-literal",
      target: rel[0].slice(0, 120),
      message: "protocol-relative URL is not allowlisted",
    });
  }
  return { violations, urls };
}

function scanManifest(manifest, filename = "manifest.json") {
  const violations = [];
  function checkPatterns(list, field) {
    if (list == null) return;
    if (!Array.isArray(list)) {
      violations.push({ file: filename, type: "manifest", target: field, message: `${field} must be an array` });
      return;
    }
    for (const pattern of list) {
      if (!isAllowedHostPattern(pattern)) {
        violations.push({
          file: filename,
          type: "manifest-host",
          target: String(pattern),
          message: `${field} contains a host outside the allowlist`,
        });
      }
    }
  }
  checkPatterns(manifest.host_permissions, "host_permissions");
  checkPatterns(manifest.optional_host_permissions, "optional_host_permissions");
  if (Array.isArray(manifest.content_scripts)) {
    for (const entry of manifest.content_scripts) {
      checkPatterns(entry && entry.matches, "content_scripts.matches");
    }
  }
  if (Array.isArray(manifest.web_accessible_resources)) {
    for (const entry of manifest.web_accessible_resources) {
      checkPatterns(entry && entry.matches, "web_accessible_resources.matches");
    }
  }
  return violations;
}

function listRuntimeFiles(dir) {
  const out = [];
  function walk(current) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name === "tests" || entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/\.(?:js|html?|css)$/i.test(entry.name)) {
        out.push(full);
      }
    }
  }
  walk(dir);
  return out.sort();
}

function scanExtension(extensionDir = EXTENSION_DIR) {
  const files = listRuntimeFiles(extensionDir);
  const violations = [];
  const urls = [];
  const calls = [];
  const filesScanned = [];
  for (const file of files) {
    const rel = path.relative(extensionDir, file).replace(/\\/g, "/");
    const content = fs.readFileSync(file, "utf8");
    filesScanned.push(rel);
    if (/\.js$/i.test(file)) {
      const result = scanSource(content, rel);
      violations.push(...result.violations);
      urls.push(...result.urls.map((url) => ({ file: rel, url })));
      calls.push(...result.calls);
    } else {
      const result = scanMarkupOrCss(content, rel);
      violations.push(...result.violations);
      urls.push(...result.urls.map((url) => ({ file: rel, url })));
    }
  }
  const manifestPath = path.join(extensionDir, "manifest.json");
  if (fs.existsSync(manifestPath)) {
    filesScanned.push("manifest.json");
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      violations.push(...scanManifest(manifest, "manifest.json"));
    } catch (err) {
      violations.push({
        file: "manifest.json",
        type: "manifest",
        target: "",
        message: `manifest.json is not valid JSON: ${err && err.message ? err.message : err}`,
      });
    }
  }
  return {
    ok: violations.length === 0,
    extensionDir,
    filesScanned,
    urls,
    calls,
    violations,
  };
}

if (require.main === module) {
  const result = scanExtension();
  if (result.ok) {
    console.log(
      `Extension network audit OK: ${result.filesScanned.length} files scanned, ${result.calls.length} network calls, ${result.urls.length} URL literals, all allowlisted.`
    );
  } else {
    console.error(`Extension network audit FAILED: ${result.violations.length} violation(s)`);
    for (const v of result.violations) {
      console.error(`- ${v.file}: [${v.type}] ${v.message}: ${v.target}`);
    }
    process.exitCode = 1;
  }
}

module.exports = {
  scanExtension,
  scanSource,
  scanManifest,
  stripComments,
  extractStringLiterals,
  isAllowedRuntimeUrl,
  isAllowedHostPattern,
  ALLOWED_HOST_PATTERNS,
};
