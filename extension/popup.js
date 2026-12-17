/* Popup: settings + backend status + copyable diagnostics. Settings live in chrome.storage.sync. */
const Controls = globalThis.YTSTSubtitleControls;
const I18n = globalThis.YTSTPopupI18n;
const Errors = globalThis.YTSTErrors;
const DEFAULTS = { ...Controls.DEFAULT_SETTINGS, popupLang: null };
let catalogue = Errors ? Errors.FALLBACK_CATALOGUE : null;
let currentHealth = null;
let currentHealthError = null;
let currentConfig = null;
let lastCaptionStatus = null;
let currentLang = "en";
let healthView = { state: "checking", kind: "checking" };
const PAIRING_TOKEN_KEY = "pairingToken";
let pairingHasToken = false;
let pairingBusy = false;
let pairingFeedbackState = null;

const LANG_SAMPLES = {
  fa: { rtl: true, text: "هیچ‌وقت رهایت نمی‌کنم" },
  en: { rtl: false, text: "Never gonna give you up" },
  ar: { rtl: true, text: "لن أتخلى عنك أبداً" },
  tr: { rtl: false, text: "Seni asla bırakmayacağım" },
  es: { rtl: false, text: "Nunca voy a abandonarte" },
  fr: { rtl: false, text: "Je ne t'abandonnerai jamais" },
  de: { rtl: false, text: "Ich werde dich niemals im Stich lassen" },
  ru: { rtl: false, text: "Я никогда тебя не подведу" },
  zh: { rtl: false, text: "我永远不会放弃你" },
  hi: { rtl: false, text: "मैं तुम्हें कभी निराश नहीं करूँगा" },
  he: { rtl: true, text: "לעולם לא אעזוב אותך" },
  ur: { rtl: true, text: "میں تمہیں کبھی نہیں چھوڑوں گا" },
};

const els = {
  popupLang: document.getElementById("popupLang"),
  enabled: document.getElementById("enabled"),
  targetLang: document.getElementById("targetLang"),
  fontSize: document.getElementById("fontSize"),
  fontSizeValue: document.getElementById("fontSizeValue"),
  textColor: document.getElementById("textColor"),
  textColorValue: document.getElementById("textColorValue"),
  backgroundOpacity: document.getElementById("backgroundOpacity"),
  backgroundOpacityValue: document.getElementById("backgroundOpacityValue"),
  textOutline: document.getElementById("textOutline"),
  bold: document.getElementById("bold"),
  shortcutsEnabled: document.getElementById("shortcutsEnabled"),
  clearCache: document.getElementById("clearCache"),
  cacheFeedback: document.getElementById("cacheFeedback"),
  resetDefaults: document.getElementById("resetDefaults"),
  modeRadios: Array.from(document.querySelectorAll('input[name="displayMode"]')),
  previewBox: document.getElementById("previewBox"),
  previewOriginal: document.getElementById("previewOriginal"),
  previewTranslated: document.getElementById("previewTranslated"),
  status: document.getElementById("status"),
  statusText: document.getElementById("statusText"),
  setupCard: document.getElementById("setupCard"),
  setupTitle: document.getElementById("setupTitle"),
  setupSteps: document.getElementById("setupSteps"),
  setupOffline: document.getElementById("setupOffline"),
  setupOfflineMessage: document.getElementById("setupOfflineMessage"),
  setupOfflineCommand: document.getElementById("setupOfflineCommand"),
  setupScriptsHint: document.getElementById("setupScriptsHint"),
  setupPairing: document.getElementById("setupPairing"),
  setupPairingMessage: document.getElementById("setupPairingMessage"),
  setupPairingAction: document.getElementById("setupPairingAction"),
  setupAction: document.getElementById("setupAction"),
  pairingState: document.getElementById("pairingState"),
  pairingToken: document.getElementById("pairingToken"),
  pairToken: document.getElementById("pairToken"),
  pairingFeedback: document.getElementById("pairingFeedback"),
  captionSource: document.getElementById("captionSource"),
  captionBadge: document.getElementById("captionBadge"),
  copyDiagnostics: document.getElementById("copyDiagnostics"),
};

