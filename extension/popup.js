/* Popup: settings + backend status + copyable diagnostics. Settings live in chrome.storage.sync. */
const DEFAULTS = { enabled: true, targetLang: "fa", fontSize: 26, displayMode: "translated" };
const Errors = globalThis.YTSTErrors;
let catalogue = Errors ? Errors.FALLBACK_CATALOGUE : null;
let currentHealth = null;
let currentHealthError = null;
let currentConfig = null;
let lastCaptionStatus = null;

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
  enabled: document.getElementById("enabled"),
  targetLang: document.getElementById("targetLang"),
  fontSize: document.getElementById("fontSize"),
  fontSizeValue: document.getElementById("fontSizeValue"),
  modeRadios: Array.from(document.querySelectorAll('input[name="displayMode"]')),
  previewBox: document.getElementById("previewBox"),
  previewOriginal: document.getElementById("previewOriginal"),
  previewTranslated: document.getElementById("previewTranslated"),
  status: document.getElementById("status"),
  statusText: document.getElementById("statusText"),
  captionSource: document.getElementById("captionSource"),
  captionBadge: document.getElementById("captionBadge"),
  copyDiagnostics: document.getElementById("copyDiagnostics"),
};

function normalizeLang(value) {
  const base = String(value || "").toLowerCase().replace("_", "-").split("-")[0];
  return Object.prototype.hasOwnProperty.call(LANG_SAMPLES, base) ? base : DEFAULTS.targetLang;
}

function normalizeFontSize(value) {
  const size = Number(value);
  if (!Number.isFinite(size)) return DEFAULTS.fontSize;
  return Math.max(16, Math.min(44, Math.round(size / 2) * 2));
}

function currentMode() {
  const checked = els.modeRadios.find((radio) => radio.checked);
  return checked ? checked.value : "translated";
}

function uiStrings() {
  return Errors ? Errors.uiStrings(catalogue, "en") : { copyDiagnostics: "Copy diagnostics", copied: "Copied" };
}

