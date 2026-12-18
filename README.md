# YouTube Subtitle Translator

Personal Chrome extension (Manifest V3, plain JavaScript) + small local backend (Python / FastAPI) that overlays translated subtitles — **Persian (RTL) by default** — on regular YouTube videos.

You bring your own model: the project does **not** download, bundle or pin models. Connect an OpenAI-compatible endpoint (Ollama, LM Studio, llama.cpp server, or a hosted service such as Hugging Face; GapGPT remains supported as a fallback) or point `WHISPER_MODEL` at a local faster-whisper model folder. API keys live **only** in `backend/.env` (gitignored); they are never hardcoded, never sent to the extension, and never logged. The local backend also generates a random pairing token on first run; the extension must be paired with it once from the popup. See [docs/OPEN_MODELS.md](docs/OPEN_MODELS.md), [docs/OPEN_MODELS.fa.md](docs/OPEN_MODELS.fa.md) and [PRIVACY.md](PRIVACY.md).

## How it works

1. **Captions** — `extension/content.js` watches for YouTube's SPA navigation and reads the player's caption tracks from the main-world player response, preferring manual captions over auto-generated ones. Cue data is obtained by `extension/caption-hook.js`, a `document_start` MAIN-world script that wraps `fetch`/`XMLHttpRequest` and captures the player's own `/api/timedtext` responses (a cold fetch of the same URL is usually PO-token gated and returns an empty body). If the player has not requested captions yet, the extension turns CC on briefly and restores the previous CC state. If no response can be captured, it opens the transcript panel and scrapes timestamped cues from the DOM. The parsers accept JSON3, timedtext XML (srv1/srv3) and VTT, and drop empty cues. **Auto-generated (ASR) captions** are then cleaned before translation: rolling cues that repeat/overlap the previous line are deduped to their new suffix, `[Music]`/`[Applause]`/`>>` noise is stripped, and fragments are merged into sentence-level cues on strong punctuation, pauses > 0.8 s, or limits (~6 s / ~90 chars) while keeping the first start and last end. Manual captions and Whisper-generated cues are left untouched apart from existing splitting. Only when the player response lists no caption tracks **and** no transcript exists does the extension offer the audio fallback.
2. **Translation** — cues go to `POST /translate-cues`. The backend translates up to 40 cues per LLM call, requires the reply to contain exactly one `[id] translation` line per cue, retries (up to 3 attempts) on mismatch, and caches results on disk per `(video_id, target_lang)`. Each batch includes up to 3 neighbouring cues before/after as read-only context (marked *context, do not translate*) so sentences split across cues stay coherent. The prompt asks for natural conversational Persian, preserves names/numbers/technical terms (common English tech terms stay in Latin script when that is natural), keeps cues short enough for their display time, and applies an optional `GLOSSARY` (`term -> fixed translation`). After translation, long Persian cues are split into at most two lines (~42 chars/line) and timings are extended/shortened for a comfortable reading speed without overlapping. A cached entry is reused only when the cache version and the cue's source text still match; `DELETE /cache/translations/{video_id}` clears one video's translation cache (optional `?target_lang=fa`).
3. **Progressive overlay** — the first request sends up to 20 cues and later requests 40, prioritising the block around the current playback position, so subtitles appear before translation has finished. The overlay lives in a shadow DOM inside `#movie_player` and follows `video.currentTime` (play, pause, seek, speed, fullscreen). It lifts above the player controls while they are visible and settles back when they hide across default, theater, fullscreen and miniplayer layouts; subtitles are hidden during ads. Shorts and embedded players are ignored without UI, and live streams and premieres show an unsupported notice. YouTube's native caption renderer is hidden with CSS plus a `MutationObserver` while the extension overlay is active (and the hiding is applied before CC is temporarily enabled for capture), then restored when the extension is off, dismissed or in error. The user's prior CC state is restored after capture.
4. **Fallback (only when a video has no captions)** — the player asks *"Generate subtitles?"*. If accepted, `POST /generate-subtitles` starts a background job: download audio with yt-dlp, split it into mono MP3 chunks with ffmpeg (`STT_CHUNK_SECONDS`, 10 min by default), transcribe each chunk via a remote OpenAI-compatible `STT_MODEL` endpoint or local faster-whisper (`WHISPER_MODEL`, optional package install documented in [docs/OPEN_MODELS.md](docs/OPEN_MODELS.md)), split long segments into readable cues, save the transcript, then run the same translation pipeline. Progress is polled and shown in the player. Saved transcripts are reused on later visits. If caption tracks exist but every caption strategy fails, the overlay shows a `captions_unreadable` error with **Retry** and an explicit **Generate with AI instead** option — generation is never started automatically for a video that has captions.
5. **Popup** — on/off, caption source (manual / auto-generated / transcript / generated), target language, display mode (translated only / original + translated), keyboard-shortcut switch, style controls (font size 16–44 px, text color, background opacity, text outline, bold) with a live preview, **Reset to defaults**, backend health, and **Copy diagnostics**. The popup UI itself is available in **English and Persian (RTL)**; the first run follows the browser language and the choice is remembered. Style/enable/language settings are stored in `chrome.storage.sync`; the per-video sync offset lives in `chrome.storage.local`. Subtitles use the bundled **Vazirmatn** variable font (`extension/fonts/`, OFL licensed, no CDN) with a system-font fallback. All popup controls are keyboard reachable with visible focus rings and honour `prefers-reduced-motion`. The diagnostics report includes the current error code, extension/backend versions, backend health, and non-sensitive settings; API keys, cookies, proxy credentials and URL query tokens are redacted. All extension network requests go through `background.js`.
6. **Friendly states (Stage 5)** — in-player status is a compact pill in the top-right corner: loading, reading captions, and translation progress (with a thin progress bar and `done/total` count, aligned with the first translated cues appearing) without blocking the video. A successful translation shows a green *Subtitles ready* pill that auto-hides after about 3 seconds. Error notices are dismissible, never cover the whole player, and stop click/pointer events from reaching YouTube's player so clicking them cannot pause the video. When the backend is unreachable, the player shows a short onboarding card with the exact start command in a code block plus **Retry** / **Dismiss**; the popup shows a matching onboarding card with the command and **Retry**. On first run, if the backend is reachable but credentials, endpoints or models are missing, the popup shows a **Setup needed** card with the exact steps (copy `.env.example` to `.env`, configure your OpenAI-compatible endpoint/models or local `WHISPER_MODEL`, restart the backend) and **Check again**.
7. **Performance (Stage 6)** — the subtitle rAF loop only runs while a video is playing in a visible tab; pause, seek, settings and visibility changes render explicitly, and the overlay DOM is only touched when the displayed cue text/style key changes. A complete extension-origin IndexedDB cache (`ytst-translation-cache`, keyed by video + target language + model + cache version, LRU-capped at 50 entries / 8 MB) serves revisits instantly (even offline) and skips YouTube caption extraction; partial hits reuse cached source cues and translate only the missing ones. Seeking immediately prioritises the cues around the new playback position even while another batch is in flight, and identical in-flight `/translate-cues` requests from multiple tabs are deduplicated in the service worker. All per-navigation listeners, timers, observers and pending hook replies are disposed on SPA navigation. The popup has a **Clear cache** button.

