const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const Errors = require("../error-handling.js");
const catalogue = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "error-catalogue.json"), "utf8"));

const REQUIRED_CODES = [
  "backend_unreachable",
  "extension_context_invalidated",
  "request_timeout",
  "provider_unreachable",
  "provider_auth",
  "quota_exceeded",
  "model_not_found",
  "translation_format_error",
  "transcription_empty",
  "download_bot_check",
  "download_403",
  "video_unavailable",
  "live_or_premiere",
  "ffmpeg_missing",
  "video_too_long",
  "disk_full",
  "cache_write_failed",
  "job_lost",
  "captions_unreadable",
  "youtube_layout_changed",
  "pairing_required",
  "pairing_invalid",
  "rate_limited",
  "request_too_large",
];

test("shared catalogue covers every required error with fa/en message and action", () => {
  assert.ok(catalogue.entries && typeof catalogue.entries === "object");
  for (const code of REQUIRED_CODES) {
    const entry = catalogue.entries[code];
    assert.ok(entry, `missing catalogue entry: ${code}`);
    assert.ok(entry.message && entry.message.en && entry.message.fa, `missing fa/en message: ${code}`);
    assert.ok(entry.action && entry.action.en && entry.action.fa, `missing fa/en action: ${code}`);
    assert.equal(typeof entry.actionKind, "string");
    assert.equal(typeof entry.retryable, "boolean");
  }
  for (const lang of ["en", "fa"]) {
    for (const key of [
      "retry",
      "dismiss",
      "reloadTab",
      "generateInstead",
      "resume",
      "continueAnyway",
      "cancel",
      "copyDiagnostics",
      "copied",
      "retryingIn",
      "rateLimitedIn",
      "longVideoTitle",
      "longVideoText",
    ]) {
      assert.ok(catalogue.ui[lang][key], `missing ui string ${lang}.${key}`);
    }
  }
});

