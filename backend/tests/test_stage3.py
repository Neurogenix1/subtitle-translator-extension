import asyncio
import json
from dataclasses import replace

from fastapi.testclient import TestClient

import app.main as main
from app.cache import TRANSLATION_CACHE_VERSION, CacheStore
from app.config import _parse_glossary, load_settings
from app.translate import (
    _messages_for,
    adjust_cue_timings,
    format_translation,
    split_translation_lines,
    translate_cues,
)


class FakeChatClient:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = []

    async def chat(self, messages, *, max_tokens):
        self.calls.append({"messages": messages, "max_tokens": max_tokens})
        item = self.responses.pop(0)
        if isinstance(item, Exception):
            raise item
        return item(messages) if callable(item) else item


def make_cues(count, start_id=1):
    return [
        {"id": i, "start": float(i * 2), "end": float(i * 2 + 1.5), "text": f"Line {i}"}
        for i in range(start_id, start_id + count)
    ]


def echo(messages):
    lines = messages[1]["content"].splitlines()
    return "\n".join(f"[{line.split(']')[0][1:]}] ترجمه {line.split('] ', 1)[1]}" for line in lines)


LONG_PERSIAN = (
    "این یک جمله بسیار طولانی است که برای نمایش روی صفحه باید به دو خط خوانا تقسیم شود"
)


def test_parse_glossary_accepts_json_and_line_formats():
    assert _parse_glossary('{"API": "ای‌پی‌آی", "LLM": "مدل زبانی"}') == {
        "API": "ای‌پی‌آی",
        "LLM": "مدل زبانی",
    }
    assert _parse_glossary("API => ای‌پی‌آی\nLLM -> مدل زبانی\nGPU = پردازنده گرافیکی") == {
        "API": "ای‌پی‌آی",
        "LLM": "مدل زبانی",
        "GPU": "پردازنده گرافیکی",
    }
    assert _parse_glossary("") == {}
    assert _parse_glossary("not a pair") == {}
    assert _parse_glossary('{"": "empty term", "x": ""}') == {}
    many = "\n".join(f"t{i} = v{i}" for i in range(250))
    assert len(_parse_glossary(many)) == 200


def test_load_settings_reads_glossary_from_env_file(tmp_path):
    env = tmp_path / ".env"
    env.write_text('GLOSSARY={"API": "ای‌پی‌آی"}\n', encoding="utf-8")
    loaded = load_settings(env)
    assert loaded.glossary == {"API": "ای‌پی‌آی"}

    env.write_text("GLOSSARY=API => ای‌پی‌آی; LLM => مدل زبانی\n", encoding="utf-8")
    loaded = load_settings(env)
    assert loaded.glossary == {"API": "ای‌پی‌آی", "LLM": "مدل زبانی"}


def test_messages_mark_neighbour_context_read_only_and_apply_glossary():
    batch = [{"id": 5, "start": 10.0, "end": 12.0, "text": "the new API"}]
    before = make_cues(2, start_id=3)
    after = make_cues(1, start_id=6)
    messages = _messages_for(
        "Persian (Farsi)",
        batch,
        context_before=before,
        context_after=after,
        glossary={"API": "ای‌پی‌آی"},
    )
    system = messages[0]["content"]
    assert "do not translate" in system.lower()
    assert "(3) Line 3" in system and "(4) Line 4" in system
    assert "(6) Line 6" in system
    assert "API => ای‌پی‌آی" in system
    assert "conversational Persian" in system
    # Only the cues to translate are numbered in the user message.
    assert messages[1]["content"] == "[5] the new API"


def test_translate_sends_three_neighbour_cues_without_changing_output_lines(settings):
    store = CacheStore(settings.cache_dir)
    client = FakeChatClient([echo, echo])
    result, cached = asyncio.run(
        translate_cues(settings, store, "video123456", "fa", make_cues(45), client=client)
    )
    assert cached is False
    assert len(result) == 45

    first = client.calls[0]["messages"]
    first_system = first[0]["content"]
    assert "(41) Line 41" in first_system
    assert "(42) Line 42" in first_system
    assert "(43) Line 43" in first_system
    assert "(1) Line 1" not in first_system
    assert len(first[1]["content"].splitlines()) == 40

    second = client.calls[1]["messages"]
    second_system = second[0]["content"]
    assert "(38) Line 38" in second_system
    assert "(39) Line 39" in second_system
    assert "(40) Line 40" in second_system
    assert "(41) Line 41" not in second_system
    assert len(second[1]["content"].splitlines()) == 5


def test_translation_cache_version_is_saved_and_old_payload_is_ignored(settings):
    store = CacheStore(settings.cache_dir)
    path = store.translation_path("video123456", "fa")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(
            {
                "video_id": "video123456",
                "target_lang": "fa",
                "cues": {"1": {"source": "Line 1", "text": "قدیمی", "start": 2.0, "end": 3.5}},
            }
        ),
        encoding="utf-8",
    )
    assert store.load_translations("video123456", "fa") == {}

    client = FakeChatClient(["[1] ترجمه Line 1"])
    result, cached = asyncio.run(
        translate_cues(settings, store, "video123456", "fa", make_cues(1), client=client)
    )
    assert cached is False
    assert result[0]["text"] == "ترجمه Line 1"
    payload = json.loads(path.read_text(encoding="utf-8"))
    assert payload["version"] == TRANSLATION_CACHE_VERSION
    assert payload["cues"]["1"]["text"] == "ترجمه Line 1"


