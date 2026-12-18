"""YouTube helpers: caption fetching via yt-dlp, audio download, chunking and speech-to-text."""

from __future__ import annotations

import asyncio
import json
import logging
import re
import shutil
import subprocess
import tempfile
import time
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Callable

import yt_dlp

from . import local_stt
from .cache import CacheStore
from .config import Settings
from .errors import message as catalog_message
from .provider import ProviderClient
from .retry import provider_error_retryable, retry_async
from .security import redact_text

logger = logging.getLogger("ytst.youtube")

_ANSI = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)


class CaptionsError(Exception):
    def __init__(self, status_code: int, code: str, message: str):
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message


class FallbackError(Exception):
    def __init__(self, status_code: int, code: str, message: str):
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message


def _safe_error(exc: object, settings: Settings, limit: int = 260) -> str:
    text = _ANSI.sub("", str(exc))
    if settings.ytdlp_proxy:
        text = text.replace(settings.ytdlp_proxy, "<proxy>")
    text = redact_text(text)
    text = re.sub(r"(https?://)[^/@\s]+@", r"\1***@", text)
    text = " ".join(text.split())
    if text.startswith("ERROR: "):
        text = text[7:]
    return text[:limit]


def _proxy_opts(settings: Settings) -> dict:
    opts: dict = {
        "quiet": True,
        "no_warnings": True,
        "noprogress": True,
        "noplaylist": True,
        "cachedir": False,
        "socket_timeout": 30,
        "retries": 3,
        "extractor_retries": 2,
    }
    if settings.ytdlp_proxy:
        opts["proxy"] = settings.ytdlp_proxy
    # Optional cookies for YouTube bot-check / sign-in walls (only when configured).
    if settings.ytdlp_cookie_file:
        opts["cookiefile"] = settings.ytdlp_cookie_file
    elif settings.ytdlp_cookies_from_browser:
        parts = [part.strip() for part in settings.ytdlp_cookies_from_browser.split(":") if part.strip()]
        if parts:
            profile = parts[1] if len(parts) > 1 else None
            container = parts[2] if len(parts) > 2 else None
            opts["cookiesfrombrowser"] = (parts[0].lower(), profile, None, container)
    return opts


def _base_lang(tag: str) -> str:
    return tag.lower().replace("_", "-").split("-")[0]


def classify_download_error(raw: str) -> tuple[str, str | None]:
    """Classify sanitized yt-dlp failure text into a stable code and optional variant."""
    text = _ANSI.sub("", str(raw or "")).lower()
    if re.search(r"not a bot|sign in to confirm|confirm you(?:'re| are) not a bot|bot check", text):
        return "download_bot_check", None
    if re.search(r"live event will begin|premieres? in|this live event|live stream|is live|upcoming premiere", text):
        return "live_or_premiere", None
    if re.search(r"\bprivate video\b|video is private|this video is private", text):
        return "video_unavailable", "private"
    if re.search(r"members[- ]only|members only|join this channel|channel'?s members|available to members", text):
        return "video_unavailable", "members_only"
    if re.search(r"age[- ]restricted|confirm your age|age verification|inappropriate for some users", text):
        return "video_unavailable", "age_restricted"
    if re.search(r"not available in your country|not available in your region|blocked it in your country|geo[- ]?restricted|regional restriction", text):
        return "video_unavailable", "region_blocked"
    if re.search(r"video unavailable|this video is unavailable|has been removed|was removed|video has been deleted|deleted|no longer available|account .*terminated|terminated", text):
        return "video_unavailable", "removed"
    if re.search(r"http error 403|\b403\b|forbidden", text):
        return "download_403", None
    return "download_failed", None


def _download_error(exc: object, settings: Settings) -> FallbackError:
    safe = _safe_error(exc, settings, 400)
    code, variant = classify_download_error(safe)
    logger.info("yt-dlp download classified as %s", code)
    status = 422 if code in ("video_unavailable", "live_or_premiere") else 502
    return FallbackError(status, code, catalog_message(code, "en", variant))


# --------------------------------------------------------------------- caption parsing


