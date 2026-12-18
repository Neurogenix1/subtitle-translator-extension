"""Backend settings. Secrets are read ONLY from backend/.env."""

from __future__ import annotations

import json
import os
import re
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path

from dotenv import dotenv_values

BACKEND_DIR = Path(__file__).resolve().parent.parent
ENV_PATH = BACKEND_DIR / ".env"
# No provider is hardcoded as a default endpoint. Configure TRANSLATE_BASE_URL /
# STT_BASE_URL (or legacy shared GAPGPT_BASE_URL) in backend/.env.
DEFAULT_EXTENSION_ORIGIN = "chrome-extension://ckldmdnnfjdpaedipbnddjkgecjlihdn"
YOUTUBE_ORIGIN = "https://www.youtube.com"
DEFAULT_PAIRING_TOKEN_FILE = BACKEND_DIR / ".pairing-token"
_EXTENSION_ORIGIN_RE = re.compile(r"^chrome-extension://[a-p]{32}$")


def normalize_extension_origin(value: object) -> str:
    """Accept only a concrete chrome-extension:// origin; never a wildcard."""
    origin = str(value or "").strip().lower()
    if _EXTENSION_ORIGIN_RE.fullmatch(origin):
        return origin
    return DEFAULT_EXTENSION_ORIGIN


def is_local_endpoint(url: str) -> bool:
    """True for loopback OpenAI-compatible endpoints, which usually need no API key."""
    try:
        host = (urllib.parse.urlparse(str(url or "")).hostname or "").lower()
    except ValueError:
        return False
    return host in {"127.0.0.1", "localhost", "::1"}


def _env_bool(value: str, default: bool = False) -> bool:
    text = str(value or "").strip().lower()
    if not text:
        return default
    return text in {"1", "true", "yes", "on"}


