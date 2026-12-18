# Bring Your Own Model

**Last updated:** 2026-12-18

## Principle

This project **connects to models; it does not ship, bundle, pin or silently download them**. You choose a model and run it wherever you want: an OpenAI-compatible endpoint (for example OpenAI, OpenRouter, GapGPT, Hugging Face Inference Providers, Ollama, LM Studio, or llama.cpp server) or a local faster-whisper model folder. Configuration lives in ackend/.env; model names are never hardcoded defaults in the backend.

Run scripts/check_model.py after changing models. It verifies the configured backends and never downloads a model.

## Privacy: hosted vs local

| Setup | What leaves your machine |
| --- | --- |
| **Hosted translation endpoint** (for example OpenAI, OpenRouter, GapGPT, or Hugging Face Inference Providers) | The subtitle cue text sent for translation, plus normal request metadata and your API key, go to that provider. Its privacy policy applies. |
| **Hosted speech-to-text endpoint** | The downloaded audio chunks go to that provider. |
| **Local translation endpoint** (Ollama, LM Studio, llama.cpp server on loopback) | Subtitle text stays on your machine. Only YouTube traffic (captions, audio download) goes to YouTube. |
| **Local faster-whisper** (WHISPER_MODEL pointing at a local folder) | Audio stays on your machine. |
| **Optional model download** (ALLOW_MODEL_DOWNLOAD=true) | The model files are fetched from Hugging Face once; your audio and subtitles are still processed locally. |

Mixing is allowed: a local translator with hosted STT, or the reverse. Each role uses its own settings. The backend itself has no telemetry and listens on loopback only. See [PRIVACY.md](../PRIVACY.md).

## Connecting endpoints

Configure the translation and speech-to-text roles independently with TRANSLATE_* and STT_*. Each role has its own base URL, API key, and model; you can mix providers. For backward compatibility, older configurations that set shared GAPGPT_BASE_URL / GAPGPT_API_KEY values still work as a fallback when a role's own variables are empty.

`dotenv
# Translation role
TRANSLATE_BASE_URL=
TRANSLATE_API_KEY=
TRANSLATE_MODEL=

# Speech-to-text role (remote)
STT_BASE_URL=
STT_API_KEY=
STT_MODEL=

# Local speech-to-text alternative (takes precedence over STT_MODEL)
WHISPER_MODEL=
WHISPER_DEVICE=auto
WHISPER_COMPUTE_TYPE=default
ALLOW_MODEL_DOWNLOAD=false
`

Loopback URLs (127.0.0.1, localhost, ::1) are allowed without an API key. Hosted URLs require a key. No provider URL is hardcoded as a default: set the base URL explicitly for your chosen provider. Restart the backend after editing .env, then run uv run python scripts/check_model.py from ackend/.

### OpenAI (hosted example)

Use your OpenAI API key and the model ids available to your account:

`dotenv
# backend/.env
TRANSLATE_BASE_URL=https://api.openai.com/v1
TRANSLATE_API_KEY=your_openai_api_key
TRANSLATE_MODEL=gpt-4o-mini

STT_BASE_URL=https://api.openai.com/v1
STT_API_KEY=your_openai_api_key
STT_MODEL=whisper-1
`

### OpenRouter (hosted translation example)

OpenRouter provides an OpenAI-compatible chat API. Use the base URL and a model id from its catalogue, and pair it with local faster-whisper or any hosted STT endpoint:

`dotenv
# backend/.env
TRANSLATE_BASE_URL=https://openrouter.ai/api/v1
TRANSLATE_API_KEY=your_openrouter_api_key
TRANSLATE_MODEL=openai/gpt-4o-mini

# Speech-to-text: either local faster-whisper (WHISPER_MODEL below) or a hosted STT endpoint, for example:
# STT_BASE_URL=https://api.openai.com/v1
# STT_API_KEY=your_stt_api_key
# STT_MODEL=whisper-1
`

### GapGPT (hosted example)

GapGPT is one hosted option among others; use the base URL and model ids from your GapGPT account:

`dotenv
# backend/.env
TRANSLATE_BASE_URL=https://api.gapgpt.ir/v1
TRANSLATE_API_KEY=your_gapgpt_api_key
TRANSLATE_MODEL=your_gapgpt_translate_model

STT_BASE_URL=https://api.gapgpt.ir/v1
STT_API_KEY=your_gapgpt_api_key
STT_MODEL=your_gapgpt_stt_model
`

### Ollama (local translation)

Start Ollama and pull a model yourself, then use the exact name shown by `ollama list`:

```powershell
ollama pull <model-name>
ollama list
```