test("catalogue actions encode the required recovery guidance", () => {
  const backend = catalogue.entries.backend_unreachable.action.en;
  assert.match(backend, /cd backend/);
  assert.match(backend, /uv run uvicorn app\.main:app --host 127\.0\.0\.1 --port 8000/);
  assert.match(catalogue.entries.extension_context_invalidated.action.en, /Reload this tab/i);
  assert.match(catalogue.entries.provider_auth.message.en, /TRANSLATE_API_KEY/);
  assert.match(catalogue.entries.provider_auth.message.en, /STT_API_KEY/);
  assert.doesNotMatch(catalogue.entries.provider_auth.message.en, /GAPGPT_API_KEY/);
  assert.match(catalogue.entries.provider_auth.action.en, /backend\/\.env/);
  assert.match(catalogue.entries.model_not_found.message.en, /TRANSLATE_MODEL/);
  assert.match(catalogue.entries.model_not_found.message.en, /STT_MODEL/);
  assert.match(catalogue.entries.model_not_found.message.en, /WHISPER_MODEL/);
  const modelDownload = catalogue.entries.model_download_disabled;
  assert.match(modelDownload.message.en, /WHISPER_MODEL/);
  assert.match(modelDownload.message.en, /ALLOW_MODEL_DOWNLOAD=true/);
  assert.match(modelDownload.message.en, /Hugging Face/);
  assert.match(modelDownload.action.en, /local faster-whisper model folder/);
  assert.match(modelDownload.action.en, /check_model\.py/);
  assert.ok(modelDownload.message.fa && modelDownload.action.fa);
  const localStt = catalogue.entries.local_stt_unavailable;
  assert.match(localStt.action.en, /uv pip install faster-whisper/);
  assert.match(localStt.action.en, /ALLOW_MODEL_DOWNLOAD=true/);
  assert.ok(localStt.message.fa && localStt.action.fa);
  assert.match(catalogue.entries.quota_exceeded.variants.rate_limit.action.en, /Retry-After/);
  assert.match(catalogue.entries.quota_exceeded.variants.payment.action.en, /[Tt]op up/);
  assert.match(catalogue.entries.translation_format_error.action.en, /original language/i);
  assert.match(catalogue.entries.transcription_empty.message.en, /No speech detected/);
  for (const code of ["download_bot_check", "download_403"]) {
    const action = catalogue.entries[code].action.en;
    assert.match(action, /Update yt-dlp/i);
    assert.match(action, /YTDLP_PROXY/);
    assert.match(action, /secondary YouTube account/i);
    assert.doesNotMatch(action, /main account|your (?:own )?(?:primary )?account/i);
  }
  for (const variant of ["private", "members_only", "age_restricted", "region_blocked", "removed"]) {
    assert.ok(catalogue.entries.video_unavailable.variants[variant]);
  }
  assert.equal(catalogue.entries.video_unavailable.variants.private.actionKind, undefined);
  const ffmpeg = catalogue.entries.ffmpeg_missing.action.en;
  assert.match(ffmpeg, /Windows/);
  assert.match(ffmpeg, /macOS/);
  assert.match(ffmpeg, /Linux/);
  assert.match(catalogue.entries.video_too_long.action.en, /MAX_VIDEO_MINUTES/);
  for (const code of ["disk_full", "cache_write_failed"]) {
    assert.match(catalogue.entries[code].message.en, /without caching/i);
  }
  assert.match(catalogue.entries.job_lost.action.en, /chunks are reused/i);
  assert.match(catalogue.entries.captions_unreadable.action.en, /Generate with AI instead/);
  assert.match(catalogue.entries.youtube_layout_changed.action.en, /youtube_layout_changed/);
  for (const code of ["pairing_required", "pairing_invalid"]) {
    const entry = catalogue.entries[code];
    assert.equal(entry.retryable, false);
    assert.match(entry.action.en, /Pairing token/i);
    assert.match(entry.action.en, /Pair/);
    assert.match(entry.action.en, /start\.bat/);
    assert.match(entry.action.en, /start\.sh/);
    assert.match(entry.action.fa, /جفت‌سازی/);
  }
  assert.match(catalogue.entries.pairing_invalid.action.en, /\.pairing-token/);
  assert.match(catalogue.entries.rate_limited.action.en, /Retry/);
  assert.match(catalogue.entries.request_too_large.action.en, /MAX_REQUEST_BYTES/);
});

test("fallback catalogue keeps Stage 2 pairing and limit errors usable offline", () => {
  for (const code of ["pairing_required", "pairing_invalid", "rate_limited", "request_too_large"]) {
    const expected = catalogue.entries[code];
    const fallback = Errors.FALLBACK_CATALOGUE.entries[code];
    assert.ok(fallback, `missing fallback entry: ${code}`);
    assert.ok(Errors.FALLBACK_CATALOGUE.canonicalCodes.includes(code), `missing canonical fallback code: ${code}`);
    assert.equal(fallback.message.en, expected.message.en);
    assert.equal(fallback.message.fa, expected.message.fa);
    assert.equal(fallback.action.en, expected.action.en);
    assert.equal(fallback.action.fa, expected.action.fa);
    assert.equal(Errors.normalizeCode(code), code);
    const en = Errors.localizeError(code, { lang: "en" });
    assert.equal(en.message, expected.message.en);
    assert.equal(en.action, expected.action.en);
  }

  const required = Errors.parseApiErrorBody(
    { detail: { code: "pairing_required", message: "The extension is not paired with the local backend." } },
    401,
    null,
    catalogue
  );
  assert.equal(required.code, "pairing_required");
  assert.equal(required.status, 401);
  assert.match(required.message, /not paired/i);

  const invalid = Errors.parseApiErrorBody({ detail: { code: "pairing_invalid", message: "" } }, 403, null, catalogue);
  assert.equal(invalid.code, "pairing_invalid");
  assert.equal(invalid.status, 403);
  assert.match(invalid.message, /pairing token was rejected/i);
});

