import asyncio
import json
import sys
import types
from dataclasses import replace
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from app import fallback, local_stt, main, youtube
from app.cache import CacheStore
from app.config import Settings
from app.provider import ProviderClient, ProviderError
from app.youtube import transcribe_video

TOKEN = "pairing-token-for-tests-1234567890abcdef"


@pytest.fixture(autouse=True)
def _clear_local_model_cache():
    local_stt._models.clear()
    yield
    local_stt._models.clear()


def make_settings(tmp_path: Path, **overrides) -> Settings:
    base = Settings(
        api_key="",
        base_url="http://provider.test/v1",
        translate_model="test-translate",
        stt_model="",
        cache_dir=tmp_path / "cache",
        batch_size=40,
        stt_chunk_seconds=600,
        ytdlp_proxy=None,
        pairing_token_file=tmp_path / ".pairing-token",
        rate_limit_requests=10000,
        rate_limit_window_seconds=60,
    )
    return replace(base, **overrides)


def make_model_dir(root: Path, name: str = "local-model") -> Path:
    directory = root / name
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "model.bin").write_bytes(b"fake-weights")
    return directory


def install_fake_faster_whisper(monkeypatch, whisper_cls) -> None:
    package = types.ModuleType("faster_whisper")
    package.__path__ = []
    package.WhisperModel = whisper_cls
    utils = types.ModuleType("faster_whisper.utils")
    utils._MODELS = {}
    package.utils = utils
    monkeypatch.setitem(sys.modules, "faster_whisper", package)
    monkeypatch.setitem(sys.modules, "faster_whisper.utils", utils)


def test_resolve_model_uses_existing_local_path_without_cache_or_size_lookup(tmp_path, monkeypatch):
    model_dir = make_model_dir(tmp_path)
    settings = make_settings(tmp_path, whisper_model=str(model_dir), allow_model_download=False)
    monkeypatch.setattr(local_stt, "cached_model_dir", lambda name: pytest.fail("path must not query cache"))
    monkeypatch.setattr(
        local_stt,
        "estimate_model_size_mb",
        lambda *args, **kwargs: pytest.fail("path must not estimate a download size"),
    )

    expected = str(model_dir.resolve())
    assert local_stt._resolve(settings) == (expected, "path")
    assert local_stt.resolve_model(settings) == (expected, True)


@pytest.mark.parametrize("allow", [False, True])
def test_missing_local_path_fails_with_model_download_disabled(tmp_path, monkeypatch, allow):
    settings = make_settings(
        tmp_path,
        whisper_model=str(tmp_path / "does-not-exist"),
        allow_model_download=allow,
    )
    monkeypatch.setattr(
        local_stt,
        "cached_model_dir",
        lambda name: pytest.fail("a missing path must not be treated as a model name"),
    )
    monkeypatch.setattr(
        local_stt,
        "estimate_model_size_mb",
        lambda *args, **kwargs: pytest.fail("a missing path must not estimate a download size"),
    )

    with pytest.raises(local_stt.LocalModelError) as exc_info:
        local_stt.resolve_model(settings)
    err = exc_info.value
    assert (err.status_code, err.code) == (503, "model_download_disabled")
    assert "WHISPER_MODEL" in err.message
    assert "local faster-whisper model folder" in err.message
    assert "ALLOW_MODEL_DOWNLOAD=true" in err.message
    assert "Hugging Face" in err.message


def test_model_name_without_cache_or_opt_in_reports_download_disabled(tmp_path, monkeypatch):
    settings = make_settings(tmp_path, whisper_model="small-test-name", allow_model_download=False)
    lookups = []
    monkeypatch.setattr(local_stt, "cached_model_dir", lambda name: lookups.append(name) or None)
    monkeypatch.setattr(
        local_stt,
        "estimate_model_size_mb",
        lambda *args, **kwargs: pytest.fail("must not estimate size before opt-in downloads"),
    )

    with pytest.raises(local_stt.LocalModelError) as exc_info:
        local_stt.resolve_model(settings)
    assert lookups == ["small-test-name"]
    assert (exc_info.value.status_code, exc_info.value.code) == (503, "model_download_disabled")
    assert "ALLOW_MODEL_DOWNLOAD=true" in exc_info.value.message
    assert "Hugging Face" in exc_info.value.message


