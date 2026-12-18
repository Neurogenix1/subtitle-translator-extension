"""Security Stage 2 tests: pairing, auth, CORS, limits and redaction."""

from __future__ import annotations

import asyncio
import io
import logging
import sys
from dataclasses import replace
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

import app.fallback as fallback_mod
import app.main as main
import app.security as security
from app import pairing as pairing_cli
from app.config import (
    BACKEND_DIR,
    DEFAULT_EXTENSION_ORIGIN,
    YOUTUBE_ORIGIN,
    Settings,
    load_settings,
    normalize_extension_origin,
)
from app.provider import _map_http_error
from app.youtube import FallbackError, _safe_error

TOKEN = "pairing-token-for-tests-1234567890abcdef"
API_KEY = "test-secret-key-1234567890"
CUSTOM_ORIGIN = "chrome-extension://" + "a" * 32


def make_settings(tmp_path: Path, **overrides) -> Settings:
    base = Settings(
        api_key=API_KEY,
        base_url="http://provider.test/v1",
        translate_model="fake-translate-model",
        stt_model="fake-stt-model",
        cache_dir=tmp_path / "cache",
        batch_size=40,
        stt_chunk_seconds=600,
        ytdlp_proxy=None,
        pairing_token_file=tmp_path / ".pairing-token",
        rate_limit_requests=10000,
        rate_limit_window_seconds=60,
    )
    return replace(base, **overrides)


def write_token(settings: Settings, token: str = TOKEN) -> None:
    settings.pairing_token_file.parent.mkdir(parents=True, exist_ok=True)
    settings.pairing_token_file.write_text(token + "\n", encoding="utf-8")


@pytest.fixture
def secured(tmp_path):
    settings = make_settings(tmp_path)
    write_token(settings)
    app = main.create_app(settings)
    with TestClient(app) as client:
        yield client, app, settings


# ---------------------------------------------------------------- token lifecycle


def test_pairing_token_is_generated_once_and_store_is_lazy(tmp_path):
    path = tmp_path / "nested" / ".pairing-token"
    store = security.PairingTokenStore(path)
    assert not path.exists()
    token = store.get()
    assert path.exists()
    assert token == path.read_text(encoding="utf-8").strip()
    assert len(token) >= 32
    assert store.get() == token
    assert security.load_or_create_pairing_token(path) == token

    empty = tmp_path / "empty-token"
    empty.write_text("", encoding="utf-8")
    replacement = security.load_or_create_pairing_token(empty)
    assert replacement
    assert empty.read_text(encoding="utf-8").strip() == replacement


def test_app_created_module_does_not_make_token_until_lifespan(tmp_path):
    settings = make_settings(tmp_path)
    app = main.create_app(settings)
    assert not settings.pairing_token_file.exists()
    with TestClient(app) as client:
        assert settings.pairing_token_file.exists()
        token = settings.pairing_token_file.read_text(encoding="utf-8").strip()
        resp = client.get("/status", headers={"Authorization": f"Bearer {token}"})
        assert resp.status_code == 200
        assert resp.json()["ready"] is True


def test_pairing_cli_prints_token_once(tmp_path, monkeypatch, capsys):
    settings = make_settings(tmp_path)
    monkeypatch.setattr(pairing_cli, "load_settings", lambda: settings)
    assert pairing_cli.main() == 0
    captured = capsys.readouterr()
    token = settings.pairing_token_file.read_text(encoding="utf-8").strip()
    assert captured.out.count(token) == 1
    assert captured.out.count("Pairing token") == 1
    assert token not in captured.err


def test_pairing_cli_failure_is_clear_and_does_not_echo_secrets(tmp_path, monkeypatch, capsys):
    settings = make_settings(tmp_path)
    monkeypatch.setattr(pairing_cli, "load_settings", lambda: settings)

    def boom(_path):
        raise RuntimeError("pairing-secret-should-not-print")

    monkeypatch.setattr(pairing_cli, "load_or_create_pairing_token", boom)
    assert pairing_cli.main() == 1
    captured = capsys.readouterr()
    assert "Could not load or create the pairing token file." in captured.err
    assert "pairing-secret-should-not-print" not in captured.err
    assert captured.out == ""


# ------------------------------------------------------------- bearer parsing / compare


