---
name: Model report
about: Share a model that works (or fails) with the bring-your-own-model setup
title: "[Model report] "
labels: model-report
assignees: ""
---

Thanks for helping other users choose a model. Please do not paste API keys,
tokens, cookies, browser profiles, private video URLs or other secrets.
Redact personal paths before pasting logs.

## Model

- **Model name and exact id:**
- **Role:** translation / speech-to-text
- **Model source / URL (optional):**
- **License (if known):**

## Backend and endpoint

- **Backend / server:** Ollama / LM Studio / llama.cpp server / hosted OpenAI-compatible service / local faster-whisper / other
- **Version:**
- **Base URL type:** local loopback / remote hosted (do not include secrets)
- **Relevant `backend/.env` settings (redacted):**
  - `TRANSLATE_MODEL=`
  - `STT_MODEL=` / `WHISPER_MODEL=`
  - `TRANSLATE_BASE_URL=` / `STT_BASE_URL=`
  - `WHISPER_DEVICE=` / `WHISPER_COMPUTE_TYPE=`
  - `BATCH_SIZE=` (if changed)

## Hardware

- **OS:**
- **CPU:**
- **GPU and VRAM:**
- **System RAM:**
- **Quantization / dtype:**

## `check_model.py` output

Run from `backend/`:

```powershell
uv run python scripts/check_model.py
uv run python scripts/check_model.py --json
```

Paste the output (or at least the first command's report):

```text
<check_model output here>
```

## Benchmark numbers

- **Video duration (minutes):**
- **Generation wall-clock time (minutes/seconds):**
- **Real-time factor (generation time ÷ video duration):**
- **Approximate speed / notes:**
- **Timestamps returned?** yes / no / estimated
- **Format failures observed?** none / at batch size: ...

## Privacy note

- **Did text or audio leave your machine?** yes (hosted translation / hosted STT) / no (local only)
- Any additional notes:
