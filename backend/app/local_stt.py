"""Optional local faster-whisper speech-to-text backend.

The project never downloads models by default. ``WHISPER_MODEL`` may point at a
local CTranslate2/faster-whisper folder or name a model that is already in the
Hugging Face cache. A name is downloaded only when ``ALLOW_MODEL_DOWNLOAD=true``;
the caller announces the model name and approximate size before that happens.
"""

from __future__ import annotations

import logging
import threading
from pathlib import Path
from typing import Callable

from .config import BACKEND_DIR, Settings
from .errors import message as catalog_message

logger = logging.getLogger("ytst.local_stt")

_models: dict[tuple[str, str, str], object] = {}
_model_lock = threading.Lock()


class LocalModelError(Exception):
    """Local STT failure with a stable catalogue code."""

    def __init__(self, status_code: int, code: str, message: str):
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message


def _candidate_paths(value: str) -> list[Path]:
    path = Path(value).expanduser()
    candidates = [path]
    if not path.is_absolute():
        candidates.append(BACKEND_DIR / path)
    return candidates


def _looks_like_path(value: str) -> bool:
    # A Hugging Face repo id such as "org/model" is a model name, not a local path.
    if "\\" in value or value.startswith((".", "~", "/")):
        return True
    try:
        return Path(value).is_absolute()
    except (OSError, ValueError):
        return False


def _repo_id(name: str) -> str:
    """Use faster-whisper's own name→repository mapping when it is installed."""
    try:
        from faster_whisper.utils import _MODELS  # type: ignore[attr-defined]

        return str(_MODELS.get(name, name))
    except Exception:
        return name


def cached_model_dir(name: str) -> str | None:
    """Return a cached faster-whisper snapshot without downloading anything."""
    try:
        from huggingface_hub import try_to_load_from_cache

        cached = try_to_load_from_cache(_repo_id(name), "model.bin")
        if isinstance(cached, str):
            path = Path(cached)
            if path.is_file():
                return str(path.parent)
    except Exception:
        return None
    return None


def _resolve(settings: Settings) -> tuple[str, str]:
    """Resolve WHISPER_MODEL to (reference, kind) with kind in path/cache/name.

    Raises ``LocalModelError`` when a path is missing or a model name would
    require a download while downloads are disabled.
    """
    value = str(settings.whisper_model or "").strip()
    if not value:
        raise LocalModelError(503, "model_download_disabled", catalog_message("model_download_disabled", "en"))
    for candidate in _candidate_paths(value):
        try:
            if candidate.exists():
                return str(candidate.resolve()), "path"
        except OSError:
            continue
    if _looks_like_path(value):
        raise LocalModelError(503, "model_download_disabled", catalog_message("model_download_disabled", "en"))
    cached = cached_model_dir(value)
    if cached:
        return cached, "cache"
    if not settings.allow_model_download:
        raise LocalModelError(503, "model_download_disabled", catalog_message("model_download_disabled", "en"))
    return value, "name"


def resolve_model(settings: Settings) -> tuple[str, bool]:
    """Resolve ``WHISPER_MODEL`` to (reference, is_local_path)."""
    reference, kind = _resolve(settings)
    return reference, kind != "name"


def estimate_model_size_mb(settings: Settings, name: str) -> int | None:
    """Best-effort download size for the job status; never downloads the model."""
    if settings.whisper_model_approx_mb > 0:
        return int(settings.whisper_model_approx_mb)
    try:
        from huggingface_hub import HfApi

        info = HfApi().model_info(_repo_id(name), files_metadata=True)
        sizes = [int(getattr(item, "size", 0) or 0) for item in (info.siblings or [])]
        total = sum(size for size in sizes if size > 0)
        if total > 0:
            return max(1, round(total / 1_000_000))
    except Exception as exc:  # network/auth/version differences are non-fatal
        logger.info("Could not estimate model size for %s (%s)", name, type(exc).__name__)
    return None


