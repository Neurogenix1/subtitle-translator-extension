# Troubleshooting

Recovery steps for errors shown by the extension or local backend. See [USAGE.md](USAGE.md) for setup and configuration, and [OPEN_MODELS.md](OPEN_MODELS.md) for provider examples.

## Errors and recovery

All user-facing failures come from one shared catalogue, `extension/error-catalogue.json`. The backend loads the same file (`backend/app/errors.py`) and keeps the stable `{detail: {code, message}}` API contract; the extension localizes the code to Persian or English and attaches the matching recovery action. Unknown codes fall back to `unknown_error`, and a compact fallback copy inside `extension/error-handling.js` keeps basic recovery working if the JSON cannot be loaded.

- **Bounded retries, safe operations only.** The extension retries `GET` requests and `POST /translate-cues` up to 3 attempts with exponential backoff (1s → 2s → 4s, capped at 8s). A `429` honors `Retry-After` (up to 60s in the UI, 8s in the backend). `402`, `401/403`, validation errors and unavailable videos are not retried automatically. Starting a generation job is never retried automatically — press **Retry** / **Resume**.
- **Dismissible and non-blocking.** Error notices are dismissible and never block the video or pause it when clicked; fatal errors restore YouTube's native captions; minor warnings (cache write failures, translation format fallbacks, layout changes) auto-hide after a few seconds. The in-player `backend_unreachable` notice is an onboarding card with the exact start command in a code block plus **Retry**. Successful status pills auto-hide after ~3 seconds.
- **Long videos** are checked against `MAX_VIDEO_MINUTES` (default 120). The player warns about time and STT/translation credits before generation starts, and the backend repeats the check after download. Confirming sends `confirm_long=true`.
- **Copy diagnostics** collects the current error code, extension/backend versions, `/status`, `/config`, active-tab caption status and non-sensitive settings. It redacts the pairing token, provider API keys (`TRANSLATE_API_KEY` / `STT_API_KEY`), cookies, auth headers, proxy credentials and `pot`/`signature`/`token` URL parameters before copying. Pairing and limit failures use the same shared catalogue (with English/Persian messages and recovery steps) in the popup and in diagnostics.
- **Rate limiting and size limits** are enforced before expensive work: over-limit requests return `429 rate_limited` with `Retry-After`; oversized bodies return `413 request_too_large`; missing/wrong pairing returns `401 pairing_required` / `403 pairing_invalid`. Tokens never appear in backend logs, error bodies or diagnostics.

| Code | Message (English) | Recovery action |
| --- | --- | --- |
| `backend_unreachable` | The local backend is not running or cannot be reached. | Run `start.bat` (Windows) or `./start.sh` (macOS/Linux), or from `backend/` run `uv run uvicorn app.main:app --host 127.0.0.1 --port 8000`, then **Retry**. |
| `extension_context_invalidated` | This extension was reloaded or updated while the page was open, so it can no longer talk to the page. | **Reload this tab**. |
| `request_timeout` | The request timed out. | Automatic retry with backoff (up to 3 attempts), then **Retry**. Check connection/backend logs if it persists. |
| `provider_unreachable` | The AI provider is temporarily unreachable or returned an invalid gateway response (HTTP 502/504). | Automatic retry with backoff (up to 3 attempts), then **Retry**. Check connection and `TRANSLATE_BASE_URL / STT_BASE_URL`. |
| `provider_auth` | API key invalid or missing for a hosted endpoint (HTTP 401/403). Check `TRANSLATE_API_KEY` / `STT_API_KEY` in `backend/.env` (or the legacy shared fallback if you use it). | Fix key, restart backend, **Retry**. Local loopback endpoints do not need a key. |
| `quota_exceeded` (429) | Quota or rate limit reached (HTTP 429). | Auto-retry after `Retry-After`; then **Retry** if needed. |
| `quota_exceeded` (402) | Quota or balance exhausted (HTTP 402). | **Top up** your provider account, then **Retry**. |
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

