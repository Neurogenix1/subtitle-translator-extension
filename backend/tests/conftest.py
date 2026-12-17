import pytest

from app.config import Settings


@pytest.fixture
def settings(tmp_path):
    return Settings(
        api_key="test-secret-key",
        base_url="http://provider.test/v1",
        translate_model="fake-translate-model",
        stt_model="fake-stt-model",
        cache_dir=tmp_path / "cache",
        batch_size=40,
        stt_chunk_seconds=600,
        ytdlp_proxy=None,
        pairing_token_file=tmp_path / ".pairing-token",
        max_request_bytes=16 * 1024 * 1024,
        rate_limit_requests=10000,
        rate_limit_window_seconds=60,
    )