def _announce_model(
    settings: Settings,
    reference: str,
    kind: str,
    on_status: Callable[[str], None] | None,
) -> None:
    if on_status is None:
        return
    if kind == "path":
        on_status(f"Loading local speech model from {Path(reference).name}...")
        return
    if kind == "cache":
        name = str(settings.whisper_model or "").strip()
        on_status(f"Using cached local speech model '{name}'...")
        return
    size_mb = estimate_model_size_mb(settings, reference)
    size_text = f"~{size_mb} MB" if size_mb else "approximate size unavailable"
    on_status(f"Downloading WHISPER_MODEL '{reference}' from Hugging Face ({size_text})...")


def prepare_local_model(settings: Settings, on_status: Callable[[str], None] | None = None) -> str:
    """Validate/resolve the local model and announce how it will be loaded.

    This never downloads or loads the model itself; ``load_model`` does that and
    announces the same model name/size immediately before a real download.
    """
    reference, kind = _resolve(settings)
    _announce_model(settings, reference, kind, on_status)
    return reference


def load_model(settings: Settings, on_status: Callable[[str], None] | None = None):
    """Load and cache the faster-whisper model. Imports are intentionally lazy."""
    reference, kind = _resolve(settings)
    device = settings.whisper_device or "auto"
    compute_type = settings.whisper_compute_type or "default"
    key = (reference, device, compute_type)
    with _model_lock:
        model = _models.get(key)
        if model is not None:
            return model
        try:
            from faster_whisper import WhisperModel
        except ImportError:
            raise LocalModelError(
                503,
                "local_stt_unavailable",
                catalog_message("local_stt_unavailable", "en"),
            ) from None

        # Status is announced only when a real load/download is about to start.
        _announce_model(settings, reference, kind, on_status)
        kwargs = {
            "device": device,
            "compute_type": compute_type,
            "local_files_only": not settings.allow_model_download,
        }
        try:
            model = WhisperModel(reference, **kwargs)
        except TypeError:
            # Older faster-whisper releases do not expose local_files_only.
            kwargs.pop("local_files_only", None)
            model = WhisperModel(reference, **kwargs)
        _models[key] = model
    return model


def transcribe_local(
    settings: Settings,
    audio_path: Path,
    on_status: Callable[[str], None] | None = None,
) -> dict:
    """Transcribe one audio chunk and return the same shape as the HTTP STT client."""
    model = load_model(settings, on_status)
    segments, info = model.transcribe(str(audio_path), beam_size=5, vad_filter=True)
    items: list[dict] = []
    texts: list[str] = []
    for segment in segments:
        text = " ".join(str(getattr(segment, "text", "") or "").split())
        if not text:
            continue
        try:
            start = float(segment.start)
            end = float(segment.end)
        except (TypeError, ValueError):
            continue
        items.append({"start": start, "end": end, "text": text})
        texts.append(text)
    return {
        "text": " ".join(texts),
        "segments": items,
        "language": getattr(info, "language", None),
    }


def inspect_local_model(settings: Settings) -> dict:
    """Report local model presence without loading or downloading it."""
    try:
        reference, kind = _resolve(settings)
    except LocalModelError as exc:
        return {
            "present": False,
            "path": None,
            "source": "unavailable",
            "detail": exc.message,
            "error_code": exc.code,
        }

    if kind in ("cache", "path"):
        path = Path(reference)
        if kind == "cache":
            present = (path / "model.bin").is_file()
            detail = (
                "model found in the local Hugging Face cache"
                if present
                else "cached model folder is incomplete (model.bin missing)"
            )
        elif path.is_dir():
            present = (path / "model.bin").is_file()
            detail = (
                "model folder found"
                if present
                else "folder exists but model.bin is missing (not a faster-whisper CTranslate2 folder)"
            )
        else:
            present = False
            detail = "model path exists but is not a folder (WHISPER_MODEL must point at a model folder)"
        return {
            "present": present,
            "path": str(path),
            "source": kind,
            "detail": detail,
            "error_code": None,
        }

    # kind == "name": downloads are explicitly enabled, but nothing was downloaded.
    return {
        "present": False,
        "path": None,
        "source": "name",
        "detail": (
            "model name is not in the local Hugging Face cache; check_model.py will not "
            "download it. Set ALLOW_MODEL_DOWNLOAD=true and run a generation once, or "
            "pre-download the model and point WHISPER_MODEL at that folder."
        ),
        "error_code": None,
    }
