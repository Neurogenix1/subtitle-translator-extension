/* Unit tests for the shared caption parsers.
 * Run: node --test extension/tests/caption-parsers.test.js */
const test = require("node:test");
const assert = require("node:assert/strict");

const {
  cleanCues,
  stripCaptionNoise,
  dedupeRollingCues,
  cleanAsrCues,
  parseJson3,
  parseXmlTimedText,
  parseVtt,
  parseCaptionPayload,
} = require("../caption-parsers.js");

test("json3 parses events, ignores empty segments, sorts cues", () => {
  const raw = JSON.stringify({
    events: [
      { tStartMs: 2000, dDurationMs: 1000, segs: [{ utf8: "Second" }] },
      { tStartMs: 0, dDurationMs: 1500, segs: [{ utf8: "Hello " }, { utf8: "world" }] },
      { tStartMs: 3500, dDurationMs: 500, segs: [{ utf8: "   " }] },
    ],
  });
  const cues = cleanCues(parseJson3(raw));
  assert.equal(cues.length, 2);
  assert.deepEqual(cues.map((cue) => [cue.start, cue.end, cue.text]), [
    [0, 1.5, "Hello world"],
    [2, 3, "Second"],
  ]);
});

test("xml timedtext parses srv1 text elements and decodes entities", () => {
  const raw =
    '<?xml version="1.0" encoding="utf-8"?><transcript>' +
    '<text start="0" dur="1.5">Hello &amp; welcome</text>' +
    '<text start="2.25" dur="2">Second &lt;line&gt;</text>' +
    "</transcript>";
  const cues = cleanCues(parseXmlTimedText(raw));
  assert.equal(cues.length, 2);
  assert.deepEqual(cues.map((cue) => [cue.start, cue.end, cue.text]), [
    [0, 1.5, "Hello & welcome"],
    [2.25, 4.25, "Second <line>"],
  ]);
});

test("xml timedtext parses srv3 p elements with nested s tags", () => {
  const raw =
    '<timedtext format="3"><body>' +
    '<p t="1500" d="2000"><s>Hi</s><s> there</s></p>' +
    '<p t="3500" d="1000"><s>Bye</s></p>' +
    "</body></timedtext>";
  const cues = cleanCues(parseXmlTimedText(raw));
  assert.deepEqual(cues.map((cue) => [cue.start, cue.end, cue.text]), [
    [1.5, 3.5, "Hi there"],
    [3.5, 4.5, "Bye"],
  ]);
});

test("vtt parses hours, cue settings, inline tags and entities", () => {
  const raw = [
    "WEBVTT",
    "",
    "00:00:01.000 --> 00:00:03.500 align:start position:0%",
    "<v Speaker>Hello <c.yellow>there</c></v>",
    "",
    "01:02:03.250 --> 01:02:05.000",
    "Second &amp; last",
    "",
  ].join("\n");
  const cues = cleanCues(parseVtt(raw));
  assert.deepEqual(cues.map((cue) => [cue.start, cue.end, cue.text]), [
    [1, 3.5, "Hello there"],
    [3723.25, 3725, "Second & last"],
  ]);
});

test("vtt accepts comma milliseconds and missing hours", () => {
  const raw = "WEBVTT\n\n00:01,000 --> 00:02,500\nComma format\n";
  const cues = cleanCues(parseVtt(raw));
  assert.deepEqual(cues.map((cue) => [cue.start, cue.end, cue.text]), [[1, 2.5, "Comma format"]]);
});

test("empty and malformed payloads produce no cues", () => {
  assert.deepEqual(parseCaptionPayload(""), []);
  assert.deepEqual(parseCaptionPayload("   \n  "), []);
  assert.deepEqual(parseCaptionPayload('{"events":[]}'), []);
  assert.deepEqual(parseCaptionPayload("<transcript></transcript>"), []);
  assert.deepEqual(parseCaptionPayload("not a caption payload"), []);
  assert.deepEqual(parseCaptionPayload('{"events":['), []);
  assert.deepEqual(parseCaptionPayload("<transcript><text"), []);
});

test("cleanCues drops empty text, clamps times and fixes duplicate ids", () => {
  const cues = cleanCues([
    { id: 5, start: -2, end: 0, text: "  " },
    { id: 5, start: -1, end: -5, text: "negative" },
    { id: 5, start: 1, end: 2, text: "first" },
    { id: 5, start: 2, end: 1, text: "second" },
  ]);
  assert.equal(cues.length, 3);
  assert.equal(cues[0].start, 0);
  assert.ok(cues[0].end >= cues[0].start + 0.2);
  assert.equal(new Set(cues.map((cue) => cue.id)).size, cues.length);
  assert.deepEqual(cues.map((cue) => cue.text), ["negative", "first", "second"]);
});

test("stripCaptionNoise removes non-speech tags, speaker arrows and extra whitespace", () => {
  assert.equal(stripCaptionNoise("  [Music]  "), "");
  assert.equal(stripCaptionNoise("[Applause] hello   world"), "hello world");
  assert.equal(stripCaptionNoise(">> hello [Music playing] there"), "hello there");
  assert.equal(stripCaptionNoise("♪ la la ♪"), "la la");
  assert.equal(stripCaptionNoise("[Man] hello"), "[Man] hello");
  assert.equal(stripCaptionNoise("wait , what ?"), "wait, what?");
});

