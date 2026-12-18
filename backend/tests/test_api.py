import asyncio
import time

import pytest
from fastapi.testclient import TestClient

import app.main as main
from app.provider import ProviderError
from app.youtube import CaptionsError


class FakeProvider:
    calls = []
    responses = []

    def __init__(self, settings):
        self.settings = settings

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc_info):
        return False

    async def chat(self, messages, *, max_tokens):
        type(self).calls.append({"messages": messages, "max_tokens": max_tokens})
        item = type(self).responses.pop(0)
        if isinstance(item, Exception):
            raise item
        return item(messages) if callable(item) else item


def echo(messages):
    lines = messages[1]["content"].splitlines()
    return "\n".join(f"[{line.split(']')[0][1:]}] ترجمه {line.split('] ', 1)[1]}" for line in lines)


CUE_BATCH = [
    {"id": 1, "start": 0.0, "end": 2.0, "text": "Hello"},
    {"id": 2, "start": 2.0, "end": 4.0, "text": "World"},
]


@pytest.fixture
def api(settings, monkeypatch):
    FakeProvider.calls = []
    FakeProvider.responses = []
    monkeypatch.setattr(main, "ProviderClient", FakeProvider)
    test_token = "test-pairing-token-1234567890"
    settings.pairing_token_file.write_text(test_token + "\n", encoding="utf-8")
    app = main.create_app(settings)
    with TestClient(app, headers={"Authorization": f"Bearer {test_token}"}) as client:
        yield client, app, settings


def test_health_is_minimal_and_status_reports_ready_without_leaking_key(api):
    client, _app, _settings = api
    resp = client.get("/health")
    assert resp.status_code == 200
    assert resp.json() == {"ok": True}
    assert "test-secret-key" not in resp.text

    status = client.get("/status")
    assert status.status_code == 200
    assert status.json() == {
        "ok": True,
        "has_api_key": True,
        "translate_model": "fake-translate-model",
        "stt_model": "fake-stt-model",
        "stt_backend": "remote",
        "ready": True,
    }
    assert "test-secret-key" not in status.text


def test_translate_cues_empty_returns_immediately(api):
    client, _app, _settings = api
    resp = client.post("/translate-cues", json={"video_id": "dQw4w9WgXcQ", "target_lang": "fa", "cues": []})
    assert resp.status_code == 200
    assert resp.json()["cues"] == []
    assert resp.json()["cached"] is True
    assert FakeProvider.calls == []


def test_translate_cues_translates_then_serves_from_cache(api):
    client, _app, settings = api
    FakeProvider.responses = [echo]
    payload = {"video_id": "dQw4w9WgXcQ", "target_lang": "FA", "cues": CUE_BATCH}
    resp = client.post("/translate-cues", json=payload)
    assert resp.status_code == 200
    data = resp.json()
    assert data["target_lang"] == "fa"
    assert data["cached"] is False
    assert [c["text"] for c in data["cues"]] == ["ترجمه Hello", "ترجمه World"]
    assert [c["id"] for c in data["cues"]] == [1, 2]
    assert (settings.cache_dir / "translations" / "dQw4w9WgXcQ__fa.json").exists()

    # Second call is served from the disk cache without touching the provider.
    resp2 = client.post("/translate-cues", json={**payload, "target_lang": "fa"})
    assert resp2.status_code == 200
    assert resp2.json()["cached"] is True
    assert [c["text"] for c in resp2.json()["cues"]] == ["ترجمه Hello", "ترجمه World"]
    assert len(FakeProvider.calls) == 1


def test_translate_cues_maps_provider_errors(api):
    client, _app, _settings = api
    FakeProvider.responses = [ProviderError(401, "provider_auth", "Provider rejected the API key (HTTP 401).")]
    resp = client.post("/translate-cues", json={"video_id": "dQw4w9WgXcQ", "target_lang": "fa", "cues": CUE_BATCH})
    assert resp.status_code == 401
    assert resp.json()["detail"]["code"] == "provider_auth"
    assert "test-secret-key" not in resp.text

    bad = client.post("/translate-cues", json={"video_id": "bad id!", "target_lang": "fa", "cues": CUE_BATCH})
    assert bad.status_code == 422


def test_translate_cues_validation_errors(api):
    client, _app, _settings = api
    dup = client.post(
        "/translate-cues",
        json={
            "video_id": "dQw4w9WgXcQ",
            "target_lang": "fa",
            "cues": [CUE_BATCH[0], {**CUE_BATCH[1], "id": 1}],
        },
    )
    assert dup.status_code == 422
    lang = client.post("/translate-cues", json={"video_id": "dQw4w9WgXcQ", "target_lang": "not a lang", "cues": []})
    assert lang.status_code == 422
    negative = client.post(
        "/translate-cues",
        json={"video_id": "dQw4w9WgXcQ", "target_lang": "fa", "cues": [{**CUE_BATCH[0], "start": -1}]},
    )
    assert negative.status_code == 422


