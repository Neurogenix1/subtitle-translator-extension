const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const Perf = require("../performance.js");
const { POPUP_STRINGS } = require("../popup-i18n.js");

const ROOT = path.join(__dirname, "..");
const REPO = path.join(ROOT, "..");

// ---------------------------------------------------------------- fake IndexedDB

function queueRequest(executor) {
  const request = {};
  queueMicrotask(() => {
    try {
      request.result = executor();
      if (typeof request.onsuccess === "function") request.onsuccess();
    } catch (err) {
      request.error = err;
      if (typeof request.onerror === "function") request.onerror();
    }
  });
  return request;
}

function createFakeIndexedDB() {
  const databases = new Map();

  function makeDb() {
    const stores = new Map();
    return {
      _stores: stores,
      objectStoreNames: { contains: (name) => stores.has(name) },
      createObjectStore(name, options = {}) {
        const store = { keyPath: options.keyPath || "key", data: new Map() };
        stores.set(name, store);
        return store;
      },
      transaction(name) {
        const store = stores.get(name);
        if (!store) throw new Error(`Missing object store: ${name}`);
        const tx = {
          oncomplete: null,
          onerror: null,
          onabort: null,
          objectStore() {
            return {
              get: (key) => queueRequest(() => store.data.get(key)),
              getAll: () => queueRequest(() => Array.from(store.data.values())),
              getAllKeys: () => queueRequest(() => Array.from(store.data.keys())),
              put: (value) =>
                queueRequest(() => {
                  store.data.set(value[store.keyPath], value);
                  return value[store.keyPath];
                }),
              delete: (key) =>
                queueRequest(() => {
                  store.data.delete(key);
                  return undefined;
                }),
              clear: () =>
                queueRequest(() => {
                  store.data.clear();
                  return undefined;
                }),
            };
          },
        };
        setTimeout(() => {
          if (typeof tx.oncomplete === "function") tx.oncomplete();
        }, 0);
        return tx;
      },
    };
  }

  return {
    _databases: databases,
    open(name) {
      const request = {};
      queueMicrotask(() => {
        let entry = databases.get(name);
        const fresh = !entry;
        if (!entry) {
          entry = { db: makeDb(), created: false };
          databases.set(name, entry);
        }
        request.result = entry.db;
        try {
          if (fresh && !entry.created) {
            entry.created = true;
            if (typeof request.onupgradeneeded === "function") request.onupgradeneeded();
          }
          if (typeof request.onsuccess === "function") request.onsuccess();
        } catch (err) {
          request.error = err;
          if (typeof request.onerror === "function") request.onerror();
        }
      });
      return request;
    },
  };
}

globalThis.indexedDB = createFakeIndexedDB();
const Cache = require("../translation-cache.js");

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- render loop gating

test("render loop runs only while enabled, video present, playing and tab visible", () => {
  const base = { enabled: true, videoId: "dQw4w9WgXcQ", hasVideo: true, paused: false, hidden: false };
  assert.equal(Perf.shouldRunRenderLoop(base), true);
  assert.equal(Perf.shouldRunRenderLoop({ ...base, enabled: false }), false);
  assert.equal(Perf.shouldRunRenderLoop({ ...base, videoId: null }), false);
  assert.equal(Perf.shouldRunRenderLoop({ ...base, hasVideo: false }), false);
  assert.equal(Perf.shouldRunRenderLoop({ ...base, paused: true }), false);
  assert.equal(Perf.shouldRunRenderLoop({ ...base, hidden: true }), false);
  assert.equal(Perf.shouldRunRenderLoop(), false);
});