def test_cached_model_name_is_allowed_with_downloads_disabled(tmp_path, monkeypatch):
    model_dir = make_model_dir(tmp_path / "hf-cache", "snapshot")
    settings = make_settings(tmp_path, whisper_model="small-test-name", allow_model_download=False)
    monkeypatch.setattr(
        local_stt,
        "cached_model_dir",
        lambda name: str(model_dir) if name == "small-test-name" else None,
    )

    assert local_stt._resolve(settings) == (str(model_dir), "cache")
    assert local_stt.resolve_model(settings) == (str(model_dir), True)


def test_model_name_with_download_opt_in_resolves_as_name(tmp_path, monkeypatch):
    settings = make_settings(tmp_path, whisper_model="small-test-name", allow_model_download=True)
    monkeypatch.setattr(local_stt, "cached_model_dir", lambda name: None)

    assert local_stt._resolve(settings) == ("small-test-name", "name")
    assert local_stt.resolve_model(settings) == ("small-test-name", False)


def test_empty_whisper_model_reports_download_disabled(tmp_path):
    settings = make_settings(tmp_path, whisper_model="   ")
    with pytest.raises(local_stt.LocalModelError) as exc_info:
        local_stt._resolve(settings)
    assert exc_info.value.code == "model_download_disabled"


def test_estimate_model_size_uses_override_then_hf_metadata_without_download(tmp_path, monkeypatch):
    settings = make_settings(tmp_path, whisper_model_approx_mb=250)
    assert local_stt.estimate_model_size_mb(settings, "small-test-name") == 250

    plain = make_settings(tmp_path, whisper_model_approx_mb=0)
    monkeypatch.setattr(local_stt, "_repo_id", lambda name: name)
    calls = []

    class FakeHfApi:
        def model_info(self, repo_id, files_metadata=False):
            calls.append((repo_id, files_metadata))
            return types.SimpleNamespace(
                siblings=[
                    types.SimpleNamespace(size=1_500_000),
                    types.SimpleNamespace(size=500_000),
                    types.SimpleNamespace(size=0),
                ]
            )

    hub = types.ModuleType("huggingface_hub")
    hub.HfApi = FakeHfApi
    monkeypatch.setitem(sys.modules, "huggingface_hub", hub)

    assert local_stt.estimate_model_size_mb(plain, "org/test-model") == 2
    assert calls == [("org/test-model", True)]

    class FailingHfApi:
        def model_info(self, *args, **kwargs):
            raise RuntimeError("offline")

    hub.HfApi = FailingHfApi
    assert local_stt.estimate_model_size_mb(plain, "org/test-model") is None


def test_load_model_announces_download_name_size_and_passes_opt_in(tmp_path, monkeypatch):
    created = []

    class FakeWhisperModel:
        def __init__(self, model_name, **kwargs):
            self.model_name = model_name
            self.kwargs = kwargs
            created.append(self)

    install_fake_faster_whisper(monkeypatch, FakeWhisperModel)
    settings = make_settings(
        tmp_path,
        whisper_model="small-test-name",
        allow_model_download=True,
        whisper_model_approx_mb=321,
        whisper_device="cpu",
        whisper_compute_type="int8",
    )
    monkeypatch.setattr(local_stt, "cached_model_dir", lambda name: None)

    statuses = []
    model = local_stt.load_model(settings, statuses.append)
    assert statuses == [
        "Downloading WHISPER_MODEL 'small-test-name' from Hugging Face (~321 MB)..."
    ]
    assert len(created) == 1
    assert created[0].model_name == "small-test-name"
    assert created[0].kwargs == {
        "device": "cpu",
        "compute_type": "int8",
        "local_files_only": False,
    }
    assert model is created[0]

    statuses_again = []
    assert local_stt.load_model(settings, statuses_again.append) is model
    assert statuses_again == []
    assert len(created) == 1