function t(key, vars) {
  return I18n.translatePopup(currentLang, key, vars);
}

function normalizeTargetLang(value) {
  const base = String(value || "").toLowerCase().replace("_", "-").split("-")[0];
  return Object.prototype.hasOwnProperty.call(LANG_SAMPLES, base) ? base : DEFAULTS.targetLang;
}

function currentMode() {
  const checked = els.modeRadios.find((radio) => radio.checked);
  return checked ? checked.value : "translated";
}

function errorInfo(code, opts = {}) {
  if (!Errors) {
    return { code: code || "unknown_error", message: String(opts.message || t("statusError")) };
  }
  return Errors.localizeError(code, {
    catalogue,
    lang: currentLang,
    variant: opts.variant || null,
    status: opts.status,
    rawCode: opts.rawCode || null,
  });
}

async function loadCatalogue() {
  try {
    const res = await fetch(chrome.runtime.getURL("error-catalogue.json"), { cache: "no-store" });
    if (res && res.ok) {
      const data = await res.json();
      if (data && typeof data === "object" && data.entries && typeof data.entries === "object") {
        return data;
      }
    }
  } catch (_err) {
    /* compact fallback in error-handling.js keeps the popup usable */
  }
  return Errors ? Errors.FALLBACK_CATALOGUE : null;
}

function renderPreview() {
  const lang = normalizeTargetLang(els.targetLang.value);
  const sample = LANG_SAMPLES[lang] || LANG_SAMPLES.fa;
  const visual = Controls.computeSubtitleVisualStyle({
    fontSize: els.fontSize.value,
    textColor: els.textColor.value,
    backgroundOpacity: els.backgroundOpacity.value,
    textOutline: els.textOutline.checked,
    bold: els.bold.checked,
  });
  const bilingual = currentMode() === "both";
  els.fontSizeValue.textContent = `${visual.fontSizePx}px`;
  els.textColorValue.textContent = visual.textColor;
  els.backgroundOpacityValue.textContent = `${visual.backgroundOpacity}%`;
  els.previewBox.setAttribute("dir", sample.rtl ? "rtl" : "ltr");
  els.previewBox.dataset.bilingual = bilingual ? "true" : "false";
  els.previewBox.style.fontSize = `${visual.fontSizePx}px`;
  els.previewBox.style.color = visual.textColor;
  els.previewBox.style.backgroundColor = visual.backgroundRgba;
  els.previewOriginal.style.display = bilingual ? "" : "none";
  els.previewOriginal.style.fontSize = `${visual.originalFontSizePx}px`;
  els.previewOriginal.style.fontWeight = String(visual.originalWeight);
  els.previewOriginal.style.opacity = String(visual.originalOpacity);
  els.previewOriginal.style.textShadow = visual.textShadow;
  els.previewTranslated.style.fontWeight = String(visual.translationWeight);
  els.previewTranslated.style.textShadow = visual.textShadow;
  els.previewTranslated.setAttribute("dir", sample.rtl ? "rtl" : "ltr");
  els.previewTranslated.textContent = sample.text;
  const translatedSample = lang === "fa" || lang === "ar" || lang === "he" || lang === "ur" || lang === "hi";
  els.previewOriginal.textContent = translatedSample ? "Never gonna give you up" : "هرگز تو را ناامید نمی‌کنم";
  els.previewOriginal.setAttribute("dir", "auto");
}

function save(partial) {
  try {
    const pending = chrome.storage.sync.set(partial);
    if (pending && typeof pending.catch === "function") pending.catch(() => {});
  } catch (_err) {
    /* ignore storage errors in popup */
  }
}

