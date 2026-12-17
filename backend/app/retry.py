"""Bounded retries with exponential backoff for idempotent backend operations."""

from __future__ import annotations

import asyncio
import email.utils
import time
from typing import Awaitable, Callable, Iterable, TypeVar

T = TypeVar("T")

RETRYABLE_CODES = frozenset({"request_timeout", "provider_unreachable"})
DEFAULT_MAX_ATTEMPTS = 3
DEFAULT_BASE_DELAY = 0.5
DEFAULT_MAX_DELAY = 8.0
DEFAULT_MAX_RETRY_AFTER = 8.0


def compute_backoff(
    attempt: int,
    *,
    base_delay: float = DEFAULT_BASE_DELAY,
    factor: float = 2.0,
    max_delay: float = DEFAULT_MAX_DELAY,
) -> float:
    """Delay before retry number ``attempt`` (1-based): base, base*2, ... capped."""
    if attempt < 1:
        attempt = 1
    delay = float(base_delay) * (float(factor) ** (attempt - 1))
    return max(0.0, min(float(max_delay), delay))


def parse_retry_after(value: object, *, now: float | None = None) -> float | None:
    """Parse a Retry-After header (seconds or HTTP-date) into seconds."""
    if value is None:
        return None
    if isinstance(value, (int, float)):
        seconds = float(value)
        return seconds if seconds >= 0 else None
    text = str(value).strip()
    if not text:
        return None
    try:
        seconds = float(text)
        return seconds if seconds >= 0 else None
    except ValueError:
        pass
    try:
        when = email.utils.parsedate_to_datetime(text)
    except (TypeError, ValueError, IndexError):
        return None
    if when is None:
        return None
    current = time.time() if now is None else now
    try:
        return max(0.0, when.timestamp() - current)
    except (OverflowError, OSError, ValueError):
        return None


def provider_error_retryable(
    exc: object,
    *,
    max_retry_after: float = DEFAULT_MAX_RETRY_AFTER,
) -> bool:
    """Only transient/idempotent provider failures are retried."""
    code = str(getattr(exc, "code", "") or "")
    status = getattr(exc, "status_code", None)
    if code in RETRYABLE_CODES and status in (502, 504, 0, None):
        return True
    if code == "quota_exceeded" and status == 429:
        retry_after = getattr(exc, "retry_after", None)
        if retry_after is not None and float(retry_after) > float(max_retry_after):
            return False
        return True
    return False


def retry_delay_for(
    exc: object,
    attempt: int,
    *,
    base_delay: float = DEFAULT_BASE_DELAY,
    max_delay: float = DEFAULT_MAX_DELAY,
) -> float:
    retry_after = getattr(exc, "retry_after", None)
    if retry_after is not None:
        try:
            return max(0.0, min(float(max_delay), float(retry_after)))
        except (TypeError, ValueError):
            pass
    return compute_backoff(attempt, base_delay=base_delay, max_delay=max_delay)


async def retry_async(
    operation: Callable[[], Awaitable[T]],
    *,
    max_attempts: int = DEFAULT_MAX_ATTEMPTS,
    base_delay: float = DEFAULT_BASE_DELAY,
    max_delay: float = DEFAULT_MAX_DELAY,
    should_retry: Callable[[object, int], bool] | None = None,
    delay_for: Callable[[object, int], float] | None = None,
    on_retry: Callable[[object, int, float], None] | None = None,
    sleep: Callable[[float], Awaitable[object]] = asyncio.sleep,
) -> T:
    """Run ``operation`` with capped attempts and exponential backoff.

    ``should_retry(exc, attempt)`` decides whether another attempt is allowed;
    only pass idempotent operations here.
    """
    attempts = max(1, int(max_attempts))
    checker = should_retry or (lambda exc, attempt: provider_error_retryable(exc))
    for attempt in range(1, attempts + 1):
        try:
            return await operation()
        except Exception as exc:  # noqa: BLE001 - predicate decides what is retryable
            if attempt >= attempts or not checker(exc, attempt):
                raise
            delay = (
                delay_for(exc, attempt)
                if delay_for
                else retry_delay_for(exc, attempt, base_delay=base_delay, max_delay=max_delay)
            )
            if on_retry:
                on_retry(exc, attempt, delay)
            await sleep(delay)
    raise AssertionError("unreachable")  # pragma: no cover


def first_matching_code(codes: Iterable[str]) -> str | None:
    for code in codes:
        if code:
            return code
    return None
