const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const Errors = require("../error-handling.js");
const { POPUP_STRINGS, translatePopup } = require("../popup-i18n.js");
const catalogue = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "error-catalogue.json"), "utf8"));

const START_COMMAND = "cd backend\nuv run uvicorn app.main:app --host 127.0.0.1 --port 8000";
const STAGE5_UI_KEYS = [
  "backendOnboardingTitle",
  "backendOnboardingHint",
  "loadingSubtitles",
  "readingCaptions",
  "translatingSubtitles",
  "subtitlesReady",
];
const SETUP_KEYS = [
  "statusSetupNeeded",
  "setupTitle",
  "setupLead",
  "setupStepCopy",
  "setupCopyHint",
  "setupStepKey",
  "setupModelsHint",
  "setupStepRestart",
  "setupRecheck",
  "setupOfflineTitle",
  "setupOfflineHint",
  "setupScriptsHint",
  "setupRetry",
];
const PAIRING_KEYS = [
  "setupPairingTitle",
  "pairingTitle",
  "pairingHint",
  "pairingPlaceholder",
  "pairingAria",
  "pairButton",
  "pairingSaving",
  "pairingEmpty",
  "pairingSaved",
  "pairingInvalidInput",
  "pairingSaveFailed",
  "pairingPaired",
  "pairingUnpaired",
];

test("classifyHealth distinguishes ready, missing API key, and missing models", () => {
  assert.deepEqual(
    Errors.classifyHealth({ ready: true, has_api_key: true, translate_model: "t", stt_model: "s" }),
    {
      state: "ready",
      ready: true,
      hasApiKey: true,
      hasModels: true,
      translateModel: "t",
      sttModel: "s",
      missingApiKey: false,
      missingModels: false,
    }
  );

  const noKey = Errors.classifyHealth({ ready: false, has_api_key: false, translate_model: "", stt_model: "" });
  assert.equal(noKey.state, "setup");
  assert.equal(noKey.ready, false);
  assert.equal(noKey.hasApiKey, false);
  assert.equal(noKey.missingApiKey, true);
  assert.equal(noKey.missingModels, false);

  const noModels = Errors.classifyHealth({ ready: false, has_api_key: true, translate_model: " t ", stt_model: " " });
  assert.equal(noModels.state, "setup");
  assert.equal(noModels.ready, false);
  assert.equal(noModels.hasApiKey, true);
  assert.equal(noModels.hasModels, false);
  assert.equal(noModels.translateModel, "t");
  assert.equal(noModels.sttModel, "");
  assert.equal(noModels.missingApiKey, false);
  assert.equal(noModels.missingModels, true);

  const inferredReady = Errors.classifyHealth({ has_api_key: true, translate_model: "m", stt_model: "w" });
  assert.equal(inferredReady.state, "ready");
  assert.equal(inferredReady.ready, true);

  // An explicit ready:false from the backend wins over the old inference fallback
  // (for example mixed local/hosted roles missing one hosted STT key).
  const explicitNotReady = Errors.classifyHealth({
    ready: false,
    has_api_key: true,
    translate_model: "m",
    stt_model: "w",
  });
  assert.equal(explicitNotReady.state, "setup");
  assert.equal(explicitNotReady.ready, false);
  assert.equal(explicitNotReady.hasModels, true);
  assert.equal(explicitNotReady.missingApiKey, false);
  assert.equal(explicitNotReady.missingModels, false);

  const empty = Errors.classifyHealth(null);
  assert.equal(empty.state, "setup");
  assert.equal(empty.missingApiKey, true);
  assert.equal(empty.hasModels, false);
});