test("buildRenderKey changes only when the displayed cue or visible style changes", () => {
  const cue = {
    cueId: 4,
    showOriginal: true,
    showTranslated: true,
    original: "hello",
    translated: "سلام",
    settings: {
      fontSize: 26,
      targetLang: "fa",
      displayMode: "both",
      textColor: "#ffffff",
      backgroundOpacity: 82,
      textOutline: true,
      bold: false,
    },
  };
  const key = Perf.buildRenderKey(cue);
  assert.notEqual(key, "hidden");
  assert.equal(Perf.buildRenderKey({ ...cue }), key);
  assert.notEqual(Perf.buildRenderKey({ ...cue, cueId: 5 }), key);
  assert.notEqual(Perf.buildRenderKey({ ...cue, translated: "درود" }), key);
  assert.notEqual(Perf.buildRenderKey({ ...cue, settings: { ...cue.settings, fontSize: 30 } }), key);
  assert.notEqual(Perf.buildRenderKey({ ...cue, settings: { ...cue.settings, bold: true } }), key);
  // Hidden states collapse to the same key so the overlay is not restyled.
  assert.equal(Perf.buildRenderKey({}), "hidden");
  assert.equal(Perf.buildRenderKey({ ...cue, showOriginal: false, showTranslated: false }), "hidden");
  assert.equal(Perf.buildRenderKey({ ...cue, cueId: null }), "hidden");
});

// ---------------------------------------------------------------- translation scheduling & dedupe

test("pickTranslationBatch prioritises upcoming cues and wraps to earlier cues", () => {
  const cues = Array.from({ length: 10 }, (_, i) => ({
    id: i + 1,
    start: i * 10,
    end: i * 10 + 9,
    text: `cue ${i + 1}`,
  }));
  // At t=35 the anchor is cue 4 (index 3, 30-39): fill from the anchor onward first.
  const picked = Perf.pickTranslationBatch(cues, new Set(), { currentTime: 35, limit: 6 });
  assert.deepEqual(picked.map((cue) => cue.id), [4, 5, 6, 7, 8, 9]);
  const wrapped = Perf.pickTranslationBatch(cues, new Set([4, 5, 6, 7, 8, 9]), { currentTime: 35, limit: 3 });
  assert.deepEqual(wrapped.map((cue) => cue.id), [10, 1, 2]);

  const excluded = Perf.pickTranslationBatch(cues, new Set([4]), {
    currentTime: 35,
    limit: 3,
    excludedIds: new Set([5]),
  });
  assert.deepEqual(excluded.map((cue) => cue.id), [6, 7, 8]);

  const allTranslated = new Set(cues.map((cue) => cue.id));
  assert.deepEqual(Perf.pickTranslationBatch(cues, allTranslated, { currentTime: 35, limit: 4 }), []);
  assert.deepEqual(Perf.pickTranslationBatch(cues, new Set(), { currentTime: 35, limit: 2 }), [
    cues[3],
    cues[4],
  ]);
  assert.deepEqual(Perf.pickTranslationBatch([], new Set(), { currentTime: 0, limit: 4 }), []);
  // Excluded cues in flight are never picked.
  const allInFlight = new Set(cues.map((cue) => cue.id));
  assert.deepEqual(
    Perf.pickTranslationBatch(cues, new Set(), { currentTime: 0, limit: 4, excludedIds: allInFlight }),
    []
  );
});

test("translationRequestKey is stable across property order and ignores unrelated fields", () => {
  const a = {
    video_id: "abc123",
    target_lang: "FA",
    cues: [
      { id: 1, start: 0, end: 2.5, text: "hello" },
      { id: 2, start: 2.5, end: 5, text: "world" },
    ],
  };
  const b = {
    target_lang: "fa",
    video_id: "abc123",
    extra: true,
    cues: [
      { text: "hello", end: 2.5, start: 0, id: 1 },
      { text: "world", id: 2, start: 2.5, end: 5 },
    ],
  };
  const keyA = Perf.translationRequestKey(a);
  assert.ok(keyA.length > 0);
  assert.equal(Perf.translationRequestKey(b), keyA);
  assert.notEqual(Perf.translationRequestKey({ ...a, target_lang: "en" }), keyA);
  assert.notEqual(
    Perf.translationRequestKey({ ...a, cues: [{ id: 1, start: 0, end: 2.5, text: "changed" }, a.cues[1]] }),
    keyA
  );
  assert.equal(Perf.translationRequestKey(null), "");
  assert.equal(Perf.translationRequestKey({ video_id: "", target_lang: "fa", cues: [] }), "");
  assert.equal(Perf.translationRequestKey({ video_id: "abc", target_lang: "fa", cues: [{ id: "x" }] }), "");
});

