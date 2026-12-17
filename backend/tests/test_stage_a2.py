import asyncio
import time
from dataclasses import replace

import pytest
from fastapi.testclient import TestClient

import app.main as main
from app import youtube
from app.youtube import FallbackError, transcribe_video

TOKEN = "test-pairing-token-1234567890"


@pytest.fixture
def api(settings):
    settings.pairing_token_file.write_text(TOKEN + "\n", encoding="utf-8")
    app = main.create_app(settings)
    with TestClient(app, headers={"Authorization": f"Bearer {TOKEN}"}) as client:
        yield client, app, settings


def _poll(client, job_id):
    last = None
    for _ in range(200):
        last = client.get(f"/generate-subtitles/{job_id}")
        assert last.status_code == 200
        if last.json()["status"] in ("done", "error"):
            return last.json()
        time.sleep(0.01)
    raise AssertionError(f"job never finished: {last and last.text}")


def test_job_status_payload_is_metadata_only_without_cues(api, monkeypatch):
    client, _app, _settings = api

    async def runner(settings, store, job):
        job["cues"] = [{"id": 1, "start": 0.0, "end": 1.0, "text": "secret cue text"}]
        job["_debug"] = "internal detail"
        job["confirm_long"] = True
        job["warnings"] = [{"code": "disk_full", "message": "The disk is full, so subtitles could not be cached."}]
        job["status"] = "done"
        job["stage"] = "done"
        job["progress"] = 100
        job["message"] = "Subtitles ready."
        job["error"] = None

    monkeypatch.setattr(main, "run_generation_job", runner)
    resp = client.post("/generate-subtitles", json={"video_id": "dQw4w9WgXcQ", "target_lang": "fa"})
    assert resp.status_code == 202
    done = _poll(client, resp.json()["job_id"])
    assert done["status"] == "done"
    assert "cues" not in done
    assert "secret cue text" not in str(done)
    assert "confirm_long" not in done
    assert all(not key.startswith("_") for key in done)
    assert done["warnings"][0]["code"] == "disk_full"
    for key in ("job_id", "video_id", "target_lang", "status", "stage", "progress", "message"):
        assert key in done


def test_expired_terminal_jobs_are_evicted_and_active_jobs_kept(api):
    client, app, _settings = api
    now = time.time()
    app.state.jobs["old-done"] = {
        "job_id": "old-done",
        "video_id": "dQw4w9WgXcQ",
        "target_lang": "fa",
        "status": "done",
        "stage": "done",
        "progress": 100,
        "message": "Subtitles ready.",
        "_finished_at": now - main.JOB_TTL_SECONDS - 5,
    }
    app.state.jobs["fresh-done"] = {
        "job_id": "fresh-done",
        "video_id": "dQw4w9WgXcQ",
        "target_lang": "ar",
        "status": "done",
        "stage": "done",
        "progress": 100,
        "message": "Subtitles ready.",
        "_finished_at": now - 5,
    }
    app.state.jobs["running"] = {
        "job_id": "running",
        "video_id": "otherVideo1",
        "target_lang": "fa",
        "status": "downloading",
        "stage": "downloading",
        "progress": 10,
        "message": "Downloading audio from YouTube...",
    }

    old = client.get("/generate-subtitles/old-done")
    assert old.status_code == 404
    assert old.json()["detail"]["code"] == "job_not_found"
    assert "old-done" not in app.state.jobs
    assert client.get("/generate-subtitles/fresh-done").status_code == 200
    assert client.get("/generate-subtitles/running").status_code == 200


def test_job_map_bounds_size_by_evicting_oldest_terminal_jobs(api, monkeypatch):
    client, app, _settings = api

    async def runner(settings, store, job):
        job["status"] = "done"
        job["stage"] = "done"
        job["progress"] = 100
        job["message"] = "Subtitles ready."

    monkeypatch.setattr(main, "run_generation_job", runner)
    now = time.time()
    for index in range(main.MAX_JOBS + 15):
        job_id = f"old{index:04d}"
        app.state.jobs[job_id] = {
            "job_id": job_id,
            "video_id": "dQw4w9WgXcQ",
            "target_lang": "fa",
            "status": "done",
            "stage": "done",
            "progress": 100,
            "message": "Subtitles ready.",
            "_finished_at": now - 100 + index,
        }
    app.state.jobs["activejob"] = {
        "job_id": "activejob",
        "video_id": "activeVideo1",
        "target_lang": "fa",
        "status": "downloading",
        "stage": "downloading",
        "progress": 10,
        "message": "Downloading audio from YouTube...",
    }

    resp = client.post("/generate-subtitles", json={"video_id": "dQw4w9WgXcQ", "target_lang": "fa"})
    assert resp.status_code == 202
    new_id = resp.json()["job_id"]
    done = _poll(client, new_id)
    assert done["status"] == "done"
    assert len(app.state.jobs) <= main.MAX_JOBS
    assert "activejob" in app.state.jobs
    assert "old0000" not in app.state.jobs
    assert new_id in app.state.jobs