test("normalizeCode handles aliases and unknown codes", () => {
  assert.equal(Errors.normalizeCode("server_down", catalogue), "backend_unreachable");
  assert.equal(Errors.normalizeCode("timeout", catalogue), "request_timeout");
  assert.equal(Errors.normalizeCode("provider_timeout", catalogue), "request_timeout");
  assert.equal(Errors.normalizeCode("job_not_found", catalogue), "job_lost");
  assert.equal(Errors.normalizeCode("bad_model_output", catalogue), "translation_format_error");
  assert.equal(Errors.normalizeCode("not_configured", catalogue), "provider_auth");
  assert.equal(Errors.normalizeCode("extension_error", catalogue), "extension_context_invalidated");
  assert.equal(Errors.normalizeCode("no_response", catalogue), "extension_context_invalidated");
  assert.equal(Errors.normalizeCode("invalid_video_id", catalogue), "invalid_request");
  assert.equal(Errors.normalizeCode("something_unknown", catalogue), "unknown_error");
  assert.equal(Errors.normalizeCode("", catalogue), "unknown_error");
});

test("localizeError selects fa/en text and variant overrides", () => {
  const en = Errors.localizeError("backend_unreachable", { catalogue, lang: "en" });
  const fa = Errors.localizeError("backend_unreachable", { catalogue, lang: "fa" });
  assert.match(en.message, /local backend/);
  assert.match(fa.message, /بک‌اند/);
  assert.match(fa.action, /uvicorn/);
  assert.equal(en.actionKind, "retry");

  const rate = Errors.localizeError("quota_exceeded", { catalogue, lang: "en", variant: "rate_limit" });
  const payment = Errors.localizeError("quota_exceeded", { catalogue, lang: "en", variant: "payment" });
  assert.match(rate.message, /429/);
  assert.match(rate.action, /Retry-After/);
  assert.match(payment.message, /402/);
  assert.match(payment.action, /Top up/);

  const privateVideo = Errors.localizeError("video_unavailable", { catalogue, lang: "fa", variant: "private" });
  assert.match(privateVideo.message, /خصوصی/);
  assert.equal(privateVideo.retryable, false);
  assert.equal(Errors.localizeError("video_unavailable", { catalogue, variant: "members_only" }).actionKind, "none");
  assert.equal(Errors.localizeError("job_lost", { catalogue }).actionKind, "resume");
});

test("warningInfo uses warning text, severity and auto-hide from catalogue", () => {
  const info = Errors.warningInfo({ code: "disk_full" }, { catalogue, lang: "en" });
  assert.equal(info.code, "disk_full");
  assert.equal(info.severity, "warning");
  assert.equal(info.autoHideMs, 9000);
  assert.match(info.message, /disk is full/i);
  const fa = Errors.warningInfo({ code: "cache_write_failed" }, { catalogue, lang: "fa" });
  assert.match(fa.message, /حافظه موقت/);
});

test("pickUiLang prefers Persian target or browser language", () => {
  assert.equal(Errors.pickUiLang({ targetLang: "fa", navigatorLanguage: "en-US" }), "fa");
  assert.equal(Errors.pickUiLang({ targetLang: "en", navigatorLanguage: "fa-IR" }), "fa");
  assert.equal(Errors.pickUiLang({ targetLang: "en", navigatorLanguage: "en-US" }), "en");
  assert.equal(Errors.pickUiLang({ targetLang: "de", navigatorLanguage: "de-DE" }), "en");
});

test("parseRetryAfter accepts seconds and HTTP dates, rejects invalid", () => {
  assert.equal(Errors.parseRetryAfter("12"), 12);
  assert.equal(Errors.parseRetryAfter("1.5"), 1.5);
  assert.equal(Errors.parseRetryAfter(3), 3);
  assert.equal(Errors.parseRetryAfter(""), null);
  assert.equal(Errors.parseRetryAfter("nonsense"), null);
  assert.equal(Errors.parseRetryAfter("-1"), null);
  const now = Date.UTC(2026, 0, 1, 0, 0, 0);
  const when = new Date(now + 7000).toUTCString();
  assert.ok(Math.abs(Errors.parseRetryAfter(when, now) - 7) < 0.01);
});

