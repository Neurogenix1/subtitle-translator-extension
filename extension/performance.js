/* Stage 6 performance helpers shared by content.js, background.js and Node tests.
 * Pure logic only: render-loop gating, render key, translation batch ordering,
 * request dedupe keys and a cleanup bag for per-navigation resources.
 * Loaded before content.js / background.js as a classic script; exposes
 * globalThis.YTSTPerformance. In Node, require() returns the same API. */
(function init(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.YTSTPerformance = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function buildPerformanceHelpers() {
  "use strict";

  function normalizeIdSet(value) {
    if (value instanceof Set) return value;
    if (value instanceof Map) return new Set(value.keys());
    if (Array.isArray(value)) return new Set(value);
    if (value && typeof value.has === "function") return value;
    return new Set();
  }

  // ---------------------------------------------------------------- render loop

  // The rAF loop only needs to tick while a video is actually playing in a
  // visible tab. Paused/seeked/settings changes render explicitly on events.
  function shouldRunRenderLoop({
    enabled = false,
    videoId = null,
    hasVideo = false,
    paused = true,
    hidden = false,
  } = {}) {
    if (!enabled) return false;
    if (!videoId) return false;
    if (!hasVideo) return false;
    if (hidden) return false;
    if (paused) return false;
    return true;
  }

  // Returns the key for the currently displayed subtitle. When it matches the
  // previous key the overlay DOM is not touched at all.
  function buildRenderKey({
    cueId = null,
    showOriginal = false,
    showTranslated = false,
    original = "",
    translated = "",
    settings = {},
  } = {}) {
    if (cueId === null || cueId === undefined || cueId === "") return "hidden";
    if (!showOriginal && !showTranslated) return "hidden";
    const cfg = settings && typeof settings === "object" ? settings : {};
    return [
      cueId,
      showOriginal ? 1 : 0,
      showTranslated ? 1 : 0,
      original,
      translated,
      cfg.fontSize,
      cfg.targetLang,
      cfg.displayMode,
      cfg.textColor,
      cfg.backgroundOpacity,
      cfg.textOutline ? 1 : 0,
      cfg.bold ? 1 : 0,
    ].join("|");
  }

  // ---------------------------------------------------------------- generation polling

  // Adaptive status polling: start at 1s and grow gradually to a 3s cap so
  // long jobs produce fewer status requests without delaying early feedback.
  function pollDelayMs(attempt, { initialMs = 1000, maxMs = 3000, factor = 1.5 } = {}) {
    const n = Math.max(0, Math.floor(Number(attempt) || 0));
    const initial = Math.max(0, Number(initialMs) || 0);
    const cap = Math.max(initial, Number(maxMs) || 0);
    const growth = Math.max(1, Number(factor) || 1);
    const raw = initial * Math.pow(growth, n);
    if (!Number.isFinite(raw)) return cap;
    return Math.min(cap, Math.round(raw));
  }

  // ---------------------------------------------------------------- translation order

  // Pick the next batch of untranslated cues, preferring the cue at/after the
  // current playback position so the next few seconds are translated ahead of
  // time. Earlier cues are only used after every upcoming cue is covered.
  function pickTranslationBatch(cues, translatedIds, options = {}) {
    const list = Array.isArray(cues) ? cues : [];
    if (!list.length) return [];
    const limitRaw = Number(options.limit);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 40;
    const translated = normalizeIdSet(translatedIds);
    const excluded = normalizeIdSet(options.excludedIds);
    const missing = [];
    for (let i = 0; i < list.length; i += 1) {
      const cue = list[i];
      if (!cue || typeof cue !== "object") continue;
      if (translated.has(cue.id) || excluded.has(cue.id)) continue;
      missing.push(i);
    }
    if (!missing.length) return [];

    const nowRaw = Number(options.currentTime);
    const now = Number.isFinite(nowRaw) ? nowRaw : 0;
    let anchor = list.length - 1;
    for (let i = 0; i < list.length; i += 1) {
      const cue = list[i] || {};
      const start = Number(cue.start) || 0;
      const endRaw = Number(cue.end);
      const end = Number.isFinite(endRaw) ? endRaw : start + 2;
      if (end > now) {
        anchor = i;
        break;
      }
    }

    const picked = [];
    for (let pass = 0; pass < 2 && picked.length < limit; pass += 1) {
      const from = pass === 0 ? anchor : 0;
      const to = pass === 0 ? list.length : anchor;
      for (let i = from; i < to && picked.length < limit; i += 1) {
        const cue = list[i];
        if (!cue || translated.has(cue.id) || excluded.has(cue.id)) continue;
        picked.push(cue);
      }
    }
    return picked;
  }

  // ---------------------------------------------------------------- request dedupe

  function canonicalCue(cue) {
    if (!cue || typeof cue !== "object") return null;
    const id = Number(cue.id);
    const start = Number(cue.start);
    const end = Number(cue.end);
    if (!Number.isFinite(id) || !Number.isFinite(start) || !Number.isFinite(end)) return null;
    return { id, start, end, text: String(cue.text == null ? "" : cue.text) };
  }

  // Stable key for POST /translate-cues. Two tabs requesting the same batch
  // get the same key regardless of object property order.
  function translationRequestKey(body) {
    if (!body || typeof body !== "object") return "";
    const videoId = String(body.video_id == null ? "" : body.video_id).trim();
    const targetLang = String(body.target_lang == null ? "" : body.target_lang).trim().toLowerCase();
    if (!videoId || !targetLang) return "";
    if (!Array.isArray(body.cues)) return "";
    const cues = [];
    for (const raw of body.cues) {
      const cue = canonicalCue(raw);
      if (!cue) return "";
      cues.push(cue);
    }
    return JSON.stringify({ video_id: videoId, target_lang: targetLang, cues });
  }

  function createInFlightDeduper() {
    const inFlight = new Map();
    return {
      run(key, task) {
        if (!key) return Promise.resolve().then(task);
        const existing = inFlight.get(key);
        if (existing) return existing;
        let promise;
        promise = Promise.resolve()
          .then(task)
          .finally(() => {
            if (inFlight.get(key) === promise) inFlight.delete(key);
          });
        inFlight.set(key, promise);
        return promise;
      },
      has(key) {
        return inFlight.has(key);
      },
      get size() {
        return inFlight.size;
      },
    };
  }

  // ---------------------------------------------------------------- cleanup bag

  // Tracks listeners, timers and observers for one navigation / page scope so
  // SPA navigation can dispose everything exactly once.
  function createCleanupBag() {
    let disposed = false;
    const cleanups = [];

    function add(fn) {
      if (typeof fn !== "function") return () => {};
      if (disposed) {
        try {
          fn();
        } catch (_err) {
          /* cleanup errors must not break teardown */
        }
        return () => {};
      }
      let active = true;
      const entry = () => {
        if (!active) return;
        active = false;
        const index = cleanups.indexOf(entry);
        if (index >= 0) cleanups.splice(index, 1);
        try {
          fn();
        } catch (_err) {
          /* cleanup errors must not break teardown */
        }
      };
      cleanups.push(entry);
      return entry;
    }

    function listen(target, type, handler, options) {
      if (!target || typeof target.addEventListener !== "function") return () => {};
      if (disposed) return () => {};
      target.addEventListener(type, handler, options);
      return add(() => {
        if (typeof target.removeEventListener === "function") {
          target.removeEventListener(type, handler, options);
        }
      });
    }

    function timeout(fn, ms) {
      if (typeof fn !== "function") return () => {};
      let handle = null;
      let off = null;
      const run = () => {
        if (off) off();
        fn();
      };
      handle = setTimeout(run, Math.max(0, Number(ms) || 0));
      off = add(() => clearTimeout(handle));
      return off;
    }

    function interval(fn, ms) {
      if (typeof fn !== "function") return () => {};
      if (disposed) return () => {};
      const handle = setInterval(fn, Math.max(1, Number(ms) || 1));
      return add(() => clearInterval(handle));
    }

    function sleep(ms) {
      return new Promise((resolve) => {
        if (disposed) {
          resolve();
          return;
        }
        let settled = false;
        let off = null;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (off) off();
          resolve();
        };
        const timer = setTimeout(finish, Math.max(0, Number(ms) || 0));
        off = add(finish);
      });
    }

    function observe(observer) {
      if (!observer || typeof observer.disconnect !== "function") return () => {};
      return add(() => observer.disconnect());
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      while (cleanups.length) {
        const entry = cleanups.pop();
        try {
          entry();
        } catch (_err) {
          /* keep disposing the rest */
        }
      }
    }

    return {
      add,
      listen,
      timeout,
      interval,
      sleep,
      observe,
      dispose,
      get disposed() {
        return disposed;
      },
      get size() {
        return cleanups.length;
      },
    };
  }

  return {
    shouldRunRenderLoop,
    buildRenderKey,
    pollDelayMs,
    pickTranslationBatch,
    translationRequestKey,
    createInFlightDeduper,
    createCleanupBag,
  };
});