## Troubleshooting

- **Popup says the backend is unreachable** — run `start.bat` (Windows) or `./start.sh` (macOS/Linux) from the repo root; both use `scripts/backend_ctl.py` to start `uvicorn app.main:app --host 127.0.0.1 --port 8000` from `backend/`. The popup and the in-player onboarding card show the exact command with **Retry**; nothing blocks YouTube while the backend is down. If the popup shows **Setup needed**, follow the steps (copy `.env.example` to `.env`, configure your OpenAI-compatible models/endpoints or `WHISPER_MODEL`, restart the backend with `stop.bat`/`stop.sh` then `start.bat`/`start.sh`) and press **Check again**.
- **Port 8000 already in use** — `start.bat` / `start.sh` report this and exit cleanly instead of crashing. If the listener is the backend started by these scripts, run `stop.bat` (or `./stop.sh`) to free the port, then start again. The stop helper verifies the PID file and command line and refuses to stop an unrelated process that owns port 8000.
- **"Reload this tab" / `extension_context_invalidated`** — Chrome reloaded or updated the extension while the page was open. Reload the tab; Retry alone cannot reconnect the old content script.
- **`pairing_required` / `pairing_invalid`** — the extension and local backend are not paired. Copy the Pairing token printed by `start.bat` / `./start.sh` (it is also stored in gitignored `backend/.pairing-token`), open the popup **Backend pairing** card, paste it into the password field, press **Pair** (or Enter), then **Retry**. If the backend was restarted after deleting `backend/.pairing-token`, the token rotated; paste the newly printed one. The popup Setup card repeats these steps and the Copy diagnostics report includes only the error code, never the token.
- **Local `rate_limited` (429)** — the backend's request limiter for this client is full; wait for the window (`Retry-After`) or raise `RATE_LIMIT_REQUESTS` / `RATE_LIMIT_WINDOW_SECONDS` in `backend/.env` and restart.
- **Local `request_too_large` (413)** — the request body exceeded `MAX_REQUEST_BYTES` (default 16 MiB); retry with fewer cues or raise the limit in `backend/.env` and restart.
- **401/403 (`provider_auth`) from the AI provider** — check the key for that endpoint (`TRANSLATE_API_KEY` / `STT_API_KEY`, or the legacy shared fallback) in `backend/.env`, restart the backend, then Retry. Loopback endpoints do not need a key. A **402** means the hosted account balance is empty; **429** from the provider is retried after `Retry-After` (or wait and press Retry). These are distinct from the local backend's `pairing_required` / `pairing_invalid` codes above.
- **`model_not_found`** — the endpoint rejected `TRANSLATE_MODEL` / `STT_MODEL` / `WHISPER_MODEL`. Set the exact model id shown by your endpoint (Ollama/LM Studio/llama.cpp or hosted provider), run `uv run python scripts/check_model.py` from `backend/`, restart, then Retry. `scripts/feasibility.py` is optional for hosted providers.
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

## Additional setup checks

- **No endpoint configured (`not_configured`, shown as `provider_auth`)** — set `TRANSLATE_BASE_URL` and `STT_BASE_URL` in `backend/.env` to your chosen OpenAI-compatible endpoint (or the legacy shared fallback), alongside the matching API keys and model ids. Loopback URLs such as `http://127.0.0.1:11434/v1` need no key. Restart the backend after editing `.env` and run `uv run python scripts/check_model.py` from `backend/`.
- **Legacy `GAPGPT_*` variables** — older configurations that only set `GAPGPT_BASE_URL` / `GAPGPT_API_KEY` continue to work as a fallback when the per-role `TRANSLATE_*` / `STT_*` values are empty. GapGPT is only one example provider; OpenAI, OpenRouter, Ollama and others are documented in [OPEN_MODELS.md](OPEN_MODELS.md). New setups should prefer `TRANSLATE_*` / `STT_*`.