function renderHealthStatus() {
  const view = healthView || { state: "checking", kind: "checking" };
  let text = "";
  if (view.kind === "ready") {
    text = t("statusBackendReady", {
      translateModel: view.translateModel || "",
      sttModel: view.sttModel || "",
    });
  } else if (view.kind === "noKey" || view.kind === "modelMissing") {
    text = t("statusSetupNeeded");
  } else if (view.kind === "offline") {
    const info = errorInfo(view.code || "backend_unreachable", {
      variant: view.variant || null,
      status: view.status,
    });
    if (info.code === "pairing_required" || info.code === "pairing_invalid") {
      text = info.message;
    } else {
      text = info.code === "backend_unreachable"
        ? `${info.message} ${t("statusStartBackendHint")}`
        : info.message;
    }
  } else {
    text = t("statusChecking");
  }
  els.status.dataset.state = view.state || "checking";
  els.statusText.textContent = text;
  renderSetupCard();
}

function renderSetupCard() {
  if (!els.setupCard) return;
  const view = healthView || { state: "checking", kind: "checking" };
  if (els.setupPairing) els.setupPairing.hidden = true;
  if (view.kind === "noKey" || view.kind === "modelMissing") {
    els.setupCard.hidden = false;
    els.setupCard.dataset.mode = "setup";
    els.setupTitle.textContent = t("setupTitle");
    els.setupSteps.hidden = false;
    els.setupOffline.hidden = true;
    els.setupAction.textContent = t("setupRecheck");
  } else if (view.kind === "offline") {
    const info = errorInfo(view.code || "backend_unreachable", {
      variant: view.variant || null,
      status: view.status,
    });
    if (info.code === "pairing_required" || info.code === "pairing_invalid") {
      els.setupCard.hidden = false;
      els.setupCard.dataset.mode = "pairing";
      els.setupTitle.textContent = t("setupPairingTitle");
      els.setupSteps.hidden = true;
      els.setupOffline.hidden = true;
      if (els.setupPairing) {
        els.setupPairing.hidden = false;
        if (els.setupPairingMessage) els.setupPairingMessage.textContent = info.message || "";
        if (els.setupPairingAction) els.setupPairingAction.textContent = info.action || "";
      }
      els.setupAction.textContent = t("setupRetry");
      return;
    }
    els.setupCard.hidden = false;
    els.setupCard.dataset.mode = "offline";
    els.setupTitle.textContent = t("setupOfflineTitle");
    els.setupSteps.hidden = true;
    els.setupOffline.hidden = false;
    els.setupOfflineMessage.textContent = info.message || "";
    els.setupOfflineCommand.textContent = info.command || "";
    els.setupOfflineCommand.hidden = !info.command;
    if (els.setupScriptsHint) els.setupScriptsHint.hidden = !info.command;
    els.setupAction.textContent = t("setupRetry");
  } else {
    els.setupCard.hidden = true;
  }
}

function setHealthView(state, kind, extra = {}) {
  healthView = { state, kind, ...extra };
  renderHealthStatus();
}

function renderCaptionStatus(status) {
  const set = (text, kind, badge) => {
    els.captionSource.textContent = text;
    els.captionBadge.dataset.kind = kind;
    els.captionBadge.textContent = badge;
  };
  if (!status || !status.mode) {
    set(t("captionOpenVideo"), "none", "—");
    return;
  }
  const errCode = status.errorCode || (status.error && status.error.code);
  if (errCode) {
    const variant = status.error && status.error.variant;
    const info = errorInfo(errCode, { variant });
    set(t("captionErrorWithCode", { message: info.message, code: info.code }), "error", t("badgeError"));
    return;
  }
  if (status.contextInvalidated) {
    const info = errorInfo("extension_context_invalidated");
    set(t("captionErrorWithCode", { message: info.message, code: info.code }), "error", t("badgeError"));
    return;
  }
  if (status.mode === "prompt") {
    set(t("statusNoCaptionsPrompt"), "none", t("badgeNone"));
    return;
  }
  if (status.mode === "dismissed") {
    set(t("statusNoCaptionsDeclined"), "none", t("badgeNone"));
    return;
  }
  if (status.mode === "generating") {
    set(t("statusGenerating"), "generated", t("badgeGen"));
    return;
  }
  if (status.mode === "prompt_error") {
    set(t("statusPromptError"), "error", t("badgeError"));
    return;
  }
  if (status.mode === "error") {
    set(t("statusError"), "error", t("badgeError"));
    return;
  }
  if (status.mode === "unsupported") {
    set(t("statusUnsupported"), "none", t("badgeLive"));
    return;
  }
  if (status.mode === "off") {
    set(t("statusOff"), "none", t("badgeOff"));
    return;
  }
  if (status.mode === "loading" || !status.caption) {
    set(t("statusDetecting"), "none", t("badgePending"));
    return;
  }
  const caption = status.caption;
  const lang = caption.lang ? ` (${caption.lang})` : "";
  if (caption.strategy === "generated") {
    set(t("statusGenerated"), "generated", t("badgeGen"));
  } else if (caption.auto === true) {
    set(t("statusAutoCaptions", { lang }), "auto", t("badgeAuto"));
  } else if (caption.strategy === "transcript-dom") {
    set(t("statusTranscriptPanel", { lang }), "transcript", t("badgeTranscript"));
  } else {
    set(t("statusManualCaptions", { lang }), "manual", t("badgeCc"));
  }
}