@pytest.mark.parametrize(
    ("values", "expected"),
    [
        (["Bearer abc123"], "abc123"),
        (["bearer abc123"], "abc123"),
        (["  Bearer   abc123  "], "abc123"),
        (["Basic abc123"], None),
        (["Bearer"], None),
        (["Bearer "], None),
        (["Bearer a b"], None),
        (["Bearer a\tb"], None),
        ([], None),
        (["Bearer one", "Bearer two"], None),
        (["Bearer one, Bearer two"], None),
    ],
)
def test_parse_bearer_token_accepts_single_well_formed_header(values, expected):
    assert security.parse_bearer_token(values) == expected


def test_tokens_match_compares_fixed_length_hashes(monkeypatch):
    calls = []
    real_compare = security.hmac.compare_digest

    def spy(a, b):
        calls.append((a, b))
        return real_compare(a, b)

    monkeypatch.setattr(security.hmac, "compare_digest", spy)
    assert security.tokens_match("short", "a-much-longer-expected-token") is False
    assert len(calls) == 1
    assert len(calls[0][0]) == len(calls[0][1]) == 32
    assert security.tokens_match("same-token", "same-token") is True


# ------------------------------------------------------------------- auth matrix


def test_health_is_public_and_minimal_while_everything_else_requires_pairing(secured):
    client, _app, _settings = secured
    health = client.get("/health")
    assert health.status_code == 200
    assert health.json() == {"ok": True}
    assert "test-secret-key" not in health.text
    assert API_KEY not in health.text

    missing = client.get("/status")
    assert missing.status_code == 401
    assert missing.headers.get("www-authenticate") == "Bearer"
    assert missing.json()["detail"]["code"] == "pairing_required"
    assert "not paired" in missing.json()["detail"]["message"]
    assert TOKEN not in missing.text
    assert API_KEY not in missing.text

    wrong = client.get("/status", headers={"Authorization": "Bearer wrong-token"})
    assert wrong.status_code == 403
    assert wrong.json()["detail"]["code"] == "pairing_invalid"
    assert TOKEN not in wrong.text
    assert API_KEY not in wrong.text

    ok = client.get("/status", headers={"Authorization": f"Bearer {TOKEN}"})
    assert ok.status_code == 200
    assert ok.json() == {
        "ok": True,
        "has_api_key": True,
        "translate_model": "fake-translate-model",
        "stt_model": "fake-stt-model",
        "stt_backend": "remote",
        "ready": True,
    }

    for method, path in [
        ("GET", "/config"),
        ("POST", "/translate-cues"),
        ("POST", "/captions"),
        ("DELETE", "/cache/translations/dQw4w9WgXcQ"),
        ("GET", "/generated-subtitles/dQw4w9WgXcQ"),
        ("POST", "/generate-subtitles"),
        ("GET", "/does-not-exist"),
    ]:
        resp = client.request(method, path)
        assert resp.status_code == 401, (method, path)
        assert resp.json()["detail"]["code"] == "pairing_required"


@pytest.mark.parametrize(
    "headers",
    [
        {},
        {"Authorization": "Basic abc123"},
        {"Authorization": "Bearer"},
        {"Authorization": "Bearer "},
        {"Authorization": "Bearer a b"},
        {"Authorization": f"Token {TOKEN}"},
        {"X-API-Key": TOKEN},
    ],
)
def test_malformed_or_missing_auth_is_pairing_required(secured, headers):
    client, _app, _settings = secured
    resp = client.get("/status", headers=headers)
    assert resp.status_code == 401
    assert resp.json()["detail"]["code"] == "pairing_required"


def test_duplicate_authorization_headers_are_rejected(secured):
    client, _app, _settings = secured
    resp = client.get(
        "/status",
        headers=[("Authorization", f"Bearer {TOKEN}"), ("Authorization", f"Bearer {TOKEN}")],
    )
    assert resp.status_code == 401
    assert resp.json()["detail"]["code"] == "pairing_required"


def test_interactive_docs_and_openapi_are_disabled(secured):
    client, _app, _settings = secured
    for path in ["/docs", "/redoc", "/openapi.json"]:
        assert client.get(path).status_code == 401
        authed = client.get(path, headers={"Authorization": f"Bearer {TOKEN}"})
        assert authed.status_code == 404


