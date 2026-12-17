const test = require("node:test");
const assert = require("node:assert/strict");

const {
  OVERLAY_MODES,
  CAPTION_SELECTORS,
  STYLE_ID,
  HIDDEN_CLASS,
  shouldHideNativeCaptions,
  normalizePressed,
  ccRestoreAction,
  captionStyleText,
} = require("../native-captions.js");

test("native captions are hidden only while our overlay is active", () => {
  for (const mode of OVERLAY_MODES) {
    assert.equal(shouldHideNativeCaptions({ enabled: true, videoId: "abc123", mode }), true, mode);
  }
  for (const mode of ["idle", "off", "error", "dismissed", "unsupported", "prompt_error", "unknown"]) {
    assert.equal(shouldHideNativeCaptions({ enabled: true, videoId: "abc123", mode }), false, mode);
  }
});

test("native captions stay visible when the extension is disabled or no video is active", () => {
  assert.equal(shouldHideNativeCaptions({ enabled: false, videoId: "abc123", mode: "ready" }), false);
  assert.equal(shouldHideNativeCaptions({ enabled: true, videoId: null, mode: "ready" }), false);
  assert.equal(shouldHideNativeCaptions({ enabled: true, videoId: "", mode: "ready" }), false);
  assert.equal(shouldHideNativeCaptions(), false);
});

test("caption CSS covers current and newer renderers with important rules", () => {
  const css = captionStyleText();
  for (const selector of CAPTION_SELECTORS) {
    assert.ok(css.includes(selector), `missing ${selector}`);
  }
  assert.ok(css.includes(`.${HIDDEN_CLASS}`));
  assert.ok(css.includes("display: none !important"));
  assert.ok(css.includes("visibility: hidden !important"));
  assert.ok(css.includes("opacity: 0 !important"));
  assert.ok(css.includes("pointer-events: none !important"));
  assert.equal(STYLE_ID, "ytst-native-caption-style");
});

test("normalizePressed accepts booleans and aria-pressed strings only", () => {
  assert.equal(normalizePressed(true), true);
  assert.equal(normalizePressed("true"), true);
  assert.equal(normalizePressed(false), false);
  assert.equal(normalizePressed("false"), false);
  assert.equal(normalizePressed(null), null);
  assert.equal(normalizePressed(undefined), null);
  assert.equal(normalizePressed("mixed"), null);
});

test("ccRestoreAction restores a user's enabled CC", () => {
  assert.equal(
    ccRestoreAction({ initialPressed: true, currentPressed: false, didEnable: false }),
    "turn-on"
  );
  assert.equal(
    ccRestoreAction({ initialPressed: "true", currentPressed: "false", didEnable: false }),
    "turn-on"
  );
});

test("ccRestoreAction turns off CC that we enabled", () => {
  assert.equal(
    ccRestoreAction({ initialPressed: false, currentPressed: true, didEnable: true }),
    "turn-off"
  );
  assert.equal(
    ccRestoreAction({ initialPressed: "false", currentPressed: "true", didEnable: true }),
    "turn-off"
  );
  // Unknown initial state: only turn it off when we know we may have enabled it.
  assert.equal(
    ccRestoreAction({ initialPressed: null, currentPressed: true, didEnable: true }),
    "turn-off"
  );
  assert.equal(
    ccRestoreAction({ initialPressed: null, currentPressed: true, didEnable: false }),
    "none"
  );
});

test("ccRestoreAction never toggles CC that already matches the initial state", () => {
  for (const pressed of [true, false, null]) {
    assert.equal(
      ccRestoreAction({ initialPressed: pressed, currentPressed: pressed, didEnable: false }),
      "none"
    );
  }
  assert.equal(
    ccRestoreAction({ initialPressed: false, currentPressed: false, didEnable: true }),
    "none"
  );
  assert.equal(
    ccRestoreAction({ initialPressed: true, currentPressed: true, didEnable: true }),
    "none"
  );
  assert.equal(
    ccRestoreAction({ initialPressed: false, currentPressed: null, didEnable: true }),
    "none"
  );
});