function applyLanguage(lang) {
  currentLang = I18n.normalizeLang(lang) || "en";
  document.documentElement.lang = currentLang;
  document.documentElement.dir = I18n.popupDirection(currentLang);
  document.title = t("title");
  document.querySelectorAll("[data-i18n]").forEach((el) => {
    el.textContent = t(el.getAttribute("data-i18n"));
  });
  document.querySelectorAll("[data-i18n-aria-label]").forEach((el) => {
    el.setAttribute("aria-label", t(el.getAttribute("data-i18n-aria-label")));
  });
  document.querySelectorAll("[data-i18n-title]").forEach((el) => {
    el.setAttribute("title", t(el.getAttribute("data-i18n-title")));
  });
  document.querySelectorAll("[data-i18n-placeholder]").forEach((el) => {
    el.setAttribute("placeholder", t(el.getAttribute("data-i18n-placeholder")));
  });
  if (els.popupLang) els.popupLang.value = currentLang;
  if (els.copyDiagnostics && !els.copyDiagnostics.disabled) {
    els.copyDiagnostics.dataset.copied = "false";
    els.copyDiagnostics.textContent = t("copyDiagnostics");
  }
  renderCacheFeedback();
  renderPairingState();
  renderPairingFeedback();
  renderHealthStatus();
  renderCaptionStatus(lastCaptionStatus);
  renderPreview();
}

let cacheBusy = false;
let cacheFeedbackState = null;

function renderCacheFeedback() {
  if (!els.cacheFeedback) return;
  if (!cacheFeedbackState) {
    els.cacheFeedback.hidden = true;
    els.cacheFeedback.textContent = "";
    els.cacheFeedback.dataset.state = "";
    return;
  }
  els.cacheFeedback.hidden = false;
  els.cacheFeedback.textContent = t(cacheFeedbackState.key, cacheFeedbackState.vars);
  els.cacheFeedback.dataset.state = cacheFeedbackState.state || "";
}

function renderPairingState() {
  if (!els.pairingState) return;
  els.pairingState.textContent = t(pairingHasToken ? "pairingPaired" : "pairingUnpaired");
  els.pairingState.dataset.state = pairingHasToken ? "paired" : "unpaired";
}

function renderPairingFeedback() {
  if (!els.pairingFeedback) return;
  if (!pairingFeedbackState) {
    els.pairingFeedback.hidden = true;
    els.pairingFeedback.textContent = "";
    els.pairingFeedback.dataset.state = "";
    return;
  }
  els.pairingFeedback.hidden = false;
  els.pairingFeedback.textContent = t(pairingFeedbackState.key);
  els.pairingFeedback.dataset.state = pairingFeedbackState.state || "";
}