test("createInFlightDeduper shares concurrent identical requests and cleans up", async () => {
  const deduper = Perf.createInFlightDeduper();
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const task = async () => {
    calls += 1;
    await gate;
    return { ok: true, calls };
  };
  const p1 = deduper.run("key-a", task);
  const p2 = deduper.run("key-a", task);
  assert.equal(deduper.has("key-a"), true);
  assert.equal(deduper.size, 1);
  const p3 = deduper.run("key-b", task);
  release();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(calls, 2);
  assert.equal(r1, r2);
  assert.deepEqual(r3, { ok: true, calls: 2 });
  assert.equal(deduper.size, 0);

  // Failures are shared but do not poison future runs for the key.
  let failCalls = 0;
  const failing = async () => {
    failCalls += 1;
    throw new Error("boom");
  };
  await Promise.allSettled([deduper.run("key-c", failing), deduper.run("key-c", failing)]);
  assert.equal(failCalls, 1);
  assert.equal(deduper.has("key-c"), false);
  const retry = await deduper.run("key-c", async () => "recovered");
  assert.equal(retry, "recovered");
  // Empty keys bypass the deduper entirely.
  let bypass = 0;
  await Promise.all([
    deduper.run("", async () => ++bypass),
    deduper.run("", async () => ++bypass),
  ]);
  assert.equal(bypass, 2);
});

// ---------------------------------------------------------------- cache keys, selection, eviction, merge

test("cache key includes video, target language, model and version", () => {
  assert.equal(Cache.CACHE_VERSION, 2);
  const base = { videoId: "abc123", targetLang: "fa", model: "gpt-4o-mini", version: 1 };
  const key = Cache.buildCacheKey(base);
  assert.equal(key, "ytst:v1:abc123:fa:gpt-4o-mini");
  assert.equal(Cache.buildCacheKey({ ...base, targetLang: "FA " }), key);
  assert.notEqual(Cache.buildCacheKey({ ...base, targetLang: "en" }), key);
  assert.notEqual(Cache.buildCacheKey({ ...base, model: "gpt-4.1-mini" }), key);
  assert.notEqual(Cache.buildCacheKey({ ...base, version: 2 }), key);
  assert.equal(Cache.buildCacheKey({ ...base, version: 2 }), "ytst:v2:abc123:fa:gpt-4o-mini");
  assert.equal(
    Cache.buildCacheKey({ videoId: "abc123", targetLang: "fa", model: "gpt-4o-mini" }),
    "ytst:v2:abc123:fa:gpt-4o-mini"
  );
  assert.equal(Cache.buildCacheKey({ ...base, videoId: "" }), "");
  assert.equal(Cache.buildCacheKey({ ...base, targetLang: "" }), "");
  assert.equal(Cache.buildCacheKey({ ...base, version: 0 }), "");
  // Special characters cannot collide with the separator.
  assert.notEqual(
    Cache.buildCacheKey({ videoId: "a:b", targetLang: "fa", model: "m" }),
    Cache.buildCacheKey({ videoId: "a", targetLang: "fa", model: "b:m" })
  );
});

test("selectCachedEntry honours exact model or latest matching entry", () => {
  const make = (model, lastUsedAt, version = Cache.CACHE_VERSION) => ({
    videoId: "vid1",
    targetLang: "fa",
    model,
    version,
    cues: [{ id: 1, start: 0, end: 1, text: "hi" }],
    translations: { 1: "سلام" },
    statuses: { 1: "ok" },
    updatedAt: lastUsedAt,
    lastUsedAt,
  });
  const entries = [
    make("model-old", 100),
    make("model-new", 300),
    make("model-new", 500, Cache.CACHE_VERSION + 1),
    make("model-old", 200, Cache.CACHE_VERSION + 1),
  ];
  assert.equal(Cache.selectCachedEntry(entries, { videoId: "vid1", targetLang: "fa", model: "model-old" }).lastUsedAt, 100);
  assert.equal(Cache.selectCachedEntry(entries, { videoId: "vid1", targetLang: "fa" }).lastUsedAt, 300);
  assert.equal(
    Cache.selectCachedEntry(entries, { videoId: "vid1", targetLang: "fa", version: Cache.CACHE_VERSION + 1 }).model,
    "model-new"
  );
  assert.equal(Cache.selectCachedEntry(entries, { videoId: "vid1", targetLang: "fa", model: "missing" }), null);
  assert.equal(Cache.selectCachedEntry(entries, { videoId: "other", targetLang: "fa" }), null);
  assert.equal(Cache.selectCachedEntry(entries, { videoId: "vid1", targetLang: "en" }), null);
  // Old version entries are ignored by default after the cache version bump.
  assert.equal(
    Cache.selectCachedEntry([make("model-old", 100, Cache.CACHE_VERSION - 1)], {
      videoId: "vid1",
      targetLang: "fa",
      model: "model-old",
    }),
    null
  );
});