test("parseApiErrorBody keeps backend contract and falls back on status codes", () => {
  const parsed = Errors.parseApiErrorBody(
    { detail: { code: "job_not_found", message: "gone" } },
    404,
    "5",
    catalogue
  );
  assert.equal(parsed.code, "job_lost");
  assert.equal(parsed.status, 404);
  assert.equal(parsed.retryAfter, 5);
  assert.equal(parsed.message, "gone");

  const rate = Errors.parseApiErrorBody({ detail: { code: "quota_exceeded", message: "too many" } }, 429, null, catalogue);
  assert.equal(rate.variant, "rate_limit");
  const payment = Errors.parseApiErrorBody({ detail: { code: "quota_exceeded", message: "empty" } }, 402, null, catalogue);
  assert.equal(payment.variant, "payment");

  assert.equal(Errors.parseApiErrorBody({}, 401, null, catalogue).code, "provider_auth");
  assert.equal(Errors.parseApiErrorBody({}, 403, null, catalogue).code, "provider_auth");
  assert.equal(Errors.parseApiErrorBody({}, 502, null, catalogue).code, "provider_unreachable");
  assert.equal(Errors.parseApiErrorBody({}, 504, null, catalogue).code, "request_timeout");
  assert.equal(Errors.parseApiErrorBody({}, 408, null, catalogue).code, "request_timeout");

  const trace = Errors.parseApiErrorBody(
    {
      detail: {
        code: "internal_error",
        message: "Traceback (most recent call last):\n  File \"main.py\", line 1, in <module>\nRuntimeError: boom\n    at handler (app.js:10:2)",
      },
    },
    500,
    null,
    catalogue
  );
  assert.match(trace.message, /RuntimeError: boom/);
  assert.doesNotMatch(trace.message, /Traceback|main\.py|app\.js/);
});

test("transport and context-invalidated errors map to canonical codes", () => {
  assert.equal(Errors.isContextInvalidatedError("Extension context invalidated."), true);
  assert.equal(Errors.isContextInvalidatedError("The message port closed before a response was received."), true);
  assert.equal(Errors.isContextInvalidatedError("ordinary network error"), false);
  assert.equal(Errors.classifyChromeError("Extension context invalidated."), "extension_context_invalidated");
  assert.equal(Errors.classifyChromeError("something else"), null);

  const timedOut = Errors.mapTransportFailure({ timedOut: true, catalogue });
  assert.equal(timedOut.code, "request_timeout");
  assert.equal(timedOut.retryAfter, null);
  const offline = Errors.mapTransportFailure({ timedOut: false, catalogue });
  assert.equal(offline.code, "backend_unreachable");
  assert.match(offline.message, /backend/i);
  const invalidated = Errors.mapTransportFailure({ lastErrorMessage: "Extension context invalidated.", catalogue });
  assert.equal(invalidated.code, "extension_context_invalidated");
});

