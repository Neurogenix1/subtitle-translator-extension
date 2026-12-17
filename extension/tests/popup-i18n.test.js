const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  POPUP_LANGUAGES,
  POPUP_STRINGS,
  normalizeLang,
  resolvePopupLanguage,
  popupDirection,
  translatePopup,
} = require("../popup-i18n.js");

test("English and Persian popup dictionaries have matching keys and placeholders", () => {
  assert.deepEqual([...POPUP_LANGUAGES], ["en", "fa"]);
  const enKeys = Object.keys(POPUP_STRINGS.en).sort();
  const faKeys = Object.keys(POPUP_STRINGS.fa).sort();
  assert.deepEqual(faKeys, enKeys);
  for (const key of enKeys) {
    assert.ok(POPUP_STRINGS.en[key].trim().length > 0, `empty English string: ${key}`);
    assert.ok(POPUP_STRINGS.fa[key].trim().length > 0, `empty Persian string: ${key}`);
    const placeholders = (text) => (text.match(/\{[a-zA-Z0-9_]+\}/g) || []).sort();
    assert.deepEqual(placeholders(POPUP_STRINGS.fa[key]), placeholders(POPUP_STRINGS.en[key]), `placeholder mismatch: ${key}`);
  }
});

test("popup language defaults from browser language and honours saved choice", () => {
  assert.equal(normalizeLang("fa"), "fa");
  assert.equal(normalizeLang("fa-IR"), "fa");
  assert.equal(normalizeLang("EN-us"), "en");
  assert.equal(normalizeLang("de"), "");

  assert.equal(resolvePopupLanguage({}), "en");
  assert.equal(resolvePopupLanguage({ navigatorLanguage: "fa-IR" }), "fa");
  assert.equal(resolvePopupLanguage({ navigatorLanguage: "fa" }), "fa");
  assert.equal(resolvePopupLanguage({ navigatorLanguage: "en-US" }), "en");
  assert.equal(resolvePopupLanguage({ navigatorLanguage: "de-DE" }), "en");
  assert.equal(resolvePopupLanguage({ navigatorLanguages: ["fa-IR", "en-US"] }), "fa");
  assert.equal(resolvePopupLanguage({ saved: "en", navigatorLanguage: "fa-IR" }), "en");
  assert.equal(resolvePopupLanguage({ saved: "fa", navigatorLanguage: "en-US" }), "fa");
  assert.equal(resolvePopupLanguage({ saved: "xx", navigatorLanguage: "fa-IR" }), "fa");
});

test("translatePopup interpolates variables and falls back gracefully", () => {
  assert.equal(popupDirection("en"), "ltr");
  assert.equal(popupDirection("fa"), "rtl");
  assert.equal(popupDirection("unknown"), "ltr");

  assert.equal(
    translatePopup("en", "statusBackendReady", { translateModel: "gpt-x", sttModel: "whisper-1" }),
    "Backend ready • gpt-x • whisper-1"
  );
  assert.equal(
    translatePopup("fa", "statusBackendReady", { translateModel: "gpt-x", sttModel: "whisper-1" }),
    "بک‌اند آماده است • gpt-x • whisper-1"
  );
  assert.equal(translatePopup("fa", "modeBoth"), "متن اصلی + ترجمه");
  assert.equal(translatePopup("en", "missingKey"), "missingKey");
  assert.equal(translatePopup("xx", "copyDiagnostics"), "Copy diagnostics");
});

test("every static data-i18n key used by popup.html exists in both languages", () => {
  const htmlPath = path.join(__dirname, "..", "popup.html");
  const html = fs.readFileSync(htmlPath, "utf8");
  const pattern = /data-i18n(?:-aria-label|-title|-placeholder)?="([^"]+)"/g;
  const keys = new Set();
  let match;
  while ((match = pattern.exec(html))) keys.add(match[1]);
  assert.ok(keys.size > 0, "popup.html must use data-i18n attributes");
  for (const key of keys) {
    assert.equal(typeof POPUP_STRINGS.en[key], "string", `missing en string for data-i18n key: ${key}`);
    assert.equal(typeof POPUP_STRINGS.fa[key], "string", `missing fa string for data-i18n key: ${key}`);
  }
});
