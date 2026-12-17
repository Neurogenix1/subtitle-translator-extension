/* Player layout / placement helpers shared by content.js and Node unit tests.
 * Loaded before content.js as a classic script; exposes globalThis.YTSTPlayerLayout.
 * In Node, require() returns the same API. */
(function init(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.YTSTPlayerLayout = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function buildPlayerLayoutHelpers() {
  "use strict";

  const LAYOUTS = Object.freeze(["default", "theater", "fullscreen", "miniplayer"]);

  function resolvePlayerLayout({ fullscreen = false, miniplayer = false, theater = false } = {}) {
    if (fullscreen) return "fullscreen";
    if (miniplayer) return "miniplayer";
    if (theater) return "theater";
    return "default";
  }

  function isPlayerControlsVisible({
    autohide = false,
    hideControls = false,
    chromeDisplay = "",
    chromeVisibility = "",
    chromeOpacity = null,
  } = {}) {
    if (autohide || hideControls) return false;
    if (chromeDisplay === "none" || chromeVisibility === "hidden") return false;
    if (typeof chromeOpacity === "number" && Number.isFinite(chromeOpacity) && chromeOpacity <= 0.05) {
      return false;
    }
    return true;
  }

  function isAdBreakActive({ adShowing = false, adInterrupting = false, adOverlay = false } = {}) {
    return Boolean(adShowing || adInterrupting || adOverlay);
  }

  function computeSubtitleBottomPx({ playerHeight, controlsVisible = false, layout = "default" } = {}) {
    const height = Number.isFinite(playerHeight) && playerHeight > 0 ? playerHeight : 360;
    const mode = LAYOUTS.includes(layout) ? layout : "default";
    if (mode === "miniplayer") return controlsVisible ? 40 : 8;
    const minBase = mode === "fullscreen" ? 32 : mode === "theater" ? 28 : 18;
    const baseRatio = mode === "fullscreen" ? 0.1 : 0.11;
    const base = Math.max(minBase, Math.round(height * baseRatio));
    if (!controlsVisible) return base;
    let lift;
    if (mode === "fullscreen") lift = Math.max(56, Math.min(84, Math.round(height * 0.07)));
    else if (mode === "theater") lift = Math.max(48, Math.min(72, Math.round(height * 0.07)));
    else lift = Math.max(40, Math.min(60, Math.round(height * 0.11)));
    return base + lift;
  }

  function classifyYouTubePage({ hostname = "", pathname = "", isTopFrame = true } = {}) {
    const host = String(hostname || "").toLowerCase();
    const isYouTube = host === "youtube.com" || host === "www.youtube.com" || host.endsWith(".youtube.com");
    if (!isYouTube) return "other";
    if (!isTopFrame) return "embed";
    const path = String(pathname || "");
    if (path === "/watch") return "watch";
    if (path.startsWith("/shorts/")) return "shorts";
    if (path.startsWith("/embed/")) return "embed";
    if (path.startsWith("/live/")) return "live";
    return "other";
  }

  return {
    LAYOUTS,
    resolvePlayerLayout,
    isPlayerControlsVisible,
    isAdBreakActive,
    computeSubtitleBottomPx,
    classifyYouTubePage,
  };
});