test("classifyPlayability identifies live/premiere and unavailable variants", () => {
  assert.equal(Errors.classifyPlayability({ playabilityStatus: "OK" }), null);
  assert.equal(Errors.classifyPlayability({ playabilityStatus: "OK", isLive: true }).code, "live_or_premiere");
  assert.equal(Errors.classifyPlayability({ playabilityStatus: "LIVE_STREAM", isLiveNow: true }).code, "live_or_premiere");
  assert.equal(Errors.classifyPlayability({ playabilityStatus: "LIVE_STREAM", isUpcoming: true }).code, "live_or_premiere");
  assert.equal(
    Errors.classifyPlayability({ playabilityStatus: "PLAYABILITY_STATUS_UNSPECIFIED", playabilityReason: "Premieres in 2 hours" }).code,
    "live_or_premiere"
  );
  assert.equal(
    Errors.classifyPlayability({ playabilityStatus: "ERROR", playabilityReason: "This video is private." }).variant,
    "private"
  );
  assert.equal(
    Errors.classifyPlayability({ playabilityStatus: "UNPLAYABLE", playabilityReason: "Join this channel to get access to members-only content" }).variant,
    "members_only"
  );
  assert.equal(
    Errors.classifyPlayability({ playabilityStatus: "LOGIN_REQUIRED", playabilityReason: "Sign in to confirm your age. This video may be inappropriate for some users." }).variant,
    "age_restricted"
  );
  assert.equal(
    Errors.classifyPlayability({ playabilityStatus: "UNPLAYABLE", playabilityReason: "The uploader has not made this video available in your country" }).variant,
    "region_blocked"
  );
  assert.equal(
    Errors.classifyPlayability({ playabilityStatus: "ERROR", playabilityReason: "This video has been removed by the uploader" }).variant,
    "removed"
  );
});

test("retry helpers cap attempts, use backoff and only retry idempotent requests", () => {
  assert.equal(Errors.computeBackoff(1, { baseMs: 1000, maxMs: 8000 }), 1000);
  assert.equal(Errors.computeBackoff(2, { baseMs: 1000, maxMs: 8000 }), 2000);
  assert.equal(Errors.computeBackoff(3, { baseMs: 1000, maxMs: 8000 }), 4000);
  assert.equal(Errors.computeBackoff(10, { baseMs: 1000, maxMs: 8000 }), 8000);
  assert.equal(Errors.retryDelayMs({ code: "request_timeout", attempt: 2 }), 2000);
  assert.equal(Errors.retryDelayMs({ code: "quota_exceeded", status: 429, retryAfter: 7 }), 7000);
  assert.equal(Errors.retryDelayMs({ code: "quota_exceeded", status: 429, retryAfter: 120 }), 60000);

  assert.equal(Errors.shouldAutoRetry({ code: "request_timeout", attempt: 1, maxAttempts: 3 }), true);
  assert.equal(Errors.shouldAutoRetry({ code: "provider_unreachable", attempt: 2, maxAttempts: 3 }), true);
  assert.equal(Errors.shouldAutoRetry({ code: "provider_unreachable", attempt: 3, maxAttempts: 3 }), false);
  assert.equal(Errors.shouldAutoRetry({ code: "provider_unreachable", attempt: 1, maxAttempts: 3, idempotent: false }), false);
  assert.equal(Errors.shouldAutoRetry({ code: "quota_exceeded", status: 429, retryAfter: 5, attempt: 1, maxAttempts: 3 }), true);
  assert.equal(Errors.shouldAutoRetry({ code: "quota_exceeded", status: 429, retryAfter: 120, attempt: 1, maxAttempts: 3 }), false);
  assert.equal(Errors.shouldAutoRetry({ code: "quota_exceeded", status: 402, attempt: 1, maxAttempts: 3 }), false);
  assert.equal(Errors.shouldAutoRetry({ code: "provider_auth", status: 401, attempt: 1, maxAttempts: 3 }), false);

  assert.equal(Errors.isIdempotentRequest("GET", "/health"), true);
  assert.equal(Errors.isIdempotentRequest("HEAD", "/health"), true);
  assert.equal(Errors.isIdempotentRequest("POST", "/translate-cues"), false);
  assert.equal(Errors.isIdempotentRequest("POST", "/captions"), true);
  assert.equal(Errors.isIdempotentRequest("POST", "/generate-subtitles"), false);
});