# ------------------------------------------------------------------------- CORS


def test_cors_allows_only_configured_extension_and_youtube_origins(secured):
    client, _app, settings = secured
    for origin in (settings.extension_origin, YOUTUBE_ORIGIN):
        preflight = client.options(
            "/status",
            headers={
                "Origin": origin,
                "Access-Control-Request-Method": "GET",
                "Access-Control-Request-Headers": "authorization,content-type",
            },
        )
        assert preflight.status_code == 200
        assert preflight.headers.get("access-control-allow-origin") == origin
        assert preflight.headers.get("access-control-allow-origin") != "*"
        assert "access-control-allow-credentials" not in preflight.headers
        assert "authorization" in preflight.headers.get("access-control-allow-headers", "").lower()

    allowed_error = client.get("/status", headers={"Origin": settings.extension_origin})
    assert allowed_error.status_code == 401
    assert allowed_error.headers.get("access-control-allow-origin") == settings.extension_origin

    evil = "https://evil.example"
    denied = client.get("/status", headers={"Origin": evil})
    assert denied.status_code == 401
    assert "access-control-allow-origin" not in denied.headers
    denied_preflight = client.options(
        "/status",
        headers={"Origin": evil, "Access-Control-Request-Method": "GET"},
    )
    assert denied_preflight.status_code == 400

    bad_method = client.options(
        "/status",
        headers={"Origin": settings.extension_origin, "Access-Control-Request-Method": "PUT"},
    )
    assert bad_method.status_code == 400
    bad_header = client.options(
        "/status",
        headers={
            "Origin": settings.extension_origin,
            "Access-Control-Request-Method": "GET",
            "Access-Control-Request-Headers": "x-evil",
        },
    )
    assert bad_header.status_code == 400


# --------------------------------------------------------------- rate limiting


def test_sliding_window_rate_limiter_resets_with_clock():
    now = [100.0]
    limiter = security.SlidingWindowRateLimiter(2, 10, clock=lambda: now[0])
    assert limiter.check("a") == (True, 0)
    assert limiter.check("a") == (True, 0)
    allowed, retry_after = limiter.check("a")
    assert allowed is False
    assert retry_after == 10
    assert limiter.check("b") == (True, 0)
    now[0] = 110.1
    assert limiter.check("a") == (True, 0)


def test_api_rate_limit_returns_429_with_retry_after_and_no_secrets(tmp_path):
    settings = make_settings(tmp_path, rate_limit_requests=2, rate_limit_window_seconds=10)
    write_token(settings)
    app = main.create_app(settings)
    now = [100.0]
    app.state.rate_limiter._clock = lambda: now[0]
    headers = {"Authorization": f"Bearer {TOKEN}", "Origin": settings.extension_origin}
    with TestClient(app) as client:
        assert client.get("/status", headers=headers).status_code == 200
        assert client.get("/status", headers=headers).status_code == 200
        limited = client.get("/status", headers=headers)
        assert limited.status_code == 429
        assert limited.json()["detail"]["code"] == "rate_limited"
        assert "Too many requests" in limited.json()["detail"]["message"]
        assert int(limited.headers["retry-after"]) >= 1
        assert limited.headers.get("access-control-allow-origin") == settings.extension_origin
        assert "retry-after" in limited.headers.get("access-control-expose-headers", "").lower()
        assert TOKEN not in limited.text and API_KEY not in limited.text

        # Health is public and not counted/blocked by the authenticated limiter.
        assert client.get("/health").status_code == 200

        now[0] += 11
        assert client.get("/status", headers=headers).status_code == 200


def test_rate_limit_runs_before_authentication(tmp_path):
    settings = make_settings(tmp_path, rate_limit_requests=1, rate_limit_window_seconds=60)
    write_token(settings)
    app = main.create_app(settings)
    with TestClient(app) as client:
        assert client.get("/status").status_code == 401
        blocked = client.get("/status", headers={"Authorization": f"Bearer {TOKEN}"})
        assert blocked.status_code == 429
        assert blocked.json()["detail"]["code"] == "rate_limited"


# ---------------------------------------------------------------- request size


