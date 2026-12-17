/* Security Stage 1 + Stage A3: shared network allowlist and message-boundary policy.
 * Loaded by background.js via importScripts(), by content.js as a content script,
 * and by Node tests. The extension may only call the local backend on
 * 127.0.0.1:8000 and the YouTube timedtext endpoint whose URL comes from the
 * player response. */
(function init(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.YTSTUrlPolicy = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function buildUrlPolicy() {
  "use strict";

  const BACKEND_ORIGIN = "http://127.0.0.1:8000";
  const YOUTUBE_HOST = "www.youtube.com";
  const YOUTUBE_ORIGIN = "https:" + "//" + YOUTUBE_HOST;
  const SAFE_KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;
  const LANG_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/;
  const CHANNEL_RE = /^[A-Za-z0-9_-]{24,128}$/;
  const DEFAULT_VIDEO_ROUTE_RE = /^\/(?:generate-subtitles|generated-subtitles)\/[A-Za-z0-9_-]{1,64}$/;

  const MAX_BACKEND_BODY_BYTES = 1024 * 1024;
  const MAX_CAPTION_URL_LENGTH = 8192;
  const MAX_CAPTURED_TRACKS = 12;
  const MAX_CAPTURED_TEXT_BYTES = 2 * 1024 * 1024;
  const MAX_CAPTURED_TOTAL_BYTES = 3 * 1024 * 1024;

  const EXACT_BACKEND_ROUTES = {
    GET: new Set(["/health", "/status", "/config"]),
    POST: new Set(["/translate-cues", "/generate-subtitles", "/cache/clear"]),
  };

  function utf8ByteLength(value) {
    const text = String(value == null ? "" : value);
    let bytes = 0;
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i += 1;
        } else {
          bytes += 3;
        }
      } else bytes += 3;
    }
    return bytes;
  }

  function isYoutubeHost(hostname) {
    const host = String(hostname == null ? "" : hostname).toLowerCase();
    if (!host || host.startsWith(".")) return false;
    if (host === "youtube.com") return true;
    return host.endsWith(".youtube.com") && host.length > ".youtube.com".length;
  }

  function isAllowedBackendPath(path) {
    if (typeof path !== "string") return false;
    if (!path.startsWith("/") || path.startsWith("//")) return false;
    if (path.includes("\\") || /[\r\n]/.test(path)) return false;
    const pathname = path.split(/[?#]/)[0];
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch (_err) {
      return false;
    }
    if (decoded.includes("\\")) return false;
    if (/(?:^|\/)(?:\.|\.\.)(?:\/|$)/.test(decoded)) return false;
    return true;
  }

  // Exact loopback backend origin (default http://127.0.0.1:8000), no other
  // host, scheme, port or embedded credentials.
  function isAllowedBackendUrl(raw, origin = BACKEND_ORIGIN) {
    try {
      const url = new URL(String(raw));
      const expected = new URL(String(origin));
      if (url.protocol !== "http:" || expected.protocol !== "http:") return false;
      if (url.hostname !== "127.0.0.1" || expected.hostname !== "127.0.0.1") return false;
      if (url.username || url.password) return false;
      return url.origin === expected.origin;
    } catch (_err) {
      return false;
    }
  }

  // Background timedtext allowlist: HTTPS YouTube host, /api/timedtext path,
  // no embedded credentials and no non-standard port.
  function isAllowedCaptionUrl(raw) {
    try {
      const url = new URL(String(raw));
      if (url.protocol !== "https:") return false;
      if (url.username || url.password) return false;
      if (url.port && url.port !== "443") return false;
      if (!isYoutubeHost(url.hostname)) return false;
      return url.pathname === "/api/timedtext" || url.pathname.startsWith("/api/timedtext/");
    } catch (_err) {
      return false;
    }
  }

  // Stage A3: explicit method + exact route allowlist for the local backend.
  function isAllowedBackendRequest(method, path) {
    if (typeof method !== "string" || typeof path !== "string") return false;
    if (method !== "GET" && method !== "POST") return false;
    if (!isAllowedBackendPath(path)) return false;
    if (path.includes("?") || path.includes("#")) return false;
    if (EXACT_BACKEND_ROUTES[method].has(path)) return true;
    return method === "GET" && DEFAULT_VIDEO_ROUTE_RE.test(path);
  }

  function isAllowedYouTubeOrigin(origin) {
    return origin === YOUTUBE_ORIGIN;
  }

  function isYoutubePageUrl(raw) {
    if (typeof raw !== "string" || !raw) return false;
    try {
      const url = new URL(raw);
      if (url.protocol !== "https:") return false;
      if (url.username || url.password) return false;
      if (url.hostname !== YOUTUBE_HOST) return false;
      return url.origin === YOUTUBE_ORIGIN;
    } catch (_err) {
      return false;
    }
  }

  function isAllowedContentScriptSender(sender, expectedExtensionId) {
    if (!sender || typeof sender !== "object" || Array.isArray(sender)) return false;
    if (typeof expectedExtensionId !== "string" || !expectedExtensionId) return false;
    if (sender.id !== expectedExtensionId) return false;
    if (sender.frameId !== 0) return false;
    if (!sender.tab || typeof sender.tab !== "object") return false;
    if (!Number.isInteger(sender.tab.id)) return false;
    if (!isYoutubePageUrl(sender.url)) return false;
    if (!isYoutubePageUrl(sender.tab.url)) return false;
    return true;
  }

  function isAllowedExtensionPageSender(sender, expectedExtensionId) {
    if (!sender || typeof sender !== "object" || Array.isArray(sender)) return false;
    if (typeof expectedExtensionId !== "string" || !expectedExtensionId) return false;
    if (sender.id !== expectedExtensionId) return false;
    if (sender.tab) return false;
    if (typeof sender.url !== "string") return false;
    return sender.url.startsWith(`chrome-extension://${expectedExtensionId}/`);
  }

  function isValidHookChannel(value) {
    return typeof value === "string" && CHANNEL_RE.test(value);
  }

  function sanitizeCaptionUrl(raw) {
    if (typeof raw !== "string" || raw.length > MAX_CAPTION_URL_LENGTH) return "";
    if (!isAllowedCaptionUrl(raw)) return "";
    try {
      const url = new URL(raw);
      const parts = [];
      for (const key of ["v", "lang", "kind", "tlang", "fmt"]) {
        const value = url.searchParams.get(key);
        if (value) parts.push(`${key}=${encodeURIComponent(value)}`);
      }
      return url.origin + url.pathname + (parts.length ? `?${parts.join("&")}` : "");
    } catch (_err) {
      return "";
    }
  }

  function isAllowedTimedtextForVideo(raw, expectedVideoId, maxLength = MAX_CAPTION_URL_LENGTH) {
    if (typeof raw !== "string" || typeof expectedVideoId !== "string") return false;
    if (!SAFE_KEY_RE.test(expectedVideoId)) return false;
    const cap = Number.isFinite(Number(maxLength)) && Number(maxLength) > 0 ? Number(maxLength) : MAX_CAPTION_URL_LENGTH;
    if (raw.length > cap) return false;
    if (!isAllowedCaptionUrl(raw)) return false;
    try {
      const url = new URL(raw);
      return url.searchParams.get("v") === expectedVideoId;
    } catch (_err) {
      return false;
    }
  }

  function normalizeCapturedEntry(entry, options = {}) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const videoId = options && typeof options.videoId === "string" ? options.videoId : "";
    if (!SAFE_KEY_RE.test(videoId)) return null;
    if (entry.status !== 200) return null;
    if (typeof entry.text !== "string" || !entry.text) return null;
    if (typeof entry.url !== "string" || entry.url.length > MAX_CAPTION_URL_LENGTH) return null;
    if (!isAllowedTimedtextForVideo(entry.url, videoId)) return null;
    const text = entry.text;
    const bytes = utf8ByteLength(text);
    const requestedMax = Number(options && options.maxTextBytes);
    const maxTextBytes =
      Number.isFinite(requestedMax) && requestedMax > 0
        ? Math.min(requestedMax, MAX_CAPTURED_TEXT_BYTES)
        : MAX_CAPTURED_TEXT_BYTES;
    if (bytes > maxTextBytes) return null;
    const sanitized = sanitizeCaptionUrl(entry.url);
    if (!sanitized) return null;
    const at = Number.isFinite(Number(entry.at)) && Number(entry.at) > 0 ? Number(entry.at) : Date.now();
    return { url: sanitized, status: 200, text, length: text.length, bytes, at };
  }

  return {
    BACKEND_ORIGIN,
    SAFE_KEY_RE,
    LANG_RE,
    MAX_BACKEND_BODY_BYTES,
    MAX_CAPTION_URL_LENGTH,
    MAX_CAPTURED_TRACKS,
    MAX_CAPTURED_TEXT_BYTES,
    MAX_CAPTURED_TOTAL_BYTES,
    utf8ByteLength,
    isYoutubeHost,
    isAllowedBackendPath,
    isAllowedBackendUrl,
    isAllowedCaptionUrl,
    isAllowedBackendRequest,
    isAllowedYouTubeOrigin,
    isAllowedContentScriptSender,
    isAllowedExtensionPageSender,
    isValidHookChannel,
    sanitizeCaptionUrl,
    isAllowedTimedtextForVideo,
    normalizeCapturedEntry,
  };
});