test("catalogue and fallback carry onboarding command and friendly-state UI strings in en/fa", () => {
  const entry = catalogue.entries.backend_unreachable;
  assert.equal(entry.command, START_COMMAND);
  assert.equal(Errors.FALLBACK_CATALOGUE.entries.backend_unreachable.command, START_COMMAND);
  for (const lang of ["en", "fa"]) {
    assert.ok(entry.action[lang].includes("cd backend"));
    assert.ok(entry.action[lang].includes("uv run uvicorn app.main:app --host 127.0.0.1 --port 8000"));
    for (const key of STAGE5_UI_KEYS) {
      assert.ok(catalogue.ui[lang][key].trim().length > 0, `empty catalogue ui.${lang}.${key}`);
      assert.equal(Errors.UI_STRINGS[lang][key], catalogue.ui[lang][key], `UI_STRINGS mismatch for ${lang}.${key}`);
      assert.equal(
        Errors.FALLBACK_CATALOGUE.ui[lang][key],
        catalogue.ui[lang][key],
        `fallback catalogue UI mismatch for ${lang}.${key}`
      );
    }
  }

  for (const lang of ["en", "fa"]) {
    const info = Errors.localizeError("backend_unreachable", { catalogue, lang });
    assert.equal(info.command, START_COMMAND);
    assert.ok(info.action.includes("cd backend"));
    assert.ok(info.action.includes("uv run uvicorn app.main:app --host 127.0.0.1 --port 8000"));
  }
  const recovery = Errors.recoveryFor("backend_unreachable", { catalogue, lang: "en" });
  assert.equal(recovery.command, START_COMMAND);
  assert.ok(recovery.buttons.some((button) => button.id === "retry" && button.primary));
  assert.equal(Errors.localizeError("unknown_error", { catalogue, lang: "en" }).command, "");
});

test("popup has a hidden Setup needed card with exact steps and localized keys", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "popup.html"), "utf8");
  assert.match(html, /<section[^>]*id="setupCard"[^>]*hidden/);
  for (const id of [
    "setupTitle",
    "setupSteps",
    "setupOffline",
    "setupOfflineMessage",
    "setupOfflineCommand",
    "setupScriptsHint",
    "setupAction",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `popup.html missing #${id}`);
  }
  assert.ok(html.includes("Copy-Item .env.example .env"));
  assert.ok(html.includes("cp .env.example .env"));
  assert.ok(html.includes("TRANSLATE_API_KEY=your_key_here"));
  assert.ok(!html.includes("GAPGPT_API_KEY=your_key_here"));
  assert.ok(html.includes("scripts/feasibility.py"));

  const script = fs.readFileSync(path.join(__dirname, "..", "popup.js"), "utf8");
  assert.ok(script.includes("Errors.classifyHealth"));
  assert.ok(script.includes("info.command"));
  assert.ok(script.includes('t("setupRecheck")'));
  assert.ok(script.includes('t("setupRetry")'));
  assert.ok(script.includes("els.setupCard.hidden"));

  for (const key of SETUP_KEYS) {
    assert.ok(typeof POPUP_STRINGS.en[key] === "string" && POPUP_STRINGS.en[key].trim().length > 0, `missing en: ${key}`);
    assert.ok(typeof POPUP_STRINGS.fa[key] === "string" && POPUP_STRINGS.fa[key].trim().length > 0, `missing fa: ${key}`);
  }
  for (const lang of ["en", "fa"]) {
    assert.ok(POPUP_STRINGS[lang].statusStartBackendHint.includes("start.bat"));
    assert.ok(POPUP_STRINGS[lang].statusStartBackendHint.includes("start.sh"));
    assert.ok(POPUP_STRINGS[lang].setupStepCopy.includes(".env.example"));
    assert.ok(POPUP_STRINGS[lang].setupStepCopy.includes(".env"));
    assert.ok(POPUP_STRINGS[lang].setupStepKey.includes("TRANSLATE_API_KEY"));
    assert.ok(!POPUP_STRINGS[lang].setupStepKey.includes("GAPGPT_API_KEY"));
    assert.ok(POPUP_STRINGS[lang].setupModelsHint.includes("TRANSLATE_MODEL"));
    assert.ok(POPUP_STRINGS[lang].setupModelsHint.includes("STT_MODEL"));
  }
  assert.match(POPUP_STRINGS.en.setupTitle, /setup needed/i);
  assert.match(POPUP_STRINGS.en.setupStepRestart, /restart/i);
  assert.match(POPUP_STRINGS.en.setupOfflineHint, /retry/i);
  assert.match(translatePopup("en", "setupRecheck"), /check again/i);
  assert.equal(translatePopup("fa", "setupRetry"), POPUP_STRINGS.fa.setupRetry);
});

