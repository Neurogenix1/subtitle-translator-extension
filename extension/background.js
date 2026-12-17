/* Service worker: API relay + main-world YouTube player response extraction.
 * The GapGPT API key lives only in backend/.env and is never present in the extension. */

importScripts("url-policy.js", "error-handling.js", "performance.js", "translation-cache.js");

const BACKEND = "http://127.0.0.1:8000";
const PAIRING_TOKEN_KEY = "pairingToken";
const Errors = globalThis.YTSTErrors;
const Performance = globalThis.YTSTPerformance;
const TranslationCache = globalThis.YTSTTranslationCache;
const UrlPolicy = globalThis.YTSTUrlPolicy;
const inFlightTranslations = Performance.createInFlightDeduper();

let cachedCatalogue = null;
let catalogueReady = null;

function ensureCatalogue() {
  if (!catalogueReady) {
    catalogueReady = (async () => {
      try {
        const url = chrome.runtime.getURL("error-catalogue.json");
        const resp = await fetch(url, { cache: "no-store" });
        if (!resp.ok) return null;
        const data = await resp.json();
        if (data && typeof data === "object" && data.entries) cachedCatalogue = data;
      } catch (_err) {
        /* fall back to the compact catalogue embedded in error-handling.js */
      }
      return cachedCatalogue;
    })();
  }
  return catalogueReady;
}

async function catalogMessage(code, variant) {
  const cat = (await ensureCatalogue()) || cachedCatalogue;
  if (Errors) {
    return Errors.localizeError(code, { catalogue: cat || undefined, lang: "en", variant }).message;
  }
  return "";
}

async function apiError(code, message, status = 0, extra = {}) {
  let text = message;
  if (!text) {
    try {
      text = await catalogMessage(code);
    } catch (_err) {
      text = "";
    }
  }
  return { ok: false, status, code, message: text || "Request failed.", ...extra };
}

function timeoutFor(path, options) {
  if (Number.isFinite(options?.timeoutMs)) return Math.max(500, Math.min(360000, options.timeoutMs));
  if (path === "/health" || path === "/status" || path === "/config") return 4000;
  return 30000;
}

function isPublicBackendRequest(method, path) {
  return method === "GET" && path === "/health";
}

async function readPairingToken() {
  try {
    if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return "";
    const stored = await chrome.storage.local.get(PAIRING_TOKEN_KEY);
    const value = stored && typeof stored[PAIRING_TOKEN_KEY] === "string" ? stored[PAIRING_TOKEN_KEY] : "";
    return value;
  } catch (_err) {
    return "";
  }
}

function pairingTokenProblem(token) {
  if (typeof token !== "string" || !token) return "pairing_required";
  // Header injection / malformed-paste guard: tokens are single-line printable ASCII.
  if (/[\s\x00-\x1f\x7f]/.test(token)) return "pairing_invalid";
  return "";
}

async function apiRequest(message) {
  const path = message.path;
  const method = String(message.method || "GET").toUpperCase();
  if (!UrlPolicy.isAllowedBackendPath(path) || method === "CONNECT") {
    return apiError("bad_request", "", 0);
  }
  if (!["GET", "POST"].includes(method)) {
    return apiError("bad_request", "", 0);
  }
  const publicRequest = isPublicBackendRequest(method, path);
  let pairingToken = "";
  if (!publicRequest) {
    pairingToken = await readPairingToken();
    const problem = pairingTokenProblem(pairingToken);
    if (problem) return apiError(problem, "", problem === "pairing_required" ? 401 : 403);
  }
  const options = message.options || {};
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutFor(path, options));
  try {
    const init = { method, signal: controller.signal, headers: {} };
    if (!publicRequest) {
      init.headers["Authorization"] = `Bearer ${pairingToken}`;
    }
    if (message.body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(message.body);
    }
    const resp = await fetch(BACKEND + path, init);
    const text = await resp.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch (_err) {
        data = { detail: text.slice(0, 300) };
      }
    }
    if (resp.ok) return { ok: true, status: resp.status, data: data ?? {} };
    const retryAfterHeader = resp.headers && typeof resp.headers.get === "function" ? resp.headers.get("retry-after") : null;
    if (Errors) {
      const parsed = Errors.parseApiErrorBody(data, resp.status, retryAfterHeader, cachedCatalogue);
      return {
        ok: false,
        status: resp.status,
        code: parsed.code,
        rawCode: parsed.rawCode,
        variant: parsed.variant,
        message: parsed.message,
        retryAfter: parsed.retryAfter,
      };
    }
    return apiError("internal_error", `Backend returned HTTP ${resp.status}.`, resp.status);
  } catch (err) {
    const timedOut = Boolean(controller.signal.aborted || (err && err.name === "AbortError"));
    if (Errors) {
      const mapped = Errors.mapTransportFailure({
        timedOut,
        errorMessage: err && err.message ? err.message : "",
        catalogue: cachedCatalogue || undefined,
      });
      return apiError(mapped.code, mapped.message, 0, { retryAfter: null });
    }
    return apiError(timedOut ? "request_timeout" : "backend_unreachable", "", 0);
  } finally {
    clearTimeout(timer);
  }
}

function isAllowedCaptionUrl(raw) {
  return UrlPolicy.isAllowedCaptionUrl(raw);
}

async function fetchCaptionTrack(message) {
  const url = message.url;
  if (!isAllowedCaptionUrl(url)) return apiError("bad_request", "Caption URL is not a YouTube timedtext URL.");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  try {
    const resp = await fetch(url, { credentials: "include", cache: "no-store", signal: controller.signal });
    const text = await resp.text();
    if (!resp.ok) {
      return apiError("captions_failed", "", resp.status);
    }
    return { ok: true, status: resp.status, text };
  } catch (err) {
    const timedOut = Boolean(controller.signal.aborted || (err && err.name === "AbortError"));
    return apiError(timedOut ? "request_timeout" : "captions_failed", "");
  } finally {
    clearTimeout(timer);
  }
}