test("rate_limited polling errors are retryable with Retry-After and backoff", () => {
  assert.equal(
    Errors.shouldAutoRetry({ code: "rate_limited", status: 429, retryAfter: 2, attempt: 1, maxAttempts: 3 }),
    true
  );
  assert.equal(
    Errors.shouldAutoRetry({ code: "rate_limited", status: 429, retryAfter: null, attempt: 1, maxAttempts: 3 }),
    true
  );
  assert.equal(
    Errors.shouldAutoRetry({ code: "rate_limited", status: 429, retryAfter: 120, attempt: 1, maxAttempts: 3 }),
    false
  );
  assert.equal(
    Errors.shouldAutoRetry({ code: "rate_limited", status: 429, retryAfter: 2, attempt: 3, maxAttempts: 3 }),
    false
  );
  assert.equal(Errors.retryDelayMs({ code: "rate_limited", status: 429, retryAfter: 7 }), 7000);
  assert.equal(Errors.retryDelayMs({ code: "rate_limited", status: 429, retryAfter: 120 }), 60000);
  assert.equal(Errors.retryDelayMs({ code: "rate_limited", status: 429, attempt: 2 }), 2000);
});

test("recoveryFor builds action buttons for each action kind", () => {
  assert.deepEqual(
    Errors.recoveryFor("backend_unreachable", { catalogue }).buttons.map((b) => b.id),
    ["retry"]
  );
  assert.deepEqual(
    Errors.recoveryFor("extension_context_invalidated", { catalogue }).buttons.map((b) => [b.id, b.label]),
    [["reload", "Reload this tab"]]
  );
  assert.deepEqual(Errors.recoveryFor("video_unavailable", { catalogue }).buttons, []);
  assert.deepEqual(
    Errors.recoveryFor("job_lost", { catalogue }).buttons.map((b) => b.id),
    ["resume"]
  );
  assert.deepEqual(
    Errors.recoveryFor("video_too_long", { catalogue }).buttons.map((b) => b.id),
    ["confirm", "cancel"]
  );
  assert.deepEqual(
    Errors.recoveryFor("captions_unreadable", { catalogue, surface: "captions" }).buttons.map((b) => b.id),
    ["retry", "generate"]
  );
  assert.deepEqual(
    Errors.recoveryFor("captions_unreadable", { catalogue, surface: "translation" }).buttons.map((b) => b.id),
    ["retry"]
  );
  assert.equal(Errors.recoveryFor("extension_context_invalidated", { catalogue, lang: "fa" }).buttons[0].label, "بارگذاری دوباره این زبانه");
});

test("redaction removes secrets, credentials and URL query tokens", () => {
  const raw = [
    "Authorization: Bearer abc.def.ghi",
    "proxy http://alice:hunter2@proxy.example:8080",
    "TRANSLATE_API_KEY=sk-1234567890abcdef",
    "STT_API_KEY=sk-sttkey1234567890",
    "WHISPER_MODEL_PATH=whisper-secret-path-value",
    "GAPGPT_API_KEY=sk-legacy1234567890abcdef",
    "https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&pot=SECRETPOT&signature=SIG123&expire=999",
    "failed with key AIzaSyA1234567890abcdef",
    "YTDLP_PROXY=http://user:pass@host:1234",
  ].join("\n");
  const redacted = Errors.redactString(raw);
  for (const secret of ["abc.def.ghi", "alice", "hunter2", "sk-1234567890abcdef", "sk-sttkey1234567890", "sk-legacy1234567890abcdef", "SECRETPOT", "SIG123", "AIzaSyA1234567890abcdef", "user:pass"]) {
    assert.ok(!redacted.includes(secret), `secret leaked: ${secret}`);
  }
  assert.match(redacted, /<redacted>/);
  assert.match(redacted, /v=dQw4w9WgXcQ/);
  for (const key of ["translate_api_key", "stt_api_key"]) {
    const value = Errors.redactValue({ [key]: "secret-key" });
    assert.equal(value[key], "<redacted>");
  }

  const value = Errors.redactValue({
    api_key: "secret-key",
    nested: { cookie: "SID=abc; HSID=def", safe: "ok", list: ["Bearer token1234"] },
    proxy: "http://u:p@host",
  });
  assert.equal(value.api_key, "<redacted>");
  assert.equal(value.nested.cookie, "<redacted>");
  assert.equal(value.proxy, "<redacted>");
  assert.equal(value.nested.safe, "ok");
  assert.ok(!value.nested.list[0].includes("token1234"));
});