test("popup has a pairing card and shows pairing errors with recovery steps", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "popup.html"), "utf8");
  for (const id of [
    "pairCard",
    "pairingState",
    "pairingToken",
    "pairToken",
    "pairingFeedback",
    "setupPairing",
    "setupPairingMessage",
    "setupPairingAction",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `popup.html missing #${id}`);
  }
  assert.match(html, /<input[^>]*type="password"[^>]*id="pairingToken"/s);
  assert.match(html, /id="pairingToken"[^>]*autocomplete="off"/s);
  assert.match(html, /id="pairToken"[^>]*>\s*Pair\s*</s);

  const script = fs.readFileSync(path.join(__dirname, "..", "popup.js"), "utf8");
  assert.ok(script.includes('const PAIRING_TOKEN_KEY = "pairingToken"'));
  assert.match(script, /chrome\.storage\.local\.set\(\{ \[PAIRING_TOKEN_KEY\]: token \}\)/);
  assert.match(script, /path: "\/status"/);
  assert.equal(script.includes('path: "/health"'), false, "popup must use authenticated /status");
  assert.ok(script.includes("setupPairing"));
  assert.ok(script.includes("savePairingToken"));
  assert.ok(script.includes('info.code === "pairing_required" || info.code === "pairing_invalid"'));
  assert.match(script, /checkHealth\(\)/, "saving a pairing token should re-check backend health");

  const content = fs.readFileSync(path.join(__dirname, "..", "content.js"), "utf8");
  assert.match(content, /api\("GET", "\/status", undefined, 3000\)/);
  assert.equal(content.includes('api("GET", "/health"'), false, "content must use authenticated /status");

  for (const key of PAIRING_KEYS) {
    assert.ok(typeof POPUP_STRINGS.en[key] === "string" && POPUP_STRINGS.en[key].trim().length > 0, `missing en: ${key}`);
    assert.ok(typeof POPUP_STRINGS.fa[key] === "string" && POPUP_STRINGS.fa[key].trim().length > 0, `missing fa: ${key}`);
  }
  assert.equal(POPUP_STRINGS.en.pairButton, "Pair");
  for (const lang of ["en", "fa"]) {
    assert.ok(POPUP_STRINGS[lang].pairingHint.includes("start.bat"));
    assert.ok(POPUP_STRINGS[lang].pairingHint.includes("start.sh"));
    assert.ok(POPUP_STRINGS[lang].setupPairingTitle.length > 0);
  }
  assert.ok(POPUP_STRINGS.en.pairingHint.includes("Pairing token"));
  assert.match(POPUP_STRINGS.en.pairingInvalidInput, /single line|no spaces/i);
  for (const code of ["pairing_required", "pairing_invalid"]) {
    const action = catalogue.entries[code].action.en;
    assert.match(action, /Pairing token/);
    assert.match(action, /Pair/);
    assert.match(action, /start\.bat/);
    assert.match(action, /start\.sh/);
  }
  assert.equal(Errors.localizeError("pairing_required", { catalogue, lang: "en" }).actionKind, "retry");
  assert.equal(Errors.localizeError("pairing_required", { catalogue, lang: "en" }).retryable, false);
});

