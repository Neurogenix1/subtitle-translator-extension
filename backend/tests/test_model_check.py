import asyncio
import json
from dataclasses import replace

import httpx
import pytest

from app import local_stt, model_check
from app.config import Settings
from app.model_check import (
    FAIL,
    PASS,
    WARN,
    Report,
    check_stt,
    check_translation,
    report_json,
    run_checks,
)
from app.provider import ProviderClient


async def make_client(settings, handler):
    client = ProviderClient(settings)
    await client._client.aclose()
    client._client = httpx.AsyncClient(transport=httpx.MockTransport(handler), trust_env=False)
    return client


def valid_reply(messages):
    reply = []
    for line in messages[1]["content"].splitlines():
        if not line.strip():
            continue
        cue_id, text = line.split("] ", 1)
        reply.append(f"[{cue_id.lstrip('[')}] ترجمه {text}")
    return "\n".join(reply)


def test_run_checks_passes_with_fake_openai_compatible_backends(settings):
    requests = []

    def handler(request):
        requests.append(request)
        path = request.url.path
        if request.method == "GET" and path.endswith("/models"):
            assert request.headers["authorization"] == "Bearer test-secret-key"
            return httpx.Response(
                200,
                json={"data": [{"id": "fake-translate-model"}, {"id": "fake-stt-model"}]},
            )
        if path.endswith("/chat/completions"):
            assert request.headers["authorization"] == "Bearer test-secret-key"
            body = json.loads(request.content)
            assert body["model"] == "fake-translate-model"
            assert body["temperature"] == 0.2
            assert 0 < body["max_tokens"] <= 8192
            return httpx.Response(
                200,
                json={"choices": [{"message": {"content": valid_reply(body["messages"])}}]},
            )
        if path.endswith("/audio/transcriptions"):
            assert b"fake-stt-model" in request.content
            assert b"verbose_json" in request.content
            return httpx.Response(
                200,
                json={
                    "text": "hello world",
                    "language": "english",
                    "segments": [
                        {"start": 0.0, "end": 0.5, "text": "hello"},
                        {"start": 0.5, "end": 1.0, "text": "world"},
                    ],
                },
            )
        raise AssertionError(f"unexpected request: {request.method} {path}")

    async def run():
        client = await make_client(settings, handler)
        try:
            return await run_checks(settings, client=client)
        finally:
            await client.aclose()

    report = asyncio.run(run())
    assert report.status == PASS
    assert [(check.name, check.status) for check in report.checks] == [
        ("Translation endpoint reachable", PASS),
        ("Translation model present", PASS),
        ("Translation format (1 cue)", PASS),
        ("Translation format (5 cues)", PASS),
        ("Translation format (20 cues)", PASS),
        ("STT endpoint reachable", PASS),
        ("STT model present", PASS),
        ("STT remote timestamps", PASS),
    ]
    batches = [
        len(json.loads(request.content)["messages"][1]["content"].splitlines())
        for request in requests
        if request.url.path.endswith("/chat/completions")
    ]
    assert batches == [1, 5, 20]
    audio_requests = [request for request in requests if request.url.path.endswith("/audio/transcriptions")]
    assert len(audio_requests) == 1
    assert "fake-stt-model" in audio_requests[0].content.decode("utf-8", errors="replace")

    rendered = report.render()
    assert "[PASS] Translation format (1 cue)" in rendered
    assert "[PASS] Translation format (5 cues)" in rendered
    assert "[PASS] Translation format (20 cues)" in rendered
    assert "[PASS] STT remote timestamps" in rendered
    assert "Overall: PASS (8 checks)" in rendered
    assert "Fix suggestions:" not in rendered
    data = json.loads(report_json(report))
    assert data["overall"] == "pass"
    assert len(data["checks"]) == 8
    assert "test-secret-key" not in rendered
    assert "test-secret-key" not in report_json(report)


