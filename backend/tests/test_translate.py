import asyncio
import json

import pytest

from app.cache import CacheStore
from app.provider import ProviderError
from app.translate import TranslationError, parse_translations, translate_cues


class FakeChatClient:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = []

    async def chat(self, messages, *, max_tokens):
        self.calls.append({"messages": messages, "max_tokens": max_tokens})
        item = self.responses.pop(0)
        if isinstance(item, Exception):
            raise item
        if callable(item):
            return item(messages)
        return item


def make_cues(count, start_id=1):
    return [
        {"id": i, "start": float(i * 2), "end": float(i * 2 + 1.5), "text": f"Line {i}"}
        for i in range(start_id, start_id + count)
    ]


def echo_translations(messages):
    lines = messages[1]["content"].splitlines()
    return "\n".join(f"[{line.split(']')[0][1:]}] ترجمه {line.split('] ', 1)[1]}" for line in lines)


def test_parse_translations_valid():
    parsed, error = parse_translations("```\n[1] سلام\n[2] دنیا\n```", [1, 2])
    assert error is None
    assert parsed == {1: "سلام", 2: "دنیا"}


@pytest.mark.parametrize(
    ("raw", "expected_fragment"),
    [
        ("[1] one\n[3] three", "missing"),
        ("[1] one\n[1] again", "duplicate"),
        ("[1] one\n[2] two\n[3] three", "unexpected"),
        ("Here you go:\n[1] one", "unexpected non-numbered line"),
        ("[1] one\n[2]", "empty translation"),
        ("", "missing"),
    ],
)
def test_parse_translations_rejects_bad_output(raw, expected_fragment):
    parsed, error = parse_translations(raw, [1, 2])
    assert parsed is None
    assert expected_fragment in error


def test_retry_on_count_mismatch_then_success(settings):
    store = CacheStore(settings.cache_dir)
    client = FakeChatClient(["[1] یک\n[2] دو", "[1] یک\n[2] دو\n[3] سه"])
    result, cached = asyncio.run(
        translate_cues(settings, store, "video123456", "fa", make_cues(3), client=client)
    )
    assert cached is False
    assert [c["text"] for c in result] == ["یک", "دو", "سه"]
    assert len(client.calls) == 2
    retry_messages = client.calls[1]["messages"]
    assert retry_messages[2]["role"] == "assistant"
    assert "rejected" in retry_messages[3]["content"]
    assert retry_messages[3]["role"] == "user"


def test_fails_after_three_invalid_attempts(settings):
    store = CacheStore(settings.cache_dir)
    client = FakeChatClient(["bad", "still bad", "[1] only one"])
    with pytest.raises(TranslationError) as exc_info:
        asyncio.run(translate_cues(settings, store, "video123456", "fa", make_cues(2), client=client))
    assert exc_info.value.code == "bad_model_output"
    assert len(client.calls) == 3
    assert store.load_translations("video123456", "fa") == {}


def test_provider_error_is_not_retried(settings):
    store = CacheStore(settings.cache_dir)
    client = FakeChatClient([ProviderError(401, "provider_auth", "bad key")])
    with pytest.raises(ProviderError):
        asyncio.run(translate_cues(settings, store, "video123456", "fa", make_cues(2), client=client))
    assert len(client.calls) == 1


