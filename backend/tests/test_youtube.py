import json
import math
import shutil
import subprocess

import pytest

from app.config import Settings
from app.youtube import (
    _finalize_cues,
    _safe_error,
    _segments_from_response,
    _split_audio,
    _split_long_segment,
    parse_json3,
    parse_timedtext_xml,
    parse_vtt,
)


def test_parse_json3_extracts_text_and_timings():
    raw = json.dumps(
        {
            "events": [
                {"tStartMs": 0, "dDurationMs": 1500, "segs": [{"utf8": "Hello"}, {"utf8": " world"}]},
                {"tStartMs": 1500, "dDurationMs": 2000, "segs": [{"utf8": "\n"}]},
                {"tStartMs": 3000, "dDurationMs": 100, "segs": [{"utf8": "Third   line"}]},
            ]
        }
    )
    cues = parse_json3(raw)
    assert cues == [
        {"id": 1, "start": 0.0, "end": 1.5, "text": "Hello world"},
        {"id": 2, "start": 3.0, "end": 3.2, "text": "Third line"},
    ]


def test_parse_json3_invalid_returns_empty():
    assert parse_json3("not json") == []
    assert parse_json3("{}") == []


def test_parse_timedtext_xml_srv1_and_srv3():
    srv1 = (
        '<?xml version="1.0" encoding="utf-8"?><transcript>'
        '<text start="1.5" dur="2.25">First &amp; line</text>'
        '<text start="4">Second</text>'
        "</transcript>"
    )
    cues = parse_timedtext_xml(srv1)
    assert cues == [
        {"id": 1, "start": 1.5, "end": 3.75, "text": "First & line"},
        {"id": 2, "start": 4.0, "end": 6.0, "text": "Second"},
    ]

    srv3 = '<timedtext format="3"><body><p t="500" d="1200">Hello <s>there</s></p></body></timedtext>'
    assert parse_timedtext_xml(srv3) == [{"id": 1, "start": 0.5, "end": 1.7, "text": "Hello there"}]
    assert parse_timedtext_xml("<not xml") == []


def test_parse_vtt_skips_notes_and_strips_tags():
    raw = (
        "WEBVTT\n\n"
        "NOTE this is a comment\n\n"
        "cue-1\n00:00:01.000 --> 00:00:03.500 align:start\n<v Speaker>Hello</v> <c>world</c>\n\n"
        "01:02:03.250 --> 01:02:04.000\nSecond\nline\n"
    )
    cues = parse_vtt(raw)
    assert cues == [
        {"id": 1, "start": 1.0, "end": 3.5, "text": "Hello world"},
        {"id": 2, "start": 3723.25, "end": 3724.0, "text": "Second line"},
    ]


def test_finalize_cues_sorts_numbers_and_fixes_overlaps():
    segments = [
        {"start": 5.0, "end": 6.0, "text": "  Second   cue "},
        {"start": 0.0, "end": 2.0, "text": "First cue"},
        {"start": 1.5, "end": 4.0, "text": "Overlapping tail"},
        {"start": 7.0, "end": 7.1, "text": "Tiny"},
        {"start": 8.0, "end": 9.0, "text": "   "},
    ]
    cues = _finalize_cues(segments)
    assert [c["id"] for c in cues] == [1, 2, 3, 4]
    assert [c["text"] for c in cues] == ["First cue", "Overlapping tail", "Second cue", "Tiny"]
    assert cues[0]["start"] == 0.0 and cues[0]["end"] == 1.5
    assert cues[1]["start"] == 1.5 and cues[1]["end"] == 4.0
    assert cues[2]["end"] - cues[2]["start"] >= 0.2
    for previous, current in zip(cues, cues[1:]):
        assert previous["end"] <= current["start"] + 1e-9 or previous["start"] == current["start"]


def test_split_long_segment_keeps_short_segments_untouched():
    assert _split_long_segment(1.0, 3.0, "A short line.") == [(1.0, 3.0, "A short line.")]


def test_split_long_segment_breaks_by_sentence_and_words_with_proportional_timing():
    text = "This is the first sentence. " + " ".join(["word"] * 40) + ". Final one."
    pieces = _split_long_segment(10.0, 40.0, text)
    assert len(pieces) > 3
    assert pieces[0][0] == 10.0
    assert pieces[-1][1] == 40.0
    rebuilt = " ".join(piece[2] for piece in pieces)
    assert rebuilt.split() == text.split()
    for start, end, _ in pieces:
        assert 0.2 - 1e-9 <= end - start <= 6.0 + 1e-6
    for (_, end, _), (next_start, _, _) in zip(pieces, pieces[1:]):
        assert math.isclose(end, next_start, abs_tol=1e-6)


