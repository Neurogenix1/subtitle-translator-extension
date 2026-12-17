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
    )