def parse_json3(raw: str) -> list[dict]:
    cues: list[dict] = []
    try:
        data = json.loads(raw)
    except ValueError:
        return []
    for event in data.get("events", []):
        if not isinstance(event, dict):
            continue
        segs = event.get("segs") or []
        text = " ".join("".join(str(s.get("utf8", "")) for s in segs if isinstance(s, dict)).split())
        if not text:
            continue
        start = max(0.0, float(event.get("tStartMs", 0)) / 1000.0)
        end = max(start + 0.2, start + float(event.get("dDurationMs", 2000)) / 1000.0)
        cues.append({"start": round(start, 3), "end": round(end, 3), "text": text})
    return _number(cues)


def parse_timedtext_xml(raw: str) -> list[dict]:
    text = re.sub(r"^\s*<\?xml[^>]*\?>", "", raw, count=1)
    try:
        root = ET.fromstring(text)
    except ET.ParseError:
        return []
    cues: list[dict] = []
    for node in root.iter():
        tag = node.tag.split("}")[-1]
        if tag == "text":
            start = float(node.get("start", 0) or 0)
            dur = float(node.get("dur", 2) or 2)
        elif tag == "p":  # srv3 uses milliseconds
            start = float(node.get("t", 0) or 0) / 1000.0
            dur = float(node.get("d", 2000) or 2000) / 1000.0
        else:
            continue
        content = " ".join("".join(node.itertext()).split())
        if content:
            cues.append({"start": round(start, 3), "end": round(max(start + 0.2, start + dur), 3), "text": content})
    return _number(cues)


def parse_vtt(raw: str) -> list[dict]:
    cues: list[dict] = []
    ts = re.compile(r"(?:(\d+):)?(\d{2}):(\d{2})\.(\d{3})\s*-->\s*(?:(\d+):)?(\d{2}):(\d{2})\.(\d{3})")
    blocks = re.split(r"\n\s*\n", raw.replace("\r\n", "\n").replace("\r", "\n"))
    for block in blocks:
        lines = [line.strip() for line in block.splitlines() if line.strip()]
        for index, line in enumerate(lines):
            match = ts.search(line)
            if not match:
                continue
            g = [int(x) if x else 0 for x in match.groups()]
            start = g[0] * 3600 + g[1] * 60 + g[2] + g[3] / 1000.0
            end = g[4] * 3600 + g[5] * 60 + g[6] + g[7] / 1000.0
            text = " ".join(re.sub(r"<[^>]+>", "", " ".join(lines[index + 1 :])).split())
            if text:
                cues.append({"start": round(start, 3), "end": round(max(start + 0.2, end), 3), "text": text})
            break
    return _number(cues)


def _number(cues: list[dict]) -> list[dict]:
    out: list[dict] = []
    for cue in cues:
        item = dict(cue)
        item["id"] = len(out) + 1
        out.append({"id": item["id"], "start": item["start"], "end": item["end"], "text": item["text"]})
    return out


def _fetch_captions_once(settings: Settings, video_id: str, lang_hint: str | None) -> dict:
    opts = _proxy_opts(settings)
    url = f"https://www.youtube.com/watch?v={video_id}"
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False)
            if info.get("entries"):
                info = next(iter(info["entries"]), None) or {}
            manual = {k: v for k, v in (info.get("subtitles") or {}).items() if isinstance(v, list) and v}
            auto = {k: v for k, v in (info.get("automatic_captions") or {}).items() if isinstance(v, list) and v}
            original = str(info.get("language") or "").strip().lower()

            def match(store: dict, hint: str | None) -> str | None:
                if not store or not hint:
                    return None
                if hint in store:
                    return hint
                candidates = [k for k in store if _base_lang(k) == _base_lang(hint)]
                return sorted(candidates, key=lambda k: (len(k), k))[0] if candidates else None

            chosen: tuple[str, list] | None = None
            hint = lang_hint.strip().lower() if lang_hint else None
            for store in (manual, auto):
                key = match(store, hint)
                if key:
                    chosen = (key, store[key])
                    break
            if chosen is None:
                for store in (manual, auto):
                    key = match(store, original) or (next(iter(store)) if store else None)
                    if key:
                        chosen = (key, store[key])
                        break
            if chosen is None:
                raise CaptionsError(404, "no_captions", "This video has no captions available.")

            language, formats = chosen
            priority = {"json3": 0, "srv1": 1, "srv3": 2, "vtt": 3}
            ordered = sorted(formats, key=lambda f: priority.get(str(f.get("ext", "")), 9))
            for fmt in ordered:
                fmt_url = fmt.get("url") if isinstance(fmt, dict) else None
                if not fmt_url:
                    continue
                ext = str(fmt.get("ext", ""))
                try:
                    raw = ydl.urlopen(fmt_url).read().decode("utf-8", "replace")
                except Exception:
                    continue
                if ext == "json3" or raw.lstrip().startswith("{"):
                    cues = parse_json3(raw)
                elif ext == "vtt" or raw.lstrip().startswith("WEBVTT"):
                    cues = parse_vtt(raw)
                else:
                    cues = parse_timedtext_xml(raw)
                if cues:
                    return {"video_id": video_id, "language": language, "cues": cues}
    except CaptionsError:
        raise
    except Exception as exc:
        raise CaptionsError(
            502,
            "captions_failed",
            f"Could not fetch captions from YouTube ({_safe_error(exc, settings)}).",
        ) from None
    raise CaptionsError(404, "no_captions", "No caption cues were found for this video.")