test("planCacheEviction enforces entry and byte caps with LRU order while protecting the new entry", () => {
  const entries = [
    { key: "a", size: 40, lastUsedAt: 1 },
    { key: "b", size: 40, lastUsedAt: 2 },
    { key: "c", size: 40, lastUsedAt: 3 },
    { key: "new", size: 40, lastUsedAt: 4 },
  ];
  const byCount = Cache.planCacheEviction(entries, { maxEntries: 2, maxBytes: 1000, protectKey: "new" });
  assert.deepEqual(byCount.evictKeys, ["a", "b"]);
  assert.equal(byCount.keptCount, 2);
  assert.equal(byCount.keptBytes, 80);

  const byBytes = Cache.planCacheEviction(entries, { maxEntries: 10, maxBytes: 90, protectKey: "new" });
  assert.deepEqual(byBytes.evictKeys, ["a", "b"]);
  assert.equal(byBytes.keptBytes, 80);

  // Lightly used entries are evicted before recently used ones.
  const lru = Cache.planCacheEviction(
    [
      { key: "old", size: 10, lastUsedAt: 5 },
      { key: "recent", size: 10, lastUsedAt: 100 },
      { key: "new", size: 10, lastUsedAt: 50 },
      { key: "stale", size: 10, lastUsedAt: 1 },
    ],
    { maxEntries: 2, maxBytes: 1000, protectKey: "new" }
  );
  assert.deepEqual(lru.evictKeys, ["stale", "old"]);

  // Protected entry is never evicted even when alone over the cap.
  const protectedOnly = Cache.planCacheEviction([{ key: "new", size: 500, lastUsedAt: 1 }], {
    maxEntries: 1,
    maxBytes: 100,
    protectKey: "new",
  });
  assert.deepEqual(protectedOnly.evictKeys, []);
  assert.equal(protectedOnly.keptCount, 1);
});

test("mergeCachedTranslations matches by id and source text and reports completeness", () => {
  const cached = {
    cues: [
      { id: 1, start: 0, end: 2, text: "hello" },
      { id: 2, start: 2, end: 4, text: "world" },
      { id: 3, start: 4, end: 6, text: "old text" },
    ],
    translations: { 1: "سلام", 2: "جهان", 3: "قدیمی" },
    statuses: { 1: "ok", 2: "ok", 3: "ok" },
  };
  const same = [
    { id: 1, start: 0, end: 2, text: "hello" },
    { id: 2, start: 2, end: 4, text: "world" },
    { id: 3, start: 4, end: 6, text: "old text" },
  ];
  const complete = Cache.mergeCachedTranslations(same, cached);
  assert.equal(complete.matched, 3);
  assert.equal(complete.complete, true);
  assert.equal(complete.failedIds.size, 0);
  assert.equal(complete.map.get(2), "جهان");

  const changed = [
    same[0],
    same[1],
    { id: 3, start: 4, end: 6, text: "new text" },
    { id: 4, start: 6, end: 8, text: "untranslated" },
  ];
  const partial = Cache.mergeCachedTranslations(changed, cached);
  assert.equal(partial.matched, 2);
  assert.equal(partial.complete, false);
  assert.equal(partial.map.has(3), false);
  assert.equal(partial.map.has(4), false);

  const failedEntry = {
    ...cached,
    statuses: { 1: "ok", 2: "failed", 3: "ok" },
  };
  const failedMerge = Cache.mergeCachedTranslations(same, failedEntry);
  assert.equal(failedMerge.matched, 2);
  assert.equal(failedMerge.complete, false);
  assert.equal(failedMerge.map.has(2), false);
  assert.equal(failedMerge.failedIds.has(2), true);
  assert.equal(failedMerge.failedIds.has(1), false);

  // Missing status metadata (e.g. legacy entries) is treated as failed, not ok.
  const legacyMerge = Cache.mergeCachedTranslations(same, {
    cues: cached.cues,
    translations: cached.translations,
  });
  assert.equal(legacyMerge.matched, 0);
  assert.equal(legacyMerge.complete, false);
  assert.equal(legacyMerge.failedIds.size, 3);

  const missingEntry = Cache.mergeCachedTranslations(same, null);
  assert.equal(missingEntry.matched, 0);
  assert.equal(missingEntry.complete, false);
  assert.equal(missingEntry.failedIds.size, 0);
});

