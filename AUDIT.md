# Engineering Audit — YouTube Subtitle Translator

Date: 2026-12-17
Scope: Chrome MV3 extension (`extension/`) + local FastAPI backend (`backend/`).
Mode: read-only audit. No tracked source/config files were modified; this report is the only repository addition. Ignored secret-bearing files (`backend/.env`, `backend/cookies.txt`, activation data, virtualenvs) were not read or printed. No push was performed. No browser or live YouTube session was launched.

## 1. Method and Tool Inventory

All tools were run from isolated dev installs or temp directories; coverage/cache/config artifacts live under `%TEMP%\opencode\audit-*`.

| Check | Tool / version | Command scope | Result |
|---|---|---|---|
| Python lint | Ruff 0.17.7 (`uv tool`) | `ruff check backend/app backend/scripts backend/tests` | Exit 1 — **68 findings** (see below) |
| Python types | mypy 2.5.0 (`uv tool`) | `mypy backend/app backend/scripts --ignore-missing-imports` | Exit 1 — **5 errors** |
| JS lint | ESLint 9 (`npx`, temp flat config) | `extension/` + `scripts/` | **0 errors, 5 warnings** |
| Backend tests + coverage | pytest + pytest-cov in isolated temp venv | `backend/tests` (basetemp + coverage file outside repo, `-p no:cacheprovider`) | **129 passed**, 1 Starlette/httpx deprecation warning, 167.77s, **84.9% total** (1610/1897 lines) |
| Dependency audit | pip-audit 2.10.1 (`uv tool`) | frozen export of backend requirements | **No known vulnerabilities** (exit 0) |
| Secret history scan | gitleaks (repo `.gitleaks.toml`) | full git history (`git log`), redacted | **7 commits scanned, no leaks** (exit 0) |
| Secret tree scan | gitleaks | extracted `git archive HEAD` tree, not live worktree | **No leaks** (exit 0) |
| Extension tests | `node --test` | `extension/tests/*.test.js` | **93 passed** (exit 0) |
| Extension host policy | `node scripts/check-extension-hosts.js` | repo root | **OK** — 16 files, 5 network calls, 4 URL literals, all allowlisted |
| Manual review | — | Architecture, error handling, concurrency, resources, input validation, trust boundaries, cache semantics, fragile YouTube coupling, tests | Findings below |

Notes on tool results:

- **Ruff highlights**: `B023` late-binding loop closures at `backend/app/translate.py:272` and `backend/app/youtube.py:608` (safe today only because each call is awaited before the next loop mutation); numerous `BLE001`/`S110`/`S112` broad catches and silent `pass` blocks; import ordering and unused imports. Full list was generated to temp; not committed.
- **mypy**: `backend/scripts/feasibility.py:157,158,159,329` assignment/type errors and `backend/app/security.py:88` (`Path(... | None)` passed where `Path` expected). No errors in the main app flow under `--ignore-missing-imports`.
- **ESLint warnings**: unused `isContextFailure` / `mapTransportFailure` (`extension/content.js:253,376`), unused `currentHealth` / `currentConfig` (`extension/popup.js:7,9`), stale `eslint-disable` (`extension/subtitle-controls.js:383`).
- **Not run**: CodeQL, Schemathesis, real-browser/E2E tests, live YouTube traffic, LLM/STT calls (require credentials/network and would spend quota). These are proposed in CI/next steps rather than executed.
- README claims were compared against behavior; see §5 for documentation/behavior mismatches.

## 2. Findings (sorted by severity)

Severity key: **High** = user-visible correctness/security or cost impact with realistic triggers; **Med** = significant reliability, resource, or boundary weakness; **Low** = hardening, maintainability, or narrow-trigger issues.

