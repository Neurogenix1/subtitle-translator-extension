import asyncio
import json

import httpx
import pytest

from app.provider import ProviderClient, ProviderError


async def make_client(settings, handler):
    client = ProviderClient(settings)
    await client._client.aclose()
    client._client = httpx.AsyncClient(transport=httpx.MockTransport(handler), trust_env=False)
    return client


def test_chat_success(settings):
    def handler(request):
        assert request.headers["authorization"] == "Bearer test-secret-key"
        body = json.loads(request.content)
        assert body["model"] == "fake-translate-model"
        assert body["temperature"] == 0.2
        return httpx.Response(200, json={"choices": [{"message": {"content": "[1] سلام"}}]})

    async def run():
        client = await make_client(settings, handler)
        try:
            return await client.chat([{"role": "user", "content": "[1] hi"}], max_tokens=100)
        finally:
            await client.aclose()

    assert asyncio.run(run()) == "[1] سلام"


@pytest.mark.parametrize(
    ("upstream", "expected_status", "expected_code"),
    [
        (401, 401, "provider_auth"),
        (403, 401, "provider_auth"),
        (402, 402, "quota_exceeded"),
        (429, 429, "quota_exceeded"),
        (500, 502, "provider_error"),
    ],
)
def test_chat_error_mapping_and_no_key_leak(settings, upstream, expected_status, expected_code):
    def handler(request):
        return httpx.Response(upstream, json={"error": {"message": "upstream problem"}})

    async def run():
        client = await make_client(settings, handler)
        try:
            await client.chat([{"role": "user", "content": "hi"}], max_tokens=10)
        finally:
            await client.aclose()

    with pytest.raises(ProviderError) as exc_info:
        asyncio.run(run())
    err = exc_info.value
    assert err.status_code == expected_status
    assert err.code == expected_code
    assert "test-secret-key" not in err.message
    assert "test-secret-key" not in str(err)
    if upstream in (401, 403):
        assert "TRANSLATE_API_KEY" in err.message

    assert "GAPGPT_API_KEY" not in err.message


def test_missing_key_is_not_configured(tmp_path):
    from app.config import Settings

    settings = Settings(api_key="", translate_model="m", stt_model="s", cache_dir=tmp_path)

    async def run():
        client = ProviderClient(settings)
        try:
            await client.chat([{"role": "user", "content": "hi"}], max_tokens=10)
        finally:
            await client.aclose()

    with pytest.raises(ProviderError) as exc_info:
        asyncio.run(run())
    assert exc_info.value.status_code == 503
    assert exc_info.value.code == "not_configured"
    assert "TRANSLATE_API_KEY" in exc_info.value.message
    assert "GAPGPT_API_KEY" not in exc_info.value.message


def test_missing_endpoint_is_not_configured(tmp_path):
    from app.config import Settings

    settings = Settings(
        api_key="test-key",
        translate_model="m",
        stt_model="s",
        cache_dir=tmp_path / "cache",
    )

    async def run():
        client = ProviderClient(settings)
        try:
            await client.chat([{"role": "user", "content": "hi"}], max_tokens=10)
        finally:
            await client.aclose()

    with pytest.raises(ProviderError) as exc_info:
        asyncio.run(run())
    assert exc_info.value.status_code == 503
    assert exc_info.value.code == "not_configured"
    assert "TRANSLATE_BASE_URL" in exc_info.value.message


def test_provider_unreachable(settings):
    def handler(request):
        raise httpx.ConnectError("refused", request=request)

    async def run():
        client = await make_client(settings, handler)
        try:
            await client.chat([{"role": "user", "content": "hi"}], max_tokens=10)
        finally:
            await client.aclose()

    with pytest.raises(ProviderError) as exc_info:
        asyncio.run(run())
    assert exc_info.value.code == "provider_unreachable"
    assert exc_info.value.status_code == 502


def test_transcribe_falls_back_to_json_when_verbose_json_rejected(settings):
    seen = []

    def handler(request):
        body = request.content
        seen.append(body)
        if b'name="response_format"' in body and b"verbose_json" in body:
            return httpx.Response(400, json={"error": {"message": "response_format verbose_json is not supported"}})
        return httpx.Response(200, json={"text": "hello world"})

    async def run():
        client = await make_client(settings, handler)
        try:
            return await client.transcribe("chunk.mp3", b"fake-mp3-bytes")
        finally:
            await client.aclose()

    result = asyncio.run(run())
    assert result == {"text": "hello world"}
    assert len(seen) == 2
    assert b"verbose_json" in seen[0]
    assert b"verbose_json" not in seen[1]
    assert b"fake-stt-model" in seen[1]
    assert b'filename="chunk.mp3"' in seen[1]


def test_transcribe_verbose_json_success(settings):
    def handler(request):
        return httpx.Response(200, json={"text": "hi", "segments": [{"start": 0, "end": 1, "text": "hi"}], "language": "english"})

    async def run():
        client = await make_client(settings, handler)
        try:
            return await client.transcribe("chunk.mp3", b"fake")
        finally:
            await client.aclose()

    result = asyncio.run(run())
    assert result["segments"][0]["text"] == "hi"