def test_request_size_limit_rejects_declared_and_streamed_bodies(tmp_path):
    settings = make_settings(tmp_path, max_request_bytes=128)
    write_token(settings)
    app = main.create_app(settings)
    auth = {"Authorization": f"Bearer {TOKEN}", "Content-Type": "application/json"}
    with TestClient(app) as client:
        declared = client.post("/translate-cues", content=b"x" * 200, headers=auth)
        assert declared.status_code == 413
        assert declared.json()["detail"]["code"] == "request_too_large"
        assert TOKEN not in declared.text and API_KEY not in declared.text

        unauth = client.post(
            "/translate-cues",
            content=b"x" * 200,
            headers={"Content-Type": "application/json"},
        )
        assert unauth.status_code == 401

        def chunks():
            yield b"x" * 80
            yield b"y" * 80

        streamed = client.post("/translate-cues", content=chunks(), headers=auth)
        assert streamed.status_code == 413
        assert streamed.json()["detail"]["code"] == "request_too_large"

        small = client.post("/translate-cues", content=b"{}", headers=auth)
        assert small.status_code == 422


# --------------------------------------------------------------------- redaction


def test_redact_text_hides_secrets_credentials_cookies_and_query_tokens():
    api_key = "sk-test-1234567890abcdef"
    token = "pairing-secret-value-1234567890"
    proxy = "http://alice:hunter2@proxy.example:8080"
    security.register_secrets([api_key, token])
    raw = "\n".join(
        [
            f"Authorization: Bearer {token}",
            "Cookie: SID=supersecret; HSID=anothersecret",
            f"proxy {proxy}",
            "GET https://www.youtube.com/api/timedtext?v=abc&pot=POTSECRET&signature=SIGSECRET",
            f"https://api.example/v1?api_key={api_key}",
            f"GAPGPT_API_KEY={api_key}",
            f'{{"pairing_token": "{token}"}}',
            f"custom token {token}",
            "safe text value=kept",
        ]
    )
    out = security.redact_text(raw)
    for secret in [
        api_key,
        token,
        "alice",
        "hunter2",
        "supersecret",
        "anothersecret",
        "POTSECRET",
        "SIGSECRET",
    ]:
        assert secret not in out, secret
    assert "<redacted>" in out
    assert "safe text" in out

    unregistered_json = security.redact_text('{"pairingToken": "raw-json-pairing-123456"}')
    assert "raw-json-pairing-123456" not in unregistered_json
    assert security.redact_text("Cookie: SID=cookievalue123") .find("cookievalue123") == -1


def test_collect_secrets_includes_api_key_and_proxy_credentials(tmp_path):
    settings = make_settings(
        tmp_path,
        api_key="collect-secret-api-key-123456",
        ytdlp_proxy="http://proxyuser:proxypass@proxy.test:8080",
    )
    found = security.collect_secrets(settings)
    assert "collect-secret-api-key-123456" in found
    assert "proxyuser" in found
    assert "proxypass" in found
    text = security.redact_text(
        "collect-secret-api-key-123456 http://proxyuser:proxypass@proxy.test:8080"
    )
    assert "collect-secret-api-key-123456" not in text
    assert "proxyuser" not in text
    assert "proxypass" not in text


def test_redacting_filter_scrubs_message_args_and_tracebacks():
    secret = "filter-secret-value-1234567890"
    security.register_secrets([secret])
    try:
        raise RuntimeError(f"boom token={secret} url=https://x.test/cb?token=QUERYSECRET")
    except RuntimeError:
        record = logging.LogRecord(
            "ytst.test",
            logging.ERROR,
            __file__,
            1,
            "failed with %s",
            (secret,),
            sys.exc_info(),
        )
    assert security.RedactingFilter().filter(record) is True
    rendered = record.getMessage() + "\n" + (record.exc_text or "")
    assert secret not in rendered
    assert "QUERYSECRET" not in rendered
    assert "<redacted>" in rendered


def test_install_log_redaction_covers_existing_app_loggers_and_handlers():
    secret = "install-log-secret-1234567890"
    security.register_secrets([secret])
    logger = logging.getLogger("ytst.api")
    stream = io.StringIO()
    handler = logging.StreamHandler(stream)
    handler.setFormatter(logging.Formatter("%(message)s"))
    logger.addHandler(handler)
    try:
        security.install_log_redaction()
        assert security._LOG_FILTER in logging.getLogger().filters
        assert security._LOG_FILTER in logger.filters
        logger.warning("token %s at https://x.test/p?token=LOGSECRET", secret)
        text = stream.getvalue()
        assert secret not in text
        assert "LOGSECRET" not in text
        assert "<redacted>" in text
    finally:
        logger.removeHandler(handler)


