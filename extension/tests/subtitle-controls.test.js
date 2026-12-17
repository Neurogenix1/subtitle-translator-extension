const test = require("node:test");
const assert = require("node:assert/strict");

const Controls = require("../subtitle-controls.js");
const { computeSubtitleBottomPx } = require("../player-layout.js");

const {
  DEFAULT_SETTINGS,
  STYLE_DEFAULTS,
  SHORTCUT_ACTIONS,
  SYNC_OFFSET_MAX,
  SYNC_OFFSET_MIN,
  normalizeFontSize,
  normalizeTextColor,
  normalizeBackgroundOpacity,
  normalizeSubtitlePosition,
  normalizeStyleSettings,
  normalizeSettings,
  computeSubtitleVisualStyle,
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
} = Controls;

test("settings defaults and normalization cover all Stage 4 controls", () => {
  assert.deepEqual({ ...DEFAULT_SETTINGS }, {
    enabled: true,
    targetLang: "fa",
    fontSize: 26,
    displayMode: "translated",
    shortcutsEnabled: true,
    textColor: "#ffffff",
    backgroundOpacity: 82,
    textOutline: true,
    bold: true,
    subtitlePosition: null,
  });
  assert.deepEqual({ ...STYLE_DEFAULTS }, {
    fontSize: 26,
    textColor: "#ffffff",
    backgroundOpacity: 82,
    textOutline: true,
    bold: true,
  });

  assert.equal(normalizeFontSize(10), 16);
  assert.equal(normalizeFontSize(99), 44);
  assert.equal(normalizeFontSize(25), 26);
  assert.equal(normalizeFontSize("30"), 30);
  assert.equal(normalizeFontSize(Number.NaN), 26);

  assert.equal(normalizeTextColor("#ABC"), "#aabbcc");
  assert.equal(normalizeTextColor(" #FF00aa "), "#ff00aa");
  assert.equal(normalizeTextColor("red"), "#ffffff");
  assert.equal(normalizeTextColor(""), "#ffffff");

  assert.equal(normalizeBackgroundOpacity(-5), 0);
  assert.equal(normalizeBackgroundOpacity(150), 100);
  assert.equal(normalizeBackgroundOpacity(82.4), 82);
  assert.equal(normalizeBackgroundOpacity("not-a-number"), 82);

  assert.equal(normalizeSubtitlePosition(null), null);
  assert.equal(normalizeSubtitlePosition({ x: "nope", y: 10 }), null);
  assert.deepEqual(normalizeSubtitlePosition({ x: 150, y: -20 }), { x: 100, y: 0 });
  assert.deepEqual(normalizeSubtitlePosition({ x: 25.555, y: 50 }), { x: 25.56, y: 50 });

  assert.deepEqual(normalizeStyleSettings({}), { ...STYLE_DEFAULTS });
  assert.deepEqual(normalizeStyleSettings({ fontSize: 32, textColor: "#0f0", backgroundOpacity: 40, textOutline: false, bold: false }), {
    fontSize: 32,
    textColor: "#00ff00",
    backgroundOpacity: 40,
    textOutline: false,
    bold: false,
  });

  assert.deepEqual(normalizeSettings({
    enabled: false,
    targetLang: "FA-ir",
    fontSize: 30,
    displayMode: "both",
    shortcutsEnabled: false,
    textColor: "#abc",
    backgroundOpacity: 120,
    textOutline: false,
    bold: false,
    subtitlePosition: { x: 10, y: 90 },
  }), {
    enabled: false,
    targetLang: "fa",
    fontSize: 30,
    displayMode: "both",
    shortcutsEnabled: false,
    textColor: "#aabbcc",
    backgroundOpacity: 100,
    textOutline: false,
    bold: false,
    subtitlePosition: { x: 10, y: 90 },
  });
  assert.deepEqual(normalizeSettings({}), { ...DEFAULT_SETTINGS });
});

