const test = require("node:test");
const assert = require("node:assert/strict");

const {
  LAYOUTS,
  resolvePlayerLayout,
  isPlayerControlsVisible,
  isAdBreakActive,
  computeSubtitleBottomPx,
  classifyYouTubePage,
} = require("../player-layout.js");

test("resolvePlayerLayout uses fullscreen > miniplayer > theater > default precedence", () => {
  assert.deepEqual([...LAYOUTS], ["default", "theater", "fullscreen", "miniplayer"]);
  assert.equal(resolvePlayerLayout({}), "default");
  assert.equal(resolvePlayerLayout({ theater: true }), "theater");
  assert.equal(resolvePlayerLayout({ theater: true, miniplayer: true }), "miniplayer");
  assert.equal(resolvePlayerLayout({ theater: true, miniplayer: true, fullscreen: true }), "fullscreen");
  assert.equal(resolvePlayerLayout({ miniplayer: true, fullscreen: true }), "fullscreen");
});

test("isPlayerControlsVisible respects autohide/hide classes and computed chrome styles", () => {
  assert.equal(isPlayerControlsVisible({}), true);
  assert.equal(isPlayerControlsVisible({ autohide: true }), false);
  assert.equal(isPlayerControlsVisible({ hideControls: true }), false);
  assert.equal(isPlayerControlsVisible({ chromeDisplay: "none" }), false);
  assert.equal(isPlayerControlsVisible({ chromeVisibility: "hidden" }), false);
  assert.equal(isPlayerControlsVisible({ chromeOpacity: 0 }), false);
  assert.equal(isPlayerControlsVisible({ chromeOpacity: 0.04 }), false);
  assert.equal(isPlayerControlsVisible({ chromeOpacity: 0.5 }), true);
  assert.equal(isPlayerControlsVisible({ chromeOpacity: Number.NaN }), true);
  assert.equal(isPlayerControlsVisible({ autohide: false, chromeOpacity: 1 }), true);
});

test("isAdBreakActive detects all ad markers", () => {
  assert.equal(isAdBreakActive({}), false);
  assert.equal(isAdBreakActive({ adShowing: true }), true);
  assert.equal(isAdBreakActive({ adInterrupting: true }), true);
  assert.equal(isAdBreakActive({ adOverlay: true }), true);
});

test("computeSubtitleBottomPx lifts subtitles while controls are visible", () => {
  assert.equal(computeSubtitleBottomPx({ playerHeight: 360, controlsVisible: false, layout: "default" }), 40);
  assert.equal(computeSubtitleBottomPx({ playerHeight: 360, controlsVisible: true, layout: "default" }), 80);
  assert.equal(computeSubtitleBottomPx({ playerHeight: 720, controlsVisible: false, layout: "theater" }), 79);
  assert.equal(computeSubtitleBottomPx({ playerHeight: 720, controlsVisible: true, layout: "theater" }), 129);
  assert.equal(computeSubtitleBottomPx({ playerHeight: 1080, controlsVisible: false, layout: "fullscreen" }), 108);
  assert.equal(computeSubtitleBottomPx({ playerHeight: 1080, controlsVisible: true, layout: "fullscreen" }), 184);
  assert.equal(computeSubtitleBottomPx({ playerHeight: 200, controlsVisible: false, layout: "miniplayer" }), 8);
  assert.equal(computeSubtitleBottomPx({ playerHeight: 200, controlsVisible: true, layout: "miniplayer" }), 40);
});

test("computeSubtitleBottomPx has safe defaults and always lifts when controls show", () => {
  assert.equal(computeSubtitleBottomPx(), 40);
  assert.equal(computeSubtitleBottomPx({ playerHeight: Number.NaN, layout: "unknown" }), 40);
  assert.equal(computeSubtitleBottomPx({ playerHeight: 0 }), 40);
  for (const layout of LAYOUTS) {
    for (const height of [140, 200, 360, 720, 1080]) {
      const hidden = computeSubtitleBottomPx({ playerHeight: height, controlsVisible: false, layout });
      const visible = computeSubtitleBottomPx({ playerHeight: height, controlsVisible: true, layout });
      assert.ok(visible > hidden, `${layout}@${height}: ${visible} should exceed ${hidden}`);
      assert.ok(hidden > 0, `${layout}@${height}: base must be positive`);
    }
  }
});

test("classifyYouTubePage distinguishes watch, shorts, embed, live and other pages", () => {
  assert.equal(classifyYouTubePage({ hostname: "www.youtube.com", pathname: "/watch" }), "watch");
  assert.equal(classifyYouTubePage({ hostname: "youtube.com", pathname: "/watch", isTopFrame: false }), "embed");
  assert.equal(classifyYouTubePage({ hostname: "www.youtube.com", pathname: "/shorts/abc123" }), "shorts");
  assert.equal(classifyYouTubePage({ hostname: "www.youtube.com", pathname: "/embed/abc123" }), "embed");
  assert.equal(classifyYouTubePage({ hostname: "www.youtube.com", pathname: "/live/abc123" }), "live");
  assert.equal(classifyYouTubePage({ hostname: "www.youtube.com", pathname: "/" }), "other");
  assert.equal(classifyYouTubePage({ hostname: "example.com", pathname: "/watch" }), "other");
  assert.equal(classifyYouTubePage(), "other");
});
