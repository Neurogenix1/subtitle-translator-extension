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
  const method = typeof message.method === "string" ? message.method : "";
  if (!UrlPolicy.isAllowedBackendRequest(method, path)) {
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
  if (typeof url !== "string" || url.length > UrlPolicy.MAX_CAPTION_URL_LENGTH) {
    return apiError("bad_request", "Caption URL is not a YouTube timedtext URL.");
  }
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
  const method = message.method;
  if (method === "POST" && message.path === "/translate-cues") {
    const key = Performance.translationRequestKey(message.body);
    if (key) return inFlightTranslations.run(key, () => apiRequest(message));
  }
  return apiRequest(message);
}

function cacheFailure() {
  return { ok: false, status: 0, code: "cache_unavailable", message: "Translation cache unavailable." };
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidVideoId(value) {
  return typeof value === "string" && UrlPolicy.SAFE_KEY_RE.test(value);
}

function isValidLang(value) {
  return typeof value === "string" && UrlPolicy.LANG_RE.test(value);
}

function isValidModel(value) {
  return value === undefined || value === null || (typeof value === "string" && value.length <= 200);
}

function isValidCacheVersion(value) {
  return value === undefined || (Number.isInteger(value) && value > 0 && value <= 1000);
}

function isValidCacheGetMessage(message) {
  return (
    isValidVideoId(message.videoId) &&
    isValidLang(message.targetLang) &&
    isValidModel(message.model) &&
    isValidCacheVersion(message.version)
  );
}

function isValidCachePutMessage(message) {
  if (!isValidVideoId(message.videoId) || !isValidLang(message.targetLang) || !isValidModel(message.model)) return false;
  if (!Array.isArray(message.cues)) return false;
  if (message.translations !== undefined && !isPlainObject(message.translations)) return false;
  if (message.statuses !== undefined && !isPlainObject(message.statuses)) return false;
  if (message.sourceKind != null && typeof message.sourceKind !== "string") return false;
  if (message.captionMeta != null && !isPlainObject(message.captionMeta)) return false;
  return isValidCacheVersion(message.version);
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
  let extensionCount = 0;
  try {
    const result = await TranslationCache.cacheClear();
    const value = Number(result);
    extensionCount = Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  } catch (_err) {
    return cacheFailure();
  }
  const cleared = { extension: extensionCount, translations: 0, transcripts: 0, chunks: 0 };
  const res = await apiRequest({ method: "POST", path: "/cache/clear", options: { timeoutMs: 15000 } });
  if (res && res.ok) {
    const data = isPlainObject(res.data) ? res.data : {};
    const counts = isPlainObject(data.cleared) ? data.cleared : {};
    for (const key of ["translations", "transcripts", "chunks"]) {
      const value = Number(counts[key]);
      cleared[key] = Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
    }
    return { ok: true, cleared, backend: { ok: true, status: res.status, data } };
  }
  const code = (res && res.code) || "internal_error";
  const message = (res && res.message) || "";
  const status = res && Number.isFinite(Number(res.status)) ? Number(res.status) : 0;
  return {
    ok: false,
    partial: true,
    code,
    status,
    message,
    cleared,
    backend: { ...(res || {}), ok: false },
  };
}

function senderKind(sender) {
  const expectedId = chrome && chrome.runtime && typeof chrome.runtime.id === "string" ? chrome.runtime.id : "";
  if (!expectedId) return "";
  if (UrlPolicy.isAllowedContentScriptSender(sender, expectedId)) return "content";
  if (UrlPolicy.isAllowedExtensionPageSender(sender, expectedId)) return "extension";
  return "";
}

function isRouteAllowedForKind(kind, method, path) {
  if (!UrlPolicy.isAllowedBackendRequest(method, path)) return false;
  if (kind === "content") {
    return !(method === "POST" && path === "/cache/clear");
  }
  if (kind === "extension") {
    if (method === "GET" && (path === "/health" || path === "/status" || path === "/config")) return true;
    return method === "POST" && path === "/cache/clear";
  }
  return false;
}

async function handleApiMessage(message, kind) {
  const method = message.method;
  const path = message.path;
  if (typeof method !== "string" || typeof path !== "string") return apiError("bad_request", "", 0);
  if (!isRouteAllowedForKind(kind, method, path)) return apiError("bad_request", "", 0);
  if (method === "GET") {
    if (message.body !== undefined) return apiError("bad_request", "", 0);
  } else {
    const bodyRequired = path !== "/cache/clear";
    if (bodyRequired && !isPlainObject(message.body)) return apiError("bad_request", "", 0);
    if (!bodyRequired && message.body !== undefined && !isPlainObject(message.body)) return apiError("bad_request", "", 0);
    if (message.body !== undefined) {
      let serialized = "";
      try {
        serialized = JSON.stringify(message.body);
      } catch (_err) {
        return apiError("bad_request", "", 0);
      }
      if (UrlPolicy.utf8ByteLength(serialized) > UrlPolicy.MAX_BACKEND_BODY_BYTES) {
        return apiError("request_too_large", "", 413);
      }
    }
  }
  return relayApi(message);
}

async function handleMessage(message, sender) {
  if (!isPlainObject(message) || typeof message.type !== "string") return apiError("bad_request", "");
  const kind = senderKind(sender);
  if (!kind) return apiError("bad_request", "");
  if (kind === "content") {
    if (message.type === "api") return handleApiMessage(message, kind);
    if (message.type === "cacheGet") {
      if (!isValidCacheGetMessage(message)) return apiError("bad_request", "");
      return cacheGetMessage(message);
    }
    if (message.type === "cachePut") {
      if (!isValidCachePutMessage(message)) return apiError("bad_request", "");
      return cachePutMessage(message);
    }
    if (message.type === "fetchCaptionTrack") return fetchCaptionTrack(message);
    if (message.type === "playerResponse") {
      const tabId = sender && sender.tab && sender.tab.id;
      if (!Number.isInteger(tabId)) return apiError("bad_request", "");
      return getPlayerInfo(tabId);
    }
    return apiError("bad_request", "");
  }
  if (message.type === "api") return handleApiMessage(message, kind);
  if (message.type === "cacheClear") return cacheClearMessage();
  return apiError("bad_request", "");
}

ensureCatalogue();

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender)
    .then((response) => sendResponse(response))
    .catch(() => sendResponse({ ok: false, status: 0, code: "internal_error", message: "Extension background error." }));
  return true; // keep the message channel open for async response
});