test("visual style applies color, opacity, outline, bold and smaller original text", () => {
  const styled = computeSubtitleVisualStyle({
    fontSize: 30,
    textColor: "#ffcc00",
    backgroundOpacity: 50,
    textOutline: false,
    bold: false,
  });
  assert.equal(styled.fontSizePx, 30);
  assert.ok(styled.originalFontSizePx < styled.fontSizePx);
  assert.equal(styled.originalFontSizePx, 19);
  assert.equal(styled.textColor, "#ffcc00");
  assert.equal(styled.backgroundOpacity, 50);
  assert.equal(styled.backgroundRgba, "rgba(8, 8, 10, 0.50)");
  assert.equal(styled.textOutline, false);
  assert.equal(styled.textShadow, "none");
  assert.equal(styled.translationWeight, 400);
  assert.equal(styled.originalWeight, 400);
  assert.ok(styled.originalOpacity < 1);

  const defaults = computeSubtitleVisualStyle({});
  assert.equal(defaults.backgroundRgba, "rgba(8, 8, 10, 0.82)");
  assert.notEqual(defaults.textShadow, "none");
  assert.equal(defaults.translationWeight, 700);
  assert.equal(defaults.originalWeight, 500);
});

test("bilingual content keeps original to one line and total text to at most four lines", () => {
  const bilingual = prepareSubtitleText({
    displayMode: "both",
    original: "First line\nsecond line\nthird line",
    translated: "یک\nدو\nسه\nچهار\nپنج",
  });
  assert.equal(bilingual.bilingual, true);
  assert.equal(bilingual.original, "First line second line third line");
  assert.equal(bilingual.translated, "یک\nدو\nسه");
  assert.equal(bilingual.lineCount, 4);

  const translatedOnly = prepareSubtitleText({
    displayMode: "translated",
    original: "Should not appear",
    translated: "یک\nدو\nسه",
  });
  assert.equal(translatedOnly.bilingual, false);
  assert.equal(translatedOnly.original, "");
  assert.equal(translatedOnly.translated, "یک\nدو");
  assert.equal(translatedOnly.lineCount, 2);

  const originalOnly = prepareSubtitleText({ displayMode: "both", original: "Only original", translated: "" });
  assert.equal(originalOnly.original, "Only original");
  assert.equal(originalOnly.translated, "");
  assert.equal(originalOnly.lineCount, 1);

  const tight = prepareSubtitleText({
    displayMode: "both",
    original: "Original",
    translated: "a\nb\nc",
    maxTotalLines: 2,
  });
  assert.equal(tight.translated, "a");
  assert.equal(tight.lineCount, 2);
});

test("sync offset clamps to 0.5s steps within +/-30s and formats the indicator", () => {
  assert.equal(normalizeSyncOffset(0.4), 0.5);
  assert.equal(normalizeSyncOffset(-0.2), 0);
  assert.equal(normalizeSyncOffset(99), SYNC_OFFSET_MAX);
  assert.equal(normalizeSyncOffset(-99), SYNC_OFFSET_MIN);
  assert.equal(normalizeSyncOffset("garbage"), 0);
  assert.equal(adjustSyncOffset(0, 0.5), 0.5);
  assert.equal(adjustSyncOffset(-0.5, -0.5), -1);
  assert.equal(adjustSyncOffset(29.5, 1), 30);
  assert.equal(adjustSyncOffset(-30, -0.5), -30);
  assert.equal(adjustSyncOffset(1, Number.NaN), 1);

  assert.equal(formatSyncOffset(0.5), "Sync +0.5s");
  assert.equal(formatSyncOffset(-0.5), "Sync -0.5s");
  assert.equal(formatSyncOffset(0), "Sync 0.0s");
  assert.equal(formatSyncOffset(31), "Sync +30.0s");

  assert.equal(subtitleLookupTime(10, 0.5), 9.5);
  assert.equal(subtitleLookupTime(10, -2), 12);
  assert.equal(subtitleLookupTime(0.2, 0.5), -0.3);
  assert.equal(subtitleLookupTime(10, 0), 10);

  assert.equal(syncOffsetStorageKey("dQw4w9WgXcQ"), "syncOffset:dQw4w9WgXcQ");
  assert.equal(syncOffsetStorageKey(123), "syncOffset:123");
});

