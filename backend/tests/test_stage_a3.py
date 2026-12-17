from fastapi.testclient import TestClient

import app.main as main

TOKEN = "test-pairing-token-a3-1234567890"


def _seed_cache(store):
    assert store.save_translations("dQw4w9WgXcQ", "fa", {"1": {"text": "سلام"}}) is None
    assert store.save_translations("dQw4w9WgXcQ", "en", {"1": {"text": "hello"}}) is None
    assert store.save_translations("abc12345678", "fa", {"1": {"text": "x"}}) is None
    assert store.save_transcript("dQw4w9WgXcQ", [{"id": 1, "start": 0.0, "end": 1.0, "text": "hello"}]) is None
    assert (
        store.save_transcript_chunk(
            "dQw4w9WgXcQ", 600, 0, {"cues": [{"id": 1, "start": 0.0, "end": 1.0, "text": "hi"}]}, offset=0.0, chunk_dur=600.0
        )
        is None
    )
    assert (
        store.save_transcript_chunk("dQw4w9WgXcQ", 600, 1, {"cues": []}, offset=600.0, chunk_dur=600.0) is None
    )


def _app_and_client(settings):
    settings.pairing_token_file.write_text(TOKEN + "\n", encoding="utf-8")
    app = main.create_app(settings)
    return app


def test_backend_clear_cache_endpoint_clears_all_cache_scopes(settings):
    app = _app_and_client(settings)
    store = app.state.store
    _seed_cache(store)
    assert store.translations_dir.exists()
    assert len(list(store.translations_dir.glob("*.json"))) == 3
    assert len(list(store.generated_dir.glob("*.json"))) == 1
    assert len(list(store.chunks_dir.glob("*.json"))) == 2

    with TestClient(app, headers={"Authorization": f"Bearer {TOKEN}"}) as client:
        resp = client.post("/cache/clear")
        assert resp.status_code == 200, resp.text
        body = resp.json()
        assert body["ok"] is True
        assert body["scope"] == "backend"
        assert body["cleared"] == {"translations": 3, "transcripts": 1, "chunks": 2}
        assert body["total"] == 6

    assert list(store.translations_dir.glob("*.json")) == []
    assert list(store.generated_dir.glob("*.json")) == []
    assert list(store.chunks_dir.glob("*.json")) == []
    assert store.load_translations("dQw4w9WgXcQ", "fa") == {}
    assert store.load_transcript("dQw4w9WgXcQ") is None
    assert store.load_transcript_chunk("dQw4w9WgXcQ", 600, 0) is None


def test_backend_clear_cache_endpoint_reports_zeroes_on_empty_cache(settings):
    app = _app_and_client(settings)
    with TestClient(app, headers={"Authorization": f"Bearer {TOKEN}"}) as client:
        resp = client.post("/cache/clear")
        assert resp.status_code == 200
        body = resp.json()
        assert body["cleared"] == {"translations": 0, "transcripts": 0, "chunks": 0}
        assert body["total"] == 0


def test_backend_clear_cache_requires_pairing_auth_and_keeps_files(settings):
    app = _app_and_client(settings)
    store = app.state.store
    _seed_cache(store)

    with TestClient(app) as anon:
        missing = anon.post("/cache/clear")
        assert missing.status_code == 401
        assert missing.json()["detail"]["code"] == "pairing_required"
        wrong = anon.post("/cache/clear", headers={"Authorization": "Bearer wrong-token"})
        assert wrong.status_code == 403
        assert wrong.json()["detail"]["code"] == "pairing_invalid"

    assert len(list(store.translations_dir.glob("*.json"))) == 3
    assert len(list(store.generated_dir.glob("*.json"))) == 1
    assert len(list(store.chunks_dir.glob("*.json"))) == 2


def test_cache_store_clear_all_ignores_missing_dirs(settings):
    store = main.CacheStore(settings.cache_dir)
    assert store.clear_all() == {"translations": 0, "transcripts": 0, "chunks": 0}
