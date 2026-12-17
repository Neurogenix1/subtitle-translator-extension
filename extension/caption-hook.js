/* MAIN-world helper: capture the player's own /api/timedtext responses.
 * YouTube's timedtext endpoint often returns an empty body when fetched cold
 * (PO-token gating), but the player's own requests succeed. This script wraps
 * fetch/XHR at document_start, keeps the last responses in memory, and posts
 * them to the isolated content script. It also lets the content script select
 * a caption track through the player's internal API. */
(function installCaptionHook() {
  "use strict";
  if (window.__ytstCaptionHookInstalled) return;
  window.__ytstCaptionHookInstalled = true;

  const HOOK_SOURCE = "ytst-caption-hook";
  const CONTENT_SOURCE = "ytst-caption-content";
  const MAX_CAPTURES = 25;
  const MAX_TEXT = 8 * 1024 * 1024;
  const captured = new Map(); // url -> { url, status, text, length, at }

  const isTimedtext = (value) => {
    const url = String(value || "");
    return url.indexOf("/api/timedtext") !== -1;
  };

  const videoIdOf = (url) => {
    try {
      return new URL(url).searchParams.get("v") || "";
    } catch (_err) {
      return "";
    }
  };

  function redactUrl(raw) {
    try {
      const url = new URL(String(raw));
      for (const key of ["pot", "potc", "signature", "sig", "lsig", "n", "expire"]) {
        if (url.searchParams.has(key)) url.searchParams.set(key, "<redacted>");
      }
      return url.toString();
    } catch (_err) {
      return String(raw || "").slice(0, 300);
    }
  }

  function urlParams(raw) {
    try {
      const url = new URL(String(raw));
      return {
        v: url.searchParams.get("v") || "",
        lang: (url.searchParams.get("lang") || "").toLowerCase(),
        kind: url.searchParams.get("kind") || "",
        tlang: url.searchParams.get("tlang") || "",
        fmt: url.searchParams.get("fmt") || "",
        hasPot: url.searchParams.has("pot"),
        hasPotc: url.searchParams.has("potc"),
        url: redactUrl(raw),
      };
    } catch (_err) {
      return { url: redactUrl(raw) };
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

  function publish(entry, replay) {
    try {
      window.postMessage(
        { source: HOOK_SOURCE, type: "timedtext", replay: !!replay, entry },
        "*"
      );
    } catch (_err) {
      /* postMessage should never throw for same-window messages */
    }
  }

  function record(url, status, text) {
    const len = typeof text === "string" ? text.length : 0;
    const stored = isTimedtext(url) && status === 200 && len > 0 && len <= MAX_TEXT;
    hookLog("timedtext response", {
      transport: "fetch/xhr",
      ...urlParams(url),
      status,
      chars: len,
      stored,
    });
    if (!stored) return;
    const entry = { url: String(url), status, text, length: len, at: Date.now() };
    captured.set(entry.url, entry);
    while (captured.size > MAX_CAPTURES) {
      const oldest = captured.keys().next().value;
      captured.delete(oldest);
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
      track: playerTrack(),
      button: button ? button.getAttribute("aria-pressed") : null,
    };
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== CONTENT_SOURCE) return;
    if (data.type === "get-captured") {
      const wanted = String(data.videoId || "");
      let replayed = 0;
      for (const entry of captured.values()) {
        const entryVideo = videoIdOf(entry.url);
        if (wanted && entryVideo && entryVideo !== wanted) continue;
        publish(entry, true);
        replayed += 1;
      }
      hookLog("replay", {
        wantedVideoId: wanted,
        stored: captured.size,
        replayed,
        entries: Array.from(captured.values()).map((entry) => ({
          v: videoIdOf(entry.url),
          lang: urlParams(entry.url).lang,
          kind: urlParams(entry.url).kind,
          fmt: urlParams(entry.url).fmt,
          status: entry.status,
          chars: entry.length,
          ageMs: Date.now() - entry.at,
        })),
      });
    } else if (data.type === "get-state") {
      window.postMessage(stateReply(data), "*");
    } else if (data.type === "select-track") {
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
      window.postMessage(
        {
          source: HOOK_SOURCE,
          type: "select-track-result",
          requestId: data.requestId,
          result,
        },
        "*"
      );
    }
  });

  // Small, page-visible diagnostic surface (no cookie/account data).
  window.__ytstCaptionHook = {
    installed: true,
    captures() {
      return Array.from(captured.values()).map((entry) => ({
        v: videoIdOf(entry.url),
        status: entry.status,
        chars: entry.length,
        at: entry.at,
      }));
    },
  };

  hookLog("installed", {
    hasFetch: typeof nativeFetch === "function",
    hasXhr: !!(XHR && XHR.prototype),
    url: location.pathname + location.search,
  });
  window.postMessage({ source: HOOK_SOURCE, type: "installed" }, "*");
})();