def fetch_captions_blocking(settings: Settings, video_id: str, lang: str | None = None) -> dict:
    last: CaptionsError | None = None
    for attempt in range(2):
        try:
            return _fetch_captions_once(settings, video_id, lang)
        except CaptionsError as exc:
            last = exc
            if exc.code in ("no_captions",):
                raise
            if attempt == 0:
                time.sleep(1.0)
    assert last is not None
    raise last


async def fetch_captions(settings: Settings, video_id: str, lang: str | None = None) -> dict:
    return await asyncio.to_thread(fetch_captions_blocking, settings, video_id, lang)


# -------------------------------------------------------------- audio → transcript


def _probe_video_duration(settings: Settings, video_id: str) -> float | None:
    """Read lightweight video metadata without downloading to enforce the long-video limit early."""
    opts = _proxy_opts(settings)
    opts.update({"skip_download": True})
    url = f"https://www.youtube.com/watch?v={video_id}"
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False)
    except Exception as exc:
        logger.info("Duration probe failed for %s: %s", video_id, _safe_error(exc, settings))
        return None
    if not isinstance(info, dict):
        return None
    if info.get("entries"):
        info = next(iter(info["entries"]), None) or {}
    try:
        duration = float(info.get("duration") or 0)
    except (TypeError, ValueError):
        return None
    return duration if duration > 0 else None


def _download_audio(settings: Settings, video_id: str, workdir: Path, on_progress: Callable[[float], None] | None) -> tuple[Path, float | None]:
    def hook(status: dict) -> None:
        if not on_progress:
            return
        if status.get("status") == "finished":
            on_progress(1.0)
            return
        total = status.get("total_bytes") or status.get("total_bytes_estimate") or 0
        if total and status.get("downloaded_bytes") is not None:
            on_progress(max(0.0, min(1.0, float(status["downloaded_bytes"]) / float(total))))

    opts = _proxy_opts(settings)
    opts.update(
        {
            "format": "bestaudio/best",
            "outtmpl": str(workdir / "source.%(ext)s"),
            "progress_hooks": [hook],
        }
    )
    url = f"https://www.youtube.com/watch?v={video_id}"
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=True)
    except Exception as exc:
        raise _download_error(exc, settings) from None
    if not isinstance(info, dict):
        raise FallbackError(502, "download_failed", catalog_message("download_failed", "en"))
    if info.get("entries"):
        info = next(iter(info["entries"]), None) or {}

    audio_path: Path | None = None
    for downloaded in info.get("requested_downloads") or []:
        candidate = Path(str((downloaded or {}).get("filepath") or ""))
        if candidate.is_file():
            audio_path = candidate
            break
    if audio_path is None:
        candidates = [
            p for p in workdir.iterdir() if p.is_file() and p.name.startswith("source.") and p.suffix not in (".part", ".ytdl")
        ]
        audio_path = candidates[0] if candidates else None
    if audio_path is None:
        raise FallbackError(502, "download_failed", catalog_message("download_failed", "en"))
    try:
        duration = float(info.get("duration") or 0) or None
    except (TypeError, ValueError):
        duration = None
    return audio_path, duration


