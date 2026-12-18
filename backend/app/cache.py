"""Tiny disk cache: translations keyed by (video_id, target_lang) + generated transcripts/chunks."""

from __future__ import annotations

import errno
import json
import os
import re
import tempfile
from pathlib import Path
from typing import Any

from .errors import normalize_code, warning_message

_SAFE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")

# Bumped when the translation pipeline/prompt changes in a way that makes old
# translations unsuitable (e.g. Stage 3 ASR cleanup and Persian readability, and
# Stage A1 explicit per-cue ok/failed cache status).
TRANSLATION_CACHE_VERSION = 3


def _safe(part: str) -> str:
    if not _SAFE.fullmatch(part):
        raise ValueError(f"Unsafe cache key part: {part!r}")
    return part


def classify_cache_error(exc: BaseException) -> str:
    """Map a cache write failure to the stable user-facing warning code."""
    err_no = getattr(exc, "errno", None)
    win_error = getattr(exc, "winerror", None)
    if err_no == errno.ENOSPC or win_error in (39, 112):
        return "disk_full"
    return "cache_write_failed"


def _warning_for(exc: BaseException) -> dict:
    code = normalize_code(classify_cache_error(exc), "cache_write_failed")
    return {"code": code, "message": warning_message(code, "en")}


class CacheStore:
    def __init__(self, root: Path):
        self.root = Path(root)
        self.translations_dir = self.root / "translations"
        self.generated_dir = self.root / "generated"
        self.chunks_dir = self.root / "generated_chunks"

    # ------------------------------------------------------------------ files

    def _atomic_write(self, path: Path, payload: Any) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(prefix=path.name + ".", suffix=".tmp", dir=path.parent)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(payload, handle, ensure_ascii=False, indent=1)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp_name, path)
        except BaseException:
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
            raise

    def _read_json(self, path: Path) -> Any | None:
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None

    def _try_write(self, path: Path, payload: Any) -> dict | None:
        """Write best-effort; cache failures become warnings and never break a request."""
        try:
            self._atomic_write(path, payload)
        except OSError as exc:
            return _warning_for(exc)
        return None

    # ----------------------------------------------------- translations cache

    def translation_path(self, video_id: str, target_lang: str) -> Path:
        return self.translations_dir / f"{_safe(video_id)}__{_safe(target_lang)}.json"

    def load_translations(self, video_id: str, target_lang: str) -> dict[str, dict]:
        data = self._read_json(self.translation_path(video_id, target_lang))
        if (
            isinstance(data, dict)
            and data.get("version") == TRANSLATION_CACHE_VERSION
            and isinstance(data.get("cues"), dict)
        ):
            return dict(data["cues"])
        return {}

    def save_translations(self, video_id: str, target_lang: str, cues: dict[str, dict]) -> dict | None:
        def sort_key(item: tuple[str, dict]) -> tuple[int, str]:
            try:
                return (int(item[0]), item[0])
            except ValueError:
                return (10**9, item[0])

        payload = {
            "version": TRANSLATION_CACHE_VERSION,
            "video_id": video_id,
            "target_lang": target_lang,
            "cues": dict(sorted(cues.items(), key=sort_key)),
        }
        return self._try_write(self.translation_path(video_id, target_lang), payload)

    def _clear_json_dir(self, directory: Path) -> int:
        """Delete *.json cache files in one cache directory, ignoring missing files."""
        removed = 0
        try:
            paths = sorted(directory.glob("*.json"))
        except OSError:
            return 0
        for path in paths:
            try:
                path.unlink()
            except OSError:
                continue
            removed += 1
        return removed

    def clear_all_translations(self) -> int:
        return self._clear_json_dir(self.translations_dir)

    def clear_all_transcripts(self) -> int:
        return self._clear_json_dir(self.generated_dir)

    def clear_all_chunks(self) -> int:
        return self._clear_json_dir(self.chunks_dir)

    def clear_all(self) -> dict[str, int]:
        """Clear every backend cache scope and report per-scope deleted file counts."""
        return {
            "translations": self.clear_all_translations(),
            "transcripts": self.clear_all_transcripts(),
            "chunks": self.clear_all_chunks(),
        }

    def clear_translations(self, video_id: str, target_lang: str | None = None) -> int:
        """Delete cached translations for one video (optionally one target language)."""
        if target_lang:
            path = self.translation_path(video_id, target_lang)
            try:
                path.unlink()
            except FileNotFoundError:
                return 0
            except OSError:
                return 0
            return 1
        safe_video = _safe(video_id)
        removed = 0
        for path in self.translations_dir.glob(f"{safe_video}__*.json"):
            try:
                path.unlink()
            except OSError:
                continue
            removed += 1
        return removed

    # --------------------------------------------------- generated transcripts

    def transcript_path(self, video_id: str) -> Path:
        return self.generated_dir / f"{_safe(video_id)}.json"

    def load_transcript(self, video_id: str, *, model: str | None = None) -> list[dict] | None:
        data = self._read_json(self.transcript_path(video_id))
        if not isinstance(data, dict) or not isinstance(data.get("cues"), list) or not data["cues"]:
            return None
        saved_model = str(data.get("model") or "")
        if model and saved_model and saved_model != model:
            return None
        cues: list[dict] = []
        for index, raw in enumerate(data["cues"], start=1):
            if not isinstance(raw, dict):
                continue
            text = str(raw.get("text") or "").strip()
            if not text:
                continue
            try:
                start = max(0.0, float(raw.get("start", 0)))
                end = max(start + 0.2, float(raw.get("end", start + 2)))
            except (TypeError, ValueError):
                continue
            cues.append({"id": len(cues) + 1, "start": round(start, 3), "end": round(end, 3), "text": text})
        return cues or None

    def save_transcript(
        self,
        video_id: str,
        cues: list[dict],
        *,
        duration: float | None = None,
        language: str | None = None,
        model: str | None = None,
    ) -> dict | None:
        payload = {
            "video_id": video_id,
            "language": language,
            "duration": duration,
            "model": model,
            "cues": cues,
        }
        return self._try_write(self.transcript_path(video_id), payload)

    # ------------------------------------------------ resumable STT chunk cache

    def chunk_path(self, video_id: str, chunk_seconds: int, index: int) -> Path:
        return self.chunks_dir / f"{_safe(video_id)}__{int(chunk_seconds)}__{int(index):04d}.json"

    def load_transcript_chunk(
        self,
        video_id: str,
        chunk_seconds: int,
        index: int,
        *,
        offset: float | None = None,
        chunk_dur: float | None = None,
        model: str | None = None,
    ) -> dict | None:
        data = self._read_json(self.chunk_path(video_id, chunk_seconds, index))
        if not isinstance(data, dict) or not isinstance(data.get("result"), dict):
            return None
        saved_model = str(data.get("model") or "")
        if model and saved_model and saved_model != model:
            return None
        try:
            saved_offset = float(data.get("offset", 0.0))
            saved_dur = float(data.get("chunk_dur", 0.0))
        except (TypeError, ValueError):
            return None
        if offset is not None and abs(saved_offset - float(offset)) > 0.05:
            return None
        if chunk_dur is not None and abs(saved_dur - float(chunk_dur)) > 0.5:
            return None
        return data

    def save_transcript_chunk(
        self,
        video_id: str,
        chunk_seconds: int,
        index: int,
        result: dict,
        *,
        offset: float,
        chunk_dur: float,
        model: str | None = None,
    ) -> dict | None:
        payload = {
            "video_id": video_id,
            "chunk_seconds": int(chunk_seconds),
            "index": int(index),
            "offset": float(offset),
            "chunk_dur": float(chunk_dur),
            "model": model,
            "result": result,
        }
        return self._try_write(self.chunk_path(video_id, chunk_seconds, index), payload)
