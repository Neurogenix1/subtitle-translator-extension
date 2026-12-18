import asyncio
import email.utils
import errno
import time

import httpx
import pytest

from app import youtube
from app.cache import CacheStore, classify_cache_error
from app.config import Settings
from app.errors import action, load_catalogue, message, normalize_code, warning_message, warning_payload
from app.provider import ProviderClient, ProviderError
from app.retry import compute_backoff, parse_retry_after, provider_error_retryable, retry_async, retry_delay_for
from app.translate import translate_cues
from app.youtube import FallbackError, transcribe_video


class FakeChatClient:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = []

    async def chat(self, messages, *, max_tokens):
        self.calls.append({"messages": messages, "max_tokens": max_tokens})
        item = self.responses.pop(0)
        if isinstance(item, Exception):
            raise item
        if callable(item):
            return item(messages)
        return item


def make_cues(count, start_id=1):
    return [
        {"id": i, "start": float(i * 2), "end": float(i * 2 + 1.5), "text": f"Line {i}"}
        for i in range(start_id, start_id + count)
    ]


def echo(messages):
    lines = messages[1]["content"].splitlines()
    return "\n".join(f"[{line.split(']')[0][1:]}] ترجمه {line.split('] ', 1)[1]}" for line in lines)


def make_provider_client(settings, handler):
    client = ProviderClient(settings)
    client._client = httpx.AsyncClient(transport=httpx.MockTransport(handler), trust_env=False)
    return client


def test_error_catalogue_shared_messages_aliases_and_actions():
    catalogue = load_catalogue()
    required = {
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
    }
    assert required.issubset(catalogue["entries"].keys())
    assert normalize_code("not_configured") == "provider_auth"
    assert normalize_code("job_not_found") == "job_lost"
    assert normalize_code("bad_model_output") == "translation_format_error"
    assert normalize_code("") == "internal_error"
    assert "TRANSLATE_API_KEY" in message("not_configured")
    assert "TRANSLATE_API_KEY" in action("provider_auth")
    assert "STT_API_KEY" in action("provider_auth")
    assert "GAPGPT_API_KEY" not in message("not_configured")
    assert "backend" in message("job_not_found").lower()
    assert "TRANSLATE_MODEL" in message("model_not_found")
    assert "STT_MODEL" in message("model_not_found")
    assert "No speech detected" in message("transcription_empty")
    assert "original language" in warning_message("translation_format_error").lower()
    assert "HTTP 402" in message("quota_exceeded", variant="payment")
    assert "Retry-After" in action("quota_exceeded", variant="rate_limit")
    assert "MAX_VIDEO_MINUTES" in action("video_too_long")
    assert "winget install" in action("ffmpeg_missing")
    assert "brew install" in action("ffmpeg_missing")
    assert "apt install" in action("ffmpeg_missing")
    downloads = action("download_bot_check")
    assert "yt-dlp" in downloads and "YTDLP_PROXY" in downloads and "secondary YouTube account" in downloads
    assert "main account" not in downloads.lower()
    assert "بک‌اند" in message("backend_unreachable", "fa")
    assert "دوباره بارگذاری" in action("extension_context_invalidated", "fa")
    payload = warning_payload("translation_format_error", cue_ids=[2, 1])
    assert payload["code"] == "translation_format_error"
    assert payload["cue_ids"] == [2, 1]
    assert payload["message"]


def test_retry_backoff_and_retry_after_parsing():
    assert compute_backoff(1) == pytest.approx(0.5)
    assert compute_backoff(2) == pytest.approx(1.0)
    assert compute_backoff(3) == pytest.approx(2.0)
    assert compute_backoff(10) == pytest.approx(8.0)
    assert parse_retry_after("7") == pytest.approx(7.0)
    assert parse_retry_after(3.5) == pytest.approx(3.5)
    assert parse_retry_after("-2") is None
    assert parse_retry_after("nonsense") is None
    assert parse_retry_after("") is None
    now = time.time()
    future = email.utils.formatdate(now + 12, usegmt=True)
    parsed = parse_retry_after(future, now=now)
    assert parsed is not None and 10 <= parsed <= 13


