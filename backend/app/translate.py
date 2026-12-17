"""Batched cue translation with strict 1:1 numbering, validation, retries and disk cache."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import re
from typing import Callable

from .cache import CacheStore
from .config import Settings
from .errors import message as catalog_message, warning_payload
from .provider import ProviderClient
from .retry import provider_error_retryable, retry_delay_for

logger = logging.getLogger("ytst.translate")

MAX_ATTEMPTS = 3
MAX_PROVIDER_ATTEMPTS = 6

LANGUAGES: dict[str, str] = {
    "fa": "Persian (Farsi)",
    "en": "English",
    "ar": "Arabic",
    "tr": "Turkish",
    "es": "Spanish",
    "fr": "French",
    "de": "German",
    "ru": "Russian",
    "zh": "Chinese (Simplified)",
    "hi": "Hindi",
    "id": "Indonesian",
    "he": "Hebrew",
    "ur": "Urdu",
    "pt": "Portuguese",
    "ja": "Japanese",
    "ko": "Korean",
    "it": "Italian",
    "nl": "Dutch",
    "uk": "Ukrainian",
    "az": "Azerbaijani",
}

_locks: dict[tuple[str, str, str], asyncio.Lock] = {}


class TranslationError(Exception):
    def __init__(self, code: str, message: str, status_code: int = 502):
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message


class TranslationBudgetExceeded(Exception):
    """Raised when a translation request has used its total provider-call budget."""


class ProviderAttemptBudget:
    """Single request-scoped budget shared by every batch/retry fallback path."""

    def __init__(self, max_attempts: int = MAX_PROVIDER_ATTEMPTS):
        self.max_attempts = max(1, int(max_attempts))
        self.used = 0

    @property
    def exhausted(self) -> bool:
        return self.used >= self.max_attempts

    def consume(self) -> None:
        if self.exhausted:
            raise TranslationBudgetExceeded()
        self.used += 1


def translation_idempotency_key(video_id: str, target_lang: str, cues: list[dict]) -> str:
    """Stable key for identical in-flight /translate-cues requests."""
    canonical_cues: list[dict] = []
    for cue in cues or []:
        if not isinstance(cue, dict):
            continue
        try:
            cue_id = int(cue.get("id"))
            start = float(cue.get("start", 0.0))
            end = float(cue.get("end", 0.0))
        except (TypeError, ValueError):
            continue
        canonical_cues.append(
            {
                "id": cue_id,
                "start": start,
                "end": end,
                "text": _clean(cue.get("text", "")),
            }
        )
    canonical_cues.sort(key=lambda item: (item["id"], item["start"], item["end"], item["text"]))
    payload = {
        "video_id": str(video_id or "").strip(),
        "target_lang": str(target_lang or "").strip().replace("_", "-").lower(),
        "cues": canonical_cues,
    }
    encoded = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def language_name(code: str) -> str:
    base = code.split("-")[0].lower()
    return LANGUAGES.get(code.lower()) or LANGUAGES.get(base) or code


def _clean(text: str) -> str:
    return " ".join(str(text or "").split())


# ------------------------------------------------------- Persian readability limits

READABILITY_MAX_CHARS = 42
READABILITY_MAX_LINES = 2
READABILITY_CHARS_PER_SECOND = 15.0
READABILITY_MIN_SECONDS = 0.8
READABILITY_MAX_SECONDS = 8.0
CONTEXT_NEIGHBOURS = 3


def split_translation_lines(text: str, max_chars: int = READABILITY_MAX_CHARS) -> list[str]:
    """Split a long translation into at most two lines, preferring word boundaries."""
    cleaned = _clean(text)
    if not cleaned or len(cleaned) <= max_chars:
        return [cleaned] if cleaned else []
    words = cleaned.split(" ")
    if len(words) < 2:
        return [cleaned]
    best_index = 1
    best_score: tuple[int, int] | None = None
    for index in range(1, len(words)):
        first = " ".join(words[:index])
        second = " ".join(words[index:])
        overflow = max(0, len(first) - max_chars) + max(0, len(second) - max_chars)
        score = (overflow, abs(len(first) - len(second)))
        if best_score is None or score < best_score:
            best_score = score
            best_index = index
    return [" ".join(words[:best_index]), " ".join(words[best_index:])]


def format_translation(text: str, target_lang: str) -> str:
    """Keep Persian translations within two readable display lines; other languages stay one line."""
    cleaned = _clean(text)
    if not cleaned:
        return ""
    if target_lang.split("-")[0].lower() != "fa":
        return cleaned
    return "\n".join(split_translation_lines(cleaned))


def adjust_cue_timings(
    cues: list[dict],
    *,
    chars_per_second: float = READABILITY_CHARS_PER_SECOND,
) -> list[dict]:
    """Fit display time to reading speed without ever letting two cues overlap."""
    if not cues:
        return []
    ordered = sorted(cues, key=lambda cue: (float(cue["start"]), float(cue["end"]), int(cue["id"])))
    output: list[dict] = []
    for index, cue in enumerate(ordered):
        start = max(0.0, float(cue["start"]))
        end = max(start + 0.2, float(cue["end"]))
        if output and start < output[-1]["end"]:
            start = output[-1]["end"]
            end = max(end, start + 0.2)
        text = _clean(str(cue.get("text") or "").replace("\n", " "))
        desired = min(
            READABILITY_MAX_SECONDS,
            max(READABILITY_MIN_SECONDS, len(text) / max(1.0, chars_per_second)),
        )
        next_start: float | None = None
        if index + 1 < len(ordered):
            candidate = float(ordered[index + 1]["start"])
            if candidate > start:
                next_start = candidate
        duration = end - start
        comfort_max = max(desired * 2.0, 2.5)
        if duration < desired:
            target_end = start + desired
            if next_start is not None:
                target_end = min(target_end, next_start - 0.05)
            end = max(end, target_end)
        elif duration > comfort_max:
            target_end = start + comfort_max
            if next_start is not None:
                target_end = min(target_end, next_start - 0.05)
            end = max(start + 0.2, min(end, target_end))
        output.append({**cue, "start": round(start, 3), "end": round(end, 3)})
    return output


def _context_lines(cues: list[dict] | None) -> list[str]:
    lines: list[str] = []
    for cue in cues or []:
        text = _clean(cue.get("text", ""))
        if not text:
            continue
        try:
            cue_id = int(cue.get("id", 0))
        except (TypeError, ValueError):
            continue
        lines.append(f"({cue_id}) {text}")
    return lines


def _messages_for(
    lang_name: str,
    batch: list[dict],
    *,
    context_before: list[dict] | None = None,
    context_after: list[dict] | None = None,
    glossary: dict[str, str] | None = None,
) -> list[dict[str, str]]:
    ids = [int(cue["id"]) for cue in batch]
    first = ids[0]
    natural = (
        "natural, conversational Persian (Farsi) that sounds like a native speaker, "
        "not a literal word-for-word translation"
        if lang_name.lower().startswith("persian")
        else f"natural, conversational {lang_name} that sounds like a native speaker, not a literal word-for-word translation"
    )
    system_parts = [
        f"You are a professional subtitle translator. Translate each numbered subtitle cue into {lang_name}.",
        "Rules:",
        "- Translate every cue. Never merge, split, skip, reorder, or renumber cues.",
        f"- Write {natural}.",
        "- Preserve names, numbers, and technical terms. Keep common English technical terms in Latin script when that is how native speakers normally use them.",
        "- Keep each translation short enough to read comfortably during the cue's display time.",
        f"- Keep sound tags such as [Music] or (laughs) as short natural {lang_name} equivalents.",
        f"- Output EXACTLY {len(batch)} lines. Line i must start with [id] using the SAME cue id, e.g. [{first}] translation.",
        "- Output only numbered lines, one line per cue. No markdown, no code fences, no notes.",
    ]
    before = _context_lines(context_before)
    after = _context_lines(context_after)
    if before or after:
        system_parts.extend(
            [
                "",
                "CONTEXT (read-only; do not translate and do not include in the output):",
            ]
        )
        if before:
            system_parts.append("Before:")
            system_parts.extend(before)
        if after:
            system_parts.append("After:")
            system_parts.extend(after)
        system_parts.append("Use this context only to understand sentences that are split across cues.")
    if glossary:
        system_parts.extend(["", "GLOSSARY (use these exact translations whenever the term appears):"])
        for term, translation in sorted(glossary.items()):
            system_parts.append(f"- {term} => {translation}")
    system = "\n".join(system_parts)
    user = "\n".join(f"[{int(cue['id'])}] {_clean(cue['text'])}" for cue in batch)
    return [{"role": "system", "content": system}, {"role": "user", "content": user}]


_NUMBERED_LINE = re.compile(r"^\[(\d+)\]\s*(.*)$")


def parse_translations(raw: str, expected_ids: list[int]) -> tuple[dict[int, str] | None, str | None]:
    """Parse and validate '[id] text' lines. Returns (result, None) or (None, error)."""
    parsed: dict[int, str] = {}
    for raw_line in str(raw or "").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("```"):
            continue
        match = _NUMBERED_LINE.match(line)
        if not match:
            return None, f"unexpected non-numbered line: {line[:50]!r}"
        cue_id = int(match.group(1))
        text = match.group(2).strip()
        if cue_id in parsed:
            return None, f"duplicate cue number [{cue_id}]"
        if not text:
            return None, f"empty translation for [{cue_id}]"
        parsed[cue_id] = text

    expected = list(expected_ids)
    expected_set = set(expected)
    missing = [cue_id for cue_id in expected if cue_id not in parsed]
    extra = sorted(cue_id for cue_id in parsed if cue_id not in expected_set)
    if missing or extra or len(parsed) != len(expected):
        parts: list[str] = []
        if missing:
            parts.append(f"missing {len(missing)} cue(s): {missing[:10]}")
        if extra:
            parts.append(f"unexpected cue number(s): {extra[:10]}")
        if not parts:
            parts.append(f"expected {len(expected)} lines, got {len(parsed)}")
        return None, "; ".join(parts)
    return parsed, None


async def _translate_batch(
    client: ProviderClient,
    lang_name: str,
    batch: list[dict],
    *,
    context_before: list[dict] | None = None,
    context_after: list[dict] | None = None,
    glossary: dict[str, str] | None = None,
    budget: ProviderAttemptBudget | None = None,
) -> dict[int, str]:
    expected_ids = [int(cue["id"]) for cue in batch]
    base_messages = _messages_for(
        lang_name,
        batch,
        context_before=context_before,
        context_after=context_after,
        glossary=glossary,
    )
    messages = base_messages
    max_tokens = min(8192, max(1500, len(batch) * 128))
    last_error = "unknown error"
    attempt_budget = budget or ProviderAttemptBudget()
    last_provider_error: Exception | None = None

    for attempt in range(1, MAX_ATTEMPTS + 1):
        attempt_budget.consume()
        try:
            raw = await client.chat(messages, max_tokens=max_tokens)
        except Exception as exc:  # noqa: BLE001 - retry predicate decides what is transient
            if not provider_error_retryable(exc):
                raise
            last_provider_error = exc
            if attempt >= MAX_ATTEMPTS:
                raise
            delay = retry_delay_for(exc, attempt)
            logger.warning(
                "Translation batch [%s..%s] attempt %d/%d transport failure; retrying in %.2fs",
                expected_ids[0],
                expected_ids[-1],
                attempt,
                MAX_ATTEMPTS,
                delay,
            )
            if delay > 0:
                await asyncio.sleep(delay)
            continue
        last_provider_error = None
        parsed, error = parse_translations(raw, expected_ids)
        if parsed is not None:
            return parsed
        last_error = error or "invalid output"
        logger.warning(
            "Translation batch [%s..%s] attempt %d/%d rejected: %s",
            expected_ids[0],
            expected_ids[-1],
            attempt,
            MAX_ATTEMPTS,
            last_error,
        )
        messages = base_messages + [
            {"role": "assistant", "content": raw[:6000]},
            {
                "role": "user",
                "content": (
                    f"Your reply was rejected: {last_error}. Reply again with ONLY {len(batch)} numbered lines, "
                    "exactly one line per cue, each in the format [id] translation, in this order: "
                    + ", ".join(f"[{cue_id}]" for cue_id in expected_ids)
                    + ". No extra text."
                ),
            },
        ]

    if last_provider_error is not None:
        raise last_provider_error
    raise TranslationError(
        "bad_model_output",
        catalog_message("translation_format_error", "en"),
    )


async def _try_single_cue(
    client: ProviderClient,
    lang_name: str,
    cue: dict,
    *,
    context_before: list[dict] | None = None,
    context_after: list[dict] | None = None,
    glossary: dict[str, str] | None = None,
    budget: ProviderAttemptBudget | None = None,
) -> tuple[dict[int, str], list[int]]:
    cue_id = int(cue["id"])
    try:
        return (
            await _translate_batch(
                client,
                lang_name,
                [cue],
                context_before=context_before,
                context_after=context_after,
                glossary=glossary,
                budget=budget,
            ),
            [],
        )
    except TranslationBudgetExceeded:
        logger.warning("Provider attempt budget exhausted before cue %s; keeping original text", cue_id)
        return {}, [cue_id]
    except TranslationError as exc:
        if exc.code not in ("bad_model_output", "translation_format_error"):
            raise
        logger.warning("Per-cue translation failed for cue %s; keeping original text", cue_id)
        return {}, [cue_id]


async def _translate_batch_resilient(
    client: ProviderClient,
    lang_name: str,
    batch: list[dict],
    *,
    context_before: list[dict] | None = None,
    context_after: list[dict] | None = None,
    glossary: dict[str, str] | None = None,
    budget: ProviderAttemptBudget | None = None,
) -> tuple[dict[int, str], list[int]]:
    """Smaller batches, then per-cue; failed cues keep original text instead of failing the video."""

    attempt_budget = budget or ProviderAttemptBudget()
    all_ids = [int(cue["id"]) for cue in batch]

    def call(chunk: list[dict]):
        return _translate_batch(
            client,
            lang_name,
            chunk,
            context_before=context_before,
            context_after=context_after,
            glossary=glossary,
            budget=attempt_budget,
        )

    try:
        return await call(batch), []
    except TranslationBudgetExceeded:
        return {}, all_ids
    except TranslationError as exc:
        if exc.code not in ("bad_model_output", "translation_format_error"):
            raise
        if len(batch) == 1:
            logger.warning("Translation format failed for cue %s; keeping original text", batch[0]["id"])
            return {}, all_ids

    logger.warning("Batch [%d..%d] failed format validation; trying smaller batches", batch[0]["id"], batch[-1]["id"])
    translations: dict[int, str] = {}
    failed: list[int] = []
    chunk_size = max(1, min(10, len(batch) // 2))
    for offset in range(0, len(batch), chunk_size):
        if attempt_budget.exhausted:
            failed.extend(int(cue["id"]) for cue in batch[offset:])
            break
        chunk = batch[offset : offset + chunk_size]
        if len(chunk) == 1:
            part, part_failed = await _try_single_cue(
                client,
                lang_name,
                chunk[0],
                context_before=context_before,
                context_after=context_after,
                glossary=glossary,
                budget=attempt_budget,
            )
        else:
            try:
                part, part_failed = await call(chunk), []
            except TranslationBudgetExceeded:
                part, part_failed = {}, [int(cue["id"]) for cue in chunk]
            except TranslationError as exc:
                if exc.code not in ("bad_model_output", "translation_format_error"):
                    raise
                if attempt_budget.exhausted:
                    part, part_failed = {}, [int(cue["id"]) for cue in chunk]
                else:
                    part, part_failed = {}, []
                    for cue in chunk:
                        single, single_failed = await _try_single_cue(
                            client,
                            lang_name,
                            cue,
                            context_before=context_before,
                            context_after=context_after,
                            glossary=glossary,
                            budget=attempt_budget,
                        )
                        part.update(single)
                        part_failed.extend(single_failed)
        translations.update(part)
        failed.extend(part_failed)
    return translations, failed


def _lock_for(settings: Settings, video_id: str, target_lang: str) -> asyncio.Lock:
    key = (str(settings.cache_dir), video_id, target_lang)
    lock = _locks.get(key)
    if lock is None:
        lock = asyncio.Lock()
        _locks[key] = lock
    return lock


def _neighbour_context(
    ordered_cues: list[dict],
    batch: list[dict],
    positions: dict[int, int],
    limit: int = CONTEXT_NEIGHBOURS,
) -> tuple[list[dict], list[dict]]:
    indices = [positions[int(cue["id"])] for cue in batch if int(cue["id"]) in positions]
    if not indices:
        return [], []
    first, last = min(indices), max(indices)
    before = ordered_cues[max(0, first - limit) : first]
    after = ordered_cues[last + 1 : last + 1 + limit]
    return before, after


async def translate_cues(
    settings: Settings,
    store: CacheStore,
    video_id: str,
    target_lang: str,
    cues: list[dict],
    *,
    client: ProviderClient,
    progress: Callable[[int, int], None] | None = None,
    fallback: bool = False,
    warnings: list[dict] | None = None,
) -> tuple[list[dict], bool]:
    """Translate cues, reusing and updating the disk cache for (video_id, target_lang).

    Returns (translated cues preserving id/start/end, all_cached). With
    ``fallback=True`` format failures retry smaller batches/per-cue, keep original
    text for any still-failing cues and append warnings (including cache write
    degradation) to ``warnings``.
    """

    def add_warning(item: dict | None) -> None:
        if not item or warnings is None:
            return
        code = item.get("code")
        if any(existing.get("code") == code for existing in warnings):
            return
        warnings.append(item)

    async with _lock_for(settings, video_id, target_lang):
        cache = store.load_translations(video_id, target_lang)
        results: dict[int, str] = {}
        statuses: dict[int, str] = {}
        to_translate: list[dict] = []

        for cue in cues:
            cue_id = int(cue["id"])
            source = _clean(cue.get("text", ""))
            entry = cache.get(str(cue_id))
            # A cache entry only counts as a hit when it is explicitly ok and
            # translates the same source text. Failed/legacy entries are retried.
            if (
                isinstance(entry, dict)
                and entry.get("status") == "ok"
                and isinstance(entry.get("text"), str)
                and _clean(entry.get("source", "")) == source
            ):
                results[cue_id] = entry["text"]
                statuses[cue_id] = "ok"
            elif not source:
                results[cue_id] = ""
                statuses[cue_id] = "ok"
            else:
                to_translate.append({"id": cue_id, "text": source, "start": cue["start"], "end": cue["end"]})

        total = len(to_translate)
        done = 0
        lang_name = language_name(target_lang)
        failed_cue_ids: list[int] = []
        budget = ProviderAttemptBudget()
        ordered_cues = sorted(
            cues,
            key=lambda cue: (float(cue["start"]), float(cue["end"]), int(cue["id"])),
        )
        positions = {int(cue["id"]): index for index, cue in enumerate(ordered_cues)}
        for offset in range(0, total, settings.batch_size):
            batch = to_translate[offset : offset + settings.batch_size]
            context_before, context_after = _neighbour_context(ordered_cues, batch, positions)
            if fallback:
                translations, failed = await _translate_batch_resilient(
                    client,
                    lang_name,
                    batch,
                    context_before=context_before,
                    context_after=context_after,
                    glossary=settings.glossary,
                    budget=budget,
                )
                failed_cue_ids.extend(failed)
            else:
                try:
                    translations = await _translate_batch(
                        client,
                        lang_name,
                        batch,
                        context_before=context_before,
                        context_after=context_after,
                        glossary=settings.glossary,
                        budget=budget,
                    )
                except TranslationBudgetExceeded as exc:
                    raise TranslationError(
                        "bad_model_output",
                        catalog_message("translation_format_error", "en"),
                    ) from exc
                failed = []
            failed_set = set(failed)
            for cue in batch:
                cue_id = int(cue["id"])
                if cue_id in translations:
                    text = format_translation(translations[cue_id], target_lang)
                    results[cue_id] = text
                    statuses[cue_id] = "ok"
                    cache[str(cue_id)] = {
                        "source": cue["text"],
                        "text": text,
                        "status": "ok",
                        "start": cue["start"],
                        "end": cue["end"],
                    }
                elif fallback:
                    # Show the original line rather than failing the whole video.
                    results[cue_id] = cue["text"]
                    statuses[cue_id] = "failed"
                    cache[str(cue_id)] = {
                        "source": cue["text"],
                        "status": "failed",
                        "start": cue["start"],
                        "end": cue["end"],
                    }
                    if cue_id not in failed_set:
                        failed_cue_ids.append(cue_id)
                else:
                    raise TranslationError(
                        "bad_model_output",
                        catalog_message("translation_format_error", "en"),
                    )
            # Save after every batch so progress survives failures and remains progressive.
            add_warning(store.save_translations(video_id, target_lang, cache))
            done += len(batch)
            if progress:
                progress(done, total)

        if failed_cue_ids:
            add_warning(warning_payload("translation_format_error", cue_ids=sorted(set(failed_cue_ids))))

        output = [
            {
                "id": int(cue["id"]),
                "start": float(cue["start"]),
                "end": float(cue["end"]),
                "text": results.get(int(cue["id"]), ""),
                "status": statuses.get(int(cue["id"]), "failed"),
            }
            for cue in cues
        ]
        if target_lang.split("-")[0].lower() == "fa":
            output = adjust_cue_timings(output)
        return output, total == 0