test("root start/stop scripts exist and use the exact backend command", () => {
  const root = path.join(__dirname, "..", "..");
  const read = (name) => fs.readFileSync(path.join(root, name), "utf8");
  const startBat = read("start.bat");
  const stopBat = read("stop.bat");
  const startSh = read("start.sh");
  const stopSh = read("stop.sh");

  assert.match(startBat, /cd \/d "%~dp0backend"/i);
  assert.match(startSh, /cd "\$ROOT\/backend"/);
  assert.match(startBat, /findstr \/R \/C:":8000 \.\*LISTENING"/);
  assert.match(startBat, /already in use/i);
  assert.match(startBat, /exit \/b 1/i);
  assert.match(startSh, /already in use/i);
  assert.match(startSh, /lsof|ss|netstat/);
  assert.match(startSh, /^#!\/usr\/bin\/env sh/m);

  // Start scripts run the pairing CLI, then hand off to the PID-safe helper.
  assert.ok(startBat.includes("uv run python -m app.pairing"));
  assert.ok(startBat.includes("scripts\\backend_ctl.py"));
  assert.ok(startBat.indexOf("uv run python -m app.pairing") < startBat.indexOf("backend_ctl.py"));
  assert.match(startBat, /set "YTST_PID_FILE=%ROOT%backend\\\.backend\.pid"/);
  assert.ok(startSh.includes("uv run python -m app.pairing"));
  assert.ok(startSh.includes("$ROOT/scripts/backend_ctl.py"));
  assert.ok(startSh.indexOf("uv run python -m app.pairing") < startSh.indexOf("backend_ctl.py"));
  assert.ok(startSh.includes('YTST_PID_FILE="$ROOT/backend/.backend.pid"'));
  assert.match(startBat, /findstr \/R \/C:":8000 \.\*LISTENING"/);
  assert.match(startBat, /already in use/i);
  assert.match(startBat, /exit \/b 1/i);
  assert.match(startSh, /already in use/i);
  assert.match(startSh, /lsof|ss|netstat/);
  assert.match(startSh, /^#!\/usr\/bin\/env sh/m);

  // Stop scripts delegate to the helper; it verifies PID + command line and
  // refuses to kill an unrelated port-8000 listener.
  assert.ok(stopBat.includes("scripts\\backend_ctl.py"));
  assert.ok(stopBat.includes(" stop"));
  assert.ok(stopBat.includes("%ROOT%backend\\.backend.pid"));
  assert.ok(stopSh.includes("$ROOT/scripts/backend_ctl.py"));
  assert.ok(stopSh.includes(" stop"));
  assert.ok(stopSh.includes('YTST_PID_FILE="$ROOT/backend/.backend.pid"'));
  assert.match(stopSh, /^#!\/usr\/bin\/env sh/m);
  const helper = read("scripts/backend_ctl.py");
  for (const needle of [
    "DEFAULT_PID_FILE = BACKEND_DIR / \".backend.pid\"",
    'APP_TARGET = "app.main:app"',
    'HOST = "127.0.0.1"',
    "PORT = 8000",
    "command_line_matches",
    "list_listening_pids",
    "taskkill",
    "SIGTERM",
    "SIGKILL",
    "nothing stopped",
  ]) {
    assert.ok(helper.includes(needle), `backend_ctl.py missing ${needle}`);
  }
  assert.ok(helper.includes("--host") && helper.includes("--port"));
  assert.ok(startBat.includes("\r\n"), "start.bat should use CRLF line endings");
  assert.ok(stopBat.includes("\r\n"), "stop.bat should use CRLF line endings");
  assert.equal(startSh.includes("\r\n"), false, "start.sh should use LF line endings");
  assert.equal(stopSh.includes("\r\n"), false, "stop.sh should use LF line endings");

  const gitignore = read(".gitignore");
  assert.ok(gitignore.includes(".pairing-token"));
  assert.ok(gitignore.includes("backend/.pairing-token"));
  assert.ok(gitignore.includes("backend/.backend.pid"));

  const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
  for (const name of ["start.bat", "start.sh", "stop.bat", "stop.sh"]) {
    assert.ok(readme.includes(name), `README.md should document ${name}`);
  }
  assert.ok(fs.readFileSync(path.join(root, "docs", "USAGE.md"), "utf8").includes("scripts/backend_ctl.py"));
});
