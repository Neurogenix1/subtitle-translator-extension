# YouTube Subtitle Translator (BETA)

A Chrome extension + local backend that overlays translated subtitles — **Persian (RTL) by default** — on regular YouTube videos. The extension reads captions (or generates them with speech-to-text when none exist), translates them through an OpenAI-compatible model of your choice, and renders a customizable subtitle overlay in the player.

> **BETA notice:** Version `0.4.0-beta` is an early public beta for personal use. Features, setup steps and configuration may change, and YouTube player changes can break caption capture or playback behavior. Please report bugs with the template and a redacted diagnostics report.

## What it does

- **Captions first:** reads manual or auto-generated captions from the YouTube player, cleans auto-generated captions, and translates cues in batches with optional glossary, bilingual mode, sync offset, keyboard shortcuts and draggable styling.
- **Fallback for uncaptioned videos:** optionally asks before downloading audio with `yt-dlp`, transcribing it with a remote OpenAI-compatible STT endpoint or local `faster-whisper`, and translating the transcript.
- **Bring your own model:** connect any OpenAI-compatible endpoint (examples: OpenAI, OpenRouter, GapGPT, Ollama, LM Studio, llama.cpp) or a local faster-whisper model. No provider URL is hardcoded and no models are bundled or downloaded by default.
- **Local and private by design:** API keys live only in `backend/.env` and never reach the extension; the backend listens on `127.0.0.1:8000` and requires a one-time pairing token.
- **Popup controls:** enable/disable, caption source, 12 target languages, display mode, style controls with live preview, backend status, pairing, cache clearing, English/Persian UI, and **Copy diagnostics** with secret redaction.

## Requirements

- **Windows** (main tested platform; macOS/Linux scripts are provided and tested for syntax, but less exercised)
- **Google Chrome** (tested on Chrome 158)
- **Python 3.11+ and [uv](https://docs.astral.sh/uv/)** for the local backend
- **ffmpeg + ffprobe on `PATH`** (needed only for the "Generate subtitles" fallback on videos without captions)
- **Your own OpenAI-compatible translation endpoint and API key** (for hosted services) plus an STT choice: a remote OpenAI-compatible endpoint or a local faster-whisper model. Local loopback endpoints (Ollama, LM Studio, llama.cpp) need no API key.

## Quick start

1. **Clone the repository**
   ```powershell
   git clone https://github.com/Neurogenix1/subtitle-translator-extension.git
   cd subtitle-translator-extension
   ```
2. **Configure the backend:** copy `backend/.env.example` to `backend/.env` (`Copy-Item backend/.env.example backend/.env` in PowerShell, or `cp backend/.env.example backend/.env` on macOS/Linux), then fill in your endpoint, API key and model ids (or `WHISPER_MODEL` for local speech-to-text). Pick one provider example from `.env.example` — see [docs/OPEN_MODELS.md](docs/OPEN_MODELS.md) (English) or [docs/OPEN_MODELS.fa.md](docs/OPEN_MODELS.fa.md) (Persian).
3. **Start the backend:** from the repository root run `start.bat` on Windows, or `chmod +x start.sh stop.sh && ./start.sh` on macOS/Linux. The script checks `uv`/port 8000, creates/prints the pairing token, and starts the backend safely; stop it later with `stop.bat` or `./stop.sh`. Both stop scripts verify the recorded PID and command line before stopping anything. Run `uv run python scripts/check_model.py` from `backend/` to verify your configuration at any time (it never downloads a model).
4. **Load the extension:** open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the `extension/` folder (not the repository root). The manifest key pins the extension ID to `ckldmdnnfjdpaedipbnddjkgecjlihdn`.
5. **Pair the extension:** open the extension popup, paste the pairing token printed by `start.bat` / `start.sh` into the **Backend pairing** field, and press **Pair**. The token is stored only in this browser profile's local extension storage.
6. **Open a captioned YouTube video** (`youtube.com/watch?v=...`): translated subtitles appear progressively. For a video without captions, accept **Generate subtitles** (requires ffmpeg; audio download may be blocked by YouTube's bot check).

## What to expect

- Subtitles start as soon as the first cues are translated, then continue in batches. Results are cached in the extension (IndexedDB) and in `backend/cache/` for faster revisits.
- The popup shows backend readiness and a **Setup needed** card if configuration is incomplete; in-player notices provide **Retry** or the fallback choices when something fails.
- **Copy diagnostics** includes versions, health, non-sensitive settings and the current error code with secrets redacted. Please use it in bug reports.
- Full details: [docs/USAGE.md](docs/USAGE.md) and [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md).

## Known limitations

- **No live streams or premieres.** Only regular recorded YouTube videos are supported; Shorts and embedded players are ignored.
- **Uncaptioned videos need an audio download** through `yt-dlp`. YouTube may block this with a bot check or HTTP 403; workarounds include updating `yt-dlp`, configuring a proxy, or using cookies from a secondary YouTube account. STT timings for split segments are approximate.
- **Windows is the main tested platform.** macOS/Linux startup/shutdown scripts are included but less tested in practice.
- The local backend is HTTP without TLS on loopback only. Never expose port 8000 beyond `127.0.0.1`, and keep `backend/.env`, `backend/.pairing-token`, cookies and browser profiles private.
- Hosted model providers receive the subtitle text or audio you send them and apply their own terms and privacy policies; local models keep that data on your machine.

## Disclaimer

This is an independent personal-use project. You are responsible for complying with YouTube's Terms of Service and all applicable local laws, copyright rules and third-party terms when using it. This project is not affiliated with, sponsored by, or endorsed by YouTube or Google. "YouTube" is a trademark of its owner. Third-party providers and models mentioned in documentation are examples, not endorsements.

## Documentation and support

- [docs/USAGE.md](docs/USAGE.md) — setup, security notes, configuration, cache, tests and limitations
- [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) — errors, recovery actions and fixes
- [docs/OPEN_MODELS.md](docs/OPEN_MODELS.md) / [docs/OPEN_MODELS.fa.md](docs/OPEN_MODELS.fa.md) — provider and local model setup
- [PRIVACY.md](PRIVACY.md) — what data leaves your machine and what is stored
- [SECURITY.md](SECURITY.md) — vulnerability reporting and local security model
- [LICENSE](LICENSE) — MIT License

Bug reports, feedback and model reports use the templates in `.github/ISSUE_TEMPLATE/`. Never paste API keys, pairing tokens, cookies, `.env` contents or private paths into issues.

## License

MIT — see [LICENSE](LICENSE). Copyright (c) 2026 alireza_reazaei.