def test_download_status_notes_when_approximate_size_is_unavailable(tmp_path, monkeypatch):
    class FakeWhisperModel:
        def __init__(self, model_name, **kwargs):
            pass

    install_fake_faster_whisper(monkeypatch, FakeWhisperModel)
    settings = make_settings(tmp_path, whisper_model="small-test-name", allow_model_download=True)
    monkeypatch.setattr(local_stt, "cached_model_dir", lambda name: None)
    monkeypatch.setattr(local_stt, "estimate_model_size_mb", lambda _settings, _name: None)

    statuses = []
    local_stt.load_model(settings, statuses.append)
    assert statuses == [
        "Downloading WHISPER_MODEL 'small-test-name' from Hugging Face (approximate size unavailable)..."
    ]


def test_load_model_from_local_folder_announces_load_and_forbids_downloads(tmp_path, monkeypatch):
    model_dir = make_model_dir(tmp_path)
    created = []

    class FakeWhisperModel:
        def __init__(self, model_name, **kwargs):
            self.model_name = model_name
            self.kwargs = kwargs
            created.append(self)

    install_fake_faster_whisper(monkeypatch, FakeWhisperModel)
    settings = make_settings(tmp_path, whisper_model=str(model_dir), allow_model_download=False)

    statuses = []
    model = local_stt.load_model(settings, statuses.append)
    assert statuses == [f"Loading local speech model from {model_dir.name}..."]
    assert model is created[0]
    assert created[0].model_name == str(model_dir.resolve())
    assert created[0].kwargs == {
        "device": "auto",
        "compute_type": "default",
        "local_files_only": True,
    }


def test_load_cached_model_name_announces_cache_and_forbids_downloads(tmp_path, monkeypatch):
    model_dir = make_model_dir(tmp_path / "hf-cache", "snapshot")
    created = []

    class FakeWhisperModel:
        def __init__(self, model_name, **kwargs):
            self.model_name = model_name
            self.kwargs = kwargs
            created.append(self)

    install_fake_faster_whisper(monkeypatch, FakeWhisperModel)
    settings = make_settings(tmp_path, whisper_model="small-test-name", allow_model_download=False)
    monkeypatch.setattr(local_stt, "cached_model_dir", lambda name: str(model_dir))

    statuses = []
    local_stt.load_model(settings, statuses.append)
    assert statuses == ["Using cached local speech model 'small-test-name'..."]
    assert created[0].model_name == str(model_dir)
    assert created[0].kwargs["local_files_only"] is True


def test_load_model_retries_without_local_files_only_for_older_faster_whisper(tmp_path, monkeypatch):
    model_dir = make_model_dir(tmp_path)
    calls = []

    class LegacyWhisperModel:
        def __init__(self, model_name, **kwargs):
            calls.append((model_name, dict(kwargs)))
            if "local_files_only" in kwargs:
                raise TypeError("unexpected keyword argument 'local_files_only'")

    install_fake_faster_whisper(monkeypatch, LegacyWhisperModel)
    settings = make_settings(tmp_path, whisper_model=str(model_dir), allow_model_download=False)

    statuses = []
    model = local_stt.load_model(settings, statuses.append)
    assert isinstance(model, LegacyWhisperModel)
    expected_reference = str(model_dir.resolve())
    assert calls == [
        (
            expected_reference,
            {"device": "auto", "compute_type": "default", "local_files_only": True},
        ),
        (
            expected_reference,
            {"device": "auto", "compute_type": "default"},
        ),
    ]
    assert statuses == [f"Loading local speech model from {model_dir.name}..."]


