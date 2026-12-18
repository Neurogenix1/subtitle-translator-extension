/* Error catalogue lookups, retry/backoff decisions, playability classification and
 * diagnostics redaction shared by content.js, background.js, popup.js and Node tests.
 * Loaded as a classic script before the other extension scripts; exposes
 * globalThis.YTSTErrors. Canonical messages/actions live in error-catalogue.json;
 * FALLBACK_CATALOGUE only keeps the UI usable if that file cannot be fetched. */
(function init(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.YTSTErrors = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function buildErrorHelpers() {
  "use strict";

  const UI_STRINGS = {
    en: {
      retry: "Retry",
      dismiss: "Dismiss",
      reloadTab: "Reload this tab",
      generateInstead: "Generate with AI instead",
      resume: "Resume",
      continueAnyway: "Continue anyway",
      cancel: "Cancel",
      copyDiagnostics: "Copy diagnostics",
      copied: "Copied",
      retrying: "Temporary error — retrying…",
      retryingIn: "Temporary error — retrying in {seconds}s…",
      rateLimitedIn: "Rate limited — retrying in {seconds}s…",
      longVideoTitle: "This video is long",
      longVideoText:
        "This video is about {minutes} minutes long. Generating subtitles can take a while and uses speech-to-text and translation credits. The configured warning limit is {limit} minutes. Continue anyway?",
      longVideoUnknownText:
        "This video is longer than the configured {limit}-minute limit. Generating subtitles can take a while and uses speech-to-text and translation credits. Continue anyway?",
      backendOnboardingTitle: "Start the local backend",
      backendOnboardingHint: "Or run start.bat (Windows) / ./start.sh (macOS/Linux) from the project folder, then press Retry.",
      loadingSubtitles: "Loading subtitles…",
      readingCaptions: "Reading captions…",
      translatingSubtitles: "Translating… {done}/{total}",
      subtitlesReady: "Subtitles ready",
    },
    fa: {
      retry: "تلاش دوباره",
      dismiss: "بستن",
      reloadTab: "بارگذاری دوباره این زبانه",
      generateInstead: "ساخت خودکار با هوش مصنوعی",
      resume: "ادامه",
      continueAnyway: "با این حال ادامه بده",
      cancel: "لغو",
      copyDiagnostics: "کپی گزارش تشخیصی",
      copied: "کپی شد",
      retrying: "خطای موقت — در حال تلاش دوباره…",
      retryingIn: "خطای موقت — تلاش دوباره تا {seconds} ثانیه دیگر…",
      rateLimitedIn: "محدودیت نرخ — تلاش دوباره تا {seconds} ثانیه دیگر…",
      longVideoTitle: "این ویدیو طولانی است",
      longVideoText:
        "طول این ویدیو حدود {minutes} دقیقه است. ساخت زیرنویس ممکن است زمان‌بر باشد و از اعتبار تبدیل گفتار و ترجمه استفاده کند. حد هشدار تنظیم‌شده {limit} دقیقه است. با این حال ادامه می‌دهید؟",
      longVideoUnknownText:
        "این ویدیو از حد تنظیم‌شده {limit} دقیقه طولانی‌تر است. ساخت زیرنویس ممکن است زمان‌بر باشد و از اعتبار تبدیل گفتار و ترجمه استفاده کند. با این حال ادامه می‌دهید؟",
      backendOnboardingTitle: "بک‌اند محلی را اجرا کنید",
      backendOnboardingHint: "یا از پوشه پروژه start.bat (ویندوز) یا ./start.sh (مک/لینوکس) را اجرا کنید، سپس «تلاش دوباره» را بزنید.",
      loadingSubtitles: "در حال بارگذاری زیرنویس‌ها…",
      readingCaptions: "در حال خواندن زیرنویس…",
      translatingSubtitles: "در حال ترجمه… {done}/{total}",
      subtitlesReady: "زیرنویس آماده شد",
    },
  };

  // Minimal safety net if extension/error-catalogue.json cannot be fetched.
  const FALLBACK_CATALOGUE = {
    version: 0,
    ui: UI_STRINGS,
    canonicalCodes: [
      "backend_unreachable",
      "extension_context_invalidated",
      "request_timeout",
      "provider_unreachable",
      "provider_auth",
      "quota_exceeded",
      "model_not_found",
      "translation_format_error",
      "transcription_empty",
      "download_bot_check",
      "download_403",
      "video_unavailable",
      "live_or_premiere",
      "ffmpeg_missing",
      "video_too_long",
      "disk_full",
      "cache_write_failed",
      "job_lost",
      "captions_unreadable",
      "youtube_layout_changed",
      "provider_error",
      "provider_bad_response",
      "captions_failed",
      "download_failed",
      "transcription_failed",
      "ffmpeg_failed",
      "internal_error",
      "invalid_request",
      "no_captions",
      "not_generated",
      "bad_request",
      "player_info_failed",
      "pairing_required",
      "pairing_invalid",
      "rate_limited",
      "request_too_large",
      "unknown_error",
    ],
    aliases: {
      server_down: "backend_unreachable",
      timeout: "request_timeout",
      provider_timeout: "request_timeout",
      job_not_found: "job_lost",
      bad_model_output: "translation_format_error",
      not_configured: "provider_auth",
      extension_error: "extension_context_invalidated",
      no_response: "extension_context_invalidated",
      invalid_video_id: "invalid_request",
    },
    entries: {
      backend_unreachable: {
        severity: "error",
        retryable: true,
        autoHideMs: 0,
        actionKind: "retry",
        command: "cd backend\nuv run uvicorn app.main:app --host 127.0.0.1 --port 8000",
        message: {
          en: "The local backend is not running or cannot be reached.",
          fa: "بک‌اند محلی اجرا نشده یا در دسترس نیست.",
        },
        action: {
          en: "From the project folder, run start.bat (Windows) or ./start.sh (macOS/Linux), or run manually:\ncd backend\nuv run uvicorn app.main:app --host 127.0.0.1 --port 8000\nThen press Retry.",
          fa: "از پوشه پروژه start.bat (ویندوز) یا ./start.sh (مک/لینوکس) را اجرا کنید، یا به‌صورت دستی:\ncd backend\nuv run uvicorn app.main:app --host 127.0.0.1 --port 8000\nسپس «تلاش دوباره» را بزنید.",
        },
      },
      extension_context_invalidated: {
        severity: "error",
        retryable: false,
        autoHideMs: 0,
        actionKind: "reload",
        message: {
          en: "This extension was reloaded or updated while the page was open, so it can no longer talk to the page.",
          fa: "افزونه هنگام باز بودن این صفحه بارگذاری مجدد یا به‌روزرسانی شده و دیگر نمی‌تواند با صفحه ارتباط برقرار کند.",
        },
        action: {
          en: "Reload this tab to reconnect the extension to YouTube.",
          fa: "این زبانه را دوباره بارگذاری کنید تا افزونه دوباره به یوتیوب متصل شود.",
        },
      },
      pairing_required: {
        severity: "error",
        retryable: false,
        autoHideMs: 0,
        actionKind: "retry",
        message: {
          en: "The extension is not paired with the local backend.",
          fa: "افزونه با بک‌اند محلی جفت نشده است.",
        },
        action: {
          en: "Start the backend with start.bat (Windows) or ./start.sh (macOS/Linux). Copy the Pairing token printed in that window, paste it into the Pairing token field in this popup, press Pair, then press Retry.",
          fa: "بک‌اند را با start.bat (ویندوز) یا ./start.sh (مک/لینوکس) اجرا کنید. توکن جفت‌سازی چاپ‌شده در همان پنجره را کپی کنید، در فیلد Pairing token این پنجره افزونه جای‌گذاری کرده و دکمه Pair را بزنید، سپس «تلاش دوباره» را بزنید.",
        },
      },
      pairing_invalid: {
        severity: "error",
        retryable: false,
        autoHideMs: 0,
        actionKind: "retry",
        message: {
          en: "The pairing token was rejected by the local backend.",
          fa: "توکن جفت‌سازی توسط بک‌اند محلی رد شد.",
        },
        action: {
          en: "Run start.bat (Windows) or ./start.sh (macOS/Linux) again, copy the Pairing token it prints (or read backend/.pairing-token), paste it into the Pairing token field in this popup, press Pair, then press Retry.",
          fa: "دوباره start.bat (ویندوز) یا ./start.sh (مک/لینوکس) را اجرا کنید، توکن جفت‌سازی چاپ‌شده را کپی کنید (یا فایل backend/.pairing-token را بخوانید)، آن را در فیلد Pairing token این پنجره افزونه جای‌گذاری کرده و دکمه Pair را بزنید، سپس «تلاش دوباره» را بزنید.",
        },
      },
      rate_limited: {
        severity: "error",
        retryable: true,
        autoHideMs: 0,
        actionKind: "retry",
        message: {
          en: "Too many requests were sent to the local backend.",
          fa: "درخواست‌های بیش‌ازحدی به بک‌اند محلی ارسال شد.",
        },
        action: {
          en: "Wait a moment for the rate limit window to reset, then press Retry.",
          fa: "کمی صبر کنید تا بازه محدودیت نرخ بازنشانی شود، سپس «تلاش دوباره» را بزنید.",
        },
      },
      request_too_large: {
        severity: "error",
        retryable: false,
        autoHideMs: 0,
        actionKind: "none",
        message: {
          en: "The request is too large for the local backend.",
          fa: "درخواست برای بک‌اند محلی بیش‌ازحد بزرگ است.",
        },
        action: {
          en: "Try again with fewer cues or a shorter video request. You can raise MAX_REQUEST_BYTES in backend/.env if needed.",
          fa: "با تعداد خطوط کمتر یا درخواست ویدیوی کوتاه‌تر دوباره تلاش کنید. در صورت نیاز می‌توانید MAX_REQUEST_BYTES را در backend/.env افزایش دهید.",
        },
      },
      unknown_error: {
        severity: "error",
        retryable: true,
        autoHideMs: 0,
        actionKind: "retry",
        message: {
          en: "Something went wrong while loading subtitles.",
          fa: "هنگام بارگذاری زیرنویس مشکلی پیش آمد.",
        },
        action: {
          en: "Press Retry. If it persists, copy diagnostics from the popup and include the error code in a report.",
          fa: "«تلاش دوباره» را بزنید. اگر ادامه داشت، گزارش تشخیصی را از پنجره افزونه کپی و کد خطا را گزارش کنید.",
        },
      },
    },
  };

  const RETRYABLE_TRANSPORT_CODES = new Set(["request_timeout", "provider_unreachable"]);
  const CONTEXT_INVALIDATED_RE =
    /extension context invalidated|context invalidated|receiving end does not exist|message port closed before a response was received|extension was reloaded/i;

  function catalogueOf(catalogue) {
    if (catalogue && typeof catalogue === "object" && catalogue.entries && typeof catalogue.entries === "object") {
      return catalogue;
    }
    return FALLBACK_CATALOGUE;
  }

  function normalizeCode(code, catalogue) {
    const cat = catalogueOf(catalogue);
    const raw = String(code == null ? "" : code).trim();
    if (!raw) return "unknown_error";
    const aliases = cat.aliases && typeof cat.aliases === "object" ? cat.aliases : {};
    const mapped = typeof aliases[raw] === "string" ? aliases[raw] : raw;
    if (cat.entries && Object.prototype.hasOwnProperty.call(cat.entries, mapped)) return mapped;
    if (cat.entries && Object.prototype.hasOwnProperty.call(cat.entries, raw)) return raw;
    if (cat === FALLBACK_CATALOGUE && Array.isArray(cat.canonicalCodes) && cat.canonicalCodes.includes(mapped)) {
      return mapped;
    }
    return "unknown_error";
  }

  function uiLanguage(catalogue, lang) {
    const wanted = String(lang || "en").toLowerCase().split("-")[0];
    if (wanted === "fa") return "fa";
    return "en";
  }

  function pickUiLang({ targetLang = "fa", navigatorLanguage = "en" } = {}) {
    const target = String(targetLang || "").toLowerCase().split(/[-_]/)[0];
    const nav = String(navigatorLanguage || "").toLowerCase().split(/[-_]/)[0];
    return target === "fa" || nav === "fa" ? "fa" : "en";
  }

  function uiStrings(catalogue, lang) {
    const cat = catalogueOf(catalogue);
    const key = uiLanguage(cat, lang);
    const fromCat = (cat.ui && (cat.ui[key] || cat.ui.en)) || {};
    const fallbackKey = UI_STRINGS[key] || UI_STRINGS.en;
    return { ...UI_STRINGS.en, ...fallbackKey, ...fromCat };
  }

  function uiText(catalogue, lang, key, vars) {
    const strings = uiStrings(catalogue, lang);
    let text = typeof strings[key] === "string" ? strings[key] : "";
    if (vars && typeof vars === "object") {
      for (const [name, value] of Object.entries(vars)) {
        text = text.split(`{${name}}`).join(String(value));
      }
    }
    return text;
  }

  function textFor(value, lang) {
    if (!value || typeof value !== "object") return "";
    const wanted = uiLanguage(null, lang);
    return String(value[wanted] || value.en || "");
  }

  function entryFor(code, catalogue, variant) {
    const cat = catalogueOf(catalogue);
    const canonical = normalizeCode(code, cat);
    const entries = cat.entries || {};
    const base = entries[canonical] || entries.unknown_error || FALLBACK_CATALOGUE.entries.unknown_error;
    const variants = base.variants && typeof base.variants === "object" ? base.variants : {};
    const selected = variant && variants[variant] && typeof variants[variant] === "object" ? variants[variant] : null;
    if (!selected) return { canonical, base, merged: base };
    const merged = { ...base, ...selected };
    merged.message = { ...(base.message || {}), ...(selected.message || {}) };
    merged.action = { ...(base.action || {}), ...(selected.action || {}) };
    return { canonical, base, merged };
  }

  function localizeError(code, options = {}) {
    const { catalogue, lang = "en", variant = null, rawCode = null, status = null } = options;
    const { canonical, merged } = entryFor(code, catalogue, variant);
    const warningText = textFor(merged.warning, lang);
    return {
      code: canonical,
      canonicalCode: canonical,
      rawCode: rawCode || (code == null ? null : String(code)),
      variant: variant || null,
      status: Number.isFinite(status) ? status : null,
      severity: merged.severity || "error",
      retryable: merged.retryable === true,
      autoHideMs: Number.isFinite(Number(merged.autoHideMs)) ? Math.max(0, Number(merged.autoHideMs)) : 0,
      actionKind: merged.actionKind || "none",
      message: textFor(merged.message, lang),
      action: textFor(merged.action, lang),
      command: typeof merged.command === "string" ? merged.command : "",
      warning: warningText,
      details: {
        en: { message: textFor(merged.message, "en"), action: textFor(merged.action, "en") },
        fa: { message: textFor(merged.message, "fa"), action: textFor(merged.action, "fa") },
      },
    };
  }

  function warningInfo(warning, options = {}) {
    const raw = warning && typeof warning === "object" ? warning : { code: warning };
    const cat = options.catalogue;
    const { canonical, merged } = entryFor(raw.code, cat, raw.variant || null);
    const lang = options.lang || "en";
    const autoHide = Number(merged.autoHideMs);
    return {
      code: canonical,
      rawCode: raw.code || null,
      variant: raw.variant || null,
      severity: merged.severity === "info" ? "info" : "warning",
      autoHideMs: Number.isFinite(autoHide) && autoHide > 0 ? autoHide : 9000,
      message: textFor(merged.warning || merged.message, lang) || textFor(merged.message, lang),
      action: textFor(merged.action, lang),
      cueIds: Array.isArray(raw.cue_ids) ? raw.cue_ids.slice(0, 100) : [],
    };
  }

  function repairMojibake(text) {
    return String(text == null ? "" : text);
  }

  function sanitizeMessage(value, maxLength = 300) {
    let text = repairMojibake(value);
    // Never surface raw stack traces / traceback frames in the UI or diagnostics.
    const kept = [];
    let inTraceback = false;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (/^traceback \(most recent call last\)/i.test(line)) {
        inTraceback = true;
        continue;
      }
      if (inTraceback) {
        if (!line) {
          inTraceback = false;
          continue;
        }
        if (/^(?:\w+Error|\w+Exception)\b/.test(line) && !/^\s+File\b/.test(rawLine)) {
          inTraceback = false;
          kept.push(line);
        }
        continue;
      }
      if (/^at\s+\S+.*(?:\(\S+:\d+:\d+\)|:\d+:\d+)$/.test(line)) continue;
      if (/^(?:File\s+"[^"]+",\s+line\s+\d+|raise\s+\w+|Caused by:)/.test(line)) continue;
      if (/^\^+$/.test(line)) continue;
      kept.push(line);
    }
    text = kept.join(" ").replace(/\s+/g, " ").trim();
    if (text.length > maxLength) text = `${text.slice(0, Math.max(0, maxLength - 1))}…`;
    return text;
  }

  function parseRetryAfter(value, nowMs) {
    if (value == null) return null;
    if (typeof value === "number") {
      return Number.isFinite(value) && value >= 0 ? value : null;
    }
    const text = String(value).trim();
    if (!text) return null;
    if (/^-\d+(?:\.\d+)?$/.test(text)) return null;
    if (/^\d+(?:\.\d+)?$/.test(text)) {
      const seconds = Number(text);
      return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
    }
    const when = Date.parse(text);
    if (!Number.isFinite(when)) return null;
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    return Math.max(0, (when - now) / 1000);
  }

  function errorCodeFromStatus(status) {
    if (status === 401 || status === 403) return "provider_auth";
    if (status === 402 || status === 429) return "quota_exceeded";
    if (status === 408 || status === 504) return "request_timeout";
    if (status === 502 || status === 503) return "provider_unreachable";
    if (status === 422 || status === 400) return "invalid_request";
    if (status >= 500) return "internal_error";
    return "unknown_error";
  }

  function parseApiErrorBody(data, status, retryAfterHeader, catalogue) {
    let rawCode = "";
    let rawMessage = "";
    const detail = data && typeof data === "object" ? data.detail : null;
    if (detail && typeof detail === "object" && !Array.isArray(detail)) {
      rawCode = typeof detail.code === "string" ? detail.code : "";
      rawMessage = typeof detail.message === "string" ? detail.message : "";
    } else if (typeof detail === "string") {
      rawMessage = detail;
    } else if (Array.isArray(detail)) {
      rawMessage = detail
        .map((item) => (item && typeof item.msg === "string" ? item.msg : ""))
        .filter(Boolean)
        .join("; ");
    }
    if (!rawMessage && data && typeof data === "object") {
      if (typeof data.error === "string") rawMessage = data.error;
      else if (data.error && typeof data.error === "object" && typeof data.error.message === "string") {
        rawMessage = data.error.message;
      } else if (typeof data.message === "string") {
        rawMessage = data.message;
      }
    }
    const statusNumber = Number.isFinite(Number(status)) ? Number(status) : 0;
    if (!rawCode) rawCode = errorCodeFromStatus(statusNumber);
    const canonical = normalizeCode(rawCode, catalogue);
    let variant = null;
    if (canonical === "quota_exceeded") {
      if (statusNumber === 402) variant = "payment";
      else if (statusNumber === 429) variant = "rate_limit";
    }
    const retryAfter = parseRetryAfter(retryAfterHeader);
    const message = sanitizeMessage(rawMessage) || localizeError(canonical, { catalogue, lang: "en", variant }).message;
    return {
      code: canonical,
      rawCode,
      variant,
      status: statusNumber,
      message,
      retryAfter,
    };
  }

  function isContextInvalidatedError(errorOrMessage) {
    if (!errorOrMessage) return false;
    const text =
      typeof errorOrMessage === "string"
        ? errorOrMessage
        : String(errorOrMessage.message || errorOrMessage.lastError || errorOrMessage.error || "");
    return CONTEXT_INVALIDATED_RE.test(text);
  }

  function classifyChromeError(lastErrorMessage) {
    return isContextInvalidatedError(lastErrorMessage) ? "extension_context_invalidated" : null;
  }

  // First-run / setup state from GET /health. The popup shows Setup needed
  // whenever the backend is reachable but has no API key or missing models.
  function classifyHealth(health) {
    const data = health && typeof health === "object" ? health : {};
    const hasApiKey = data.has_api_key === true;
    const translateModel = typeof data.translate_model === "string" ? data.translate_model.trim() : "";
    const sttModel = typeof data.stt_model === "string" ? data.stt_model.trim() : "";
    const hasModels = Boolean(translateModel && sttModel);
    const ready = typeof data.ready === "boolean" ? data.ready : Boolean(hasApiKey && hasModels);
    return {
      state: ready ? "ready" : "setup",
      ready,
      hasApiKey,
      hasModels,
      translateModel,
      sttModel,
      missingApiKey: !ready && !hasApiKey,
      missingModels: !ready && hasApiKey && !hasModels,
    };
  }

  function mapTransportFailure({ timedOut = false, lastErrorMessage = "", errorMessage = "", catalogue } = {}) {
    const contextText = `${lastErrorMessage || ""} ${errorMessage || ""}`;
    if (isContextInvalidatedError(contextText)) {
      const info = localizeError("extension_context_invalidated", { catalogue, lang: "en" });
      return { code: "extension_context_invalidated", message: info.message, retryAfter: null };
    }
    const code = timedOut ? "request_timeout" : "backend_unreachable";
    const info = localizeError(code, { catalogue, lang: "en" });
    return { code, message: info.message, retryAfter: null };
  }

  function classifyPlayability(info) {
    if (!info || typeof info !== "object") return null;
    const status = String(info.playabilityStatus || "").trim().toUpperCase();
    const reason = String(info.playabilityReason || "").trim();
    const text = reason.toLowerCase();
    if (
      info.isLive === true ||
      info.isLiveNow === true ||
      info.isUpcoming === true ||
      status === "LIVE_STREAM" ||
      /live event will begin|premieres? in|this live event|is live now|live stream/.test(text)
    ) {
      return { code: "live_or_premiere", variant: null };
    }
    const statusImpliesUnavailable =
      ["ERROR", "UNPLAYABLE", "LOGIN_REQUIRED", "AGE_VERIFICATION_REQUIRED", "CONTENT_CHECK_REQUIRED"].includes(status);
    if (
      !statusImpliesUnavailable &&
      !/private video|members[- ]only|age[- ]restricted|not[\s\S]{0,40}available in your (?:country|region)|video unavailable/i.test(text)
    ) {
      return null;
    }
    if (/private video|video is private|this video is private/.test(text)) {
      return { code: "video_unavailable", variant: "private" };
    }
    if (/members[- ]only|members only|join this channel|channel'?s members|available to members|membership/.test(text)) {
      return { code: "video_unavailable", variant: "members_only" };
    }
    if (/age[- ]restricted|confirm your age|age verification|inappropriate for some users|age_verification_required/.test(text)) {
      return { code: "video_unavailable", variant: "age_restricted" };
    }
    if (
      /not[\s\S]{0,40}available in your (?:country|region)|blocked it in your country|geo[- ]?restricted|regional restriction|availability in your country/.test(
        text
      )
    ) {
      return { code: "video_unavailable", variant: "region_blocked" };
    }
    if (
      /video unavailable|this video is unavailable|has been removed|was removed|video has been deleted|deleted|no longer available|account .*terminated|terminated|removed by the uploader/.test(
        text
      )
    ) {
      return { code: "video_unavailable", variant: "removed" };
    }
    if (statusImpliesUnavailable) return { code: "video_unavailable", variant: null };
    return null;
  }

  function computeBackoff(attempt, { baseMs = 1000, factor = 2, maxMs = 8000 } = {}) {
    const n = Math.max(1, Math.floor(Number(attempt) || 1));
    const base = Math.max(0, Number(baseMs) || 0);
    const growth = Math.max(1, Number(factor) || 1);
    const cap = Math.max(0, Number(maxMs) || 0);
    const delay = base * Math.pow(growth, n - 1);
    if (!Number.isFinite(delay)) return cap;
    return Math.max(0, Math.min(cap, Math.round(delay)));
  }

  function retryDelayMs({
    code,
    status,
    retryAfter = null,
    attempt = 1,
    baseMs = 1000,
    maxMs = 8000,
    maxRetryAfterSec = 60,
  } = {}) {
    const canonical = normalizeCode(code);
    const isRateLimit =
      canonical === "rate_limited" || (canonical === "quota_exceeded" && Number(status) === 429);
    const hasRetryAfter =
      retryAfter !== null && retryAfter !== undefined && retryAfter !== "" && Number.isFinite(Number(retryAfter));
    if (isRateLimit && hasRetryAfter) {
      const seconds = Math.max(0, Math.min(Number(maxRetryAfterSec), Number(retryAfter)));
      return Math.round(seconds * 1000);
    }
    return computeBackoff(attempt, { baseMs, maxMs });
  }

  function shouldAutoRetry({
    code,
    status = null,
    retryAfter = null,
    attempt = 1,
    maxAttempts = 2,
    idempotent = true,
    maxRetryAfterSec = 60,
    catalogue,
  } = {}) {
    if (!idempotent) return false;
    if (!Number.isFinite(Number(attempt)) || Number(attempt) >= Number(maxAttempts)) return false;
    const canonical = normalizeCode(code, catalogue);
    if (RETRYABLE_TRANSPORT_CODES.has(canonical)) return true;
    if (canonical === "rate_limited") {
      if (retryAfter == null || retryAfter === "") return true;
      const seconds = Number(retryAfter);
      return Number.isFinite(seconds) && seconds >= 0 && seconds <= maxRetryAfterSec;
    }
    if (canonical === "quota_exceeded" && Number(status) === 429) {
      if (retryAfter == null) return true;
      const seconds = Number(retryAfter);
      return Number.isFinite(seconds) && seconds >= 0 && seconds <= maxRetryAfterSec;
    }
    return false;
  }

  function isIdempotentRequest(method, path) {
    const verb = String(method || "GET").toUpperCase();
    if (verb === "GET" || verb === "HEAD") return true;
    const cleanPath = String(path || "").split("?")[0].replace(/\/+$/, "");
    if (verb === "POST" && cleanPath === "/captions") return true;
    // /translate-cues already retries inside the backend with a strict attempt
    // budget, and generation jobs are side-effectful; only retry on explicit action.
    return false;
  }

  function recoveryFor(code, options = {}) {
    const { catalogue, lang = "en", variant = null, status = null, surface = "translation", rawCode = null } = options;
    const info = localizeError(code, { catalogue, lang, variant, status, rawCode });
    const strings = uiStrings(catalogue, lang);
    const buttons = [];
    switch (info.actionKind) {
      case "retry":
        buttons.push({ id: "retry", label: strings.retry, primary: true });
        break;
      case "reload":
        buttons.push({ id: "reload", label: strings.reloadTab, primary: true });
        break;
      case "resume":
        buttons.push({ id: "resume", label: strings.resume, primary: true });
        break;
      case "confirm":
        buttons.push({ id: "confirm", label: strings.continueAnyway, primary: true });
        buttons.push({ id: "cancel", label: strings.cancel, secondary: true });
        break;
      default:
        break;
    }
    if (surface === "captions" && info.code === "captions_unreadable") {
      buttons.push({ id: "generate", label: strings.generateInstead, secondary: true });
    }
    return { ...info, buttons };
  }

  function redactString(value) {
    let text = String(value == null ? "" : value);
    // URL userinfo (proxy credentials etc.)
    text = text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+)(?::([^/\s@]*))?@/gi, "$1<redacted>@");
    // Sensitive URL query parameters (YouTube timedtext PO tokens, signatures, API tokens, cookies...).
    text = text.replace(
      /([?&](?:pot|potc|signature|sig|lsig|n|expire|expires|token|access_token|refresh_token|id_token|pairing_token|pairing[_-]?token|key|api_key|apikey|auth|authorization|password|passwd|pwd|cookie|cookies|session|sessionid|sid|secret|proxy)=)([^&#\s]+)/gi,
      "$1<redacted>"
    );
    // Authorization / cookie headers.
    text = text.replace(/\b(Authorization|Proxy-Authorization|Cookie|Set-Cookie)\s*:\s*[^\r\n]+/gi, "$1: <redacted>");
    text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi, "$1 <redacted>");
    // Common API key/token shapes.
    text = text.replace(/\b(?:sk|pk|rk|gsk|ghp|gho|ghu|github_pat|xox[baprs]|AIza)[-_A-Za-z0-9]{8,}\b/g, "<redacted>");
    // KEY=value / KEY: value assignments for secret-looking names (plain or quoted JSON keys).
    text = text.replace(
      /(["']?)\b((?:GAPGPT|TRANSLATE|STT|WHISPER|OPENAI|ANTHROPIC|GOOGLE|YOUTUBE|GEMINI)_?(?:API_KEY|TOKEN|SECRET|COOKIE_FILE)|API_KEY|ACCESS_TOKEN|REFRESH_TOKEN|AUTH_TOKEN|PAIRING_?TOKEN(?:_FILE)?|PASSWORD|PASSWD|SECRET|AUTHORIZATION|COOKIE|SET_COOKIE|YTDLP_PROXY|HTTPS_PROXY|HTTP_PROXY|YTDLP_COOKIE_FILE|YTDLP_COOKIES_FROM_BROWSER)\b\1\s*([=:])\s*("[^"]*"|'[^']*'|[^\s,;}]+)/gi,
      (_match, quote, key, sep) => `${quote}${key}${quote}${sep}<redacted>`
    );
    return text;
  }

  const SENSITIVE_KEY_RE =
    /^(?:api[_-]?key|translate[_-]?api[_-]?key|stt[_-]?api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|pairing[_-]?token|pairingToken|token|secret|client[_-]?secret|password|passwd|pwd|cookie|cookies|authorization|proxy|ytdlp[_-]?proxy|https?[_-]?proxy|credentials?|session|sessionid)$/i;

  function redactValue(value, seen) {
    if (typeof value === "string") return redactString(value);
    if (value == null || typeof value !== "object") return value;
    const visited = seen || new WeakSet();
    if (visited.has(value)) return "[circular]";
    visited.add(value);
    if (Array.isArray(value)) return value.map((item) => redactValue(item, visited));
    const result = {};
    for (const [key, item] of Object.entries(value)) {
      if (SENSITIVE_KEY_RE.test(key) && typeof item !== "boolean" && item != null && typeof item !== "number") {
        result[key] = "<redacted>";
      } else if (SENSITIVE_KEY_RE.test(key) && typeof item === "number") {
        result[key] = "<redacted>";
      } else {
        result[key] = redactValue(item, visited);
      }
    }
    return result;
  }

  function safeNumber(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function buildDiagnostics(input = {}) {
    const {
      extensionVersion = "unknown",
      backendVersion = null,
      backendBaseUrl = "http://127.0.0.1:8000",
      health = null,
      config = null,
      error = null,
      status = null,
      settings = null,
      page = null,
      generatedAt = null,
      extra = null,
    } = input;
    const normalizedError = error
      ? (() => {
          const canonical = normalizeCode(error.code);
          return {
            code: canonical,
            variant: error.variant || null,
            status: safeNumber(error.status),
            message: sanitizeMessage(error.message || ""),
          };
        })()
      : null;
    const caption = status && status.caption && typeof status.caption === "object" ? status.caption : null;
    const diagnostics = {
      generatedAt: generatedAt || new Date().toISOString(),
      extensionVersion: String(extensionVersion || "unknown"),
      backendVersion: String(backendVersion || (config && config.app_version) || "unknown"),
      errorCode: normalizedError ? normalizedError.code : null,
      error: normalizedError,
      backend: {
        baseUrl: backendBaseUrl,
        health: health && typeof health === "object" ? health : health === null ? null : String(health),
        config:
          config && typeof config === "object"
            ? {
                app_version: config.app_version ?? null,
                max_video_minutes: safeNumber(config.max_video_minutes),
              }
            : null,
      },
      settings: {
        enabled: settings ? settings.enabled !== false : null,
        targetLang: settings ? String(settings.targetLang || "") : null,
        fontSize: settings ? safeNumber(settings.fontSize) : null,
        displayMode: settings ? (settings.displayMode === "both" ? "both" : "translated") : null,
      },
      page: {
        videoId: (page && page.videoId) || (status && status.videoId) || null,
        mode: (page && page.mode) || (status && status.mode) || null,
        sourceKind: (page && page.sourceKind) || (status && status.sourceKind) || null,
        hasCues: Boolean(page && page.hasCues != null ? page.hasCues : status && status.hasCues),
        caption: caption
          ? {
              strategy: caption.strategy || "",
              auto: caption.auto == null ? null : Boolean(caption.auto),
              lang: caption.lang || "",
              kind: caption.kind || "",
            }
          : null,
      },
    };
    if (extra && typeof extra === "object") diagnostics.extra = extra;
    return redactValue(diagnostics);
  }

  function formatDiagnostics(diagnostics) {
    return JSON.stringify(redactValue(diagnostics), null, 2);
  }

  return {
    UI_STRINGS,
    FALLBACK_CATALOGUE,
    RETRYABLE_TRANSPORT_CODES,
    normalizeCode,
    uiLanguage,
    pickUiLang,
    uiStrings,
    uiText,
    localizeError,
    warningInfo,
    sanitizeMessage,
    parseRetryAfter,
    parseApiErrorBody,
    isContextInvalidatedError,
    classifyChromeError,
    classifyHealth,
    mapTransportFailure,
    classifyPlayability,
    computeBackoff,
    retryDelayMs,
    shouldAutoRetry,
    isIdempotentRequest,
    recoveryFor,
    redactString,
    redactValue,
    buildDiagnostics,
    formatDiagnostics,
  };
});