async function refreshPairingState() {
  try {
    const stored = await chrome.storage.local.get(PAIRING_TOKEN_KEY);
    const token = stored && typeof stored[PAIRING_TOKEN_KEY] === "string" ? stored[PAIRING_TOKEN_KEY] : "";
    pairingHasToken = token.trim().length > 0;
  } catch (_err) {
    pairingHasToken = false;
  }
  renderPairingState();
}

async function savePairingToken() {
  if (!els.pairingToken || !els.pairToken || pairingBusy) return;
  const token = String(els.pairingToken.value || "").trim();
  if (!token) {
    pairingFeedbackState = { key: "pairingEmpty", state: "error" };
    renderPairingFeedback();
    return;
  }
  if (/[\s\x00-\x1f\x7f]/.test(token)) {
    pairingFeedbackState = { key: "pairingInvalidInput", state: "error" };
    renderPairingFeedback();
    return;
  }
  pairingBusy = true;
  els.pairToken.disabled = true;
  els.pairToken.textContent = t("pairingSaving");
  try {
    await chrome.storage.local.set({ [PAIRING_TOKEN_KEY]: token });
    els.pairingToken.value = "";
    pairingHasToken = true;
    renderPairingState();
    pairingFeedbackState = { key: "pairingSaved", state: "ok" };
    renderPairingFeedback();
    checkHealth();
  } catch (_err) {
    pairingFeedbackState = { key: "pairingSaveFailed", state: "error" };
    renderPairingFeedback();
  } finally {
    pairingBusy = false;
    els.pairToken.disabled = false;
    els.pairToken.textContent = t("pairButton");
  }
}

async function clearTranslationCache() {
  if (!els.clearCache || cacheBusy) return;
  cacheBusy = true;
  els.clearCache.disabled = true;
  els.clearCache.textContent = t("cacheClearing");
  const res = await sendMessage({ type: "cacheClear" });
  cacheBusy = false;
  els.clearCache.disabled = false;
  els.clearCache.textContent = t("clearCache");
  if (res && res.ok) {
    const cleared = res.cleared || {};
    const count = (value) => {
      const n = Number(value);
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    };
    cacheFeedbackState = {
      key: "cacheCleared",
      state: "ok",
      vars: {
        extension: count(cleared.extension),
        translations: count(cleared.translations),
        transcripts: count(cleared.transcripts),
        chunks: count(cleared.chunks),
      },
    };
  } else if (res && res.partial) {
    const cleared = res.cleared || {};
    const extensionCount = Number(cleared.extension);
    cacheFeedbackState = {
      key: "cacheClearPartial",
      state: "error",
      vars: {
        extension: Number.isFinite(extensionCount) && extensionCount > 0 ? Math.floor(extensionCount) : 0,
        message: res.message || t("cacheClearFailed"),
      },
    };
  } else {
    cacheFeedbackState = { key: "cacheClearFailed", state: "error" };
  }
  renderCacheFeedback();
}

function getActiveTab() {
  return new Promise((resolve) => {
    try {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (chrome.runtime.lastError) {
          resolve(null);
          return;
        }
        resolve((tabs && tabs[0]) || null);
      });
    } catch (_err) {
      resolve(null);
    }
  });
}

function requestCaptionStatus(tabId) {
  return new Promise((resolve) => {
    try {
      chrome.tabs.sendMessage(tabId, { type: "captionStatus" }, (response) => {
        if (chrome.runtime.lastError) {
          resolve(null);
          return;
        }
        resolve(response || null);
      });
    } catch (_err) {
      resolve(null);
    }
  });
}

async function checkCaptionStatus() {
  const tab = await getActiveTab();
  if (!tab || typeof tab.id !== "number" || !/^https:\/\/www\.youtube\.com\//.test(tab.url || "")) {
    lastCaptionStatus = null;
    renderCaptionStatus(null);
    return;
  }
  const status = await requestCaptionStatus(tab.id);
  lastCaptionStatus = status;
  renderCaptionStatus(status);
}