def test_translation_format_failures_fail_each_batch_with_suggestions(settings):
    def handler(request):
        if request.method == "GET" and request.url.path.endswith("/models"):
            return httpx.Response(200, json={"data": [{"id": "fake-translate-model"}]})
        if request.url.path.endswith("/chat/completions"):
            return httpx.Response(
                200,
                json={"choices": [{"message": {"content": "Here is the translation:\n1. hello"}}]},
            )
        raise AssertionError(request.url.path)

    async def run():
        client = await make_client(settings, handler)
        try:
            return await check_translation(settings, client=client)
        finally:
            await client.aclose()

    checks = asyncio.run(run())
    assert next(check for check in checks if check.name == "Translation model present").status == PASS
    formats = [check for check in checks if check.name.startswith("Translation format")]
    assert len(formats) == 3
    assert all(check.status == FAIL for check in formats)
    assert all("non-compliant reply" in check.detail for check in formats)
    assert all("one `[id] translation` line per cue" in check.suggestion for check in formats)
    report = Report(checks=list(checks))
    assert report.status == FAIL
    rendered = report.render()
    assert "[FAIL] Translation format (20 cues)" in rendered
    assert "Overall: FAIL" in rendered
    assert "Fix suggestions:" in rendered
    assert "Try a different model" in rendered


def test_models_404_falls_back_to_real_chat_probe_on_keyless_loopback(tmp_path):
    settings = Settings(
        api_key="",
        base_url="http://127.0.0.1:11434/v1",
        translate_model="local-test-model",
        stt_model="",
        cache_dir=tmp_path / "cache",
    )
    seen_paths = []

    def handler(request):
        seen_paths.append(request.url.path)
        if request.url.path == "/v1/models":
            return httpx.Response(404, json={"error": {"message": "not found"}})
        if request.url.path == "/v1/chat/completions":
            assert request.headers.get("authorization") is None
            body = json.loads(request.content)
            assert body["model"] == "local-test-model"
            return httpx.Response(
                200,
                json={"choices": [{"message": {"content": valid_reply(body["messages"])}}]},
            )
        raise AssertionError(request.url.path)

    async def run():
        client = await make_client(settings, handler)
        try:
            return await check_translation(settings, client=client)
        finally:
            await client.aclose()

    checks = asyncio.run(run())
    reachable = next(check for check in checks if check.name == "Translation endpoint reachable")
    assert reachable.status == PASS
    assert "no /models list on this server" in reachable.detail
    assert next(check for check in checks if check.name == "Translation model present").status == PASS
    assert all(check.status == PASS for check in checks)
    assert seen_paths.count("/v1/chat/completions") == 3


def test_hosted_endpoint_without_key_fails_before_network_with_guidance(tmp_path):
    settings = Settings(
        api_key="",
        base_url="https://hosted.test/v1",
        translate_model="hosted-model",
        stt_model="",
        cache_dir=tmp_path / "cache",
    )

    def handler(request):
        raise AssertionError("network must not be called without credentials")

    async def run():
        client = await make_client(settings, handler)
        try:
            return await check_translation(settings, client=client)
        finally:
            await client.aclose()

    checks = asyncio.run(run())
    reachable = next(check for check in checks if check.name == "Translation endpoint reachable")
    assert reachable.status == FAIL
    assert "no credentials configured" in reachable.detail
    assert "TRANSLATE_API_KEY" in reachable.suggestion
    assert "GAPGPT_API_KEY" not in reachable.suggestion
    assert all(check.status == FAIL for check in checks)
    report = Report(checks=list(checks))
    assert "TRANSLATE_API_KEY" in report.render()
    assert "TRANSLATE_BASE_URL" not in report.render()


def test_check_translation_without_model_setting_fails(settings):
    checks = asyncio.run(check_translation(replace(settings, translate_model="")))
    assert len(checks) == 1
    assert checks[0].name == "Translation model"
    assert checks[0].status == FAIL
    assert "TRANSLATE_MODEL" in checks[0].detail
    assert "TRANSLATE_MODEL" in checks[0].suggestion