def test_missing_faster_whisper_package_maps_to_local_stt_unavailable(tmp_path, monkeypatch):
    model_dir = make_model_dir(tmp_path)
    settings = make_settings(tmp_path, whisper_model=str(model_dir), allow_model_download=False)
    monkeypatch.setitem(sys.modules, "faster_whisper", None)

    statuses = []
    with pytest.raises(local_stt.LocalModelError) as exc_info:
        local_stt.load_model(settings, statuses.append)
    err = exc_info.value
    assert (err.status_code, err.code) == (503, "local_stt_unavailable")
    assert "faster-whisper package is not installed" in err.message
    assert statuses == []


def test_transcribe_local_returns_segment_timestamps_and_skips_invalid_segments(tmp_path, monkeypatch):
    model_dir = make_model_dir(tmp_path)
    audio_path = tmp_path / "chunk-000.mp3"
    audio_path.write_bytes(b"fake-mp3")
    instances = []

    class FakeWhisperModel:
        def __init__(self, model_name, **kwargs):
            self.model_name = model_name
            self.kwargs = kwargs
            self.calls = []
            instances.append(self)

        def transcribe(self, audio, **kwargs):
            self.calls.append((audio, kwargs))
            segments = [
                types.SimpleNamespace(start=0.0, end=1.25, text="  Hello   world "),
                types.SimpleNamespace(start=1.25, end=1.5, text="   "),
                types.SimpleNamespace(start="bad", end=2.0, text="invalid start"),
                types.SimpleNamespace(start=2.0, end=2.0, text="\nSecond line\t"),
            ]
            return iter(segments), types.SimpleNamespace(language="english")

    install_fake_faster_whisper(monkeypatch, FakeWhisperModel)
    settings = make_settings(tmp_path, whisper_model=str(model_dir), allow_model_download=False)

    statuses = []
    result = local_stt.transcribe_local(settings, audio_path, statuses.append)
    assert result == {
        "text": "Hello world Second line",
        "segments": [
            {"start": 0.0, "end": 1.25, "text": "Hello world"},
            {"start": 2.0, "end": 2.0, "text": "Second line"},
        ],
        "language": "english",
    }
    assert statuses == [f"Loading local speech model from {model_dir.name}..."]
    assert instances[0].calls == [
        (str(audio_path), {"beam_size": 5, "vad_filter": True})
    ]


def test_inspect_local_model_reports_missing_path_as_unavailable(tmp_path, monkeypatch):
    settings = make_settings(
        tmp_path,
        whisper_model=str(tmp_path / "missing-model"),
        allow_model_download=False,
    )
    monkeypatch.setattr(
        local_stt,
        "cached_model_dir",
        lambda name: pytest.fail("missing path must not query cache"),
    )

    info = local_stt.inspect_local_model(settings)
    assert info["present"] is False
    assert info["path"] is None
    assert info["source"] == "unavailable"
    assert info["error_code"] == "model_download_disabled"
    assert "WHISPER_MODEL" in info["detail"]


def test_inspect_local_model_reports_complete_and_incomplete_local_paths(tmp_path):
    model_dir = make_model_dir(tmp_path)
    complete = local_stt.inspect_local_model(
        make_settings(tmp_path, whisper_model=str(model_dir), allow_model_download=False)
    )
    assert complete == {
        "present": True,
        "path": str(model_dir.resolve()),
        "source": "path",
        "detail": "model folder found",
        "error_code": None,
    }

    incomplete_dir = tmp_path / "incomplete-model"
    incomplete_dir.mkdir()
    incomplete = local_stt.inspect_local_model(
        make_settings(tmp_path, whisper_model=str(incomplete_dir), allow_model_download=False)
    )
    assert incomplete["present"] is False
    assert incomplete["path"] == str(incomplete_dir.resolve())
    assert incomplete["source"] == "path"
    assert "model.bin is missing" in incomplete["detail"]
    assert incomplete["error_code"] is None

    not_a_dir = tmp_path / "model-file.bin"
    not_a_dir.write_bytes(b"weights")
    file_info = local_stt.inspect_local_model(
        make_settings(tmp_path, whisper_model=str(not_a_dir), allow_model_download=False)
    )
    assert file_info["present"] is False
    assert file_info["source"] == "path"
    assert "not a folder" in file_info["detail"]
    assert file_info["error_code"] is None