def test_provider_youtube_and_fallback_errors_are_redacted(tmp_path, monkeypatch):
    secret = "error-secret-value-1234567890"
    settings = make_settings(tmp_path, api_key=secret)
    security.register_secrets([secret])

    resp = httpx.Response(
        500,
        json={"error": {"message": f"bad https://api.test/v1?api_key=PROVIDERQUERY {secret}"}},
    )
    err = _map_http_error(resp, "TRANSLATE_MODEL")
    assert "PROVIDERQUERY" not in err.message
    assert secret not in err.message
    assert "<redacted>" in err.message

    yt_settings = make_settings(tmp_path, ytdlp_proxy="http://u:p@proxy.test:8080")
    yt_text = _safe_error(
        Exception("fetch https://www.youtube.com/api/timedtext?v=1&pot=YTPOTSECRET failed"),
        yt_settings,
    )
    assert "YTPOTSECRET" not in yt_text
    assert "<redacted>" in yt_text

    class FakeProviderClient:
        def __init__(self, _settings):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc_info):
            return False

    class FakeStore:
        def load_transcript(self, _video_id, **_kwargs):
            return None

    async def failing_transcribe(*_args, **_kwargs):
        raise FallbackError(
            502,
            "download_failed",
            f"failed https://host.test/x?token=FALLBACKQUERY {secret}",
        )

    monkeypatch.setattr(fallback_mod, "ProviderClient", FakeProviderClient)
    monkeypatch.setattr(fallback_mod, "transcribe_video", failing_transcribe)
    job = {
        "video_id": "dQw4w9WgXcQ",
        "target_lang": "fa",
        "status": "queued",
        "stage": "queued",
        "progress": 0,
        "message": "Queued...",
        "confirm_long": False,
    }
    asyncio.run(fallback_mod.run_generation_job(settings, FakeStore(), job))
    assert job["status"] == "error"
    assert "FALLBACKQUERY" not in job["message"]
    assert secret not in job["message"]
    assert "FALLBACKQUERY" not in job["error"]["message"]
    assert secret not in job["error"]["message"]


def test_unhandled_exception_returns_generic_500_and_logs_redacted(tmp_path, caplog):
    secret = "unhandled-secret-1234567890"
    settings = make_settings(tmp_path, api_key=secret)
    write_token(settings)
    app = main.create_app(settings)

    @app.get("/__boom")
    async def boom():
        raise RuntimeError(f"boom https://x.test/cb?token=TRACESECRET {secret}")

    caplog.set_level(logging.ERROR)
    with TestClient(app) as client:
        resp = client.get("/__boom", headers={"Authorization": f"Bearer {TOKEN}"})
        assert resp.status_code == 500
        assert resp.json()["detail"]["code"] == "internal_error"
        assert "boom" not in resp.text.lower()
        assert secret not in resp.text
        assert "TRACESECRET" not in resp.text

    assert "Unhandled backend error" in caplog.text
    assert secret not in caplog.text
    assert "TRACESECRET" not in caplog.text
    assert "<redacted>" in caplog.text


def test_http_error_messages_are_redacted(tmp_path):
    settings = make_settings(tmp_path, api_key="http-error-secret-123456")
    security.register_secrets([settings.api_key])
    exc = main._http_error(
        400,
        "bad_request",
        f"bad https://x.test/?token=ERRQUERY {settings.api_key}",
    )
    message = exc.detail["message"]
    assert "ERRQUERY" not in message
    assert settings.api_key not in message
    assert "<redacted>" in message


# ------------------------------------------------------------ config / scripts


