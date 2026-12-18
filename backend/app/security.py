"""Security helpers for the local backend (Security Stages 2-3).

- Pairing token generated on first run and stored in a gitignored file.
- Constant-time bearer-token authentication middleware.
- Request size limits and a small in-memory sliding-window rate limiter.
- Log/error redaction for API keys, pairing tokens, cookies, proxy credentials
  and URLs containing query tokens.
- Safe startup warnings for local cookie files and browser cookie extraction.
"""

from __future__ import annotations

import hmac
import hashlib
import json
import logging
import math
import os
import re
import secrets
import threading
import time
import traceback
from collections import deque
from pathlib import Path
from typing import Any, Callable, Iterable
from urllib.parse import unquote, urlsplit

from starlette.datastructures import Headers

from .config import BACKEND_DIR
from .errors import message as catalog_message

REDACTED = "<redacted>"

_SECRETS: set[str] = set()
_SECRETS_LOCK = threading.Lock()


def register_secrets(values: Iterable[object]) -> None:
    """Register exact secret values (in memory only) for error/log redaction."""
    cleaned = {str(value) for value in values if isinstance(value, str) and len(value.strip()) >= 4}
    if not cleaned:
        return
    with _SECRETS_LOCK:
        _SECRETS.update(cleaned)


def collect_secrets(settings: object, extra: Iterable[object] = ()) -> list[str]:
    """Return secret values derived from settings that must never be logged/echoed."""
    values: list[object] = list(extra)
    for attr in ("api_key", "ytdlp_proxy"):
        value = getattr(settings, attr, None)
        if isinstance(value, str) and value:
            values.append(value)
    for url_value in (getattr(settings, "ytdlp_proxy", None), getattr(settings, "base_url", None)):
        if not isinstance(url_value, str) or not url_value:
            continue
        try:
            parsed = urlsplit(url_value)
        except ValueError:
            continue
        if parsed.username:
            values.append(unquote(parsed.username))
        if parsed.password:
            values.append(unquote(parsed.password))
        if parsed.username or parsed.password:
            values.append(f"{parsed.username or ''}:{parsed.password or ''}")
    cleaned = [str(value) for value in values if isinstance(value, str) and value]
    register_secrets(cleaned)
    return cleaned


def cookie_safety_warnings(settings: object, default_cookie_file: Path | None = None) -> list[str]:
    """Return static startup warnings for cookie-based YouTube access.

    Messages never include cookie contents, configured browser profile names or
    user-specific absolute paths; only the fixed setting names/file labels.
    """
    warnings: list[str] = []
    cookie_file = getattr(settings, "ytdlp_cookie_file", None)
    browser_source = getattr(settings, "ytdlp_cookies_from_browser", None)
    has_cookie_file = isinstance(cookie_file, str) and bool(cookie_file.strip())
    has_browser_source = isinstance(browser_source, str) and bool(browser_source.strip())
    default_path = Path(default_cookie_file) if default_cookie_file is not None else BACKEND_DIR / "cookies.txt"

    if has_cookie_file:
        path = Path(cookie_file)
        if path.is_file():
            warnings.append(
                "YTDLP_COOKIE_FILE is configured and the cookie file exists. "
                "It may contain YouTube session cookies: keep it private, never commit or share it, "
                "and prefer a secondary YouTube account."
            )
        else:
            warnings.append(
                "YTDLP_COOKIE_FILE is configured but the cookie file was not found; "
                "yt-dlp will run without cookies."
            )
    elif default_path.is_file():
        warnings.append(
            "backend/cookies.txt exists on disk but YTDLP_COOKIE_FILE is not set, so it is not used. "
            "It may contain YouTube session cookies: keep it private, never commit it, or delete it if unused."
        )

    if has_browser_source:
        if has_cookie_file:
            warnings.append(
                "YTDLP_COOKIES_FROM_BROWSER is set but ignored because YTDLP_COOKIE_FILE takes precedence. "
                "Use a secondary YouTube account for any cookie source and never commit browser profiles."
            )
        else:
            warnings.append(
                "YTDLP_COOKIES_FROM_BROWSER is set: yt-dlp may read cookies from a local browser profile. "
                "Use a secondary YouTube account and never commit browser profiles or cookie files."
            )
    return warnings