def test_inspect_local_model_reports_cached_and_unfetched_model_names(tmp_path, monkeypatch):
    cached_dir = make_model_dir(tmp_path / "hf-cache", "snapshot")
    cached_settings = make_settings(
        tmp_path,
        whisper_model="cached-test-name",
        allow_model_download=False,
    )
    monkeypatch.setattr(local_stt, "cached_model_dir", lambda name: str(cached_dir))
    cached = local_stt.inspect_local_model(cached_settings)
    assert cached["present"] is True
    assert cached["path"] == str(cached_dir)
    assert cached["source"] == "cache"
    assert "local Hugging Face cache" in cached["detail"]
    assert cached["error_code"] is None

    fetch_settings = make_settings(
        tmp_path,
        whisper_model="download-test-name",
        allow_model_download=True,
    )
    monkeypatch.setattr(local_stt, "cached_model_dir", lambda name: None)
    unverified = local_stt.inspect_local_model(fetch_settings)
    assert unverified["present"] is False
    assert unverified["path"] is None
    assert unverified["source"] == "name"
    assert unverified["error_code"] is None
    assert "check_model.py will not" in unverified["detail"]
    assert "ALLOW_MODEL_DOWNLOAD=true" in unverified["detail"]


def test_transcribe_video_uses_local_model_status_and_model_scoped_chunk_cache(tmp_path, monkeypatch):
    model_a = make_model_dir(tmp_path / "models", "whisper-model-a")
    model_b = make_model_dir(tmp_path / "models", "whisper-model-b")
    settings = make_settings(
        tmp_path,
        whisper_model=str(model_a),
        allow_model_download=False,
        translate_model="",
        stt_model="",
    )
    store = CacheStore(settings.cache_dir)
    video_id = "dQw4w9WgXcQ"
    instances = []

    class FakeWhisperModel:
        def __init__(self, model_name, **kwargs):
            self.model_name = model_name
            self.kwargs = kwargs
            self.transcribe_calls = []
            instances.append(self)

        def transcribe(self, audio_path, **kwargs):
            self.transcribe_calls.append((audio_path, kwargs))
            text = f"{Path(self.model_name).name} {Path(audio_path).name}"
            segments = [types.SimpleNamespace(start=0.0, end=2.0, text=text)]
            return iter(segments), types.SimpleNamespace(language="english")

    install_fake_faster_whisper(monkeypatch, FakeWhisperModel)

    def fake_download(_settings, _video_id, workdir, on_download=None):
        if on_download:
            on_download(0.5)
        path = workdir / "audio.wav"
        path.write_bytes(b"fake-audio")
        return path, 20.0

    def fake_split(_audio_path, workdir, _chunk_seconds, _known_duration):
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

    class FailingRemoteSTT:
        async def transcribe(self, *args, **kwargs):
            raise AssertionError("remote STT must not be called for local mode")

    statuses = []
    progress = []
    calls = []
    cues, meta = asyncio.run(
        transcribe_video(
            settings,
            video_id,
            FailingRemoteSTT(),
            on_download=progress.append,
            on_chunks=lambda count: calls.append(("chunks", count)),
            on_transcribe=lambda done, total: calls.append((done, total)),
            on_status=statuses.append,
        )
    )
    assert [cue["text"] for cue in cues] == [
        "whisper-model-a chunk-0.mp3",
        "whisper-model-a chunk-1.mp3",
    ]
    assert [cue["id"] for cue in cues] == [1, 2]
    assert cues[0]["start"] == 0.0 and cues[1]["start"] == 10.0
    assert meta["duration"] == 20.0
    assert meta["language"] == "english"
    assert statuses == ["Loading local speech model from whisper-model-a..."]
    assert progress == [0.5]
    assert calls == [("chunks", 2), (0, 2), (1, 2), (1, 2), (2, 2)]
    assert len(instances) == 1
    assert instances[0].model_name == str(model_a.resolve())
    assert instances[0].kwargs["local_files_only"] is True
    assert len(instances[0].transcribe_calls) == 2
    assert (
        store.load_transcript_chunk(
            video_id,
            settings.stt_chunk_seconds,
            0,
            offset=0.0,
            chunk_dur=10.0,
            model=str(model_a),
        )
        is not None
    )

    local_stt._models.clear()
    statuses_again = []
    instances_before = len(instances)
    cues_again, _meta_again = asyncio.run(
        transcribe_video(
            settings,
            video_id,
            FailingRemoteSTT(),
            on_status=statuses_again.append,
        )
    )
    assert [cue["text"] for cue in cues_again] == [cue["text"] for cue in cues]
    assert statuses_again == []
    assert len(instances) == instances_before

    settings_b = replace(settings, whisper_model=str(model_b))
    statuses_b = []
    cues_b, meta_b = asyncio.run(
        transcribe_video(
            settings_b,
            video_id,
            FailingRemoteSTT(),
            on_status=statuses_b.append,
        )
    )
    assert [cue["text"] for cue in cues_b] == [
        "whisper-model-b chunk-0.mp3",
        "whisper-model-b chunk-1.mp3",
    ]
    assert statuses_b == ["Loading local speech model from whisper-model-b..."]
    assert meta_b["duration"] == 20.0
    assert len(instances) == instances_before + 1
    assert instances[-1].model_name == str(model_b.resolve())
    assert len(instances[-1].transcribe_calls) == 2
    assert (
        store.load_transcript_chunk(
            video_id,
            settings.stt_chunk_seconds,
            0,
            offset=0.0,
            chunk_dur=10.0,
            model=str(model_a),
        )
        is None
    )
    assert (
        store.load_transcript_chunk(
            video_id,
            settings.stt_chunk_seconds,
            0,
            offset=0.0,
            chunk_dur=10.0,
            model=str(model_b),
        )["result"]["segments"][0]["text"]
        == "whisper-model-b chunk-0.mp3"
    )
    assert (
        store.load_transcript_chunk(
            video_id,
            settings.stt_chunk_seconds,
            0,
            offset=0.0,
            chunk_dur=10.0,
            model="other-model",
        )
        is None
    )