def test_remote_stt_without_segments_warns_about_timestamps(settings):
    def handler(request):
        if request.url.path.endswith("/models"):
            return httpx.Response(200, json={"data": [{"id": "fake-stt-model"}]})
        if request.url.path.endswith("/audio/transcriptions"):
            return httpx.Response(200, json={"text": "plain text only"})
        raise AssertionError(request.url.path)

    async def run():
        client = await make_client(settings, handler)
        try:
            return await check_stt(settings, client=client)
        finally:
            await client.aclose()

    checks = asyncio.run(run())
    assert [check.name for check in checks] == [
        "STT endpoint reachable",
        "STT model present",
        "STT remote timestamps",
    ]
    timestamps = checks[-1]
    assert timestamps.status == WARN
    assert "no segments" in timestamps.detail
    assert "verbose_json" in timestamps.suggestion
    report = Report(checks=list(checks))
    assert report.status == WARN
    rendered = report.render()
    assert "[WARN] STT remote timestamps" in rendered
    assert "Overall: WARN (3 checks)" in rendered


def test_remote_stt_invalid_segment_timestamps_fail(settings):
    def handler(request):
        if request.url.path.endswith("/models"):
            return httpx.Response(200, json={"data": [{"id": "fake-stt-model"}]})
        if request.url.path.endswith("/audio/transcriptions"):
            return httpx.Response(
                200,
                json={"segments": [{"start": "zero", "end": "one", "text": "hello"}]},
            )
        raise AssertionError(request.url.path)

    async def run():
        client = await make_client(settings, handler)
        try:
            return await check_stt(settings, client=client)
        finally:
            await client.aclose()

    checks = asyncio.run(run())
    timestamps = next(check for check in checks if check.name == "STT remote timestamps")
    assert timestamps.status == FAIL
    assert "without numeric start/end" in timestamps.detail
    assert "verbose_json" in timestamps.suggestion


def test_remote_stt_model_rejection_fails_without_retrying_verbose_json(settings):
    transcriptions = []

    def handler(request):
        if request.url.path.endswith("/models"):
            return httpx.Response(200, json={"data": []})
        if request.url.path.endswith("/audio/transcriptions"):
            transcriptions.append(request)
            return httpx.Response(
                400,
                json={"error": {"message": "model 'fake-stt-model' was not found"}},
            )
        raise AssertionError(request.url.path)

    async def run():
        client = await make_client(settings, handler)
        try:
            return await check_stt(settings, client=client)
        finally:
            await client.aclose()

    checks = asyncio.run(run())
    assert len(transcriptions) == 1
    model_check_result = next(check for check in checks if check.name == "STT model present")
    assert model_check_result.status == FAIL
    assert "rejected STT_MODEL" in model_check_result.detail
    assert "STT_MODEL" in model_check_result.suggestion
    timestamps = next(check for check in checks if check.name == "STT remote timestamps")
    assert timestamps.status == FAIL
    assert "not checked" in timestamps.detail


def test_check_stt_requires_an_stt_backend(tmp_path):
    settings = Settings(
        api_key="key",
        base_url="http://provider.test/v1",
        translate_model="fake-translate-model",
        stt_model="",
        whisper_model="",
        cache_dir=tmp_path / "cache",
    )
    checks = asyncio.run(check_stt(settings))
    assert len(checks) == 1
    assert checks[0].status == FAIL
    assert "WHISPER_MODEL" in checks[0].detail
    assert "STT_MODEL" in checks[0].suggestion