def detect_system_proxy() -> str | None:
    """Best-effort proxy for YouTube access only (YTDLP_PROXY/HTTPS_PROXY/HTTP_PROXY, else Windows proxy)."""
    for name in ("YTDLP_PROXY", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"):
        value = os.environ.get(name)
        if value:
            return value
    if os.name == "nt":
        try:
            import winreg

            with winreg.OpenKey(
                winreg.HKEY_CURRENT_USER,
                r"Software\Microsoft\Windows\CurrentVersion\Internet Settings",
            ) as key:
                enabled, _ = winreg.QueryValueEx(key, "ProxyEnable")
                server, _ = winreg.QueryValueEx(key, "ProxyServer")
            if enabled and server:
                server = str(server)
                if "=" in server:  # "http=host:port;https=host:port"
                    parts = dict(p.split("=", 1) for p in server.split(";") if "=" in p)
                    server = parts.get("https") or parts.get("http") or ""
                if server:
                    return server if "://" in server else "http://" + server
        except OSError:
            pass
    proxies = urllib.request.getproxies()
    return proxies.get("https") or proxies.get("http")


def _read_env(path: Path) -> dict[str, str]:
    if not path.exists():
        return {}
    raw = dotenv_values(path)
    return {k: (v or "").strip() for k, v in raw.items() if k}


def _positive_int(value: str, default: int, low: int, high: int) -> int:
    try:
        return max(low, min(high, int(value)))
    except (TypeError, ValueError):
        return default


MAX_GLOSSARY_ENTRIES = 200


def _parse_glossary(value: str) -> dict[str, str]:
    """Parse the optional GLOSSARY setting.

    Accepted forms:
      - JSON object: {"API": "API", "LLM": "مدل زبانی"}
      - one term per line: API => API, LLM -> مدل زبانی, GPU = پردازنده گرافیکی
    Invalid or oversized entries are ignored instead of failing startup.
    """
    text = str(value or "").strip()
    if not text:
        return {}
    pairs: list[tuple[object, object]] = []
    if text.startswith("{"):
        try:
            data = json.loads(text)
        except ValueError:
            data = None
        if isinstance(data, dict):
            pairs = list(data.items())
    if not pairs:
        for line in re.split(r"[\n;]+", text):
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            for separator in ("=>", "->", "="):
                if separator in line:
                    term, translation = line.split(separator, 1)
                    pairs.append((term, translation))
                    break
    glossary: dict[str, str] = {}
    for raw_term, raw_translation in pairs:
        term = str(raw_term).strip().strip("\"'")
        translation = str(raw_translation).strip().strip("\"'")
        if not term or not translation or len(term) > 80 or len(translation) > 200:
            continue
        glossary[term] = translation
        if len(glossary) >= MAX_GLOSSARY_ENTRIES:
            break
    return glossary


@dataclass(frozen=True)
class Settings:
    # Legacy shared fallback for both roles (kept for backward compatibility).
    api_key: str = field(default="", repr=False)
    base_url: str = ""
    # Per-role OpenAI-compatible endpoints. Empty means "use the shared value".
    translate_base_url: str = ""
    translate_api_key: str = field(default="", repr=False)
    stt_base_url: str = ""
    stt_api_key: str = field(default="", repr=False)
    translate_model: str = ""
    stt_model: str = ""
    # Local faster-whisper: a model folder or a model name. Downloads are opt-in.
    whisper_model: str = ""
    whisper_device: str = "auto"
    whisper_compute_type: str = "default"
    whisper_model_approx_mb: int = 0
    allow_model_download: bool = False
    cache_dir: Path = BACKEND_DIR / "cache"
    batch_size: int = 40
    stt_chunk_seconds: int = 600
    max_video_minutes: int = 120
    ytdlp_proxy: str | None = None
    ytdlp_cookie_file: str | None = None
    ytdlp_cookies_from_browser: str | None = None
    glossary: dict[str, str] = field(default_factory=dict)
    pairing_token_file: Path = DEFAULT_PAIRING_TOKEN_FILE
    extension_origin: str = DEFAULT_EXTENSION_ORIGIN
    max_request_bytes: int = 16 * 1024 * 1024
    rate_limit_requests: int = 120
    rate_limit_window_seconds: int = 60

    @property
    def translate_endpoint(self) -> str:
        return (self.translate_base_url or self.base_url or "").rstrip("/")

    @property
    def stt_endpoint(self) -> str:
        return (self.stt_base_url or self.base_url or "").rstrip("/")

    @property
    def translate_key(self) -> str:
        return self.translate_api_key or self.api_key

    @property
    def stt_key(self) -> str:
        return self.stt_api_key or self.api_key

    @property
    def stt_local(self) -> bool:
        return bool(self.whisper_model)

    @property
    def has_key(self) -> bool:
        """True when credentials or a local endpoint/model are configured.

        The name is kept for the existing /status contract; local endpoints and
        local faster-whisper do not require an API key.
        """
        return bool(
            self.translate_key
            or self.stt_key
            or self.whisper_model
            or is_local_endpoint(self.translate_endpoint)
            or is_local_endpoint(self.stt_endpoint)
        )

    @property
    def provider_ready(self) -> bool:
        translate_endpoint = self.translate_endpoint
        stt_endpoint = self.stt_endpoint
        translate_ready = (
            bool(self.translate_model)
            and bool(translate_endpoint)
            and bool(self.translate_key or is_local_endpoint(translate_endpoint))
        )
        stt_ready = self.stt_local or (
            bool(self.stt_model)
            and bool(stt_endpoint)
            and bool(self.stt_key or is_local_endpoint(stt_endpoint))
        )
        return translate_ready and stt_ready


def load_settings(env_path: Path = ENV_PATH) -> Settings:
    env = _read_env(env_path)
    cache_value = env.get("CACHE_DIR") or "cache"
    cache_dir = Path(cache_value)
    if not cache_dir.is_absolute():
        cache_dir = BACKEND_DIR / cache_dir
    proxy = env.get("YTDLP_PROXY") or detect_system_proxy()
    cookie_file = env.get("YTDLP_COOKIE_FILE") or None
    if cookie_file and not Path(cookie_file).is_absolute():
        cookie_file = str(BACKEND_DIR / cookie_file)
    token_file = Path(env.get("PAIRING_TOKEN_FILE") or ".pairing-token")
    if not token_file.is_absolute():
        token_file = BACKEND_DIR / token_file
    api_key = env.get("GAPGPT_API_KEY", "")
    legacy_base_url = (env.get("GAPGPT_BASE_URL") or "").rstrip("/")
    base_url = legacy_base_url
    return Settings(
        api_key=api_key,
        base_url=base_url,
        translate_base_url=(env.get("TRANSLATE_BASE_URL") or base_url).rstrip("/"),
        translate_api_key=env.get("TRANSLATE_API_KEY", "") or api_key,
        stt_base_url=(env.get("STT_BASE_URL") or base_url).rstrip("/"),
        stt_api_key=env.get("STT_API_KEY", "") or api_key,
        translate_model=env.get("TRANSLATE_MODEL", ""),
        stt_model=env.get("STT_MODEL", ""),
        whisper_model=env.get("WHISPER_MODEL", ""),
        whisper_device=env.get("WHISPER_DEVICE", "") or "auto",
        whisper_compute_type=env.get("WHISPER_COMPUTE_TYPE", "") or "default",
        whisper_model_approx_mb=_positive_int(env.get("WHISPER_MODEL_APPROX_MB", ""), 0, 0, 1_000_000),
        allow_model_download=_env_bool(env.get("ALLOW_MODEL_DOWNLOAD", ""), False),
        cache_dir=cache_dir,
        batch_size=_positive_int(env.get("BATCH_SIZE", ""), 40, 1, 40),
        stt_chunk_seconds=_positive_int(env.get("STT_CHUNK_SECONDS", ""), 600, 30, 1200),
        max_video_minutes=_positive_int(env.get("MAX_VIDEO_MINUTES", ""), 120, 1, 1440),
        ytdlp_proxy=proxy,
        ytdlp_cookie_file=cookie_file,
        ytdlp_cookies_from_browser=env.get("YTDLP_COOKIES_FROM_BROWSER") or None,
        glossary=_parse_glossary(env.get("GLOSSARY", "")),
        pairing_token_file=token_file,
        extension_origin=normalize_extension_origin(env.get("EXTENSION_ORIGIN")),
        max_request_bytes=_positive_int(env.get("MAX_REQUEST_BYTES", ""), 16 * 1024 * 1024, 64, 64 * 1024 * 1024),
        rate_limit_requests=_positive_int(env.get("RATE_LIMIT_REQUESTS", ""), 120, 1, 100_000),
        rate_limit_window_seconds=_positive_int(env.get("RATE_LIMIT_WINDOW_SECONDS", ""), 60, 1, 3600),
    )


@lru_cache
def get_settings() -> Settings:
    return load_settings()