test("buildCacheRecord and normalizeCachedEntry detect complete translation sets", () => {
  const baseInput = {
    videoId: "vid9",
    targetLang: "fa",
    model: "model-x",
    cues: [
      { id: 2, start: 2, end: 3, text: "b" },
      { id: 1, start: 0, end: 1, text: "a" },
    ],
    translations: { 1: "الف", 2: "ب" },
    statuses: { 1: "ok", 2: "ok" },
    sourceKind: "captions",
    captionMeta: { strategy: "timedtext-hook", auto: false, lang: "en", kind: "" },
  };
  const record = Cache.buildCacheRecord(baseInput, { now: 1234 });
  assert.ok(record);
  assert.equal(record.key, "ytst:v2:vid9:fa:model-x");
  assert.equal(record.version, 2);
  assert.deepEqual(record.cues.map((cue) => cue.id), [1, 2]);
  assert.equal(record.complete, true);
  assert.ok(record.size > 0);
  assert.equal(record.lastUsedAt, 1234);

  const normalized = Cache.normalizeCachedEntry(record);
  assert.equal(normalized.complete, true);
  assert.equal(normalized.key, record.key);

  const incomplete = Cache.normalizeCachedEntry({ ...record, translations: { 1: "الف" } });
  assert.equal(incomplete.complete, false);
  assert.equal(Cache.isCacheEntryComplete(incomplete), false);

  // A failed cue stays explicitly failed, its text is not stored, and the entry is incomplete.
  const failedRecord = Cache.buildCacheRecord({
    ...baseInput,
    statuses: { 1: "ok", 2: "failed" },
  });
  assert.equal(failedRecord.complete, false);
  assert.equal(failedRecord.statuses["1"], "ok");
  assert.equal(failedRecord.statuses["2"], "failed");
  assert.equal(failedRecord.translations["1"], "الف");
  assert.equal(Object.prototype.hasOwnProperty.call(failedRecord.translations, "2"), false);

  // Missing/unknown status metadata can never promote an entry to complete.
  const noStatuses = Cache.buildCacheRecord({ ...baseInput, statuses: undefined });
  assert.equal(noStatuses.complete, false);
  assert.deepEqual(noStatuses.translations, {});
  const unknownStatus = Cache.buildCacheRecord({
    ...baseInput,
    statuses: { 1: "ok", 2: "weird" },
  });
  assert.equal(unknownStatus.statuses["2"], "failed");
  assert.equal(unknownStatus.complete, false);
  assert.equal(Object.prototype.hasOwnProperty.call(unknownStatus.translations, "2"), false);

  assert.equal(Cache.buildCacheRecord({ videoId: "", targetLang: "fa", cues: [] }), null);
  assert.equal(Cache.normalizeCachedEntry(null), null);
});

