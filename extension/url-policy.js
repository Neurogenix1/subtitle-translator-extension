/* Security Stage 1: shared network allowlist policy.
 * Loaded by background.js via importScripts() and by Node tests.
 * The extension may only call the local backend on 127.0.0.1:8000 and the
 * YouTube timedtext endpoint whose URL comes from the player response. */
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

  return {
    BACKEND_ORIGIN,
    isYoutubeHost,
    isAllowedBackendPath,
    isAllowedBackendUrl,
    isAllowedCaptionUrl,
  };
});