test("shortcut matching requires Alt only, watch page, enabled shortcuts and a non-editable target", () => {
  const ctx = { shortcutsEnabled: true, watchPage: true, target: { tagName: "DIV" } };
  const key = (overrides) => ({
    altKey: true,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    key: "",
    code: "",
    ...overrides,
  });

  assert.equal(matchShortcut(key({ key: "t", code: "KeyT" }), ctx), SHORTCUT_ACTIONS.toggleSubtitles);
  assert.equal(matchShortcut(key({ key: "T", code: "KeyT" }), ctx), SHORTCUT_ACTIONS.toggleSubtitles);
  assert.equal(matchShortcut(key({ key: "b", code: "KeyB" }), ctx), SHORTCUT_ACTIONS.toggleBilingual);
  assert.equal(matchShortcut(key({ key: ",", code: "Comma" }), ctx), SHORTCUT_ACTIONS.offsetDown);
  assert.equal(matchShortcut(key({ key: ".", code: "Period" }), ctx), SHORTCUT_ACTIONS.offsetUp);
  assert.equal(matchShortcut(key({ key: "x", code: "KeyX" }), ctx), null);

  assert.equal(matchShortcut(key({ key: "t", code: "KeyT" }), { ...ctx, shortcutsEnabled: false }), null);
  assert.equal(matchShortcut(key({ key: "t", code: "KeyT" }), { ...ctx, watchPage: false }), null);
  assert.equal(matchShortcut(key({ key: "t", code: "KeyT", repeat: true }), ctx), null);
  assert.equal(matchShortcut(key({ key: "t", code: "KeyT", isComposing: true }), ctx), null);
  assert.equal(matchShortcut(key({ key: "t", code: "KeyT", altKey: false }), ctx), null);
  assert.equal(matchShortcut(key({ key: "t", code: "KeyT", ctrlKey: true }), ctx), null);
  assert.equal(matchShortcut(key({ key: "t", code: "KeyT", metaKey: true }), ctx), null);
  assert.equal(matchShortcut(key({ key: "t", code: "KeyT", shiftKey: true }), ctx), null);
  assert.equal(matchShortcut(key({ key: "t", code: "KeyT" }), { ...ctx, editable: true }), null);

  assert.equal(matchShortcut(key({ key: "t", code: "KeyT" }), { ...ctx, target: { tagName: "INPUT" } }), null);
  assert.equal(matchShortcut(key({ key: "t", code: "KeyT" }), { ...ctx, target: { tagName: "TEXTAREA" } }), null);
  assert.equal(matchShortcut(key({ key: "t", code: "KeyT" }), { ...ctx, target: { tagName: "SELECT" } }), null);
  assert.equal(
    matchShortcut(key({ key: "t", code: "KeyT" }), { ...ctx, target: { tagName: "DIV", isContentEditable: true } }),
    null
  );
  assert.equal(
    matchShortcut(key({ key: "t", code: "KeyT" }), {
      ...ctx,
      target: {
        tagName: "SPAN",
        parentElement: { tagName: "DIV", getAttribute: (name) => (name === "contenteditable" ? "true" : null) },
      },
    }),
    null
  );
  assert.equal(
    matchShortcut(key({ key: "t", code: "KeyT" }), { ...ctx, target: { tagName: "DIV", getAttribute: () => "textbox" } }),
    null
  );
  assert.equal(isEditableTarget(null), false);
  assert.equal(isEditableTarget({ tagName: "BUTTON", getAttribute: () => null }), false);
});