def test_generation_status_polling_uses_separate_rate_budget(settings):
    limited = replace(settings, rate_limit_requests=1, rate_limit_window_seconds=10)
    limited.pairing_token_file.write_text(TOKEN + "\n", encoding="utf-8")
    app = main.create_app(limited)
    app.state.jobs["polljob"] = {
        "job_id": "polljob",
        "video_id": "dQw4w9WgXcQ",
        "target_lang": "fa",
        "status": "downloading",
        "stage": "downloading",
        "progress": 10,
        "message": "Downloading audio from YouTube...",
    }
    headers = {"Authorization": f"Bearer {TOKEN}"}
    with TestClient(app) as client:
        for _ in range(4):
            resp = client.get("/generate-subtitles/polljob", headers=headers)
            assert resp.status_code == 200
            assert "cues" not in resp.json()

        # Polling did not consume the general request budget.
        assert client.get("/status", headers=headers).status_code == 200
        blocked_general = client.get("/status", headers=headers)
        assert blocked_general.status_code == 429
        assert blocked_general.json()["detail"]["code"] == "rate_limited"

        blocked_poll = client.get("/generate-subtitles/polljob", headers=headers)
        assert blocked_poll.status_code == 429
        assert blocked_poll.json()["detail"]["code"] == "rate_limited"
        assert int(blocked_poll.headers["retry-after"]) >= 1


def test_transcribe_video_probes_duration_before_download_and_rejects_long(settings, monkeypatch):
    downloads = []

    def fake_probe(settings_, video_id):
        return 7300.0

    def fake_download(*args, **kwargs):
        downloads.append(True)
        raise AssertionError("download must not run when the metadata probe exceeds the limit")

    monkeypatch.setattr(youtube, "_probe_video_duration", fake_probe)
    monkeypatch.setattr(youtube, "_download_audio", fake_download)

    with pytest.raises(FallbackError) as exc_info:
        asyncio.run(transcribe_video(settings, "longvideo123", object()))

    assert exc_info.value.code == "video_too_long"
    assert exc_info.value.status_code == 422
    assert downloads == []


def test_transcribe_video_probe_allows_confirmed_long_video(settings, monkeypatch):
    called = []

    monkeypatch.setattr(youtube, "_probe_video_duration", lambda s, v: 7300.0)

    def fake_download(*args, **kwargs):
        called.append(True)
        raise FallbackError(502, "download_failed", "stop after probe allowed")

    monkeypatch.setattr(youtube, "_download_audio", fake_download)

    with pytest.raises(FallbackError) as exc_info:
        asyncio.run(transcribe_video(settings, "longvideo123", object(), confirm_long=True))

    assert called == [True]
    assert exc_info.value.code == "download_failed"


def test_transcribe_video_checks_actual_audio_duration_before_splitting(settings, monkeypatch):
    split_calls = []

    def fake_download(settings_, video_id, workdir, on_progress=None):
        path = workdir / "source.mp3"
        path.write_bytes(b"fake-audio")
        return path, 10.0

    monkeypatch.setattr(youtube, "_probe_video_duration", lambda s, v: 10.0)
    monkeypatch.setattr(youtube, "_download_audio", fake_download)
    monkeypatch.setattr(youtube, "_probe_duration", lambda path, fallback: 7300.0)

    def fake_split(*args, **kwargs):
        split_calls.append(True)
        raise AssertionError("split must not run when the actual audio exceeds the limit")

    monkeypatch.setattr(youtube, "_split_audio", fake_split)

    with pytest.raises(FallbackError) as exc_info:
        asyncio.run(transcribe_video(settings, "longaudio123", object()))

    assert exc_info.value.code == "video_too_long"
    assert split_calls == []


def test_probe_video_duration_reads_metadata_and_survives_failures(settings, monkeypatch):
    class FakeYDL:
        def __init__(self, opts):
            self.opts = opts

        def __enter__(self):
            return self

        def __exit__(self, *exc_info):
            return False

        def extract_info(self, url, download=False):
            assert download is False
            return {"duration": 42}

    monkeypatch.setattr(youtube.yt_dlp, "YoutubeDL", FakeYDL)
    assert youtube._probe_video_duration(settings, "dQw4w9WgXcQ") == 42.0

    class FailingYDL(FakeYDL):
        def extract_info(self, url, download=False):
            raise RuntimeError("network secret-token-value")

    monkeypatch.setattr(youtube.yt_dlp, "YoutubeDL", FailingYDL)
    assert youtube._probe_video_duration(settings, "dQw4w9WgXcQ") is None