test("redaction covers pairing tokens, headers and quoted secret assignments", () => {
  const token = "pt-secret-value-1234567890";
  const raw = [
    `Authorization: Bearer ${token}`,
    "Cookie: SID=cookieSecret123; HSID=anotherCookie456",
    `https://backend.test/status?pairing_token=${token}&ok=1`,
    `PAIRING_TOKEN=${token}`,
    `pairingToken=${token}`,
    `pairingToken: ${token}`,
    `{"pairing_token": "${token}", "safe": "kept"}`,
  ].join("\n");
  const redacted = Errors.redactString(raw);
  for (const secret of [token, "cookieSecret123", "anotherCookie456"]) {
    assert.equal(redacted.includes(secret), false, `secret leaked: ${secret}`);
  }
  assert.match(redacted, /<redacted>/);
  assert.match(redacted, /kept/);

  const value = Errors.redactValue({
    pairingToken: token,
    pairing_token: token,
    headers: { Authorization: `Bearer ${token}`, Cookie: "SID=abc" },
    safe: "kept",
  });
  assert.equal(value.pairingToken, "<redacted>");
  assert.equal(value.pairing_token, "<redacted>");
  assert.equal(value.headers.Authorization, "<redacted>");
  assert.equal(value.headers.Cookie, "<redacted>");
  assert.equal(value.safe, "kept");

  const diagnostics = Errors.buildDiagnostics({
    health: { ok: true },
    extra: { pairingToken: token, pairing_token: token },
  });
  const text = Errors.formatDiagnostics(diagnostics);
  assert.equal(text.includes(token), false);
});

test("buildDiagnostics returns non-sensitive redacted report with versions and health", () => {
  const diagnostics = Errors.buildDiagnostics({
    extensionVersion: "1.3.0",
    backendBaseUrl: "http://127.0.0.1:8000",
    config: { app_version: "0.2.0", max_video_minutes: 120 },
    health: { ok: true, has_api_key: true, translate_model: "t", stt_model: "s", ready: true },
    error: { code: "provider_auth", status: 401, message: "TRANSLATE_API_KEY=sk-secret123456789 failed" },
    status: {
      videoId: "dQw4w9WgXcQ",
      mode: "error",
      sourceKind: null,
      hasCues: false,
      caption: { strategy: "timedtext-hook", auto: false, lang: "en", kind: "" },
    },
    settings: { enabled: true, targetLang: "fa", fontSize: 26, displayMode: "translated", apiKey: "should-not-appear" },
    generatedAt: "2026-01-01T00:00:00.000Z",
    extra: { api_key: "top-secret", proxy: "http://u:p@host", youtubeUrl: "https://www.youtube.com/watch?v=abc&token=tok123" },
  });
  assert.equal(diagnostics.extensionVersion, "1.3.0");
  assert.equal(diagnostics.backendVersion, "0.2.0");
  assert.equal(diagnostics.errorCode, "provider_auth");
  assert.equal(diagnostics.error.status, 401);
  assert.equal(diagnostics.backend.health.has_api_key, true);
  assert.equal(diagnostics.backend.config.max_video_minutes, 120);
  assert.deepEqual(diagnostics.settings, { enabled: true, targetLang: "fa", fontSize: 26, displayMode: "translated" });
  assert.equal(diagnostics.page.videoId, "dQw4w9WgXcQ");
  const text = Errors.formatDiagnostics(diagnostics);
  assert.ok(!text.includes("sk-secret123456789"));
  assert.ok(!text.includes("top-secret"));
  assert.ok(!text.includes("should-not-appear"));
  assert.ok(!text.includes("tok123"));
  assert.ok(!text.includes("u:p@host"));
  assert.match(text, /"errorCode": "provider_auth"/);
});