def test_translate_cues_quota_maps_to_402(api):
    client, _app, _settings = api
    FakeProvider.responses = [ProviderError(402, "quota_exceeded", "No balance.")]
    resp = client.post("/translate-cues", json={"video_id": "dQw4w9WgXcQ", "target_lang": "fa", "cues": CUE_BATCH})
    assert resp.status_code == 402
    assert resp.json()["detail"] == {"code": "quota_exceeded", "message": "No balance."}


def test_captions_endpoint_success_and_error(api, monkeypatch):
    client, _app, _settings = api
    calls = []

    async def fake_fetch(settings, video_id, lang):
        calls.append((video_id, lang))
        return {"video_id": video_id, "language": "en", "cues": CUE_BATCH}

    monkeypatch.setattr(main, "fetch_captions", fake_fetch)
    resp = client.post("/captions", json={"video_id": "dQw4w9WgXcQ", "lang": "en"})
    assert resp.status_code == 200
    assert resp.json()["cues"] == CUE_BATCH
    assert calls == [("dQw4w9WgXcQ", "en")]

    async def failing_fetch(settings, video_id, lang):
        raise CaptionsError(404, "no_captions", "This video has no captions available.")

    monkeypatch.setattr(main, "fetch_captions", failing_fetch)
    resp = client.post("/captions", json={"video_id": "dQw4w9WgXcQ"})
    assert resp.status_code == 404
    assert resp.json()["detail"]["code"] == "no_captions"

    assert client.post("/captions", json={"video_id": "bad$id"}).status_code == 422
    assert client.post("/captions", json={"video_id": "dQw4w9WgXcQ", "lang": "en; drop"}).status_code == 422


def test_generated_subtitles_endpoint_reads_saved_transcript(api):
    client, app, _settings = api
    missing = client.get("/generated-subtitles/dQw4w9WgXcQ")
    assert missing.status_code == 404
    assert missing.json()["detail"]["code"] == "not_generated"
    assert client.get("/generated-subtitles/bad$id").status_code == 422

    app.state.store.save_transcript("dQw4w9WgXcQ", CUE_BATCH, duration=4.0, language="english")
    resp = client.get("/generated-subtitles/dQw4w9WgXcQ")
    assert resp.status_code == 200
    assert resp.json() == {"video_id": "dQw4w9WgXcQ", "cues": CUE_BATCH}


@pytest.fixture
def fake_job(monkeypatch):
    runs = []
    state = {"job": None}

    async def runner(settings, store, job):
        runs.append(job["job_id"])
        state["job"] = job
        store.save_transcript(job["video_id"], CUE_BATCH, duration=4.0, language="english")
        job["status"] = "done"
        job["stage"] = "done"
        job["progress"] = 100
        job["message"] = "Subtitles ready."

    monkeypatch.setattr(main, "run_generation_job", runner)
    return runs, state


def _poll(client, job_id, wanted=("done", "error")):
    last = None
    for _ in range(100):
        last = client.get(f"/generate-subtitles/{job_id}")
        assert last.status_code == 200
        if last.json()["status"] in wanted:
            return last.json()
        time.sleep(0.01)
    raise AssertionError(f"job never finished: {last and last.text}")


def test_generate_subtitles_job_lifecycle(api, fake_job):
    client, app, _settings = api
    runs, _state = fake_job
    resp = client.post("/generate-subtitles", json={"video_id": "dQw4w9WgXcQ", "target_lang": "fa"})
    assert resp.status_code == 202
    job_id = resp.json()["job_id"]
    assert resp.json()["status"] == "queued"

    done = _poll(client, job_id)
    assert done["status"] == "done"
    assert done["progress"] == 100
    assert "cues" not in done
    assert runs == [job_id]
    # Internal keys (if any) must never be exposed in the polling response.
    assert all(not key.startswith("_") for key in done)
    transcript = client.get("/generated-subtitles/dQw4w9WgXcQ")
    assert transcript.status_code == 200
    assert [cue["text"] for cue in transcript.json()["cues"]] == ["Hello", "World"]

    missing = client.get("/generate-subtitles/doesnotexist")
    assert missing.status_code == 404
    assert missing.json()["detail"]["code"] == "job_not_found"

    bad = client.post("/generate-subtitles", json={"video_id": "dQw4w9WgXcQ", "target_lang": "!!"})
    assert bad.status_code == 422