def test_retryable_error_classification_and_delay():
    assert provider_error_retryable(ProviderError(504, "request_timeout", "timeout")) is True
    assert provider_error_retryable(ProviderError(502, "provider_unreachable", "down")) is True
    assert provider_error_retryable(ProviderError(401, "provider_auth", "bad key")) is False
    assert provider_error_retryable(ProviderError(402, "quota_exceeded", "empty")) is False
    rate = ProviderError(429, "quota_exceeded", "slow down", retry_after=2.0)
    assert provider_error_retryable(rate) is True
    assert retry_delay_for(rate, 1) == pytest.approx(2.0)
    too_long = ProviderError(429, "quota_exceeded", "slow down", retry_after=120.0)
    assert provider_error_retryable(too_long) is False
    assert retry_delay_for(too_long, 1) == pytest.approx(8.0)
    assert retry_delay_for(ProviderError(504, "request_timeout", "timeout"), 2) == pytest.approx(1.0)


def test_retry_async_caps_attempts_and_uses_backoff():
    sleeps = []

    async def fake_sleep(seconds):
        sleeps.append(seconds)

    calls = []

    async def always_timeout():
        calls.append(1)
        raise ProviderError(504, "request_timeout", "timeout")

    with pytest.raises(ProviderError):
        asyncio.run(retry_async(always_timeout, max_attempts=3, sleep=fake_sleep))
    assert len(calls) == 3
    assert sleeps == [pytest.approx(0.5), pytest.approx(1.0)]

    calls2 = []

    async def auth_error():
        calls2.append(1)
        raise ProviderError(401, "provider_auth", "bad key")

    with pytest.raises(ProviderError):
        asyncio.run(retry_async(auth_error, max_attempts=3, sleep=fake_sleep))
    assert len(calls2) == 1

    attempts = []

    async def flaky():
        attempts.append(1)
        if len(attempts) == 1:
            raise ProviderError(502, "provider_unreachable", "down")
        return "ok"

    assert asyncio.run(retry_async(flaky, max_attempts=3, sleep=fake_sleep)) == "ok"
    assert len(attempts) == 2


@pytest.mark.parametrize(
    ("upstream", "expected_status", "expected_code", "fragment"),
    [
        (408, 504, "request_timeout", "timed out"),
        (504, 504, "request_timeout", "timed out"),
        (502, 502, "provider_unreachable", "temporarily unreachable"),
        (503, 502, "provider_unreachable", "temporarily unreachable"),
    ],
)
def test_provider_gateway_and_timeout_status_mapping(settings, upstream, expected_status, expected_code, fragment):
    def handler(request):
        return httpx.Response(upstream, json={"error": {"message": "upstream problem"}})

    async def run():
        client = make_provider_client(settings, handler)
        try:
            await client.chat([{"role": "user", "content": "hi"}], max_tokens=10)
        finally:
            await client.aclose()

    with pytest.raises(ProviderError) as exc_info:
        asyncio.run(run())
    err = exc_info.value
    assert err.status_code == expected_status
    assert err.code == expected_code
    assert fragment in err.message.lower()
    assert "test-secret-key" not in err.message


def test_provider_timeout_network_and_quota_details(settings):
    def timeout_handler(request):
        raise httpx.ReadTimeout("too slow", request=request)

    def network_handler(request):
        raise httpx.ConnectError("refused", request=request)

    def rate_handler(request):
        return httpx.Response(429, headers={"Retry-After": "7"}, json={"error": {"message": "slow down"}})

    def payment_handler(request):
        return httpx.Response(402, json={"error": {"message": "no balance"}})

    async def call(handler):
        client = make_provider_client(settings, handler)
        try:
            await client.chat([{"role": "user", "content": "hi"}], max_tokens=10)
        finally:
            await client.aclose()

    with pytest.raises(ProviderError) as timeout_err:
        asyncio.run(call(timeout_handler))
    assert timeout_err.value.code == "request_timeout"
    assert timeout_err.value.status_code == 504

    with pytest.raises(ProviderError) as network_err:
        asyncio.run(call(network_handler))
    assert network_err.value.code == "provider_unreachable"
    assert network_err.value.status_code == 502

    with pytest.raises(ProviderError) as rate_err:
        asyncio.run(call(rate_handler))
    assert rate_err.value.code == "quota_exceeded"
    assert rate_err.value.status_code == 429
    assert rate_err.value.retry_after == pytest.approx(7.0)
    assert "HTTP 429" in rate_err.value.message

    with pytest.raises(ProviderError) as pay_err:
        asyncio.run(call(payment_handler))
    assert pay_err.value.code == "quota_exceeded"
    assert pay_err.value.status_code == 402
    assert "HTTP 402" in pay_err.value.message