test("IndexedDB cache stores, touches, selects latest, evicts LRU and clears entries", async () => {
  const rejected = await Cache.openCacheDb({}).then(
    () => null,
    (err) => err
  );
  assert.ok(rejected instanceof Error);

  await Cache.cacheClear();
  const cues = [
    { id: 1, start: 0, end: 2, text: "hello" },
    { id: 2, start: 2, end: 4, text: "world" },
  ];
  const translations = { 1: "سلام", 2: "جهان" };
  const statuses = { 1: "ok", 2: "ok" };
  await Cache.cachePut({ videoId: "v1", targetLang: "fa", model: "m1", cues, translations, statuses });
  await sleepMs(5);
  const hit = await Cache.cacheGet({ videoId: "v1", targetLang: "fa", model: "m1" });
  assert.ok(hit);
  assert.equal(hit.translations["1"], "سلام");
  assert.deepEqual(hit.statuses, statuses);
  assert.equal(hit.complete, true);
  assert.ok(hit.lastUsedAt > 0);

  // Unknown model falls back to the most recently used matching entry.
  await sleepMs(5);
  await Cache.cachePut({
    videoId: "v1",
    targetLang: "fa",
    model: "m2",
    cues,
    translations: { 1: "درود", 2: "دنیا" },
    statuses,
  });
  const latest = await Cache.cacheGet({ videoId: "v1", targetLang: "fa", model: null });
  assert.equal(latest.model, "m2");
  await sleepMs(5);
  const first = await Cache.cacheGet({ videoId: "v1", targetLang: "fa", model: "m1" });
  assert.equal(first.model, "m1");

  // LRU: touching m1 makes m2 the oldest; adding m3 over a 2-entry cap evicts m2.
  await sleepMs(5);
  await Cache.cachePut({ videoId: "v1", targetLang: "fa", model: "m3", cues, translations, statuses }, { maxEntries: 2 });
  assert.equal(await Cache.cacheGet({ videoId: "v1", targetLang: "fa", model: "m2" }), null);
  assert.ok(await Cache.cacheGet({ videoId: "v1", targetLang: "fa", model: "m1" }));
  assert.ok(await Cache.cacheGet({ videoId: "v1", targetLang: "fa", model: "m3" }));

  // Oversized entries are skipped instead of breaking the cache.
  const skipped = await Cache.cachePut(
    { videoId: "big", targetLang: "fa", model: "m1", cues, translations, statuses },
    { maxBytes: 10 }
  );
  assert.equal(skipped.stored, false);
  assert.equal(skipped.reason, "too_large");

  const cleared = await Cache.cacheClear();
  assert.equal(cleared, 2);
  assert.equal(await Cache.cacheGet({ videoId: "v1", targetLang: "fa", model: "m1" }), null);
});

test("IndexedDB cache persists explicit failed cue status without marking it complete", async () => {
  await Cache.cacheClear();
  const cues = [
    { id: 1, start: 0, end: 2, text: "hello" },
    { id: 2, start: 2, end: 4, text: "world" },
  ];
  const put = await Cache.cachePut({
    videoId: "partial",
    targetLang: "fa",
    model: "m1",
    cues,
    translations: { 1: "سلام", 2: "جهان" },
    statuses: { 1: "ok", 2: "failed" },
  });
  assert.equal(put.stored, true);
  const hit = await Cache.cacheGet({ videoId: "partial", targetLang: "fa", model: "m1" });
  assert.ok(hit);
  assert.equal(hit.complete, false);
  assert.equal(hit.statuses["1"], "ok");
  assert.equal(hit.statuses["2"], "failed");
  assert.equal(hit.translations["1"], "سلام");
  assert.equal(Object.prototype.hasOwnProperty.call(hit.translations, "2"), false);
  assert.equal(Cache.isCacheEntryComplete(hit), false);
  const merged = Cache.mergeCachedTranslations(cues, hit);
  assert.equal(merged.map.get(1), "سلام");
  assert.equal(merged.map.has(2), false);
  assert.equal(merged.complete, false);
  assert.equal(merged.failedIds.has(2), true);
  await Cache.cacheClear();
});

// ---------------------------------------------------------------- cleanup bag

function createFakeTarget() {
  const listeners = new Map();
  const stats = { added: 0, removed: 0 };
  return {
    stats,
    active() {
      let count = 0;
      for (const set of listeners.values()) count += set.size;
      return count;
    },
    dispatch(type, event = {}) {
      const set = listeners.get(type);
      if (!set) return;
      for (const handler of Array.from(set)) handler(event);
    },
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(handler);
      stats.added += 1;
    },
    removeEventListener(type, handler) {
      if (!listeners.has(type)) return;
      if (listeners.get(type).delete(handler)) stats.removed += 1;
    },
  };
}