test("custom placement persists percentages, clamps to player bounds and lifts above visible controls", () => {
  const base = { playerWidth: 1280, playerHeight: 720, boxWidth: 400, boxHeight: 80 };
  const centered = resolveSubtitlePlacement({ ...base, position: { x: 50, y: 50 } });
  assert.equal(centered.leftPx, 640);
  assert.equal(centered.topPx, 360);
  assert.equal(centered.xPercent, 50);
  assert.equal(centered.yPercent, 50);

  const topLeft = resolveSubtitlePlacement({ ...base, position: { x: 0, y: 0 } });
  assert.equal(topLeft.leftPx, 208); // 200 half-width + 8 margin
  assert.equal(topLeft.topPx, 48); // 40 half-height + 8 margin
  assert.equal(topLeft.xPercent, 16.25);
  assert.equal(topLeft.yPercent, 6.67);

  const bottomRight = resolveSubtitlePlacement({
    ...base,
    position: { x: 100, y: 100 },
    controlsVisible: false,
  });
  assert.equal(bottomRight.leftPx, 1072);
  assert.equal(bottomRight.topPx, 672);

  const withControls = resolveSubtitlePlacement({
    ...base,
    position: { x: 100, y: 100 },
    controlsVisible: true,
    layout: "default",
  });
  const expectedBottom = computeSubtitleBottomPx({ playerHeight: 720, controlsVisible: true, layout: "default" });
  assert.equal(withControls.topPx, 720 - expectedBottom - 40);
  assert.ok(withControls.topPx < bottomRight.topPx);

  for (const layout of ["default", "theater", "fullscreen"]) {
    const placement = resolveSubtitlePlacement({
      playerWidth: 1920,
      playerHeight: 1080,
      boxWidth: 500,
      boxHeight: 100,
      position: { x: 50, y: 100 },
      controlsVisible: true,
      layout,
    });
    const bottom = computeSubtitleBottomPx({ playerHeight: 1080, controlsVisible: true, layout });
    assert.equal(placement.topPx, 1080 - bottom - 50, layout);
  }

  const small = resolveSubtitlePlacement({ playerWidth: 640, playerHeight: 360, boxWidth: 200, boxHeight: 40, position: { x: 50, y: 50 } });
  assert.equal(small.leftPx, 320);
  assert.equal(small.topPx, 180);

  assert.equal(resolveSubtitlePlacement({ ...base, position: null }), null);
  const defaults = resolveSubtitlePlacement({ position: { x: 50, y: 50 }, playerWidth: 0, playerHeight: -1 });
  assert.equal(defaults.leftPx, 320);
  assert.equal(defaults.topPx, 180);
});

test("dragging converts pixel movement to percentages, clamps and respects layout bounds", () => {
  const dragBase = {
    startCenterX: 640,
    startCenterY: 360,
    playerWidth: 1280,
    playerHeight: 720,
    boxWidth: 400,
    boxHeight: 80,
  };
  const moved = computeDraggedSubtitlePosition({ ...dragBase, deltaX: 64, deltaY: 36 });
  assert.deepEqual(moved.position, { x: 55, y: 55 });
  assert.equal(moved.placement.leftPx, 704);
  assert.equal(moved.placement.topPx, 396);

  const clampedLeft = computeDraggedSubtitlePosition({ ...dragBase, deltaX: -5000, deltaY: -5000 });
  assert.equal(clampedLeft.position.x, 16.25);
  assert.equal(clampedLeft.position.y, 6.67);
  assert.equal(clampedLeft.placement.leftPx, 208);
  assert.equal(clampedLeft.placement.topPx, 48);

  const clampedRight = computeDraggedSubtitlePosition({
    ...dragBase,
    deltaX: 5000,
    deltaY: 5000,
    controlsVisible: true,
    layout: "default",
  });
  const expectedBottom = computeSubtitleBottomPx({ playerHeight: 720, controlsVisible: true, layout: "default" });
  assert.equal(clampedRight.placement.leftPx, 1072);
  assert.equal(clampedRight.placement.topPx, 720 - expectedBottom - 40);

  // Same stored percentage resolves proportionally on a smaller player.
  const shrunk = resolveSubtitlePlacement({
    position: moved.position,
    playerWidth: 640,
    playerHeight: 360,
    boxWidth: 200,
    boxHeight: 40,
  });
  assert.equal(shrunk.leftPx, 352);
  assert.equal(shrunk.topPx, 198);

  const bounds = computeSubtitlePlacementBounds({
    playerWidth: 640,
    playerHeight: 360,
    boxWidth: 200,
    boxHeight: 40,
    controlsVisible: true,
    layout: "miniplayer",
  });
  assert.equal(bounds.bottomReserve, computeSubtitleBottomPx({ playerHeight: 360, controlsVisible: true, layout: "miniplayer" }));
});