test("dedupeRollingCues keeps only the new suffix of a rolling prefix", () => {
  const cues = dedupeRollingCues([
    { start: 0, end: 2, text: "hello everyone" },
    { start: 1, end: 3.5, text: "hello everyone welcome back" },
    { start: 2.5, end: 5, text: "hello everyone welcome back to the channel" },
    { start: 2.5, end: 4, text: "hello everyone welcome" },
    { start: 3, end: 5.5, text: "welcome back to the channel" },
  ]);
  assert.deepEqual(cues.map((cue) => cue.text), [
    "hello everyone",
    "welcome back",
    "to the channel",
  ]);
  assert.equal(cues[2].end, 5.5);
});

test("cleanAsrCues merges realistic rolling json3 auto-captions into sentences", () => {
  const raw = JSON.stringify({
    events: [
      { tStartMs: 0, dDurationMs: 2400, segs: [{ utf8: "so today we're going to" }] },
      { tStartMs: 1600, dDurationMs: 2600, segs: [{ utf8: "so today we're going to talk about" }] },
      { tStartMs: 3200, dDurationMs: 2400, segs: [{ utf8: "so today we're going to talk about auto captions" }] },
      { tStartMs: 4600, dDurationMs: 1400, segs: [{ utf8: "so today we're going to talk about auto captions." }] },
      { tStartMs: 7200, dDurationMs: 2000, segs: [{ utf8: "[Music]" }] },
      { tStartMs: 9200, dDurationMs: 2000, segs: [{ utf8: ">> they repeat words a lot" }] },
      { tStartMs: 10400, dDurationMs: 2200, segs: [{ utf8: ">> they repeat words a lot and split sentences" }] },
    ],
  });
  const parsed = cleanCues(parseJson3(raw));
  const cues = cleanAsrCues(parsed);
  assert.deepEqual(cues.map((cue) => [cue.start, cue.end, cue.text]), [
    [0, 6, "so today we're going to talk about auto captions."],
    [9.2, 12.6, "they repeat words a lot and split sentences"],
  ]);
});

test("cleanAsrCues merges srv3 rolling fragments and drops noise cues", () => {
  const raw =
    '<timedtext format="3"><body>' +
    '<p t="0" d="2000"><s>hello</s><s> everyone</s></p>' +
    '<p t="1200" d="2600"><s>hello everyone</s><s> welcome back</s></p>' +
    '<p t="2600" d="3000"><s>hello everyone welcome back</s><s> to the channel</s></p>' +
    '<p t="6000" d="1500"><s>[Applause]</s></p>' +
    '<p t="7600" d="2000"><s>&gt;&gt; thanks for watching</s></p>' +
    "</body></timedtext>";
  const cues = cleanAsrCues(parseXmlTimedText(raw));
  assert.deepEqual(cues.map((cue) => [cue.start, cue.end, cue.text]), [
    [0, 5.6, "hello everyone welcome back to the channel"],
    [7.6, 9.6, "thanks for watching"],
  ]);
});

test("cleanAsrCues breaks on strong punctuation, pauses and size limits", () => {
  const cues = cleanAsrCues([
    { start: 0, end: 1, text: "First sentence." },
    { start: 1.2, end: 2, text: "Next" },
    { start: 3.5, end: 4.5, text: "After a pause" },
    { start: 4.6, end: 6, text: "still same" },
    { start: 6.2, end: 7.2, text: "one two three four five six seven eight nine ten eleven twelve thirteen" },
    { start: 7.3, end: 8.3, text: "fourteen fifteen sixteen" },
  ]);
  assert.deepEqual(cues.map((cue) => cue.text), [
    "First sentence.",
    "Next",
    "After a pause still same",
    "one two three four five six seven eight nine ten eleven twelve thirteen",
    "fourteen fifteen sixteen",
  ]);
  assert.ok(cues[0].start === 0 && cues[0].end === 1);
  assert.ok(cues[1].start === 1.2 && cues[1].end === 2);
  assert.ok(cues[2].start === 3.5 && cues[2].end === 6);
  for (let i = 1; i < cues.length; i += 1) {
    assert.ok(cues[i].start >= cues[i - 1].end - 1e-9);
  }
});

test("cleanAsrCues splits an overlong single cue and keeps the original span", () => {
  const text = Array.from({ length: 30 }, (_, index) => `word${index + 1}`).join(" ");
  const cues = cleanAsrCues([{ start: 10, end: 24, text }]);
  assert.ok(cues.length > 1);
  assert.equal(cues[0].start, 10);
  assert.equal(cues[cues.length - 1].end, 24);
  assert.ok(cues.every((cue) => cue.text.length <= 90));
  for (let i = 1; i < cues.length; i += 1) {
    assert.ok(cues[i].start >= cues[i - 1].end - 1e-9);
  }
});