def test_generate_subtitles_dedupes_active_job(api, monkeypatch):
    client, _app, _settings = api
    runs = []

    async def slow_runner(settings, store, job):
        runs.append(job["job_id"])
        await asyncio.sleep(0.2)
        job["status"] = "done"
        job["stage"] = "done"
        job["progress"] = 100

    monkeypatch.setattr(main, "run_generation_job", slow_runner)
    first = client.post("/generate-subtitles", json={"video_id": "dQw4w9WgXcQ", "target_lang": "fa"})
    second = client.post("/generate-subtitles", json={"video_id": "dQw4w9WgXcQ", "target_lang": "fa"})
    third = client.post("/generate-subtitles", json={"video_id": "dQw4w9WgXcQ", "target_lang": "ar"})
    assert first.status_code == second.status_code == third.status_code == 202
    assert first.json()["job_id"] == second.json()["job_id"]
    assert third.json()["job_id"] != first.json()["job_id"]

    done = _poll(client, first.json()["job_id"])
    assert done["status"] == "done"
    _poll(client, third.json()["job_id"])
    assert sorted(runs) == sorted({first.json()["job_id"], third.json()["job_id"]})


def test_config_endpoint_reports_version_and_max_video_minutes(api):
    client, _app, settings = api
    resp = client.get("/config")
    assert resp.status_code == 200
    assert resp.json() == {
        "app_version": "0.4.0-beta",
        "max_video_minutes": settings.max_video_minutes,
    }


def test_validation_errors_use_canonical_contract(api):
    client, _app, _settings = api
    resp = client.post(
        "/translate-cues",
        json={"video_id": "bad$id", "target_lang": "fa", "cues": CUE_BATCH},
    )
    assert resp.status_code == 422
    detail = resp.json()["detail"]
    assert detail["code"] == "invalid_request"
    assert detail["message"] == "The backend rejected the request as invalid."


def test_generate_subtitles_requires_confirmation_for_long_videos(api, fake_job):
    client, _app, _settings = api
    runs, _state = fake_job
    payload = {"video_id": "dQw4w9WgXcQ", "target_lang": "fa", "duration_seconds": 7300}
    rejected = client.post("/generate-subtitles", json=payload)
    assert rejected.status_code == 422
    detail = rejected.json()["detail"]
    assert detail["code"] == "video_too_long"
    assert "MAX_VIDEO_MINUTES" in detail["message"] or "longer" in detail["message"]
    assert runs == []

    accepted = client.post("/generate-subtitles", json={**payload, "confirm_long": True})
    assert accepted.status_code == 202
    job_id = accepted.json()["job_id"]
    done = _poll(client, job_id)
    assert done["status"] == "done"


def test_translate_cues_rate_limit_sets_retry_after_header_and_cors_expose(api):
    client, _app, settings = api
    # retry_after above the backend retry cap makes the 429 non-retryable so it surfaces immediately.
    FakeProvider.responses = [ProviderError(429, "quota_exceeded", "Quota or rate limit reached (HTTP 429).", retry_after=9)]
    resp = client.post(
        "/translate-cues",
        json={"video_id": "dQw4w9WgXcQ", "target_lang": "fa", "cues": CUE_BATCH},
        headers={"Origin": settings.extension_origin},
    )
    assert resp.status_code == 429
    assert resp.json()["detail"]["code"] == "quota_exceeded"
    assert resp.headers["retry-after"] == "9"
    expose = resp.headers.get("access-control-expose-headers", "").lower()
    assert "retry-after" in expose


def test_generate_subtitles_job_exposes_warnings_and_retry_after(api, monkeypatch):
    client, _app, _settings = api

    async def warning_then_rate_limit(settings, store, job):
        job["warnings"] = [{"code": "disk_full", "message": "The disk is full, so subtitles could not be cached."}]
        job["status"] = "error"
        job["stage"] = "error"
        job["message"] = "Quota or rate limit reached (HTTP 429)."
        job["error"] = {"code": "quota_exceeded", "message": "Quota or rate limit reached (HTTP 429)."}
        job["retry_after"] = 2.5

    monkeypatch.setattr(main, "run_generation_job", warning_then_rate_limit)
    resp = client.post("/generate-subtitles", json={"video_id": "dQw4w9WgXcQ", "target_lang": "fa"})
    assert resp.status_code == 202
    done = _poll(client, resp.json()["job_id"])
    assert done["status"] == "error"
    assert done["error"]["code"] == "quota_exceeded"
    assert done["retry_after"] == 2.5
    assert done["warnings"][0]["code"] == "disk_full"
