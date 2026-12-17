"""OpenAI-compatible GapGPT client with safe error mapping. The API key is never logged."""

from __future__ import annotations

import logging
import re
from typing import Any

import httpx

from .config import Settings
from .errors import message as catalog_message
from .retry import parse_retry_after
from .security import redact_text

logger = logging.getLogger("ytst.provider")

_MISSING_KEY = "GAPGPT_API_KEY is missing from backend/.env. Add it and restart the backend."
_MISSING_MODEL = "{name} is not set in backend/.env. Run `uv run python scripts/feasibility.py` and restart the backend."
_MODEL_ERROR_RE = re.compile(
    r"(model[^.\n]{0,80}(not found|does not exist|doesn't exist|not exist|unknown|invalid|unsupported|not available))"
    r"|((invalid|unknown|unsupported|no such)\s+model)",
    re.IGNORECASE,
)


class ProviderError(Exception):
    def __init__(
        self,
        status_code: int,
        code: str,
        message: str,
        *,
        upstream_status: int | None = None,
        retry_after: float | None = None,
    ):
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message
        self.upstream_status = upstream_status
        self.retry_after = retry_after


def _detail_from_response(resp: httpx.Response) -> str:
    try:
        data = resp.json()
    except ValueError:
        return " ".join(resp.text.split())[:240]
    if isinstance(data, dict):
        err = data.get("error")
        if isinstance(err, dict):
            text = err.get("message") or err.get("code") or err.get("type")
            if text:
                return str(text)[:240]
        if isinstance(err, str) and err:
            return err[:240]
        detail = data.get("detail") or data.get("message")
        if detail:
            return str(detail)[:240]
    return " ".join(resp.text.split())[:240]


def _model_not_found(detail: str) -> bool:
    return bool(detail and _MODEL_ERROR_RE.search(detail))


def _map_http_error(resp: httpx.Response, model_setting: str = "TRANSLATE_MODEL") -> ProviderError:
    status = resp.status_code
    detail = redact_text(_detail_from_response(resp))
    if status in (401, 403):
        return ProviderError(
            401,
            "provider_auth",
            catalog_message("provider_auth", "en"),
            upstream_status=status,
        )
    if status == 402:
        return ProviderError(
            402,
            "quota_exceeded",
            catalog_message("quota_exceeded", "en", "payment"),
            upstream_status=status,
        )
    if status == 429:
        retry_after = parse_retry_after(resp.headers.get("retry-after"))
        return ProviderError(
            429,
            "quota_exceeded",
            catalog_message("quota_exceeded", "en", "rate_limit"),
            upstream_status=status,
            retry_after=retry_after,
        )
    if status in (408, 504):
        return ProviderError(
            504,
            "request_timeout",
            catalog_message("request_timeout", "en"),
            upstream_status=status,
        )
    if status in (502, 503):
        return ProviderError(
            502,
            "provider_unreachable",
            catalog_message("provider_unreachable", "en"),
            upstream_status=status,
        )
    if status in (400, 404, 422) and _model_not_found(detail):
        return ProviderError(
            status if status in (400, 404) else 400,
            "model_not_found",
            f"{model_setting} is missing or was rejected by GapGPT. Set a valid {model_setting} in backend/.env and restart the backend.",
            upstream_status=status,
        )
    suffix = f": {detail}" if detail else ""
    return ProviderError(502, "provider_error", f"GapGPT error (HTTP {status}){suffix}"[:320], upstream_status=status)


class ProviderClient:
    """Small async client for /chat/completions and /audio/transcriptions."""

    def __init__(self, settings: Settings):
        self.settings = settings
        # GapGPT is reachable directly; don't let a VPN/system proxy env break it.
        self._client = httpx.AsyncClient(
            timeout=httpx.Timeout(120.0, connect=10.0),
            trust_env=False,
            follow_redirects=True,
        )

    async def __aenter__(self) -> "ProviderClient":
        return self

    async def __aexit__(self, *exc_info: object) -> None:
        await self.aclose()

    async def aclose(self) -> None:
        await self._client.aclose()

    def _headers(self) -> dict[str, str]:
        if not self.settings.api_key:
            raise ProviderError(503, "not_configured", _MISSING_KEY)
        return {"Authorization": f"Bearer {self.settings.api_key}"}

    async def _post(self, path: str, *, model_setting: str = "TRANSLATE_MODEL", **kwargs: Any) -> httpx.Response:
        headers = self._headers()
        url = self.settings.base_url.rstrip("/") + path
        try:
            resp = await self._client.post(url, headers=headers, **kwargs)
        except httpx.TimeoutException:
            raise ProviderError(504, "request_timeout", catalog_message("request_timeout", "en")) from None
        except httpx.HTTPError:
            raise ProviderError(502, "provider_unreachable", catalog_message("provider_unreachable", "en")) from None
        if resp.status_code >= 400:
            raise _map_http_error(resp, model_setting)
        return resp

    async def chat(self, messages: list[dict[str, str]], *, max_tokens: int) -> str:
        if not self.settings.translate_model:
            raise ProviderError(
                503,
                "model_not_found",
                _MISSING_MODEL.format(name="TRANSLATE_MODEL"),
            )
        payload = {
            "model": self.settings.translate_model,
            "messages": messages,
            "temperature": 0.2,
            "max_tokens": max_tokens,
        }
        resp = await self._post("/chat/completions", model_setting="TRANSLATE_MODEL", json=payload)
        try:
            data = resp.json()
            content = data["choices"][0]["message"]["content"]
        except (ValueError, KeyError, IndexError, TypeError):
            raise ProviderError(502, "provider_bad_response", catalog_message("provider_bad_response", "en")) from None
        if isinstance(content, list):  # some compatible providers return content parts
            content = "".join(str(part.get("text", "")) for part in content if isinstance(part, dict))
        if not isinstance(content, str) or not content.strip():
            raise ProviderError(502, "provider_bad_response", catalog_message("provider_bad_response", "en"))
        return content

    async def transcribe(self, filename: str, data: bytes, mime: str = "audio/mpeg") -> dict:
        if not self.settings.stt_model:
            raise ProviderError(503, "model_not_found", _MISSING_MODEL.format(name="STT_MODEL"))
        files = {"file": (filename, data, mime)}
        for attempt in range(2):
            form = {
                "model": self.settings.stt_model,
                "response_format": "verbose_json" if attempt == 0 else "json",
            }
            try:
                resp = await self._post(
                    "/audio/transcriptions",
                    model_setting="STT_MODEL",
                    data=form,
                    files=files,
                )
            except ProviderError as exc:
                # Some transcribe models only support response_format=json; retry once without timestamps.
                if attempt == 0 and exc.upstream_status == 400 and exc.code != "model_not_found":
                    logger.info("STT rejected verbose_json (HTTP 400); retrying with json")
                    continue
                raise
            try:
                payload = resp.json()
            except ValueError:
                payload = {"text": resp.text}
            if not isinstance(payload, dict):
                payload = {"text": str(payload)}
            return payload
        raise ProviderError(502, "provider_error", "GapGPT transcription failed.")  # pragma: no cover