```dotenv
# backend/.env
TRANSLATE_BASE_URL=http://127.0.0.1:11434/v1
TRANSLATE_API_KEY=ollama
TRANSLATE_MODEL=<model-name-from-ollama-list>
# STT: choose one of the local faster-whisper or hosted STT recipes below.
WHISPER_MODEL=C:\models\faster-whisper-large-v3
ALLOW_MODEL_DOWNLOAD=false
```

### LM Studio (local translation)

In LM Studio, load a model and start the local OpenAI-compatible server on port `1234`. Use the model identifier shown by the server:

```dotenv
# backend/.env
TRANSLATE_BASE_URL=http://127.0.0.1:1234/v1
TRANSLATE_API_KEY=lm-studio
TRANSLATE_MODEL=<model-id-from-lm-studio>
```

### llama.cpp server (local translation)

Start `llama-server` yourself with a GGUF model. The server exposes an OpenAI-compatible API:

```powershell
llama-server -m C:\models\your-model.gguf --port 8080 --alias local-translator
```

```dotenv
# backend/.env
TRANSLATE_BASE_URL=http://127.0.0.1:8080/v1
TRANSLATE_API_KEY=local
TRANSLATE_MODEL=local-translator
```

### Hosted OpenAI-compatible service (Hugging Face example)

Use the base URL and model identifier from your provider's documentation. Hugging Face Inference Providers exposes an OpenAI-compatible router at `https://router.huggingface.co/v1` (verify the current URL in Hugging Face's docs):

```dotenv
# backend/.env
TRANSLATE_BASE_URL=https://router.huggingface.co/v1
TRANSLATE_API_KEY=hf_your_token_here
TRANSLATE_MODEL=<provider/model-id>

# Optional: a separate hosted speech-to-text endpoint
STT_BASE_URL=https://router.huggingface.co/v1
STT_API_KEY=hf_your_token_here
STT_MODEL=<speech-to-text-model-id>
```

With hosted endpoints, cue text and audio chunks leave your machine. Read the provider's data-retention and privacy terms first.

### Local faster-whisper (speech-to-text)

`faster-whisper` is optional and is not downloaded by this project. Install it into the backend environment yourself:

```powershell
cd backend
uv pip install faster-whisper
```

Point `WHISPER_MODEL` at a **complete local CTranslate2/faster-whisper model folder** (for example a manually downloaded or converted model):

```dotenv
# backend/.env
WHISPER_MODEL=C:\models\faster-whisper-large-v3
WHISPER_DEVICE=auto
WHISPER_COMPUTE_TYPE=default
ALLOW_MODEL_DOWNLOAD=false
```