function sendMessage(message) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (response) => {
        const lastError = chrome.runtime.lastError ? chrome.runtime.lastError.message || "" : "";
        if (lastError) {
          const code = Errors ? Errors.classifyChromeError(lastError) || "unknown_error" : "unknown_error";
          resolve({ ok: false, status: 0, code, message: errorInfo(code).message });
          return;
        }
        if (!response) {
          const code = "unknown_error";
          resolve({ ok: false, status: 0, code, message: errorInfo(code).message });
          return;
        }
        resolve(response);
      });
    } catch (_err) {
      const text = _err && _err.message ? String(_err.message) : "";
      const code = Errors ? Errors.classifyChromeError(text) || "unknown_error" : "unknown_error";
      resolve({ ok: false, status: 0, code, message: errorInfo(code).message });
    }
  });
}

async function checkHealth() {
  setHealthView("checking", "checking");
  const res = await sendMessage({ type: "api", method: "GET", path: "/status", options: { timeoutMs: 4000 } });
  if (!res || !res.ok) {
    const code = Errors ? Errors.normalizeCode((res && res.code) || "backend_unreachable", catalogue) : "backend_unreachable";
    const info = errorInfo(code, { variant: res && res.variant, status: res && res.status });
    currentHealth = null;
    currentHealthError = {
      code: info.code,
      variant: (res && res.variant) || null,
      status: res && Number.isFinite(Number(res.status)) ? Number(res.status) : 0,
      message: info.message,
    };
    setHealthView("offline", "offline", {
      code: info.code,
      variant: info.variant,
      status: currentHealthError.status,
    });
    return;
  }
  const health = res.data || {};
  currentHealth = health;
  currentHealthError = null;
  const classified = Errors && typeof Errors.classifyHealth === "function"
    ? Errors.classifyHealth(health)
    : {
        state: health.ready ? "ready" : "setup",
        ready: !!health.ready,
        hasApiKey: !!health.has_api_key,
        hasModels: !!(health.translate_model && health.stt_model),
        translateModel: health.translate_model || "",
        sttModel: health.stt_model || "",
        missingApiKey: !health.ready && !health.has_api_key,
        missingModels: !health.ready && !!health.has_api_key && !(health.translate_model && health.stt_model),
      };
  if (classified.state === "ready") {
    setHealthView("online", "ready", {
      translateModel: classified.translateModel || "",
      sttModel: classified.sttModel || "",
    });
  } else if (classified.missingApiKey) {
    setHealthView("warn", "noKey", {
      missingApiKey: true,
      missingModels: classified.missingModels,
    });
  } else {
    setHealthView("warn", "modelMissing", {
      missingApiKey: false,
      missingModels: true,
    });
  }
}

async function copyText(text) {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (_err) {
    /* fall back to execCommand below */
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "-1000px";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch (_err) {
      ok = false;
    }
    ta.remove();
    return ok;
  } catch (_err) {
    return false;
  }
}

function manifestVersion() {
  try {
    const manifest = chrome.runtime.getManifest();
    return (manifest && manifest.version) || "unknown";
  } catch (_err) {
    return "unknown";
  }
}

async function readSettings() {
  try {
    const saved = await chrome.storage.sync.get(DEFAULTS);
    const normalized = Controls.normalizeSettings(saved);
    return { ...normalized, targetLang: normalizeTargetLang(normalized.targetLang) };
  } catch (_err) {
    return {
      enabled: els.enabled.checked,
      targetLang: normalizeTargetLang(els.targetLang.value),
      fontSize: Controls.normalizeFontSize(els.fontSize.value),
      textColor: Controls.normalizeTextColor(els.textColor.value),
      backgroundOpacity: Controls.normalizeBackgroundOpacity(els.backgroundOpacity.value),
      textOutline: els.textOutline.checked,
      bold: els.bold.checked,
      shortcutsEnabled: els.shortcutsEnabled.checked,
      displayMode: currentMode(),
      subtitlePosition: null,
    };
  }
}

