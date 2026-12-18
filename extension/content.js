/* YouTube Subtitle Translator — content script (plain JS, no build step).
 * Reads YouTube's existing caption cues (with a yt-dlp backend fallback), translates them
 * progressively through the local backend, and renders a synced overlay in the player. */
(() => {
  "use strict";

  const Controls = globalThis.YTSTSubtitleControls;
  const {
    DEFAULT_SETTINGS,
    computeSubtitleVisualStyle,
    normalizeSettings: normalizeCommonSettings,
    prepareSubtitleText,
    splitSubtitleLines,
    normalizeSyncOffset,
    adjustSyncOffset,
    formatSyncOffset,
    subtitleLookupTime,
    syncOffsetStorageKey,
    isEditableTarget,
    matchShortcut,
    SHORTCUT_ACTIONS,
    SYNC_OFFSET_STEP,
    resolveSubtitlePlacement,
    computeDraggedSubtitlePosition,
  } = Controls;
  const Performance = globalThis.YTSTPerformance;

  const LANGUAGES = {
    fa: { label: "Persian (Farsi)", rtl: true },
    en: { label: "English", rtl: false },
    ar: { label: "Arabic", rtl: true },
    tr: { label: "Turkish", rtl: false },
    es: { label: "Spanish", rtl: false },
    fr: { label: "French", rtl: false },
    de: { label: "German", rtl: false },
    ru: { label: "Russian", rtl: false },
    zh: { label: "Chinese (Simplified)", rtl: false },
    hi: { label: "Hindi", rtl: false },
    he: { label: "Hebrew", rtl: true },
    ur: { label: "Urdu", rtl: true },
  };

  const FIRST_BATCH_SIZE = 20; // get the first subtitles on screen quickly
  const BATCH_SIZE = 40; // ~40 cues per request, matching backend batching
  const SUCCESS_BADGE_MS = 3000; // success status fades out quickly

  const CSS_TEXT = `
:host { all: initial; }
*, *::before, *::after { box-sizing: border-box; }
.stage { position: absolute; inset: 0; overflow: hidden; pointer-events: none; font-family: "Vazirmatn", "YouTube Noto", Roboto, "Segoe UI", Tahoma, "Iranian Sans", Arial, sans-serif; text-rendering: optimizeLegibility; }
.subtitles { position: absolute; left: 0; right: 0; bottom: 11%; padding: 0 4%; display: none; justify-content: center; text-align: center; transition: bottom 0.18s ease; }
.subtitles[data-custom="true"] { top: 0; bottom: 0; padding: 0; transition: none; }
.box { display: inline-block; max-width: min(100%, 1080px); background: rgba(8, 8, 10, 0.82); color: #fff; border-radius: 10px; padding: 6px 16px 8px; box-shadow: 0 3px 14px rgba(0, 0, 0, 0.4); line-height: 1.45; white-space: pre-wrap; overflow-wrap: anywhere; pointer-events: auto; cursor: grab; touch-action: none; user-select: none; -webkit-user-select: none; }
.subtitles[data-custom="true"] .box { position: absolute; max-width: calc(100% - 16px); margin: 0; }
.box.dragging { cursor: grabbing; }
.original { font-weight: 500; opacity: 0.72; color: inherit; line-height: 1.35; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100%; }
.translation { font-weight: 700; line-height: 1.45; white-space: pre-wrap; }
.box[data-bilingual="true"] .translation { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; overflow: hidden; }
.box[data-bilingual="false"] .translation { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; }
.sync-indicator { position: absolute; left: 50%; top: 18px; transform: translateX(-50%); z-index: 7; padding: 5px 10px; border-radius: 999px; background: rgba(15, 15, 18, 0.9); color: #fff; border: 1px solid rgba(255, 255, 255, 0.18); box-shadow: 0 3px 12px rgba(0, 0, 0, 0.45); font-size: 12px; font-weight: 600; line-height: 1.3; white-space: nowrap; pointer-events: none; opacity: 0; transition: opacity 0.25s ease; }
.sync-indicator.show { opacity: 1; }
.badge { position: absolute; top: 12px; right: 12px; max-width: min(70%, 420px); display: none; align-items: center; gap: 6px; padding: 5px 10px; border-radius: 999px; overflow: hidden; background: rgba(15, 15, 18, 0.78); color: #ececec; border: 1px solid rgba(255, 255, 255, 0.12); font-size: 11.5px; line-height: 1.35; box-shadow: 0 2px 8px rgba(0, 0, 0, 0.3); }
.badge[data-kind="progress"]::after { content: ""; position: absolute; left: 0; bottom: 0; height: 2px; width: var(--progress, 0%); background: #3ea6ff; transition: width 0.25s ease; }
.badge[data-kind="success"] { background: rgba(18, 74, 42, 0.88); border-color: rgba(67, 209, 122, 0.4); color: #eafff1; }
.badge[data-kind="error"] { background: rgba(105, 24, 24, 0.95); color: #fff; border-radius: 9px; }
.badge .dot { flex: none; width: 6px; height: 6px; border-radius: 50%; background: #3ea6ff; animation: ytst-pulse 1.2s ease-in-out infinite; }
.badge[data-kind="success"] .dot { background: #43d17a; animation: none; }
.badge[data-kind="error"] .dot { background: #ff7373; animation: none; }
.badge-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
@keyframes ytst-pulse { 0%, 100% { opacity: 0.35; } 50% { opacity: 1; } }
.prompt { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); display: none; width: min(440px, calc(100% - 32px)); background: rgba(20, 20, 22, 0.97); color: #f1f1f1; border: 1px solid rgba(255, 255, 255, 0.14); border-radius: 14px; padding: 18px 18px 16px; box-shadow: 0 16px 48px rgba(0, 0, 0, 0.6); pointer-events: auto; font-size: 14px; }
.prompt h3 { margin: 0 0 6px; font-size: 16px; font-weight: 600; line-height: 1.3; }
.prompt p { margin: 0 0 12px; color: #c6c6c6; font-size: 13px; line-height: 1.5; overflow-wrap: anywhere; }
.prompt-meta { display: none; justify-content: space-between; gap: 10px; color: #b8b8b8; font-size: 12px; margin-bottom: 6px; }
.prompt-status { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.progress { display: none; height: 8px; border-radius: 99px; background: rgba(255, 255, 255, 0.12); overflow: hidden; margin: 0 0 12px; }
.progress i { display: block; height: 100%; width: 0%; background: linear-gradient(90deg, #3ea6ff, #82d3ff); border-radius: 99px; transition: width 0.3s ease; }
.actions { display: flex; justify-content: flex-end; gap: 10px; flex-wrap: wrap; }
.prompt button { font: inherit; font-size: 13px; font-weight: 600; border: 0; border-radius: 8px; padding: 9px 14px; cursor: pointer; }
.prompt button.primary { background: #3ea6ff; color: #0a0a0a; }
.prompt button.primary:hover { background: #69b9ff; }
.prompt button.secondary { background: rgba(255, 255, 255, 0.1); color: #eee; }
.prompt button.secondary:hover { background: rgba(255, 255, 255, 0.17); }
.prompt button:focus-visible { outline: 2px solid #8fd0ff; outline-offset: 2px; }
.notice { position: absolute; top: 14px; left: 14px; z-index: 6; width: min(460px, calc(100% - 28px)); max-height: calc(100% - 28px); overflow: auto; display: none; pointer-events: auto; background: rgba(20, 20, 22, 0.97); color: #f1f1f1; border: 1px solid rgba(255, 255, 255, 0.16); border-left: 4px solid #3ea6ff; border-radius: 11px; padding: 11px 12px 11px 13px; box-shadow: 0 10px 32px rgba(0, 0, 0, 0.55); font-size: 13px; line-height: 1.45; user-select: text; }
.notice[data-severity="error"] { border-left-color: #ff6b6b; }
.notice[data-severity="warning"] { border-left-color: #f2b84b; }
.notice[data-severity="info"] { border-left-color: #3ea6ff; }
.notice-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; }
.notice-title { margin: 0; font-size: 14px; font-weight: 700; line-height: 1.35; flex: 1 1 auto; overflow-wrap: anywhere; }
.notice-close { flex: none; width: 26px; height: 26px; border: 0; border-radius: 7px; background: rgba(255, 255, 255, 0.08); color: #eee; font: inherit; font-size: 16px; line-height: 1; cursor: pointer; padding: 0; }
.notice-close:hover { background: rgba(255, 255, 255, 0.18); }
.notice-text { margin: 4px 0 0; font-size: 13px; line-height: 1.5; overflow-wrap: anywhere; white-space: pre-line; }
.notice-action { margin: 6px 0 0; padding: 7px 8px; border-radius: 7px; background: rgba(255, 255, 255, 0.06); color: #d7d7dc; font-size: 12px; line-height: 1.45; overflow-wrap: anywhere; white-space: pre-line; }
.notice-command { margin: 8px 0 0; padding: 8px 10px; border-radius: 7px; background: rgba(0, 0, 0, 0.35); border: 1px solid rgba(255, 255, 255, 0.1); color: #cfe8ff; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Courier New", monospace; font-size: 12px; line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; user-select: text; direction: ltr; text-align: left; }
.notice-actions { display: flex; justify-content: flex-end; gap: 8px; flex-wrap: wrap; margin-top: 9px; }
.notice button:not(.notice-close) { font: inherit; font-size: 12.5px; font-weight: 600; border: 0; border-radius: 8px; padding: 7px 11px; cursor: pointer; }
.notice button.primary { background: #3ea6ff; color: #0a0a0a; }
.notice button.primary:hover { background: #69b9ff; }
.notice button.secondary { background: rgba(255, 255, 255, 0.1); color: #eee; }
.notice button.secondary:hover { background: rgba(255, 255, 255, 0.17); }
.notice button:focus-visible { outline: 2px solid #8fd0ff; outline-offset: 2px; }
:host([data-layout="miniplayer"]) .subtitles { padding: 0 3%; }
:host([data-layout="miniplayer"]) .box { padding: 4px 10px 5px; border-radius: 8px; }
:host([data-layout="miniplayer"]) .prompt { padding: 12px; border-radius: 10px; font-size: 12px; }
:host([data-layout="miniplayer"]) .prompt p { font-size: 12px; margin-bottom: 8px; }
:host([data-layout="miniplayer"]) .notice { top: 6px; left: 6px; width: min(340px, calc(100% - 12px)); padding: 8px 9px; font-size: 11.5px; }
:host([data-layout="miniplayer"]) .notice-action,
:host([data-layout="miniplayer"]) .notice-command { font-size: 11px; }
:host([data-layout="miniplayer"]) .sync-indicator { top: 6px; padding: 3px 8px; font-size: 10.5px; }
:host([data-layout="miniplayer"]) .badge { top: 6px; right: 6px; padding: 3px 8px; font-size: 10.5px; }
@media (prefers-reduced-motion: reduce) {
  .subtitles, .progress i, .sync-indicator, .badge[data-kind="progress"]::after { transition: none; }
  .badge .dot { animation: none; }
}
`;

  const state = {
    settings: { ...DEFAULT_SETTINGS },
    generation: 0,
    videoId: null,
    video: null,
    host: null,
    ui: null,
    rafId: null,
    lastHref: location.href,
    mode: "idle",
    sourceCues: [],
    sourceKind: null,
    translated: new Map(),
    failedCueIds: new Set(),
    renderKey: null,
    placementKey: null,
    placementCheckedAt: 0,
    badgeText: "",
    badgeKind: "info",
    badgeProgress: 0,
    badgeTimer: null,
    badgeToken: 0,
    promptState: { primary: null, secondary: null },
    captionMeta: null,
    catalogue: null,
    noticeTimer: null,
    noticeToken: 0,
    noticeState: null,
    lastError: null,
    warningSeen: new Set(),
    backendConfig: null,
    videoInfo: null,
    lastGenerationOptions: null,
    generationAutoRetries: 0,
    contextInvalidated: false,
    hadValidContext: false,
    syncOffset: 0,
    drag: null,
    syncIndicatorTimer: null,
    syncIndicatorToken: 0,
    navBag: Performance.createCleanupBag(),
    boundVideo: null,
    translateModel: null,
    cachedLookup: null,
    cacheSaveChain: Promise.resolve(),
    translationRun: null,
  };

  const globalBag = Performance.createCleanupBag();

  // ------------------------------------------------------------------ small helpers

  const sleep = (ms) => (state.navBag ? state.navBag.sleep(ms) : new Promise((resolve) => setTimeout(resolve, ms)));

  function normalizeText(value) {
    return String(value ?? "").replace(/\s+/g, " ").trim();
  }

  // Keep up to three explicit display lines from the backend; the renderer applies
  // the per-mode limit (2 for translated-only, 1 + 3 for bilingual = max 4 total).
  function normalizeDisplayText(value) {
    return splitSubtitleLines(value, 3).join("\n");
  }

  function languageInfo(code) {
    const base = String(code || "").toLowerCase().replace("_", "-").split("-")[0];
    return LANGUAGES[base] || { label: String(code || ""), rtl: false };
  }

  function normalizeSettings(raw) {
    const input = raw && typeof raw === "object" ? raw : {};
    const normalized = normalizeCommonSettings(input);
    const base = String(input.targetLang || "").toLowerCase().replace("_", "-").split("-")[0];
    const targetLang = LANGUAGES[base] ? base : DEFAULT_SETTINGS.targetLang;
    return { ...normalized, targetLang };
  }

  function isTopFrame() {
    try {
      return window.top === window.self;
    } catch (_err) {
      return false;
    }
  }

  function getVideoIdFromUrl() {
    try {
      const url = new URL(location.href);
      const kind = classifyYouTubePage({
        hostname: url.hostname,
        pathname: url.pathname,
        isTopFrame: isTopFrame(),
      });
      if (kind !== "watch") return null;
      const id = url.searchParams.get("v") || "";
      return /^[A-Za-z0-9_-]{6,20}$/.test(id) ? id : null;
    } catch (_err) {
      return null;
    }
  }

  function currentCatalogue() {
    return state.catalogue || FALLBACK_CATALOGUE;
  }

  function uiLang() {
    const nav = typeof navigator !== "undefined" && navigator ? navigator.language : "en";
    return pickUiLang({ targetLang: state.settings.targetLang, navigatorLanguage: nav });
  }

  function tr(key, vars) {
    return uiText(currentCatalogue(), uiLang(), key, vars);
  }

  function localizedError(code, opts = {}) {
    return localizeError(code, {
      catalogue: currentCatalogue(),
      lang: uiLang(),
      variant: opts.variant || null,
      status: opts.status,
      rawCode: opts.rawCode,
    });
  }

  function chromeContextValid() {
    try {
      return typeof chrome !== "undefined" && !!chrome && !!chrome.runtime && !!chrome.runtime.id;
    } catch (_err) {
      return false;
    }
  }

  function contextInvalidatedResponse() {
    const info = localizedError("extension_context_invalidated");
    return { ok: false, status: 0, code: info.code, message: info.message, retryAfter: null };
  }

  function isContextFailure(res) {
    if (!res || res.ok) return false;
    return normalizeCode(res.code || "", currentCatalogue()) === "extension_context_invalidated";
  }

  function failureFromResponse(res) {
    if (!res) {
      const info = localizedError("unknown_error");
      return { code: info.code, rawCode: null, variant: null, status: 0, retryAfter: null, message: info.message };
    }
    const rawCode = res.rawCode || res.code || "unknown_error";
    const code = normalizeCode(rawCode, currentCatalogue());
    let variant = res.variant || null;
    if (code === "quota_exceeded" && !variant) {
      if (Number(res.status) === 402) variant = "payment";
      else if (Number(res.status) === 429) variant = "rate_limit";
    }
    const rawRetryAfter = res.retryAfter;
    const retryAfter =
      rawRetryAfter !== null &&
      rawRetryAfter !== undefined &&
      rawRetryAfter !== "" &&
      Number.isFinite(Number(rawRetryAfter))
        ? Math.max(0, Number(rawRetryAfter))
        : null;
    return {
      code,
      rawCode,
      variant,
      status: Number.isFinite(Number(res.status)) ? Number(res.status) : 0,
      retryAfter,
      message: res.message || localizedError(code, { variant }).message,
    };
  }

  function sendToBackground(message) {
    return new Promise((resolve) => {
      if (!chromeContextValid()) {
        handleContextInvalidation();
        resolve(contextInvalidatedResponse());
        return;
      }
      try {
        chrome.runtime.sendMessage(message, (response) => {
          const lastErrorMessage = chrome.runtime.lastError ? chrome.runtime.lastError.message || "" : "";
          if (lastErrorMessage) {
            if (isContextInvalidatedError(lastErrorMessage) || !chromeContextValid()) {
              handleContextInvalidation();
              resolve(contextInvalidatedResponse());
              return;
            }
            const info = localizedError("internal_error");
            resolve({ ok: false, status: 0, code: info.code, message: info.message, retryAfter: null });
            return;
          }
          if (!response) {
            if (!chromeContextValid()) {
              handleContextInvalidation();
              resolve(contextInvalidatedResponse());
              return;
            }
            const info = localizedError("unknown_error");
            resolve({ ok: false, status: 0, code: info.code, message: info.message, retryAfter: null });
            return;
          }
          resolve(response);
        });
      } catch (err) {
        const messageText = err && err.message ? String(err.message) : String(err || "");
        if (isContextInvalidatedError(messageText) || !chromeContextValid()) {
          handleContextInvalidation();
          resolve(contextInvalidatedResponse());
          return;
        }
        const info = localizedError("internal_error");
        resolve({ ok: false, status: 0, code: info.code, message: info.message, retryAfter: null });
      }
    });
  }

  const api = (method, path, body, timeoutMs) =>
    sendToBackground({ type: "api", path, method, body, options: { timeoutMs } });

  async function loadErrorCatalogue() {
    try {
      if (chromeContextValid() && typeof chrome.runtime.getURL === "function") {
        const res = await fetch(chrome.runtime.getURL("error-catalogue.json"), { cache: "no-store" });
        if (res && res.ok) {
          const data = await res.json();
          if (data && typeof data === "object" && data.entries && typeof data.entries === "object") {
            return data;
          }
        }
      }
    } catch (_err) {
      /* keep the compact fallback so the reload/basic errors still work */
    }
    return FALLBACK_CATALOGUE;
  }

  // ------------------------------------------------------------------ caption parsing

  const { cleanCues, cleanAsrCues, parseCaptionPayload } = globalThis.YTSTParsers;
  const {
    CAPTION_SELECTOR,
    STYLE_ID: NATIVE_CAPTION_STYLE_ID,
    HIDDEN_CLASS: NATIVE_CAPTION_HIDDEN_CLASS,
    shouldHideNativeCaptions,
    normalizePressed,
    ccRestoreAction,
    captionStyleText,
  } = globalThis.YTSTNativeCaptions;
  const {
    resolvePlayerLayout,
    isPlayerControlsVisible,
    isAdBreakActive,
    computeSubtitleBottomPx,
    classifyYouTubePage,
  } = globalThis.YTSTPlayerLayout;
  const Errors = globalThis.YTSTErrors;
  const CacheApi = globalThis.YTSTTranslationCache;
  const UrlPolicy = globalThis.YTSTUrlPolicy;
  const {
    FALLBACK_CATALOGUE,
    normalizeCode,
    localizeError,
    warningInfo,
    recoveryFor,
    uiText,
    pickUiLang,
    mapTransportFailure,
    classifyPlayability,
    shouldAutoRetry,
    retryDelayMs,
    isIdempotentRequest,
    isContextInvalidatedError,
  } = Errors;

  // ------------------------------------------------- player timedtext capture

  const CAPTURE_SOURCE = "ytst-caption-hook";
  const CONTENT_SOURCE = "ytst-caption-content";
  // The player's own timedtext request can be delayed on a slow connection;
  // keep waiting long enough before falling back, and still recover if it
  // arrives later (see maybeRecoverFromLateCaption).
  const HOOK_CAPTION_WAIT_MS = 15000;
  const MAX_CAPTURED_TRACKS = UrlPolicy.MAX_CAPTURED_TRACKS;
  const capturedTimedtext = [];
  let capturedTimedtextBytes = 0;
  const pendingHookReplies = new Map();
  let hookRequestSeq = 0;
  let hookChannel = "";
  let hookHelloPromise = null;

  function postToPage(message) {
    window.postMessage(message, location.origin);
  }

  function captionUrlInfo(raw) {
    try {
      const url = new URL(raw);
      return {
        v: url.searchParams.get("v") || "",
        lang: (url.searchParams.get("lang") || "").toLowerCase(),
        kind: url.searchParams.get("kind") || "",
        tlang: url.searchParams.get("tlang") || "",
        fmt: url.searchParams.get("fmt") || "",
      };
    } catch (_err) {
      return null;
    }
  }

  // Redact short-lived request tokens before writing a URL to the console.
  function redactCaptionUrl(raw) {
    try {
      const url = new URL(raw);
      for (const key of ["pot", "potc", "signature", "sig", "lsig", "n", "expire"]) {
        if (url.searchParams.has(key)) url.searchParams.set(key, "<redacted>");
      }
      return url.toString();
    } catch (_err) {
      return String(raw || "").slice(0, 300);
    }
  }

  function captionUrlSummary(raw) {
    const value = String(raw || "");
    return {
      ...(captionUrlInfo(value) || {}),
      url: redactCaptionUrl(value),
      hasPot: /[?&]pot=/.test(value),
      hasPotc: /[?&]potc=/.test(value),
      len: value.length,
    };
  }

  // One-line JSON logs so the whole diagnostic can be copied from DevTools.
  function diag(label, data) {
    try {
      console.info(`[YTSub] ${label} ${JSON.stringify(data)}`);
    } catch (_err) {
      console.info(`[YTSub] ${label}`, data);
    }
  }

  function diagWarn(label, data) {
    try {
      console.warn(`[YTSub] ${label} ${JSON.stringify(data)}`);
    } catch (_err) {
      console.warn(`[YTSub] ${label}`, data);
    }
  }

  function logLayoutChanged(data) {
    diagWarn("youtube_layout_changed", {
      code: "youtube_layout_changed",
      videoId: state.videoId,
      ...(data || {}),
    });
  }

  function handleCapturedTimedtext(entry, replay) {
    const normalized = UrlPolicy.normalizeCapturedEntry(entry, {
      videoId: state.videoId,
      maxTextBytes: UrlPolicy.MAX_CAPTURED_TEXT_BYTES,
    });
    if (!normalized) return false;
    const existing = capturedTimedtext.findIndex((item) => item.url === normalized.url);
    let replacedBytes = 0;
    if (existing >= 0) {
      const [removed] = capturedTimedtext.splice(existing, 1);
      replacedBytes = removed && Number.isFinite(removed.bytes) ? removed.bytes : 0;
    }
    let cues = [];
    try {
      cues = parseCaptionPayload(normalized.text);
    } catch (_err) {
      cues = [];
    }
    diag("hook capture", {
      replay: !!replay,
      ...captionUrlSummary(normalized.url),
      status: normalized.status,
      chars: normalized.text.length,
      bytes: normalized.bytes,
      cues: cues.length,
    });
    capturedTimedtext.unshift({
      url: normalized.url,
      text: normalized.text,
      status: normalized.status,
      at: normalized.at,
      bytes: normalized.bytes,
      cues,
    });
    capturedTimedtextBytes = Math.max(0, capturedTimedtextBytes - replacedBytes) + normalized.bytes;
    while (capturedTimedtext.length > MAX_CAPTURED_TRACKS || capturedTimedtextBytes > UrlPolicy.MAX_CAPTURED_TOTAL_BYTES) {
      const removed = capturedTimedtext.pop();
      if (!removed) break;
      capturedTimedtextBytes = Math.max(0, capturedTimedtextBytes - (removed.bytes || 0));
    }
    return cues.length > 0;
  }

  function maybeRecoverFromLateCaption() {
    if (state.contextInvalidated || !state.settings.enabled || !state.videoId) return;
    if (state.mode !== "error") return;
    const errorCode = state.lastError && state.lastError.code;
    const noticeCode = state.noticeState && state.noticeState.code;
    if (errorCode !== "captions_unreadable" && noticeCode !== "captions_unreadable") return;
    diag("late caption capture recovered", { videoId: state.videoId });
    startForCurrentPage().catch(() => {});
  }

  function ensureHookChannel(timeoutMs = 1500) {
    if (UrlPolicy.isValidHookChannel(hookChannel)) return Promise.resolve(hookChannel);
    if (hookHelloPromise) return hookHelloPromise;
    hookHelloPromise = new Promise((resolve) => {
      const requestId = `ytst-hello-${++hookRequestSeq}`;
      let timer = null;
      const cleanupTimer = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
      };
      const finish = (value) => {
        cleanupTimer();
        hookHelloPromise = null;
        const channel =
          value && typeof value === "object" && UrlPolicy.isValidHookChannel(value.channel) ? value.channel : "";
        if (channel) hookChannel = channel;
        resolve(channel);
      };
      const waitMs = Math.max(300, Math.min(2000, Number(timeoutMs) || 1500));
      timer = setTimeout(() => {
        pendingHookReplies.delete(requestId);
        finish(null);
      }, waitMs);
      pendingHookReplies.set(requestId, { kind: "hello", cleanupTimer, resolve: finish });
      postToPage({ source: CONTENT_SOURCE, type: "hello", requestId });
    });
    return hookHelloPromise;
  }

  function onWindowMessage(event) {
    if (!event || event.source !== window) return;
    if (event.origin !== location.origin) return;
    if (!UrlPolicy.isAllowedYouTubeOrigin(location.origin)) return;
    const data = event.data;
    if (!data || typeof data !== "object" || Array.isArray(data) || data.source !== CAPTURE_SOURCE) return;
    if (data.type === "installed") {
      if (!UrlPolicy.isValidHookChannel(hookChannel) && !hookHelloPromise) ensureHookChannel(1200);
      return;
    }
    if (!UrlPolicy.isValidHookChannel(data.channel)) return;
    if (data.type === "hello") {
      if (!data.requestId) return;
      const pending = pendingHookReplies.get(data.requestId);
      if (!pending || pending.kind !== "hello") return;
      pendingHookReplies.delete(data.requestId);
      pending.resolve(data);
      return;
    }
    if (!UrlPolicy.isValidHookChannel(hookChannel) || data.channel !== hookChannel) return;
    if (data.type === "timedtext" && data.entry) {
      if (handleCapturedTimedtext(data.entry, data.replay)) maybeRecoverFromLateCaption();
      return;
    }
    if (!data.requestId) return;
    const pending = pendingHookReplies.get(data.requestId);
    if (!pending) return;
    pendingHookReplies.delete(data.requestId);
    pending.resolve(data);
  }

  globalBag.listen(window, "message", onWindowMessage);

  async function hookRequest(payload, timeoutMs = 2500) {
    const channel = await ensureHookChannel(Math.min(timeoutMs, 1500));
    if (!UrlPolicy.isValidHookChannel(channel)) return null;
    return new Promise((resolve) => {
      const requestId = `ytst-${++hookRequestSeq}`;
      let timer = null;
      const cleanupTimer = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
      };
      timer = setTimeout(() => {
        pendingHookReplies.delete(requestId);
        resolve(null);
      }, timeoutMs);
      pendingHookReplies.set(requestId, {
        kind: "request",
        cleanupTimer,
        resolve: (value) => {
          cleanupTimer();
          resolve(value);
        },
      });
      postToPage({ source: CONTENT_SOURCE, requestId, channel, ...payload });
    });
  }

  function clearPendingHookReplies() {
    for (const pending of pendingHookReplies.values()) {
      if (pending && typeof pending.cleanupTimer === "function") pending.cleanupTimer();
      try {
        if (pending && typeof pending.resolve === "function") pending.resolve(null);
      } catch (_err) {
        /* ignore */
      }
    }
    pendingHookReplies.clear();
  }

  async function requestCapturedFromHook(videoId) {
    if (typeof videoId !== "string" || !UrlPolicy.SAFE_KEY_RE.test(videoId)) return;
    const channel = await ensureHookChannel(1500);
    if (!UrlPolicy.isValidHookChannel(channel)) return;
    postToPage({ source: CONTENT_SOURCE, type: "get-captured", channel, videoId });
  }

  function notifyHookVideo(videoId) {
    const wanted = typeof videoId === "string" && UrlPolicy.SAFE_KEY_RE.test(videoId) ? videoId : "";
    ensureHookChannel(1200)
      .then((channel) => {
        if (!UrlPolicy.isValidHookChannel(channel)) return;
        if (wanted) {
          postToPage({ source: CONTENT_SOURCE, type: "set-video", channel, videoId: wanted });
        } else {
          postToPage({ source: CONTENT_SOURCE, type: "clear-captures", channel });
        }
      })
      .catch(() => {});
  }

  function onPageHide() {
    capturedTimedtext.length = 0;
    capturedTimedtextBytes = 0;
    clearPendingHookReplies();
    if (UrlPolicy.isValidHookChannel(hookChannel)) {
      postToPage({ source: CONTENT_SOURCE, type: "clear-captures", channel: hookChannel });
    }
  }

  function buildJson3Url(baseUrl) {
    try {
      const url = new URL(baseUrl);
      url.searchParams.set("fmt", "json3");
      return url.toString();
    } catch (_err) {
      return baseUrl;
    }
  }

  async function fetchCaptionFromYouTube(url) {
    const res = await sendToBackground({ type: "fetchCaptionTrack", url });
    if (!res || !res.ok) return { text: "", res };
    return { text: res.text || "", res };
  }

  function baseLang(code) {
    return String(code || "").toLowerCase().replace("_", "-").split("-")[0];
  }

  function chooseCaptionTrack(info) {
    const tracks = ((info && info.tracks) || []).filter((track) => track && track.baseUrl);
    if (!tracks.length) return null;
    const original = baseLang(info.defaultAudioLanguage);
    const scored = tracks.map((track, index) => {
      const code = baseLang(track.languageCode);
      const isAuto = track.kind === "asr";
      // Manual captions always beat ASR, then prefer the video's audio language.
      let score = isAuto ? 0 : 1000;
      if (original && code === original) score += isAuto ? 100 : 200;
      if (code === "en") score += 10;
      return { track, score, index };
    });
    scored.sort((a, b) => b.score - a.score || a.index - b.index);
    return scored[0].track;
  }

  // --------------------------------------------------- strategy a: timedtext hook

  function findCapturedCaption(tracks, preferred) {
    let best = null;
    let bestScore = -Infinity;
    for (const entry of capturedTimedtext) {
      const info = captionUrlInfo(entry.url);
      if (!info || info.tlang) continue;
      if (info.v && info.v !== state.videoId) continue;
      const cues = entry.cues || [];
      if (!cues.length) continue;
      const kind = info.kind || "";
      const isAuto = kind === "asr";
      const matchedTrack =
        (tracks || []).find(
          (track) =>
            baseLang(track.languageCode) === baseLang(info.lang) &&
            (track.kind === "asr" ? "asr" : "") === kind
        ) || null;
      let score = isAuto ? 0 : 100;
      if (preferred) {
        if (baseLang(preferred.languageCode) === baseLang(info.lang)) score += 40;
        if ((preferred.kind === "asr" ? "asr" : "") === kind) score += 20;
      }
      score += Math.min(10, cues.length / 1000);
      if (score > bestScore) {
        bestScore = score;
        best = { cues, auto: isAuto, lang: baseLang(info.lang), kind, track: matchedTrack, url: entry.url, chars: entry.text.length };
      }
    }
    return best;
  }

  async function waitForCcButton(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const button = document.querySelector(".ytp-subtitles-button");
      if (button) return button;
      await sleep(150);
    }
    return null;
  }

  async function waitForHookedCaption(info, preferred, gen) {
    const tracks = (info && info.tracks) || [];
    const startedAt = Date.now();
    diag("strategy A start", {
      preferred: preferred ? { lang: preferred.languageCode, kind: preferred.kind || "" } : null,
      capturedCount: capturedTimedtext.length,
      ccPressed: document.querySelector(".ytp-subtitles-button")?.getAttribute("aria-pressed") ?? null,
    });
    let found = findCapturedCaption(tracks, preferred);
    if (!found) {
      // The hook buffers early responses; ask it to replay anything it saw before this script started.
      await requestCapturedFromHook(state.videoId);
      await sleep(80);
      found = findCapturedCaption(tracks, preferred);
    }
    if (found) {
      diag("strategy A success (buffered capture)", {
        ...captionUrlSummary(found.url),
        chars: found.chars,
        cues: found.cues.length,
        lang: found.lang,
        auto: found.auto,
        matchedTrack: !!found.track,
        elapsedMs: Date.now() - startedAt,
      });
      return found;
    }

    const previous = await hookRequest({ type: "get-state" }, 1500);
    diag("hook state", {
      responding: !!previous,
      previousTrack: previous && previous.track ? { lang: previous.track.languageCode, kind: previous.track.kind || "" } : null,
      ccPressed: previous ? previous.button : null,
      capturedCount: previous && typeof previous.captures === "number" ? previous.captures : null,
    });
    if (!previous) {
      diagWarn("hook not responding", {
        hint: "caption-hook.js MAIN-world script did not answer; reload the extension on chrome://extensions and reload the video page.",
      });
    }
    const previousTrack = previous && previous.track ? previous.track : null;
    const buttonBefore = document.querySelector(".ytp-subtitles-button");
    const initialPressed = normalizePressed(
      buttonBefore ? buttonBefore.getAttribute("aria-pressed") : previous ? previous.button : null
    );
    let ccTouched = false;

    // Apply the hiding style and observer BEFORE any player call that could
    // enable CC, so the native caption window never flashes underneath ours.
    hideNativeCaptionsNow();

    try {
      if (preferred) {
        const selected = await hookRequest(
          { type: "select-track", languageCode: preferred.languageCode, kind: preferred.kind || "" },
          1500
        );
        diag("select preferred track", {
          lang: preferred.languageCode,
          kind: preferred.kind || "",
          ok: !!(selected && selected.result && selected.result.ok),
          result: selected && selected.result ? selected.result : null,
        });
      }

      const button = await waitForCcButton(3000);
      if (isStale(gen)) return null;
      if (button && normalizePressed(button.getAttribute("aria-pressed")) !== true) {
        button.click();
        ccTouched = true;
        diag("CC toggled on", { reason: "trigger the player's own timedtext request", willRestore: true });
      } else if (!button) {
        diagWarn("CC button not found", { waitedMs: 3000 });
      }

      const deadline = Date.now() + HOOK_CAPTION_WAIT_MS;
      while (Date.now() < deadline && !isStale(gen)) {
        found = findCapturedCaption(tracks, preferred);
        if (found) break;
        await sleep(250);
      }
    } finally {
      // Restore the track only while this page is still current; a stale
      // generation belongs to a different video and must not be touched.
      if (!isStale(gen) && previousTrack && previousTrack.languageCode) {
        await hookRequest(
          { type: "select-track", languageCode: previousTrack.languageCode, kind: previousTrack.kind || "" },
          1500
        );
      }
      const current = document.querySelector(".ytp-subtitles-button");
      const currentPressed = normalizePressed(current ? current.getAttribute("aria-pressed") : null);
      const action = ccRestoreAction({ initialPressed, currentPressed, didEnable: ccTouched });
      if (action === "turn-off" && current && currentPressed === true) current.click();
      else if (action === "turn-on" && current && currentPressed === false) current.click();
      diag("CC state restored", {
        initialPressed,
        currentPressed,
        didEnable: ccTouched,
        action,
      });
    }
    diag("strategy A result", {
      found: !!found,
      capturedCount: capturedTimedtext.length,
      ccTouched,
      restoredTrack: previousTrack ? { lang: previousTrack.languageCode, kind: previousTrack.kind } : null,
      elapsedMs: Date.now() - startedAt,
    });
    if (found) {
      diag("strategy A success (live capture)", {
        ...captionUrlSummary(found.url),
        chars: found.chars,
        cues: found.cues.length,
        lang: found.lang,
        auto: found.auto,
        matchedTrack: !!found.track,
      });
    }
    return found || null;
  }

  async function fetchDirectCaptionTrack(preferred, gen) {
    if (!preferred || !preferred.baseUrl) return null;
    const urls = [buildJson3Url(preferred.baseUrl)];
    if (urls[0] !== preferred.baseUrl) urls.push(preferred.baseUrl);
    for (const url of urls) {
      diag("strategy A2 direct fetch start", captionUrlSummary(url));
      const fetched = await Promise.race([
        fetchCaptionFromYouTube(url),
        sleep(8000).then(() => ({ text: "", res: null })),
      ]);
      if (isStale(gen)) return null;
      const cues = parseCaptionPayload(fetched.text);
      diag("strategy A2 direct fetch result", {
        ...captionUrlSummary(url),
        ok: !!(fetched.res && fetched.res.ok),
        status: fetched.res ? fetched.res.status : null,
        code: fetched.res ? fetched.res.code || null : null,
        message: fetched.res ? fetched.res.message || null : null,
        chars: fetched.text.length,
        cues: cues.length,
      });
      if (cues.length) {
        return {
          cues,
          auto: preferred.kind === "asr",
          lang: baseLang(preferred.languageCode),
          kind: preferred.kind || "",
          track: preferred,
        };
      }
    }
    return null;
  }

  // ------------------------------------------------ strategy b: transcript panel

  function transcriptSegmentElements() {
    return Array.from(document.querySelectorAll("ytd-transcript-segment-renderer, yt-transcript-segment-renderer"));
  }

  function transcriptPanelOpen() {
    const panel = document.querySelector(
      "ytd-engagement-panel-section-list-renderer[target-id*='transcript'], ytd-transcript-renderer, yt-transcript-renderer"
    );
    if (!panel) return false;
    const visibility = panel.getAttribute("visibility");
    if (visibility) return visibility === "ENGAGEMENT_PANEL_VISIBILITY_EXPANDED";
    return panel.getClientRects().length > 0;
  }

  function findTranscriptButton() {
    const nodes = Array.from(document.querySelectorAll("button, tp-yt-paper-button, yt-button-shape button, ytd-button-renderer button"));
    const labelOf = (el) => `${el.getAttribute("aria-label") || ""} ${el.textContent || ""}`;
    const visible = nodes.filter((el) => /transcript/i.test(labelOf(el)) && el.getClientRects().length > 0);
    const hidden = nodes.filter((el) => /show transcript/i.test(labelOf(el)));
    return visible[0] || hidden[0] || null;
  }

  function descriptionExpandButton() {
    return document.querySelector("tp-yt-paper-button#expand, ytd-text-inline-expander #expand, #description #expand");
  }

  async function openTranscriptPanel(gen) {
    if (transcriptPanelOpen()) return { opened: false, available: true, expanded: false };

    let expanded = false;
    const expand = descriptionExpandButton();
    if (expand) {
      try {
        expand.click();
        expanded = true;
      } catch (_err) {
        /* ignore */
      }
      await sleep(400);
    }
    let button = findTranscriptButton();
    if (!button) {
      const more = document.querySelector("ytd-watch-metadata #description #expand, ytd-watch-metadata tp-yt-paper-button#expand");
      if (more) {
        try {
          more.click();
          expanded = true;
        } catch (_err) {
          /* ignore */
        }
        await sleep(500);
      }
      button = findTranscriptButton();
    }
    if (!button) return { opened: false, available: false, expanded };
    try {
      button.click();
    } catch (_err) {
      return { opened: false, available: false, expanded };
    }
    for (let i = 0; i < 24; i += 1) {
      if (isStale(gen)) return { opened: true, available: false, expanded };
      if (transcriptSegmentElements().length) return { opened: true, available: true, expanded };
      await sleep(250);
    }
    return { opened: true, available: transcriptSegmentElements().length > 0, expanded };
  }

  function closeTranscriptPanel() {
    const panel = document.querySelector(
      "ytd-engagement-panel-section-list-renderer[target-id*='transcript'], ytd-transcript-renderer, yt-transcript-renderer"
    );
    const scope = panel || document;
    const button = scope.querySelector('button[aria-label*="close" i], #visibility-button button');
    if (button) {
      try {
        button.click();
      } catch (_err) {
        /* ignore */
      }
    }
  }

  function parseTranscriptTime(value) {
    const text = normalizeText(value).replace(/[^\d:.,]/g, "").replace(/,/g, ".");
    const match = /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?$/.exec(text);
    if (!match) return null;
    const hours = match[1] ? Number(match[1]) : 0;
    const minutes = Number(match[2]);
    const seconds = Number(match[3]);
    const fraction = match[4] ? Number((match[4] + "00").slice(0, 3)) / 1000 : 0;
    const total = hours * 3600 + minutes * 60 + seconds + fraction;
    return Number.isFinite(total) ? total : null;
  }

  function cueFromTranscriptElement(el) {
    if (!el) return null;
    const timeEl = el.querySelector('.segment-timestamp, [class*="timestamp" i]');
    const textEl = el.querySelector('.segment-text, [class*="segmenttext" i], [class*="segment-text" i]');
    let timeText = timeEl ? timeEl.textContent : "";
    let text = textEl ? textEl.textContent : "";
    if (!normalizeText(text)) {
      const lines = String(el.innerText || "")
        .split(/\n+/)
        .map((line) => line.trim())
        .filter(Boolean);
      if (lines.length >= 2) {
        timeText = timeText || lines[0];
        text = lines.slice(1).join(" ");
      }
    }
    const start = parseTranscriptTime(timeText);
    const cleaned = normalizeText(text);
    if (start === null || !cleaned) return null;
    return { start, text: cleaned };
  }

  async function collectTranscriptCues(gen) {
    for (let i = 0; i < 20 && !transcriptSegmentElements().length; i += 1) {
      if (isStale(gen)) return [];
      await sleep(250);
    }
    const found = new Map();
    let stable = 0;
    for (let round = 0; round < 60; round += 1) {
      if (isStale(gen)) break;
      let added = 0;
      for (const el of transcriptSegmentElements()) {
        const cue = cueFromTranscriptElement(el);
        if (!cue) continue;
        const key = `${cue.start.toFixed(3)}|${cue.text}`;
        if (!found.has(key)) {
          found.set(key, cue);
          added += 1;
        }
      }
      stable = added ? 0 : stable + 1;
      const scroller = document.querySelector(
        "ytd-transcript-segment-list-renderer #segments-container, ytd-transcript-segment-list-renderer, yt-transcript-segment-list-renderer, #segments-container, ytd-engagement-panel-section-list-renderer[target-id*='transcript'] #content"
      );
      if (scroller && scroller.scrollHeight > scroller.clientHeight + 4) {
        const atBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 8;
        if (!atBottom) {
          const step = Math.max(120, Math.round(scroller.clientHeight * 0.8));
          scroller.scrollTop = Math.min(scroller.scrollTop + step, scroller.scrollHeight);
        } else if (stable >= 2) {
          break;
        }
      } else if (stable >= 1) {
        break;
      }
      await sleep(350);
    }
    const sorted = Array.from(found.values()).sort((a, b) => a.start - b.start || a.text.localeCompare(b.text));
    if (!sorted.length) return [];
    const cues = sorted.map((cue, index) => ({
      start: cue.start,
      end: index + 1 < sorted.length ? Math.max(cue.start + 0.2, sorted[index + 1].start) : cue.start + 3,
      text: cue.text,
    }));
    return cleanCues(cues);
  }

  function collapseDescription() {
    const expand = descriptionExpandButton();
    if (expand) {
      try {
        expand.click();
      } catch (_err) {
        /* ignore */
      }
    }
  }

  async function scrapeTranscriptCaption(tracks, gen) {
    const wasOpen = transcriptPanelOpen();
    diag("strategy B start", {
      panelWasOpen: wasOpen,
      segmentElements: transcriptSegmentElements().length,
      tracks: (tracks || []).length,
    });
    let restoreExpanded = false;
    if (!wasOpen) {
      const opened = await openTranscriptPanel(gen);
      if (isStale(gen)) return null;
      diag("strategy B open panel", {
        opened: !!opened.opened,
        available: !!opened.available,
        descriptionExpanded: !!opened.expanded,
      });
      restoreExpanded = Boolean(opened.expanded);
      if (!opened.available) {
        if (opened.opened) closeTranscriptPanel();
        if (restoreExpanded) collapseDescription();
        diagWarn("strategy B unavailable", {
          reason: opened.opened
            ? "transcript panel opened but transcript segments were not found"
            : "transcript panel or Show transcript button not found",
        });
        logLayoutChanged({
          reason: opened.opened
            ? "transcript segments not found after opening panel"
            : "transcript panel or Show transcript button not found",
          panelOpened: !!opened.opened,
          segmentElements: transcriptSegmentElements().length,
        });
        return null;
      }
    }
    const cues = await collectTranscriptCues(gen);
    if (!wasOpen) {
      closeTranscriptPanel();
      if (restoreExpanded) collapseDescription();
    }
    if (!cues.length) {
      diagWarn("strategy B no cues", { segmentElements: transcriptSegmentElements().length });
      logLayoutChanged({
        reason: "transcript panel had no readable segments",
        panelOpened: true,
        segmentElements: transcriptSegmentElements().length,
      });
      return null;
    }
    const list = tracks || [];
    const chosen = list.length ? chooseCaptionTrack({ tracks: list }) : null;
    const manual = list.some((track) => track.kind !== "asr");
    diag("strategy B result", {
      cues: cues.length,
      manual,
      auto: list.length ? !manual : null,
      lang: chosen ? baseLang(chosen.languageCode) : "",
      tracks: list.length,
      firstCue: cues[0],
      lastCue: cues[cues.length - 1],
    });
    return {
      cues,
      auto: list.length ? !manual : null,
      lang: chosen ? baseLang(chosen.languageCode) : "",
      kind: list.length && !manual ? "asr" : "",
    };
  }

  function isStale(gen) {
    return gen !== state.generation;
  }

  // ------------------------------------------------------------------ shadow DOM overlay

  function mk(tag, props, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value === undefined || value === null || value === false) continue;
      if (key === "class") el.className = value;
      else if (key === "text") el.textContent = value;
      else if (key === "style") el.style.cssText = value;
      else el.setAttribute(key, String(value));
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined) continue;
      el.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
    }
    return el;
  }

  function localFontFaceCss() {
    try {
      if (typeof chrome !== "undefined" && chrome && chrome.runtime && typeof chrome.runtime.getURL === "function") {
        const url = chrome.runtime.getURL("fonts/Vazirmatn-Variable.woff2");
        return `@font-face { font-family: "Vazirmatn"; src: url("${url}") format("woff2"); font-weight: 100 900; font-style: normal; font-display: swap; }\n`;
      }
    } catch (_err) {
      /* fall back to system fonts */
    }
    return "";
  }

  function buildUi() {
    const host = document.createElement("div");
    host.id = "ytst-host";
    host.style.cssText = "position:absolute; inset:0; width:100%; height:100%; pointer-events:none; z-index:65; display:block;";
    const root = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = localFontFaceCss() + CSS_TEXT;
    const stage = mk("div", { class: "stage" });

    const original = mk("div", { class: "original", dir: "auto" });
    const translation = mk("div", { class: "translation", dir: "rtl" });
    const box = mk("div", { class: "box", dir: "rtl", "data-bilingual": "false" }, original, translation);
    const subtitles = mk("div", { class: "subtitles", "data-custom": "false" }, box);
    const syncIndicator = mk("div", { class: "sync-indicator", role: "status", "aria-live": "polite", "aria-atomic": "true" });

    const badgeDot = mk("span", { class: "dot" });
    const badgeText = mk("span", { class: "badge-text" });
    const badge = mk("div", { class: "badge", "data-kind": "info" }, badgeDot, badgeText);

    const promptTitle = mk("h3");
    const promptText = mk("p");
    const promptStatus = mk("span", { class: "prompt-status" });
    const promptPercent = mk("span", { class: "prompt-percent" });
    const promptMeta = mk("div", { class: "prompt-meta" }, promptStatus, promptPercent);
    const progressFill = mk("i");
    const progress = mk("div", { class: "progress" }, progressFill);
    const secondaryBtn = mk("button", { class: "secondary", type: "button" });
    const primaryBtn = mk("button", { class: "primary", type: "button" });
    const actions = mk("div", { class: "actions" }, secondaryBtn, primaryBtn);
    const prompt = mk("div", { class: "prompt", role: "dialog", "aria-modal": "false" }, promptTitle, promptText, promptMeta, progress, actions);

    const noticeTitle = mk("div", { class: "notice-title" });
    const noticeClose = mk("button", { class: "notice-close", type: "button", "aria-label": "Dismiss", title: "Dismiss" }, "×");
    const noticeHead = mk("div", { class: "notice-head" }, noticeTitle, noticeClose);
    const noticeText = mk("div", { class: "notice-text" });
    const noticeCommand = mk("pre", { class: "notice-command", dir: "ltr" });
    const noticeAction = mk("div", { class: "notice-action" });
    const noticeActions = mk("div", { class: "notice-actions" });
    const notice = mk(
      "div",
      { class: "notice", role: "alert", "aria-live": "polite" },
      noticeHead,
      noticeText,
      noticeCommand,
      noticeAction,
      noticeActions
    );

    stage.append(subtitles, syncIndicator, badge, notice, prompt);
    root.append(style, stage);

    // Clicks inside our cards must not reach YouTube's player click-to-pause handler.
    const stopPlayerPointer = (event) => {
      event.stopPropagation();
    };
    for (const surface of [notice, prompt]) {
      for (const evt of ["click", "mousedown", "pointerdown", "dblclick"]) {
        surface.addEventListener(evt, stopPlayerPointer);
      }
    }

    bindSubtitleInteractions(box);

    primaryBtn.addEventListener("click", () => {
      const fn = state.promptState && state.promptState.primary;
      if (typeof fn === "function") fn();
    });
    secondaryBtn.addEventListener("click", () => {
      const fn = state.promptState && state.promptState.secondary;
      if (typeof fn === "function") fn();
    });
    noticeClose.addEventListener("click", () => {
      const onDismiss = state.noticeState && state.noticeState.onDismiss;
      hideNotice();
      if (typeof onDismiss === "function") onDismiss();
    });

    subtitles.style.display = "none";
    badge.style.display = "none";
    notice.style.display = "none";
    prompt.style.display = "none";

    state.host = host;
    state.ui = {
      host, root, stage, subtitles, box, original, translation, syncIndicator,
      badge, badgeDot, badgeText,
      notice, noticeTitle, noticeClose, noticeText, noticeCommand, noticeAction, noticeActions,
      prompt, promptTitle, promptText, promptMeta, promptStatus, promptPercent, progress, progressFill, actions, secondaryBtn, primaryBtn,
    };
    return state.ui;
  }

  let nativeCaptionsHidden = false;
  let nativeCaptionObserver = null;
  let nativeCaptionObserverTarget = null;
  let nativeCaptionHeadObserver = null;
  let nativeCaptionSweepScheduled = false;
  let nativeCaptionSweepRaf = null;
  let nativeCaptionSweepTimer = null;

  function ensureNativeCaptionStyle() {
    let style = document.getElementById(NATIVE_CAPTION_STYLE_ID);
    if (!style) {
      style = document.createElement("style");
      style.id = NATIVE_CAPTION_STYLE_ID;
      style.textContent = captionStyleText();
      (document.head || document.documentElement).appendChild(style);
    }
    return style;
  }

  function sweepNativeCaptions() {
    if (!nativeCaptionsHidden) return;
    ensureNativeCaptionStyle();
    for (const node of document.querySelectorAll(CAPTION_SELECTOR)) {
      if (node.classList && !node.classList.contains(NATIVE_CAPTION_HIDDEN_CLASS)) {
        node.classList.add(NATIVE_CAPTION_HIDDEN_CLASS);
      }
    }
  }

  function cancelNativeCaptionSweep() {
    if (nativeCaptionSweepRaf !== null) cancelAnimationFrame(nativeCaptionSweepRaf);
    if (nativeCaptionSweepTimer !== null) clearTimeout(nativeCaptionSweepTimer);
    nativeCaptionSweepRaf = null;
    nativeCaptionSweepTimer = null;
    nativeCaptionSweepScheduled = false;
  }

  function scheduleNativeCaptionSweep() {
    if (nativeCaptionSweepScheduled || !nativeCaptionsHidden) return;
    nativeCaptionSweepScheduled = true;
    const run = () => {
      nativeCaptionSweepRaf = null;
      nativeCaptionSweepTimer = null;
      nativeCaptionSweepScheduled = false;
      if (nativeCaptionsHidden) sweepNativeCaptions();
    };
    if (typeof requestAnimationFrame === "function") nativeCaptionSweepRaf = requestAnimationFrame(run);
    else nativeCaptionSweepTimer = setTimeout(run, 16);
  }

  function mutationNeedsCaptionSweep(records) {
    for (const record of records) {
      if (record.type === "attributes") {
        const target = record.target;
        if (
          target &&
          target.nodeType === 1 &&
          target.matches(CAPTION_SELECTOR) &&
          !target.classList.contains(NATIVE_CAPTION_HIDDEN_CLASS)
        ) {
          return true;
        }
        continue;
      }
      if (record.type !== "childList") continue;
      const target = record.target;
      if (target && target.nodeType === 1 && target.matches(CAPTION_SELECTOR)) return true;
      for (const node of record.addedNodes) {
        if (!node || node.nodeType !== 1) continue;
        if (node.matches(CAPTION_SELECTOR)) return true;
        if (typeof node.querySelector === "function" && node.querySelector(CAPTION_SELECTOR)) return true;
      }
    }
    return false;
  }

  function bindNativeCaptionObservers() {
    if (!nativeCaptionsHidden) return;
    const player = document.getElementById("movie_player") || document.body;
    if (player && (nativeCaptionObserverTarget !== player || !nativeCaptionObserver)) {
      if (nativeCaptionObserver) nativeCaptionObserver.disconnect();
      nativeCaptionObserverTarget = player;
      nativeCaptionObserver = new MutationObserver((records) => {
        if (nativeCaptionsHidden && mutationNeedsCaptionSweep(records)) scheduleNativeCaptionSweep();
      });
      nativeCaptionObserver.observe(player, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["class", "style"],
      });
    }
    const head = document.head || document.documentElement;
    if (head && !nativeCaptionHeadObserver) {
      nativeCaptionHeadObserver = new MutationObserver(() => {
        if (!nativeCaptionsHidden) return;
        // Re-inject if YouTube or another script removes our style tag.
        if (!document.getElementById(NATIVE_CAPTION_STYLE_ID)) ensureNativeCaptionStyle();
        scheduleNativeCaptionSweep();
      });
      nativeCaptionHeadObserver.observe(head, { childList: true });
    }
  }

  function unbindNativeCaptionObservers() {
    if (nativeCaptionObserver) {
      nativeCaptionObserver.disconnect();
      nativeCaptionObserver = null;
    }
    if (nativeCaptionHeadObserver) {
      nativeCaptionHeadObserver.disconnect();
      nativeCaptionHeadObserver = null;
    }
    cancelNativeCaptionSweep();
    nativeCaptionObserverTarget = null;
  }

  function applyNativeCaptionHiding(hidden) {
    nativeCaptionsHidden = Boolean(hidden);
    if (nativeCaptionsHidden) {
      ensureNativeCaptionStyle();
      sweepNativeCaptions();
      bindNativeCaptionObservers();
      return;
    }
    unbindNativeCaptionObservers();
    for (const node of document.querySelectorAll(`.${NATIVE_CAPTION_HIDDEN_CLASS}`)) {
      node.classList.remove(NATIVE_CAPTION_HIDDEN_CLASS);
    }
    const style = document.getElementById(NATIVE_CAPTION_STYLE_ID);
    if (style) style.remove();
  }

  // While the extension is rendering subtitles, hide YouTube's own captions so the two never overlap.
  function syncNativeCaptionOverride(force = false) {
    const shouldHide = shouldHideNativeCaptions({
      enabled: state.settings.enabled,
      videoId: state.videoId,
      mode: state.mode,
    });
    if (shouldHide === nativeCaptionsHidden && !force) {
      if (shouldHide) {
        ensureNativeCaptionStyle();
        bindNativeCaptionObservers();
      }
      return;
    }
    applyNativeCaptionHiding(shouldHide);
  }

  // Called right before we touch the CC button or select a track. Loading mode
  // normally already hides captions, but forcing it here guarantees there is no
  // native flash even if a mode transition is still in flight.
  function hideNativeCaptionsNow() {
    if (!state.settings.enabled || !state.videoId) return;
    if (!nativeCaptionsHidden) {
      applyNativeCaptionHiding(true);
      return;
    }
    ensureNativeCaptionStyle();
    sweepNativeCaptions();
    bindNativeCaptionObservers();
  }

  function setMode(mode) {
    state.mode = mode;
    syncNativeCaptionOverride();
  }

  function getPlayerContainer(video) {
    return (
      (video && (video.closest("#movie_player") || video.closest(".html5-video-player"))) ||
      document.getElementById("movie_player")
    );
  }

  function detectPlayerLayout(player) {
    const fullscreenEl =
      document.fullscreenElement || document.webkitFullscreenElement || null;
    const fullscreen = Boolean(
      (fullscreenEl &&
        player &&
        (fullscreenEl === player || fullscreenEl.contains(player) || player.contains(fullscreenEl))) ||
        (player && player.classList.contains("ytp-fullscreen")) ||
        (document.body && document.body.classList.contains("ytp-fullscreen"))
    );
    const miniplayer = Boolean(
      player && player.closest("ytd-miniplayer, #miniplayer-container, [class*='miniplayer' i]")
    );
    const theater = Boolean(document.querySelector("ytd-watch-flexy[theater], ytd-watch-flexy.theater"));
    return resolvePlayerLayout({ fullscreen, miniplayer, theater });
  }

  function arePlayerControlsShowing(player) {
    if (!player) return false;
    const chromeBottom = player.querySelector(".ytp-chrome-bottom");
    const style =
      chromeBottom && typeof getComputedStyle === "function" ? getComputedStyle(chromeBottom) : null;
    return isPlayerControlsVisible({
      autohide: player.classList.contains("ytp-autohide"),
      hideControls: player.classList.contains("ytp-hide-controls"),
      chromeDisplay: style ? style.display : "",
      chromeVisibility: style ? style.visibility : "",
      chromeOpacity: style ? Number.parseFloat(style.opacity) : null,
    });
  }

  function isAdShowing(player) {
    if (!player) return false;
    const overlay = player.querySelector(".ytp-ad-player-overlay, .ytp-ad-player-overlay-layout");
    let adOverlay = false;
    if (overlay && typeof getComputedStyle === "function") {
      const style = getComputedStyle(overlay);
      adOverlay = style.display !== "none" && style.visibility !== "hidden";
    }
    return isAdBreakActive({
      adShowing: player.classList.contains("ad-showing"),
      adInterrupting: player.classList.contains("ad-interrupting"),
      adOverlay,
    });
  }

  function readPlayerMetrics(player) {
    const rect = player && typeof player.getBoundingClientRect === "function" ? player.getBoundingClientRect() : null;
    const width = (player && player.clientWidth) || (rect && rect.width) || 640;
    const height = (player && player.clientHeight) || (rect && rect.height) || 360;
    return {
      rect,
      width,
      height,
      layout: detectPlayerLayout(player),
      controlsVisible: arePlayerControlsShowing(player),
    };
  }

  function applyCustomSubtitlePlacement(placement) {
    const ui = state.ui;
    if (!ui || !placement) return;
    ui.subtitles.dataset.custom = "true";
    ui.subtitles.style.top = "0px";
    ui.subtitles.style.bottom = "0px";
    ui.subtitles.style.padding = "0";
    ui.box.style.position = "absolute";
    ui.box.style.left = `${placement.leftPx}px`;
    ui.box.style.top = `${placement.topPx}px`;
    ui.box.style.transform = "translate(-50%, -50%)";
  }

  function applyDefaultSubtitlePlacement(bottom) {
    const ui = state.ui;
    if (!ui) return;
    ui.subtitles.dataset.custom = "false";
    ui.subtitles.style.top = "";
    ui.subtitles.style.bottom = `${bottom}px`;
    ui.subtitles.style.padding = "";
    ui.box.style.position = "";
    ui.box.style.left = "";
    ui.box.style.top = "";
    ui.box.style.transform = "";
  }

  function updateSubtitlePlacement(video, container, force = false) {
    const ui = state.ui;
    if (!ui) return;
    const now = typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now();
    if (!force && state.placementCheckedAt && now - state.placementCheckedAt < 100) return;
    state.placementCheckedAt = now;
    const player = container || getPlayerContainer(video);
    if (!player) return;
    const metrics = readPlayerMetrics(player);
    if (state.host && state.host.dataset.layout !== metrics.layout) {
      state.host.dataset.layout = metrics.layout;
    }
    const position =
      state.drag && state.drag.position
        ? state.drag.position
        : state.settings.subtitlePosition;
    if (position) {
      let boxRect = null;
      try {
        boxRect = typeof ui.box.getBoundingClientRect === "function" ? ui.box.getBoundingClientRect() : null;
      } catch (_err) {
        boxRect = null;
      }
      let boxWidth = boxRect && boxRect.width > 0 ? boxRect.width : 0;
      let boxHeight = boxRect && boxRect.height > 0 ? boxRect.height : 0;
      if (!boxWidth) boxWidth = Math.min(Math.max(160, metrics.width - 16), 360);
      if (!boxHeight) boxHeight = 64;
      const placement = resolveSubtitlePlacement({
        position,
        playerWidth: metrics.width,
        playerHeight: metrics.height,
        boxWidth,
        boxHeight,
        controlsVisible: metrics.controlsVisible,
        layout: metrics.layout,
      });
      if (!placement) return;
      const key = `custom|${metrics.layout}|${metrics.controlsVisible ? 1 : 0}|${Math.round(metrics.width)}|${Math.round(metrics.height)}|${Math.round(boxWidth)}|${Math.round(boxHeight)}|${position.x}|${position.y}`;
      if (state.placementKey === key && !force) return;
      state.placementKey = key;
      applyCustomSubtitlePlacement(placement);
      return;
    }
    const bottom = computeSubtitleBottomPx({
      playerHeight: metrics.height,
      controlsVisible: metrics.controlsVisible,
      layout: metrics.layout,
    });
    const key = `default|${metrics.layout}|${metrics.controlsVisible ? 1 : 0}|${bottom}`;
    if (state.placementKey === key && !force) return;
    state.placementKey = key;
    applyDefaultSubtitlePlacement(bottom);
  }

  function bindSubtitleInteractions(box) {
    const stopPlayerClick = (event) => {
      event.stopPropagation();
    };
    box.addEventListener("mousedown", stopPlayerClick);
    box.addEventListener("click", stopPlayerClick);
    box.addEventListener("pointerdown", onSubtitlePointerDown);
    box.addEventListener("pointermove", onSubtitlePointerMove);
    box.addEventListener("pointerup", onSubtitlePointerUp);
    box.addEventListener("pointercancel", onSubtitlePointerCancel);
    box.addEventListener("dblclick", onSubtitleDoubleClick);
  }

  function onSubtitlePointerDown(event) {
    event.stopPropagation();
    if (event.pointerType === "mouse" && event.button !== 0) return;
    if (!state.videoId || !state.settings.enabled || state.drag) return;
    const player = getPlayerContainer(state.video);
    const box = state.ui && state.ui.box;
    if (!player || !box) return;
    const playerRect = typeof player.getBoundingClientRect === "function" ? player.getBoundingClientRect() : null;
    const boxRect = typeof box.getBoundingClientRect === "function" ? box.getBoundingClientRect() : null;
    if (!playerRect || !boxRect || !playerRect.width || !playerRect.height) return;
    state.drag = {
      pointerId: event.pointerId,
      startPointerX: event.clientX,
      startPointerY: event.clientY,
      startCenterX: boxRect.left + boxRect.width / 2 - playerRect.left,
      startCenterY: boxRect.top + boxRect.height / 2 - playerRect.top,
      boxWidth: boxRect.width,
      boxHeight: boxRect.height,
      position: state.settings.subtitlePosition,
      moved: false,
    };
    box.classList.add("dragging");
    try {
      if (typeof box.setPointerCapture === "function") box.setPointerCapture(event.pointerId);
    } catch (_err) {
      /* pointer capture is best-effort */
    }
  }

  function onSubtitlePointerMove(event) {
    const drag = state.drag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    event.stopPropagation();
    const dx = event.clientX - drag.startPointerX;
    const dy = event.clientY - drag.startPointerY;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true;
    if (typeof event.preventDefault === "function") event.preventDefault();
    const player = getPlayerContainer(state.video);
    if (!player) return;
    const metrics = readPlayerMetrics(player);
    const moved = computeDraggedSubtitlePosition({
      startCenterX: drag.startCenterX,
      startCenterY: drag.startCenterY,
      deltaX: dx,
      deltaY: dy,
      playerWidth: metrics.width,
      playerHeight: metrics.height,
      boxWidth: drag.boxWidth,
      boxHeight: drag.boxHeight,
      controlsVisible: metrics.controlsVisible,
      layout: metrics.layout,
    });
    drag.position = moved.position;
    state.placementKey = null;
    applyCustomSubtitlePlacement(moved.placement);
  }

  function finishSubtitleDrag(event, cancelled) {
    const drag = state.drag;
    if (!drag) return;
    if (event && event.pointerId !== undefined && event.pointerId !== drag.pointerId) return;
    if (event && typeof event.stopPropagation === "function") event.stopPropagation();
    const box = state.ui && state.ui.box;
    if (box) {
      box.classList.remove("dragging");
      try {
        if (typeof box.releasePointerCapture === "function" && event && event.pointerId !== undefined) {
          box.releasePointerCapture(event.pointerId);
        }
      } catch (_err) {
        /* pointer capture is best-effort */
      }
    }
    state.drag = null;
    if (!cancelled && drag.moved && drag.position) {
      updateSyncSettings({ subtitlePosition: drag.position });
    } else {
      state.placementKey = null;
      updateSubtitlePlacement(state.video, getPlayerContainer(state.video), true);
    }
  }

  function onSubtitlePointerUp(event) {
    finishSubtitleDrag(event, false);
  }

  function onSubtitlePointerCancel(event) {
    finishSubtitleDrag(event, true);
  }

  function onSubtitleDoubleClick(event) {
    event.preventDefault();
    event.stopPropagation();
    if (state.drag) return;
    updateSyncSettings({ subtitlePosition: null });
  }

  function hideSyncIndicator() {
    if (state.syncIndicatorTimer) {
      clearTimeout(state.syncIndicatorTimer);
      state.syncIndicatorTimer = null;
    }
    state.syncIndicatorToken += 1;
    if (state.ui && state.ui.syncIndicator) state.ui.syncIndicator.classList.remove("show");
  }

  function showSyncIndicator(offset) {
    const ui = state.ui;
    if (!ui || !ui.syncIndicator) return;
    if (state.syncIndicatorTimer) clearTimeout(state.syncIndicatorTimer);
    const token = ++state.syncIndicatorToken;
    ui.syncIndicator.textContent = formatSyncOffset(offset);
    ui.syncIndicator.classList.add("show");
    state.syncIndicatorTimer = setTimeout(() => {
      if (token !== state.syncIndicatorToken) return;
      state.syncIndicatorTimer = null;
      if (state.ui && state.ui.syncIndicator) state.ui.syncIndicator.classList.remove("show");
    }, 1500);
  }

  function saveSyncOffset(videoId, offset) {
    const key = syncOffsetStorageKey(videoId);
    try {
      if (!chromeContextValid() || !chrome.storage || !chrome.storage.local) return;
      const pending = offset === 0
        ? chrome.storage.local.remove(key)
        : chrome.storage.local.set({ [key]: offset });
      if (pending && typeof pending.catch === "function") pending.catch(() => {});
    } catch (_err) {
      /* extension context invalidated; keep in-memory offset */
    }
  }

  async function loadSyncOffset(videoId, gen) {
    const key = syncOffsetStorageKey(videoId);
    let raw = null;
    try {
      if (chromeContextValid() && chrome.storage && chrome.storage.local) {
        const saved = await chrome.storage.local.get(key);
        raw = saved ? saved[key] : null;
      }
    } catch (_err) {
      raw = null;
    }
    if (gen !== state.generation || state.videoId !== videoId) return;
    const offset = normalizeSyncOffset(raw);
    if (offset === state.syncOffset) return;
    state.syncOffset = offset;
    state.renderKey = null;
    if (state.video) renderAt(state.video.currentTime || 0);
  }

  function adjustSyncOffsetBy(delta) {
    if (!state.videoId) return;
    const next = adjustSyncOffset(state.syncOffset, delta);
    state.syncOffset = next;
    state.renderKey = null;
    saveSyncOffset(state.videoId, next);
    if (state.video) renderAt(state.video.currentTime || 0);
    showSyncIndicator(next);
  }

  function handleShortcutKeydown(event) {
    if (state.contextInvalidated) return;
    let editable = isEditableTarget(event.target);
    if (!editable && typeof event.composedPath === "function") {
      try {
        editable = event.composedPath().some((node) => isEditableTarget(node));
      } catch (_err) {
        editable = false;
      }
    }
    const action = matchShortcut(event, {
      shortcutsEnabled: state.settings.shortcutsEnabled,
      watchPage: Boolean(getVideoIdFromUrl()),
      editable,
    });
    if (!action) return;
    if (typeof event.preventDefault === "function") event.preventDefault();
    if (typeof event.stopPropagation === "function") event.stopPropagation();
    if (typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation();
    if (action === SHORTCUT_ACTIONS.toggleSubtitles) {
      updateSyncSettings({ enabled: !state.settings.enabled });
    } else if (action === SHORTCUT_ACTIONS.toggleBilingual) {
      updateSyncSettings({ displayMode: state.settings.displayMode === "both" ? "translated" : "both" });
    } else if (action === SHORTCUT_ACTIONS.offsetDown) {
      adjustSyncOffsetBy(-SYNC_OFFSET_STEP);
    } else if (action === SHORTCUT_ACTIONS.offsetUp) {
      adjustSyncOffsetBy(SYNC_OFFSET_STEP);
    }
  }

  function ensureHost(video) {
    const container = getPlayerContainer(video);
    if (!container) return false;
    if (!state.ui) buildUi();
    if (state.host.parentElement !== container) {
      container.appendChild(state.host);
      state.placementCheckedAt = 0;
    }
    if (state.host.style.display === "none") state.host.style.display = "block";
    syncNativeCaptionOverride();
    updateSubtitlePlacement(video, container);
    applyBadge();
    return true;
  }

  function applyBadge() {
    const ui = state.ui;
    if (!ui) return;
    if (!state.badgeText) {
      ui.badge.style.display = "none";
      return;
    }
    ui.badge.dataset.kind = state.badgeKind || "info";
    const progress = Math.max(0, Math.min(100, Number(state.badgeProgress) || 0));
    ui.badge.style.setProperty("--progress", `${progress}%`);
    ui.badgeText.textContent = state.badgeText;
    ui.badge.style.display = "flex";
  }

  function clearBadge() {
    if (state.badgeTimer) {
      clearTimeout(state.badgeTimer);
      state.badgeTimer = null;
    }
    state.badgeToken += 1;
    state.badgeText = "";
    state.badgeKind = "info";
    state.badgeProgress = 0;
    applyBadge();
  }

  function setBadge(text, kind = "info", opts = {}) {
    if (state.badgeTimer) {
      clearTimeout(state.badgeTimer);
      state.badgeTimer = null;
    }
    const token = ++state.badgeToken;
    state.badgeText = text || "";
    state.badgeKind = kind;
    state.badgeProgress = opts && Number.isFinite(Number(opts.progress)) ? Number(opts.progress) : 0;
    applyBadge();
    if (!state.badgeText) return;
    const autoHideMs =
      opts && opts.autoHideMs != null
        ? Math.max(0, Number(opts.autoHideMs) || 0)
        : kind === "success"
          ? SUCCESS_BADGE_MS
          : 0;
    if (autoHideMs > 0) {
      state.badgeTimer = setTimeout(() => {
        if (state.badgeToken !== token) return;
        state.badgeTimer = null;
        state.badgeText = "";
        state.badgeKind = "info";
        state.badgeProgress = 0;
        applyBadge();
      }, autoHideMs);
    }
  }

  function hideSubtitles() {
    state.renderKey = null;
    if (state.ui) state.ui.subtitles.style.display = "none";
  }

  function hidePrompt() {
    state.promptState = { primary: null, secondary: null };
    if (state.ui) state.ui.prompt.style.display = "none";
  }

  function showPromptCard(cfg) {
    const ui = state.ui;
    if (!ui) return;
    state.promptState = { primary: cfg.onPrimary || null, secondary: cfg.onSecondary || null };
    ui.promptTitle.textContent = cfg.title || "";
    ui.promptText.textContent = cfg.text || "";
    const hasProgress = Number.isFinite(cfg.progress);
    const hasButtons = Boolean(cfg.primaryLabel || cfg.secondaryLabel);
    ui.promptMeta.style.display = hasProgress ? "flex" : "none";
    ui.progress.style.display = hasProgress ? "block" : "none";
    if (hasProgress) {
      const pct = Math.max(0, Math.min(100, Math.round(cfg.progress)));
      ui.promptStatus.textContent = cfg.status || "";
      ui.promptPercent.textContent = `${pct}%`;
      ui.progressFill.style.width = `${pct}%`;
    }
    ui.actions.style.display = hasButtons ? "flex" : "none";
    ui.primaryBtn.style.display = cfg.primaryLabel ? "" : "none";
    ui.secondaryBtn.style.display = cfg.secondaryLabel ? "" : "none";
    if (cfg.primaryLabel) ui.primaryBtn.textContent = cfg.primaryLabel;
    if (cfg.secondaryLabel) ui.secondaryBtn.textContent = cfg.secondaryLabel;
    ui.prompt.style.display = "block";
  }

  // ------------------------------------------------------------------ dismissible notices / recovery

  function hideNotice() {
    if (state.noticeTimer) {
      clearTimeout(state.noticeTimer);
      state.noticeTimer = null;
    }
    state.noticeToken += 1;
    state.noticeState = null;
    if (state.ui && state.ui.notice) state.ui.notice.style.display = "none";
  }

  function hideRetryNotice() {
    if (state.noticeState && state.noticeState.kind === "retry") hideNotice();
  }

  function renderNotice(cfg = {}) {
    const ui = state.ui;
    if (!ui || !ui.notice) return null;
    if (state.noticeTimer) {
      clearTimeout(state.noticeTimer);
      state.noticeTimer = null;
    }
    const token = ++state.noticeToken;
    const severity = cfg.severity === "warning" || cfg.severity === "info" ? cfg.severity : "error";
    const title = cfg.title || "";
    const message = cfg.message || "";
    const command = typeof cfg.command === "string" ? cfg.command.trim() : "";
    const actionText = cfg.actionText || "";
    const buttons = Array.isArray(cfg.buttons) ? cfg.buttons.filter(Boolean) : [];
    state.noticeState = {
      kind: cfg.kind || "notice",
      token,
      code: cfg.code || "",
      onDismiss: typeof cfg.onDismiss === "function" ? cfg.onDismiss : null,
    };
    ui.notice.dataset.severity = severity;
    ui.notice.dataset.code = cfg.code || "";
    ui.notice.setAttribute("dir", uiLang() === "fa" ? "rtl" : "ltr");
    ui.noticeTitle.textContent = title;
    ui.noticeTitle.style.display = title ? "block" : "none";
    ui.noticeText.textContent = message;
    ui.noticeText.style.display = message ? "block" : "none";
    ui.noticeCommand.textContent = command;
    ui.noticeCommand.style.display = command ? "block" : "none";
    ui.noticeAction.textContent = actionText;
    ui.noticeAction.style.display = actionText ? "block" : "none";
    ui.noticeActions.textContent = "";
    for (const item of buttons) {
      const btn = mk("button", { type: "button", class: item.primary ? "primary" : "secondary" }, item.label || tr("dismiss"));
      btn.addEventListener("click", () => {
        if (typeof item.onClick === "function") item.onClick();
        else hideNotice();
      });
      ui.noticeActions.appendChild(btn);
    }
    ui.noticeActions.style.display = buttons.length ? "flex" : "none";
    ui.noticeClose.setAttribute("aria-label", tr("dismiss"));
    ui.noticeClose.title = tr("dismiss");
    ui.notice.style.display = "block";
    const autoHideMs = Number.isFinite(Number(cfg.autoHideMs)) ? Math.max(0, Number(cfg.autoHideMs)) : 0;
    if (autoHideMs > 0) {
      state.noticeTimer = setTimeout(() => {
        if (state.noticeState && state.noticeState.token === token) hideNotice();
      }, autoHideMs);
    }
    return token;
  }

  function showErrorNotice(code, opts = {}) {
    const cat = currentCatalogue();
    const lang = uiLang();
    const canonical = normalizeCode(code || "unknown_error", cat);
    if (state.contextInvalidated && canonical !== "extension_context_invalidated") return null;
    if (!state.ui || !state.host || !state.host.parentElement) ensureNoticeHost();
    const variant = opts.variant || null;
    const status = Number.isFinite(Number(opts.status)) ? Number(opts.status) : null;
    const info = recoveryFor(canonical, {
      catalogue: cat,
      lang,
      variant,
      status,
      surface: opts.surface || "translation",
      rawCode: opts.rawCode || null,
    });
    if (!state.contextInvalidated || info.code === "extension_context_invalidated") {
      state.lastError = {
        code: info.code,
        rawCode: opts.rawCode || info.rawCode || null,
        variant: info.variant || null,
        status: info.status,
        at: Date.now(),
      };
    }
    const buttons = [];
    for (const btn of info.buttons) {
      if (btn.id === "reload") {
        buttons.push({
          ...btn,
          onClick: () => {
            try {
              location.reload();
            } catch (_err) {
              /* ignore */
            }
          },
        });
      } else if (btn.id === "retry") {
        buttons.push({
          ...btn,
          onClick: () => {
            hideNotice();
            if (typeof opts.onRetry === "function") opts.onRetry();
          },
        });
      } else if (btn.id === "resume") {
        buttons.push({
          ...btn,
          onClick: () => {
            hideNotice();
            if (typeof opts.onResume === "function") opts.onResume();
          },
        });
      } else if (btn.id === "generate") {
        buttons.push({
          ...btn,
          onClick: () => {
            hideNotice();
            if (typeof opts.onGenerate === "function") opts.onGenerate();
          },
        });
      } else if (btn.id === "confirm") {
        buttons.push({
          ...btn,
          onClick: () => {
            hideNotice();
            if (typeof opts.onConfirm === "function") opts.onConfirm();
          },
        });
      } else if (btn.id === "cancel") {
        buttons.push({
          ...btn,
          onClick: () => {
            hideNotice();
            if (typeof opts.onCancel === "function") opts.onCancel();
          },
        });
      } else {
        buttons.push(btn);
      }
    }
    buttons.push({ id: "dismiss", label: tr("dismiss"), secondary: true, onClick: hideNotice });
    const onboarding = info.code === "backend_unreachable";
    const onboardingCommand = onboarding && info.command ? info.command : "";
    const warningMessages = Array.isArray(opts.warningMessages) ? opts.warningMessages.filter(Boolean) : [];
    const actionText =
      opts.actionText != null
        ? opts.actionText
        : onboardingCommand
          ? tr("backendOnboardingHint")
          : [info.action, ...warningMessages.map((text) => `⚠ ${text}`)].filter(Boolean).join("\n");
    renderNotice({
      code: info.code,
      kind: "error",
      severity: info.severity === "info" ? "info" : info.severity === "warning" ? "warning" : "error",
      title: opts.title || (onboarding ? tr("backendOnboardingTitle") : ""),
      message: opts.message || info.message,
      command: onboardingCommand,
      actionText,
      buttons,
      autoHideMs: opts.autoHideMs != null ? opts.autoHideMs : info.autoHideMs,
    });
    diag("UI error notice", {
      code: info.code,
      variant: info.variant || null,
      status: info.status,
      surface: opts.surface || "translation",
    });
    return info;
  }

  function displayWarnings(warnings) {
    if (state.contextInvalidated) return;
    if (!Array.isArray(warnings) || !warnings.length) return;
    const cat = currentCatalogue();
    const lang = uiLang();
    const fresh = [];
    const seen = new Set();
    for (const warning of warnings) {
      if (!warning) continue;
      const raw = typeof warning === "object" ? warning : { code: warning };
      const code = normalizeCode(raw.code || raw, cat);
      if (state.warningSeen.has(code) || seen.has(code)) continue;
      seen.add(code);
      state.warningSeen.add(code);
      fresh.push(warningInfo({ ...raw, code }, { catalogue: cat, lang }));
    }
    if (!fresh.length) return;
    const messages = [];
    const actions = [];
    let autoHideMs = 0;
    for (const item of fresh) {
      if (item.message && !messages.includes(item.message)) messages.push(item.message);
      if (item.action && !actions.includes(item.action)) actions.push(item.action);
      autoHideMs = Math.max(autoHideMs, item.autoHideMs || 0);
    }
    renderNotice({
      code: fresh[0].code,
      kind: "warning",
      severity: fresh.every((item) => item.severity === "info") ? "info" : "warning",
      message: messages.join("\n"),
      actionText: actions.join("\n"),
      buttons: [{ id: "dismiss", label: tr("dismiss"), secondary: true, onClick: hideNotice }],
      autoHideMs: autoHideMs || 9000,
    });
  }

  function handleContextInvalidation() {
    if (state.contextInvalidated) return;
    state.contextInvalidated = true;
    state.generation += 1;
    setMode("error");
    hideSubtitles();
    hidePrompt();
    clearBadge();
    stopRenderLoop();
    showErrorNotice("extension_context_invalidated", { surface: "translation" });
  }

  async function waitBeforeRetry({ delayMs, gen, code, status }) {
    const cat = currentCatalogue();
    const lang = uiLang();
    const canonical = normalizeCode(code, cat);
    const rateLimited = canonical === "rate_limited" || (canonical === "quota_exceeded" && Number(status) === 429);
    const labelKey = rateLimited ? "rateLimitedIn" : "retryingIn";
    const deadline = Date.now() + Math.max(0, Number(delayMs) || 0);
    if (deadline <= Date.now()) return false;
    const cancel = { cancelled: false };
    let remaining = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
    renderNotice({
      code: canonical,
      kind: "retry",
      severity: "warning",
      message: uiText(cat, lang, labelKey, { seconds: remaining }),
      buttons: [
        {
          id: "dismiss",
          label: uiText(cat, lang, "dismiss"),
          secondary: true,
          onClick: () => {
            cancel.cancelled = true;
            hideNotice();
          },
        },
      ],
      autoHideMs: 0,
      onDismiss: () => {
        cancel.cancelled = true;
      },
    });
    while (Date.now() < deadline) {
      const step = Math.min(250, Math.max(0, deadline - Date.now()));
      await sleep(step);
      if (cancel.cancelled || isStale(gen)) return true;
      const nextRemaining = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
      if (nextRemaining !== remaining) {
        remaining = nextRemaining;
        if (state.noticeState && state.noticeState.kind === "retry" && state.ui) {
          state.ui.noticeText.textContent = uiText(cat, lang, labelKey, { seconds: remaining });
        }
      }
    }
    return cancel.cancelled || isStale(gen);
  }

  async function requestWithRetry(method, path, body, timeoutMs, opts = {}) {
    const gen = opts.gen;
    const maxAttempts = Number.isFinite(Number(opts.maxAttempts)) ? Math.max(1, Number(opts.maxAttempts)) : 3;
    const idempotent = opts.idempotent != null ? !!opts.idempotent : isIdempotentRequest(method, path);
    const cat = currentCatalogue();
    for (let attempt = 1; ; attempt += 1) {
      if (isStale(gen)) return { ok: false, status: 0, code: "stale", cancelled: true };
      const res = await api(method, path, body, timeoutMs);
      if (isStale(gen)) return { ok: false, status: 0, code: "stale", cancelled: true };
      if (res && res.ok) {
        hideRetryNotice();
        return res;
      }
      const failure = failureFromResponse(res);
      if (failure.code === "extension_context_invalidated") {
        handleContextInvalidation();
        return res;
      }
      const canRetry = shouldAutoRetry({
        code: failure.code,
        status: failure.status,
        retryAfter: failure.retryAfter,
        attempt,
        maxAttempts,
        idempotent,
        catalogue: cat,
      });
      if (!canRetry) {
        hideRetryNotice();
        return res;
      }
      const delayMs = retryDelayMs({
        code: failure.code,
        status: failure.status,
        retryAfter: failure.retryAfter,
        attempt,
        baseMs: 1000,
        maxMs: 8000,
      });
      const cancelled = await waitBeforeRetry({
        delayMs,
        gen,
        code: failure.code,
        status: failure.status,
      });
      if (cancelled || isStale(gen)) {
        if (state.noticeState && state.noticeState.kind === "retry") hideNotice();
        return { ok: false, status: 0, code: "cancelled", cancelled: true };
      }
    }
  }

  async function fetchBackendConfig(gen) {
    if (state.backendConfig) return state.backendConfig;
    const res = await api("GET", "/config", undefined, 4000);
    if (isStale(gen) || state.contextInvalidated) return null;
    if (res && res.ok && res.data && Number.isFinite(Number(res.data.max_video_minutes))) {
      state.backendConfig = {
        ...res.data,
        max_video_minutes: Number(res.data.max_video_minutes),
      };
      return state.backendConfig;
    }
    return null;
  }

  function hideOverlay() {
    hideSubtitles();
    hidePrompt();
    hideNotice();
    clearBadge();
    if (state.ui) state.ui.prompt.style.display = "none";
    if (state.host) state.host.style.display = "none";
    syncNativeCaptionOverride();
  }

  function clearErrorUi() {
    state.lastError = null;
    if (state.noticeState && state.noticeState.kind === "error") hideNotice();
  }

  function ensureNoticeHost() {
    if (!state.ui || !state.host) buildUi();
    if (state.host && !state.host.parentElement) {
      const container =
        (state.video && getPlayerContainer(state.video)) ||
        document.getElementById("movie_player") ||
        document.querySelector(".html5-video-player") ||
        document.body;
      if (container) container.appendChild(state.host);
    }
    if (state.host) state.host.style.display = "block";
  }

  function applySubtitleStyle() {
    const ui = state.ui;
    if (!ui) return;
    const visual = computeSubtitleVisualStyle(state.settings);
    const rtl = languageInfo(state.settings.targetLang).rtl;
    ui.box.style.fontSize = `${visual.fontSizePx}px`;
    ui.box.style.color = visual.textColor;
    ui.box.style.backgroundColor = visual.backgroundRgba;
    ui.box.setAttribute("dir", rtl ? "rtl" : "ltr");
    ui.box.setAttribute("data-bilingual", state.settings.displayMode === "both" ? "true" : "false");
    ui.original.style.fontSize = `${visual.originalFontSizePx}px`;
    ui.original.style.opacity = String(visual.originalOpacity);
    ui.original.style.fontWeight = String(visual.originalWeight);
    ui.original.style.textShadow = visual.textShadow;
    ui.original.setAttribute("dir", "auto");
    ui.translation.style.fontWeight = String(visual.translationWeight);
    ui.translation.style.textShadow = visual.textShadow;
    ui.translation.setAttribute("dir", rtl ? "rtl" : "ltr");
  }

  // ------------------------------------------------------------------ cue matching & rendering

  function findCueIndex(cues, t) {
    let lo = 0;
    let hi = cues.length - 1;
    let best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cues[mid].start <= t + 0.04) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best;
  }

  function cueAt(cues, t) {
    const idx = findCueIndex(cues, t);
    if (idx < 0) return null;
    for (let i = idx; i >= 0 && i >= idx - 4; i -= 1) {
      const cue = cues[i];
      if (cue.start <= t + 0.04 && t < cue.end + 0.04) return cue;
    }
    return null;
  }

  function renderAt(time) {
    const ui = state.ui;
    if (!ui || !state.settings.enabled) return;
    const player = (state.host && state.host.parentElement) || getPlayerContainer(state.video);
    const adPlaying = isAdShowing(player);
    const t = Number.isFinite(time) ? time : 0;
    const lookupTime = subtitleLookupTime(t, state.syncOffset);
    const cue = !adPlaying && state.sourceCues.length ? cueAt(state.sourceCues, lookupTime) : null;

    let originalText = "";
    let translatedText = "";
    if (cue) {
      originalText = state.sourceKind === "generated_translated" ? "" : cue.text || "";
      if (state.translated.has(cue.id)) {
        translatedText = normalizeDisplayText(state.translated.get(cue.id));
      } else if (state.failedCueIds && state.failedCueIds.has(cue.id)) {
        // A failed cue falls back to its source text instead of disappearing.
        translatedText = normalizeDisplayText(cue.text || "");
      } else {
        translatedText = "";
      }
    }
    const content = prepareSubtitleText({
      displayMode: state.settings.displayMode,
      original: originalText,
      translated: translatedText,
    });
    const showOriginal = state.settings.displayMode === "both" && content.original !== "";
    const showTranslated = content.translated !== "";

    if (!cue || (!showOriginal && !showTranslated)) {
      const hiddenKey = Performance.buildRenderKey({});
      if (state.renderKey !== hiddenKey) {
        state.renderKey = hiddenKey;
        ui.subtitles.style.display = "none";
      }
      return;
    }

    const key = Performance.buildRenderKey({
      cueId: cue.id,
      showOriginal,
      showTranslated,
      original: content.original,
      translated: content.translated,
      settings: state.settings,
    });
    if (key === "hidden" || key === state.renderKey) return;
    state.renderKey = key;

    applySubtitleStyle();
    ui.original.textContent = content.original;
    ui.translation.textContent = content.translated;
    ui.original.style.display = showOriginal ? "" : "none";
    ui.translation.style.display = showTranslated ? "" : "none";
    ui.original.style.marginBottom = showOriginal && showTranslated ? "2px" : "0";
    ui.subtitles.style.display = "flex";
    state.placementKey = null;
    state.placementCheckedAt = 0;
    updateSubtitlePlacement(state.video, player, true);
  }

  function resolveActiveVideo() {
    if (state.video && state.video.isConnected) return state.video;
    return document.querySelector("#movie_player video, .html5-video-player video, ytd-player video");
  }

  function bindVideoEvents(video) {
    if (!video || state.boundVideo === video || !state.navBag) return;
    state.boundVideo = video;
    const bag = state.navBag;
    const restart = () => {
      if (state.settings.enabled && state.videoId) startRenderLoop();
    };
    bag.listen(video, "play", restart);
    bag.listen(video, "playing", restart);
    bag.listen(video, "pause", () => {
      stopRenderLoop();
      renderNow();
    });
    bag.listen(video, "ended", () => {
      stopRenderLoop();
      renderNow();
    });
    bag.listen(video, "seeked", () => {
      renderNow();
      reprioritizeTranslationOnSeek();
    });
    bag.listen(video, "timeupdate", () => {
      renderNow();
    });
  }

  function renderNow() {
    if (!state.settings.enabled || !state.videoId) return;
    if (typeof document !== "undefined" && document.hidden === true) return;
    const video = resolveActiveVideo();
    if (!video) return;
    state.video = video;
    if (!ensureHost(video)) return;
    bindVideoEvents(video);
    renderAt(video.currentTime || 0);
  }

  function renderTick() {
    state.rafId = null;
    if (!state.settings.enabled || !state.videoId) return;
    const video = resolveActiveVideo();
    if (!video) return;
    state.video = video;
    bindVideoEvents(video);
    const hasHost = ensureHost(video);
    if (hasHost) renderAt(video.currentTime);
    const hidden = typeof document !== "undefined" && document.hidden === true;
    const running =
      hasHost &&
      Performance.shouldRunRenderLoop({
        enabled: state.settings.enabled,
        videoId: state.videoId,
        hasVideo: true,
        paused: video.paused === true,
        hidden,
      });
    if (running) state.rafId = requestAnimationFrame(renderTick);
  }

  function startRenderLoop() {
    if (!state.settings.enabled || !state.videoId) return;
    if (state.rafId !== null) return;
    const video = resolveActiveVideo();
    if (!video) return;
    state.video = video;
    if (!ensureHost(video)) return;
    bindVideoEvents(video);
    const hidden = typeof document !== "undefined" && document.hidden === true;
    const running = Performance.shouldRunRenderLoop({
      enabled: state.settings.enabled,
      videoId: state.videoId,
      hasVideo: true,
      paused: video.paused === true,
      hidden,
    });
    if (running) state.rafId = requestAnimationFrame(renderTick);
    else renderAt(video.currentTime || 0);
  }

  function stopRenderLoop() {
    if (state.rafId !== null) cancelAnimationFrame(state.rafId);
    state.rafId = null;
  }

  // ------------------------------------------------------------------ translations

  function resetPageState() {
    if (state.translationRun) state.translationRun.active = false;
    state.translationRun = null;
    if (state.navBag) state.navBag.dispose();
    state.navBag = Performance.createCleanupBag();
    state.boundVideo = null;
    clearPendingHookReplies();
    unbindNativeCaptionObservers();
    stopRenderLoop();
    state.cachedLookup = null;
    state.cacheSaveChain = Promise.resolve();
    hideNotice();
    state.sourceCues = [];
    state.sourceKind = null;
    state.translated = new Map();
    state.failedCueIds = new Set();
    state.renderKey = null;
    state.placementKey = null;
    state.placementCheckedAt = 0;
    clearBadge();
    state.promptState = { primary: null, secondary: null };
    state.captionMeta = null;
    state.lastError = null;
    state.warningSeen = new Set();
    state.backendConfig = null;
    state.videoInfo = null;
    state.playerInfoError = null;
    state.lastGenerationOptions = null;
    state.generationAutoRetries = 0;
    state.syncOffset = 0;
    state.drag = null;
    hideSyncIndicator();
    capturedTimedtext.length = 0;
    capturedTimedtextBytes = 0;
    if (state.ui) {
      state.ui.subtitles.style.display = "none";
      state.ui.prompt.style.display = "none";
      if (state.ui.box) state.ui.box.classList.remove("dragging");
    }
  }

  const TRANSLATE_MODEL_STORAGE_KEY = "ytstTranslateModel";

  function cacheLookupKey(videoId, targetLang) {
    return `${videoId || ""}|${CacheApi.normalizeTargetLang(targetLang)}`;
  }

  function persistTranslateModel(model) {
    try {
      if (!chromeContextValid() || !chrome.storage || !chrome.storage.local) return;
      const pending = chrome.storage.local.set({ [TRANSLATE_MODEL_STORAGE_KEY]: model });
      if (pending && typeof pending.catch === "function") pending.catch(() => {});
    } catch (_err) {
      /* ignore */
    }
  }

  async function loadPersistedTranslateModel() {
    try {
      if (!chromeContextValid() || !chrome.storage || !chrome.storage.local) return "";
      const saved = await chrome.storage.local.get(TRANSLATE_MODEL_STORAGE_KEY);
      const model = saved && typeof saved[TRANSLATE_MODEL_STORAGE_KEY] === "string"
        ? saved[TRANSLATE_MODEL_STORAGE_KEY].trim()
        : "";
      return model;
    } catch (_err) {
      return "";
    }
  }

  async function resolveTranslateModel(gen) {
    if (state.translateModel) return state.translateModel;
    const res = await api("GET", "/status", undefined, 3000);
    if (isStale(gen) || state.contextInvalidated) return state.translateModel || null;
    const model =
      res && res.ok && res.data && typeof res.data.translate_model === "string"
        ? res.data.translate_model.trim()
        : "";
    if (model) {
      state.translateModel = model;
      persistTranslateModel(model);
    }
    return state.translateModel || null;
  }

  async function lookupCachedEntry(gen, videoId, targetLang) {
    if (!videoId || !targetLang || !chromeContextValid()) return null;
    const res = await sendToBackground({
      type: "cacheGet",
      videoId,
      targetLang,
      model: state.translateModel || null,
    });
    if (isStale(gen) || state.contextInvalidated) return null;
    if (!res || !res.ok || !res.entry) return null;
    const entry = CacheApi.normalizeCachedEntry(res.entry);
    if (!entry || !entry.cues.length) return null;
    if (entry.videoId !== videoId || entry.targetLang !== CacheApi.normalizeTargetLang(targetLang)) return null;
    return entry;
  }

  function applyCachedEntry(cached, cues) {
    state.sourceCues = cues;
    state.sourceKind = cached.sourceKind || "captions";
    state.captionMeta = cached.captionMeta || null;
    const merged = CacheApi.mergeCachedTranslations(cues, cached);
    state.translated = merged.map;
    state.failedCueIds = new Set(merged.failedIds || []);
    if (cached.model) state.translateModel = cached.model;
    state.renderKey = null;
    setMode("ready");
    clearErrorUi();
    setBadge(tr("subtitlesReady"), "success");
    renderNow();
  }

  function pickNextBatch(limit, excludedIds) {
    if (!state.settings.enabled) return [];
    const now = state.video && Number.isFinite(state.video.currentTime) ? state.video.currentTime : 0;
    return Performance.pickTranslationBatch(state.sourceCues, state.translated, {
      currentTime: now,
      limit,
      excludedIds: excludedIds || null,
    });
  }

  function excludedCueIdsForRun(run) {
    const excluded = new Set();
    if (!run) return excluded;
    for (const id of run.inFlightIds || []) excluded.add(id);
    for (const id of run.failedIds || []) excluded.add(id);
    return excluded;
  }

  function updateTranslationBadge() {
    if (!state.settings.enabled) return;
    const total = state.sourceCues.length;
    const runFailed = state.translationRun && state.translationRun.failedIds
      ? state.translationRun.failedIds.size
      : 0;
    const done = Math.min(total, state.translated.size + runFailed);
    const progress = total > 0 ? Math.round((done / total) * 100) : 0;
    setBadge(tr("translatingSubtitles", { done, total }), "progress", { progress });
  }

  function createTranslationRun(gen) {
    if (state.translationRun) state.translationRun.active = false;
    const run = {
      gen,
      active: true,
      failed: false,
      inFlightIds: new Set(),
      failedIds: new Set(),
      priorityPromise: null,
      priorityAgain: false,
      modelPromise: resolveTranslateModel(gen),
    };
    state.translationRun = run;
    return run;
  }

  function enqueueCacheSave(gen, run) {
    const target = run || state.translationRun;
    const task = async () => {
      if (isStale(gen) || state.contextInvalidated) return;
      if (!state.videoId || !state.sourceCues.length || !chromeContextValid()) return;
      const model = target && target.modelPromise ? await target.modelPromise : await resolveTranslateModel(gen);
      if (!model) return;
      if (isStale(gen) || state.contextInvalidated) return;
      const translations = {};
      const statuses = {};
      for (const cue of state.sourceCues) {
        const key = String(cue.id);
        if (state.translated.has(cue.id)) {
          statuses[key] = "ok";
          translations[key] = String(state.translated.get(cue.id) == null ? "" : state.translated.get(cue.id));
        } else {
          // Failed or not-yet-translated cues stay explicitly retryable on next load.
          statuses[key] = "failed";
        }
      }
      const res = await sendToBackground({
        type: "cachePut",
        videoId: state.videoId,
        targetLang: state.settings.targetLang,
        model,
        cues: state.sourceCues.map((cue) => ({ id: cue.id, start: cue.start, end: cue.end, text: cue.text })),
        translations,
        statuses,
        sourceKind: state.sourceKind,
        captionMeta: state.captionMeta,
      });
      if (!res || !res.ok) diagWarn("cache write skipped", { videoId: state.videoId });
    };
    const chain = (state.cacheSaveChain || Promise.resolve()).then(task).catch(() => {});
    state.cacheSaveChain = chain;
    return chain;
  }

  function handleTranslationFailure(gen, run, res) {
    if (isStale(gen) || state.contextInvalidated || !run || !run.active || run.failed) return;
    const failure = failureFromResponse(res);
    if (failure.code === "extension_context_invalidated") return;
    run.failed = true;
    run.active = false;
    setMode("error");
    hideSubtitles();
    clearBadge();
    showErrorNotice(failure.code, {
      variant: failure.variant,
      status: failure.status,
      rawCode: failure.rawCode,
      surface: "translation",
      onRetry: () => {
        if (!isStale(gen) && !state.contextInvalidated) beginTranslation(gen);
      },
    });
    diag("FINAL", {
      videoId: state.videoId,
      decision: "error",
      reason: "translation request failed",
      code: failure.code,
      status: failure.status,
    });
  }

  function markCueFailed(cueId, run) {
    const id = Number(cueId);
    if (!Number.isInteger(id) || id <= 0) return;
    state.translated.delete(id);
    state.failedCueIds.add(id);
    if (run && run.failedIds) run.failedIds.add(id);
  }

  function markCueTranslated(cueId, text) {
    const id = Number(cueId);
    if (!Number.isInteger(id) || id <= 0) return;
    state.translated.set(id, normalizeDisplayText(text));
    state.failedCueIds.delete(id);
  }

  async function translateBatch(gen, run, batch) {
    for (const cue of batch) run.inFlightIds.add(cue.id);
    try {
      const res = await requestWithRetry(
        "POST",
        "/translate-cues",
        {
          video_id: state.videoId,
          target_lang: state.settings.targetLang,
          cues: batch.map((cue) => ({ id: cue.id, start: cue.start, end: cue.end, text: cue.text })),
        },
        300000,
        { gen, maxAttempts: 1 }
      );
      if (isStale(gen) || state.contextInvalidated || !run.active) return { cancelled: true };
      if (res && res.cancelled) return { cancelled: true };
      if (!res || !res.ok) return { ok: false, res };
      if (res.data && Array.isArray(res.data.warnings)) displayWarnings(res.data.warnings);
      const batchIds = new Set(batch.map((cue) => Number(cue.id)));
      const returned = new Set();
      for (const item of (res.data && res.data.cues) || []) {
        if (!item || typeof item !== "object") continue;
        const id = Number(item.id);
        if (!batchIds.has(id)) continue;
        returned.add(id);
        if (item.status === "ok") {
          markCueTranslated(id, item.text);
        } else {
          markCueFailed(id, run);
        }
      }
      for (const rawId of (res.data && res.data.failed_cue_ids) || []) {
        const id = Number(rawId);
        if (batchIds.has(id)) markCueFailed(id, run);
      }
      // Never loop forever or cache empties if the backend omitted a cue.
      for (const cue of batch) {
        const id = Number(cue.id);
        if (!returned.has(id)) markCueFailed(id, run);
      }
      updateTranslationBadge();
      renderNow();
      return { ok: true, res };
    } finally {
      for (const cue of batch) run.inFlightIds.delete(cue.id);
    }
  }

  async function translationMainLoop(gen, run) {
    let first = true;
    while (!isStale(gen) && run.active && !state.contextInvalidated) {
      const missingCount = state.sourceCues.reduce(
        (count, cue) => count + (state.translated.has(cue.id) || run.failedIds.has(cue.id) ? 0 : 1),
        0
      );
      if (!missingCount) break;
      const batch = pickNextBatch(first ? FIRST_BATCH_SIZE : BATCH_SIZE, excludedCueIdsForRun(run));
      if (!batch.length) {
        if (run.priorityPromise) {
          await run.priorityPromise;
          continue;
        }
        break;
      }
      first = false;
      const result = await translateBatch(gen, run, batch);
      if (!result || result.cancelled) return;
      if (result.ok === false) {
        handleTranslationFailure(gen, run, result.res);
        return;
      }
      await enqueueCacheSave(gen, run);
      if (isStale(gen) || !run.active || state.contextInvalidated) return;
    }
    if (isStale(gen) || !run.active || state.contextInvalidated) return;
    if (run.priorityPromise) await run.priorityPromise;
    if (isStale(gen) || !run.active || state.contextInvalidated) return;
    const allDone =
      state.sourceCues.length > 0 &&
      state.sourceCues.every((cue) => state.translated.has(cue.id) || run.failedIds.has(cue.id));
    if (!allDone) return;
    clearErrorUi();
    setMode("ready");
    await enqueueCacheSave(gen, run);
    if (isStale(gen) || !run.active || state.contextInvalidated) return;
    setBadge(tr("subtitlesReady"), "success");
  }

  // Launched on seek: translate the cues at the new position immediately even
  // while the main loop is still waiting for an older batch to finish.
  function reprioritizeTranslationOnSeek() {
    const run = state.translationRun;
    if (!run || !run.active || isStale(run.gen) || state.contextInvalidated) return;
    if (!state.settings.enabled || !state.sourceCues.length) return;
    if (run.priorityPromise) {
      run.priorityAgain = true;
      return;
    }
    const batch = pickNextBatch(BATCH_SIZE, excludedCueIdsForRun(run));
    if (!batch.length) return;
    const gen = run.gen;
    run.priorityPromise = (async () => {
      try {
        const result = await translateBatch(gen, run, batch);
        if (result && result.ok === false) {
          handleTranslationFailure(gen, run, result.res);
        } else if (result && result.ok) {
          await enqueueCacheSave(gen, run);
        }
      } finally {
        run.priorityPromise = null;
      }
    })()
      .catch(() => {})
      .then(() => {
        if (run.priorityAgain && run.active && !run.failed && !isStale(gen) && !state.contextInvalidated) {
          run.priorityAgain = false;
          reprioritizeTranslationOnSeek();
        }
      });
  }

  async function beginTranslation(gen, opts = {}) {
    if (isStale(gen) || state.contextInvalidated) return;
    hidePrompt();
    state.lastError = null;
    setMode("translating");
    state.translated = new Map();
    state.failedCueIds = new Set();
    state.renderKey = null;
    if (state.settings.displayMode === "translated") hideSubtitles();
    updateTranslationBadge();

    const lookupKey = cacheLookupKey(state.videoId, state.settings.targetLang);
    let cached = null;
    if (opts.cachedEntry) {
      cached = opts.cachedEntry;
    } else if (state.cachedLookup && state.cachedLookup.key === lookupKey) {
      cached = state.cachedLookup.entry;
    } else {
      cached = await lookupCachedEntry(gen, state.videoId, state.settings.targetLang);
      if (isStale(gen) || state.contextInvalidated) return;
      state.cachedLookup = { key: lookupKey, entry: cached };
    }
    if (cached) {
      if (cached.model) state.translateModel = cached.model;
      const merged = CacheApi.mergeCachedTranslations(state.sourceCues, cached);
      state.translated = merged.map;
      state.failedCueIds = new Set(merged.failedIds || []);
      if (merged.matched > 0) {
        updateTranslationBadge();
        renderNow();
      }
      diag("translation cache", {
        videoId: state.videoId,
        targetLang: state.settings.targetLang,
        model: cached.model || "",
        matched: merged.matched,
        total: state.sourceCues.length,
        complete: merged.complete,
      });
    }
    const run = createTranslationRun(gen);
    if (!state.sourceCues.length) {
      setMode("ready");
      return;
    }
    const allDone = state.sourceCues.every((cue) => state.translated.has(cue.id));
    if (allDone) {
      clearErrorUi();
      setMode("ready");
      setBadge(tr("subtitlesReady"), "success");
      if (!(cached && cached.complete)) await enqueueCacheSave(gen, run);
      return;
    }
    await translationMainLoop(gen, run);
  }

  // ------------------------------------------------------------------ fallback ("Generate subtitles?")

  function showPromptProgress(status, stage, progress) {
    if (!state.ui) return;
    showPromptCard({
      title: "Generating subtitles…",
      text: status || "Working…",
      status: stage ? String(stage).charAt(0).toUpperCase() + String(stage).slice(1) : "",
      progress: Math.max(0, Math.min(100, Number(progress) || 0)),
      primaryLabel: null,
      secondaryLabel: null,
    });
  }

  function longVideoText(durationSeconds, limitMinutes) {
    const limit = Number.isFinite(Number(limitMinutes)) && Number(limitMinutes) > 0 ? Math.round(Number(limitMinutes)) : 120;
    const seconds = Number(durationSeconds);
    if (Number.isFinite(seconds) && seconds > 0) {
      const minutes = Math.max(1, Math.round(seconds / 60));
      return tr("longVideoText", { minutes, limit });
    }
    return tr("longVideoUnknownText", { limit });
  }

  function showLongVideoConfirm(gen, { durationSeconds = null, limitMinutes = 120, options = null } = {}) {
    if (isStale(gen) || state.contextInvalidated) return;
    const saved = {
      ...(options || state.lastGenerationOptions || {}),
      confirmLong: true,
      durationSeconds: Number.isFinite(Number(durationSeconds))
        ? Number(durationSeconds)
        : Number.isFinite(Number(options && options.durationSeconds))
          ? Number(options.durationSeconds)
          : null,
    };
    state.lastGenerationOptions = saved;
    hidePrompt();
    setMode("prompt_error");
    hideSubtitles();
    clearBadge();
    showErrorNotice("video_too_long", {
      surface: "generation",
      title: tr("longVideoTitle"),
      message: longVideoText(saved.durationSeconds, limitMinutes),
      onConfirm: () => {
        if (isStale(gen) || state.contextInvalidated) return;
        state.generationAutoRetries = 0;
        startGeneration(gen, saved);
      },
      onCancel: () => {
        if (isStale(gen)) return;
        hideNotice();
        hidePrompt();
        hideSubtitles();
        clearBadge();
        setMode("dismissed");
      },
    });
  }

  function showGenerationError(gen, failure, opts = {}) {
    if (isStale(gen) || state.contextInvalidated) return;
    const normalized = failure && failure.code ? failure : failureFromResponse(failure);
    const code = normalizeCode(normalized.code || "internal_error", currentCatalogue());
    if (code === "extension_context_invalidated") {
      handleContextInvalidation();
      return;
    }
    if (code === "video_too_long") {
      const saved = opts.generationOptions || state.lastGenerationOptions || {};
      const configLimit = state.backendConfig && Number.isFinite(Number(state.backendConfig.max_video_minutes))
        ? Number(state.backendConfig.max_video_minutes)
        : 120;
      showLongVideoConfirm(gen, {
        durationSeconds: saved.durationSeconds != null ? saved.durationSeconds : state.videoInfo && state.videoInfo.lengthSeconds,
        limitMinutes: configLimit,
        options: saved,
      });
      return;
    }
    const savedOptions = opts.generationOptions || state.lastGenerationOptions || {};
    state.lastGenerationOptions = savedOptions;
    hidePrompt();
    setMode("prompt_error");
    hideSubtitles();
    clearBadge();
    const warningMessages = [];
    if (Array.isArray(opts.warnings)) {
      for (const raw of opts.warnings) {
        if (!raw) continue;
        const item = warningInfo(typeof raw === "object" ? raw : { code: raw }, {
          catalogue: currentCatalogue(),
          lang: uiLang(),
        });
        if (item.message && !warningMessages.includes(item.message)) warningMessages.push(item.message);
      }
    }
    const retryOrResume = () => {
      if (isStale(gen) || state.contextInvalidated) return;
      state.generationAutoRetries = 0;
      startGeneration(gen, savedOptions);
    };
    showErrorNotice(code, {
      variant: normalized.variant || null,
      status: normalized.status,
      rawCode: normalized.rawCode || null,
      surface: "generation",
      warningMessages,
      onRetry: retryOrResume,
      onResume: retryOrResume,
    });
  }

  function showFallbackPrompt(gen) {
    if (isStale(gen) || !state.ui) return;
    setMode("prompt");
    hideSubtitles();
    clearBadge();
    const lang = languageInfo(state.settings.targetLang).label;
    showPromptCard({
      title: "Generate subtitles?",
      text: `This video has no captions. Download its audio, transcribe it with AI, and translate it into ${lang}? This can take a few minutes for long videos.`,
      primaryLabel: "Generate subtitles",
      onPrimary: () => {
        if (!isStale(gen) && !state.contextInvalidated) maybeStartGeneration(gen);
      },
      secondaryLabel: "Not now",
      onSecondary: () => {
        if (isStale(gen)) return;
        hidePrompt();
        setMode("dismissed");
      },
    });
  }

  async function maybeStartGeneration(gen, opts = {}) {
    if (isStale(gen) || state.contextInvalidated) return;
    const durationSeconds = Number.isFinite(Number(opts.durationSeconds))
      ? Number(opts.durationSeconds)
      : state.videoInfo && Number.isFinite(Number(state.videoInfo.lengthSeconds))
        ? Number(state.videoInfo.lengthSeconds)
        : null;
    const options = {
      confirmLong: opts.confirmLong === true,
      durationSeconds,
    };
    const config = await fetchBackendConfig(gen);
    if (isStale(gen) || state.contextInvalidated) return;
    const limitMinutes = config && Number.isFinite(Number(config.max_video_minutes))
      ? Number(config.max_video_minutes)
      : null;
    if (!options.confirmLong && limitMinutes != null && durationSeconds != null && durationSeconds > limitMinutes * 60) {
      showLongVideoConfirm(gen, { durationSeconds, limitMinutes, options });
      return;
    }
    state.generationAutoRetries = 0;
    startGeneration(gen, options);
  }

  async function handleGenerationRateLimit(gen, failure, options) {
    if (isStale(gen) || state.contextInvalidated) return;
    const maxAutoRetries = 2;
    const hasRetryAfter = failure.retryAfter != null && Number.isFinite(Number(failure.retryAfter));
    const retryAfter = hasRetryAfter ? Number(failure.retryAfter) : null;
    const canWait =
      retryAfter == null ? failure.code === "rate_limited" : retryAfter >= 0 && retryAfter <= 60;
    if (state.generationAutoRetries < maxAutoRetries && canWait) {
      const status = Number.isFinite(Number(failure.status)) && Number(failure.status) > 0 ? Number(failure.status) : 429;
      const delayMs = retryDelayMs({
        code: failure.code,
        status,
        retryAfter,
        attempt: state.generationAutoRetries + 1,
      });
      const cancelled = await waitBeforeRetry({
        delayMs,
        gen,
        code: failure.code,
        status,
      });
      if (isStale(gen) || state.contextInvalidated) return;
      if (!cancelled) {
        state.generationAutoRetries += 1;
        startGeneration(gen, options);
        return;
      }
    }
    showGenerationError(gen, failure, { generationOptions: options });
  }

  async function startGeneration(gen, options = null) {
    if (isStale(gen) || state.contextInvalidated) return;
    const previous = options || state.lastGenerationOptions || {};
    const durationSeconds = Number.isFinite(Number(previous.durationSeconds))
      ? Number(previous.durationSeconds)
      : state.videoInfo && Number.isFinite(Number(state.videoInfo.lengthSeconds))
        ? Number(state.videoInfo.lengthSeconds)
        : null;
    const saved = { confirmLong: previous.confirmLong === true, durationSeconds };
    state.lastGenerationOptions = saved;
    state.lastError = null;
    if (state.noticeState && state.noticeState.kind !== "warning") hideNotice();
    setMode("generating");
    showPromptProgress("Starting subtitle generation…", "queued", 0);
    const payload = {
      video_id: state.videoId,
      target_lang: state.settings.targetLang,
      confirm_long: saved.confirmLong,
    };
    if (saved.durationSeconds != null) payload.duration_seconds = saved.durationSeconds;
    const res = await api("POST", "/generate-subtitles", payload, 20000);
    if (isStale(gen) || state.contextInvalidated) return;
    if (!res || !res.ok) {
      const failure = failureFromResponse(res);
      if (failure.code === "extension_context_invalidated") return;
      if (failure.code === "video_too_long") {
        const configLimit = state.backendConfig && Number.isFinite(Number(state.backendConfig.max_video_minutes))
          ? Number(state.backendConfig.max_video_minutes)
          : 120;
        showLongVideoConfirm(gen, {
          durationSeconds: saved.durationSeconds,
          limitMinutes: configLimit,
          options: saved,
        });
        return;
      }
      if (
        (failure.code === "quota_exceeded" && failure.status === 429) ||
        failure.code === "rate_limited"
      ) {
        await handleGenerationRateLimit(gen, failure, saved);
        return;
      }
      showGenerationError(gen, failure, { generationOptions: saved });
      return;
    }
    const jobId = res.data && res.data.job_id;
    if (!jobId) {
      showGenerationError(
        gen,
        { code: "internal_error", message: localizedError("internal_error").message },
        { generationOptions: saved }
      );
      return;
    }

    let pollAttempt = 0;
    let pollTransientFailures = 0;
    let pollRateLimitWaits = 0;
    for (;;) {
      await sleep(Performance.pollDelayMs(pollAttempt));
      pollAttempt += 1;
      if (isStale(gen) || state.contextInvalidated) return;
      const jr = await requestWithRetry(
        "GET",
        `/generate-subtitles/${encodeURIComponent(jobId)}`,
        undefined,
        15000,
        { gen, maxAttempts: 1 }
      );
      if (isStale(gen) || state.contextInvalidated) return;
      if (jr && jr.cancelled) return;
      if (!jr || !jr.ok) {
        const failure = failureFromResponse(jr);
        if (failure.code === "extension_context_invalidated") return;
        if (failure.code === "job_lost") {
          showGenerationError(
            gen,
            { ...failure, code: "job_lost", variant: null, status: 404 },
            { generationOptions: saved }
          );
          return;
        }
        // Poll throttling is temporary: honor Retry-After (or back off) and keep
        // polling the same job instead of failing the generation.
        if (failure.code === "rate_limited" && pollRateLimitWaits < 5) {
          pollRateLimitWaits += 1;
          const delayMs = retryDelayMs({
            code: failure.code,
            status: 429,
            retryAfter: failure.retryAfter,
            attempt: pollRateLimitWaits,
            baseMs: 1000,
            maxMs: 8000,
          });
          const cancelled = await waitBeforeRetry({
            delayMs,
            gen,
            code: failure.code,
            status: 429,
          });
          hideRetryNotice();
          if (cancelled || isStale(gen) || state.contextInvalidated) return;
          continue;
        }
        const transient =
          failure.code === "request_timeout" ||
          failure.code === "provider_unreachable" ||
          failure.code === "backend_unreachable";
        if (transient && pollTransientFailures < 3) {
          pollTransientFailures += 1;
          const delayMs = retryDelayMs({
            code: failure.code,
            status: failure.status,
            retryAfter: null,
            attempt: pollTransientFailures,
            baseMs: 1000,
            maxMs: 8000,
          });
          const cancelled = await waitBeforeRetry({
            delayMs,
            gen,
            code: failure.code,
            status: failure.status,
          });
          hideRetryNotice();
          if (cancelled || isStale(gen) || state.contextInvalidated) return;
          continue;
        }
        showGenerationError(gen, failure, { generationOptions: saved });
        return;
      }
      hideRetryNotice();
      pollTransientFailures = 0;
      pollRateLimitWaits = 0;
      const job = jr.data || {};
      if (Array.isArray(job.warnings) && job.warnings.length) displayWarnings(job.warnings);
      if (job.status === "done") {
        hidePrompt();
        setBadge(tr("loadingSubtitles"));
        const transcript = await requestWithRetry(
          "GET",
          `/generated-subtitles/${encodeURIComponent(state.videoId)}`,
          undefined,
          15000,
          { gen, maxAttempts: 3 }
        );
        if (isStale(gen) || state.contextInvalidated) return;
        if (transcript && transcript.cancelled) return;
        if (transcript && transcript.ok) {
          const cues = cleanCues(transcript.data && transcript.data.cues);
          if (cues.length) {
            if (Array.isArray(transcript.data && transcript.data.warnings)) {
              displayWarnings(transcript.data.warnings);
            }
            state.sourceCues = cues;
            state.sourceKind = "generated";
            state.captionMeta = { strategy: "generated", auto: null, lang: "", kind: "" };
            await beginTranslation(gen); // uses the translation disk cache — usually instant here
            return;
          }
        }
        // Job status stays metadata-only; cues must come from the transcript endpoint.
        showGenerationError(
          gen,
          { code: "internal_error", message: localizedError("internal_error").message },
          { generationOptions: saved }
        );
        return;
      }
      if (job.status === "error") {
        const rawErr = job.error && typeof job.error === "object" ? job.error : {};
        const rawCode = rawErr.code || job.code || "internal_error";
        const code = normalizeCode(rawCode, currentCatalogue());
        let variant = rawErr.variant || null;
        let status = Number.isFinite(Number(rawErr.status)) ? Number(rawErr.status) : null;
        let retryAfter = Number.isFinite(Number(job.retry_after))
          ? Number(job.retry_after)
          : Number.isFinite(Number(rawErr.retry_after))
            ? Number(rawErr.retry_after)
            : null;
        if (code === "quota_exceeded") {
          if (!variant) variant = retryAfter != null ? "rate_limit" : "payment";
          if (status == null) status = variant === "rate_limit" ? 429 : 402;
        }
        const failure = {
          code,
          rawCode,
          variant,
          status,
          retryAfter,
          message: rawErr.message || job.message || "",
        };
        if (code === "video_too_long") {
          const configLimit = state.backendConfig && Number.isFinite(Number(state.backendConfig.max_video_minutes))
            ? Number(state.backendConfig.max_video_minutes)
            : 120;
          showLongVideoConfirm(gen, {
            durationSeconds: saved.durationSeconds,
            limitMinutes: configLimit,
            options: saved,
          });
          return;
        }
        if (
          (code === "quota_exceeded" && variant === "rate_limit" && retryAfter != null) ||
          code === "rate_limited"
        ) {
          await handleGenerationRateLimit(gen, failure, saved);
          return;
        }
        showGenerationError(gen, failure, { generationOptions: saved, warnings: job.warnings });
        return;
      }
      showPromptProgress(job.message || "Working…", job.stage || "working", job.progress);
    }
  }

  // ------------------------------------------------------------------ video loading pipeline

  async function waitForVideo(gen) {
    for (let i = 0; i < 48; i += 1) {
      if (isStale(gen)) return null;
      const video = document.querySelector("#movie_player video, .html5-video-player video, ytd-player video");
      if (video) return video;
      await sleep(250);
    }
    return null;
  }

  async function getPlayerInfo(videoId, gen) {
    let lastFailure = null;
    let failureCount = 0;
    for (let attempt = 0; attempt < 24; attempt += 1) {
      if (isStale(gen)) return { info: null, failure: null };
      const res = await sendToBackground({ type: "playerResponse" });
      if (isStale(gen)) return { info: null, failure: null };
      if (res && res.ok && res.data) {
        const data = res.data;
        // Only trust a response for this specific video: during SPA navigation the
        // player can briefly still report the previous video (or a stub without
        // videoDetails), which must not be mistaken for "this video has no captions".
        if (data.videoId === videoId) return { info: data, failure: null };
      } else if (res && !res.ok) {
        const failure = failureFromResponse(res);
        if (failure.code === "extension_context_invalidated") return { info: null, failure };
        lastFailure = failure;
        if (failure.code === "bad_request" || failure.code === "invalid_request") {
          return { info: null, failure };
        }
        failureCount += 1;
        if (failure.code === "player_info_failed" && failureCount >= 3) {
          return { info: null, failure };
        }
      }
      await sleep(attempt < 4 ? 250 : 500);
    }
    return { info: null, failure: lastFailure };
  }

  function showCaptionsUnreadable(gen) {
    if (isStale(gen) || state.contextInvalidated) return;
    setMode("error");
    hideSubtitles();
    hidePrompt();
    clearBadge();
    showErrorNotice("captions_unreadable", {
      surface: "captions",
      onRetry: () => {
        if (!state.contextInvalidated) startForCurrentPage();
      },
      onGenerate: () => {
        if (!isStale(gen) && !state.contextInvalidated) maybeStartGeneration(gen);
      },
    });
  }

  async function startForCurrentPage() {
    if (state.contextInvalidated) return;
    if (state.hadValidContext && !chromeContextValid()) {
      handleContextInvalidation();
      return;
    }
    const gen = ++state.generation;
    resetPageState();
    const videoId = getVideoIdFromUrl();
    if (!videoId) {
      state.videoId = null;
      notifyHookVideo("");
      setMode("idle");
      hideOverlay();
      stopRenderLoop();
      return;
    }
    state.videoId = videoId;
    notifyHookVideo(videoId);
    if (!state.settings.enabled) {
      setMode("off");
      hideOverlay();
      stopRenderLoop();
      return;
    }

    setMode("loading");
    setBadge(tr("loadingSubtitles"));
    loadSyncOffset(videoId, gen);

    const [video, cachedEntry] = await Promise.all([
      waitForVideo(gen),
      lookupCachedEntry(gen, videoId, state.settings.targetLang),
    ]);
    if (isStale(gen) || state.contextInvalidated) return;
    state.cachedLookup = {
      key: cacheLookupKey(videoId, state.settings.targetLang),
      entry: cachedEntry || null,
    };
    if (!video) {
      setMode("error");
      hideSubtitles();
      hidePrompt();
      clearBadge();
      logLayoutChanged({ reason: "YouTube video player element not found" });
      showErrorNotice("unknown_error", {
        surface: "translation",
        onRetry: () => {
          if (!state.contextInvalidated) startForCurrentPage();
        },
      });
      return;
    }
    state.video = video;
    ensureHost(video);
    startRenderLoop();

    if (cachedEntry) {
      if (cachedEntry.model) state.translateModel = cachedEntry.model;
      const cachedCues = cleanCues(cachedEntry.cues);
      const mergedCache = cachedCues.length
        ? CacheApi.mergeCachedTranslations(cachedCues, cachedEntry)
        : { matched: 0, complete: false };
      const cacheHit = CacheApi.isCacheEntryComplete(cachedEntry) && cachedCues.length > 0 && mergedCache.complete;
      if (cacheHit) {
        applyCachedEntry(cachedEntry, cachedCues);
        diag("FINAL", {
          videoId,
          decision: "cache-hit",
          targetLang: state.settings.targetLang,
          model: cachedEntry.model || "",
          cues: cachedCues.length,
        });
        return;
      }
      if (cachedCues.length && mergedCache.matched > 0) {
        state.sourceCues = cachedCues;
        state.sourceKind = cachedEntry.sourceKind || "captions";
        state.captionMeta = cachedEntry.captionMeta || null;
        state.cachedLookup = {
          key: cacheLookupKey(videoId, state.settings.targetLang),
          entry: cachedEntry,
        };
        diag("FINAL", {
          videoId,
          decision: "cache-partial",
          targetLang: state.settings.targetLang,
          model: cachedEntry.model || "",
          cues: cachedCues.length,
        });
        await beginTranslation(gen, { cachedEntry });
        return;
      }
    }

    const playerResult = await getPlayerInfo(videoId, gen);
    if (isStale(gen) || state.contextInvalidated) return;
    const info = playerResult ? playerResult.info : null;
    const infoFailure = playerResult ? playerResult.failure : null;
    state.videoInfo = info || null;
    state.playerInfoError = infoFailure || null;
    const playability = info ? classifyPlayability(info) : null;
    if (playability) {
      if (playability.code === "live_or_premiere") {
        setMode("unsupported");
        hideSubtitles();
        hidePrompt();
        clearBadge();
        showErrorNotice("live_or_premiere", { variant: playability.variant, surface: "translation" });
        diag("FINAL", { videoId, decision: "unsupported", reason: "live stream or premiere" });
      } else {
        setMode("error");
        hideSubtitles();
        hidePrompt();
        clearBadge();
        showErrorNotice(playability.code, { variant: playability.variant, surface: "translation" });
        diag("FINAL", {
          videoId,
          decision: "error",
          reason: "video unavailable",
          variant: playability.variant || null,
        });
      }
      return;
    }

    let sourceCues = [];
    let sourceKind = null;
    let captionMeta = null;
    let failure = null;
    const tracks = info && Array.isArray(info.tracks) ? info.tracks : [];
    const preferred = tracks.length ? chooseCaptionTrack(info) : null;
    if (!info) {
      diagWarn("player response unavailable", {
        videoId,
        note: "no matching player response after retries; falling back to hook/transcript",
      });
    } else {
      diag("player response", {
        videoId: info.videoId,
        tracks: tracks.length,
        manual: tracks.some((track) => track.kind !== "asr"),
        playability: info.playabilityStatus || "",
        reason: info.playabilityReason || "",
      });
    }

    if (tracks.length) {
      diag("captionTracks found", {
        videoId,
        count: tracks.length,
        manual: tracks.some((track) => track.kind !== "asr"),
        preferred: preferred ? { lang: preferred.languageCode, kind: preferred.kind || "" } : null,
        tracks: tracks.map((track) => ({
          lang: track.languageCode,
          kind: track.kind || "",
          vssId: track.vssId || "",
          name: track.name ? String(track.name).slice(0, 60) : "",
          urlLen: String(track.baseUrl || "").length,
        })),
      });

      // (a) Capture the player's own /api/timedtext response. A cold fetch of the
      // same URL is usually gated by a PO token and returns an empty body.
      setBadge(tr("readingCaptions"));
      let hooked = await waitForHookedCaption(info, preferred, gen);
      if (isStale(gen)) return;
      if (!hooked) hooked = await fetchDirectCaptionTrack(preferred, gen);
      if (isStale(gen)) return;
      if (hooked) {
        sourceCues = hooked.cues;
        sourceKind = "captions";
        captionMeta = {
          strategy: "timedtext-hook",
          auto: !!hooked.auto,
          lang: hooked.lang || "",
          kind: hooked.kind || "",
        };
      } else {
        // (b) The transcript panel is rendered from the same cues and is not
        // PO-token gated.
        const scraped = await scrapeTranscriptCaption(tracks, gen);
        if (isStale(gen)) return;
        if (scraped) {
          sourceCues = scraped.cues;
          sourceKind = "captions";
          captionMeta = {
            strategy: "transcript-dom",
            auto: scraped.auto,
            lang: scraped.lang || "",
            kind: scraped.kind || "",
          };
        }
      }

      if (!sourceCues.length) {
        // The player response lists captions, so this is never a "no captions"
        // video: surface the failure instead of offering generation automatically.
        showCaptionsUnreadable(gen);
        diag("FINAL", {
          videoId,
          decision: "error",
          reason: "caption tracks exist but every read strategy failed",
          strategies: ["timedtext-hook", "direct-fetch", "transcript-dom"],
        });
        return;
      }
    } else if (!info) {
      // The player response was unreadable: try the hook and transcript before
      // deciding anything. Without a track list we cannot claim "no captions".
      diag("no player response; trying hook buffer then transcript", { videoId });
      await requestCapturedFromHook(videoId);
      await sleep(150);
      let hooked = findCapturedCaption([], null);
      if (!hooked) hooked = await waitForHookedCaption(null, null, gen);
      if (isStale(gen)) return;
      if (hooked) {
        sourceCues = hooked.cues;
        sourceKind = "captions";
        captionMeta = {
          strategy: "timedtext-hook",
          auto: !!hooked.auto,
          lang: hooked.lang || "",
          kind: hooked.kind || "",
        };
      } else {
        const scraped = await scrapeTranscriptCaption([], gen);
        if (isStale(gen)) return;
        if (scraped) {
          sourceCues = scraped.cues;
          sourceKind = "captions";
          captionMeta = {
            strategy: "transcript-dom",
            auto: scraped.auto,
            lang: scraped.lang || "",
            kind: scraped.kind || "",
          };
        }
      }
      if (!sourceCues.length) {
        if (infoFailure && infoFailure.code && infoFailure.code !== "unknown_error") {
          setMode("error");
          hideSubtitles();
          hidePrompt();
          clearBadge();
          showErrorNotice(infoFailure.code, {
            variant: infoFailure.variant,
            status: infoFailure.status,
            rawCode: infoFailure.rawCode,
            surface: "translation",
            onRetry: () => {
              if (!state.contextInvalidated) startForCurrentPage();
            },
          });
        } else {
          showCaptionsUnreadable(gen);
        }
        diag("FINAL", {
          videoId,
          decision: "error",
          reason: "player response unavailable and hook/transcript found nothing",
          code: infoFailure ? infoFailure.code : "captions_unreadable",
        });
        return;
      }
    } else {
      // The player response explicitly lists no caption tracks. The player may
      // still have served a timedtext response; check the buffer, then the DOM.
      diag("player response lists no caption tracks", { videoId });
      await requestCapturedFromHook(videoId);
      await sleep(150);
      let hooked = findCapturedCaption([], null);
      if (!hooked) {
        const scraped = await scrapeTranscriptCaption([], gen);
        if (isStale(gen)) return;
        if (scraped) {
          sourceCues = scraped.cues;
          sourceKind = "captions";
          captionMeta = {
            strategy: "transcript-dom",
            auto: scraped.auto,
            lang: scraped.lang || "",
            kind: scraped.kind || "",
          };
        }
      } else {
        sourceCues = hooked.cues;
        sourceKind = "captions";
        captionMeta = {
          strategy: "timedtext-hook",
          auto: !!hooked.auto,
          lang: hooked.lang || "",
          kind: hooked.kind || "",
        };
      }
    }

    if (!sourceCues.length) {
      // Previously generated (fallback) subtitles are cached by the backend: reuse them without asking again.
      const cached = await requestWithRetry(
        "GET",
        `/generated-subtitles/${encodeURIComponent(videoId)}`,
        undefined,
        15000,
        { gen, maxAttempts: 2 }
      );
      if (isStale(gen) || state.contextInvalidated) return;
      if (cached && cached.cancelled) return;
      if (cached && cached.ok) {
        const cues = cleanCues(cached.data && cached.data.cues);
        if (cues.length) {
          if (Array.isArray(cached.data && cached.data.warnings)) displayWarnings(cached.data.warnings);
          sourceCues = cues;
          sourceKind = "generated";
          captionMeta = { strategy: "generated", auto: null, lang: "", kind: "" };
        }
      } else if (cached) {
        const cachedFailure = failureFromResponse(cached);
        const ignored = cached.status === 404 || cachedFailure.code === "not_generated";
        if (!ignored) failure = failure || cachedFailure;
      }
      if (failure && failure.code === "extension_context_invalidated") return;
    }

    if (isStale(gen)) return;
    if (sourceCues.length) {
      // YouTube auto-captions are fragmented rolling windows; merge and dedupe them
      // before translation. Manual captions and Whisper-generated cues stay as-is.
      if (sourceKind === "captions" && captionMeta && (captionMeta.auto === true || captionMeta.kind === "asr")) {
        const beforeCount = sourceCues.length;
        const cleaned = cleanAsrCues(sourceCues);
        if (cleaned.length) {
          sourceCues = cleaned;
          captionMeta = { ...captionMeta, asrCleaned: true, rawCues: beforeCount };
          diag("ASR cleanup", { before: beforeCount, after: sourceCues.length });
        }
      }
      state.sourceCues = sourceCues;
      state.sourceKind = sourceKind;
      state.captionMeta = captionMeta;
      diag("FINAL", {
        videoId,
        decision: "captions-found",
        sourceKind,
        strategy: captionMeta ? captionMeta.strategy : "",
        auto: captionMeta ? captionMeta.auto : null,
        lang: captionMeta ? captionMeta.lang : "",
        cues: sourceCues.length,
        firstCueStart: sourceCues[0] ? sourceCues[0].start : null,
        lastCueEnd: sourceCues[sourceCues.length - 1] ? sourceCues[sourceCues.length - 1].end : null,
      });
      await beginTranslation(gen);
      return;
    }
    if (failure) {
      setMode("error");
      hideSubtitles();
      hidePrompt();
      clearBadge();
      showErrorNotice(failure.code, {
        variant: failure.variant,
        status: failure.status,
        rawCode: failure.rawCode,
        surface: "translation",
        onRetry: () => {
          if (!state.contextInvalidated) startForCurrentPage();
        },
      });
      diag("FINAL", {
        videoId,
        decision: "error",
        reason: "backend cache lookup failed",
        code: failure.code || "",
        status: failure.status || 0,
      });
      return;
    }
    // Only a video whose player response listed no tracks and which has no
    // transcript reaches this point.
    diag("FINAL", {
      videoId,
      decision: "prompt",
      reason: "player response listed no tracks and no transcript/hook captions were found",
      playability: info ? info.playabilityStatus || "" : "no-player-response",
    });
    showFallbackPrompt(gen);
  }

  // ------------------------------------------------------------------ navigation / settings

  function onUrlMaybeChanged() {
    if (state.contextInvalidated) return;
    if (state.hadValidContext && !chromeContextValid()) {
      handleContextInvalidation();
      return;
    }
    const href = location.href;
    if (href === state.lastHref) {
      // Same URL: recover if YouTube swapped the <video> element while paused
      // (the render loop is stopped while paused, so no frame would notice).
      if (state.videoId && state.settings.enabled && state.video && !state.video.isConnected) {
        renderNow();
        startRenderLoop();
      }
      return;
    }
    state.lastHref = href;
    const videoId = getVideoIdFromUrl();
    if (!videoId) {
      state.generation += 1;
      state.videoId = null;
      state.video = null;
      setMode("idle");
      resetPageState();
      notifyHookVideo("");
      hideOverlay();
      stopRenderLoop();
      return;
    }
    if (videoId !== state.videoId || state.mode === "idle") startForCurrentPage();
  }

  function onStorageChanged(changes, area) {
    if (area === "local") {
      if (state.videoId && changes) {
        const key = syncOffsetStorageKey(state.videoId);
        if (Object.prototype.hasOwnProperty.call(changes, key)) {
          const next = normalizeSyncOffset(changes[key].newValue);
          if (next !== state.syncOffset) {
            state.syncOffset = next;
            state.renderKey = null;
            if (state.video) renderAt(state.video.currentTime || 0);
          }
        }
      }
      return;
    }
    if (area !== "sync") return;
    const prev = { ...state.settings };
    const raw = { ...state.settings };
    let touched = false;
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (changes && Object.prototype.hasOwnProperty.call(changes, key)) {
        raw[key] = changes[key].newValue;
        touched = true;
      }
    }
    if (!touched) return;
    const next = normalizeSettings(raw);
    if (JSON.stringify(next) === JSON.stringify(prev)) return;
    state.settings = next;
    handleSettingsChanged(prev);
  }

  function updateSyncSettings(partial) {
    if (!partial || typeof partial !== "object") return;
    const prev = { ...state.settings };
    const next = normalizeSettings({ ...state.settings, ...partial });
    if (JSON.stringify(next) === JSON.stringify(prev)) return;
    state.settings = next;
    handleSettingsChanged(prev);
    try {
      if (chromeContextValid() && chrome.storage && chrome.storage.sync) {
        const pending = chrome.storage.sync.set(partial);
        if (pending && typeof pending.catch === "function") pending.catch(() => {});
      }
    } catch (_err) {
      /* extension context invalidated; settings still apply in memory */
    }
  }

  function handleSettingsChanged(prev) {
    if (!state.settings.enabled) {
      state.generation += 1;
      stopRenderLoop();
      state.renderKey = null;
      state.lastError = null;
      state.warningSeen = new Set();
      state.drag = null;
      hideSyncIndicator();
      hideOverlay();
      setMode("off");
      return;
    }

    if (!prev.enabled) {
      // Toggled on: resume already-fetched cues, or initialise this page.
      if (state.videoId && state.sourceCues.length > 0) {
        const gen = ++state.generation;
        hideNotice();
        state.lastError = null;
        state.warningSeen = new Set();
        if (state.video && state.video.isConnected) ensureHost(state.video);
        startRenderLoop();
        beginTranslation(gen);
      } else {
        startForCurrentPage();
      }
      return;
    }

    if (prev.targetLang !== state.settings.targetLang) {
      if (state.videoId && state.sourceCues.length > 0) {
        const gen = ++state.generation;
        hidePrompt();
        hideNotice();
        state.lastError = null;
        state.warningSeen = new Set();
        startRenderLoop();
        beginTranslation(gen);
      } else {
        startForCurrentPage();
      }
      return;
    }

    const positionChanged =
      JSON.stringify(prev.subtitlePosition) !== JSON.stringify(state.settings.subtitlePosition);
    const visualChanged =
      prev.fontSize !== state.settings.fontSize ||
      prev.displayMode !== state.settings.displayMode ||
      prev.textColor !== state.settings.textColor ||
      prev.backgroundOpacity !== state.settings.backgroundOpacity ||
      prev.textOutline !== state.settings.textOutline ||
      prev.bold !== state.settings.bold;

    if (positionChanged) {
      state.placementKey = null;
      state.placementCheckedAt = 0;
      if (state.video) updateSubtitlePlacement(state.video, getPlayerContainer(state.video), true);
    }
    if (visualChanged) {
      state.renderKey = null;
      if (state.video) renderAt(state.video.currentTime || 0);
    }
  }

  function onVisibilityChanged() {
    if (typeof document !== "undefined" && document.hidden === true) {
      stopRenderLoop();
      return;
    }
    renderNow();
    startRenderLoop();
  }

  async function boot() {
    state.catalogue = await loadErrorCatalogue();
    try {
      const raw = await chrome.storage.sync.get(DEFAULT_SETTINGS);
      state.settings = normalizeSettings(raw || DEFAULT_SETTINGS);
    } catch (_err) {
      state.settings = { ...DEFAULT_SETTINGS };
    }
    state.translateModel = await loadPersistedTranslateModel();
    state.hadValidContext = chromeContextValid();
    try {
      chrome.storage.onChanged.addListener(onStorageChanged);
    } catch (_err) {
      /* extension context invalidated; nothing to listen to */
    }
    try {
      chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
        if (!message || message.type !== "captionStatus") return undefined;
        sendResponse({
          videoId: state.videoId,
          mode: state.mode,
          sourceKind: state.sourceKind,
          hasCues: state.sourceCues.length > 0,
          caption: state.captionMeta,
          errorCode: state.lastError ? state.lastError.code : null,
          error: state.lastError
            ? {
                code: state.lastError.code,
                variant: state.lastError.variant || null,
                status: state.lastError.status,
              }
            : null,
          contextInvalidated: state.contextInvalidated,
        });
        return false;
      });
    } catch (_err) {
      /* extension context invalidated; the popup will show its fallback state */
    }
    globalBag.listen(document, "yt-navigate-finish", onUrlMaybeChanged);
    globalBag.listen(document, "yt-page-data-updated", onUrlMaybeChanged);
    globalBag.listen(window, "popstate", onUrlMaybeChanged);
    globalBag.listen(window, "keydown", handleShortcutKeydown, true);
    globalBag.listen(document, "visibilitychange", onVisibilityChanged);
    globalBag.listen(window, "pagehide", onPageHide);
    globalBag.interval(onUrlMaybeChanged, 800);

    state.lastHref = location.href;
    if (!state.hadValidContext) {
      state.videoId = getVideoIdFromUrl();
      handleContextInvalidation();
      return;
    }
    if (state.settings.enabled) {
      startForCurrentPage();
    } else {
      state.videoId = getVideoIdFromUrl();
      setMode("off");
    }
  }

  boot();
})();