def test_provider_model_not_found_names_the_right_model_setting(settings):
    def chat_handler(request):
        return httpx.Response(404, json={"error": {"message": "The model foo does not exist"}})

    def stt_handler(request):
        return httpx.Response(400, json={"error": {"message": "model whisper-x not found"}})

    async def run_chat():
        client = make_provider_client(settings, chat_handler)
        try:
            await client.chat([{"role": "user", "content": "hi"}], max_tokens=10)
        finally:
            await client.aclose()

    async def run_stt():
        client = make_provider_client(settings, stt_handler)
        try:
            await client.transcribe("chunk.mp3", b"fake")
        finally:
            await client.aclose()

    with pytest.raises(ProviderError) as chat_err:
        asyncio.run(run_chat())
    assert chat_err.value.code == "model_not_found"
    assert "TRANSLATE_MODEL" in chat_err.value.message

    with pytest.raises(ProviderError) as stt_err:
        asyncio.run(run_stt())
    assert stt_err.value.code == "model_not_found"
    assert "STT_MODEL" in stt_err.value.message


def test_cache_write_failures_degrade_to_warnings(tmp_path, monkeypatch):
    assert classify_cache_error(OSError(errno.ENOSPC, "full")) == "disk_full"
    assert classify_cache_error(OSError(errno.EACCES, "denied")) == "cache_write_failed"

    store = CacheStore(tmp_path / "cache")

    def raise_full(*args, **kwargs):
        raise OSError(errno.ENOSPC, "No space left on device")

    monkeypatch.setattr(store, "_atomic_write", raise_full)
    warning = store.save_translations("video123456", "fa", {"1": {"source": "hi", "text": "سلام", "start": 0, "end": 1}})
    assert warning["code"] == "disk_full"
    assert "disk" in warning["message"].lower()
    transcript_warning = store.save_transcript("video123456", make_cues(1))
    assert transcript_warning["code"] == "disk_full"
    chunk_warning = store.save_transcript_chunk(
        "video123456", 600, 0, {"text": "hi"}, offset=0.0, chunk_dur=10.0
    )
    assert chunk_warning["code"] == "disk_full"

    def raise_denied(*args, **kwargs):
        raise OSError(errno.EACCES, "Permission denied")

    monkeypatch.setattr(store, "_atomic_write", raise_denied)
    denied = store.save_translations("video123456", "fa", {"1": {"source": "hi", "text": "سلام", "start": 0, "end": 1}})
    assert denied["code"] == "cache_write_failed"


def test_translate_continues_and_collects_cache_warning(settings, monkeypatch):
    store = CacheStore(settings.cache_dir)
    client = FakeChatClient([echo])
    warnings = []
    monkeypatch.setattr(
        store,
        "save_translations",
        lambda *args, **kwargs: {"code": "disk_full", "message": "The disk is full, so subtitles could not be cached."},
    )
    result, cached = asyncio.run(
        translate_cues(
            settings,
            store,
            "video123456",
            "fa",
            make_cues(2),
            client=client,
            fallback=True,
            warnings=warnings,
        )
    )
    assert cached is False
    assert [cue["text"] for cue in result] == ["ترجمه Line 1", "ترجمه Line 2"]
    assert warnings and warnings[0]["code"] == "disk_full"


