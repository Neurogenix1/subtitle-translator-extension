"""OpenAI-compatible provider client with safe error mapping. The API key is never logged."""

from __future__ import annotations

import logging
import re
from typing import Any

import httpx

from .config import Settings, is_local_endpoint
from .errors import message as catalog_message
from .retry import parse_retry_after
from .security import redact_text

logger = logging.getLogger("ytst.provider")

_MISSING_KEY = (
    "No API key is configured. Set {role} in backend/.env and restart the backend. "
    "A loopback endpoint such as Ollama, LM Studio or llama.cpp server does not need a key."
)
_MISSING_ENDPOINT = (
    "No endpoint is configured. Set {role} in backend/.env and restart the backend. "
    "Run `uv run python scripts/check_model.py` to verify the setup without downloading anything."
)
_MISSING_MODEL = (
    "{name} is not set in backend/.env. Set a model name for your OpenAI-compatible endpoint, "
    "or set WHISPER_MODEL for local speech-to-text. Run `uv run python scripts/check_model.py` "
    "to verify the setup without downloading anything."
)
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
            (
                f"{model_setting} is missing or was rejected by the AI provider. "
                f"Set a valid {model_setting} in backend/.env, restart the backend, and run "
                "`uv run python scripts/check_model.py`."
            ),
            upstream_status=status,
        )
    suffix = f": {detail}" if detail else ""
    return ProviderError(502, "provider_error", f"AI provider error (HTTP {status}){suffix}"[:320], upstream_status=status)


class ProviderClient:
    """Small async client for /chat/completions and /audio/transcriptions."""

    def __init__(self, settings: Settings):
        self.settings = settings
        # Provider calls are direct; don't let a VPN/system proxy env break them.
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

    def _endpoint(self, role: str) -> str:
        return self.settings.stt_endpoint if role == "stt" else self.settings.translate_endpoint

    def _key(self, role: str) -> str:
        return self.settings.stt_key if role == "stt" else self.settings.translate_key

    def _headers(self, role: str = "translate") -> dict[str, str]:
        key = self._key(role)
        endpoint = self._endpoint(role)
        setting = "STT_API_KEY" if role == "stt" else "TRANSLATE_API_KEY"
        endpoint_setting = "STT_BASE_URL" if role == "stt" else "TRANSLATE_BASE_URL"
        if not key and not is_local_endpoint(endpoint):
            raise ProviderError(503, "not_configured", _MISSING_KEY.format(role=setting))
        if not endpoint:
            raise ProviderError(503, "not_configured", _MISSING_ENDPOINT.format(role=endpoint_setting))
        if key:
            return {"Authorization": f"Bearer {key}"}
        # Ollama, LM Studio and llama.cpp server accept requests without a key.
        return {}

    async def _request(self, method: str, path: str, *, role: str, model_setting: str, **kwargs: Any) -> httpx.Response:
        headers = self._headers(role)
        url = self._endpoint(role).rstrip("/") + path
        try:
            resp = await self._client.request(method, url, headers=headers, **kwargs)
        except httpx.TimeoutException:
            raise ProviderError(504, "request_timeout", catalog_message("request_timeout", "en")) from None
        except httpx.HTTPError:
            raise ProviderError(502, "provider_unreachable", catalog_message("provider_unreachable", "en")) from None
        if resp.status_code >= 400:
            raise _map_http_error(resp, model_setting)
        return resp

    async def _post(self, path: str, *, role: str = "translate", model_setting: str = "TRANSLATE_MODEL", **kwargs: Any) -> httpx.Response:
        return await self._request("POST", path, role=role, model_setting=model_setting, **kwargs)

    async def _get(self, path: str, *, role: str = "translate", model_setting: str = "TRANSLATE_MODEL") -> httpx.Response:
        return await self._request("GET", path, role=role, model_setting=model_setting)

    async def list_models(self, role: str = "translate") -> list[str]:
        """Return model ids from an OpenAI-compatible /models endpoint."""
        setting = "STT_MODEL" if role == "stt" else "TRANSLATE_MODEL"
        resp = await self._get("/models", role=role, model_setting=setting)
        try:
            data = resp.json()
        except ValueError:
            raise ProviderError(502, "provider_bad_response", catalog_message("provider_bad_response", "en")) from None
        items: Any = data
        if isinstance(data, dict):
            items = data.get("data") or data.get("models") or []
        ids: list[str] = []
        if isinstance(items, list):
            for item in items:
                if isinstance(item, str):
                    ids.append(item)
                elif isinstance(item, dict):
                    value = item.get("id") or item.get("name") or item.get("model")
                    if value:
                        ids.append(str(value))
        return sorted(dict.fromkeys(ids))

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
        resp = await self._post("/chat/completions", role="translate", model_setting="TRANSLATE_MODEL", json=payload)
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
            raise ProviderError(503, "model_not_found", _MISSING_MODEL.format(name="STT_MODEL or WHISPER_MODEL"))
        files = {"file": (filename, data, mime)}
        for attempt in range(2):
            form = {
                "model": self.settings.stt_model,
                "response_format": "verbose_json" if attempt == 0 else "json",
            }
            try:
                resp = await self._post(
                    "/audio/transcriptions",
                    role="stt",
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
        raise ProviderError(502, "provider_error", "Provider transcription failed.")  # pragma: no cover