| finding | severity (high/med/low) | file | why it matters | suggested fix |
|---|---|---|---|---|
| **Failed/untranslated cues are persisted as a "complete" translation.** Backend keeps original text on per-cue failure and returns a warning (`translate.py:519-521`), but the extension writes every cue in `state.translated` to IndexedDB, including original-text fallbacks and `""` for omitted cues (`content.js:2480-2500,2552-2559,2590,2600`). `isCacheEntryComplete` checks only key presence (`translation-cache.js:107-113`). | high | `extension/content.js`, `extension/translation-cache.js`, `backend/app/translate.py` | A transient format/quota failure is silently cached forever; reloads serve untranslated or empty subtitles with no retry. Users cannot recover without manually clearing the cache. | Store a per-cue or per-entry `incomplete`/`failedCueIds` flag and/or only persist entries when no cue used the fallback/original-text warning; skip cache-hit promotion when any cue is missing or failed; retranslate failed cues on next load. Add tests for failed-cue caching. |
| **Nested retry amplification (backend format retries × transport retries × resilient split × extension retries).** `_translate_batch` runs 3 format attempts, each calling `retry_async` up to 3 transport tries (`translate.py:270-299`); resilient fallback adds initial batch + chunks (size ≤10) + per-cue calls (`335-400`). Extension `requestWithRetry` adds up to 3 outer POST attempts (`content.js:2046-2096,2537-2547`). | high | `backend/app/translate.py`, `extension/content.js` | For a 40-cue batch where replies are invalid and transport flaps, worst case is 45 `_translate_batch` invocations × 3 format attempts × 3 transport tries = **405 provider requests per POST** (up to ~1215 with outer retries). That burns paid quota/latency and ties up request slots. | Bound total provider attempts per request with a budget/counter; retry transport errors only outside format retries (single loop); do not retry 4xx/quota; cap resilient per-cue fallback count; in extension do not retry `/translate-cues` POST or use idempotency/job IDs; add tests asserting max call counts. |
| **Cache keys/versioning omit model, glossary, and pipeline changes; extension can reuse stale model and cross-model entries.** Backend translation cache is keyed only by video + target language (source-text check only) — no `TRANSLATE_MODEL`, `GLOSSARY`, or prompt version (`cache.py:86-109`, `translate.py:455-474`). Transcript/chunk cache ignores `STT_MODEL` (`fallback.py:50`, `cache.py:134-218`, `youtube.py:594-600`). Extension loads persisted `ytstTranslateModel` at boot and `resolveTranslateModel` returns it without re-querying `/status` (`content.js:2389-2415,3664`); cache lookup passes unknown/null model (`2417-2424`) and `selectCachedEntry` may pick latest entry across models (`translation-cache.js:196-215,367-370`). | med | `backend/app/cache.py`, `backend/app/translate.py`, `backend/app/fallback.py`, `backend/app/youtube.py`, `extension/content.js`, `extension/translation-cache.js` | Changing model/glossary/STT settings silently serves old translations or transcripts indefinitely; the extension can pin an obsolete model name and match a cache written by a different model. Mixed-source translations with no invalidation path. | Include model id, glossary hash, prompt/pipeline version, and STT model/audio parameters in cache keys or filenames (and in extension cache key); re-query `/status` (or compare stored model vs backend) and invalidate/mark stale persisted model; disallow cache selection when model is unknown unless explicitly labeled; provide backend delete API for transcript/chunk caches; bump `TRANSLATION_CACHE_VERSION` when prompt changes. |
| **Unbounded job map retains full translated cues and exposes them in every status poll.** `app.state.jobs` entries are never evicted (`main.py:172-176,296-317`); `fallback.py:153` stores full `cues` on the job; `_job_view` returns all non-private keys on every poll (`main.py:118-120,319-324`). | med | `backend/app/main.py`, `backend/app/fallback.py` | Memory grows without bound over a long-running backend session, and each ~700 ms poll re-serializes/transfers the entire subtitle list for long videos; slow clients amplify load. | Keep only metadata/status in the job record; store result cues separately (fetch via `/generated-subtitles/{video_id}`); return status/error/warnings without cue arrays; evict terminal jobs after TTL or LRU cap (e.g., ≤100 jobs); add tests for eviction and payload shape. |
| **No global concurrency cap for generation jobs.** Only per-`video_id:target_lang` dedupe exists (`main.py:279-298`); each job can spawn yt-dlp download, ffmpeg, and STT/LLM work. | med | `backend/app/main.py` | A paired client or multiple tabs can start many distinct jobs simultaneously, exhausting CPU, disk, memory, rate limits, and provider quota; 429s can cascade. | Add a bounded semaphore/worker pool (e.g., 1–2 active generation jobs; queue the rest) and a cap on queued jobs; reject with stable `busy`/`rate_limited` error; expose queue position; cover with concurrent-request tests. |
| **Generation status polling can trip the backend rate limiter and abort while the job keeps running.** Poll loop is ~700 ms (`content.js:2934-2943`) ≈86 req/min against a shared 120 req/min limiter (`main.py:129-132`, `security.py:391-401`). Backend emits `rate_limited`, but extension `shouldAutoRetry` only auto-retries `request_timeout`/`provider_unreachable`/`quota_exceeded` 429 (`error-handling.js:573-592`). | med | `extension/content.js`, `extension/error-handling.js`, `backend/app/security.py` | Other tabs/requests push the shared budget over the limit; the poll surfaces an error even though the backend job continues, leaving orphaned work and confusing UX (and users may retry, adding more load). | Increase polling interval and/or back off progressively based on job stage; include `Retry-After`; handle `rate_limited` with jittered backoff (do not treat as terminal while job id known); separate status-polling rate budget from mutation endpoints on backend; add tests for 429 polling behavior. |
| **Long-video guard runs only after download, and after ffmpeg split if duration is unknown.** Client `duration_seconds` is optional and checked at submit (`main.py:277`); backend downloads full audio before checking `known_duration` and splits before checking discovered duration (`youtube.py:578-585`). | med | `backend/app/main.py`, `backend/app/youtube.py` | A long video with omitted/incorrect client duration downloads and chunks potentially large audio/disk before rejection, wasting bandwidth/time and opening disk exhaustion; confirm flow relies on untrusted/best-effort client metadata. | Probe metadata (`yt-dlp --dump-single-json`/`extract_info` duration-only) before download; abort early when `max_video_minutes` exceeded unless `confirm_long`; remove partial temp files (already via TemporaryDirectory) and verify actual duration before splitting; require duration in request or enforce server-side probe. |
| **Extension message bridges trust callers too broadly.** `background.js:312-325` `handleMessage` accepts messages from any sender without validating `sender.id`/`sender.tab`/URL (only sender tab id is used for `playerResponse`); `apiRequest` accepts any syntactically valid backend GET/POST path (`url-policy.js:24-38`, `background.js:83-111`). `content.js:483-495` accepts any `window.postMessage` with `source:"ytst-caption-hook"` from the page; entry URLs are not validated against URL policy. | med | `extension/background.js`, `extension/url-policy.js`, `extension/content.js`, `extension/caption-hook.js` | Any script in the page/MAIN world can forge timedtext payloads or hook replies, injecting arbitrary caption text and triggering `/translate-cues` quota spend; extension pages/other frames are not restricted to expected message shapes; broad backend path proxy widens blast radius if an extension page is compromised. | Allowlist message `type`s and exact API route patterns; verify `sender.id === chrome.runtime.id` and expected tab URL (youtube.com); validate `event.source === window` and payload schema (URL host/path, video id, length caps); accept only timedtext URLs on YouTube hosts matching the active video; never trust page-supplied URLs for backend calls. Add negative tests. |
| **`caption-hook.js` retains up to ~200 MiB and never clears on SPA navigation; posts signed URLs to page.** `MAX_CAPTURES = 25`, `MAX_TEXT = 8 MiB` (`caption-hook.js:14-16`), captured map grows with responses (`89-106`) and is never cleared when navigating videos; raw entries including signed URLs are posted to `window` (`78-87`). Content clears only its own `capturedTimedtext` (`content.js:2365`). | med | `extension/caption-hook.js`, `extension/content.js` | Long sessions accumulate large response bodies in page memory; event listeners/hooks persist across SPA navigations; signed timedtext URLs are exposed to any page script (combined with spoofable bridge above). | Cap total retained bytes (e.g., 2–4 MiB) and capture count; clear cache when `videoId` changes or on SPA navigation message from content; store only minimal parsed metadata if possible; redact/avoid posting full URLs beyond the content script; clear maps on `pagehide`; add memory/size tests in Node harness. |
| **Popup "Clear cache" clears only extension IndexedDB, not backend disk caches.** `cacheClear` message only touches IDB (`popup.js:416-429`, `background.js:303-306`); backend translation/transcript/chunk caches remain. | med | `extension/popup.js`, `extension/background.js`, `backend/app/main.py` | Users expect a cache reset to fix stale/wrong translations (especially given cache-key gaps above), but backend disk entries persist and keep serving old content; no UI path to clear generated transcripts. | Extend popup clear action to call paired backend delete endpoints (translations per video/lang, transcripts/chunks) or add a backend `/cache` clear endpoint scoped to paired extension; report per-cache results; document scope in UI and README. |
| **CORS allows `https://www.youtube.com` unnecessarily.** Backend `CORSMiddleware` includes extension origin and YouTube origin (`main.py:164`). | low | `backend/app/main.py` | Any YouTube page context could make cross-origin calls to localhost (still needs pairing token, and cookies disabled); reduces defense-in-depth and increases exposure of endpoint metadata/preflight behavior. | Restrict `allow_origins` to the extension origin only (content scripts call through service worker, not page fetch); add regression test that YouTube origin preflight/GET is denied. |
| **`translate.py` global lock map is never evicted.** `_locks` keyed by cache dir/video/lang (`translate.py:43,403-409`). | low | `backend/app/translate.py` | One asyncio.Lock retained per distinct video/lang for process lifetime; modest memory leak on long-running server with many videos. | Use a bounded LRU of locks with reference counting/weakrefs, or a single per-key lock manager that removes entries when last holder releases. |
| **Cache write degradation only catches `OSError`.** `CacheStore._try_write` catches `OSError` only (`cache.py:73-79`). | low | `backend/app/cache.py` | JSON serialization/encoding errors (e.g., unexpected types, surrogate strings) escape and turn a degraded-cache scenario into a 500 response instead of a warning. | Catch serialization (`TypeError`/`ValueError`/`UnicodeError`) and unexpected filesystem exceptions in `_try_write`, classify as `cache_write_failed`; log redacted type/message; add malformed-data tests. |
| **Backend caption parsers assume dict/numeric payload shapes.** `youtube.py:125-184` indexes JSON fields without type guards. | low | `backend/app/youtube.py` | Malformed/upstream-changed timedtext responses raise `TypeError`/`KeyError`, surfacing as 502 instead of a clean caption error or fallback. | Validate payload structure defensively (type checks, per-cue skip on bad fields), wrap parser errors into canonical `captions_unavailable`/fallback path; add malformed JSON/XML fixtures. |
| **Extension `decodeEntities` can throw on out-of-range code points and drop a payload.** `String.fromCodePoint` used on parsed numeric entities (`caption-parsers.js:233-254`), caught by `parseCaptionPayload` returning `[]` (`343-354`). | low | `extension/caption-parsers.js` | A single invalid numeric entity (e.g., `&#x110000;`) discards an entire caption payload, leading to fallback/STT or missing subtitles. | Guard code point range (`0 <= cp <= 0x10FFFF`, exclude surrogates) and return U+FFFD or literal text; add parser test for invalid numeric entities. |
| **Worker-thread progress callback mutates shared job dict.** yt-dlp progress hook updates job fields from a worker thread (`fallback.py:56-62`). | low | `backend/app/fallback.py` | Cross-thread mutation of a dict read by event loop/status endpoint is not formally synchronized; usually benign in CPython but fragile with compound updates/other runtimes. | Marshal progress updates to the event loop via `loop.call_soon_threadsafe` / `asyncio.run_coroutine_threadsafe`, or return progress through a thread-safe queue; keep mutations only on event loop. |
| **Shutdown lifespan does not cancel/await background generation tasks.** `main.py:134-140` yields and exits without draining `app.state.tasks`. | low | `backend/app/main.py` | On server stop/restart, tasks are cancelled abruptly mid-download/STT/write; temp files rely on finally/TemporaryDirectory and cleanup callbacks may not run, leaving subprocesses or partial state. | On lifespan shutdown, cancel tasks, await with timeout, terminate active subprocesses (`yt-dlp`/`ffmpeg`), clear active jobs; add shutdown test. |
| **CC-button restore executes without stale-generation guard.** Track restore checks `isStale(gen)` (`content.js:701`) but CC toggle/restore click in `finally` (`707-711`) does not. | low | `extension/content.js` | After fast SPA navigation or a new generation starting, a stale finally block can flip the YouTube CC button for the new video, fighting the user's state. | Guard CC restore with `!isStale(gen)` and check current video/player identity before clicking; store/restore only if this generation initiated the toggle. |
| **Stop scripts kill whatever owns port 8000 without verifying it is this backend.** `stop.bat` / `stop.sh`. | low | `stop.bat`, `stop.sh` | Can terminate an unrelated local service listening on port 8000. | Check process command line/health endpoint/pid file before killing; prefer pidfile written by start script, or verify `/health` identity and process path; warn otherwise. |
| **`feasibility.py` duplicates and diverges from backend config/parser/proxy logic; has type errors.** `backend/scripts/feasibility.py:157-159,329` (mypy), duplicated env/parser/proxy logic. | low | `backend/scripts/feasibility.py` | Diagnostic script can test a different code path than production (env parsing, proxy detection, model parsing), giving misleading readiness results; mypy failures block strict typing. | Import shared helpers from `app.config`/`app.provider` instead of duplicating; fix mypy errors; add script smoke test with mocked responses. |
| **Ruff B023 late-binding loop closures and broad/silent exception handling.** `translate.py:272`, `youtube.py:608` (closures over loop-mutated variables); many `BLE001`/`S110`/`S112` catches and `pass` blocks. | low | `backend/app/translate.py`, `backend/app/youtube.py`, plus other backend modules | Closures are currently awaited before mutation, but refactors (gather/background tasks) would silently send the wrong chunk/messages; silent catches hide real failures. | Bind loop values via default args/`functools.partial`; narrow exception types or log before suppressing; enable Ruff rule set in CI. |
| **ESLint cleanup warnings.** Unused `isContextFailure`/`mapTransportFailure` (`content.js:253,376`), `currentHealth`/`currentConfig` (`popup.js:7,9`), stale `eslint-disable` (`subtitle-controls.js:383`). | low | `extension/content.js`, `extension/popup.js`, `extension/subtitle-controls.js` | Dead code and stale lint suppressions obscure intent and can mask future defects. | Remove or use the helpers; delete stale disable comment; add ESLint to CI with `--max-warnings 0` after cleanup. |