def test_load_settings_parses_security_options_and_rejects_wildcard_origin(tmp_path):
    token_path = tmp_path / "custom-token"
    env_file = tmp_path / ".env"
    env_file.write_text(
        "\n".join(
            [
                "GAPGPT_API_KEY=x",
                f"PAIRING_TOKEN_FILE={token_path.as_posix()}",
                f"EXTENSION_ORIGIN={CUSTOM_ORIGIN}",
                "MAX_REQUEST_BYTES=2048",
                "RATE_LIMIT_REQUESTS=7",
                "RATE_LIMIT_WINDOW_SECONDS=15",
            ]
        ),
        encoding="utf-8",
    )
    loaded = load_settings(env_file)
    assert loaded.pairing_token_file == token_path
    assert loaded.extension_origin == CUSTOM_ORIGIN
    assert loaded.max_request_bytes == 2048
    assert loaded.rate_limit_requests == 7
    assert loaded.rate_limit_window_seconds == 15

    bad_env = tmp_path / ".env.bad"
    bad_env.write_text(
        "EXTENSION_ORIGIN=*\nPAIRING_TOKEN_FILE=.custom-token\nRATE_LIMIT_REQUESTS=0\n",
        encoding="utf-8",
    )
    bad = load_settings(bad_env)
    assert bad.extension_origin == DEFAULT_EXTENSION_ORIGIN
    assert bad.pairing_token_file == BACKEND_DIR / ".custom-token"
    assert bad.rate_limit_requests == 1

    assert normalize_extension_origin("*") == DEFAULT_EXTENSION_ORIGIN
    assert normalize_extension_origin("https://evil.example") == DEFAULT_EXTENSION_ORIGIN
    assert normalize_extension_origin(f"  {CUSTOM_ORIGIN}  ") == CUSTOM_ORIGIN


def test_gitignore_and_start_scripts_wire_pairing_token():
    repo = Path(__file__).resolve().parents[2]
    gitignore = (repo / ".gitignore").read_text(encoding="utf-8")
    ignore_lines = {line.strip() for line in gitignore.splitlines()}
    assert ".pairing-token" in ignore_lines
    assert "backend/.pairing-token" in ignore_lines
    assert "backend/.backend.pid" in ignore_lines

    start_bat = (repo / "start.bat").read_bytes().decode("utf-8")
    assert "\r\n" in start_bat
    assert "uv run python -m app.pairing" in start_bat
    assert start_bat.index("uv run python -m app.pairing") < start_bat.index(
        "scripts\\backend_ctl.py"
    )
    assert 'set "YTST_PID_FILE=%ROOT%backend\\.backend.pid"' in start_bat

    start_sh = (repo / "start.sh").read_text(encoding="utf-8")
    assert "\r\n" not in start_sh
    assert "uv run python -m app.pairing" in start_sh
    assert start_sh.index("uv run python -m app.pairing") < start_sh.index(
        'python "$ROOT/scripts/backend_ctl.py" start'
    )
    assert 'YTST_PID_FILE="$ROOT/backend/.backend.pid"' in start_sh

    stop_bat = (repo / "stop.bat").read_bytes().decode("utf-8")
    assert "scripts\\backend_ctl.py" in stop_bat
    assert stop_bat.index("stop") > 0
    stop_sh = (repo / "stop.sh").read_text(encoding="utf-8")
    assert "$ROOT/scripts/backend_ctl.py" in stop_sh
    assert '"$ROOT/scripts/backend_ctl.py" stop' in stop_sh

    helper = (repo / "scripts" / "backend_ctl.py").read_text(encoding="utf-8")
    assert '"--host",' in helper and '"--port",' in helper
    assert 'HOST = "127.0.0.1"' in helper and "PORT = 8000" in helper
    assert "command_line_matches" in helper

    env_example = (repo / "backend" / ".env.example").read_text(encoding="utf-8")
    for key in [
        "PAIRING_TOKEN_FILE",
        "EXTENSION_ORIGIN",
        "MAX_REQUEST_BYTES",
        "RATE_LIMIT_REQUESTS",
        "RATE_LIMIT_WINDOW_SECONDS",
        "MAX_VIDEO_MINUTES",
        "TRANSLATE_BASE_URL=https://api.openai.com/v1",
        "TRANSLATE_BASE_URL=https://openrouter.ai/api/v1",
        "TRANSLATE_BASE_URL=http://127.0.0.1:11434/v1",
        "TRANSLATE_BASE_URL=https://api.gapgpt.ir/v1",
    ]:
        assert key in env_example