async function buildAndCopyDiagnostics() {
  const button = els.copyDiagnostics;
  if (!Errors || !button) return;
  button.disabled = true;
  const tab = await getActiveTab();
  const isYouTube = !!tab && typeof tab.id === "number" && /^https:\/\/www\.youtube\.com\//.test(tab.url || "");
  const [healthRes, configRes, pageStatus, settings] = await Promise.all([
    sendMessage({ type: "api", method: "GET", path: "/status", options: { timeoutMs: 4000 } }),
    sendMessage({ type: "api", method: "GET", path: "/config", options: { timeoutMs: 4000 } }),
    isYouTube ? requestCaptionStatus(tab.id) : Promise.resolve(lastCaptionStatus),
    readSettings(),
  ]);
  const healthOk = !!(healthRes && healthRes.ok);
  const configOk = !!(configRes && configRes.ok);
  const health = healthOk
    ? healthRes.data || {}
    : {
        ok: false,
        code: Errors.normalizeCode((healthRes && healthRes.code) || "unknown_error", catalogue),
        status: healthRes && Number.isFinite(Number(healthRes.status)) ? Number(healthRes.status) : 0,
      };
  const config = configOk && configRes.data && typeof configRes.data === "object" ? configRes.data : null;
  if (healthOk) {
    currentHealth = health;
    currentHealthError = null;
  } else {
    currentHealth = null;
    currentHealthError = {
      code: health.code,
      status: health.status,
      message: errorInfo(health.code).message,
    };
  }
  if (configOk) currentConfig = config;
  if (pageStatus) lastCaptionStatus = pageStatus;

  const status = pageStatus || lastCaptionStatus;
  const pageCode = status && (status.errorCode || (status.error && status.error.code));
  const pageError = pageCode
    ? {
        code: pageCode,
        variant: (status.error && status.error.variant) || null,
        status: (status.error && status.error.status) || null,
        message: errorInfo(pageCode, {
          variant: status.error && status.error.variant,
          status: status.error && status.error.status,
        }).message,
      }
    : null;
  const backendError = healthOk
    ? null
    : {
        code: health.code,
        status: health.status,
        message: errorInfo(health.code, { status: health.status }).message,
      };
  const diagnostics = Errors.buildDiagnostics({
    extensionVersion: manifestVersion(),
    backendVersion: config && config.app_version ? config.app_version : null,
    backendBaseUrl: "http://127.0.0.1:8000",
    health,
    config,
    error: pageError || backendError,
    status: status || null,
    settings,
    page: status
      ? {
          videoId: status.videoId || null,
          mode: status.mode || null,
          sourceKind: status.sourceKind || null,
          hasCues: !!status.hasCues,
        }
      : null,
    extra: {
      backendHealthErrorCode: backendError ? backendError.code : null,
      contextInvalidated: !!(status && status.contextInvalidated),
    },
  });
  const text = Errors.formatDiagnostics(diagnostics);
  const ok = await copyText(text);
  button.disabled = false;
  button.dataset.copied = ok ? "true" : "false";
  button.textContent = ok ? t("copied") : t("copyFailed");
  if (button._resetTimer) clearTimeout(button._resetTimer);
  button._resetTimer = setTimeout(() => {
    button.dataset.copied = "false";
    button.textContent = t("copyDiagnostics");
    button._resetTimer = null;
  }, 1800);
}

function applySettingsToControls(saved) {
  const normalized = Controls.normalizeSettings(saved || DEFAULTS);
  els.enabled.checked = normalized.enabled;
  els.targetLang.value = normalizeTargetLang(normalized.targetLang);
  els.fontSize.value = String(normalized.fontSize);
  els.textColor.value = normalized.textColor;
  els.backgroundOpacity.value = String(normalized.backgroundOpacity);
  els.textOutline.checked = normalized.textOutline;
  els.bold.checked = normalized.bold;
  els.shortcutsEnabled.checked = normalized.shortcutsEnabled;
  els.modeRadios.forEach((radio) => {
    radio.checked = radio.value === normalized.displayMode;
  });
}