### Security-boundary summary (page ↔ content script ↔ service worker ↔ localhost backend)

- **Secrets**: Provider API keys stay in `backend/.env`; extension never receives them. Pairing token is stored in extension `chrome.storage.local`, sent as `Authorization` to backend; backend middleware uses constant-time comparison, request-size limit, sliding-window rate limit, log redaction, and startup cookie-safety warnings. `gitleaks` history/HEAD scans and `pip-audit` are clean. Good baseline.
- **Weakest link**: MAIN-world <-> content-script `postMessage` bridge and service-worker `onMessage` trust assumptions (finding above). Any script executing in the YouTube page can spoof caption hook replies and timedtext entries; because content script does not re-validate entry URLs/origin or payload sizes, this can inject arbitrary lyrics/subtitles and trigger paid `/translate-cues` calls. Mitigate with strict schema/host/video validation, a nonce/message channel if feasible, and sender validation in the service worker.
- **Backend listening surface**: binds `127.0.0.1` with pairing auth on all non-public routes (`/health` public minimal). CORS includes YouTube origin unnecessarily; tighten to extension origin. Arbitrary-path proxy in `background.js` is narrower only if message senders are validated.
- **Data at rest**: backend disk caches and extension IDB store full subtitle text; backend cache writes degrade to warnings. No obvious secret leakage into caches/logs found in reviewed sections, but cache deletion API scope is incomplete from the UI.

