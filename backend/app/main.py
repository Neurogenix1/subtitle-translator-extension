"""FastAPI app for YouTube Subtitle Translator (local, personal use)."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import logging
import re
import time
import tomllib
import uuid
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, field_validator, model_validator

from .cache import CacheStore
from .config import Settings, YOUTUBE_ORIGIN, get_settings
from .errors import message as catalog_message, normalize_code
from .fallback import run_generation_job
from .provider import ProviderClient, ProviderError
from .security import (
    PairingAuthMiddleware,
    PairingTokenStore,
    RequestSizeLimitMiddleware,
    SlidingWindowRateLimiter,
    collect_secrets,
    cookie_safety_warnings,
    install_log_redaction,
    redact_text,
)
from .translate import TranslationError, translate_cues, translation_idempotency_key
from .youtube import CaptionsError, FallbackError, fetch_captions

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
logger = logging.getLogger("ytst.api")

_VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,32}$")
_LANG_RE = re.compile(r"^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$")
_LANG_HINT_RE = re.compile(r"^[A-Za-z0-9_-]{2,20}$")


def _validate_video_id(value: str) -> str:
    value = value.strip()
    if not _VIDEO_ID_RE.fullmatch(value):
        raise ValueError("video_id must contain only letters, digits, '_' or '-' (max 32 chars)")
    return value


def _normalize_lang(value: str) -> str:
    value = value.strip().replace("_", "-").lower()
    if not _LANG_RE.fullmatch(value):
        raise ValueError("target_lang must be a language code like 'fa' or 'zh-cn'")
    return value


class CueIn(BaseModel):
    id: int = Field(ge=1, le=1_000_000)
    start: float = Field(ge=0, le=10_000_000, allow_inf_nan=False)
    end: float = Field(ge=0, le=10_000_000, allow_inf_nan=False)
    text: str = Field(max_length=5000)


class TranslateCuesRequest(BaseModel):
    video_id: str
    target_lang: str = "fa"
    cues: list[CueIn] = Field(default_factory=list, max_length=2000)

    _check_video = field_validator("video_id")(_validate_video_id)
    _check_lang = field_validator("target_lang")(_normalize_lang)

    @model_validator(mode="after")
    def _unique_ids(self) -> "TranslateCuesRequest":
        ids = [cue.id for cue in self.cues]
        if len(set(ids)) != len(ids):
            raise ValueError("cue ids must be unique within a request")
        return self


class CaptionsRequest(BaseModel):
    video_id: str
    lang: str | None = None

    _check_video = field_validator("video_id")(_validate_video_id)

    @field_validator("lang")
    @classmethod
    def _check_lang(cls, value: str | None) -> str | None:
        if value is None or not value.strip():
            return None
        value = value.strip()
        if not _LANG_HINT_RE.fullmatch(value):
            raise ValueError("lang must be a language code like 'en' or 'pt-BR'")
        return value


class GenerateSubtitlesRequest(BaseModel):
    video_id: str
    target_lang: str = "fa"
    confirm_long: bool = False
    duration_seconds: float | None = Field(default=None, ge=0, le=10_000_000, allow_inf_nan=False)

    _check_video = field_validator("video_id")(_validate_video_id)
    _check_lang = field_validator("target_lang")(_normalize_lang)


def _http_error(status_code: int, code: str, message: str, headers: dict[str, str] | None = None) -> HTTPException:
    safe_message = redact_text(message)
    if headers is None:
        return HTTPException(status_code=status_code, detail={"code": code, "message": safe_message})
    return HTTPException(status_code=status_code, detail={"code": code, "message": safe_message}, headers=headers)


_PYPROJECT_PATH = Path(__file__).resolve().parent.parent / "pyproject.toml"
with _PYPROJECT_PATH.open("rb") as _pyproject_file:
    APP_VERSION = str(tomllib.load(_pyproject_file)["project"]["version"])

# Job status entries stay metadata-only; generated cues are read from the
# transcript/translation stores via /generated-subtitles/{video_id}.
JOB_TTL_SECONDS = 3600
MAX_JOBS = 100
STATUS_POLL_RATE_MULTIPLIER = 4
_TERMINAL_JOB_STATUSES = frozenset({"done", "error", "cancelled"})
_JOB_PUBLIC_FIELDS = (
    "job_id",
    "video_id",
    "target_lang",
    "status",
    "stage",
    "progress",
    "message",
    "warnings",
    "error",
    "retry_after",
)


def _job_view(job: dict) -> dict:
    """Return only the stable metadata fields allowed in status responses."""
    return {key: job[key] for key in _JOB_PUBLIC_FIELDS if key in job}


def _prune_jobs(
    jobs: dict[str, dict],
    active: dict[str, str] | None = None,
    *,
    now: float | None = None,
    ttl_seconds: int = JOB_TTL_SECONDS,
    max_jobs: int = MAX_JOBS,
) -> int:
    """Evict expired/oldest terminal jobs and drop dangling active-job links."""
    current_time = time.time() if now is None else float(now)
    removed = 0

    def is_terminal(job: dict) -> bool:
        return str(job.get("status") or "") in _TERMINAL_JOB_STATUSES

    # TTL: terminal jobs older than the retention window are discarded.
    for job_id, job in list(jobs.items()):
        if not is_terminal(job):
            continue
        finished = job.get("_finished_at")
        if not isinstance(finished, (int, float)):
            finished = current_time
        if current_time - float(finished) >= ttl_seconds:
            jobs.pop(job_id, None)
            removed += 1

    # Max-size: evict the oldest terminal jobs first; active jobs are kept.
    if len(jobs) > max_jobs:
        terminal: list[tuple[float, int, str]] = []
        for index, (job_id, job) in enumerate(jobs.items()):
            if not is_terminal(job):
                continue
            finished = job.get("_finished_at")
            score = float(finished) if isinstance(finished, (int, float)) else 0.0
            terminal.append((score, index, job_id))
        terminal.sort()
        overflow = len(jobs) - max_jobs
        for _score, _index, job_id in terminal:
            if overflow <= 0:
                break
            jobs.pop(job_id, None)
            removed += 1
            overflow -= 1

    if active is not None:
        for key, job_id in list(active.items()):
            if job_id not in jobs:
                active.pop(key, None)
    return removed


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or get_settings()
    store = CacheStore(settings.cache_dir)
    collect_secrets(settings)
    install_log_redaction()
    token_store = PairingTokenStore(settings.pairing_token_file)
    rate_limiter = SlidingWindowRateLimiter(
        settings.rate_limit_requests,
        settings.rate_limit_window_seconds,
    )
    poll_rate_limiter = SlidingWindowRateLimiter(
        settings.rate_limit_requests * STATUS_POLL_RATE_MULTIPLIER,
        settings.rate_limit_window_seconds,
    )

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        token_store.get()
        for warning in cookie_safety_warnings(settings):
            logger.warning("Cookie safety: %s", warning)
        yield

    app = FastAPI(
        title="YouTube Subtitle Translator",
        version=APP_VERSION,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        lifespan=lifespan,
    )

    @app.exception_handler(RequestValidationError)
    async def _validation_handler(_request: Request, _exc: RequestValidationError) -> JSONResponse:
        return JSONResponse(
            status_code=422,
            content={"detail": {"code": "invalid_request", "message": catalog_message("invalid_request", "en")}},
        )

    # Starlette wraps middleware in reverse add order: CORS is outermost so its
    # headers are present on auth/rate-limit/size error responses and preflights
    # are answered before authentication.
    app.add_middleware(RequestSizeLimitMiddleware, max_bytes=settings.max_request_bytes)
    app.add_middleware(
        PairingAuthMiddleware,
        token_store=token_store,
        limiter=rate_limiter,
        poll_limiter=poll_rate_limiter,
    )
    app.add_middleware(
        CORSMiddleware,
        allow_origins=[settings.extension_origin, YOUTUBE_ORIGIN],
        allow_credentials=False,
        allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
        allow_headers=["Authorization", "Content-Type"],
        expose_headers=["Retry-After"],
    )
    app.state.settings = settings
    app.state.store = store
    app.state.jobs = {}
    app.state.active_jobs = {}
    app.state.tasks = set()
    app.state.translate_inflight = {}
    app.state.token_store = token_store
    app.state.rate_limiter = rate_limiter
    app.state.poll_rate_limiter = poll_rate_limiter

    @app.get("/health")
    async def health() -> dict:
        # Public liveness probe: must not reveal configuration, models or keys.
        return {"ok": True}

    @app.get("/status")
    async def status() -> dict:
        # Detailed readiness for the paired extension only (auth runs in middleware).
        return {
            "ok": True,
            "has_api_key": settings.has_key,
            "translate_model": settings.translate_model or None,
            "stt_model": settings.whisper_model or settings.stt_model or None,
            "stt_backend": "local" if settings.whisper_model else "remote",
            "ready": settings.provider_ready,
        }

    @app.get("/config")
    async def config_endpoint() -> dict:
        return {
            "app_version": APP_VERSION,
            "max_video_minutes": settings.max_video_minutes,
        }

    @app.post("/translate-cues")
    async def translate_cues_endpoint(req: TranslateCuesRequest) -> dict:
        if not req.cues:
            return {
                "video_id": req.video_id,
                "target_lang": req.target_lang,
                "cues": [],
                "cached": True,
                "failed_cue_ids": [],
                "warnings": [],
            }
        cues = [cue.model_dump() for cue in req.cues]
        idempotency_key = translation_idempotency_key(req.video_id, req.target_lang, cues)
        inflight: dict[str, asyncio.Task] = app.state.translate_inflight
        task = inflight.get(idempotency_key)
        if task is None:

            async def _translate_request() -> dict:
                warnings: list[dict] = []
                async with ProviderClient(settings) as client:
                    translated, cached = await translate_cues(
                        settings,
                        store,
                        req.video_id,
                        req.target_lang,
                        cues,
                        client=client,
                        fallback=True,
                        warnings=warnings,
                    )
                failed_cue_ids = sorted(
                    int(cue["id"])
                    for cue in translated
                    if cue.get("status") == "failed"
                )
                return {
                    "video_id": req.video_id,
                    "target_lang": req.target_lang,
                    "cues": translated,
                    "cached": cached,
                    "failed_cue_ids": failed_cue_ids,
                    "warnings": warnings,
                }

            task = asyncio.create_task(_translate_request())
            inflight[idempotency_key] = task

            def _cleanup(done: asyncio.Task, key: str = idempotency_key, current: asyncio.Task = task) -> None:
                if inflight.get(key) is current:
                    inflight.pop(key, None)
                if not done.cancelled():
                    done.exception()

            task.add_done_callback(_cleanup)

        try:
            return await asyncio.shield(task)
        except (ProviderError, TranslationError) as exc:
            code = normalize_code(exc.code)
            logger.warning("translate-cues failed for %s (%s)", req.video_id, code)
            headers: dict[str, str] | None = None
            if code == "quota_exceeded" and getattr(exc, "status_code", None) == 429:
                retry_after = getattr(exc, "retry_after", None)
                seconds = max(1, int(round(float(retry_after)))) if retry_after is not None else 1
                headers = {"Retry-After": str(seconds)}
            raise _http_error(exc.status_code, code, exc.message, headers) from None

    @app.post("/captions")
    async def captions_endpoint(req: CaptionsRequest) -> dict:
        try:
            result = await fetch_captions(settings, req.video_id, req.lang)
        except CaptionsError as exc:
            raise _http_error(exc.status_code, normalize_code(exc.code), exc.message) from None
        return result

    @app.post("/cache/clear")
    async def clear_cache_endpoint() -> dict:
        cleared = store.clear_all()
        total = sum(cleared.values())
        logger.info(
            "Cleared backend cache: %d translation(s), %d transcript(s), %d chunk(s)",
            cleared["translations"],
            cleared["transcripts"],
            cleared["chunks"],
        )
        return {"ok": True, "scope": "backend", "cleared": cleared, "total": total}

    @app.delete("/cache/translations/{video_id}")
    async def clear_translation_cache_endpoint(video_id: str, target_lang: str | None = None) -> dict:
        try:
            video_id = _validate_video_id(video_id)
        except ValueError as exc:
            raise _http_error(422, "invalid_video_id", str(exc)) from None
        lang: str | None = None
        if target_lang is not None and target_lang.strip():
            try:
                lang = _normalize_lang(target_lang)
            except ValueError as exc:
                raise _http_error(422, "invalid_request", str(exc)) from None
        removed = store.clear_translations(video_id, lang)
        logger.info("Cleared %d translation cache file(s) for %s (%s)", removed, video_id, lang or "all")
        return {"video_id": video_id, "target_lang": lang, "removed": removed}

    @app.get("/generated-subtitles/{video_id}")
    async def generated_subtitles_endpoint(video_id: str) -> dict:
        try:
            video_id = _validate_video_id(video_id)
        except ValueError as exc:
            raise _http_error(422, "invalid_video_id", str(exc)) from None
        cues = store.load_transcript(video_id)
        if not cues:
            raise _http_error(404, "not_generated", "No generated subtitles exist for this video yet.")
        return {"video_id": video_id, "cues": cues}

    @app.post("/generate-subtitles")
    async def generate_subtitles_endpoint(req: GenerateSubtitlesRequest, request: Request) -> JSONResponse:
        jobs: dict[str, dict] = request.app.state.jobs
        active: dict[str, str] = request.app.state.active_jobs
        tasks: set[asyncio.Task] = request.app.state.tasks
        limit_seconds = max(1, int(settings.max_video_minutes)) * 60
        if req.duration_seconds is not None and req.duration_seconds > limit_seconds and not req.confirm_long:
            raise _http_error(422, "video_too_long", catalog_message("video_too_long", "en"))
        # Leave room for the new job so completed jobs are evicted before rejecting.
        _prune_jobs(jobs, active, max_jobs=MAX_JOBS - 1)
        key = f"{req.video_id}:{req.target_lang}"
        existing_id = active.get(key)
        if existing_id and existing_id in jobs:
            job = jobs[existing_id]
            return JSONResponse(status_code=202, content={"job_id": existing_id, "status": job["status"]})
        if len(jobs) >= MAX_JOBS:
            raise _http_error(
                429,
                "rate_limited",
                catalog_message("rate_limited", "en"),
                {"Retry-After": "5"},
            )

        job_id = uuid.uuid4().hex[:12]
        job = {
            "job_id": job_id,
            "video_id": req.video_id,
            "target_lang": req.target_lang,
            "status": "queued",
            "stage": "queued",
            "progress": 0,
            "message": "Queued...",
            "confirm_long": bool(req.confirm_long),
        }
        jobs[job_id] = job
        active[key] = job_id
        task = asyncio.create_task(run_generation_job(settings, store, job))
        tasks.add(task)

        def _cleanup(done_task: asyncio.Task, key: str = key, job_id: str = job_id) -> None:
            tasks.discard(done_task)
            if active.get(key) == job_id:
                active.pop(key, None)
            finished_job = jobs.get(job_id)
            if finished_job is not None:
                finished_job["_finished_at"] = time.time()
            if done_task.cancelled():
                if finished_job is not None and finished_job.get("status") not in _TERMINAL_JOB_STATUSES:
                    finished_job["status"] = "error"
                    finished_job["error"] = {
                        "code": "internal_error",
                        "message": catalog_message("internal_error", "en"),
                    }
                _prune_jobs(jobs, active)
                return
            exc = done_task.exception()
            if exc is not None and jobs.get(job_id, {}).get("status") != "error":
                logger.error("Generation task crashed: %s", type(exc).__name__)
                jobs[job_id]["status"] = "error"
                jobs[job_id]["error"] = {
                    "code": "internal_error",
                    "message": catalog_message("internal_error", "en"),
                }
                jobs[job_id]["_finished_at"] = time.time()
            _prune_jobs(jobs, active)

        task.add_done_callback(_cleanup)
        return JSONResponse(status_code=202, content={"job_id": job_id, "status": "queued"})

    @app.get("/generate-subtitles/{job_id}")
    async def generation_status_endpoint(job_id: str, request: Request) -> dict:
        jobs: dict[str, dict] = request.app.state.jobs
        active: dict[str, str] = request.app.state.active_jobs
        _prune_jobs(jobs, active)
        job = jobs.get(job_id)
        if not job:
            raise _http_error(404, "job_not_found", catalog_message("job_lost", "en"))
        return _job_view(job)

    return app


app = create_app()