function bindControls() {
  els.enabled.addEventListener("change", () => save({ enabled: els.enabled.checked }));
  els.targetLang.addEventListener("change", () => {
    els.targetLang.value = normalizeTargetLang(els.targetLang.value);
    save({ targetLang: els.targetLang.value });
    renderPreview();
  });
  els.fontSize.addEventListener("input", () => {
    renderPreview();
  });
  els.fontSize.addEventListener("change", () => {
    const size = Controls.normalizeFontSize(els.fontSize.value);
    els.fontSize.value = String(size);
    renderPreview();
    save({ fontSize: size });
  });
  els.textColor.addEventListener("input", () => {
    renderPreview();
  });
  els.textColor.addEventListener("change", () => {
    save({ textColor: Controls.normalizeTextColor(els.textColor.value) });
  });
  els.backgroundOpacity.addEventListener("input", () => {
    renderPreview();
  });
  els.backgroundOpacity.addEventListener("change", () => {
    save({ backgroundOpacity: Controls.normalizeBackgroundOpacity(els.backgroundOpacity.value) });
  });
  els.textOutline.addEventListener("change", () => {
    renderPreview();
    save({ textOutline: els.textOutline.checked });
  });
  els.bold.addEventListener("change", () => {
    renderPreview();
    save({ bold: els.bold.checked });
  });
  els.shortcutsEnabled.addEventListener("change", () => {
    save({ shortcutsEnabled: els.shortcutsEnabled.checked });
  });
  if (els.clearCache) {
    els.clearCache.addEventListener("click", () => {
      clearTranslationCache();
    });
  }
  els.modeRadios.forEach((radio) => {
    radio.addEventListener("change", () => {
      if (!radio.checked) return;
      save({ displayMode: radio.value });
      renderPreview();
    });
  });
  els.resetDefaults.addEventListener("click", () => {
    const defaults = Controls.STYLE_DEFAULTS;
    els.fontSize.value = String(defaults.fontSize);
    els.textColor.value = defaults.textColor;
    els.backgroundOpacity.value = String(defaults.backgroundOpacity);
    els.textOutline.checked = defaults.textOutline;
    els.bold.checked = defaults.bold;
    renderPreview();
    save({
      fontSize: defaults.fontSize,
      textColor: defaults.textColor,
      backgroundOpacity: defaults.backgroundOpacity,
      textOutline: defaults.textOutline,
      bold: defaults.bold,
    });
  });
  els.popupLang.addEventListener("change", () => {
    const lang = I18n.normalizeLang(els.popupLang.value) || "en";
    save({ popupLang: lang });
    applyLanguage(lang);
  });
  els.status.addEventListener("click", () => {
    checkHealth();
  });
  if (els.setupAction) {
    els.setupAction.addEventListener("click", () => {
      checkHealth();
    });
  }
  if (els.pairToken) {
    els.pairToken.addEventListener("click", () => {
      savePairingToken();
    });
  }
  if (els.pairingToken) {
    els.pairingToken.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        savePairingToken();
      }
    });
  }
  if (els.copyDiagnostics) {
    els.copyDiagnostics.addEventListener("click", () => {
      buildAndCopyDiagnostics().catch(() => {
        els.copyDiagnostics.disabled = false;
        els.copyDiagnostics.dataset.copied = "false";
        els.copyDiagnostics.textContent = t("copyFailed");
      });
    });
  }
}

async function init() {
  if (Errors) catalogue = await loadCatalogue();
  let saved = { ...DEFAULTS };
  try {
    saved = (await chrome.storage.sync.get(DEFAULTS)) || { ...DEFAULTS };
  } catch (_err) {
    saved = { ...DEFAULTS };
  }
  applySettingsToControls(saved);
  const lang = I18n.resolvePopupLanguage({
    saved: saved.popupLang,
    navigatorLanguage: typeof navigator !== "undefined" ? navigator.language : "",
  });
  applyLanguage(lang);
  bindControls();
  await refreshPairingState();

  checkHealth();
  checkCaptionStatus();
  setInterval(checkCaptionStatus, 1000);
}

init();
