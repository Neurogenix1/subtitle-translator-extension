import asyncio

import pytest

from app import fallback
from app.cache import CacheStore
from app.provider import ProviderError
from app.youtube import FallbackError

TRANSCRIPT = [
    {"id": 1, "start": 0.0, "end": 2.0, "text": "Hello everyone"},
    {"id": 2, "start": 2.0, "end": 4.0, "text": "Welcome back"},
]


class FakeChatProvider:
    calls = []
    items = []

    def __init__(self, settings):
        self.settings = settings

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc_info):
        return False

    async def chat(self, messages, *, max_tokens):
        type(self).calls.append(messages)
        item = type(self).items.pop(0)
        if isinstance(item, Exception):
            raise item
        return item(messages) if callable(item) else item


def echo(messages):
    lines = messages[1]["content"].splitlines()
    return "\n".join(f"[{line.split(']')[0][1:]}] ترجمه {line.split('] ', 1)[1]}" for line in lines)


def new_job(video_id="dQw4w9WgXcQ", target_lang="fa"):
    return {
        "job_id": "job123",
        "video_id": video_id,
        "target_lang": target_lang,
        "status": "queued",
        "stage": "queued",
        "progress": 0,
        "message": "Queued...",
    }


@pytest.fixture(autouse=True)
def fake_provider(monkeypatch):
    FakeChatProvider.calls = []
    FakeChatProvider.items = []
    monkeypatch.setattr(fallback, "ProviderClient", FakeChatProvider)
    return FakeChatProvider


def test_generation_downloads_transcribes_saves_and_translates(settings, fake_provider, monkeypatch):
    store = CacheStore(settings.cache_dir)
    events = []

    async def fake_transcribe(
        settings, video_id, client, *, on_download, on_chunks, on_transcribe, on_status=None
    ):
        events.append(("transcribe", video_id))
        on_download(0.5)
        events.append(("progress", "downloading", 18))
        on_chunks(2)
        on_transcribe(0, 2)
        on_transcribe(1, 2)
        on_transcribe(2, 2)
        return [dict(cue) for cue in TRANSCRIPT], {"duration": 120.0, "language": "english"}

    monkeypatch.setattr(fallback, "transcribe_video", fake_transcribe)
    fake_provider.items = [echo]
    job = new_job()

    asyncio.run(fallback.run_generation_job(settings, store, job))

    assert events[0] == ("transcribe", "dQw4w9WgXcQ")
    assert job["status"] == "done"
    assert job["stage"] == "done"
    assert job["progress"] == 100
    assert job["message"] == "Subtitles ready."
    assert "cues" not in job
    translated = store.load_translations("dQw4w9WgXcQ", "fa")
    assert [translated[key]["text"] for key in ("1", "2")] == ["ترجمه Hello everyone", "ترجمه Welcome back"]
    assert [translated[key]["status"] for key in ("1", "2")] == ["ok", "ok"]
    assert len(fake_provider.calls) == 1
    # Transcript persisted for reuse, plus the translation cache.
    assert store.load_transcript("dQw4w9WgXcQ") == TRANSCRIPT
    assert (settings.cache_dir / "translations" / "dQw4w9WgXcQ__fa.json").exists()
    assert (settings.cache_dir / "generated" / "dQw4w9WgXcQ.json").exists()


def test_generation_reuses_saved_transcript_without_downloading(settings, fake_provider, monkeypatch):
    store = CacheStore(settings.cache_dir)
    store.save_transcript("dQw4w9WgXcQ", TRANSCRIPT, duration=120.0, language="english")

    async def fail_transcribe(*args, **kwargs):
        raise AssertionError("transcribe_video must not run when a saved transcript exists")

    monkeypatch.setattr(fallback, "transcribe_video", fail_transcribe)
    fake_provider.items = [echo]
    job = new_job(target_lang="ar")

    asyncio.run(fallback.run_generation_job(settings, store, job))

    assert job["status"] == "done"
    assert job["target_lang"] == "ar"
    assert "cues" not in job
    translated = store.load_translations("dQw4w9WgXcQ", "ar")
    assert [translated[key]["text"] for key in ("1", "2")] == ["ترجمه Hello everyone", "ترجمه Welcome back"]
    assert (settings.cache_dir / "translations" / "dQw4w9WgXcQ__ar.json").exists()
    messages = fake_provider.calls[0]
    assert "Arabic" in messages[0]["content"]


