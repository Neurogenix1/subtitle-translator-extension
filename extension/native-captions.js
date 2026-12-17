/* Native-caption conflict helpers shared by content.js and Node unit tests.
 * Loaded before content.js as a classic script; exposes globalThis.YTSTNativeCaptions.
 * In Node, require() returns the same API. */
(function init(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.YTSTNativeCaptions = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function buildNativeCaptionHelpers() {
  "use strict";

  // These are the only extension states in which our overlay is on screen (or about to be).
  const OVERLAY_MODES = Object.freeze([
    "loading",
    "translating",
    "ready",
    "generating",
    "prompt",
  ]);
  const OVERLAY_MODE_SET = new Set(OVERLAY_MODES);

  // Current YouTube renderer plus known/newer variants. The broad attribute
  // selectors catch renderer class-name changes without touching transcript DOM.
  const CAPTION_SELECTORS = Object.freeze([
    ".ytp-caption-window-container",
    ".ytp-caption-window",
    ".caption-window",
    ".ytp-caption-segment",
    "[class*='ytp-caption' i]",
    "[class*='caption-window' i]",
    "[class*='caption-segment' i]",
    "[class*='caption-renderer' i]",
    "[class*='caption_renderer' i]",
    "ytd-caption-renderer",
    "yt-caption-renderer",
  ]);
  const CAPTION_SELECTOR = CAPTION_SELECTORS.join(", ");

  const STYLE_ID = "ytst-native-caption-style";
  const HIDDEN_CLASS = "ytst-native-caption-hidden";

  function shouldHideNativeCaptions({ enabled, videoId, mode } = {}) {
    return Boolean(enabled && videoId && OVERLAY_MODE_SET.has(mode));
  }

  function normalizePressed(value) {
    if (value === true || value === "true") return true;
    if (value === false || value === "false") return false;
    return null;
  }

  /**
   * Decide how to put YouTube's CC button back to the state the user had.
   * - initial true + now false  -> turn on (we must not leave CC off)
   * - initial false + now true  -> turn off (we temporarily enabled it)
   * - initial unknown + we may have enabled it + now true -> turn off
   * - otherwise leave it alone.
   */
  function ccRestoreAction({ initialPressed, currentPressed, didEnable } = {}) {
    const initial = normalizePressed(initialPressed);
    const current = normalizePressed(currentPressed);
    if (current === null) return "none";
    if (initial === true) return current ? "none" : "turn-on";
    if (initial === false) return current ? "turn-off" : "none";
    return didEnable && current ? "turn-off" : "none";
  }

  function captionStyleText() {
    const rule =
      "display: none !important; visibility: hidden !important; " +
      "opacity: 0 !important; pointer-events: none !important;";
    return `${CAPTION_SELECTOR} { ${rule} }\n.${HIDDEN_CLASS} { ${rule} }`;
  }

  return {
    OVERLAY_MODES,
    CAPTION_SELECTORS,
    CAPTION_SELECTOR,
    STYLE_ID,
    HIDDEN_CLASS,
    shouldHideNativeCaptions,
    normalizePressed,
    ccRestoreAction,
    captionStyleText,
  };
});