- **Local folder:** used directly; no network download.
- **Model name (for example a name from faster-whisper's catalogue):** if the model is already in the local Hugging Face cache, it is used without a download. If it is missing and `ALLOW_MODEL_DOWNLOAD=false` (the default), generation stops with the `model_download_disabled` error and the exact setup instructions.
- **`ALLOW_MODEL_DOWNLOAD=true`:** the backend may download the configured model from Hugging Face once. Before loading it, the job status shows the model name and approximate size (for example `Downloading WHISPER_MODEL '<name>' from Hugging Face (~3100 MB)...`). Set `WHISPER_MODEL_APPROX_MB` if size lookup is unavailable or you want a fixed estimate.
- You still need a translation endpoint (`TRANSLATE_MODEL` plus a local or hosted translation backend).

## Hardware profiles

These are starting points; measure on your own machine and share results with the Model report template.

| Profile | Suggested approach | Trade-offs |
| --- | --- | --- |
| **8 GB VRAM** | Local translation: a 4B or quantized 7–9B model. STT: `large-v3-turbo` in a smaller dtype, or a hosted STT endpoint. | `large-v3` may not fit alongside a local translation model. Use `BATCH_SIZE` (for example 10–20) if context is tight. |
| **CPU-only** | Hosted translation plus local `large-v3-turbo` with `WHISPER_COMPUTE_TYPE=int8`, or hosted STT too. | Local Whisper on CPU can be slower than real time; expect long waits for long videos. `check_model.py` still works. |
| **12+ GB VRAM** | Local 12B-class translation (quantized) plus `large-v3` or `large-v3-turbo`; or keep STT/translation on separate machines/endpoints. | Higher quality is not guaranteed; always check format compliance and timestamps. |

## Suggested models

Only the candidates below are in scope for this document. **None has been tested by the maintainers for this project yet, so every status is `unverified`.** Sizes are approximate and depend on the source checkpoint, quantization and runtime; check the model card and license yourself. "Unverified" means we make no quality claim and it may fail format or timestamp checks.

| Role | Candidate model | Approx size | Status | Notes |
| --- | --- | --- | --- | --- |
| STT | faster-whisper `large-v3` (CTranslate2) | ~3 GB | unverified | Usually returns segment timestamps; slower and heavier. Verify with `check_model.py`. |
| STT | faster-whisper `large-v3-turbo` (CTranslate2) | ~1.6 GB | unverified | Faster candidate; verify timestamps and accuracy on your language/audio. |
| STT | Persian fine-tuned Whisper (community model, converted to faster-whisper) | varies | unverified | May improve Persian recognition, but **timestamp risk**: some fine-tunes or conversions return missing/altered segments. Check before relying on it. |
| Translation | TranslateGemma 4B | ~2.5–3 GB quantized | unverified | Lower VRAM candidate. Must pass the `[id] translation` format checks at 1, 5 and 20 cues. |
| Translation | TranslateGemma 12B | ~7–8 GB quantized | unverified | Larger candidate; quality and format compliance have not been measured here. Check VRAM and speed. |
| Translation | General 7–9B instruction model | ~4–6 GB quantized | unverified | Any general 7–9B chat model you choose. Format compliance, speed and Persian quality vary; run `check_model.py`. |

No model is bundled or recommended by default in code.

## Known issues

- **Format drift:** small models may answer with markdown, bullets, merged lines or missing cue numbers, especially at 20 cues. The backend retries with smaller batches and per-cue fallbacks, but a model that fails `check_model.py` format checks will produce original-language cues. Lower `BATCH_SIZE` if context is tight.
- **Missing timestamps:** some OpenAI-compatible STT servers ignore `response_format=verbose_json` and return plain text. The backend then estimates cue timings from text. `check_model.py` reports a warning when the probe response has no segments.
- **Empty probe segments:** a synthetic tone may produce an empty segment list even when the STT model supports timestamps. Try a short real speech clip before treating it as broken.
- **`/models` unsupported:** some servers (or older llama.cpp builds) do not expose `/models`. `check_model.py` still reports the endpoint reachable and verifies the model with an actual chat/transcription request instead.
- **Exact model ids:** Ollama tags (`name:tag`), LM Studio identifiers and hosted provider ids differ. Use the exact id shown by the server or provider.
- **Gated models:** Hugging Face gated checkpoints need an accepted license and a token; download failures are not retried indefinitely.
- **First load and disk use:** loading a local model can take a while, and `ALLOW_MODEL_DOWNLOAD=true` can use several gigabytes. The job status names the model and approximate size, but disk space is your responsibility.
- **Local faster-whisper package missing:** generation returns `local_stt_unavailable` with install steps; `check_model.py` reports the same.
- **CPU/GPU configuration:** wrong `WHISPER_DEVICE` or `WHISPER_COMPUTE_TYPE` can make local transcription fail or run very slowly. Start with `auto` and `default`, or `cpu`/`int8` for CPU-only machines.

## Verify and benchmark

From `backend/`:

```powershell
uv run python scripts/check_model.py
uv run python scripts/check_model.py --json
uv run python scripts/check_model.py --no-local-probe   # skip loading a present local model
```

The report checks:

1. **Translation endpoint reachable** and **model present** (via `/models` and/or a real chat request).
2. **Translation format** at batch sizes **1, 5 and 20**: exactly one `[id] translation` line per cue.
3. **STT endpoint/model reachable and present**, and **segment timestamps**: whether the response contains segments with numeric `start`/`end`.
4. **Local faster-whisper**: model folder/cache presence (without downloading) and, when present, a short local transcription probe for timestamps.

`check_model.py` never downloads a model. Exit code is `0` for pass/warn and `1` for fail. For a rough benchmark, note the video duration, wall-clock generation time, model name, backend, device/quantization and whether timestamps were present. There is no separate bundled benchmark script; use real job timings and include them in a Model report.

## Model licenses

You are responsible for choosing, obtaining and complying with each model's license and acceptable-use terms. This repository does not grant rights to any model weights. Check the model card before downloading, especially for hosted or gated Hugging Face checkpoints and community fine-tunes.

## Contributing a model report

Open a GitHub issue using the **Model report** template (`.github/ISSUE_TEMPLATE/model-report.md`). Include:

- model name + exact id, role (translation or STT), and backend/version;
- hardware (CPU/GPU, VRAM/RAM, OS) and quantization/device settings;
- the full `check_model.py` output (prefer `--json` too);
- benchmark numbers (video length, elapsed time, notes on timestamps/format);
- whether you used a hosted or local endpoint (for the privacy section).

Do not paste API keys, tokens, cookies, personal paths or private video URLs. Maintainers will mark a model **maintainer-tested** only after reproducing it; other reports remain **community-reported**; candidates we have not verified stay **unverified**.