_URL_USERINFO_RE = re.compile(
    r"\b([a-z][a-z0-9+.-]*://)([^/\s:@]+)(?::([^/\s@]*))?@", re.IGNORECASE
)
_QUERY_PARAM_RE = re.compile(r"([?&][^\s=&#\"']+)=([^&#\s\"']*)")
_HEADER_LINE_RE = re.compile(
    r"\b(Authorization|Proxy-Authorization|Cookie|Set-Cookie)\s*:\s*[^\r\n]+", re.IGNORECASE
)
_AUTH_SCHEME_RE = re.compile(r"\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}", re.IGNORECASE)
_KEY_SHAPE_RE = re.compile(
    r"\b(?:sk|pk|rk|gsk|ghp|gho|ghu|github_pat|xox[baprs]|AIza)[-_A-Za-z0-9]{8,}\b"
)
_ASSIGNMENT_RE = re.compile(
    r"\b((?:GAPGPT|TRANSLATE|STT|WHISPER|OPENAI|ANTHROPIC|GOOGLE|YOUTUBE|GEMINI)_?(?:API_KEY|TOKEN|SECRET|COOKIE_FILE)"
    r"|API_KEY|ACCESS_TOKEN|REFRESH_TOKEN|AUTH_TOKEN|PAIRING_TOKEN|PAIRING_TOKEN_FILE"
    r"|PASSWORD|PASSWD|SECRET|AUTHORIZATION|COOKIE|SET_COOKIE|COOKIE_FILE"
    r"|YTDLP_PROXY|HTTPS_PROXY|HTTP_PROXY|YTDLP_COOKIE_FILE|YTDLP_COOKIES_FROM_BROWSER)"
    r"\s*([=:])\s*([^\s,;]+)",
    re.IGNORECASE,
)
_JSON_SECRET_RE = re.compile(
    r'("(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|pairing[_-]?token|'
    r'token|secret|password|passwd|cookie|cookies|authorization|proxy)"\s*:\s*")([^"]*)(")',
    re.IGNORECASE,
)
_URL_QUERY_RE = re.compile(r"([a-z][a-z0-9+.-]*://[^\s\"'<>?]+)\?[^\s\"'<>]*", re.IGNORECASE)


def redact_text(value: object, secrets_override: Iterable[object] | None = None) -> str:
    """Redact secrets, credentials, cookies and URL query tokens from text."""
    text = "" if value is None else str(value)
    if not text:
        return text
    with _SECRETS_LOCK:
        exact = set(_SECRETS)
    if secrets_override:
        exact.update(str(item) for item in secrets_override if isinstance(item, str) and len(item) >= 4)
    for secret in sorted(exact, key=len, reverse=True):
        if secret and secret in text:
            text = text.replace(secret, REDACTED)
    text = _URL_USERINFO_RE.sub(lambda m: f"{m.group(1)}{REDACTED}@", text)
    # Redact every query parameter value in URLs/logged request lines.
    text = _URL_QUERY_RE.sub(lambda m: f"{m.group(1)}?{REDACTED}", text)
    text = _QUERY_PARAM_RE.sub(lambda m: f"{m.group(1)}={REDACTED}", text)
    text = _HEADER_LINE_RE.sub(lambda m: f"{m.group(1)}: {REDACTED}", text)
    text = _AUTH_SCHEME_RE.sub(lambda m: f"{m.group(1)} {REDACTED}", text)
    text = _KEY_SHAPE_RE.sub(REDACTED, text)
    text = _ASSIGNMENT_RE.sub(lambda m: f"{m.group(1)}{m.group(2)}{REDACTED}", text)
    text = _JSON_SECRET_RE.sub(lambda m: f"{m.group(1)}{REDACTED}{m.group(3)}", text)
    return text


def _redact_arg(value: Any) -> Any:
    if isinstance(value, str):
        return redact_text(value)
    if isinstance(value, tuple):
        return tuple(_redact_arg(item) for item in value)
    if isinstance(value, list):
        return [_redact_arg(item) for item in value]
    if isinstance(value, dict):
        return {key: _redact_arg(item) for key, item in value.items()}
    return value


class RedactingFilter(logging.Filter):
    """Logging filter that redacts message args and exception tracebacks."""

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.msg, str):
            record.msg = redact_text(record.msg)
        if record.args:
            record.args = _redact_arg(record.args)
        if record.exc_info:
            formatted = "".join(traceback.format_exception(*record.exc_info))
            record.exc_text = redact_text(formatted).rstrip()
            record.exc_info = None
        elif record.exc_text:
            record.exc_text = redact_text(record.exc_text)
        if record.stack_info:
            record.stack_info = redact_text(record.stack_info)
        return True


_LOG_FILTER = RedactingFilter()
_INSTALLED_FILTERS: set[int] = set()


