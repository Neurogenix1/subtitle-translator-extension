/* MAIN-world helper: capture the player's own /api/timedtext responses.
 * YouTube's timedtext endpoint often returns an empty body when fetched cold
 * (PO-token gating), but the player's own requests succeed. This script wraps
 * fetch/XHR at document_start, keeps a small bounded set of sanitized responses
 * in memory, and posts them to the isolated content script over a per-page
 * channel. It also lets the content script select a caption track through the
 * player's internal API. */
(function installCaptionHook() {
  "use strict";
  if (window.__ytstCaptionHookInstalled) return;
  window.__ytstCaptionHookInstalled = true;

  const HOOK_SOURCE = "ytst-caption-hook";
  const CONTENT_SOURCE = "ytst-caption-content";
  const MAX_CAPTURES = 12;
  const MAX_TEXT_BYTES = 2 * 1024 * 1024;
  const MAX_TOTAL_BYTES = 3 * 1024 * 1024;
  const MAX_URL_LENGTH = 8192;
  const SAFE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
  const KEPT_QUERY_KEYS = ["v", "lang", "kind", "tlang", "fmt"];
  const captured = new Map(); // sanitized url -> { url, status, text, length, bytes, at }
  let capturedBytes = 0;

  function pageOrigin() {
    return typeof location !== "undefined" && location && typeof location.origin === "string"
      ? location.origin
      : "";
  }

  function createChannel() {
    const bytes = new Uint8Array(24);
    let filled = false;
    try {
      if (typeof crypto !== "undefined" && crypto && typeof crypto.getRandomValues === "function") {
        crypto.getRandomValues(bytes);
        filled = true;
      }
    } catch (_err) {
      filled = false;
    }
    if (!filled) {
      for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
    }
    let out = "";
    for (let i = 0; i < bytes.length; i += 1) out += bytes[i].toString(16).padStart(2, "0");
    return out;
  }

  const channel = createChannel();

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

  function parseAllowedTimedtextUrl(raw) {
    if (typeof raw !== "string" || !raw || raw.length > MAX_URL_LENGTH) return null;
    try {
      const url = new URL(raw);
      if (url.protocol !== "https:") return null;
      if (url.username || url.password) return null;
      if (url.port && url.port !== "443") return null;
      if (!isYoutubeHost(url.hostname)) return null;
      if (url.pathname !== "/api/timedtext" && !url.pathname.startsWith("/api/timedtext/")) return null;
      return url;
    } catch (_err) {
      return null;
    }
  }

  function sanitizeCaptionUrl(raw) {
    const url = parseAllowedTimedtextUrl(raw);
    if (!url) return "";
    const parts = [];
    for (const key of KEPT_QUERY_KEYS) {
      const value = url.searchParams.get(key);
      if (value) parts.push(`${key}=${encodeURIComponent(value)}`);
    }
    return url.origin + url.pathname + (parts.length ? `?${parts.join("&")}` : "");
  }

  function videoIdOf(raw) {
    const url = parseAllowedTimedtextUrl(raw);
    if (!url) return "";
    const value = url.searchParams.get("v") || "";
    return SAFE_VIDEO_ID_RE.test(value) ? value : "";
  }

  function isTimedtext(value) {
    return !!parseAllowedTimedtextUrl(typeof value === "string" ? value : String(value || ""));
  }

  function currentLocationVideoId() {
    try {
      const href = typeof location !== "undefined" && location && location.href ? location.href : "";
      const value = new URL(href).searchParams.get("v") || "";
      return SAFE_VIDEO_ID_RE.test(value) ? value : "";
    } catch (_err) {
      return "";
    }
  }

  let activeVideoId = currentLocationVideoId();

  function urlParams(raw) {
    const sanitized = sanitizeCaptionUrl(raw);
    if (!sanitized) return { url: "" };
    try {
      const url = new URL(sanitized);
      return {
        v: url.searchParams.get("v") || "",
        lang: (url.searchParams.get("lang") || "").toLowerCase(),
        kind: url.searchParams.get("kind") || "",
        tlang: url.searchParams.get("tlang") || "",
        fmt: url.searchParams.get("fmt") || "",
        url: sanitized,
      };
    } catch (_err) {
      return { url: "" };
    }
  }

  // One-line JSON logs on the page console, prefix [YTSub], safe to copy.
  function hookLog(label, data) {
    try {
      console.info(`[YTSub] hook ${label} ${JSON.stringify(data)}`);
    } catch (_err) {
      console.info(`[YTSub] hook ${label}`, data);
    }
  }

  function hookWarn(label, data) {
    try {
      console.warn(`[YTSub] hook ${label} ${JSON.stringify(data)}`);
    } catch (_err) {
      console.warn(`[YTSub] hook ${label}`, data);
    }
  }

  function postToPage(message) {
    try {
      window.postMessage(message, pageOrigin());
    } catch (_err) {
      /* postMessage should never throw for same-window messages */
    }
  }

  function publish(entry, replay) {
    postToPage({ source: HOOK_SOURCE, type: "timedtext", replay: !!replay, channel, entry });
  }

  function clearCaptures() {
    captured.clear();
    capturedBytes = 0;
  }

  function evictOldest() {
    const oldestKey = captured.keys().next().value;
    if (oldestKey === undefined) return;
    const oldest = captured.get(oldestKey);
    captured.delete(oldestKey);
    capturedBytes = Math.max(0, capturedBytes - (oldest ? oldest.bytes : 0));
  }

  function record(url, status, text) {
    const len = typeof text === "string" ? text.length : 0;
    const bytes = typeof text === "string" ? utf8ByteLength(text) : 0;
    const sanitized = status === 200 && len > 0 ? sanitizeCaptionUrl(url) : "";
    const videoId = sanitized ? videoIdOf(sanitized) : "";
    const stored = status === 200 && len > 0 && bytes > 0 && bytes <= MAX_TEXT_BYTES && !!sanitized && !!videoId;
    hookLog("timedtext response", {
      transport: "fetch/xhr",
      ...urlParams(url),
      status,
      chars: len,
      bytes,
      stored,
    });
    if (!stored) return;
    if (captured.has(sanitized)) {
      const previous = captured.get(sanitized);
      capturedBytes = Math.max(0, capturedBytes - (previous ? previous.bytes : 0));
      captured.delete(sanitized);
    }
    const entry = { url: sanitized, status: 200, text, length: len, bytes, at: Date.now() };
    captured.set(sanitized, entry);
    capturedBytes += bytes;
    while (captured.size > MAX_CAPTURES || capturedBytes > MAX_TOTAL_BYTES) {
      evictOldest();
    }
    publish(entry, false);
  }

  const nativeFetch = window.fetch;
  if (typeof nativeFetch === "function") {
    window.fetch = function patchedFetch(input, init) {
      const url =
        typeof input === "string"
          ? input
          : input && typeof input === "object" && "url" in input
            ? input.url
            : input && typeof input === "object" && "href" in input
              ? input.href
              : String(input || "");
      const promise = nativeFetch.call(this, input, init);
      if (isTimedtext(url)) {
        promise
          .then((response) => {
            if (!response) return;
            let clone = null;
            try {
              clone = typeof response.clone === "function" ? response.clone() : null;
            } catch (_err) {
              clone = null;
            }
            if (!clone) {
              hookWarn("timedtext response", {
                transport: "fetch",
                ...urlParams(url),
                status: response.status,
                chars: null,
                note: "response not cloneable",
              });
              return;
            }
            clone
              .text()
              .then((text) => record(url, response.status, text))
              .catch(() => {
                hookWarn("timedtext response", {
                  transport: "fetch",
                  ...urlParams(url),
                  status: response.status,
                  chars: null,
                  note: "body unreadable",
                });
              });
          })
          .catch((err) => {
            hookWarn("timedtext request failed", {
              transport: "fetch",
              ...urlParams(url),
              error: String((err && err.message) || err).slice(0, 160),
            });
          });
      }
      return promise;
    };
  }

  const XHR = window.XMLHttpRequest;
  if (XHR && XHR.prototype) {
    const nativeOpen = XHR.prototype.open;
    const nativeSend = XHR.prototype.send;
    XHR.prototype.open = function patchedOpen(method, url) {
      try {
        this.__ytstCaptionUrl = typeof url === "string" ? url : String(url || "");
      } catch (_err) {
        this.__ytstCaptionUrl = "";
      }
      return nativeOpen.apply(this, arguments);
    };
    XHR.prototype.send = function patchedSend() {
      try {
        const url = this.__ytstCaptionUrl;
        if (isTimedtext(url)) {
          this.addEventListener(
            "load",
            () => {
              try {
                const type = this.responseType;
                if (type && type !== "text") {
                  hookWarn("timedtext response", {
                    transport: "xhr",
                    ...urlParams(url),
                    status: this.status,
                    chars: null,
                    note: `unsupported responseType ${type}`,
                  });
                  return;
                }
                record(url, this.status, this.responseText || "");
              } catch (_err) {
                hookWarn("timedtext response", {
                  transport: "xhr",
                  ...urlParams(url),
                  status: this.status,
                  chars: null,
                  note: "body unreadable",
                });
              }
            },
            { once: true }
          );
        }
      } catch (_err) {
        /* never break the page's XHR */
      }
      return nativeSend.apply(this, arguments);
    };
  }

  function getPlayer() {
    return document.getElementById("movie_player");
  }

  function playerTrack() {
    const player = getPlayer();
    if (!player || typeof player.getOption !== "function") return null;
    try {
      return player.getOption("captions", "track") || null;
    } catch (_err) {
      return null;
    }
  }

  function playerTracks() {
    const player = getPlayer();
    if (player && typeof player.getOption === "function") {
      try {
        const list = player.getOption("captions", "tracklist");
        if (Array.isArray(list) && list.length) return list;
      } catch (_err) {
        /* fall through to the player response */
      }
    }
    let response = null;
    if (player && typeof player.getPlayerResponse === "function") {
      try {
        response = player.getPlayerResponse();
      } catch (_err) {
        response = null;
      }
    }
    if (!response) response = window.ytInitialPlayerResponse || null;
    if (!response) return [];
    const renderer = ((response.captions || {}).playerCaptionsTracklistRenderer) || {};
    return Array.isArray(renderer.captionTracks) ? renderer.captionTracks : [];
  }

  function selectTrack(request) {
    const player = getPlayer();
    const wantedLang = String((request && request.languageCode) || "").toLowerCase();
    const wantedKind = String((request && request.kind) || "");
    const raw = playerTracks().find((track) => {
      if (!track) return false;
      const lang = String(track.languageCode || "").toLowerCase();
      const kind = String(track.kind || "");
      return (!wantedLang || lang === wantedLang) && kind === wantedKind;
    });
    if (!player || typeof player.setOption !== "function") {
      return { ok: false, reason: "setOption unavailable" };
    }
    const candidate = raw || { languageCode: request.languageCode, kind: wantedKind };
    try {
      player.setOption("captions", "track", candidate);
      return { ok: true, track: playerTrack() };
    } catch (err) {
      return { ok: false, reason: String((err && err.message) || err) };
    }
  }

  function stateReply(request) {
    const button = document.querySelector(".ytp-subtitles-button");
    return {
      source: HOOK_SOURCE,
      type: "state",
      requestId: request && request.requestId,
      channel,
      track: playerTrack(),
      button: button ? button.getAttribute("aria-pressed") : null,
    };
  }

  function setActiveVideo(data) {
    const wanted = typeof data.videoId === "string" ? data.videoId : "";
    if (!SAFE_VIDEO_ID_RE.test(wanted)) return;
    activeVideoId = wanted;
    for (const [key, entry] of Array.from(captured.entries())) {
      if (videoIdOf(entry.url) === wanted) continue;
      captured.delete(key);
      capturedBytes = Math.max(0, capturedBytes - (entry ? entry.bytes : 0));
    }
  }

  window.addEventListener("message", (event) => {
    if (!event || event.origin !== pageOrigin()) return;
    if (event.source !== window) return;
    const data = event.data;
    if (!data || typeof data !== "object" || data.source !== CONTENT_SOURCE) return;
    if (data.type === "hello") {
      if (typeof data.requestId !== "string" || !data.requestId || data.requestId.length > 128) return;
      postToPage({ source: HOOK_SOURCE, type: "hello", requestId: data.requestId, channel });
      return;
    }
    if (data.channel !== channel) return;
    if (data.type === "get-captured") {
      const wanted = typeof data.videoId === "string" && SAFE_VIDEO_ID_RE.test(data.videoId) ? data.videoId : "";
      if (!wanted) return;
      let replayed = 0;
      for (const entry of captured.values()) {
        const entryVideo = videoIdOf(entry.url);
        if (!entryVideo || entryVideo !== wanted) continue;
        publish(entry, true);
        replayed += 1;
      }
      hookLog("replay", {
        wantedVideoId: wanted,
        stored: captured.size,
        bytes: capturedBytes,
        replayed,
        entries: Array.from(captured.values()).map((entry) => ({
          v: videoIdOf(entry.url),
          lang: urlParams(entry.url).lang,
          kind: urlParams(entry.url).kind,
          fmt: urlParams(entry.url).fmt,
          status: entry.status,
          bytes: entry.bytes,
          ageMs: Date.now() - entry.at,
        })),
      });
    } else if (data.type === "get-state") {
      postToPage(stateReply(data));
    } else if (data.type === "select-track") {
      if (!data || (data.languageCode != null && typeof data.languageCode !== "string")) return;
      if (data.kind != null && typeof data.kind !== "string") return;
      const result = selectTrack(data);
      hookLog("select-track", {
        requested: { lang: data.languageCode || "", kind: data.kind || "" },
        result: result
          ? {
              ok: !!result.ok,
              reason: result.reason || "",
              track: result.track
                ? { lang: result.track.languageCode || "", kind: result.track.kind || "" }
                : null,
            }
          : null,
      });
      postToPage({
        source: HOOK_SOURCE,
        type: "select-track-result",
        requestId: data.requestId,
        channel,
        result,
      });
    } else if (data.type === "set-video") {
      setActiveVideo(data);
    } else if (data.type === "clear-captures") {
      clearCaptures();
    }
  });

  window.addEventListener("pagehide", () => {
    clearCaptures();
  });

  // Small, page-visible diagnostic surface (no cookie/account data, raw URLs or text).
  window.__ytstCaptionHook = {
    installed: true,
    stats() {
      return { count: captured.size, bytes: capturedBytes };
    },
    captures() {
      return Array.from(captured.values()).map((entry) => ({
        v: videoIdOf(entry.url),
        status: entry.status,
        chars: entry.length,
        bytes: entry.bytes,
        at: entry.at,
      }));
    },
  };

  hookLog("installed", {
    hasFetch: typeof nativeFetch === "function",
    hasXhr: !!(XHR && XHR.prototype),
    videoId: activeVideoId,
  });
  postToPage({ source: HOOK_SOURCE, type: "installed" });
})();