def test_finalize_cues_splits_long_whisper_segments():
    segments = [
        {"start": 0.0, "end": 27.5, "text": " ".join(["singing words here and there"] * 8)},
        {"start": 28.0, "end": 30.0, "text": "Short cue."},
    ]
    cues = _finalize_cues(segments)
    assert len(cues) > 4
    assert all(cue["id"] == index for index, cue in enumerate(cues, start=1))
    assert cues[-1]["text"] == "Short cue."
    assert all(cue["end"] - cue["start"] <= 6.01 for cue in cues)
    for previous, current in zip(cues, cues[1:]):
        assert previous["end"] <= current["start"] + 1e-9


def test_segments_from_response_uses_verbose_segments_and_offsets():
    result = {
        "language": "english",
        "segments": [
            {"start": 0.5, "end": 2.0, "text": " Hello  there "},
            {"start": 2.0, "end": 2.0, "text": "zero length"},
            {"start": 3.0, "end": 4.5, "text": "   "},
        ],
    }
    segments, language = _segments_from_response(result, offset=600.0, chunk_duration=600.0)
    assert language == "english"
    assert segments == [
        {"start": 600.5, "end": 602.0, "text": "Hello there"},
        {"start": 602.0, "end": 603.0, "text": "zero length"},
    ]


def test_segments_from_response_estimates_from_plain_text():
    result = {"text": "First sentence. Second sentence! Third one?"}
    segments, language = _segments_from_response(result, offset=10.0, chunk_duration=30.0)
    assert language is None
    assert [s["text"] for s in segments] == ["First sentence.", "Second sentence!", "Third one?"]
    assert segments[0]["start"] == 10.0
    assert segments[-1]["end"] == pytest.approx(40.0)
    assert _segments_from_response({"text": " "}, 0.0, 10.0) == ([], None)


@pytest.mark.skipif(shutil.which("ffmpeg") is None or shutil.which("ffprobe") is None, reason="ffmpeg/ffprobe not installed")
def test_split_audio_creates_mp3_chunks_with_offsets(tmp_path):
    source = tmp_path / "tone.wav"
    subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=5", str(source)],
        check=True,
        timeout=60,
    )
    work = tmp_path / "work"
    work.mkdir()
    chunks, duration = _split_audio(source, work, chunk_seconds=2, known_duration=5.0)
    assert duration == pytest.approx(5.0, abs=0.3)
    assert len(chunks) == 3
    assert [round(offset, 3) for _, offset, _ in chunks] == [0.0, 2.0, 4.0]
    assert chunks[-1][2] == pytest.approx(1.0, abs=0.3)
    for path, _, chunk_dur in chunks:
        assert path.is_file() and path.stat().st_size > 0
        assert 0.5 <= chunk_dur <= 2.0


def test_proxy_opts_includes_optional_cookies(settings, tmp_path):
    from dataclasses import replace

    from app.youtube import _proxy_opts

    plain = _proxy_opts(settings)
    assert "cookiefile" not in plain and "cookiesfrombrowser" not in plain

    cookie_file = str(tmp_path / "cookies.txt")
    with_file = replace(settings, ytdlp_cookie_file=cookie_file, ytdlp_cookies_from_browser="chrome")
    opts = _proxy_opts(with_file)
    assert opts["cookiefile"] == cookie_file
    assert "cookiesfrombrowser" not in opts

    with_browser = replace(settings, ytdlp_cookies_from_browser="Chrome")
    assert _proxy_opts(with_browser)["cookiesfrombrowser"] == ("chrome", None, None, None)
    with_profile = replace(settings, ytdlp_cookies_from_browser="edge:Profile 1")
    assert _proxy_opts(with_profile)["cookiesfrombrowser"] == ("edge", "Profile 1", None, None)


def test_safe_error_strips_ansi_proxy_and_credentials():
    settings = Settings(ytdlp_proxy="http://127.0.0.1:10808")
    exc = Exception("\x1b[31mERROR: \x1b[0mproxy http://127.0.0.1:10808 failed for http://user:pass@example.com/video")
    text = _safe_error(exc, settings)
    assert "\x1b" not in text
    assert "127.0.0.1:10808" not in text
    assert "user:pass" not in text
    assert "<proxy>" in text and "http://***@example.com" in text
    assert not text.startswith("ERROR:")