## 3. Top 10 to Fix First

1. **Stop caching failed/untranslated cues as complete** (`content.js`, `translation-cache.js`, `translate.py`) — silent permanent wrong subtitles.
2. **Cap total provider attempts per translation request** (`translate.py`, `content.js`) — prevent 135–405× call amplification and quota burn.
3. **Version cache keys and refresh persisted model/config** (`cache.py`, `translate.py`, `fallback.py`, `youtube.py`, `content.js`, `translation-cache.js`) — model/glossary/STT/prompt changes must invalidate or isolate entries; re-check `/status` instead of trusting stored model.
4. **Trim job status payloads and evict finished jobs** (`main.py`, `fallback.py`) — bound memory and polling bandwidth.
5. **Add a global generation-job concurrency cap/queue** (`main.py`) — protect CPU, disk, yt-dlp/ffmpeg, and provider quota.
6. **Fix generation polling vs rate limiter** (`content.js`, `error-handling.js`, `security.py`) — slower/adaptive polling and retry `rate_limited` with `Retry-After` while job still active.
7. **Enforce long-video limit before download/split** (`main.py`, `youtube.py`) — probe duration server-side and reject early.
8. **Harden extension message boundaries** (`background.js`, `url-policy.js`, `content.js`, `caption-hook.js`) — validate sender/id/tab, message type and route allowlist, `event.source`, payload schema, and timedtext host/video.
9. **Bound and clear caption-hook memory** (`caption-hook.js`, `content.js`) — cap total bytes/count, clear on SPA/video change, avoid exposing raw signed URLs unnecessarily.
10. **Make "Clear cache" clear backend caches too** (`popup.js`, `background.js`, `main.py`) — paired endpoint(s) for translation/transcript/chunk caches with clear feedback.

