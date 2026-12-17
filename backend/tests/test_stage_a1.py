"""Stage A1: failed-cue cache semantics, provider attempt budget and in-flight idempotency."""

import asyncio
import json
from dataclasses import replace

import httpx
import pytest
from fastapi.testclient import TestClient

import app.main as main
from app.cache import TRANSLATION_CACHE_VERSION, CacheStore
from app.translate import translate_cues


class FakeChatClient:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = []

    async def chat(self, messages, *, max_tokens):
        self.calls.append({"messages": messages, "max_tokens": max_tokens})
        if not self.responses:
            raise AssertionError("unexpected extra provider call")
        item = self.responses.pop(0)
        if isinstance(item, Exception):
            raise item
        return item(messages) if callable(item) else item


def make_cues(count, start_id=1):
    return [
        {"id": i, "start": float(i * 2), "end": float(i * 2 + 1.5), "text": f"Line {i}"}
        for i in range(start_id, start_id + count)
    ]


def echo_translations(messages):
    lines = messages[1]["content"].splitlines()
    return "\n".join(f"[{line.split(']')[0][1:]}] ترجمه {line.split('] ', 1)[1]}" for line in lines)


def test_failed_cues_are_cached_as_failed_and_retried_selectively(settings):
    store = CacheStore(settings.cache_dir)
    cues = make_cues(3)
    # Top-level batch fails format validation 3 times; per-cue fallback translates
    # cues 1 and 2, then runs out of the 6-attempt budget on cue 3.
    client = FakeChatClient(["bad", "bad", "bad", echo_translations, echo_translations, "bad"])
    warnings = []
    result, cached = asyncio.run(
        translate_cues(
            settings,
            store,
            "video123456",
            "fa",
            cues,
            client=client,
            fallback=True,
            warnings=warnings,
        )
    )
    assert cached is False
    assert len(client.calls) == 6
    assert [cue["text"] for cue in result] == ["ترجمه Line 1", "ترجمه Line 2", "Line 3"]
    assert [cue.get("status") for cue in result] == ["ok", "ok", "failed"]
    warning = next(item for item in warnings if item["code"] == "translation_format_error")
    assert warning["cue_ids"] == [3]

    cache_path = settings.cache_dir / "translations" / "video123456__fa.json"
    payload = json.loads(cache_path.read_text(encoding="utf-8"))
    assert payload["version"] == TRANSLATION_CACHE_VERSION
    assert payload["cues"]["1"]["status"] == "ok"
    assert payload["cues"]["2"]["status"] == "ok"
    assert payload["cues"]["3"]["status"] == "failed"
    assert "text" not in payload["cues"]["3"]

    # Next load retranslates only the failed cue, not the cached ok ones.
    client2 = FakeChatClient([echo_translations])
    result2, cached2 = asyncio.run(
        translate_cues(settings, store, "video123456", "fa", cues, client=client2)
    )
    assert cached2 is False
    assert len(client2.calls) == 1
    sent_lines = client2.calls[0]["messages"][1]["content"].splitlines()
    assert sent_lines == ["[3] Line 3"]
    assert [cue.get("status") for cue in result2] == ["ok", "ok", "ok"]
    assert result2[2]["text"] == "ترجمه Line 3"

    # Once all cues are ok, a complete hit uses no provider calls.
    client3 = FakeChatClient([])
    result3, cached3 = asyncio.run(
        translate_cues(settings, store, "video123456", "fa", cues, client=client3)
    )
    assert cached3 is True
    assert client3.calls == []
    assert [cue.get("status") for cue in result3] == ["ok", "ok", "ok"]