def _run_command(cmd: list[str], timeout: int = 600) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout)


def _probe_duration(audio_path: Path, fallback: float | None) -> float | None:
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        return fallback
    try:
        proc = _run_command(
            [ffprobe, "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", str(audio_path)],
            timeout=60,
        )
        value = float(proc.stdout.strip())
        return value if value > 0 else fallback
    except Exception:
        return fallback


def _split_audio(audio_path: Path, workdir: Path, chunk_seconds: int, known_duration: float | None) -> tuple[list[tuple[Path, float, float]], float | None]:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise FallbackError(500, "ffmpeg_missing", catalog_message("ffmpeg_missing", "en"))
    pattern = workdir / "chunk_%03d.mp3"
    cmd = [
        ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
        "-i", str(audio_path),
        "-vn", "-ac", "1", "-ar", "16000",
        "-c:a", "libmp3lame", "-b:a", "48k",
        "-f", "segment", "-segment_time", str(chunk_seconds), "-reset_timestamps", "1",
        str(pattern),
    ]
    try:
        proc = _run_command(cmd)
    except subprocess.TimeoutExpired:
        raise FallbackError(500, "ffmpeg_failed", catalog_message("ffmpeg_failed", "en")) from None
    if proc.returncode != 0:
        logger.warning("ffmpeg failed while splitting audio (exit %s)", proc.returncode)
        raise FallbackError(500, "ffmpeg_failed", catalog_message("ffmpeg_failed", "en"))

    files = sorted(workdir.glob("chunk_*.mp3"))
    if not files:
        raise FallbackError(500, "ffmpeg_failed", catalog_message("ffmpeg_failed", "en"))
    duration = _probe_duration(audio_path, known_duration)
    chunks: list[tuple[Path, float, float]] = []
    for index, path in enumerate(files):
        offset = index * chunk_seconds
        if duration is not None:
            remaining = duration - offset
            chunk_dur = max(1.0, min(float(chunk_seconds), remaining))
        else:
            chunk_dur = float(chunk_seconds)
        chunks.append((path, float(offset), float(chunk_dur)))
    return chunks, duration


def _estimate_segments(text: str, offset: float, duration: float) -> list[dict]:
    text = " ".join(str(text or "").split())
    if not text:
        return []
    pieces = [p.strip() for p in re.split(r"(?<=[.!?؟۔…])\s+|\n+", text) if p and p.strip()]
    if not pieces:
        pieces = [text]
    expanded: list[str] = []
    for piece in pieces:
        while len(piece) > 110:
            cut = piece.rfind(" ", 0, 90)
            if cut < 30:
                cut = 90
            expanded.append(piece[:cut].strip())
            piece = piece[cut:].strip()
        if piece:
            expanded.append(piece)
    weights = [max(1, len(piece)) for piece in expanded]
    total_weight = float(sum(weights))
    total_duration = duration if duration and duration > 0 else max(3.0, 3.0 * len(expanded))
    cursor = offset
    segments: list[dict] = []
    for piece, weight in zip(expanded, weights):
        seg_dur = total_duration * weight / total_weight
        segments.append({"start": cursor, "end": cursor + seg_dur, "text": piece})
        cursor += seg_dur
    return segments


def _segments_from_response(result: dict, offset: float, chunk_duration: float) -> tuple[list[dict], str | None]:
    language = str(result.get("language") or "").strip() or None
    segments: list[dict] = []
    raw_segments = result.get("segments")
    if isinstance(raw_segments, list):
        for seg in raw_segments:
            if not isinstance(seg, dict):
                continue
            text = " ".join(str(seg.get("text") or "").split())
            if not text:
                continue
            try:
                start = max(0.0, float(seg.get("start", 0))) + offset
                end = float(seg.get("end", 0)) + offset
            except (TypeError, ValueError):
                continue
            if end <= start:
                end = start + 1.0
            segments.append({"start": start, "end": end, "text": text})
    else:
        segments = _estimate_segments(str(result.get("text") or ""), offset, chunk_duration)
    return segments, language


def _word_chunks(text: str, max_chars: int) -> list[str]:
    chunks: list[str] = []
    current: list[str] = []
    length = 0
    for word in text.split():
        addition = len(word) + (1 if current else 0)
        if current and length + addition > max_chars:
            chunks.append(" ".join(current))
            current, length = [word], len(word)
        else:
            current.append(word)
            length += addition
    if current:
        chunks.append(" ".join(current))
    return chunks