Near-term follow-ups: lifecycle/race fixes (shutdown task cancellation, worker-thread progress marshalling, stale CC-button guard), narrow exception handling, fix mypy errors in `feasibility.py`/`security.py`, clean ESLint warnings, tighten CORS.

## 4. Test Coverage and Gaps

### Backend pytest-cov (total 84.9%, 1610/1897 statements, 129 passed)

| Module | Coverage | Covered / Statements |
|---|---:|---:|
| `app/__init__.py` | 100.0% | 0 / 0 |
| `app/cache.py` | 84.1% | 111 / 132 |
| `app/config.py` | 90.6% | 116 / 128 |
| `app/errors.py` | 97.9% | 46 / 47 |
| `app/fallback.py` | 96.2% | 77 / 80 |
| `app/main.py` | 97.6% | 203 / 208 |
| `app/pairing.py` | 93.3% | 14 / 15 |
| `app/provider.py` | 84.0% | 100 / 119 |
| `app/retry.py` | 85.9% | 67 / 78 |
| `app/security.py` | 91.8% | 304 / 331 |
| `app/translate.py` | 92.5% | 258 / 279 |
| `app/youtube.py` | 65.4% | 314 / 480 |
| **Total** | **84.9%** | **1610 / 1897** |

Test files: `conftest.py`, `test_api.py`, `test_security.py`, `test_stage2b.py`, `test_stage3.py`, `test_stage3_security.py`, `test_translate.py`, `test_fallback.py`, `test_provider.py`, `test_youtube.py`. Strengths: endpoint contract/validation/error mapping, pairing/auth/rate-limit/redaction, provider error mapping, translation batching/cache/parsing, fallback orchestration with mocked provider/jobs, caption parsing. Lowest coverage is `youtube.py` (download/ffmpeg/STT pipeline error paths).