def test_forty_cue_request_stops_at_total_provider_budget(settings):
    store = CacheStore(settings.cache_dir)
    cues = make_cues(40)
    client = FakeChatClient(["bad"] * 6)
    warnings = []
    result, cached = asyncio.run(
        translate_cues(
            settings,
            store,
            "video123456",
            "fa",
            cues,
            client=client,
            fallback=True,
            warnings=warnings,
        )
    )
    assert cached is False
    assert len(client.calls) == 6
    assert [cue.get("status") for cue in result] == ["failed"] * 40
    assert [cue["text"] for cue in result] == [cue["text"] for cue in cues]
    warning = next(item for item in warnings if item["code"] == "translation_format_error")
    assert warning["cue_ids"] == list(range(1, 41))
    cache = store.load_translations("video123456", "fa")
    assert all(cache[str(i)]["status"] == "failed" for i in range(1, 41))
    assert all("text" not in cache[str(i)] for i in range(1, 41))


def test_budget_exhaustion_across_batches_returns_partial_translations(settings):
    batched = replace(settings, batch_size=2)
    store = CacheStore(batched.cache_dir)
    cues = make_cues(4)
    client = FakeChatClient(
        [
            echo_translations,  # batch 1: cues 1-2 succeed
            "bad",
            "bad",
            "bad",  # batch 2 top-level format failures
            "bad",
            "bad",  # single-cue fallback hits the 6-call cap
        ]
    )
    warnings = []
    result, cached = asyncio.run(
        translate_cues(
            batched,
            store,
            "video123456",
            "fa",
            cues,
            client=client,
            fallback=True,
            warnings=warnings,
        )
    )
    assert cached is False
    assert len(client.calls) == 6
    assert [cue.get("status") for cue in result] == ["ok", "ok", "failed", "failed"]
    assert [cue["text"] for cue in result] == [
        "ترجمه Line 1",
        "ترجمه Line 2",
        "Line 3",
        "Line 4",
    ]
    warning = next(item for item in warnings if item["code"] == "translation_format_error")
    assert warning["cue_ids"] == [3, 4]
    cache = store.load_translations("video123456", "fa")
    assert cache["1"]["status"] == "ok"
    assert cache["2"]["status"] == "ok"
    assert cache["3"]["status"] == "failed"
    assert cache["4"]["status"] == "failed"