def test_generation_job_reports_model_download_disabled_without_downloading_audio(tmp_path, monkeypatch):
    settings = make_settings(
        tmp_path,
        whisper_model=str(tmp_path / "missing-whisper"),
        allow_model_download=False,
        translate_model="",
        stt_model="",
    )
    store = CacheStore(settings.cache_dir)

    class FakeProviderClient:
        def __init__(self, _settings):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc_info):
            return False

    monkeypatch.setattr(fallback, "ProviderClient", FakeProviderClient)
    monkeypatch.setattr(
        youtube,
        "_probe_video_duration",
        lambda *args, **kwargs: pytest.fail("audio probe must not run"),
    )
    monkeypatch.setattr(
        youtube,
        "_download_audio",
        lambda *args, **kwargs: pytest.fail("audio download must not run"),
    )
    job = {
        "job_id": "job123",
        "video_id": "dQw4w9WgXcQ",
        "target_lang": "fa",
        "status": "queued",
        "stage": "queued",
        "progress": 0,
        "message": "Queued...",
    }

    asyncio.run(fallback.run_generation_job(settings, store, job))
    assert job["status"] == "error"
    assert job["error"]["code"] == "model_download_disabled"
    message = job["error"]["message"]
    assert "WHISPER_MODEL" in message
    assert "local faster-whisper model folder" in message
    assert "ALLOW_MODEL_DOWNLOAD=true" in message
    assert "Hugging Face" in message
    assert job["message"] == message