def test_local_missing_path_fails_without_cache_lookup_download_or_probe(tmp_path, monkeypatch):
    settings = Settings(
        whisper_model=str(tmp_path / "missing-model"),
        allow_model_download=False,
        translate_model="",
        stt_model="",
        cache_dir=tmp_path / "cache",
    )
    calls = []

    def fail_named(name):
        def fail(*args, **kwargs):
            calls.append(name)
            raise AssertionError(f"{name} must not run")

        return fail

    monkeypatch.setattr(local_stt, "cached_model_dir", fail_named("cached_model_dir"))
    monkeypatch.setattr(local_stt, "estimate_model_size_mb", fail_named("estimate_model_size_mb"))
    monkeypatch.setattr(local_stt, "load_model", fail_named("load_model"))
    monkeypatch.setattr(local_stt, "transcribe_local", fail_named("transcribe_local"))

    def fake_probe(_settings):
        calls.append("probe")
        raise AssertionError("probe must not run")

    checks = asyncio.run(check_stt(settings, probe_local=True, local_probe=fake_probe))
    assert len(checks) == 1
    assert checks[0].name == "STT local model present"
    assert checks[0].status == FAIL
    assert "WHISPER_MODEL" in checks[0].detail
    assert "ALLOW_MODEL_DOWNLOAD=true" in checks[0].suggestion
    assert "Hugging Face" in checks[0].suggestion
    assert "never downloads models" in checks[0].suggestion
    assert calls == []


def test_local_missing_name_with_downloads_disabled_reports_setup_without_download(tmp_path, monkeypatch):
    settings = Settings(
        whisper_model="small-test-name",
        allow_model_download=False,
        translate_model="",
        stt_model="",
        cache_dir=tmp_path / "cache",
    )
    cache_lookups = []
    monkeypatch.setattr(
        local_stt,
        "cached_model_dir",
        lambda name: cache_lookups.append(name) or None,
    )
    monkeypatch.setattr(
        local_stt,
        "estimate_model_size_mb",
        lambda *args, **kwargs: pytest.fail("must not estimate a disabled download"),
    )
    monkeypatch.setattr(
        local_stt,
        "load_model",
        lambda *args, **kwargs: pytest.fail("must not load a missing model"),
    )
    monkeypatch.setattr(
        local_stt,
        "transcribe_local",
        lambda *args, **kwargs: pytest.fail("must not transcribe without a model"),
    )

    checks = asyncio.run(
        check_stt(
            settings,
            local_probe=lambda _settings: pytest.fail("probe must not run"),
        )
    )
    assert cache_lookups == ["small-test-name"]
    assert len(checks) == 1
    assert checks[0].status == FAIL
    assert "ALLOW_MODEL_DOWNLOAD=true" in checks[0].suggestion
    assert "Hugging Face" in checks[0].suggestion
    assert "WHISPER_MODEL" in checks[0].detail


def test_local_present_model_runs_probe_and_checks_timestamps(tmp_path):
    model_dir = tmp_path / "faster-whisper-test"
    model_dir.mkdir()
    (model_dir / "model.bin").write_bytes(b"fake-weights")
    settings = Settings(
        whisper_model=str(model_dir),
        allow_model_download=False,
        translate_model="",
        stt_model="",
        cache_dir=tmp_path / "cache",
    )
    probe_calls = []

    def fake_probe(probe_settings):
        probe_calls.append(probe_settings)
        return {
            "text": "hello",
            "language": "en",
            "segments": [{"start": 0.0, "end": 1.0, "text": "hello"}],
        }

    checks = asyncio.run(check_stt(settings, probe_local=True, local_probe=fake_probe))
    assert [check.name for check in checks] == ["STT local model present", "STT local timestamps"]
    assert all(check.status == PASS for check in checks)
    assert "model folder found" in checks[0].detail
    assert "1 segment(s) with numeric start/end" in checks[1].detail
    assert probe_calls == [settings]