def test_cache_version_bumped_and_unversioned_or_unstatused_entries_ignored(settings):
    assert TRANSLATION_CACHE_VERSION >= 3
    store = CacheStore(settings.cache_dir)

    old_path = store.translation_path("video123456", "fa")
    old_path.parent.mkdir(parents=True, exist_ok=True)
    old_path.write_text(
        json.dumps(
            {
                "version": 2,
                "video_id": "video123456",
                "target_lang": "fa",
                "cues": {
                    "1": {
                        "source": "Line 1",
                        "text": "قدیمی",
                        "status": "ok",
                        "start": 2.0,
                        "end": 3.5,
                    }
                },
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    assert store.load_translations("video123456", "fa") == {}

    # Current-version entries without an explicit ok status are not complete hits.
    store.save_translations(
        "video123456",
        "fa",
        {"1": {"source": "Line 1", "text": "قدیمی", "start": 2.0, "end": 3.5}},
    )
    client = FakeChatClient(["[1] ترجمه Line 1"])
    result, cached = asyncio.run(
        translate_cues(settings, store, "video123456", "fa", make_cues(1), client=client)
    )
    assert cached is False
    assert len(client.calls) == 1
    assert result[0]["text"] == "ترجمه Line 1"
    assert result[0]["status"] == "ok"


def test_idempotency_key_is_deterministic_over_video_language_and_cue_range():
    from app.translate import translation_idempotency_key

    cues = make_cues(2)
    base = translation_idempotency_key("video123456", "fa", cues)
    assert base
    assert translation_idempotency_key("video123456", "FA", list(reversed(cues))) == base
    assert translation_idempotency_key("otherVideo1", "fa", cues) != base
    assert translation_idempotency_key("video123456", "ar", cues) != base
    changed_text = [cues[0], {**cues[1], "text": "Different"}]
    assert translation_idempotency_key("video123456", "fa", changed_text) != base
    changed_time = [cues[0], {**cues[1], "start": 9.0, "end": 10.0}]
    assert translation_idempotency_key("video123456", "fa", changed_time) != base


class QueueProvider:
    calls = []
    responses = []

    def __init__(self, settings):
        self.settings = settings

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc_info):
        return False

    async def chat(self, messages, *, max_tokens):
        type(self).calls.append({"messages": messages, "max_tokens": max_tokens})
        if not type(self).responses:
            raise AssertionError("unexpected extra provider call")
        item = type(self).responses.pop(0)
        if isinstance(item, Exception):
            raise item
        return item(messages) if callable(item) else item


def test_translate_endpoint_reports_partial_failed_status_and_ids(settings, monkeypatch):
    QueueProvider.calls = []
    QueueProvider.responses = ["bad", "bad", "bad"]
    monkeypatch.setattr(main, "ProviderClient", QueueProvider)
    token = "stage-a1-pairing-token-123456"
    settings.pairing_token_file.write_text(token + "\n", encoding="utf-8")
    app = main.create_app(settings)
    with TestClient(app, headers={"Authorization": f"Bearer {token}"}) as client:
        resp = client.post(
            "/translate-cues",
            json={
                "video_id": "video123456",
                "target_lang": "fa",
                "cues": [{"id": 1, "start": 0.0, "end": 2.0, "text": "Hello"}],
            },
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["cached"] is False
        assert data["failed_cue_ids"] == [1]
        assert data["cues"][0]["text"] == "Hello"
        assert data["cues"][0]["status"] == "failed"
        assert data["warnings"][0]["code"] == "translation_format_error"
        assert data["warnings"][0]["cue_ids"] == [1]

        # A successful request reports ok status and no failed ids.
        QueueProvider.responses = [echo_translations]
        ok = client.post(
            "/translate-cues",
            json={
                "video_id": "video123456",
                "target_lang": "fa",
                "cues": [{"id": 1, "start": 0.0, "end": 2.0, "text": "Hello"}],
            },
        )
        assert ok.status_code == 200
        ok_data = ok.json()
        assert ok_data["failed_cue_ids"] == []
        assert ok_data["cues"][0]["status"] == "ok"
        assert ok_data["cues"][0]["text"] == "ترجمه Hello"


def test_concurrent_identical_translate_posts_share_provider_work(settings, monkeypatch):
    token = "stage-a1-pairing-token-123456"
    settings.pairing_token_file.write_text(token + "\n", encoding="utf-8")
    app = main.create_app(settings)

    class SlowProvider:
        calls = 0
        started = None
        release = None

        def __init__(self, _settings):
            self.settings = _settings

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc_info):
            return False

        async def chat(self, messages, *, max_tokens):
            type(self).calls += 1
            type(self).started.set()
            await type(self).release.wait()
            return echo_translations(messages)

    SlowProvider.started = asyncio.Event()
    SlowProvider.release = asyncio.Event()
    monkeypatch.setattr(main, "ProviderClient", SlowProvider)

    payload = {
        "video_id": "video123456",
        "target_lang": "fa",
        "cues": [
            {"id": 1, "start": 0.0, "end": 2.0, "text": "Hello"},
            {"id": 2, "start": 2.0, "end": 4.0, "text": "World"},
        ],
    }

    async def scenario():
        transport = httpx.ASGITransport(app=app)
        headers = {"Authorization": f"Bearer {token}"}
        async with httpx.AsyncClient(transport=transport, base_url="http://test", headers=headers) as client:
            first = asyncio.create_task(client.post("/translate-cues", json=payload))
            await asyncio.wait_for(SlowProvider.started.wait(), timeout=2)
            second = asyncio.create_task(client.post("/translate-cues", json=payload))
            await asyncio.sleep(0.05)
            SlowProvider.release.set()
            r1, r2 = await asyncio.gather(first, second)
            return r1, r2

    r1, r2 = asyncio.run(scenario())
    assert r1.status_code == 200
    assert r2.status_code == 200
    assert SlowProvider.calls == 1
    assert [cue["text"] for cue in r1.json()["cues"]] == ["ترجمه Hello", "ترجمه World"]
    assert r2.json()["cues"] == r1.json()["cues"]
    assert r2.json()["failed_cue_ids"] == []
