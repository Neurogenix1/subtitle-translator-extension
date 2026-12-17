/* Stage 6 extension-origin translation cache helpers + IndexedDB store.
 * Shared by background.js (IDB CRUD) and content.js (pure merge helpers).
 * Loaded as a classic script; exposes globalThis.YTSTTranslationCache.
 * In Node, require() returns the same API. */
(function init(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.YTSTTranslationCache = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function buildTranslationCache() {
  "use strict";

  const CACHE_VERSION = 2;
  const CACHE_DB_NAME = "ytst-translation-cache";
  const CACHE_DB_VERSION = 1;
  const CACHE_STORE_NAME = "translations";
  const MAX_CACHE_ENTRIES = 50;
  const MAX_CACHE_BYTES = 8 * 1024 * 1024;

  function normalizeTargetLang(value) {
    return String(value == null ? "" : value)
      .trim()
      .toLowerCase()
      .replace(/_/g, "-");
  }

  function normalizeModel(value) {
    return String(value == null ? "" : value).trim();
  }

  function buildCacheKey({ videoId, targetLang, model, version = CACHE_VERSION } = {}) {
    const id = String(videoId == null ? "" : videoId).trim();
    const lang = normalizeTargetLang(targetLang);
    const modelName = normalizeModel(model);
    const ver = Number(version);
    if (!id || !lang || !Number.isFinite(ver) || ver <= 0) return "";
    return `ytst:v${Math.floor(ver)}:${encodeURIComponent(id)}:${encodeURIComponent(lang)}:${encodeURIComponent(modelName)}`;
  }

  function byteLength(value) {
    const text = String(value == null ? "" : value);
    if (typeof TextEncoder === "function") {
      try {
        return new TextEncoder().encode(text).length;
      } catch (_err) {
        /* fall through to manual count */
      }
    }
    let bytes = 0;
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff) {
        bytes += 4;
        i += 1;
      } else bytes += 3;
    }
    return bytes;
  }

  function estimateEntryBytes(entry) {
    try {
      return byteLength(JSON.stringify(entry));
    } catch (_err) {
      return 0;
    }
  }

  function normalizeCues(list) {
    const out = [];
    for (const raw of Array.isArray(list) ? list : []) {
      if (!raw || typeof raw !== "object") continue;
      const id = Number(raw.id);
      const start = Number(raw.start);
      const end = Number(raw.end);
      if (!Number.isInteger(id) || id <= 0) continue;
      if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
      out.push({
        id,
        start: Math.max(0, start),
        end: Math.max(0, end),
        text: String(raw.text == null ? "" : raw.text),
      });
    }
    out.sort((a, b) => a.start - b.start || a.end - b.end || a.id - b.id);
    return out;
  }

  function normalizeTranslations(raw) {
    const out = {};
    if (!raw || typeof raw !== "object") return out;
    for (const [key, value] of Object.entries(raw)) {
      const id = Number(key);
      if (!Number.isInteger(id) || id <= 0) continue;
      out[String(id)] = String(value == null ? "" : value);
    }
    return out;
  }

  function hasTranslation(translations, id) {
    return Object.prototype.hasOwnProperty.call(translations, String(id));
  }

  function normalizeStatus(value) {
    return value === "ok" ? "ok" : "failed";
  }

  function normalizeStatuses(rawStatuses, cues, translations) {
    const statuses = {};
    const raw = rawStatuses && typeof rawStatuses === "object" ? rawStatuses : {};
    const safeTranslations = translations && typeof translations === "object" ? translations : {};
    for (const cue of normalizeCues(cues)) {
      const key = String(cue.id);
      statuses[key] =
        normalizeStatus(raw[key]) === "ok" && hasTranslation(safeTranslations, cue.id) ? "ok" : "failed";
    }
    return statuses;
  }

  function normalizeEntryContent(rawCues, rawTranslations, rawStatuses) {
    const cues = normalizeCues(rawCues);
    const sourceTranslations = normalizeTranslations(rawTranslations);
    const statuses = normalizeStatuses(rawStatuses, cues, sourceTranslations);
    const translations = {};
    for (const cue of cues) {
      const key = String(cue.id);
      if (statuses[key] === "ok") translations[key] = sourceTranslations[key];
    }
    return { cues, translations, statuses };
  }

  function isCacheEntryComplete(entry) {
    if (!entry || typeof entry !== "object") return false;
    const cues = Array.isArray(entry.cues) ? entry.cues : [];
    if (!cues.length) return false;
    const translations = entry.translations && typeof entry.translations === "object" ? entry.translations : {};
    const statuses = entry.statuses && typeof entry.statuses === "object" ? entry.statuses : {};
    return cues.every(
      (cue) =>
        cue &&
        statuses[String(cue.id)] === "ok" &&
        hasTranslation(translations, cue.id)
    );
  }

  function normalizeCaptionMeta(raw) {
    if (!raw || typeof raw !== "object") return null;
    return {
      strategy: String(raw.strategy == null ? "" : raw.strategy),
      auto: raw.auto === true ? true : raw.auto === false ? false : null,
      lang: String(raw.lang == null ? "" : raw.lang),
      kind: String(raw.kind == null ? "" : raw.kind),
    };
  }

  function normalizeCachedEntry(raw) {
    if (!raw || typeof raw !== "object") return null;
    const videoId = String(raw.videoId == null ? "" : raw.videoId).trim();
    const targetLang = normalizeTargetLang(raw.targetLang);
    const version = Number.isFinite(Number(raw.version)) && Number(raw.version) > 0
      ? Math.floor(Number(raw.version))
      : CACHE_VERSION;
    const model = normalizeModel(raw.model);
    if (!videoId || !targetLang) return null;
    const { cues, translations, statuses } = normalizeEntryContent(raw.cues, raw.translations, raw.statuses);
    const entry = {
      key: buildCacheKey({ videoId, targetLang, model, version }),
      version,
      videoId,
      targetLang,
      model,
      cues,
      translations,
      statuses,
      sourceKind: raw.sourceKind ? String(raw.sourceKind) : null,
      captionMeta: normalizeCaptionMeta(raw.captionMeta),
      updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : 0,
      lastUsedAt: Number.isFinite(Number(raw.lastUsedAt)) ? Number(raw.lastUsedAt) : 0,
      size: Number.isFinite(Number(raw.size)) ? Math.max(0, Number(raw.size)) : 0,
      complete: false,
    };
    entry.complete = isCacheEntryComplete(entry);
    if (!entry.size) entry.size = estimateEntryBytes(entry);
    return entry;
  }

  function buildCacheRecord(input = {}, { now = Date.now() } = {}) {
    const videoId = String(input.videoId == null ? "" : input.videoId).trim();
    const targetLang = normalizeTargetLang(input.targetLang);
    const model = normalizeModel(input.model);
    const version = Number.isFinite(Number(input.version)) && Number(input.version) > 0
      ? Math.floor(Number(input.version))
      : CACHE_VERSION;
    const key = buildCacheKey({ videoId, targetLang, model, version });
    if (!key) return null;
    const { cues, translations, statuses } = normalizeEntryContent(input.cues, input.translations, input.statuses);
    const stamp = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    const record = {
      key,
      version,
      videoId,
      targetLang,
      model,
      cues,
      translations,
      statuses,
      sourceKind: input.sourceKind ? String(input.sourceKind) : null,
      captionMeta: normalizeCaptionMeta(input.captionMeta),
      updatedAt: Number.isFinite(Number(input.updatedAt)) ? Number(input.updatedAt) : stamp,
      lastUsedAt: stamp,
      size: 0,
      complete: false,
    };
    record.complete = isCacheEntryComplete(record);
    record.size = estimateEntryBytes(record);
    return record;
  }

  function recencySort(a, b) {
    return (
      (Number(b.lastUsedAt) || 0) - (Number(a.lastUsedAt) || 0) ||
      (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0) ||
      String(a.key || "").localeCompare(String(b.key || ""))
    );
  }

  // Exact model lookup when a model is supplied; otherwise the most recently
  // used entry for the video + language + version (offline revisits).
  function selectCachedEntry(entries, { videoId, targetLang, model = null, version = CACHE_VERSION } = {}) {
    const id = String(videoId == null ? "" : videoId).trim();
    const lang = normalizeTargetLang(targetLang);
    const ver = Number.isFinite(Number(version)) && Number(version) > 0 ? Math.floor(Number(version)) : CACHE_VERSION;
    const wantedModel = normalizeModel(model);
    if (!id || !lang) return null;
    const matches = [];
    for (const raw of Array.isArray(entries) ? entries : []) {
      const entry = normalizeCachedEntry(raw);
      if (!entry) continue;
      if (entry.videoId !== id || entry.targetLang !== lang || entry.version !== ver) continue;
      if (wantedModel && entry.model !== wantedModel) continue;
      matches.push(entry);
    }
    if (!matches.length) return null;
    matches.sort(recencySort);
    return matches[0];
  }

  // LRU eviction: remove oldest-used entries until both count and byte caps fit.
  // The just-written entry (protectKey) is never evicted in this pass.
  function planCacheEviction(entries, limits = {}) {
    const maxEntriesRaw = Number(limits.maxEntries);
    const maxBytesRaw = Number(limits.maxBytes);
    const maxEntries = Number.isFinite(maxEntriesRaw) && maxEntriesRaw >= 0
      ? Math.floor(maxEntriesRaw)
      : MAX_CACHE_ENTRIES;
    const maxBytes = Number.isFinite(maxBytesRaw) && maxBytesRaw >= 0 ? Math.floor(maxBytesRaw) : MAX_CACHE_BYTES;
    const protectKey = limits.protectKey == null ? "" : String(limits.protectKey);
    const list = [];
    for (const raw of Array.isArray(entries) ? entries : []) {
      if (!raw || typeof raw !== "object") continue;
      const key = String(raw.key == null ? "" : raw.key);
      if (!key) continue;
      list.push({
        key,
        size: Math.max(0, Number(raw.size) || 0),
        lastUsedAt: Number(raw.lastUsedAt) || 0,
      });
    }
    list.sort((a, b) => a.lastUsedAt - b.lastUsedAt || a.key.localeCompare(b.key));
    let count = list.length;
    let bytes = list.reduce((sum, item) => sum + item.size, 0);
    const evictKeys = [];
    for (const item of list) {
      if (count <= maxEntries && bytes <= maxBytes) break;
      if (item.key === protectKey) continue;
      evictKeys.push(item.key);
      count -= 1;
      bytes -= item.size;
    }
    return { evictKeys, keptCount: count, keptBytes: Math.max(0, bytes) };
  }

  // Keep only cached translations whose original cue text still matches the
  // current caption cue (ids are stable, text guards against changed captions).
  function mergeCachedTranslations(sourceCues, cachedEntry) {
    const cues = Array.isArray(sourceCues) ? sourceCues : [];
    const entry = cachedEntry && typeof cachedEntry === "object" ? cachedEntry : null;
    const map = new Map();
    const failedIds = new Set();
    let matched = 0;
    if (entry) {
      const cachedCues = new Map();
      for (const cue of Array.isArray(entry.cues) ? entry.cues : []) {
        if (cue && Number.isInteger(Number(cue.id))) cachedCues.set(Number(cue.id), cue);
      }
      const translations = entry.translations && typeof entry.translations === "object" ? entry.translations : {};
      const statuses = entry.statuses && typeof entry.statuses === "object" ? entry.statuses : {};
      for (const cue of cues) {
        if (!cue || typeof cue !== "object") continue;
        const id = Number(cue.id);
        if (!Number.isInteger(id) || id <= 0) continue;
        const cacheCue = cachedCues.get(id);
        if (!cacheCue || String(cacheCue.text) !== String(cue.text)) continue;
        const key = String(id);
        if (statuses[key] !== "ok" || !hasTranslation(translations, id)) {
          failedIds.add(id);
          continue;
        }
        map.set(id, String(translations[key] == null ? "" : translations[key]));
        matched += 1;
      }
    }
    return {
      map,
      matched,
      complete: cues.length > 0 && matched === cues.length,
      failedIds,
    };
  }

  // ---------------------------------------------------------------- IndexedDB store

  let dbPromise = null;

  function openCacheDb(idb) {
    const factory = idb || (typeof indexedDB !== "undefined" ? indexedDB : null);
    if (!factory || typeof factory.open !== "function") {
      return Promise.reject(new Error("IndexedDB unavailable"));
    }
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        let request;
        try {
          request = factory.open(CACHE_DB_NAME, CACHE_DB_VERSION);
        } catch (err) {
          reject(err);
          return;
        }
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(CACHE_STORE_NAME)) {
            db.createObjectStore(CACHE_STORE_NAME, { keyPath: "key" });
          }
        };
        request.onsuccess = () => {
          const db = request.result;
          db.onversionchange = () => {
            try {
              db.close();
            } catch (_err) {
              /* ignore */
            }
            dbPromise = null;
          };
          resolve(db);
        };
        request.onerror = () => reject(request.error || new Error("IndexedDB open failed"));
        request.onblocked = () => reject(new Error("IndexedDB blocked"));
      }).catch((err) => {
        dbPromise = null;
        throw err;
      });
    }
    return dbPromise;
  }

  function requestResult(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("IndexedDB request failed"));
    });
  }

  function txDone(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error("IndexedDB transaction failed"));
      tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted"));
    });
  }

  async function cacheGet({ videoId, targetLang, model = null, version = CACHE_VERSION, touch = true } = {}) {
    const id = String(videoId == null ? "" : videoId).trim();
    const lang = normalizeTargetLang(targetLang);
    const ver = Number.isFinite(Number(version)) && Number(version) > 0 ? Math.floor(Number(version)) : CACHE_VERSION;
    const wantedModel = normalizeModel(model);
    if (!id || !lang) return null;
    const db = await openCacheDb();
    const tx = db.transaction(CACHE_STORE_NAME, "readwrite");
    const store = tx.objectStore(CACHE_STORE_NAME);
    let entry = null;
    if (wantedModel) {
      const key = buildCacheKey({ videoId: id, targetLang: lang, model: wantedModel, version: ver });
      const raw = await requestResult(store.get(key));
      if (raw) {
        const normalized = normalizeCachedEntry(raw);
        if (
          normalized &&
          normalized.videoId === id &&
          normalized.targetLang === lang &&
          normalized.version === ver &&
          normalized.model === wantedModel
        ) {
          entry = normalized;
        }
      }
    } else {
      const all = await requestResult(store.getAll());
      entry = selectCachedEntry(all, { videoId: id, targetLang: lang, model: null, version: ver });
    }
    if (entry && touch) {
      const now = Date.now();
      const touched = { ...entry, lastUsedAt: now, size: 0 };
      touched.size = estimateEntryBytes(touched);
      store.put(touched);
      entry = touched;
    }
    await txDone(tx);
    return entry;
  }

  async function cachePut(input = {}, limits = {}) {
    const maxEntries = Number.isFinite(Number(limits.maxEntries)) ? Math.floor(Number(limits.maxEntries)) : MAX_CACHE_ENTRIES;
    const maxBytes = Number.isFinite(Number(limits.maxBytes)) ? Math.floor(Number(limits.maxBytes)) : MAX_CACHE_BYTES;
    const record = buildCacheRecord(input);
    if (!record) throw new Error("Invalid cache entry");
    if (record.size > maxBytes) {
      return { stored: false, skipped: true, reason: "too_large", key: record.key, evicted: [] };
    }
    const db = await openCacheDb();
    const tx = db.transaction(CACHE_STORE_NAME, "readwrite");
    const store = tx.objectStore(CACHE_STORE_NAME);
    const all = await requestResult(store.getAll());
    const others = [];
    for (const raw of all) {
      if (!raw || raw.key === record.key) continue;
      others.push({ key: raw.key, size: Number(raw.size) || 0, lastUsedAt: Number(raw.lastUsedAt) || 0 });
    }
    const plan = planCacheEviction(
      [...others, { key: record.key, size: record.size, lastUsedAt: record.lastUsedAt }],
      { maxEntries, maxBytes, protectKey: record.key }
    );
    for (const key of plan.evictKeys) store.delete(key);
    store.put(record);
    await txDone(tx);
    return { stored: true, key: record.key, record, evicted: plan.evictKeys };
  }

  async function cacheClear() {
    const db = await openCacheDb();
    const tx = db.transaction(CACHE_STORE_NAME, "readwrite");
    const store = tx.objectStore(CACHE_STORE_NAME);
    const keys = await requestResult(store.getAllKeys());
    store.clear();
    await txDone(tx);
    return Array.isArray(keys) ? keys.length : 0;
  }

  return {
    CACHE_VERSION,
    CACHE_DB_NAME,
    CACHE_DB_VERSION,
    CACHE_STORE_NAME,
    MAX_CACHE_ENTRIES,
    MAX_CACHE_BYTES,
    normalizeTargetLang,
    normalizeModel,
    buildCacheKey,
    estimateEntryBytes,
    buildCacheRecord,
    normalizeCachedEntry,
    normalizeCues,
    normalizeTranslations,
    normalizeStatuses,
    isCacheEntryComplete,
    selectCachedEntry,
    planCacheEviction,
    mergeCachedTranslations,
    openCacheDb,
    cacheGet,
    cachePut,
    cacheClear,
  };
});