def test_generation_emits_progress_messages(settings, fake_provider, monkeypatch):
    store = CacheStore(settings.cache_dir)
    seen = []
    job = new_job()

    # Snapshot the job when the chat call happens: the job must already be in the translating stage.
    def snapshot_echo(messages):
        seen.append({k: job[k] for k in ("status", "stage", "progress", "message")})
        return echo(messages)

    fake_provider.items = [snapshot_echo]

    async def fake_transcribe(
        settings, video_id, client, *, on_download, on_chunks, on_transcribe, on_status=None
    ):
        on_chunks(1)
        on_transcribe(0, 1)
        return [dict(cue) for cue in TRANSCRIPT], {"duration": 10.0, "language": "english"}

    monkeypatch.setattr(fallback, "transcribe_video", fake_transcribe)

    asyncio.run(fallback.run_generation_job(settings, store, job))

    assert job["status"] == "done"
    assert seen and seen[0]["status"] == "translating"
    assert seen[0]["stage"] == "translating"
    assert 76 <= seen[0]["progress"] <= 99
    assert "Persian" in seen[0]["message"]


def test_generation_reports_fallback_error(settings, fake_provider, monkeypatch):
    store = CacheStore(settings.cache_dir)

    async def failing(settings, video_id, client, **kwargs):
        raise FallbackError(502, "download_failed", "Could not download audio from YouTube.")

    monkeypatch.setattr(fallback, "transcribe_video", failing)
    job = new_job()
    asyncio.run(fallback.run_generation_job(settings, store, job))
    assert job["status"] == "error"
    assert job["error"] == {"code": "download_failed", "message": "Could not download audio from YouTube."}
    assert job["message"] == "Could not download audio from YouTube."
    assert store.load_transcript("dQw4w9WgXcQ") is None


def test_generation_reports_provider_error(settings, fake_provider, monkeypatch):
    store = CacheStore(settings.cache_dir)
    store.save_transcript("dQw4w9WgXcQ", TRANSCRIPT)
    FakeChatProvider.items = [ProviderError(402, "quota_exceeded", "Insufficient balance.")]
    job = new_job()
    asyncio.run(fallback.run_generation_job(settings, store, job))
    assert job["status"] == "error"
    assert job["error"]["code"] == "quota_exceeded"
    assert "Insufficient balance." in job["message"]


def test_generation_hides_unexpected_exception_details(settings, fake_provider, monkeypatch):
    store = CacheStore(settings.cache_dir)
    store.save_transcript("dQw4w9WgXcQ", TRANSCRIPT)
    fake_provider.items = [RuntimeError("secret internal detail test-secret-key")]
    job = new_job()
    asyncio.run(fallback.run_generation_job(settings, store, job))
    assert job["status"] == "error"
    assert job["error"]["code"] == "internal_error"
    assert "secret internal detail" not in job["message"]
    assert "test-secret-key" not in job["message"]


def test_generation_collects_warnings_and_continues(settings, fake_provider, monkeypatch):
    store = CacheStore(settings.cache_dir)

    async def fake_transcribe(settings, video_id, client, *, on_download, on_chunks, on_transcribe, **kwargs):
        return [dict(cue) for cue in TRANSCRIPT], {
            "duration": 120.0,
            "language": "english",
            "warnings": [{"code": "disk_full", "message": "The disk is full, so subtitles could not be cached."}],
        }

    monkeypatch.setattr(fallback, "transcribe_video", fake_transcribe)
    fake_provider.items = [echo]
    job = new_job()
    asyncio.run(fallback.run_generation_job(settings, store, job))
    assert job["status"] == "done"
    assert "cues" not in job
    translated = store.load_translations("dQw4w9WgXcQ", "fa")
    assert [translated[key]["text"] for key in ("1", "2")] == ["ترجمه Hello everyone", "ترجمه Welcome back"]
    assert any(warning["code"] == "disk_full" for warning in job["warnings"])


def test_generation_rate_limit_error_reports_retry_after(settings, fake_provider):
    store = CacheStore(settings.cache_dir)
    store.save_transcript("dQw4w9WgXcQ", TRANSCRIPT)
    # retry_after above the backend retry cap keeps this non-retryable so the failure reports immediately.
    fake_provider.items = [
        ProviderError(429, "quota_exceeded", "Quota or rate limit reached (HTTP 429).", retry_after=9.0)
    ]
    job = new_job()
    asyncio.run(fallback.run_generation_job(settings, store, job))
    assert job["status"] == "error"
    assert job["error"]["code"] == "quota_exceeded"
    assert job["retry_after"] == 9.0