def _split_by_words(text: str, start: float, end: float, max_duration: float) -> list[tuple[float, float, str]]:
    words = text.split()
    duration = end - start
    if duration <= max_duration or len(words) <= 1:
        return [(start, end, text)]
    total_chars = len(text)
    target = total_chars / 2.0
    best_k = 1
    best_diff = float("inf")
    running = 0
    for index in range(1, len(words)):
        running += len(words[index - 1]) + (1 if index > 1 else 0)
        diff = abs(running - target)
        if diff < best_diff:
            best_diff = diff
            best_k = index
    left = " ".join(words[:best_k])
    right = " ".join(words[best_k:])
    mid = start + duration * len(left) / total_chars
    return _split_by_words(left, start, mid, max_duration) + _split_by_words(right, mid, end, max_duration)


def _split_long_segment(
    start: float,
    end: float,
    text: str,
    *,
    max_duration: float = 6.0,
    max_chars: int = 90,
) -> list[tuple[float, float, str]]:
    """Split long STT segments into readable, proportionally timed single-line cues."""
    clean = " ".join(str(text or "").split())
    if not clean:
        return []
    duration = max(0.2, float(end) - float(start))
    if len(clean) <= max_chars and duration <= max_duration:
        return [(start, end, clean)]
    sentences = [part.strip() for part in re.split(r"(?<=[.!?؟۔…])\s+", clean) if part.strip()] or [clean]
    pieces: list[str] = []
    for sentence in sentences:
        if len(sentence) <= max_chars:
            pieces.append(sentence)
        else:
            pieces.extend(_word_chunks(sentence, max_chars))
    total_chars = float(sum(len(piece) for piece in pieces)) or 1.0
    result: list[tuple[float, float, str]] = []
    cursor = float(start)
    for index, piece in enumerate(pieces):
        piece_duration = duration * len(piece) / total_chars
        piece_end = float(end) if index == len(pieces) - 1 else cursor + piece_duration
        result.extend(_split_by_words(piece, cursor, piece_end, max_duration))
        cursor = piece_end
    return result


def _finalize_cues(segments: list[dict]) -> list[dict]:
    expanded: list[dict] = []
    for seg in segments:
        raw_text = " ".join(str(seg.get("text") or "").split())
        if not raw_text:
            continue
        start = max(0.0, float(seg["start"]))
        end = max(start + 0.3, float(seg["end"]))
        for piece_start, piece_end, piece_text in _split_long_segment(start, end, raw_text):
            expanded.append({"start": piece_start, "end": piece_end, "text": piece_text})
    ordered = sorted(expanded, key=lambda s: (float(s["start"]), float(s["end"])))
    cleaned: list[dict] = []
    for seg in ordered:
        start = max(0.0, float(seg["start"]))
        end = max(start + 0.3, float(seg["end"]))
        text = " ".join(str(seg["text"]).split())
        if not text:
            continue
        if cleaned:
            prev = cleaned[-1]
            if start < prev["end"]:
                if start - prev["start"] >= 0.4:
                    prev["end"] = round(start, 3)
                else:
                    start = prev["end"]
                    end = max(end, start + 0.5)
        cleaned.append({"start": start, "end": end, "text": text})

    cues: list[dict] = []
    for index, seg in enumerate(cleaned, start=1):
        start = round(seg["start"], 3)
        end = round(max(seg["end"], seg["start"] + 0.2), 3)
        cues.append({"id": index, "start": start, "end": end, "text": seg["text"]})
    return cues