function errorInfo(code, opts = {}) {
  if (!Errors) return { code: code || "unknown_error", message: String(opts.message || "Request failed.") };
  return Errors.localizeError(code, {
    catalogue,
    lang: "en",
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
  const lang = normalizeLang(els.targetLang.value);
  const sample = LANG_SAMPLES[lang] || LANG_SAMPLES.fa;
  const size = normalizeFontSize(els.fontSize.value);
  els.fontSizeValue.textContent = `${size}px`;
  els.previewBox.setAttribute("dir", sample.rtl ? "rtl" : "ltr");
  els.previewTranslated.setAttribute("dir", sample.rtl ? "rtl" : "ltr");
  els.previewTranslated.textContent = sample.text;
  els.previewBox.style.fontSize = `${size}px`;
  els.previewOriginal.style.display = currentMode() === "both" ? "block" : "none";
  const translatedSample = lang === "fa" || lang === "ar" || lang === "he" || lang === "ur" || lang === "hi";
  els.previewOriginal.textContent = translatedSample ? "Never gonna give you up" : "هرگز تو را ناامید نمی‌کنم";
  els.previewOriginal.setAttribute("dir", "auto");
}

function save(partial) {
  try {
    chrome.storage.sync.set(partial).catch(() => {});
  } catch (_err) {
    /* ignore storage errors in popup */
  }
}

function setStatus(state, text) {
  els.status.dataset.state = state;
  els.statusText.textContent = text;
}

function renderCaptionStatus(status) {
  const set = (text, kind, badge) => {
    els.captionSource.textContent = text;
    els.captionBadge.dataset.kind = kind;
    els.captionBadge.textContent = badge;
  };
  if (!status || !status.mode) {
    set("Open a YouTube video to see the caption source.", "none", "—");
    return;
  }
  const errCode = status.errorCode || (status.error && status.error.code);
  if (errCode) {
    const variant = status.error && status.error.variant;
    const info = errorInfo(errCode, { variant });
    set(`${info.message} [${info.code}]`, "error", "ERROR");
    return;
  }
  if (status.contextInvalidated) {
    const info = errorInfo("extension_context_invalidated");
    set(`${info.message} [${info.code}]`, "error", "ERROR");
    return;
  }
  if (status.mode === "prompt") {
    set("No captions found — generation offered", "none", "NONE");
    return;
  }
  if (status.mode === "dismissed") {
    set("No captions — generation declined", "none", "NONE");
    return;
  }
  if (status.mode === "generating") {
    set("Generating subtitles (Whisper)…", "generated", "GEN");
    return;
  }
  if (status.mode === "prompt_error") {
    set("Subtitle generation failed", "error", "ERROR");
    return;
  }
  if (status.mode === "error") {
    set("Caption detection failed on this page", "error", "ERROR");
    return;
  }
  if (status.mode === "unsupported") {
    set("Live streams and premieres are not supported", "none", "LIVE");
    return;
  }
  if (status.mode === "off") {
    set("Extension is turned off", "none", "OFF");
    return;
  }
  if (status.mode === "loading" || !status.caption) {
    set("Detecting captions…", "none", "…");
    return;
  }
  const caption = status.caption;
  const lang = caption.lang ? ` (${caption.lang})` : "";
  if (caption.strategy === "generated") {
    set("Generated subtitles (Whisper)", "generated", "GEN");
  } else if (caption.auto === true) {
    set(`Auto-generated captions${lang}`, "auto", "AUTO");
  } else if (caption.strategy === "transcript-dom") {
    set(`Transcript panel${lang}`, "transcript", "TRANSCRIPT");
  } else {
    set(`Manual captions${lang}`, "manual", "CC");
  }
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
  setStatus("checking", "Checking backend…");
  const res = await sendMessage({ type: "api", method: "GET", path: "/health", options: { timeoutMs: 4000 } });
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
    const text =
      info.code === "backend_unreachable"
        ? `${info.message} Start it on 127.0.0.1:8000.`
        : info.message;
    setStatus("offline", text);
    return;
  }
  const health = res.data || {};
  currentHealth = health;
  currentHealthError = null;
  if (health.ready) {
    setStatus("online", `Backend ready • ${health.translate_model} • ${health.stt_model}`);
  } else if (!health.has_api_key) {
    setStatus("warn", errorInfo("provider_auth").message);
  } else {
    setStatus("warn", errorInfo("model_not_found").message);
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
    return {
      enabled: saved.enabled !== false,
      targetLang: normalizeLang(saved.targetLang),
      fontSize: normalizeFontSize(saved.fontSize),
      displayMode: saved.displayMode === "both" ? "both" : "translated",
    };
  } catch (_err) {
    return {
      enabled: els.enabled.checked,
      targetLang: normalizeLang(els.targetLang.value),
      fontSize: normalizeFontSize(els.fontSize.value),
      displayMode: currentMode(),
    };
  }
}

async function buildAndCopyDiagnostics() {
  const button = els.copyDiagnostics;
  if (!Errors || !button) return;
  const strings = uiStrings();
  button.disabled = true;
  const tab = await getActiveTab();
  const isYouTube = !!tab && typeof tab.id === "number" && /^https:\/\/www\.youtube\.com\//.test(tab.url || "");
  const [healthRes, configRes, pageStatus, settings] = await Promise.all([
    sendMessage({ type: "api", method: "GET", path: "/health", options: { timeoutMs: 4000 } }),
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
  button.textContent = ok ? strings.copied || "Copied" : "Copy failed";
  if (button._resetTimer) clearTimeout(button._resetTimer);
  button._resetTimer = setTimeout(() => {
    button.dataset.copied = "false";
    button.textContent = strings.copyDiagnostics || "Copy diagnostics";
    button._resetTimer = null;
  }, 1800);
}

async function init() {
  if (Errors) catalogue = await loadCatalogue();
  try {
    const saved = await chrome.storage.sync.get(DEFAULTS);
    els.enabled.checked = saved.enabled !== false;
    els.targetLang.value = normalizeLang(saved.targetLang);
    els.fontSize.value = String(normalizeFontSize(saved.fontSize));
    const mode = saved.displayMode === "both" ? "both" : "translated";
    els.modeRadios.forEach((radio) => {
      radio.checked = radio.value === mode;
    });
  } catch (_err) {
    els.enabled.checked = DEFAULTS.enabled;
    els.targetLang.value = DEFAULTS.targetLang;
    els.fontSize.value = String(DEFAULTS.fontSize);
    els.modeRadios.forEach((radio) => {
      radio.checked = radio.value === DEFAULTS.displayMode;
    });
  }
  renderPreview();

  els.enabled.addEventListener("change", () => save({ enabled: els.enabled.checked }));
  els.targetLang.addEventListener("change", () => {
    els.targetLang.value = normalizeLang(els.targetLang.value);
    save({ targetLang: els.targetLang.value });
    renderPreview();
  });
  els.fontSize.addEventListener("input", () => {
    renderPreview();
  });
  els.fontSize.addEventListener("change", () => {
    const size = normalizeFontSize(els.fontSize.value);
    els.fontSize.value = String(size);
    renderPreview();
    save({ fontSize: size });
  });
  els.modeRadios.forEach((radio) => {
    radio.addEventListener("change", () => {
      if (!radio.checked) return;
      save({ displayMode: radio.value });
      renderPreview();
    });
  });
  els.status.addEventListener("click", () => {
    checkHealth();
  });
  if (els.copyDiagnostics) {
    els.copyDiagnostics.addEventListener("click", () => {
      buildAndCopyDiagnostics().catch(() => {
        els.copyDiagnostics.disabled = false;
        els.copyDiagnostics.dataset.copied = "false";
        els.copyDiagnostics.textContent = "Copy failed";
      });
    });
  }

  checkHealth();
  checkCaptionStatus();
  setInterval(checkCaptionStatus, 1000);
}

init();
