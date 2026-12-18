/* Popup localization (English + Persian/RTL). Pure logic shared by popup.js and Node tests.
 * Loaded before popup.js as a classic script; exposes globalThis.YTSTPopupI18n. */
(function init(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.YTSTPopupI18n = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function buildPopupI18n() {
  "use strict";

  const POPUP_LANGUAGES = Object.freeze(["en", "fa"]);

  const POPUP_STRINGS = {
    en: {
      title: "Subtitle Translator",
      subtitle: "YouTube → translated captions",
      languageLabel: "Interface language",
      languageEnglish: "English",
      languagePersian: "فارسی",
      enabledLabel: "Show translated subtitles",
      enabledHint: "Overlay on regular YouTube videos",
      enabledAria: "Show translated subtitles",
      captionSourceLabel: "Caption source",
      targetLangLabel: "Target language",
      targetLangFa: "Persian (فارسی) — default",
      targetLangEn: "English",
      targetLangAr: "Arabic (العربية)",
      targetLangTr: "Turkish (Türkçe)",
      targetLangEs: "Spanish (Español)",
      targetLangFr: "French (Français)",
      targetLangDe: "German (Deutsch)",
      targetLangRu: "Russian (Русский)",
      targetLangZh: "Chinese (简体中文)",
      targetLangHi: "Hindi (हिन्दी)",
      targetLangHe: "Hebrew (עברית)",
      targetLangUr: "Urdu (اردو)",
      displayModeLabel: "Display mode",
      modeTranslated: "Translated only",
      modeBoth: "Original + translated",
      shortcutsLabel: "Keyboard shortcuts",
      shortcutsHint: "Alt+T subtitles · Alt+, / Alt+. sync · Alt+B bilingual",
      shortcutsAria: "Enable keyboard shortcuts",
      cacheLabel: "Translation cache",
      cacheHint: "Translated captions are saved in the extension and local backend. Clear cache wipes both.",
      clearCache: "Clear cache",
      clearCacheAria: "Clear extension and backend caches",
      cacheClearing: "Clearing…",
      cacheCleared: "Cache cleared — extension: {extension}, backend: {translations} translations, {transcripts} transcripts, {chunks} STT chunks",
      cacheClearFailed: "Could not clear the cache",
      cacheClearPartial: "Extension cache cleared ({extension}), but backend cache could not be cleared: {message}",
      styleSectionLabel: "Subtitle style",
      fontSizeLabel: "Subtitle font size",
      textColorLabel: "Text color",
      backgroundOpacityLabel: "Background opacity",
      textOutlineLabel: "Text outline",
      textOutlineHint: "Add an edge around subtitle text for readability",
      boldLabel: "Bold text",
      boldHint: "Use bold weight for the translated line",
      resetDefaults: "Reset to defaults",
      resetAria: "Reset style settings to defaults",
      previewLabel: "Preview",
      previewAria: "Subtitle preview",
      statusAria: "Backend status — activate to re-check",
      copyDiagnostics: "Copy diagnostics",
      copied: "Copied",
      copyFailed: "Copy failed",
      statusChecking: "Checking backend…",
      statusBackendReady: "Backend ready • {translateModel} • {sttModel}",
      statusStartBackendHint: "Run start.bat (Windows) or ./start.sh (macOS/Linux), or start it on 127.0.0.1:8000.",
      statusSetupNeeded: "Setup needed — finish backend configuration",
      setupTitle: "Setup needed",
      setupLead: "The backend is running, but it isn't configured yet. Finish these steps:",
      setupStepCopy: "1. Copy .env.example to .env",
      setupCopyHint: "Run this inside the backend folder (PowerShell or a macOS/Linux terminal).",
      setupStepKey: "2. Set TRANSLATE_API_KEY in backend/.env",
      setupModelsHint: "Choose a provider example in .env.example (OpenAI, OpenRouter, Ollama, GapGPT) and set TRANSLATE_MODEL and STT_MODEL (or WHISPER_MODEL); optional: run uv run python scripts/feasibility.py for hosted endpoints.",
      setupStepRestart: "3. Restart the backend (stop it with stop.bat / ./stop.sh, then start it again)",
      setupRecheck: "Check again",
      setupOfflineTitle: "Start the backend",
      setupPairingTitle: "Pair the extension",
      setupOfflineHint: "Run this command from the project folder, then press Retry.",
      setupScriptsHint: "Or use start.bat (Windows) / ./start.sh (macOS/Linux); stop.bat / ./stop.sh frees port 8000.",
      setupRetry: "Retry",
      pairingTitle: "Backend pairing",
      pairingLabel: "Pairing token",
      pairingHint: "Paste the Pairing token printed by start.bat or start.sh. It is stored only in this browser profile.",
      pairingPlaceholder: "Paste pairing token",
      pairingAria: "Pairing token",
      pairButton: "Pair",
      pairingSaving: "Saving…",
      pairingEmpty: "Paste the Pairing token first.",
      pairingSaved: "Pairing token saved.",
      pairingInvalidInput: "The token must be a single line with no spaces.",
      pairingSaveFailed: "Could not save the pairing token.",
      pairingPaired: "Paired",
      pairingUnpaired: "Not paired",
      captionOpenVideo: "Open a YouTube video to see the caption source.",
      captionErrorWithCode: "{message} [{code}]",
      badgeError: "ERROR",
      badgeNone: "NONE",
      badgeGen: "GEN",
      badgeLive: "LIVE",
      badgeOff: "OFF",
      badgeAuto: "AUTO",
      badgeTranscript: "TRANSCRIPT",
      badgeCc: "CC",
      badgePending: "…",
      statusNoCaptionsPrompt: "No captions found — generation offered",
      statusNoCaptionsDeclined: "No captions — generation declined",
      statusGenerating: "Generating subtitles (Whisper)…",
      statusPromptError: "Subtitle generation failed",
      statusError: "Caption detection failed on this page",
      statusUnsupported: "Live streams and premieres are not supported",
      statusOff: "Extension is turned off",
      statusDetecting: "Detecting captions…",
      statusGenerated: "Generated subtitles (Whisper)",
      statusAutoCaptions: "Auto-generated captions{lang}",
      statusTranscriptPanel: "Transcript panel{lang}",
      statusManualCaptions: "Manual captions{lang}",
    },
    fa: {
      title: "مترجم زیرنویس",
      subtitle: "یوتیوب → زیرنویس ترجمه‌شده",
      languageLabel: "زبان رابط کاربری",
      languageEnglish: "English",
      languagePersian: "فارسی",
      enabledLabel: "نمایش زیرنویس‌های ترجمه‌شده",
      enabledHint: "نمایش روی ویدیوهای معمولی یوتیوب",
      enabledAria: "نمایش زیرنویس‌های ترجمه‌شده",
      captionSourceLabel: "منبع زیرنویس",
      targetLangLabel: "زبان هدف",
      targetLangFa: "فارسی — پیش‌فرض",
      targetLangEn: "انگلیسی",
      targetLangAr: "عربی (العربية)",
      targetLangTr: "ترکی (Türkçe)",
      targetLangEs: "اسپانیایی (Español)",
      targetLangFr: "فرانسوی (Français)",
      targetLangDe: "آلمانی (Deutsch)",
      targetLangRu: "روسی (Русский)",
      targetLangZh: "چینی (简体中文)",
      targetLangHi: "هندی (हिन्दी)",
      targetLangHe: "عبری (עברית)",
      targetLangUr: "اردو",
      displayModeLabel: "حالت نمایش",
      modeTranslated: "فقط ترجمه",
      modeBoth: "متن اصلی + ترجمه",
      shortcutsLabel: "میان‌برهای صفحه‌کلید",
      shortcutsHint: "Alt+T زیرنویس · Alt+, / Alt+. همگام‌سازی · Alt+B دوزبانه",
      shortcutsAria: "فعال‌سازی میان‌برهای صفحه‌کلید",
      cacheLabel: "کش ترجمه",
      cacheHint: "زیرنویس‌های ترجمه‌شده و تولیدشده در افزونه و بک‌اند محلی ذخیره می‌شوند. پاک‌کردن کش هر دو را پاک می‌کند.",
      clearCache: "پاک‌کردن کش",
      clearCacheAria: "پاک‌کردن کش افزونه و بک‌اند",
      cacheClearing: "در حال پاک‌کردن…",
      cacheCleared: "کش پاک شد — افزونه: {extension}، بک‌اند: {translations} ترجمه، {transcripts} زیرنویس تولیدشده، {chunks} قطعه STT",
      cacheClearFailed: "پاک‌کردن کش ممکن نشد",
      cacheClearPartial: "کش افزونه پاک شد ({extension})، اما کش بک‌اند پاک نشد: {message}",
      styleSectionLabel: "ظاهر زیرنویس",
      fontSizeLabel: "اندازه قلم زیرنویس",
      textColorLabel: "رنگ متن",
      backgroundOpacityLabel: "کدری پس‌زمینه",
      textOutlineLabel: "حاشیه دور متن",
      textOutlineHint: "افزودن خط دور متن زیرنویس برای خوانایی بیشتر",
      boldLabel: "متن پررنگ",
      boldHint: "استفاده از وزن پررنگ برای خط ترجمه",
      resetDefaults: "بازنشانی به پیش‌فرض‌ها",
      resetAria: "بازنشانی تنظیمات ظاهری به مقادیر پیش‌فرض",
      previewLabel: "پیش‌نمایش",
      previewAria: "پیش‌نمایش زیرنویس",
      statusAria: "وضعیت بک‌اند — برای بررسی دوباره فعال کنید",
      copyDiagnostics: "کپی گزارش تشخیصی",
      copied: "کپی شد",
      copyFailed: "کپی ناموفق بود",
      statusChecking: "در حال بررسی بک‌اند…",
      statusBackendReady: "بک‌اند آماده است • {translateModel} • {sttModel}",
      statusStartBackendHint: "start.bat (ویندوز) یا ./start.sh (مک/لینوکس) را اجرا کنید، یا آن را روی 127.0.0.1:8000 شروع کنید.",
      statusSetupNeeded: "راه‌اندازی لازم است — پیکربندی بک‌اند را کامل کنید",
      setupTitle: "راه‌اندازی لازم است",
      setupLead: "بک‌اند در حال اجراست، اما هنوز پیکربندی نشده است. این مراحل را کامل کنید:",
      setupStepCopy: "۱. فایل .env.example را به .env کپی کنید",
      setupCopyHint: "این را در پوشه backend اجرا کنید (PowerShell یا ترمینال مک/لینوکس).",
      setupStepKey: "۲. مقدار TRANSLATE_API_KEY را در backend/.env تنظیم کنید",
      setupModelsHint: "یک نمونه سرویس‌دهنده در .env.example (OpenAI، OpenRouter، Ollama، GapGPT) را انتخاب کنید و TRANSLATE_MODEL و STT_MODEL (یا WHISPER_MODEL) را تنظیم کنید؛ اختیاری: برای نقطه‌های پایانی میزبانی‌شده دستور uv run python scripts/feasibility.py را اجرا کنید.",
      setupStepRestart: "۳. بک‌اند را دوباره راه‌اندازی کنید (با stop.bat / ./stop.sh متوقف و سپس دوباره اجرا کنید)",
      setupRecheck: "بررسی دوباره",
      setupOfflineTitle: "بک‌اند را اجرا کنید",
      setupPairingTitle: "افزونه را جفت کنید",
      setupOfflineHint: "این دستور را از پوشه پروژه اجرا کنید، سپس «تلاش دوباره» را بزنید.",
      setupScriptsHint: "یا از start.bat (ویندوز) / ./start.sh (مک/لینوکس) استفاده کنید؛ stop.bat / ./stop.sh پورت ۸۰۰۰ را آزاد می‌کند.",
      setupRetry: "تلاش دوباره",
      pairingTitle: "جفت‌سازی بک‌اند",
      pairingLabel: "توکن جفت‌سازی",
      pairingHint: "توکن جفت‌سازی چاپ‌شده توسط start.bat یا start.sh را جای‌گذاری کنید. این توکن فقط در نمایه همین مرورگر ذخیره می‌شود.",
      pairingPlaceholder: "توکن جفت‌سازی را جای‌گذاری کنید",
      pairingAria: "توکن جفت‌سازی",
      pairButton: "جفت‌سازی",
      pairingSaving: "در حال ذخیره…",
      pairingEmpty: "ابتدا توکن جفت‌سازی را جای‌گذاری کنید.",
      pairingSaved: "توکن جفت‌سازی ذخیره شد.",
      pairingInvalidInput: "توکن باید یک‌خطی و بدون فاصله باشد.",
      pairingSaveFailed: "ذخیره توکن جفت‌سازی ممکن نشد.",
      pairingPaired: "جفت‌شده",
      pairingUnpaired: "جفت‌نشده",
      captionOpenVideo: "برای دیدن منبع زیرنویس، یک ویدیوی یوتیوب باز کنید.",
      captionErrorWithCode: "{message} [{code}]",
      badgeError: "خطا",
      badgeNone: "بدون",
      badgeGen: "تولیدی",
      badgeLive: "زنده",
      badgeOff: "خاموش",
      badgeAuto: "خودکار",
      badgeTranscript: "متن",
      badgeCc: "CC",
      badgePending: "…",
      statusNoCaptionsPrompt: "زیرنویسی پیدا نشد — تولید پیشنهاد شد",
      statusNoCaptionsDeclined: "زیرنویسی نیست — تولید رد شد",
      statusGenerating: "در حال تولید زیرنویس (Whisper)…",
      statusPromptError: "تولید زیرنویس ناموفق بود",
      statusError: "تشخیص زیرنویس در این صفحه ناموفق بود",
      statusUnsupported: "پخش زنده و نمایش‌های افتتاحیه پشتیبانی نمی‌شوند",
      statusOff: "افزونه خاموش است",
      statusDetecting: "در حال تشخیص زیرنویس…",
      statusGenerated: "زیرنویس تولیدشده (Whisper)",
      statusAutoCaptions: "زیرنویس خودکار{lang}",
      statusTranscriptPanel: "پنل رونوشت{lang}",
      statusManualCaptions: "زیرنویس دستی{lang}",
    },
  };

  function normalizeLang(value) {
    const base = String(value == null ? "" : value)
      .trim()
      .toLowerCase()
      .replace("_", "-")
      .split("-")[0];
    return POPUP_LANGUAGES.includes(base) ? base : "";
  }

  function resolvePopupLanguage({ saved = null, navigatorLanguage = "", navigatorLanguages = null } = {}) {
    const savedLang = normalizeLang(saved);
    if (savedLang) return savedLang;
    let browser = navigatorLanguage;
    if (!browser && Array.isArray(navigatorLanguages) && navigatorLanguages.length) {
      browser = navigatorLanguages[0];
    }
    return normalizeLang(browser) === "fa" ? "fa" : "en";
  }

  function popupDirection(lang) {
    return normalizeLang(lang) === "fa" ? "rtl" : "ltr";
  }

  function translatePopup(lang, key, vars) {
    const resolved = normalizeLang(lang) || "en";
    const dictionary = POPUP_STRINGS[resolved] || POPUP_STRINGS.en;
    let text = typeof dictionary[key] === "string"
      ? dictionary[key]
      : typeof POPUP_STRINGS.en[key] === "string"
        ? POPUP_STRINGS.en[key]
        : String(key);
    if (vars && typeof vars === "object") {
      for (const [name, value] of Object.entries(vars)) {
        text = text.split(`{${name}}`).join(String(value));
      }
    }
    return text;
  }

  return {
    POPUP_LANGUAGES,
    POPUP_STRINGS,
    normalizeLang,
    resolvePopupLanguage,
    popupDirection,
    translatePopup,
  };
});