def test_batches_40_caches_on_disk_and_reuses(settings):
    store = CacheStore(settings.cache_dir)
    cues = make_cues(45)
    client = FakeChatClient([echo_translations, echo_translations])
    progress = []
    result, cached = asyncio.run(
        translate_cues(
            settings,
            store,
            "dQw4w9WgXcQ",
            "fa",
            cues,
            client=client,
            progress=lambda done, total: progress.append((done, total)),
        )
    )
    assert cached is False
    assert [len(call["messages"][1]["content"].splitlines()) for call in client.calls] == [40, 5]
    assert progress == [(40, 45), (45, 45)]
    assert len(result) == 45
    assert result[0]["id"] == 1 and result[0]["start"] == 2.0 and result[0]["end"] == 3.5
    assert result[-1]["text"] == "ترجمه Line 45"

    # Disk cache lives at cache/translations/<video_id>__<lang>.json
    cache_path = settings.cache_dir / "translations" / "dQw4w9WgXcQ__fa.json"
    assert cache_path.exists()
    payload = json.loads(cache_path.read_text(encoding="utf-8"))
    assert payload["video_id"] == "dQw4w9WgXcQ"
    assert payload["target_lang"] == "fa"
    assert len(payload["cues"]) == 45
    assert payload["cues"]["45"]["source"] == "Line 45"

    # Second run: everything comes from cache, no LLM calls.
    client2 = FakeChatClient([])
    result2, cached2 = asyncio.run(
        translate_cues(settings, store, "dQw4w9WgXcQ", "fa", cues[:3], client=client2)
    )
    assert cached2 is True
    assert client2.calls == []
    assert [c["text"] for c in result2] == [result[0]["text"], result[1]["text"], result[2]["text"]]

    # Another target language is a separate cache entry.
    client3 = FakeChatClient([echo_translations])
    result3, cached3 = asyncio.run(
        translate_cues(settings, store, "dQw4w9WgXcQ", "ar", cues[:2], client=client3)
    )
    assert cached3 is False
    assert len(client3.calls) == 1
    assert (settings.cache_dir / "translations" / "dQw4w9WgXcQ__ar.json").exists()
    assert result3[0]["text"] == "ترجمه Line 1"


def test_partial_progressive_requests_only_translate_missing_cues(settings):
    store = CacheStore(settings.cache_dir)
    cues = make_cues(6)
    first, _ = asyncio.run(translate_cues(settings, store, "video123456", "fa", cues[:4], client=FakeChatClient([echo_translations])))
    assert len(first) == 4
    client = FakeChatClient([echo_translations])
    second, cached = asyncio.run(translate_cues(settings, store, "video123456", "fa", cues, client=client))
    assert cached is False
    assert len(client.calls) == 1
    sent_lines = client.calls[0]["messages"][1]["content"].splitlines()
    assert len(sent_lines) == 2
    assert sent_lines[0].startswith("[5]")
    assert [c["text"] for c in second[:4]] == [c["text"] for c in first]


def test_cache_entry_is_ignored_when_source_text_changed(settings):
    store = CacheStore(settings.cache_dir)
    original = make_cues(2)
    first, _ = asyncio.run(translate_cues(settings, store, "video123456", "fa", original, client=FakeChatClient([echo_translations])))
    assert first[0]["text"] == "ترجمه Line 1"

    # Same ids/timestamps but different caption text (e.g. generated transcript vs YouTube captions).
    changed = [
        {"id": 1, "start": 2.0, "end": 3.5, "text": "Different words"},
        {"id": 2, "start": 4.0, "end": 5.5, "text": "Line 2"},
    ]
    client = FakeChatClient([echo_translations])
    second, cached = asyncio.run(translate_cues(settings, store, "video123456", "fa", changed, client=client))
    assert cached is False
    assert [c["text"] for c in second] == ["ترجمه Different words", "ترجمه Line 2"]
    # Only the changed cue is re-translated; the unchanged cue is reused from cache.
    sent_lines = client.calls[0]["messages"][1]["content"].splitlines()
    assert sent_lines == ["[1] Different words"]
    cache = store.load_translations("video123456", "fa")
    assert cache["1"]["source"] == "Different words"
    assert cache["2"]["source"] == "Line 2"


def test_empty_source_text_is_not_sent(settings):
    store = CacheStore(settings.cache_dir)
    cues = [
        {"id": 1, "start": 0.0, "end": 1.0, "text": "   "},
        {"id": 2, "start": 1.0, "end": 2.0, "text": "Hello"},
    ]
    client = FakeChatClient(["[2] سلام"])
    result, cached = asyncio.run(translate_cues(settings, store, "video123456", "fa", cues, client=client))
    assert cached is False
    assert [c["text"] for c in result] == ["", "سلام"]
    assert client.calls[0]["messages"][1]["content"] == "[2] Hello"