async function getPlayerInfo(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: () => {
        try {
          const player = document.getElementById("movie_player");
          let pr = null;
          try {
            if (player && typeof player.getPlayerResponse === "function") pr = player.getPlayerResponse();
          } catch (_err) {
            pr = null;
          }
          if (!pr) pr = window.ytInitialPlayerResponse || null;
          if (!pr) return null;
          const vd = pr.videoDetails || {};
          let renderer = ((pr.captions || {}).playerCaptionsTracklistRenderer) || {};
          let tracks = Array.isArray(renderer.captionTracks) ? renderer.captionTracks : [];
          const initial = window.ytInitialPlayerResponse;
          if (
            !tracks.length &&
            initial &&
            initial !== pr &&
            initial.videoDetails &&
            initial.videoDetails.videoId === vd.videoId
          ) {
            const initialRenderer = ((initial.captions || {}).playerCaptionsTracklistRenderer) || {};
            if (Array.isArray(initialRenderer.captionTracks) && initialRenderer.captionTracks.length) {
              renderer = initialRenderer;
              tracks = initialRenderer.captionTracks;
            }
          }
          const micro = pr.microformat && pr.microformat.playerMicroformatRenderer;
          const liveDetails = micro && micro.liveBroadcastDetails;
          const liveNow = !!(liveDetails && liveDetails.isLiveNow);
          const clean = (value) => String(value || "").replace(/\s+/g, " ").trim();
          const playability = pr.playabilityStatus || {};
          const playabilityStatus = clean(playability.status);
          const playabilityReason = clean(playability.reason);
          const liveReason = /premier|live event will begin|upcoming|is live now|live stream/i.test(playabilityReason);
          const isUpcoming = !!(
            (liveDetails && liveDetails.isLiveNow === false && liveReason) ||
            (/^LIVE_STREAM$/i.test(playabilityStatus) && !liveNow && liveReason)
          );
          const rawDuration = Number(vd.lengthSeconds);
          return {
            videoId: clean(vd.videoId),
            title: clean(vd.title),
            lengthSeconds: Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : null,
            isLive: !!vd.isLive || liveNow,
            isLiveNow: liveNow,
            isLiveContent: !!vd.isLiveContent,
            isUpcoming,
            defaultAudioLanguage: clean(vd.defaultAudioLanguage),
            playabilityStatus,
            playabilityReason,
            tracks: tracks
              .filter((track) => track && track.baseUrl)
              .map((track) => {
                const name = track.name || {};
                return {
                  languageCode: clean(track.languageCode),
                  kind: clean(track.kind),
                  name: clean(name.simpleText || (Array.isArray(name.runs) ? name.runs.map((run) => run.text || "").join("") : "")),
                  baseUrl: String(track.baseUrl || ""),
                  vssId: clean(track.vssId),
                  isTranslatable: !!track.isTranslatable,
                };
              }),
          };
        } catch (_err) {
          return null;
        }
      },
    });
    return { ok: true, data: (results && results[0] && results[0].result) || null };
  } catch (err) {
    return apiError("player_info_failed", "");
  }
}

function relayApi(message) {
  const method = String(message.method || "GET").toUpperCase();
  if (method === "POST" && message.path === "/translate-cues") {
    const key = Performance.translationRequestKey(message.body);
    if (key) return inFlightTranslations.run(key, () => apiRequest(message));
  }
  return apiRequest(message);
}

function cacheFailure() {
  return { ok: false, status: 0, code: "cache_unavailable", message: "Translation cache unavailable." };
}

async function cacheGetMessage(message) {
  try {
    const entry = await TranslationCache.cacheGet({
      videoId: message.videoId,
      targetLang: message.targetLang,
      model: message.model || null,
      version: message.version || TranslationCache.CACHE_VERSION,
    });
    return { ok: true, entry: entry || null };
  } catch (_err) {
    return cacheFailure();
  }
}

async function cachePutMessage(message) {
  try {
    const result = await TranslationCache.cachePut({
      videoId: message.videoId,
      targetLang: message.targetLang,
      model: message.model,
      version: message.version || TranslationCache.CACHE_VERSION,
      cues: message.cues,
      translations: message.translations,
      statuses: message.statuses,
      sourceKind: message.sourceKind,
      captionMeta: message.captionMeta,
    });
    return { ok: true, key: result.key || "", stored: result.stored !== false, evicted: result.evicted || [] };
  } catch (_err) {
    return cacheFailure();
  }
}

async function cacheClearMessage() {
  try {
    const cleared = await TranslationCache.cacheClear();
    return { ok: true, cleared };
  } catch (_err) {
    return cacheFailure();
  }
}

async function handleMessage(message, sender) {
  if (!message || typeof message !== "object") return apiError("bad_request", "");
  if (message.type === "api") return relayApi(message);
  if (message.type === "cacheGet") return cacheGetMessage(message);
  if (message.type === "cachePut") return cachePutMessage(message);
  if (message.type === "cacheClear") return cacheClearMessage();
  if (message.type === "fetchCaptionTrack") return fetchCaptionTrack(message);
  if (message.type === "playerResponse") {
    const tabId = sender && sender.tab && sender.tab.id;
    if (typeof tabId !== "number") return apiError("bad_request", "");
    return getPlayerInfo(tabId);
  }
  return apiError("bad_request", "");
}

ensureCatalogue();

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender)
    .then((response) => sendResponse(response))
    .catch(() => sendResponse({ ok: false, status: 0, code: "internal_error", message: "Extension background error." }));
  return true; // keep the message channel open for async response
});