def _attach_filter(target: Any) -> None:
    identity = id(target)
    if identity in _INSTALLED_FILTERS:
        return
    try:
        if _LOG_FILTER not in target.filters:
            target.addFilter(_LOG_FILTER)
        _INSTALLED_FILTERS.add(identity)
    except Exception:
        pass


def install_log_redaction() -> None:
    """Attach the redacting filter to the root, app, uvicorn and HTTP loggers/handlers."""
    root = logging.getLogger()
    _attach_filter(root)
    for handler in root.handlers:
        _attach_filter(handler)
    prefixes = ("ytst", "uvicorn", "httpx", "httpcore", "yt_dlp")
    for logger in list(logging.Logger.manager.loggerDict.values()):
        if not isinstance(logger, logging.Logger):
            continue
        if logger.name in ("uvicorn", "uvicorn.access", "uvicorn.error") or logger.name.startswith(prefixes):
            _attach_filter(logger)
            for handler in logger.handlers:
                _attach_filter(handler)


def generate_pairing_token() -> str:
    return secrets.token_urlsafe(32)


def load_or_create_pairing_token(path: str | os.PathLike[str]) -> str:
    """Read the pairing token or generate and save one (0600 where supported)."""
    token_path = Path(path)
    if token_path.exists():
        try:
            existing = token_path.read_text(encoding="utf-8").strip()
        except OSError as exc:
            raise RuntimeError("Could not read the pairing token file.") from exc
        if existing:
            register_secrets([existing])
            return existing
    token_path.parent.mkdir(parents=True, exist_ok=True)
    token = generate_pairing_token()
    try:
        fd = os.open(token_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        try:
            existing = token_path.read_text(encoding="utf-8").strip()
        except OSError as exc:
            raise RuntimeError("Could not read the pairing token file.") from exc
        if existing:
            register_secrets([existing])
            return existing
        # Empty file: replace it with a fresh token.
        token_path.write_text(token + "\n", encoding="utf-8")
    else:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(token + "\n")
    try:
        os.chmod(token_path, 0o600)
    except OSError:
        pass
    register_secrets([token])
    return token


class PairingTokenStore:
    """Lazy, thread-safe holder for the pairing token file."""

    def __init__(self, path: Path):
        self.path = Path(path)
        self._token: str | None = None
        self._lock = threading.Lock()

    def get(self) -> str:
        if self._token:
            return self._token
        with self._lock:
            if not self._token:
                token = load_or_create_pairing_token(self.path)
                register_secrets([token])
                self._token = token
            return self._token


def parse_bearer_token(values: list[str]) -> str | None:
    """Return the token from a single well-formed `Authorization: Bearer ...` header."""
    if len(values) != 1:
        return None
    raw = str(values[0] or "").strip()
    parts = raw.split(None, 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        return None
    token = parts[1].strip()
    if not token or any(char.isspace() for char in token):
        return None
    return token


def tokens_match(provided: str, expected: str) -> bool:
    """Constant-time token comparison (hash to equal-length digests first)."""
    provided_digest = hashlib.sha256(str(provided).encode("utf-8")).digest()
    expected_digest = hashlib.sha256(str(expected).encode("utf-8")).digest()
    return hmac.compare_digest(provided_digest, expected_digest)


class SlidingWindowRateLimiter:
    """Basic in-memory per-client sliding-window rate limiter."""

    def __init__(self, max_requests: int, window_seconds: float, clock: Callable[[], float] | None = None):
        self.max_requests = max(1, int(max_requests))
        self.window_seconds = max(0.001, float(window_seconds))
        self._clock = clock or time.monotonic
        self._events: dict[str, deque[float]] = {}
        self._lock = threading.Lock()

    def check(self, key: str) -> tuple[bool, int]:
        now = float(self._clock())
        window = self.window_seconds
        with self._lock:
            queue = self._events.get(key)
            if queue is None:
                queue = deque()
                self._events[key] = queue
            cutoff = now - window
            while queue and queue[0] <= cutoff:
                queue.popleft()
            if len(queue) >= self.max_requests:
                retry_after = max(1, int(math.ceil(queue[0] + window - now)))
                return False, retry_after
            queue.append(now)
            return True, 0

    def reset(self) -> None:
        with self._lock:
            self._events.clear()


async def _send_json(
    send: Callable[[dict[str, Any]], Any],
    status_code: int,
    code: str,
    *,
    message: str | None = None,
    headers: dict[str, str] | None = None,
) -> None:
    payload = {
        "detail": {
            "code": code,
            "message": redact_text(message if message is not None else catalog_message(code, "en")),
        }
    }
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    raw_headers: list[tuple[bytes, bytes]] = [
        (b"content-type", b"application/json; charset=utf-8"),
        (b"content-length", str(len(body)).encode("ascii")),
        (b"cache-control", b"no-store"),
    ]
    for name, value in (headers or {}).items():
        raw_headers.append((str(name).lower().encode("latin-1"), str(value).encode("latin-1")))
    await send({"type": "http.response.start", "status": status_code, "headers": raw_headers})
    await send({"type": "http.response.body", "body": body})


_STATUS_POLL_PATH_RE = re.compile(r"^/generate-subtitles/[^/]+$")


def is_generation_status_poll(method: str, path: str) -> bool:
    """True for GET /generate-subtitles/{job_id} polling requests."""
    return str(method or "").upper() == "GET" and bool(_STATUS_POLL_PATH_RE.fullmatch(str(path or "")))


class PairingAuthMiddleware:
    """Require `Authorization: Bearer <pairing-token>` except for GET /health."""

    def __init__(
        self,
        app: Any,
        token_store: PairingTokenStore,
        limiter: SlidingWindowRateLimiter,
        poll_limiter: SlidingWindowRateLimiter | None = None,
    ):
        self.app = app
        self.token_store = token_store
        self.limiter = limiter
        self.poll_limiter = poll_limiter
        self.logger = logging.getLogger("ytst.security")

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return
        method = str(scope.get("method") or "GET").upper()
        path = str(scope.get("path") or "")
        if method == "GET" and path == "/health":
            await self.app(scope, receive, send)
            return

        client = scope.get("client") or ("local", 0)
        client_key = str(client[0] if client else "local")
        # Generation status polling has its own budget so frequent polls cannot
        # exhaust the shared budget for mutations/auth or other endpoints.
        use_poll_limiter = self.poll_limiter is not None and is_generation_status_poll(method, path)
        limiter = self.poll_limiter if use_poll_limiter else self.limiter
        allowed, retry_after = limiter.check(client_key)
        if not allowed:
            await _send_json(
                send,
                429,
                "rate_limited",
                headers={"Retry-After": str(retry_after)},
            )
            return

        headers = Headers(scope=scope)
        auth_values = headers.getlist("authorization")
        provided = parse_bearer_token(auth_values)
        if provided is None:
            await _send_json(
                send,
                401,
                "pairing_required",
                headers={"WWW-Authenticate": "Bearer"},
            )
            return
        expected = self.token_store.get()
        if not tokens_match(provided, expected):
            await _send_json(send, 403, "pairing_invalid")
            return

        response_started = False

        async def tracked_send(message: dict[str, Any]) -> None:
            nonlocal response_started
            if message.get("type") == "http.response.start":
                response_started = True
            await send(message)

        try:
            await self.app(scope, receive, tracked_send)
        except Exception:
            self.logger.exception("Unhandled backend error")
            if not response_started:
                await _send_json(send, 500, "internal_error")


class RequestSizeLimitMiddleware:
    """Reject request bodies larger than max_bytes (Content-Length and streaming).

    Oversized bodies are rejected before the router runs. Bodies within the
    limit are buffered and replayed so FastAPI never mistakes the size-limit
    signal for a malformed JSON body.
    """

    def __init__(self, app: Any, max_bytes: int):
        self.app = app
        self.max_bytes = max(1, int(max_bytes))

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return
        headers = Headers(scope=scope)
        declared = headers.get("content-length")
        if declared is not None:
            try:
                declared_bytes = int(declared)
            except ValueError:
                declared_bytes = -1
            if declared_bytes > self.max_bytes:
                await _send_json(send, 413, "request_too_large")
                return

        chunks: list[bytes] = []
        received_bytes = 0
        disconnected = False
        while True:
            message = await receive()
            if message.get("type") == "http.disconnect":
                disconnected = True
                break
            if message.get("type") != "http.request":
                continue
            chunk = message.get("body") or b""
            received_bytes += len(chunk)
            if received_bytes > self.max_bytes:
                await _send_json(send, 413, "request_too_large")
                return
            chunks.append(chunk)
            if not message.get("more_body", False):
                break
        body = b"".join(chunks)

        replayed = False

        async def replay_receive() -> dict[str, Any]:
            nonlocal replayed
            if not replayed:
                replayed = True
                if disconnected:
                    return {"type": "http.disconnect"}
                return {"type": "http.request", "body": body, "more_body": False}
            return await receive()

        await self.app(scope, replay_receive, send)
