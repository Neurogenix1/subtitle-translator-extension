/* Caption cue parsers shared by the content script and Node unit tests.
 * Loaded before content.js as a classic script; exposes globalThis.YTSTParsers.
 * In Node, require() returns the same API. */
(function init(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.YTSTParsers = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function buildParsers() {
  "use strict";

  function normalizeText(value) {
    return String(value ?? "").replace(/\s+/g, " ").trim();
  }

  function cleanCues(list) {
    const out = [];
    for (const raw of list || []) {
      if (!raw || typeof raw !== "object") continue;
      const text = normalizeText(raw.text);
      if (!text) continue;
      const start = Math.max(0, Number(raw.start) || 0);
      const end = Math.max(start + 0.2, Number(raw.end) || start + 2);
      const parsedId = Number(raw.id);
      const id = Number.isInteger(parsedId) && parsedId > 0 ? parsedId : out.length + 1;
      out.push({ id, start: Math.round(start * 1000) / 1000, end: Math.round(end * 1000) / 1000, text });
    }
    const seen = new Set();
    let nextId = 1;
    for (const cue of out) {
      if (seen.has(cue.id)) {
        while (seen.has(nextId)) nextId += 1;
        cue.id = nextId;
      }
      seen.add(cue.id);
    }
    out.sort((a, b) => a.start - b.start || a.end - b.end || a.id - b.id);
    return out;
  }

  // ------------------------------------------------------- auto-caption (ASR) cleanup
  // YouTube auto-captions arrive as fragmented rolling windows: each cue often repeats
  // the previous cue's text and overlaps it in time. These helpers are pure and are
  // applied only to ASR cues; manual captions and Whisper-generated cues stay untouched.

  const ASR_NOISE_TAG = /\[(?:music|applause|laughter|silence|noise|inaudible|sound effect|background noise)[^\]]*\]/gi;
  const STRONG_END = /[.!?…؟]["')\]]?$/;

  function stripCaptionNoise(value) {
    return normalizeText(
      String(value ?? "")
        .replace(ASR_NOISE_TAG, " ")
        .replace(/(?:^|\s)>{1,}\s*/g, " ")
        .replace(/[♪♫]/g, " ")
        .replace(/\s+([,.;:!?…؟])/g, "$1")
    );
  }

  function startsWithCaptionPrefix(text, prefix) {
    if (!prefix) return false;
    if (text === prefix) return true;
    if (!text.startsWith(prefix)) return false;
    const next = text.charAt(prefix.length);
    return next === "" || /\s/.test(next) || /[,.;:!?…؟]/.test(next);
  }

  function dedupeRollingCues(list, options = {}) {
    const maxGap = Number.isFinite(Number(options.maxGap)) ? Math.max(0, Number(options.maxGap)) : 0.8;
    const out = [];
    let chain = "";
    let lastEnd = -Infinity;
    for (const raw of list || []) {
      if (!raw || typeof raw !== "object") continue;
      const text = stripCaptionNoise(raw.text);
      if (!text) continue;
      const start = Math.max(0, Number(raw.start) || 0);
      const end = Math.max(start + 0.2, Number(raw.end) || start + 2);
      const gap = start - lastEnd;
      if (gap > maxGap + 0.05) chain = "";

      if (chain && startsWithCaptionPrefix(text, chain)) {
        let suffix = text.slice(chain.length).trim();
        if (!suffix) {
          if (out.length) out[out.length - 1].end = Math.max(out[out.length - 1].end, end);
          lastEnd = Math.max(lastEnd, end);
          continue;
        }
        if (/^[,.;:!?…؟]+$/.test(suffix)) {
          // A rolling window that only adds punctuation (often the sentence boundary).
          if (out.length) {
            const prev = out[out.length - 1];
            if (!/[.!?…؟]$/.test(prev.text)) prev.text += suffix.charAt(0);
            prev.end = Math.max(prev.end, end);
          }
          chain += suffix;
          lastEnd = Math.max(lastEnd, end);
          continue;
        }
        suffix = suffix.replace(/^[,.;:!?…؟]+\s*/, "").trim();
        if (!suffix) {
          if (out.length) out[out.length - 1].end = Math.max(out[out.length - 1].end, end);
          lastEnd = Math.max(lastEnd, end);
          continue;
        }
        out.push({ start, end, text: suffix });
        chain = normalizeText(`${chain} ${suffix}`);
        lastEnd = end;
        continue;
      }

      if (chain && startsWithCaptionPrefix(chain, text)) {
        // A stale, shorter repeat of the current rolling line.
        if (out.length) out[out.length - 1].end = Math.max(out[out.length - 1].end, end);
        lastEnd = Math.max(lastEnd, end);
        continue;
      }

      if (chain && start < lastEnd - 0.05 && gap <= maxGap && text.length >= 8 && chain.includes(text)) {
        // Overlapping duplicate phrasing that is not a pure prefix.
        if (out.length) out[out.length - 1].end = Math.max(out[out.length - 1].end, end);
        lastEnd = Math.max(lastEnd, end);
        continue;
      }

      out.push({ start, end, text });
      chain = text;
      lastEnd = end;
    }
    return out;
  }

  function mergeAsrFragments(list, options = {}) {
    const maxDuration = Number.isFinite(Number(options.maxDuration)) ? Math.max(1, Number(options.maxDuration)) : 6;
    const maxChars = Number.isFinite(Number(options.maxChars)) ? Math.max(10, Number(options.maxChars)) : 90;
    const maxGap = Number.isFinite(Number(options.maxGap)) ? Math.max(0, Number(options.maxGap)) : 0.8;
    const merged = [];
    let cur = null;
    for (const raw of list || []) {
      if (!raw || typeof raw !== "object") continue;
      const text = normalizeText(raw.text);
      if (!text) continue;
      const start = Math.max(0, Number(raw.start) || 0);
      const end = Math.max(start + 0.2, Number(raw.end) || start + 2);
      if (!cur) {
        cur = { start, end, text };
        continue;
      }
      const gap = start - cur.end;
      const joined = normalizeText(`${cur.text} ${text}`);
      const duration = Math.max(cur.end, end) - cur.start;
      const sentenceEnd = STRONG_END.test(cur.text);
      const overflow = duration > maxDuration + 0.001 || joined.length > maxChars;
      if (sentenceEnd || gap > maxGap || overflow) {
        const prevEnd = cur.end;
        merged.push(cur);
        const nextStart = start < prevEnd ? prevEnd : start;
        cur = { start: nextStart, end: Math.max(end, nextStart + 0.2), text };
      } else {
        cur.text = joined;
        cur.end = Math.max(cur.end, end);
      }
    }
    if (cur) merged.push(cur);
    return merged;
  }

  function splitLongAsrCue(cue, maxChars) {
    const text = normalizeText(cue.text);
    if (text.length <= maxChars) return [cue];
    const words = text.split(" ");
    const parts = [];
    let current = "";
    for (const word of words) {
      if (!current) current = word;
      else if (current.length + 1 + word.length <= maxChars) current += ` ${word}`;
      else {
        parts.push(current);
        current = word;
      }
    }
    if (current) parts.push(current);
    if (parts.length <= 1) return [cue];
    const total = text.length;
    const duration = Math.max(0.4, cue.end - cue.start);
    const out = [];
    let offset = cue.start;
    for (let i = 0; i < parts.length; i += 1) {
      const last = i === parts.length - 1;
      const share = parts[i].length / total;
      const end = last
        ? Math.max(offset + 0.2, cue.end)
        : Math.min(cue.end, Math.max(offset + 0.2, offset + duration * share));
      out.push({
        start: Math.round(offset * 1000) / 1000,
        end: Math.round(Math.max(end, offset + 0.2) * 1000) / 1000,
        text: parts[i],
      });
      offset = end;
    }
    return out;
  }

  function cleanAsrCues(list, options = {}) {
    const opts = {
      maxDuration: Number.isFinite(Number(options.maxDuration)) ? Math.max(1, Number(options.maxDuration)) : 6,
      maxChars: Number.isFinite(Number(options.maxChars)) ? Math.max(10, Number(options.maxChars)) : 90,
      maxGap: Number.isFinite(Number(options.maxGap)) ? Math.max(0, Number(options.maxGap)) : 0.8,
    };
    const deduped = dedupeRollingCues(list, opts);
    const merged = mergeAsrFragments(deduped, opts);
    const split = [];
    for (const cue of merged) split.push(...splitLongAsrCue(cue, opts.maxChars));
    return cleanCues(split.map((cue, index) => ({ id: index + 1, start: cue.start, end: cue.end, text: cue.text })));
  }

  function parseJson3(raw) {
    const data = JSON.parse(String(raw));
    const out = [];
    for (const event of Array.isArray(data.events) ? data.events : []) {
      if (!event || typeof event !== "object") continue;
      const segs = Array.isArray(event.segs) ? event.segs : [];
      const text = normalizeText(segs.map((seg) => (seg && seg.utf8) || "").join(""));
      if (!text) continue;
      const start = Math.max(0, Number(event.tStartMs) || 0) / 1000;
      const dur = Number(event.dDurationMs);
      out.push({ start, end: start + (Number.isFinite(dur) && dur > 0 ? dur / 1000 : 2), text });
    }
    return out;
  }

  function decodeEntities(value) {
    const named = {
      amp: "&",
      lt: "<",
      gt: ">",
      quot: '"',
      apos: "'",
      nbsp: " ",
    };
    return String(value ?? "").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
      const key = String(entity).toLowerCase();
      if (key.startsWith("#x")) {
        const code = Number.parseInt(key.slice(2), 16);
        return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : match;
      }
      if (key.startsWith("#")) {
        const code = Number.parseInt(key.slice(1), 10);
        return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : match;
      }
      return Object.prototype.hasOwnProperty.call(named, key) ? named[key] : match;
    });
  }

  function stripMarkup(value) {
    return String(value ?? "")
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<[^>]*>/g, " ")
      .replace(/\s+/g, " ");
  }

  function attrValue(attrs, name) {
    const pattern = new RegExp("(?:^|\\s)" + name + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)')", "i");
    const match = pattern.exec(String(attrs || ""));
    return match ? (match[1] ?? match[2] ?? "") : "";
  }

  function parseXmlFallback(raw) {
    const out = [];
    const pattern = /<(?:[A-Za-z_][\w.-]*:)?(text|p)\b([^>]*)>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?\1>/gi;
    let match;
    while ((match = pattern.exec(raw))) {
      const tag = match[1].toLowerCase();
      const attrs = match[2] || "";
      const content = match[3] || "";
      let start = 0;
      let dur = 2;
      if (tag === "text") {
        start = Number(attrValue(attrs, "start")) || 0;
        dur = Number(attrValue(attrs, "dur")) || 2;
      } else {
        start = (Number(attrValue(attrs, "t")) || 0) / 1000;
        dur = (Number(attrValue(attrs, "d")) || 2000) / 1000;
      }
      const text = normalizeText(decodeEntities(stripMarkup(content)));
      if (text) out.push({ start, end: start + dur, text });
    }
    return out;
  }

  function parseXmlTimedText(raw) {
    const source = String(raw || "").replace(/^\uFEFF/, "");
    if (!source.trim()) return [];
    if (typeof DOMParser === "function") {
      try {
        const doc = new DOMParser().parseFromString(source, "text/xml");
        if (!doc.getElementsByTagName("parsererror").length) {
          const out = [];
          for (const el of Array.from(doc.getElementsByTagName("*"))) {
            if (el.localName !== "text" && el.localName !== "p") continue;
            let start = 0;
            let dur = 2;
            if (el.localName === "text") {
              start = Number(el.getAttribute("start")) || 0;
              dur = Number(el.getAttribute("dur")) || 2;
            } else {
              start = (Number(el.getAttribute("t")) || 0) / 1000;
              dur = (Number(el.getAttribute("d")) || 2000) / 1000;
            }
            const text = normalizeText(el.textContent);
            if (text) out.push({ start, end: start + dur, text });
          }
          return out;
        }
      } catch (_err) {
        /* fall through to the regex parser */
      }
    }
    return parseXmlFallback(source);
  }

  function parseVtt(raw) {
    const source = String(raw || "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    const out = [];
    const timestamp = /(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[.,](\d{1,3})\s*-->\s*(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[.,](\d{1,3})/;
    for (const block of source.split(/\n{2,}/)) {
      const lines = block.split("\n").map((line) => line.trim()).filter(Boolean);
      for (let i = 0; i < lines.length; i += 1) {
        const match = timestamp.exec(lines[i]);
        if (!match) continue;
        const frac = (value) => Number((String(value || "0") + "00").slice(0, 3)) / 1000;
        const start = Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0) + frac(match[4]);
        const end = Number(match[5] || 0) * 3600 + Number(match[6] || 0) * 60 + Number(match[7] || 0) + frac(match[8]);
        const text = normalizeText(decodeEntities(stripMarkup(lines.slice(i + 1).join(" "))));
        if (text) out.push({ start, end, text });
        break;
      }
    }
    return out;
  }

  function parseCaptionPayload(raw) {
    const text = String(raw || "").trim();
    if (!text) return [];
    try {
      if (text.startsWith("{")) return cleanCues(parseJson3(text));
      if (text.startsWith("WEBVTT")) return cleanCues(parseVtt(text));
      if (text.startsWith("<")) return cleanCues(parseXmlTimedText(text));
    } catch (_err) {
      return [];
    }
    return [];
  }

  return {
    normalizeText,
    cleanCues,
    stripCaptionNoise,
    dedupeRollingCues,
    mergeAsrFragments,
    splitLongAsrCue,
    cleanAsrCues,
    parseJson3,
    parseXmlTimedText,
    parseVtt,
    parseCaptionPayload,
  };
});