Backend test gaps:
- No tests for generation concurrency caps/queueing or job-map eviction/status payload size.
- No tests for cache key isolation across models/glossary/STT/prompt versions, or transcript/chunk deletion/invalidation.
- No tests for polling/rate-limit interaction (`rate_limited` during status polling).
- No tests for stub/fake `yt-dlp`/ffmpeg subprocess timeout/cancellation paths, long-video rejection before download, or shutdown task cleanup.
- No tests for failed-cue/original-text caching semantics across backend + extension contract.
- No malformed payload robustness tests for backend caption parser type errors.
- No concurrency tests for `_locks` growth or worker-thread progress updates.

### Extension `node --test` (93 passed, 9 test files)

Files: `caption-parsers.test.js`, `error-handling.test.js`, `friendly-states.test.js`, `native-captions.test.js`, `performance.test.js`, `player-layout.test.js`, `popup-i18n.test.js`, `security.test.js`, `subtitle-controls.test.js`.

Strengths: pure helpers, caption parsers (json3/srv1/srv3/VTT/ASR cleanup), error catalogue/i18n consistency, recovery/retry helpers, performance deduper/render predicates, IDB cache CRUD/LRU/merge, background service-worker VM behavior (message handlers, URL policy, pairing), subtitle controls, player layout.