def test_status_reports_local_stt_backend_and_whisper_model_precedence(tmp_path):
    model_dir = make_model_dir(tmp_path)
    settings = make_settings(
        tmp_path,
        api_key="test-secret-key",
        base_url="http://provider.test/v1",
        translate_model="test-translate",
        stt_model="remote-stt-model",
        whisper_model=str(model_dir),
        allow_model_download=False,
    )
    settings.pairing_token_file.write_text(TOKEN + "\n", encoding="utf-8")
    app = main.create_app(settings)
    with TestClient(app) as client:
        resp = client.get("/status", headers={"Authorization": f"Bearer {TOKEN}"})
    assert resp.status_code == 200
    assert resp.json() == {
        "ok": True,
        "has_api_key": True,
        "translate_model": "test-translate",
        "stt_model": str(model_dir),
        "stt_backend": "local",
        "ready": True,
    }


def test_settings_per_role_endpoints_and_keys_fall_back_to_shared(tmp_path):
    base = make_settings(
        tmp_path,
        api_key="shared-key",
        base_url="https://shared.test/v1/",
        translate_model="translate-model",
        stt_model="stt-model",
    )
    assert base.translate_endpoint == "https://shared.test/v1"
    assert base.stt_endpoint == "https://shared.test/v1"
    assert base.translate_key == "shared-key"
    assert base.stt_key == "shared-key"
    assert base.has_key is True
    assert base.provider_ready is True

    overridden = replace(
        base,
        translate_base_url="http://127.0.0.1:11434/v1/",
        translate_api_key="translate-key",
        stt_base_url="https://stt.test/v1/",
        stt_api_key="stt-key",
    )
    assert overridden.translate_endpoint == "http://127.0.0.1:11434/v1"
    assert overridden.stt_endpoint == "https://stt.test/v1"
    assert overridden.translate_key == "translate-key"
    assert overridden.stt_key == "stt-key"
    assert overridden.has_key is True
    assert overridden.provider_ready is True


def test_provider_uses_role_specific_endpoints_and_keys(tmp_path):
    settings = make_settings(
        tmp_path,
        api_key="shared-key",
        base_url="https://shared.test/v1",
        translate_base_url="http://127.0.0.1:11434/v1",
        translate_api_key="translate-key",
        stt_base_url="https://stt.test/v1",
        stt_api_key="stt-key",
        translate_model="translate-model",
        stt_model="stt-model",
    )
    seen = []

    def handler(request):
        seen.append((request.method, str(request.url), request.headers.get("authorization")))
        if request.url.path.endswith("/chat/completions"):
            assert request.url.host == "127.0.0.1"
            assert request.url.port == 11434
            assert request.headers["authorization"] == "Bearer translate-key"
            body = json.loads(request.content)
            assert body["model"] == "translate-model"
            return httpx.Response(200, json={"choices": [{"message": {"content": "[1] سلام"}}]})
        if request.url.path.endswith("/audio/transcriptions"):
            assert request.url.host == "stt.test"
            assert request.headers["authorization"] == "Bearer stt-key"
            assert b"stt-model" in request.content
            return httpx.Response(
                200,
                json={
                    "text": "hello",
                    "segments": [{"start": 0.0, "end": 1.0, "text": "hello"}],
                },
            )
        raise AssertionError(f"unexpected request: {request.method} {request.url}")

    async def run():
        client = ProviderClient(settings)
        await client._client.aclose()
        client._client = httpx.AsyncClient(
            transport=httpx.MockTransport(handler),
            trust_env=False,
        )
        try:
            chat = await client.chat([{"role": "user", "content": "[1] hi"}], max_tokens=10)
            transcript = await client.transcribe("chunk.mp3", b"fake-mp3")
            return chat, transcript
        finally:
            await client.aclose()

    chat, transcript = asyncio.run(run())
    assert chat == "[1] سلام"
    assert transcript["segments"][0]["start"] == 0.0
    assert [item[1] for item in seen] == [
        "http://127.0.0.1:11434/v1/chat/completions",
        "https://stt.test/v1/audio/transcriptions",
    ]
    assert seen[0][2] == "Bearer translate-key"
    assert seen[1][2] == "Bearer stt-key"


