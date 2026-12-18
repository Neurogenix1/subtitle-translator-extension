/* Regression: content.js must actually execute top to bottom in a browser-like
 * context. A `const Performance` declared after its first use used to throw a
 * TDZ ReferenceError at load, which disabled the whole content script. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
const contentEntry = manifest.content_scripts.find((entry) => (entry.js || []).includes("content.js"));

const hostSetTimeout = globalThis.setTimeout.bind(globalThis);
const hostClearTimeout = globalThis.clearTimeout.bind(globalThis);
const hostSetInterval = globalThis.setInterval.bind(globalThis);
const hostClearInterval = globalThis.clearInterval.bind(globalThis);

function makeEventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type) || [];
      const index = list.indexOf(fn);
      if (index >= 0) list.splice(index, 1);
    },
    listenerCount(type) {
      return (listeners.get(type) || []).length;
    },
  };
}

test("content script executes in a browser-like context without load-time errors", async () => {
  assert.ok(contentEntry, "manifest must load content.js");
  const timers = new Map();

  const windowStub = {
    ...makeEventTarget(),
    postMessage() {},
  };
  windowStub.top = windowStub;
  windowStub.self = windowStub;

  const documentStub = {
    ...makeEventTarget(),
    readyState: "complete",
    hidden: false,
    visibilityState: "visible",
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: () => ({
      style: {},
      dataset: {},
      classList: { add() {}, remove() {}, contains: () => false },
      appendChild() {},
      append() {},
      remove() {},
      attachShadow: () => ({ append() {} }),
    }),
    documentElement: { appendChild() {} },
    body: null,
  };

  const consoleCalls = [];
  const quietConsole = {
    log: (...args) => consoleCalls.push(args),
    info: (...args) => consoleCalls.push(args),
    warn: (...args) => consoleCalls.push(args),
    error: (...args) => consoleCalls.push(args),
    debug: () => {},
  };

  const extId = "ckldmdnnfjdpaedipbnddjkgecjlihdn";
  let messageListeners = 0;
  const chromeStub = {
    runtime: {
      id: extId,
      getURL: (file) => `chrome-extension://${extId}/${file}`,
      lastError: null,
      onMessage: { addListener(fn) { if (typeof fn === "function") messageListeners += 1; } },
    },
    storage: {
      sync: { get: async (defaults) => ({ ...defaults, enabled: false }) },
      local: { get: async () => ({}), set: async () => {} },
      onChanged: { addListener() {} },
    },
  };

  const sandbox = {
    console: quietConsole,
    window: windowStub,
    document: documentStub,
    chrome: chromeStub,
    location: {
      href: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      origin: "https://www.youtube.com",
    },
    navigator: { language: "en" },
    URL,
    URLSearchParams,
    setTimeout(fn, ms) {
      let handle = null;
      handle = hostSetTimeout(() => {
        timers.delete(handle);
        fn();
      }, Math.min(5, Number(ms) || 0));
      timers.set(handle, "timeout");
      return handle;
    },
    clearTimeout(handle) {
      timers.delete(handle);
      hostClearTimeout(handle);
    },
    setInterval(fn, ms) {
      const handle = hostSetInterval(fn, Math.max(1, Number(ms) || 1));
      timers.set(handle, "interval");
      return handle;
    },
    clearInterval(handle) {
      timers.delete(handle);
      hostClearInterval(handle);
    },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
  };

  const context = vm.createContext(sandbox);
  try {
    for (const file of contentEntry.js) {
      const source = fs.readFileSync(path.join(ROOT, file), "utf8");
      new vm.Script(source, { filename: file }).runInContext(context);
    }
    // Let async boot() settle enough to surface load-time failures.
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(messageListeners, 1, "boot() should register the captionStatus listener");
  } finally {
    for (const [handle, kind] of timers) {
      if (kind === "interval") hostClearInterval(handle);
      else hostClearTimeout(handle);
    }
    timers.clear();
  }
});

test("content script waits longer for timedtext and recovers from a late capture", () => {
  const source = fs.readFileSync(path.join(ROOT, "content.js"), "utf8");
  assert.match(source, /HOOK_CAPTION_WAIT_MS\s*=\s*15000/);
  assert.match(source, /Date\.now\(\) \+ HOOK_CAPTION_WAIT_MS/);
  assert.ok(source.includes("if (handleCapturedTimedtext(data.entry, data.replay)) maybeRecoverFromLateCaption();"));
  assert.ok(source.includes('diag("late caption capture recovered"'));
  assert.match(source, /startForCurrentPage\(\)\.catch/);
});