async def transcribe_video(
    settings: Settings,
    video_id: str,
    client: ProviderClient,
    *,
    on_download: Callable[[float], None] | None = None,
    on_transcribe: Callable[[int, int], None] | None = None,
    on_chunks: Callable[[int], None] | None = None,
    on_status: Callable[[str], None] | None = None,
    confirm_long: bool = False,
) -> tuple[list[dict], dict]:
    """Download audio, split into chunks, transcribe with retries and reusable chunk cache."""
    chunk_store = CacheStore(settings.cache_dir)
    warnings: list[dict] = []

    def add_warning(warning: dict | None) -> None:
        if not warning:
            return
        if all(existing.get("code") != warning.get("code") for existing in warnings):
            warnings.append(warning)

    limit_seconds = max(1, int(settings.max_video_minutes)) * 60

    def ensure_duration_allowed(seconds: float | None) -> None:
        if seconds and seconds > limit_seconds and not confirm_long:
            raise FallbackError(422, "video_too_long", catalog_message("video_too_long", "en"))

    # Fail before downloading audio when a local model is missing and downloads are disabled.
    # Status for a real model load/download is emitted when the first chunk starts loading.
    if settings.whisper_model:
        try:
            await asyncio.to_thread(local_stt.resolve_model, settings)
        except local_stt.LocalModelError as exc:
            raise FallbackError(exc.status_code, exc.code, exc.message) from None

    stt_model_key = settings.whisper_model or settings.stt_model

    with tempfile.TemporaryDirectory(prefix="ytst_") as tmp:
        workdir = Path(tmp)
        probed_duration = await asyncio.to_thread(_probe_video_duration, settings, video_id)
        ensure_duration_allowed(probed_duration)
        audio_path, known_duration = await asyncio.to_thread(_download_audio, settings, video_id, workdir, on_download)
        ensure_duration_allowed(known_duration)
        actual_duration = await asyncio.to_thread(_probe_duration, audio_path, known_duration)
        ensure_duration_allowed(actual_duration)
        chunks, duration = await asyncio.to_thread(
            _split_audio,
            audio_path,
            workdir,
            settings.stt_chunk_seconds,
            actual_duration if actual_duration is not None else known_duration,
        )
        ensure_duration_allowed(duration)
        total_chunks = len(chunks)
        if on_chunks:
            on_chunks(total_chunks)
        all_segments: list[dict] = []
        language: str | None = None
        for index, (chunk_path, offset, chunk_dur) in enumerate(chunks):
            if on_transcribe:
                on_transcribe(index, total_chunks)
            cached = chunk_store.load_transcript_chunk(
                video_id,
                settings.stt_chunk_seconds,
                index,
                offset=offset,
                chunk_dur=chunk_dur,
                model=stt_model_key,
            )
            if cached is not None:
                result = cached["result"]
                logger.info("Reusing cached STT chunk %d/%d for %s", index + 1, total_chunks, video_id)
            else:
                if settings.whisper_model:
                    try:
                        result = await asyncio.to_thread(
                            local_stt.transcribe_local, settings, chunk_path, on_status
                        )
                    except local_stt.LocalModelError as exc:
                        raise FallbackError(exc.status_code, exc.code, exc.message) from None
                    except Exception as exc:
                        logger.warning("Local faster-whisper failed (%s)", type(exc).__name__)
                        raise FallbackError(
                            502,
                            "transcription_failed",
                            catalog_message("transcription_failed", "en"),
                        ) from None
                else:
                    data = await asyncio.to_thread(chunk_path.read_bytes)
                    try:
                        result = await retry_async(
                            lambda: client.transcribe(chunk_path.name, data, mime="audio/mpeg"),
                            should_retry=lambda exc, _attempt: provider_error_retryable(exc),
                        )
                    except Exception as exc:
                        # Let ProviderError bubble unchanged; hide raw internal text for other failures.
                        if hasattr(exc, "status_code") and hasattr(exc, "code"):
                            raise
                        raise FallbackError(502, "transcription_failed", catalog_message("transcription_failed", "en")) from None
                add_warning(
                    chunk_store.save_transcript_chunk(
                        video_id,
                        settings.stt_chunk_seconds,
                        index,
                        result,
                        offset=offset,
                        chunk_dur=chunk_dur,
                        model=stt_model_key,
                    )
                )
            segments, detected = _segments_from_response(result, offset, chunk_dur)
            all_segments.extend(segments)
            language = language or detected
            if on_transcribe:
                on_transcribe(index + 1, total_chunks)

        cues = _finalize_cues(all_segments)
        if not cues:
            raise FallbackError(422, "transcription_empty", catalog_message("transcription_empty", "en"))
        meta: dict = {"duration": duration, "language": language}
        if warnings:
            meta["warnings"] = warnings
        return cues, meta