Extension test gaps:
- **No real DOM/browser integration tests** for `content.js` (3717 lines), `popup.js`, or `caption-hook.js` fetch/XHR wrapping and `postMessage` bridge; tests run helpers/VM stubs, not Chrome extension APIs, YouTube SPA navigation, or real player UI.
- No tests for end-to-end caption acquisition strategies (timedtext capture, transcript panel, native captions fallback) or YouTube DOM drift.
- No tests for stale-generation races (CC button restore, render loop teardown, SPA reset), hook memory caps/cleanup, or spoofed `postMessage`/message-sender rejection.
- No tests for failed-cue cache poisoning, model staleness/`/status` refresh, or cross-model cache selection when model unknown.
- No tests for polling backoff/`rate_limited`, retry-amplification bounds, or cache-clear scope across extension/backend.
- README test section overstates coverage relative to absence of DOM/browser integration tests; update docs or add a Playwright/Puppeteer harness with a local fixture page.

## 5. Documentation / Behavior Consistency Notes

- README describes extension/backend tests broadly, but there are no browser/DOM integration tests for `content.js`, `popup.js`, or `caption-hook.js`.
- README's cache-clearing description should clarify that only extension IDB is cleared today (finding above) and that backend disk caches are keyed without model/glossary/STT versioning.
- README's YouTube-dependent behavior (timedtext capture, transcript panel, CC toggling) is inherently fragile to YouTube markup/API changes; current code has multiple fallbacks, but only parser/helper unit tests guard them.
- Root start/stop scripts and `feasibility.py` are operationally useful but duplicate/assume logic; harden port-ownership checks and share backend config helpers.

## 6. Proposed Free CI Tooling and Rollout Order

All tools proposed are free/open-source or free for this repo's scope; run on PRs to `main` and on push (plus scheduled weekly security scan).

1. **Baseline lint/type gate (fast, required)**
   - Ruff (`ruff check backend/app backend/scripts backend/tests` + `ruff format --check`) — fix existing 68 findings first or start with a frozen baseline/ratchet.
   - mypy (`mypy backend/app backend/scripts --ignore-missing-imports`) — fix the 5 existing errors; progressively tighten.
   - ESLint (`eslint extension scripts` with flat config, `--max-warnings 0` after removing the 5 warnings).
2. **Unit/contract tests with coverage (required)**
   - Backend: `pytest --cov=app --cov-report=term-missing --cov-report=xml --cov-fail-under=80` (current 84.9% gives headroom; raise ratchet incrementally; focus `youtube.py`).
   - Extension: `node --test extension/tests/*.test.js` (Node 20/22).
   - Add `node scripts/check-extension-hosts.js` to enforce network allowlist on every push.
3. **Secret and dependency hygiene (required)**
   - gitleaks on full history (`gitleaks detect --redact --config .gitleaks.toml`) and working tree in CI (CI has no local `.env`/cookies; never scan local secret-bearing worktree outside CI). Pin action/SHA, `--redact` logs.
   - pip-audit against `backend/pyproject.toml`/`uv.lock` export; `npm audit` only if/when a `package.json` is introduced (currently none).
4. **Static security analysis (scheduled/PR, non-blocking initially)**
   - GitHub CodeQL with `javascript-typescript` and `python` (free for public repos; private repos require GHAS availability — otherwise run Semgrep OSS as free alternative).
5. **API schema/fuzz checks (contract job)**
   - Schemathesis against a locally started backend with a **test-only** FastAPI app/settings and dummy provider/cache (no real key, no YouTube/network), validating endpoints, validation errors, and auth boundaries. Keep mocked upstreams.
6. **Browser E2E smoke (optional, nightly/non-blocking initially)**
   - Playwright/Puppeteer loading the unpacked extension against a local fixture page + fake backend; assert overlay render, cache hit, error states, and stale-navigation behavior without hitting YouTube or paid APIs.
7. **Rollout policy**
   - PR 0: land fixes for top findings (especially cache poisoning, retry caps, message validation) alongside tests.
   - PR 1: CI lint/type/test/secret/dependency gates blocking.
   - PR 2: coverage ratchet + CodeQL/Semgrep + Schemathesis contract job.
   - PR 3: browser E2E smoke harness and docs update.

---

*No source code was changed. Awaiting `continue` before any further action.*