def test_loopback_roles_need_no_key_and_hosted_roles_name_their_key_setting(tmp_path):
    loopback = make_settings(
        tmp_path,
        api_key="",
        base_url="https://shared.test/v1",
        translate_base_url="http://127.0.0.1:11434/v1",
        stt_base_url="http://localhost:8000/v1",
        translate_model="translate-model",
        stt_model="stt-model",
    )
    hosted = make_settings(
        tmp_path,
        api_key="",
        base_url="https://shared.test/v1",
        translate_model="translate-model",
        stt_model="stt-model",
    )

    async def run():
        client = ProviderClient(loopback)
        try:
            assert client._endpoint("translate") == "http://127.0.0.1:11434/v1"
            assert client._endpoint("stt") == "http://localhost:8000/v1"
            assert client._headers("translate") == {}
            assert client._headers("stt") == {}
        finally:
            await client.aclose()

        hosted_client = ProviderClient(hosted)
        try:
            with pytest.raises(ProviderError) as translate_exc:
                hosted_client._headers("translate")
            with pytest.raises(ProviderError) as stt_exc:
                hosted_client._headers("stt")
            return translate_exc.value, stt_exc.value
        finally:
            await hosted_client.aclose()

    translate_exc, stt_exc = asyncio.run(run())
    assert (translate_exc.status_code, translate_exc.code) == (503, "not_configured")
    assert "TRANSLATE_API_KEY" in translate_exc.message
    assert (stt_exc.status_code, stt_exc.code) == (503, "not_configured")
    assert "STT_API_KEY" in stt_exc.message


def test_cache_matches_transcripts_and_chunks_by_model(tmp_path):
    store = CacheStore(tmp_path / "cache")
    video_id = "dQw4w9WgXcQ"
    cues = [{"id": 1, "start": 0.0, "end": 1.0, "text": "hello"}]
    assert store.save_transcript(
        video_id,
        cues,
        duration=1.0,
        language="english",
        model="model-a",
    ) is None
    assert store.load_transcript(video_id, model="model-a") == cues
    assert store.load_transcript(video_id, model="model-b") is None
    assert store.load_transcript(video_id) == cues

    legacy_video = "abc12345678"
    assert store.save_transcript(legacy_video, cues) is None
    assert store.load_transcript(legacy_video, model="model-b") == cues

    result = {
        "language": "english",
        "segments": [{"start": 0.0, "end": 1.0, "text": "hello"}],
    }
    assert (
        store.save_transcript_chunk(
            video_id,
            600,
            0,
            result,
            offset=0.0,
            chunk_dur=600.0,
            model="model-a",
        )
        is None
    )
    loaded_a = store.load_transcript_chunk(
        video_id,
        600,
        0,
        offset=0.0,
        chunk_dur=600.0,
        model="model-a",
    )
    assert loaded_a is not None and loaded_a["result"] == result
    assert (
        store.load_transcript_chunk(
            video_id,
            600,
            0,
            offset=0.0,
            chunk_dur=600.0,
            model="model-b",
        )
        is None
    )
    assert (
        store.load_transcript_chunk(video_id, 600, 0, offset=0.0, chunk_dur=600.0) is not None
    )
    assert (
        store.save_transcript_chunk(
            legacy_video,
            600,
            0,
            result,
            offset=0.0,
            chunk_dur=600.0,
        )
        is None
    )
    assert (
        store.load_transcript_chunk(
            legacy_video,
            600,
            0,
            offset=0.0,
            chunk_dur=600.0,
            model="model-b",
        )
        is not None
    )