test("cleanup bag removes listeners, timers and observers exactly once", async () => {
  const target = createFakeTarget();
  const bag = Perf.createCleanupBag();
  let seen = 0;
  bag.listen(target, "play", () => {
    seen += 1;
  });
  bag.listen(target, "seeked", () => {
    seen += 10;
  });
  assert.equal(target.active(), 2);
  target.dispatch("play");
  assert.equal(seen, 1);

  let disconnected = 0;
  bag.observe({
    disconnect() {
      disconnected += 1;
    },
  });

  let cleaned = 0;
  bag.add(() => {
    cleaned += 1;
  });
  let timeoutFired = false;
  bag.timeout(() => {
    timeoutFired = true;
  }, 5);
  let intervalTicks = 0;
  bag.interval(() => {
    intervalTicks += 1;
  }, 5);

  assert.ok(bag.size >= 5);
  bag.dispose();
  assert.equal(bag.disposed, true);
  assert.equal(bag.size, 0);
  assert.equal(target.active(), 0);
  assert.equal(target.stats.added, 2);
  assert.equal(target.stats.removed, 2);
  assert.equal(disconnected, 1);
  assert.equal(cleaned, 1);

  // Listener registered after dispose is never attached.
  bag.listen(target, "pause", () => {
    seen += 100;
  });
  assert.equal(target.active(), 0);
  assert.equal(target.stats.added, 2);

  // Disposing again does not repeat cleanup.
  bag.dispose();
  assert.equal(disconnected, 1);
  assert.equal(cleaned, 1);

  await sleepMs(25);
  assert.equal(timeoutFired, false);
  assert.equal(intervalTicks, 0);
  assert.equal(seen, 1);
});

test("cleanup bag sleep and timeout settle on disposal", async () => {
  const bag = Perf.createCleanupBag();
  const pending = bag.sleep(60000);
  const started = Date.now();
  bag.dispose();
  await pending;
  assert.ok(Date.now() - started < 500);
  await bag.sleep(60000); // already disposed: resolves immediately

  const bag2 = Perf.createCleanupBag();
  let fired = 0;
  const off = bag2.timeout(() => {
    fired += 1;
  }, 5);
  assert.equal(bag2.size, 1);
  await sleepMs(25);
  assert.equal(fired, 1);
  assert.equal(bag2.size, 0);
  off();
  assert.equal(fired, 1);
  bag2.dispose();
});

test("repeated SPA navigation creates and disposes per-page resources without leaks", async () => {
  const target = createFakeTarget();
  let activeObservers = 0;
  let totalDisconnects = 0;
  let handlerCalls = 0;
  const NAVIGATIONS = 25;

  for (let nav = 0; nav < NAVIGATIONS; nav += 1) {
    const bag = Perf.createCleanupBag();
    bag.listen(target, "play", () => {
      handlerCalls += 1;
    });
    bag.listen(target, "seeked", () => {
      handlerCalls += 1;
    });
    bag.observe({
      disconnect() {
        activeObservers -= 1;
        totalDisconnects += 1;
      },
    });
    activeObservers += 1;
    bag.interval(() => {}, 60000);
    bag.timeout(() => {}, 60000);
    assert.equal(target.active(), 2);
    assert.equal(activeObservers, 1);
    target.dispatch("play");
    // Navigation disposes the previous page scope and starts a fresh bag.
    bag.dispose();
    assert.equal(target.active(), 0);
    assert.equal(activeObservers, 0);
    assert.equal(bag.size, 0);
  }

  assert.equal(target.active(), 0);
  assert.equal(target.stats.added, NAVIGATIONS * 2);
  assert.equal(target.stats.removed, NAVIGATIONS * 2);
  assert.equal(totalDisconnects, NAVIGATIONS);
  assert.equal(activeObservers, 0);
  assert.equal(handlerCalls, NAVIGATIONS);
  target.dispatch("play");
  assert.equal(handlerCalls, NAVIGATIONS);
});

// ---------------------------------------------------------------- source / manifest wiring

test("pollDelayMs starts at 1s and grows to a 3s cap", () => {
  assert.equal(typeof Perf.pollDelayMs, "function");
  assert.equal(Perf.pollDelayMs(0), 1000);
  assert.equal(Perf.pollDelayMs(1), 1500);
  assert.equal(Perf.pollDelayMs(2), 2250);
  assert.equal(Perf.pollDelayMs(3), 3000);
  assert.equal(Perf.pollDelayMs(99), 3000);
  assert.equal(Perf.pollDelayMs(-5), 1000);
  assert.equal(Perf.pollDelayMs(1, { initialMs: 1000, maxMs: 3000 }), 1500);
});