def test_split_translation_lines_keeps_two_readable_lines():
    lines = split_translation_lines(LONG_PERSIAN)
    assert len(lines) == 2
    assert " ".join(lines) == LONG_PERSIAN
    assert all(len(line) <= 42 for line in lines)

    assert split_translation_lines("کوتاه") == ["کوتاه"]
    assert split_translation_lines("") == []
    assert format_translation("  کوتاه   متن ", "fa") == "کوتاه متن"
    assert "\n" not in format_translation(LONG_PERSIAN, "en")
    assert format_translation(LONG_PERSIAN, "fa") == "\n".join(lines)


def test_adjust_cue_timings_extends_short_and_shortens_overlong_without_overlap():
    extended = adjust_cue_timings(
        [
            {"id": 1, "start": 0.0, "end": 0.5, "text": LONG_PERSIAN},
            {"id": 2, "start": 10.0, "end": 11.0, "text": "بعدی"},
        ]
    )
    assert extended[0]["end"] > 0.5
    assert extended[0]["end"] <= 10.0
    assert extended[1]["start"] >= extended[0]["end"]

    shortened = adjust_cue_timings(
        [
            {"id": 1, "start": 0.0, "end": 10.0, "text": "کوتاه"},
            {"id": 2, "start": 12.0, "end": 13.0, "text": "بعدی"},
        ]
    )
    assert shortened[0]["end"] < 10.0
    assert shortened[0]["end"] >= 0.8
    assert shortened[1]["start"] >= shortened[0]["end"]

    overlap = adjust_cue_timings(
        [
            {"id": 1, "start": 0.0, "end": 5.0, "text": LONG_PERSIAN},
            {"id": 2, "start": 1.0, "end": 2.0, "text": "بعدی"},
        ]
    )
    assert overlap[1]["start"] >= overlap[0]["end"]
    assert overlap[1]["end"] > overlap[1]["start"]


def test_translate_applies_readability_glossary_and_cache(settings):
    glossary_settings = replace(settings, glossary={"API": "ای‌پی‌آی"})
    store = CacheStore(glossary_settings.cache_dir)
    client = FakeChatClient([f"[1] {LONG_PERSIAN}"])
    cues = [{"id": 1, "start": 0.0, "end": 1.0, "text": "the API"}]
    result, cached = asyncio.run(
        translate_cues(glossary_settings, store, "video123456", "fa", cues, client=client)
    )
    assert cached is False
    assert result[0]["text"] == "\n".join(split_translation_lines(LONG_PERSIAN))
    assert "\n" in result[0]["text"]
    assert result[0]["end"] > 1.0
    assert "API => ای‌پی‌آی" in client.calls[0]["messages"][0]["content"]
    cache = store.load_translations("video123456", "fa")
    assert cache["1"]["text"] == result[0]["text"]

    client2 = FakeChatClient([])
    result2, cached2 = asyncio.run(
        translate_cues(glossary_settings, store, "video123456", "fa", cues, client=client2)
    )
    assert cached2 is True
    assert client2.calls == []
    assert result2[0]["text"] == result[0]["text"]


def test_clear_translations_removes_only_the_requested_video_or_language(settings):
    store = CacheStore(settings.cache_dir)
    entry = {"1": {"source": "a", "text": "الف", "start": 0.0, "end": 1.0}}
    assert store.save_translations("videoAAAAAA", "fa", entry) is None
    assert store.save_translations("videoAAAAAA", "ar", entry) is None
    assert store.save_translations("videoBBBBBB", "fa", entry) is None

    assert store.clear_translations("videoAAAAAA", "fa") == 1
    assert store.load_translations("videoAAAAAA", "fa") == {}
    assert store.load_translations("videoAAAAAA", "ar") != {}
    assert store.load_translations("videoBBBBBB", "fa") != {}

    assert store.clear_translations("videoAAAAAA") == 1
    assert store.load_translations("videoAAAAAA", "ar") == {}
    assert store.load_translations("videoBBBBBB", "fa") != {}
    assert store.clear_translations("videoAAAAAA") == 0


def test_clear_cache_endpoint_removes_one_video(settings):
    test_token = "stage3-pairing-token-1234567890"
    settings.pairing_token_file.write_text(test_token + "\n", encoding="utf-8")
    app = main.create_app(settings)
    store = app.state.store
    entry = {"1": {"source": "a", "text": "الف", "start": 0.0, "end": 1.0}}
    store.save_translations("videoAAAAAA", "fa", entry)
    store.save_translations("videoAAAAAA", "ar", entry)
    store.save_translations("videoBBBBBB", "fa", entry)

    with TestClient(app, headers={"Authorization": f"Bearer {test_token}"}) as client:
        resp = client.delete("/cache/translations/videoAAAAAA")
        assert resp.status_code == 200
        assert resp.json() == {"video_id": "videoAAAAAA", "target_lang": None, "removed": 2}
        assert store.load_translations("videoAAAAAA", "fa") == {}
        assert store.load_translations("videoAAAAAA", "ar") == {}
        assert store.load_translations("videoBBBBBB", "fa") != {}

        store.save_translations("videoAAAAAA", "fa", entry)
        one = client.delete("/cache/translations/videoAAAAAA?target_lang=FA")
        assert one.status_code == 200
        assert one.json() == {"video_id": "videoAAAAAA", "target_lang": "fa", "removed": 1}

        missing = client.delete("/cache/translations/videoAAAAAA?target_lang=fa")
        assert missing.json()["removed"] == 0

        assert client.delete("/cache/translations/bad$id").status_code == 422
        assert client.delete("/cache/translations/videoAAAAAA?target_lang=not%20a%20lang").status_code == 422
