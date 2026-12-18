"""Fallback pipeline: download audio → transcribe (chunked STT) → translate with the shared cache."""

from __future__ import annotations

import logging

from .cache import CacheStore
from .config import Settings
from .errors import message as catalog_message, normalize_code
from .provider import ProviderClient, ProviderError
from .security import redact_text
from .translate import TranslationError, language_name, translate_cues
from .youtube import CaptionsError, FallbackError, transcribe_video

logger = logging.getLogger("ytst.fallback")


def _clamp(value: float) -> int:
    return int(max(0, min(100, round(value))))


async def run_generation_job(settings: Settings, store: CacheStore, job: dict) -> None:
    """Run a generation job, mutating the job dict as progress advances."""

    def update(*, status: str | None = None, stage: str | None = None, progress: int | None = None, message: str | None = None, **extra: object) -> None:
        if status is not None:
            job["status"] = status
        if stage is not None:
            job["stage"] = stage
        if progress is not None:
            job["progress"] = _clamp(progress)
        if message is not None:
            job["message"] = message
        job.update(extra)

    video_id: str = job["video_id"]
    target_lang: str = job["target_lang"]
    warnings: list[dict] = []

    def add_warning(item: dict | None) -> None:
        if not item:
            return
        code = item.get("code")
        if any(existing.get("code") == code for existing in warnings):
            return
        warnings.append(item)

    try:
        update(status="downloading", stage="preparing", progress=1, message="Preparing subtitle generation...")
        stt_model_key = settings.whisper_model or settings.stt_model
        transcript = store.load_transcript(video_id, model=stt_model_key)

        async with ProviderClient(settings) as client:
            if transcript is None:
                update(status="downloading", stage="downloading", progress=3, message="Downloading audio from YouTube...")

                def on_download(fraction: float) -> None:
                    update(
                        status="downloading",
                        stage="downloading",
                        progress=_clamp(3 + 29 * fraction),
                        message=f"Downloading audio from YouTube... {int(fraction * 100)}%",
                    )

                def on_model_status(message: str) -> None:
                    update(
                        status="downloading",
                        stage="model",
                        progress=max(int(job.get("progress") or 0), 34),
                        message=message,
                    )

                def on_chunks(count: int) -> None:
                    update(
                        status="transcribing",
                        stage="transcribing",
                        progress=34,
                        message=f"Transcribing audio (0/{count} chunks)...",
                    )

                def on_transcribe(done: int, total: int) -> None:
                    if done < total:
                        update(
                            status="transcribing",
                            stage="transcribing",
                            progress=_clamp(34 + 40 * done / max(1, total)),
                            message=f"Transcribing audio ({done}/{total} chunks)...",
                        )
                    else:
                        update(
                            status="transcribing",
                            stage="transcribing",
                            progress=74,
                            message="Transcription complete. Preparing translation...",
                        )

                if job.get("confirm_long"):
                    transcript, meta = await transcribe_video(
                        settings,
                        video_id,
                        client,
                        on_download=on_download,
                        on_chunks=on_chunks,
                        on_transcribe=on_transcribe,
                        on_status=on_model_status,
                        confirm_long=True,
                    )
                else:
                    transcript, meta = await transcribe_video(
                        settings,
                        video_id,
                        client,
                        on_download=on_download,
                        on_chunks=on_chunks,
                        on_transcribe=on_transcribe,
                        on_status=on_model_status,
                    )
                for warning in (meta or {}).get("warnings") or []:
                    add_warning(warning)
                add_warning(
                    store.save_transcript(
                        video_id,
                        transcript,
                        duration=meta.get("duration"),
                        language=meta.get("language"),
                        model=stt_model_key,
                    )
                )
            else:
                update(
                    status="translating",
                    stage="translating",
                    progress=75,
                    message=f"Using saved transcript. Translating into {language_name(target_lang)}...",
                )

            def on_translate(done: int, total: int) -> None:
                update(
                    status="translating",
                    stage="translating",
                    progress=_clamp(76 + 23 * done / max(1, total)),
                    message=f"Translating subtitles ({done}/{total} cues)...",
                )

            update(
                status="translating",
                stage="translating",
                progress=max(int(job.get("progress") or 0), 76),
                message=f"Translating subtitles into {language_name(target_lang)}...",
            )
            await translate_cues(
                settings,
                store,
                video_id,
                target_lang,
                transcript,
                client=client,
                progress=on_translate,
                fallback=True,
                warnings=warnings,
            )

        if warnings:
            job["warnings"] = warnings
        # Cues live in the transcript/translation stores; status payloads stay metadata-only.
        update(status="done", stage="done", progress=100, message="Subtitles ready.", error=None)
    except (ProviderError, TranslationError, FallbackError, CaptionsError) as exc:
        code = normalize_code(getattr(exc, "code", "internal_error"))
        safe_message = redact_text(exc.message)
        logger.warning("Subtitle generation failed for %s (%s)", video_id, code)
        job["status"] = "error"
        job["message"] = safe_message
        job["error"] = {"code": code, "message": safe_message}
        if warnings:
            job["warnings"] = warnings
        if code == "quota_exceeded" and getattr(exc, "status_code", None) == 429:
            retry_after = getattr(exc, "retry_after", None)
            job["retry_after"] = float(retry_after) if retry_after is not None else 1.0
    except Exception as exc:  # keep the job API predictable; never leak secrets or raw headers
        logger.exception("Unexpected subtitle generation failure for %s", video_id)
        message = catalog_message("internal_error", "en")
        job["status"] = "error"
        job["message"] = message
        job["error"] = {"code": "internal_error", "message": message}
        job["_debug"] = type(exc).__name__