test("manifest and service worker load Stage 6 modules in order", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
  const content = manifest.content_scripts.find((entry) => (entry.js || []).includes("content.js"));
  assert.ok(content, "content script entry missing");
  const js = content.js;
  for (const file of ["performance.js", "translation-cache.js", "content.js"]) {
    assert.ok(js.includes(file), `content script missing ${file}`);
  }
  assert.ok(js.indexOf("performance.js") < js.indexOf("content.js"));
  assert.ok(js.indexOf("translation-cache.js") < js.indexOf("content.js"));
  const background = fs.readFileSync(path.join(ROOT, "background.js"), "utf8");
  assert.match(background, /importScripts\("url-policy\.js", "error-handling\.js", "performance\.js", "translation-cache\.js"\)/);
  assert.ok(fs.existsSync(path.join(ROOT, "performance.js")));
  assert.ok(fs.existsSync(path.join(ROOT, "translation-cache.js")));
});

test("content, background and popup wire Stage 6 performance features", () => {
  const content = fs.readFileSync(path.join(ROOT, "content.js"), "utf8");
  assert.ok(content.includes("Performance.shouldRunRenderLoop"));
  assert.ok(content.includes("Performance.buildRenderKey"));
  assert.ok(content.includes("Performance.pickTranslationBatch"));
  assert.ok(content.includes("Performance.createCleanupBag"));
  assert.ok(content.includes('globalBag.listen(document, "visibilitychange", onVisibilityChanged)'));
  assert.ok(content.includes("state.navBag.dispose()"));
  assert.ok(content.includes("state.navBag = Performance.createCleanupBag()"));
  assert.ok(content.includes("reprioritizeTranslationOnSeek"));
  assert.ok(content.includes("cacheSaveChain"));
  assert.ok(content.includes('type: "cacheGet"'));
  assert.ok(content.includes('type: "cachePut"'));
  assert.ok(content.includes("failedCueIds"));
  assert.match(content, /maxAttempts:\s*1/);
  assert.ok(content.includes("statuses"));
  assert.ok(content.includes("ytstTranslateModel"));
  assert.ok(!content.includes('setInterval(onUrlMaybeChanged'));
  assert.ok(!content.includes('window.addEventListener("message"'));
  assert.ok(content.includes("renderNow()"));
  assert.ok(content.includes("Performance.pollDelayMs"));
  assert.ok(!content.includes("await sleep(700)"));
  assert.ok(!content.includes("job.cues"));
  assert.ok(content.includes('failure.code === "rate_limited"'));

  const background = fs.readFileSync(path.join(ROOT, "background.js"), "utf8");
  assert.ok(background.includes("createInFlightDeduper"));
  assert.ok(background.includes("Performance.translationRequestKey"));
  assert.ok(background.includes('message.type === "cacheGet"'));
  assert.ok(background.includes('message.type === "cachePut"'));
  assert.ok(background.includes('message.type === "cacheClear"'));
  assert.ok(background.includes("statuses: message.statuses"));
  assert.ok(background.includes("inFlightTranslations.run"));

  const popupHtml = fs.readFileSync(path.join(ROOT, "popup.html"), "utf8");
  assert.ok(popupHtml.includes('id="clearCache"'));
  assert.ok(popupHtml.includes('data-i18n="clearCache"'));
  assert.ok(popupHtml.includes('id="cacheFeedback"'));
  const popupJs = fs.readFileSync(path.join(ROOT, "popup.js"), "utf8");
  assert.ok(popupJs.includes("clearTranslationCache"));
  assert.ok(popupJs.includes('type: "cacheClear"'));
  const popupCss = fs.readFileSync(path.join(ROOT, "popup.css"), "utf8");
  assert.ok(popupCss.includes(".cache-btn"));

  for (const key of [
    "cacheLabel",
    "cacheHint",
    "clearCache",
    "clearCacheAria",
    "cacheClearing",
    "cacheCleared",
    "cacheClearFailed",
  ]) {
    for (const lang of ["en", "fa"]) {
      assert.ok(
        typeof POPUP_STRINGS[lang][key] === "string" && POPUP_STRINGS[lang][key].trim().length > 0,
        `missing ${lang} popup string: ${key}`
      );
    }
  }
  assert.match(POPUP_STRINGS.en.clearCache, /clear cache/i);
  const docs = fs.readFileSync(path.join(REPO, "docs", "USAGE.md"), "utf8");
  assert.match(docs, /Stage 6/i);
});