def test_translate_fallback_splits_into_smaller_batches(settings):
    store = CacheStore(settings.cache_dir)
    client = FakeChatClient(["bad", "bad", "bad", echo, echo])
    warnings = []
    result, cached = asyncio.run(
        translate_cues(
            settings,
            store,
            "video123456",
            "fa",
            make_cues(4),
            client=client,
            fallback=True,
            warnings=warnings,
        )
    )
    assert cached is False
    assert [cue["text"] for cue in result] == [
        "ترجمه Line 1",
        "ترجمه Line 2",
        "ترجمه Line 3",
        "ترجمه Line 4",
    ]
    assert len(client.calls) == 5
    assert warnings == []


def test_translate_fallback_falls_back_to_per_cue_then_original(settings):
    store = CacheStore(settings.cache_dir)
    # Top-level batch fails 3 times, then per-cue: cues 1 and 2 succeed, cue 3
    # hits the total 6-attempt provider budget and stays original.
    client = FakeChatClient(["bad", "bad", "bad", echo, echo, "bad"])
    warnings = []
    result, cached = asyncio.run(
        translate_cues(
            settings,
            store,
            "video123456",
            "fa",
            make_cues(3),
            client=client,
            fallback=True,
            warnings=warnings,
        )
    )
    assert cached is False
    assert len(client.calls) == 6
    assert [cue["text"] for cue in result] == ["ترجمه Line 1", "ترجمه Line 2", "Line 3"]
    assert [cue.get("status") for cue in result] == ["ok", "ok", "failed"]
    warning = next(item for item in warnings if item["code"] == "translation_format_error")
    assert warning["cue_ids"] == [3]
    cache = store.load_translations("video123456", "fa")
    assert cache["1"]["status"] == "ok"
    assert cache["2"]["text"] == "ترجمه Line 2"
    assert cache["3"]["status"] == "failed"
    assert "text" not in cache["3"]


def test_transcribe_video_reuses_cached_stt_chunks_and_reports_empty(settings, monkeypatch, tmp_path):
    store = CacheStore(settings.cache_dir)
    video_id = "dQw4w9WgXcQ"

    def fake_download(settings, video_id, workdir, on_download=None):
        path = workdir / "audio.wav"
        path.write_bytes(b"fake-audio")
        return path, 20.0

    def fake_split(audio_path, workdir, chunk_seconds, known_duration):
        chunks = []
        for index, (offset, duration) in enumerate([(0.0, 10.0), (10.0, 10.0)]):
            path = workdir / f"chunk-{index}.mp3"
            path.write_bytes(b"fake-mp3")
            chunks.append((path, offset, duration))
        return chunks, 20.0

    monkeypatch.setattr(youtube, "_probe_video_duration", lambda _settings, _video_id: None)
    monkeypatch.setattr(youtube, "_probe_duration", lambda _path, fallback: fallback)
    monkeypatch.setattr(youtube, "_download_audio", fake_download)
    monkeypatch.setattr(youtube, "_split_audio", fake_split)

    cached_result = {"language": "english", "segments": [{"start": 0.0, "end": 2.0, "text": "First chunk"}]}
    saved = store.save_transcript_chunk(
        video_id,
        settings.stt_chunk_seconds,
        0,
        cached_result,
        offset=0.0,
        chunk_dur=10.0,
    )
    assert saved is None

    calls = []

    class FakeSTTClient:
        async def transcribe(self, filename, data, mime="audio/mpeg"):
            calls.append((filename, data, mime))
            return {"language": "english", "segments": [{"start": 0.0, "end": 2.0, "text": "Second chunk"}]}

    cues, meta = asyncio.run(transcribe_video(settings, video_id, FakeSTTClient()))
    assert [cue["text"] for cue in cues] == ["First chunk", "Second chunk"]
    assert meta["language"] == "english"
    assert meta["duration"] == 20.0
    assert len(calls) == 1 and calls[0][0] == "chunk-1.mp3"
    assert store.load_transcript_chunk(video_id, settings.stt_chunk_seconds, 1, offset=10.0, chunk_dur=10.0) is not None

    class EmptySTTClient:
        async def transcribe(self, filename, data, mime="audio/mpeg"):
            return {"text": "   "}

    with pytest.raises(FallbackError) as exc_info:
        asyncio.run(transcribe_video(settings, "emptyVideo1", EmptySTTClient()))
    assert exc_info.value.code == "transcription_empty"
    assert "No speech detected" in exc_info.value.message
