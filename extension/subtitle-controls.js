/* Shared Stage 4 subtitle controls helpers (settings normalization, styles, placement,
 * shortcuts, sync offset and bilingual line limits). Pure logic only: loaded before
 * content.js / popup.js as a classic script, exposes globalThis.YTSTSubtitleControls.
 * In Node, require() returns the same API. */
(function init(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.YTSTSubtitleControls = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function buildSubtitleControlsHelpers() {
  "use strict";

  const FONT_SIZE_MIN = 16;
  const FONT_SIZE_MAX = 44;
  const DEFAULT_FONT_SIZE = 26;
  const DEFAULT_TEXT_COLOR = "#ffffff";
  const DEFAULT_BACKGROUND_OPACITY = 82;
  const BACKGROUND_OPACITY_MIN = 0;
  const BACKGROUND_OPACITY_MAX = 100;

  const SYNC_OFFSET_STEP = 0.5;
  const SYNC_OFFSET_MIN = -30;
  const SYNC_OFFSET_MAX = 30;

  const MAX_SUBTITLE_LINES = 4;
  const ORIGINAL_LINE_LIMIT = 1;
  const TRANSLATED_LINE_LIMIT = 2;
  const BILINGUAL_TRANSLATED_LINE_LIMIT = 3;

  const POSITION_MARGIN_PX = 8;
  const DEFAULT_PLAYER_WIDTH = 640;
  const DEFAULT_PLAYER_HEIGHT = 360;

  const SHORTCUT_ACTIONS = Object.freeze({
    toggleSubtitles: "toggleSubtitles",
    offsetDown: "offsetDown",
    offsetUp: "offsetUp",
    toggleBilingual: "toggleBilingual",
  });

  const STYLE_DEFAULTS = Object.freeze({
    fontSize: DEFAULT_FONT_SIZE,
    textColor: DEFAULT_TEXT_COLOR,
    backgroundOpacity: DEFAULT_BACKGROUND_OPACITY,
    textOutline: true,
    bold: true,
  });

  const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    targetLang: "fa",
    fontSize: DEFAULT_FONT_SIZE,
    displayMode: "translated",
    shortcutsEnabled: true,
    textColor: DEFAULT_TEXT_COLOR,
    backgroundOpacity: DEFAULT_BACKGROUND_OPACITY,
    textOutline: true,
    bold: true,
    subtitlePosition: null,
  });

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function roundTo(value, digits = 2) {
    const factor = Math.pow(10, digits);
    const rounded = Math.round(value * factor) / factor;
    return rounded === 0 ? 0 : rounded;
  }

  function finitePositive(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  }

  function finiteNonNegative(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  }

  // ---------------------------------------------------------------- settings & styles

  function normalizeFontSize(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return DEFAULT_FONT_SIZE;
    const stepped = Math.round(n / 2) * 2;
    return clamp(stepped, FONT_SIZE_MIN, FONT_SIZE_MAX);
  }

  function normalizeTextColor(value) {
    const text = String(value == null ? "" : value).trim().toLowerCase();
    if (/^#[0-9a-f]{6}$/.test(text)) return text;
    const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(text);
    if (short) return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`;
    return DEFAULT_TEXT_COLOR;
  }

  function normalizeBackgroundOpacity(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return DEFAULT_BACKGROUND_OPACITY;
    return Math.round(clamp(n, BACKGROUND_OPACITY_MIN, BACKGROUND_OPACITY_MAX));
  }

  function normalizeBoolean(value, fallback) {
    return typeof value === "boolean" ? value : fallback;
  }

  function normalizeSubtitlePosition(value) {
    if (!value || typeof value !== "object") return null;
    const x = Number(value.x);
    const y = Number(value.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return {
      x: roundTo(clamp(x, 0, 100), 2),
      y: roundTo(clamp(y, 0, 100), 2),
    };
  }

  function normalizeStyleSettings(raw) {
    const input = raw && typeof raw === "object" ? raw : {};
    return {
      fontSize: normalizeFontSize(input.fontSize),
      textColor: normalizeTextColor(input.textColor),
      backgroundOpacity: normalizeBackgroundOpacity(input.backgroundOpacity),
      textOutline: normalizeBoolean(input.textOutline, STYLE_DEFAULTS.textOutline),
      bold: normalizeBoolean(input.bold, STYLE_DEFAULTS.bold),
    };
  }

  function normalizeSettings(raw) {
    const input = raw && typeof raw === "object" ? raw : {};
    const rawLang = String(input.targetLang || "")
      .toLowerCase()
      .replace("_", "-")
      .split("-")[0];
    const targetLang = /^[a-z]{2,3}$/.test(rawLang) ? rawLang : DEFAULT_SETTINGS.targetLang;
    return {
      enabled: input.enabled !== false,
      targetLang,
      fontSize: normalizeFontSize(input.fontSize),
      displayMode: input.displayMode === "both" ? "both" : "translated",
      shortcutsEnabled: normalizeBoolean(input.shortcutsEnabled, DEFAULT_SETTINGS.shortcutsEnabled),
      textColor: normalizeTextColor(input.textColor),
      backgroundOpacity: normalizeBackgroundOpacity(input.backgroundOpacity),
      textOutline: normalizeBoolean(input.textOutline, DEFAULT_SETTINGS.textOutline),
      bold: normalizeBoolean(input.bold, DEFAULT_SETTINGS.bold),
      subtitlePosition: normalizeSubtitlePosition(input.subtitlePosition),
    };
  }

  function computeSubtitleVisualStyle(raw) {
    const settings = normalizeStyleSettings(raw);
    const alpha = settings.backgroundOpacity / 100;
    const outline = settings.textOutline;
    const bold = settings.bold;
    return {
      fontSizePx: settings.fontSize,
      originalFontSizePx: Math.max(12, Math.round(settings.fontSize * 0.62)),
      textColor: settings.textColor,
      backgroundOpacity: settings.backgroundOpacity,
      backgroundRgba: `rgba(8, 8, 10, ${alpha.toFixed(2)})`,
      textOutline: outline,
      textShadow: outline
        ? "0 1px 2px rgba(0, 0, 0, 0.85), 0 0 3px rgba(0, 0, 0, 0.65)"
        : "none",
      bold,
      translationWeight: bold ? 700 : 400,
      originalWeight: bold ? 500 : 400,
      originalOpacity: 0.72,
    };
  }

  // ---------------------------------------------------------------- bilingual line limits

  function normalizeSingleLine(value) {
    return String(value == null ? "" : value)
      .replace(/\s+/g, " ")
      .trim();
  }

  function splitSubtitleLines(value, maxLines = TRANSLATED_LINE_LIMIT) {
    const lines = String(value == null ? "" : value)
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((line) => line.replace(/\s+/g, " ").trim())
      .filter(Boolean);
    const limitNumber = Number(maxLines);
    const limit = Number.isFinite(limitNumber) && limitNumber > 0
      ? Math.floor(limitNumber)
      : TRANSLATED_LINE_LIMIT;
    return lines.slice(0, limit);
  }

  function prepareSubtitleText({
    displayMode = "translated",
    original = "",
    translated = "",
    maxTotalLines = MAX_SUBTITLE_LINES,
  } = {}) {
    const bilingual = displayMode === "both";
    const totalLimitNumber = Number(maxTotalLines);
    const totalLimit = Number.isFinite(totalLimitNumber) && totalLimitNumber > 0
      ? Math.max(1, Math.floor(totalLimitNumber))
      : MAX_SUBTITLE_LINES;
    const originalText = bilingual ? normalizeSingleLine(original) : "";
    const translatedLimit = bilingual
      ? Math.max(1, Math.min(BILINGUAL_TRANSLATED_LINE_LIMIT, totalLimit - ORIGINAL_LINE_LIMIT))
      : TRANSLATED_LINE_LIMIT;
    const translatedLines = splitSubtitleLines(translated, translatedLimit);
    const translatedText = translatedLines.join("\n");
    return {
      bilingual,
      original: originalText,
      translated: translatedText,
      lineCount: (originalText ? ORIGINAL_LINE_LIMIT : 0) + translatedLines.length,
    };
  }

  // ---------------------------------------------------------------- sync offset

  function normalizeSyncOffset(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return 0;
    const stepped = Math.round(n / SYNC_OFFSET_STEP) * SYNC_OFFSET_STEP;
    const clamped = clamp(stepped, SYNC_OFFSET_MIN, SYNC_OFFSET_MAX);
    return clamped === 0 ? 0 : roundTo(clamped, 1);
  }

  function adjustSyncOffset(current, delta) {
    const base = normalizeSyncOffset(current);
    const change = Number(delta);
    if (!Number.isFinite(change)) return base;
    return normalizeSyncOffset(base + change);
  }

  function formatSyncOffset(value) {
    const offset = normalizeSyncOffset(value);
    const magnitude = Math.abs(offset).toFixed(1);
    const sign = offset > 0 ? "+" : offset < 0 ? "-" : "";
    return `Sync ${sign}${magnitude}s`;
  }

  function subtitleLookupTime(videoTime, offset) {
    const t = Number(videoTime);
    if (!Number.isFinite(t)) return 0;
    // Positive offset delays subtitles: show the cue for t - offset.
    return t - normalizeSyncOffset(offset);
  }

  function syncOffsetStorageKey(videoId) {
    return `syncOffset:${videoId == null ? "" : String(videoId).trim()}`;
  }

  // ---------------------------------------------------------------- keyboard shortcuts

  function isEditableNode(node) {
    if (!node || typeof node !== "object") return false;
    const tag = String(node.tagName || "").toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
    if (node.isContentEditable === true || node.contentEditable === "true") return true;
    if (typeof node.getAttribute === "function") {
      let role = "";
      let contentEditable = null;
      try {
        role = String(node.getAttribute("role") || "").toLowerCase();
        contentEditable = node.getAttribute("contenteditable");
      } catch (_err) {
        role = "";
        contentEditable = null;
      }
      if (role === "textbox" || role === "searchbox" || role === "combobox" || role === "spinbutton") {
        return true;
      }
      if (contentEditable !== null && contentEditable !== undefined && contentEditable !== "false") {
        return true;
      }
    }
    return false;
  }

  function isEditableTarget(target) {
    if (!target || typeof target !== "object") return false;
    const seen = new Set();
    let node = target;
    while (node && typeof node === "object" && !seen.has(node)) {
      seen.add(node);
      if (isEditableNode(node)) return true;
      node = node.parentElement || node.host || null;
    }
    return false;
  }

  function matchShortcut(event, context = {}) {
    if (!event || typeof event !== "object") return null;
    if (context.shortcutsEnabled === false) return null;
    if (context.watchPage !== true) return null;
    if (event.repeat === true || event.isComposing === true) return null;
    if (context.editable === true || isEditableTarget(context.target)) return null;
    if (event.altKey !== true) return null;
    if (event.ctrlKey === true || event.metaKey === true || event.shiftKey === true) return null;

    const key = typeof event.key === "string" ? event.key : "";
    const code = typeof event.code === "string" ? event.code : "";
    const lowerKey = key.length === 1 ? key.toLowerCase() : key;

    if (code === "KeyT" || lowerKey === "t") return SHORTCUT_ACTIONS.toggleSubtitles;
    if (code === "KeyB" || lowerKey === "b") return SHORTCUT_ACTIONS.toggleBilingual;
    if (code === "Comma" || key === ",") return SHORTCUT_ACTIONS.offsetDown;
    if (code === "Period" || key === ".") return SHORTCUT_ACTIONS.offsetUp;
    return null;
  }

  // ---------------------------------------------------------------- draggable placement

  function computeSubtitlePlacementBounds({
    playerWidth,
    playerHeight,
    boxWidth = 0,
    boxHeight = 0,
    controlsVisible = false,
    layout = "default",
    marginPx = POSITION_MARGIN_PX,
  } = {}) {
    const width = finitePositive(playerWidth, DEFAULT_PLAYER_WIDTH);
    const height = finitePositive(playerHeight, DEFAULT_PLAYER_HEIGHT);
    const margin = finiteNonNegative(marginPx, POSITION_MARGIN_PX);
    const maxBoxWidth = Math.max(0, width - margin * 2);
    const measuredWidth = finiteNonNegative(boxWidth, 0);
    const measuredHeight = finiteNonNegative(boxHeight, 0);
    const boxW = maxBoxWidth > 0 ? Math.min(measuredWidth, maxBoxWidth) : Math.min(measuredWidth, width);
    const boxH = Math.min(measuredHeight, height);
    const halfW = boxW / 2;
    const halfH = boxH / 2;

    let minX = margin + halfW;
    let maxX = width - margin - halfW;
    if (minX > maxX) {
      minX = width / 2;
      maxX = width / 2;
    }

    const bottomReserve = controlsVisible
      ? Math.max(margin, computeBottomPx(height, layout))
      : margin;
    let minY = margin + halfH;
    let maxY = height - bottomReserve - halfH;
    if (minY > maxY) {
      const center = (margin + (height - bottomReserve)) / 2;
      minY = center;
      maxY = center;
    }

    return {
      width,
      height,
      margin,
      boxWidth: boxW,
      boxHeight: boxH,
      halfW,
      halfH,
      bottomReserve,
      minX,
      maxX,
      minY,
      maxY,
    };
  }

  function computeBottomPx(playerHeight, layout) {
    const layoutHelpers = globalThis.YTSTPlayerLayout || null;
    if (layoutHelpers && typeof layoutHelpers.computeSubtitleBottomPx === "function") {
      return layoutHelpers.computeSubtitleBottomPx({
        playerHeight,
        controlsVisible: true,
        layout,
      });
    }
    if (typeof require === "function") {
      try {
        // eslint-disable-next-line global-require
        return require("./player-layout.js").computeSubtitleBottomPx({
          playerHeight,
          controlsVisible: true,
          layout,
        });
      } catch (_err) {
        /* fall through to a conservative default */
      }
    }
    const base = Math.max(18, Math.round(playerHeight * 0.11));
    const lift = Math.max(40, Math.min(60, Math.round(playerHeight * 0.11)));
    return base + lift;
  }

  function buildPlacement(centerX, centerY, bounds) {
    return {
      centerX,
      centerY,
      leftPx: Math.round(centerX),
      topPx: Math.round(centerY),
      xPercent: roundTo(clamp((centerX / bounds.width) * 100, 0, 100), 2),
      yPercent: roundTo(clamp((centerY / bounds.height) * 100, 0, 100), 2),
    };
  }

  function resolveSubtitlePlacement({
    position,
    playerWidth,
    playerHeight,
    boxWidth = 0,
    boxHeight = 0,
    controlsVisible = false,
    layout = "default",
    marginPx = POSITION_MARGIN_PX,
  } = {}) {
    const normalized = normalizeSubtitlePosition(position);
    if (!normalized) return null;
    const bounds = computeSubtitlePlacementBounds({
      playerWidth,
      playerHeight,
      boxWidth,
      boxHeight,
      controlsVisible,
      layout,
      marginPx,
    });
    const rawCenterX = (normalized.x / 100) * bounds.width;
    const rawCenterY = (normalized.y / 100) * bounds.height;
    const centerX = clamp(rawCenterX, bounds.minX, bounds.maxX);
    const centerY = clamp(rawCenterY, bounds.minY, bounds.maxY);
    return buildPlacement(centerX, centerY, bounds);
  }

  function computeDraggedSubtitlePosition({
    startCenterX,
    startCenterY,
    deltaX = 0,
    deltaY = 0,
    playerWidth,
    playerHeight,
    boxWidth = 0,
    boxHeight = 0,
    controlsVisible = false,
    layout = "default",
    marginPx = POSITION_MARGIN_PX,
  } = {}) {
    const bounds = computeSubtitlePlacementBounds({
      playerWidth,
      playerHeight,
      boxWidth,
      boxHeight,
      controlsVisible,
      layout,
      marginPx,
    });
    const baseX = Number.isFinite(Number(startCenterX))
      ? Number(startCenterX)
      : bounds.width / 2;
    const baseY = Number.isFinite(Number(startCenterY))
      ? Number(startCenterY)
      : bounds.height / 2;
    const dx = Number.isFinite(Number(deltaX)) ? Number(deltaX) : 0;
    const dy = Number.isFinite(Number(deltaY)) ? Number(deltaY) : 0;
    const centerX = clamp(baseX + dx, bounds.minX, bounds.maxX);
    const centerY = clamp(baseY + dy, bounds.minY, bounds.maxY);
    const placement = buildPlacement(centerX, centerY, bounds);
    return {
      position: { x: placement.xPercent, y: placement.yPercent },
      placement,
    };
  }

  return {
    FONT_SIZE_MIN,
    FONT_SIZE_MAX,
    DEFAULT_FONT_SIZE,
    DEFAULT_TEXT_COLOR,
    DEFAULT_BACKGROUND_OPACITY,
    BACKGROUND_OPACITY_MIN,
    BACKGROUND_OPACITY_MAX,
    SYNC_OFFSET_STEP,
    SYNC_OFFSET_MIN,
    SYNC_OFFSET_MAX,
    MAX_SUBTITLE_LINES,
    ORIGINAL_LINE_LIMIT,
    TRANSLATED_LINE_LIMIT,
    BILINGUAL_TRANSLATED_LINE_LIMIT,
    POSITION_MARGIN_PX,
    SHORTCUT_ACTIONS,
    STYLE_DEFAULTS,
    DEFAULT_SETTINGS,
    normalizeFontSize,
    normalizeTextColor,
    normalizeBackgroundOpacity,
    normalizeSubtitlePosition,
    normalizeStyleSettings,
    normalizeSettings,
    computeSubtitleVisualStyle,
    normalizeSingleLine,
    splitSubtitleLines,
    prepareSubtitleText,
    normalizeSyncOffset,
    adjustSyncOffset,
    formatSyncOffset,
    subtitleLookupTime,
    syncOffsetStorageKey,
    isEditableTarget,
    matchShortcut,
    computeSubtitlePlacementBounds,
    resolveSubtitlePlacement,
    computeDraggedSubtitlePosition,
  };
});