def test_default_local_probe_forces_downloads_off_and_cleans_up_tone(monkeypatch):
    settings = Settings(
        whisper_model="downloadable-test-name",
        allow_model_download=True,
        translate_model="",
        stt_model="",
    )
    calls = []

    def fake_transcribe(probe_settings, path):
        calls.append((probe_settings, path, path.exists()))
        return {
            "text": "hello",
            "segments": [{"start": 0.0, "end": 1.0, "text": "hello"}],
        }

    monkeypatch.setattr(local_stt, "transcribe_local", fake_transcribe)
    result = model_check._default_local_probe(settings)
    assert result["segments"][0]["text"] == "hello"
    assert len(calls) == 1
    probe_settings, probe_path, existed = calls[0]
    assert probe_settings.allow_model_download is False
    assert settings.allow_model_download is True
    assert existed is True
    assert probe_path.exists() is False


def test_local_present_model_without_probe_warns(tmp_path):
    model_dir = tmp_path / "faster-whisper-test"
    model_dir.mkdir()
    (model_dir / "model.bin").write_bytes(b"fake-weights")
    settings = Settings(
        whisper_model=str(model_dir),
        allow_model_download=False,
        translate_model="",
        stt_model="",
        cache_dir=tmp_path / "cache",
    )
    checks = asyncio.run(
        check_stt(
            settings,
            probe_local=False,
            local_probe=lambda _settings: pytest.fail("probe must be skipped"),
        )
    )
    assert checks[0].status == PASS
    assert checks[1].status == WARN
    assert "skipped" in checks[1].detail
    assert "--no-local-probe" in checks[1].suggestion
    assert Report(checks=list(checks)).status == WARN


def test_local_cached_name_is_present_with_downloads_disabled(tmp_path, monkeypatch):
    model_dir = tmp_path / "cached-model"
    model_dir.mkdir()
    (model_dir / "model.bin").write_bytes(b"fake-weights")
    monkeypatch.setattr(local_stt, "cached_model_dir", lambda name: str(model_dir))
    settings = Settings(
        whisper_model="small-test-name",
        allow_model_download=False,
        translate_model="",
        stt_model="",
        cache_dir=tmp_path / "cache",
    )
    checks = asyncio.run(
        check_stt(
            settings,
            local_probe=lambda _settings: {
                "text": "cached",
                "segments": [{"start": 0.0, "end": 0.5, "text": "cached"}],
            },
        )
    )
    assert checks[0].status == PASS
    assert "local Hugging Face cache" in checks[0].detail
    assert checks[1].status == PASS


def test_local_probe_failures_are_reported_with_install_and_config_hint(tmp_path):
    model_dir = tmp_path / "faster-whisper-test"
    model_dir.mkdir()
    (model_dir / "model.bin").write_bytes(b"fake-weights")
    settings = Settings(
        whisper_model=str(model_dir),
        allow_model_download=False,
        translate_model="",
        stt_model="",
        cache_dir=tmp_path / "cache",
    )

    def missing_package(_settings):
        raise local_stt.LocalModelError(
            503,
            "local_stt_unavailable",
            "Local faster-whisper is not installed. Run `uv pip install faster-whisper`.",
        )

    checks = asyncio.run(check_stt(settings, probe_local=True, local_probe=missing_package))
    assert [check.name for check in checks] == ["STT local model present", "STT local timestamps"]
    assert checks[1].status == FAIL
    assert "local_stt_unavailable" in checks[1].detail
    assert "uv pip install faster-whisper" in checks[1].suggestion

    def runtime_error(_settings):
        raise RuntimeError("device failure with test-secret-key")

    checks = asyncio.run(check_stt(settings, probe_local=True, local_probe=runtime_error))
    assert checks[1].status == FAIL
    assert "RuntimeError" in checks[1].detail
    assert "test-secret-key" not in checks[1].detail
    assert "WHISPER_DEVICE/WHISPER_COMPUTE_TYPE" in checks[1].suggestion
    assert "CTranslate2" in checks[1].suggestion