## Quick start

Requirements: Python 3.11+, [uv](https://docs.astral.sh/uv/), Chrome (tested on Chrome 158 / Windows), an OpenAI-compatible translation endpoint (local or hosted)/model, an STT choice (remote OpenAI-compatible endpoint or local faster-whisper model), and `ffmpeg` + `ffprobe` on `PATH` (needed only for the "Generate subtitles" fallback). A hosted provider such as GapGPT is optional, not required.

### 1. Backend

```powershell
cd backend
Copy-Item .env.example .env     # choose your endpoints/models (see docs/OPEN_MODELS.md)
uv sync
uv run python scripts/check_model.py   # verifies configured backends; never downloads models
uv run python -m app.pairing    # prints the Pairing token once; also creates backend/.pairing-token
uv run uvicorn app.main:app --host 127.0.0.1 --port 8000
```

- `scripts/check_model.py` (also `uv run --project backend python scripts/check_model.py` from the repo root) checks the configured translation and STT backends and prints a short pass/warn/fail report with fix suggestions. It reports reachability, model presence, translation format compliance at batch sizes 1/5/20, and whether STT returns segment timestamps. Run with `--json` for issue reports. **It never downloads a model** ([docs/OPEN_MODELS.md](docs/OPEN_MODELS.md)).
- `scripts/feasibility.py` remains available for hosted OpenAI-compatible/GapGPT-style providers: it lists the provider's models, picks a cheap/fast `TRANSLATE_MODEL` and an `STT_MODEL`, saves both to `backend/.env`, and checks captions for a sample video (`SAMPLE_VIDEO_URL` overrides the sample). It never prints the API key. It is optional; local setups should set their own model ids.
- `GET http://127.0.0.1:8000/health` is a public liveness probe that returns only `{"ok": true}`. The detailed readiness payload (key presence, models, STT backend) moved to `GET /status`, which requires the pairing token; the popup shows the same status after pairing.
- The extension is hard-wired to `http://127.0.0.1:8000`; keep that host/port.
- **Privacy:** hosted translation/STT services receive subtitle text/audio; local Ollama/LM Studio/llama.cpp/faster-whisper setups process them on your machine and send no text/audio off-machine (YouTube traffic and an explicitly enabled Hugging Face model download are separate). See [PRIVACY.md](PRIVACY.md).

### Start/stop scripts (repo root)

Run these from the repository root (not from `backend/`):

- **Windows:** run `start.bat` (or double-click it). It checks that `uv` is on `PATH`, detects when port 8000 is already in use and prints a clear message instead of crashing, runs `uv run python -m app.pairing` to create/print the Pairing token, then runs `uv run uvicorn app.main:app --host 127.0.0.1 --port 8000` from `backend/`. `stop.bat` stops the process listening on port 8000 (via `netstat` + `taskkill`).
- **macOS/Linux:** `./start.sh` and `./stop.sh` (make them executable once with `chmod +x start.sh stop.sh`). `start.sh` performs the same `uv`/port checks using `lsof`, `ss` or `netstat` when available, prints the Pairing token via `uv run python -m app.pairing`, and starts uvicorn from `backend/`; `stop.sh` frees port 8000 using `lsof`, `ss` or `fuser` (graceful `kill`, then `kill -9` if needed).
- If port 8000 is already in use, stop the existing process with `stop.bat` / `./stop.sh` before starting again (for example after editing `backend/.env`).
- The Pairing token is stored in `backend/.pairing-token` (gitignored, mode `0600` where supported) and is printed on every start for convenience; to rotate it, stop the backend, delete that file, start again, and paste the new token into the popup. Never share or commit the token.

### 2. Extension

1. Open `chrome://extensions`, enable **Developer mode**.
2. Click **Load unpacked** and select the `extension/` folder (not the repo root). The manifest `key` pins the extension ID to `ckldmdnnfjdpaedipbnddjkgecjlihdn` on every machine.
3. Pin the extension if you like. Open a YouTube video and click the icon.
4. In the popup's **Backend pairing** card, paste the Pairing token printed by `start.bat` / `start.sh` into the **Pairing token** field and press **Pair** (or Enter). One paste is enough; the token is stored in `chrome.storage.local` (`pairingToken`) and the popup immediately checks `/status`. If the backend is not running, the token is missing, or it was rejected, the popup shows the matching `pairing_required` / `pairing_invalid` notice with the exact recovery steps.

## Security (Stage 1: extension least privilege)

### Permissions audit (`extension/manifest.json`)

| Permission / host permission | Why it is needed |
| --- | --- |
| `storage` | Saves popup settings in `chrome.storage.sync`, the backend pairing token and per-video sync offset / learned model in `chrome.storage.local`. |
| `scripting` | Lets the service worker read the YouTube player response from the active tab's main world with `chrome.scripting.executeScript` (`background.js` `playerResponse`). |
| `https://www.youtube.com/*` | Injects the content scripts on YouTube pages, reads the player response and fetches YouTube's `/api/timedtext` caption tracks with the user's cookies. |
| `http://127.0.0.1:8000/*` | Lets the service worker call the local backend only (`/health`, `/status`, `/config`, `/translate-cues`, generation endpoints, cache). |

There is no `<all_urls>`, no `tabs`/`cookies`/`webRequest` permission, no optional host permission and no `localhost` alias (the unused `http://localhost:8000/*` host permission was removed).

### CSP and bundled assets

`extension/manifest.json` sets `content_security_policy.extension_pages` to:

```text
default-src 'self'; script-src 'self'; object-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self' http://127.0.0.1:8000 https://www.youtube.com; base-uri 'none'; form-action 'none'
```

- Remote code, `eval`, `new Function`, inline `<script>`, inline event handlers, inline styles and remote scripts/styles are not allowed in extension pages (popup/background).
- `popup.html` loads only bundled local scripts (`subtitle-controls.js`, `popup-i18n.js`, `error-handling.js`, `popup.js`) and `popup.css`. The **Vazirmatn** font is bundled in `extension/fonts/` (SIL OFL, `OFL.txt`); there are no CDN or remote font/library requests.
- `connect-src` allows extension-origin resources (`'self'`), the local backend `http://127.0.0.1:8000` and YouTube (`https://www.youtube.com`).

### Network allowlist and scanner

- `extension/url-policy.js` is the single allowlist shared by `background.js` and the tests:
  - Backend requests: exact origin `http://127.0.0.1:8000` (no other host/port/scheme/credentials); API paths must start with a single `/`, contain no backslash, newline or dot segments, and are limited to `GET`/`POST` in `background.js`.
  - Caption requests: HTTPS YouTube (`youtube.com` or a subdomain), path `/api/timedtext` or `/api/timedtext/...`, port 443 only and no embedded credentials. The background checks this allowlist before every `fetchCaptionTrack` fetch.
- `extension/caption-hook.js` only wraps the YouTube page's own `fetch`/`XMLHttpRequest` to observe `/api/timedtext` responses and forwards the original player requests; it does not introduce new network targets.
- Run the static audit from the repository root:
  ```powershell
  node scripts/check-extension-hosts.js
  ```
  It scans runtime JS/HTML/CSS and `manifest.json` for `fetch`/`XMLHttpRequest.open`/`WebSocket`/`EventSource`/`sendBeacon`/`Request`/`importScripts` targets, URL literals, manifest host patterns, inline scripts/handlers and remote scripts, and fails (exit code 1) on any host other than `127.0.0.1:<port>` and the YouTube `/api/timedtext` endpoint. Expected output: `Extension network audit OK: ... all allowlisted.`

### Stable unpacked extension ID (`key`)

- `manifest.json` contains a fixed `"key"`: the base64 DER-encoded SubjectPublicKeyInfo (SPKI) of an RSA-2048 public key. Chrome derives the extension ID from the SHA-256 of the decoded key (first 16 bytes, each nibble mapped `0-9a-f` → `a-p`).
- Current stable ID: `ckldmdnnfjdpaedipbnddjkgecjlihdn`. Loading `extension/` unpacked on any machine now gets this same ID, which Stage 2 uses to configure the backend's extension origin.
- Generation: the key pair was generated once in memory and only the public key was copied into `manifest.json`; the private key was discarded and is **not** stored in this repository (no `.pem`/`.key` files). To generate a fresh replacement, run this from the repo root and paste the printed base64 into `"key"` (never save the private key in the repo):
  ```powershell
  node -e "const {generateKeyPairSync}=require('crypto');const {publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});console.log(publicKey.export({type:'spki',format:'der'}).toString('base64'));"
  ```
  The private key is not needed to keep an unpacked extension ID stable; it would only be needed if you later sign a `.crx` package (store that private key outside the repository).

## Security (Stage 2: backend authentication and exposure)

### Binding, CORS and docs

- The backend listens on loopback only: `uvicorn app.main:app --host 127.0.0.1 --port 8000` (both start scripts use this exact command). Do not expose port 8000 beyond `127.0.0.1`.
- CORS is restricted to an explicit allowlist: the stable extension origin `EXTENSION_ORIGIN` (default `chrome-extension://ckldmdnnfjdpaedipbnddjkgecjlihdn`) plus `https://www.youtube.com`. Wildcard origins, credentials and unknown methods/headers are rejected; only `GET`, `POST`, `DELETE`, `OPTIONS` and `Authorization`/`Content-Type` are allowed, and `Retry-After` is exposed to the extension. An invalid or wildcard `EXTENSION_ORIGIN` falls back to the default pinned ID.
- FastAPI's interactive docs/OpenAPI endpoints (`/docs`, `/redoc`, `/openapi.json`) are disabled (404 once authenticated, 401 unauthenticated).

### Pairing token and authentication

- On first run the backend generates a 256-bit random token (`secrets.token_urlsafe(32)`) and saves it to `backend/.pairing-token` (gitignored; overridable with `PAIRING_TOKEN_FILE`, mode `0600` where supported). Simply importing `app.main` does not create the file; the lifespan/startup or `uv run python -m app.pairing` does.
- `start.bat` / `start.sh` call `uv run python -m app.pairing` before starting uvicorn, which prints the token once for that launch in that terminal (`[ytst] Pairing token (paste into the extension popup once): ...`). The backend itself never logs the token. Deleting `backend/.pairing-token` and restarting rotates it; previously paired browsers must paste the new token.
- Every endpoint except `GET /health` requires `Authorization: Bearer <pairing-token>`. Middleware checks the header before routing (including unknown paths and `/docs`), requires exactly one well-formed header, and compares SHA-256 digests of the provided and expected tokens with `hmac.compare_digest` (constant-time, length-independent).
  - Missing or malformed header -> `401` with `WWW-Authenticate: Bearer` and catalogue code `pairing_required`.
  - Wrong token -> `403` with catalogue code `pairing_invalid`.
  - `GET /health` remains public and returns only `{"ok": true}` (no key, model or config information). `GET /status` returns the detailed readiness payload (`has_api_key`, `translate_model`, `stt_model`, `ready`) only to authenticated callers.
- In the extension, `popup.js` saves the token in `chrome.storage.local` under `pairingToken` (the password input is never sent anywhere except the backend header). `background.js` reads it for each protected request and adds `Authorization: Bearer ...`; it only calls `/health` without a token, and caption fetches to YouTube never receive the pairing header. Empty tokens fail locally as `pairing_required`; tokens containing whitespace or control characters (header-injection guard) fail locally as `pairing_invalid` before any `fetch`.

### Request size and rate limits

- `MAX_REQUEST_BYTES` (default `16777216`, 16 MiB) caps request bodies. Both declared `Content-Length` and streamed/chunked bodies are checked; oversized requests are rejected with `413` and catalogue code `request_too_large` before the route runs. Within-limit bodies are buffered and replayed to FastAPI so size errors are never confused with JSON parse errors.
- A basic in-memory sliding-window limiter allows `RATE_LIMIT_REQUESTS` (default `120`) requests per client IP per `RATE_LIMIT_WINDOW_SECONDS` (default `60`). Authenticated endpoints over the limit return `429` with `Retry-After` and catalogue code `rate_limited`. Rate limiting runs before authentication so unauthenticated token guessing is throttled too; `GET /health` bypasses the limiter. The limiter resets when the backend restarts and is per-process.

### Logs, errors and redaction

- Backend logging installs a redacting filter on the root, `ytst.*`, `uvicorn*` and `httpx` loggers/handlers (including tracebacks). Exact secret values from settings (GapGPT API key, pairing token, proxy credentials) are registered in memory and scrubbed, along with URL userinfo, URL query tokens (`token`, `api_key`, `pot`, `signature`, ...), `Authorization`/`Cookie`/`Set-Cookie` headers, and secret-key assignments/JSON fields.
- Provider HTTP error details, yt-dlp/YouTube error text, fallback job error messages, API `_http_error` messages and unhandled-exception logs pass through the same redaction; unhandled 500 responses return only the generic `internal_error` payload. Pairing/auth/rate-limit/size middleware responses never echo the supplied token, expected token, API key or cookies.
- The extension's diagnostics redaction covers the pairing token (`pairingToken`/`pairing_token` keys and assignments), auth/cookie headers, proxy credentials and sensitive URL query tokens before copying to the clipboard.

### Stage 2 error codes

| Code | HTTP | Meaning / recovery |
| --- | --- | --- |
| `pairing_required` | 401 (or local) | The extension has no pairing token. Run `start.bat` / `./start.sh`, copy the printed Pairing token, paste it into the popup **Backend pairing** field, press **Pair**, then **Retry**. |
| `pairing_invalid` | 403 (or local) | The stored token was rejected or malformed. Re-copy the token printed by the start script (or read `backend/.pairing-token`), paste it into **Pair**, press **Pair**, then **Retry**. |
| `rate_limited` | 429 | Too many local backend requests; wait for the limiter window and press **Retry**. |
| `request_too_large` | 413 | Request body exceeded `MAX_REQUEST_BYTES`; send fewer cues or raise the limit in `backend/.env`. |

## Security (Stage 3: repository hygiene and cookie warnings)

### `.gitignore` coverage

- `.gitignore` ignores secret-bearing and personal files before they can be staged: `.env` / `.env.*` (with `!.env.example` kept trackable), `cookies.txt` and cookie exports/databases (`cookies*.txt`, `*.cookies`, `*.cookies.txt`, `cookies.sqlite`), pairing tokens (`.pairing-token`, `backend/.pairing-token`), private keys/certificate stores (`*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`), credential files (`.netrc`, `.npmrc`, `.pypirc`, `.aws/`, `.ssh/`), local backups (`*.bak`, `*.bak-*`, `*.orig`, `*.old`), Python/Node caches and build output, runtime cache/logs, and local browser/test profiles (`*-profile*/`, `profiles/`, `user-data*/`, `chrome-user-data*/`, `browser-data*/`, `User Data/`, `.puppeteer*/`, `.playwright*/`).
- Verify with `git status --short --ignored` and `git check-ignore -v <path>`. Never force-add ignored credentials, cookies, tokens, caches or profiles.

### Cookie safety warnings at startup

- On backend startup (`lifespan`) the backend logs a safe warning when:
  - `YTDLP_COOKIE_FILE` is configured: it reports whether the cookie file exists (or is missing) and reminds that it may contain YouTube session cookies and must stay private/never be committed; prefer a secondary YouTube account.
  - `YTDLP_COOKIE_FILE` is unset but `backend/cookies.txt` exists on disk: warns that the file is ignored, unused unless configured, and should stay private or be deleted if unused.
  - `YTDLP_COOKIES_FROM_BROWSER` is set (the actual setting name; note not `YTDLD_...`): warns that yt-dlp may read cookies from a local browser profile, and that browser profiles must never be committed. If `YTDLP_COOKIE_FILE` is also set, it notes the browser setting is ignored because the file takes precedence.
- Warning messages include only fixed setting names and safe labels — never cookie contents, configured browser profile names or user-specific absolute paths.

### Secret scanning and pre-commit hook

- Local tooling used for Stage 3 verification: **gitleaks 8.30.1** and **pre-commit 4.7.0**. If gitleaks is missing on another machine, install it (e.g. release binary) or use a careful pattern scan together with the pre-commit hook below.
- `.gitleaks.toml` extends the default ruleset. It allowlists only confirmed non-secret false positives: dummy credentials in the redaction tests `backend/tests/test_security.py` and `extension/tests/error-handling.test.js`, and the public RSA extension key in `extension/manifest.json`.
- `.pre-commit-config.yaml` defines a local `gitleaks` hook (system-installed binary) that runs `gitleaks git --pre-commit --staged --redact --verbose --no-banner` on every commit. Enable it once per clone:
  ```powershell
  pre-commit install
  ```
- Manual scans:
  ```powershell
  gitleaks git --redact --no-banner            # full git history
  pre-commit run gitleaks --all-files          # configured pre-commit hook
  ```
- Reports are always redacted (`--redact`); never paste real secret values into issues, logs or commits.

## Using it

- Open any regular YouTube video (`youtube.com/watch?v=...`). Subtitles appear as soon as the first cues are translated; the compact pill in the top-right of the player shows loading/reading/translation progress (with a thin progress bar) and **Subtitles ready** fades out after ~3 seconds.
- **First run / setup:** if no API key/endpoint or models are configured, the popup shows a **Setup needed** card with the exact steps — copy `.env.example` to `.env`, configure your models/endpoints (or local `WHISPER_MODEL`), restart the backend — and a **Check again** button. Run `scripts/check_model.py` from `backend/` to verify the setup. If the backend is unreachable, both the popup and the in-player onboarding card show the exact start command and a **Retry** button (the in-player card also has **Dismiss**).
- **Backend pairing:** paste the Pairing token from `start.bat` / `start.sh` into the **Backend pairing** card's password field and press **Pair** (or Enter); the badge changes to **Paired** and backend status refreshes immediately. A missing or wrong token shows the `pairing_required` / `pairing_invalid` steps in the setup card; the token is stored only in this browser profile's `chrome.storage.local`.
- **Popup controls:** enable/disable overlay, target language (Persian, English, Arabic, Turkish, Spanish, French, German, Russian, Chinese, Hindi, Hebrew, Urdu), display mode (translated only / original + translated), font size, text color, background opacity, text outline, bold, keyboard-shortcut switch, **Clear cache** (wipes the extension's IndexedDB cache and the local backend's translation, transcript and STT chunk caches), and interface language (English / فارسی, RTL). Style edits update the live preview immediately and apply to the current video; **Reset to defaults** restores the style defaults (font size 26 px, white text, 82% background, outline and bold on) without touching position, language or mode. Switching target language re-translates (from cache when available). The **Caption source** row shows whether the current video uses manual captions, auto-generated captions (marked `AUTO`), the transcript panel, or generated subtitles.
- **Keyboard shortcuts** (watch pages only, ignored while typing in inputs/comments, can be disabled in the popup):
  - `Alt+T` — toggle translated subtitles on/off.
  - `Alt+,` / `Alt+.` — shift subtitle sync by −0.5 s / +0.5 s (positive offsets delay subtitles). A transient indicator in the player shows the value; the offset is clamped to ±30 s, saved per video (`syncOffset:<videoId>` in `chrome.storage.local`) and restored on the next visit.
  - `Alt+B` — toggle bilingual mode (original + translated ↔ translated only).
  These combinations are not used by YouTube's player, and the extension stops the event only when it handles it.
- **Moving subtitles:** drag the subtitle box anywhere inside the player (both axes, clamped so it stays visible, including above the controls while they show). The position is stored as center percentages in `chrome.storage.sync`, so it scales across default, theater, fullscreen and miniplayer layouts. **Double-click the box** to reset to the default bottom position. Dragging never pauses/plays the video or triggers YouTube's click-to-pause handler.
- **Bilingual mode** shows the original line smaller and dimmer above the Persian translation; the original is limited to one line with ellipsis, and the whole box is capped at 4 lines (original 1 + up to 3 translated).
- **Videos without captions** show a *"Generate subtitles?"* card in the player. **Not now** dismisses it; **Generate subtitles** starts the fallback job and shows stage, status text and a progress bar. Generation errors (YouTube download failure, ffmpeg missing, STT failure, quota, …) appear in a dismissible notice with the matching recovery action from the catalogue (**Retry**, **Resume**, **Continue anyway**, etc.).
- Live streams and premieres are not supported. Shorts/other non-`/watch` pages are ignored.

## Errors and recovery

All user-facing failures come from one shared catalogue, `extension/error-catalogue.json`. The backend loads the same file (`backend/app/errors.py`) and keeps the stable `{detail: {code, message}}` API contract; the extension localizes the code to Persian or English and attaches the matching recovery action. Unknown codes fall back to `unknown_error`, and a compact fallback copy inside `extension/error-handling.js` keeps basic recovery working if the JSON cannot be loaded.

- **Bounded retries, safe operations only.** The extension retries `GET` requests and `POST /translate-cues` up to 3 attempts with exponential backoff (1s → 2s → 4s, capped at 8s). A `429` honors `Retry-After` (up to 60s in the UI, 8s in the backend). `402`, `401/403`, validation errors and unavailable videos are not retried automatically. Starting a generation job is never retried automatically — press **Retry** / **Resume**.
- **Dismissible and non-blocking.** Error notices are dismissible and never block the video or pause it when clicked; fatal errors restore YouTube's native captions; minor warnings (cache write failures, translation format fallbacks, layout changes) auto-hide after a few seconds. The in-player `backend_unreachable` notice is an onboarding card with the exact start command in a code block plus **Retry**. Successful status pills auto-hide after ~3 seconds.
- **Long videos** are checked against `MAX_VIDEO_MINUTES` (default 120). The player warns about time and STT/translation credits before generation starts, and the backend repeats the check after download. Confirming sends `confirm_long=true`.
- **Copy diagnostics** collects the current error code, extension/backend versions, `/status`, `/config`, active-tab caption status and non-sensitive settings. It redacts the pairing token, `GAPGPT_API_KEY`, cookies, auth headers, proxy credentials and `pot`/`signature`/`token` URL parameters before copying. Pairing and limit failures use the same shared catalogue (with English/Persian messages and recovery steps) in the popup and in diagnostics.
- **Rate limiting and size limits** are enforced before expensive work: over-limit requests return `429 rate_limited` with `Retry-After`; oversized bodies return `413 request_too_large`; missing/wrong pairing returns `401 pairing_required` / `403 pairing_invalid`. Tokens never appear in backend logs, error bodies or diagnostics.

| Code | Message (English) | Recovery action |
| --- | --- | --- |
| `backend_unreachable` | The local backend is not running or cannot be reached. | Run `start.bat` (Windows) or `./start.sh` (macOS/Linux), or from `backend/` run `uv run uvicorn app.main:app --host 127.0.0.1 --port 8000`, then **Retry**. |
| `extension_context_invalidated` | This extension was reloaded or updated while the page was open, so it can no longer talk to the page. | **Reload this tab**. |
| `request_timeout` | The request timed out. | Automatic retry with backoff (up to 3 attempts), then **Retry**. Check connection/backend logs if it persists. |
| `provider_unreachable` | The AI provider is temporarily unreachable or returned an invalid gateway response (HTTP 502/504). | Automatic retry with backoff (up to 3 attempts), then **Retry**. Check connection and `GAPGPT_BASE_URL`. |
| `provider_auth` | API key invalid or missing for a hosted endpoint (HTTP 401/403). Check `TRANSLATE_API_KEY` / `STT_API_KEY` or the shared `GAPGPT_API_KEY` in `backend/.env`. | Fix key, restart backend, **Retry**. Local loopback endpoints do not need a key. |
| `quota_exceeded` (429) | Quota or rate limit reached (HTTP 429). | Auto-retry after `Retry-After`; then **Retry** if needed. |
| `quota_exceeded` (402) | Quota or balance exhausted (HTTP 402). | **Top up** the GapGPT account, then **Retry**. |
| `model_not_found` | The configured AI model was not found. Check `TRANSLATE_MODEL`, `STT_MODEL`, or `WHISPER_MODEL` in `backend/.env`. | Set valid model names for your endpoint, run `check_model.py`, restart backend, **Retry**. |
| `model_download_disabled` | The local speech model is not available and automatic model downloads are disabled. | Point `WHISPER_MODEL` at a local faster-whisper folder, or set `ALLOW_MODEL_DOWNLOAD=true` to download the configured name from Hugging Face once; restart and **Retry**. Run `check_model.py` to verify without downloading. |
| `local_stt_unavailable` | Local faster-whisper is selected but the `faster-whisper` package is not installed. | In `backend/`, run `uv pip install faster-whisper` (or `pip install faster-whisper`), restart, then **Retry**. |
| `translation_format_error` | The translation model returned an invalid subtitle format after retries. | Smaller batches → per-cue translation → original text shown, with a minor auto-hiding warning. |
| `transcription_empty` | No speech detected in this video's audio. | Dismiss; watch with YouTube's native captions (music/silence-only video). |
| `download_bot_check` | YouTube blocked the audio download with a bot check. | Update yt-dlp, change `YTDLP_PROXY`, or use a cookies file from a **secondary** YouTube account via `YTDLP_COOKIE_FILE`; restart and **Retry**. |
| `download_403` | YouTube refused the audio download (HTTP 403 Forbidden). | Same as above: update yt-dlp, change `YTDLP_PROXY`, or use a secondary-account cookies file; restart and **Retry**. |
| `video_unavailable` | Private, members-only, age-restricted, region-blocked or removed video. | Choose another video; no Retry. |
| `live_or_premiere` | Live streams and premieres are not supported. | Watch a regular recorded video; no Retry. |
| `ffmpeg_missing` | ffmpeg was not found on PATH. | Install ffmpeg + ffprobe (Windows `winget`, macOS `brew`, Linux `apt`/`dnf`), restart backend, **Retry**. |
| `video_too_long` | The video is longer than the configured generation limit. | Confirm the time/credit warning with **Continue anyway** or **Cancel**; limit is `MAX_VIDEO_MINUTES`. |
| `disk_full` | The disk is full, so subtitles could not be cached. | Continue without caching; free space or change `CACHE_DIR`. Auto-hides. |
| `cache_write_failed` | The cache could not be written. | Continue without caching; check `CACHE_DIR` permissions. Auto-hides. |
| `job_lost` | The backend restarted and lost track of this subtitle generation job. | **Resume**; completed STT chunks are reused. |
| `captions_unreadable` | This video has captions, but the extension could not read them. | **Retry**; optionally choose **Generate with AI instead** (never automatic). |
| `youtube_layout_changed` | The YouTube transcript panel or Show transcript button could not be found. | Console logs the `youtube_layout_changed` code; include it when reporting. |
| `pairing_required` | The extension is not paired with the local backend. | Run `start.bat` / `./start.sh`, copy the printed Pairing token, paste it into the popup **Backend pairing** field, press **Pair**, then **Retry**. |
| `pairing_invalid` | The pairing token was rejected by the local backend. | Re-copy the printed Pairing token (or read `backend/.pairing-token`), paste it into **Pair**, press **Pair**, then **Retry**. |
| `rate_limited` | Too many requests were sent to the local backend. | Wait for the rate limit window to reset, then **Retry**. |
| `request_too_large` | The request is too large for the local backend. | Send fewer cues or raise `MAX_REQUEST_BYTES` in `backend/.env`. |

## Configuration (`backend/.env`)

| Variable | Default | Purpose |
| --- | --- | --- |
| `GAPGPT_API_KEY` | — | Shared secret key for the default/hosted provider (optional for local loopback endpoints). Read only by the backend. |
| `GAPGPT_BASE_URL` | `https://api.gapgpt.ir/v1` | Shared fallback OpenAI-compatible base URL. Provider calls are made directly, never through the YouTube proxy. |
| `TRANSLATE_BASE_URL` / `TRANSLATE_API_KEY` | fall back to `GAPGPT_BASE_URL` / `GAPGPT_API_KEY` | Optional per-role translation endpoint (for example Ollama `http://127.0.0.1:11434/v1`, LM Studio `http://127.0.0.1:1234/v1`, llama.cpp `http://127.0.0.1:8080/v1`, or a hosted service). Loopback endpoints need no key. |
| `STT_BASE_URL` / `STT_API_KEY` | fall back to `GAPGPT_BASE_URL` / `GAPGPT_API_KEY` | Optional per-role remote speech-to-text endpoint. Loopback endpoints need no key. |
| `TRANSLATE_MODEL` | — (set it in `.env`; `feasibility.py` can pick for hosted providers) | Chat model id served by the translation endpoint. Never hardcoded by the backend. |
| `STT_MODEL` | — (set it in `.env`, or use `WHISPER_MODEL`) | Remote speech-to-text model id served by the STT endpoint. |
| `WHISPER_MODEL` | — | Local faster-whisper model folder **or** model name (used instead of `STT_MODEL` when set). Missing names never download unless `ALLOW_MODEL_DOWNLOAD=true`. |
| `WHISPER_DEVICE` / `WHISPER_COMPUTE_TYPE` | `auto` / `default` | Local faster-whisper device and compute type (for example `cpu` + `int8`, or `cuda` + `float16`). |
| `ALLOW_MODEL_DOWNLOAD` | `false` | Only when `true` may the backend download a missing `WHISPER_MODEL` name from Hugging Face; the job status shows the model name and approximate size first. |
| `WHISPER_MODEL_APPROX_MB` | — (optional) | Fixed approximate download size shown in the job status when downloading a model name. |
| `YTDLP_PROXY` | system proxy on Windows, else `HTTPS_PROXY`/`HTTP_PROXY`, else direct | Proxy used **only** for YouTube (captions, audio download). |
| `YTDLP_COOKIE_FILE` | — | Optional Netscape-format cookie file (absolute or relative to `backend/`) exported from a **secondary** YouTube account for yt-dlp. Keep it out of git. |
| `CACHE_DIR` | `cache` (relative to `backend/`) | Translation and generated-transcript cache. |
| `BATCH_SIZE` | `40` (max 40) | Cues per LLM call. |
| `GLOSSARY` | — | Optional `term -> fixed translation` map. JSON object (`{"LLM":"مدل زبانی"}`) or semicolon-separated (`LLM => مدل زبانی; API => API`). Up to 200 entries. |
| `STT_CHUNK_SECONDS` | `600` (30–1200) | Audio chunk length for transcription. |
| `MAX_VIDEO_MINUTES` | `120` (1–1440) | Warning/confirmation limit for AI subtitle generation; longer videos require `confirm_long=true`. |
| `SAMPLE_VIDEO_URL` | Rick Astley video | Sample checked by `feasibility.py`. |
| `PAIRING_TOKEN_FILE` | `.pairing-token` (relative to `backend/`) | Pairing token storage path; created on first run and gitignored. |
| `EXTENSION_ORIGIN` | `chrome-extension://ckldmdnnfjdpaedipbnddjkgecjlihdn` | Only extension origin allowed by CORS (must be a concrete `chrome-extension://` ID; wildcards fall back to default). |
| `MAX_REQUEST_BYTES` | `16777216` (16 MiB) | Maximum accepted request body size. |
| `RATE_LIMIT_REQUESTS` | `120` | Requests allowed per client IP per rate-limit window. |
| `RATE_LIMIT_WINDOW_SECONDS` | `60` | Rate-limit sliding window length in seconds. |

Restart the backend after editing `.env` (settings are cached at startup).

## Cache

- `backend/cache/translations/<video_id>__<lang>.json` — `version` + `{source, text, start, end}` per cue, saved after every batch. The translation cache version is currently **3**; older files without the current version are ignored so old uncleaned ASR translations are never reused.
- Clear the whole backend cache (translations, generated transcripts and resumable STT chunks) with the pairing token:
  ```powershell
  Invoke-RestMethod -Method Post -Headers @{ Authorization = "Bearer $env:PAIRING_TOKEN" } "http://127.0.0.1:8000/cache/clear"
  ```
  `POST /cache/clear` requires the normal pairing bearer token and returns `{ok: true, scope: "backend", cleared: {translations, transcripts, chunks}, total}`. Clear one video's translation cache from the backend (all languages, or one language):
  ```powershell
  Invoke-RestMethod -Method Delete "http://127.0.0.1:8000/cache/translations/VIDEO_ID"
  Invoke-RestMethod -Method Delete "http://127.0.0.1:8000/cache/translations/VIDEO_ID?target_lang=fa"
  ```
- `backend/cache/generated/<video_id>.json` — transcript produced by the fallback.
- `backend/cache/generated_chunks/<video_id>__<chunk_seconds>__<index>.json` — resumable STT chunk results reused when a generation job is resumed.
- Extension-origin IndexedDB cache (`ytst-translation-cache` → store `translations`) — stores source cues + translations per `(videoId, targetLang, model, cacheVersion)`, LRU-evicted at 50 entries or 8 MB; the model is learned from `/status` (`translate_model`) and persisted in `chrome.storage.local` (`ytstTranslateModel`). If the backend model changes, new entries use the new key and old ones age out by LRU.
- The popup's **Clear cache** button clears both the extension IndexedDB cache and the local backend cache (translations, generated transcripts, STT chunks), then reports the cleared counts per cache (`extension`, `translations`, `transcripts`, `chunks`). If the backend is unreachable or not paired, it still clears the extension cache and reports that the backend portion failed; extension-only IDB clearing also happens when clearing from the extension context.
- Safe to delete at any time; it contains subtitles only, no API key.

## Troubleshooting

- **Popup says the backend is unreachable** — run `start.bat` (Windows) or `./start.sh` (macOS/Linux) from the repo root, or start uvicorn on `127.0.0.1:8000` from `backend/`. The popup and the in-player onboarding card show the exact command with **Retry**; nothing blocks YouTube while the backend is down. If the popup shows **Setup needed**, follow the steps (copy `.env.example` to `.env`, configure your OpenAI-compatible models/endpoints or `WHISPER_MODEL`, restart the backend with `stop.bat`/`stop.sh` then `start.bat`/`start.sh`) and press **Check again**.
- **Port 8000 already in use** — `start.bat` reports this and exits cleanly instead of crashing. Run `stop.bat` (or `./stop.sh`) to free the port, then start again.
- **"Reload this tab" / `extension_context_invalidated`** — Chrome reloaded or updated the extension while the page was open. Reload the tab; Retry alone cannot reconnect the old content script.
- **`pairing_required` / `pairing_invalid`** — the extension and local backend are not paired. Copy the Pairing token printed by `start.bat` / `./start.sh` (it is also stored in gitignored `backend/.pairing-token`), open the popup **Backend pairing** card, paste it into the password field, press **Pair** (or Enter), then **Retry**. If the backend was restarted after deleting `backend/.pairing-token`, the token rotated; paste the newly printed one. The popup Setup card repeats these steps and the Copy diagnostics report includes only the error code, never the token.
- **Local `rate_limited` (429)** — the backend's request limiter for this client is full; wait for the window (`Retry-After`) or raise `RATE_LIMIT_REQUESTS` / `RATE_LIMIT_WINDOW_SECONDS` in `backend/.env` and restart.
- **Local `request_too_large` (413)** — the request body exceeded `MAX_REQUEST_BYTES` (default 16 MiB); retry with fewer cues or raise the limit in `backend/.env` and restart.
- **401/403 (`provider_auth`) from the AI provider** — check the key for that endpoint (`TRANSLATE_API_KEY` / `STT_API_KEY`, or shared `GAPGPT_API_KEY`) in `backend/.env`, restart the backend, then Retry. Loopback endpoints do not need a key. A **402** means the hosted account balance is empty; **429** from the provider is retried after `Retry-After` (or wait and press Retry). These are distinct from the local backend's `pairing_required` / `pairing_invalid` codes above.
- **`model_not_found`** — the endpoint rejected `TRANSLATE_MODEL` / `STT_MODEL` / `WHISPER_MODEL`. Set the exact model id shown by your endpoint (Ollama/LM Studio/llama.cpp or hosted provider), run `uv run python scripts/check_model.py` from `backend/`, restart, then Retry. `scripts/feasibility.py` is optional for hosted GapGPT-style providers.
- **`model_download_disabled`** — a local `WHISPER_MODEL` name is not available and automatic downloads are off. Point `WHISPER_MODEL` at a local faster-whisper model folder, or set `ALLOW_MODEL_DOWNLOAD=true` (and optionally `WHISPER_MODEL_APPROX_MB`) to download the configured name once; restart and Retry. `check_model.py` verifies the setup without downloading.
- **`local_stt_unavailable`** — install faster-whisper in the backend environment (`cd backend`, `uv pip install faster-whisper`), restart, then Retry. Then confirm the model folder with `check_model.py`.
- **Download bot check / HTTP 403** — YouTube is blocking yt-dlp from your IP/proxy. Update yt-dlp (`uv lock --upgrade-package yt-dlp`, `uv sync`), try another `YTDLP_PROXY`, or export a cookies file from a **secondary** YouTube account and set `YTDLP_COOKIE_FILE` in `backend/.env`. Keep cookie files out of git and use a secondary account only for this. This only affects videos without captions.
- **`ffmpeg_missing`** — install ffmpeg with ffprobe (`winget install Gyan.FFmpeg`, `brew install ffmpeg`, or `sudo apt install ffmpeg`), open a new terminal, restart the backend, then Retry.
- **`video_unavailable` / `live_or_premiere`** — private, members-only, age-restricted, region-blocked, removed, live or premiere videos cannot be processed; Retry will not help. Choose another video.
- **`captions_unreadable`** — the video has captions but the hook, direct fetch and transcript panel all failed. Press **Retry**; if it still fails, explicitly choose **Generate with AI instead**. Generation is never started automatically for a captioned video.
- **`youtube_layout_changed`** — the transcript panel or **Show transcript** button was not found. The console logs `[YTSub] youtube_layout_changed` with details; include that code when reporting.
- **`disk_full` / `cache_write_failed`** — subtitles keep working for the session but are not cached. Free disk space or check `CACHE_DIR` permissions.
- **Backend restarted during generation (`job_lost`)** — press **Resume**; completed STT chunks and any saved transcript are reused, so the job does not start over.
- **Long video warning** — generation asks for confirmation when the video exceeds `MAX_VIDEO_MINUTES` (default 120); confirm to continue or cancel.

## Tests

```powershell
cd backend
uv run pytest -q --basetemp "C:\Users\Alireza\AppData\Local\Temp\opencode\pytest-base"

cd ..\extension
node --test
```

The backend suite covers cue parsing, translation batching/validation/retries/cache (including source-text mismatch), provider error mapping, ffmpeg chunking, fallback orchestration, API endpoints, and Stage 2B behaviour: shared catalogue/aliases, retry backoff and `Retry-After`, cache write degradation warnings, resilient translation fallback (smaller batches/per-cue/original text), transcription-empty mapping, long-video confirmation, and resumable STT chunk reuse (no network calls). Stage 3 tests cover read-only neighbour context, glossary parsing/prompt injection, Persian two-line splitting and non-overlapping timing adjustment, cache version invalidation, and clearing one video's translation cache (including the `DELETE /cache/translations/{video_id}` endpoint). The Node suite covers the extension's shared JSON3 / XML / VTT cue parsers, Stage 3 auto-caption cleanup (rolling json3/srv3 samples, overlap/prefix dedupe, noise stripping, punctuation/pause/size sentence merging, overlong splitting), native-caption conflict helpers, player layout helpers, and the shared error catalogue, Persian/English localization, retry/backoff decisions, playability classification, recovery buttons, diagnostics redaction and formatting. Stage 4 adds tests for subtitle settings/style normalization (font size, color, opacity, outline, bold, position), bilingual line limits (original 1 line with ellipsis + max 4 total), sync-offset clamping/stepping/lookup/formatting, shortcut matching (Alt-only, watch-page, editable-target and composition guards), draggable placement/drag math with control-lift bounds, the English/Persian popup dictionaries (matching keys, placeholders, RTL, browser-language default), and that every `data-i18n` key used by `popup.html` exists in both languages. Stage 5 adds tests for `classifyHealth` (ready / missing API key / missing models), the onboarding `command` and friendly-state UI strings in both catalogue and fallback, the popup **Setup needed** card markup and its English/Persian keys (copy `.env.example`, `GAPGPT_API_KEY`, restart), the exact start command in the root scripts, port-8000 in-use detection in `start.bat`, and the `start.bat`/`start.sh`/`stop.bat`/`stop.sh` presence and commands. Stage 6 adds `performance.test.js`: render-loop gating and render-key dedupe, seek-prioritised batch selection, request-key stability and in-flight deduplication, cache key/selection/LRU eviction/merge rules, IndexedDB cache put/get/touch/evict/clear through a fake IDB, per-navigation cleanup-bag teardown over 25 simulated navigations, manifest/script loading order, popup Clear-cache wiring and its English/Persian strings, and README Stage 6 documentation. Stage 1 security adds `security.test.js` and `scripts/check-extension-hosts.js`: manifest permission/host audit, fixed RSA-2048 key/SPKI validation and derived extension ID, strict CSP and popup inline/remote-asset audit, `url-policy.js` allow/deny matrices for backend paths/URLs and timedtext URLs, background guard checks in a VM (rejected targets never call `fetch`), network scanner source/HTML/manifest cases, and scanner CLI success. Stage 2 security adds backend/tests/test_security.py (lazy token lifecycle and CLI, bearer parsing and constant-time compare, the full auth matrix including malformed/duplicate headers and disabled docs, CORS allow/deny and preflights, sliding-window rate limiting unit/API/ordering, declared and streamed request-size limits, redaction of API keys/tokens/cookies/proxy credentials/URL query tokens across log filters, provider, yt-dlp and fallback errors, unhandled 500s and env parsing, plus gitignore/start-script wiring) and extension checks for the Authorization header only on protected backend requests, local `pairing_required`/`pairing_invalid` guards, Pair card markup/i18n, catalogue/fallback entries, pairing/cookie/token diagnostics redaction, pairing CLI calls in start scripts and README Stage 2 documentation. Stage 3 security adds `backend/tests/test_stage3_security.py`: `.gitignore` coverage for secrets/cookies/tokens/keys/backups/caches/profiles, startup cookie-safety warnings (existing/missing configured cookie file, ignored default `backend/cookies.txt`, `YTDLP_COOKIES_FROM_BROWSER`) without leaking contents/paths/profile names, and `.pre-commit-config.yaml`/`.gitleaks.toml` wiring.

Bring-your-own-model tests use fake OpenAI-compatible and local faster-whisper backends: `backend/tests/test_model_check.py` covers reachability, model presence, format compliance at batches 1/5/20, STT timestamp detection, local model presence/download-disabled errors, and no-download guarantees; `backend/tests/test_local_stt.py` covers `WHISPER_MODEL` path/name resolution, the `ALLOW_MODEL_DOWNLOAD` gate, job-status download messages with approximate size, cache model-key separation, and local transcription adapters. No test or script downloads a real model.

## Known limits

- Built for personal use on loopback only (`127.0.0.1`); the backend is HTTP without TLS and relies on loopback binding, the pairing token and tight CORS. Keep `backend/.pairing-token`, `backend/.env` and cookie files private; the token is stored unencrypted in this browser profile's `chrome.storage.local`. Rate limiting is in-memory per backend process and resets on restart. Never expose port 8000 beyond localhost.
- Regular recorded videos only (no live streams); audio is transcribed as a single track; timings for split STT segments are proportional approximations.
- YouTube's frontend changes over time; if the player response, timedtext hook and transcript scraper all fail on a captioned video, the overlay shows `captions_unreadable` with Retry and an explicit Generate with AI instead option. The STT fallback remains available for videos that genuinely have no captions; layout failures are logged with the `youtube_layout_changed` code.
- Only the 12 languages in the popup are exposed in the UI; the backend accepts other language codes of the form `xx` or `xx-yy` (e.g. `fa`, `en`, `zh-cn`).
