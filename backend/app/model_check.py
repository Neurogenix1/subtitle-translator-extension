"""Diagnostics for bring-your-own-model setups.

This module never downloads a model. It checks the configured OpenAI-compatible
translation/STT endpoints and, for local faster-whisper, only inspects the model
location (loading an already-present local folder for a timestamp probe).
"""

from __future__ import annotations

import asyncio
import io
import json
import math
import struct
import tempfile
import wave
from dataclasses import asdict, dataclass, field, replace
from pathlib import Path
from typing import Callable

from . import local_stt
from .config import Settings
from .provider import ProviderClient, ProviderError
from .security import redact_text
from .translate import _messages_for, language_name, parse_translations

PASS = "pass"
WARN = "warn"
FAIL = "fail"

_SYMBOL = {PASS: "PASS", WARN: "WARN", FAIL: "FAIL"}
_FORMAT_SUGGESTION = (
    "The model must reply with exactly one `[id] translation` line per cue. "
    "Try a different model or a prompt/format-compatible checkpoint, then rerun check_model.py."
)
_REMOTE_STT_SUGGESTION = (
    "Check STT_BASE_URL, STT_API_KEY and STT_MODEL in backend/.env (the server must expose "
    "OpenAI-compatible /audio/transcriptions). Run check_model.py again after restarting."
)


@dataclass(frozen=True)
class Check:
    name: str
    status: str
    detail: str
    suggestion: str = ""


@dataclass
class Report:
    checks: list[Check] = field(default_factory=list)

    def add(self, name: str, status: str, detail: str, suggestion: str = "") -> None:
        self.checks.append(Check(name, status, detail, suggestion))

    @property
    def status(self) -> str:
        statuses = {check.status for check in self.checks}
        if FAIL in statuses:
            return FAIL
        if WARN in statuses:
            return WARN
        return PASS

    def to_dict(self) -> dict:
        return {
            "overall": self.status,
            "checks": [asdict(check) for check in self.checks],
        }

    def render(self) -> str:
        lines = [
            f"[{_SYMBOL.get(check.status, check.status.upper())}] {check.name}: {check.detail}"
            for check in self.checks
        ]
        lines.append("")
        lines.append(f"Overall: {self.status.upper()} ({len(self.checks)} checks)")
        suggestions: list[tuple[str, str]] = []
        seen: set[str] = set()
        for check in self.checks:
            if check.suggestion and check.suggestion not in seen:
                seen.add(check.suggestion)
                suggestions.append((check.name, check.suggestion))
        if suggestions:
            lines.append("")
            lines.append("Fix suggestions:")
            for name, suggestion in suggestions:
                lines.append(f"- {name}: {suggestion}")
        return "\n".join(lines)


def _probe_batch(size: int) -> list[dict]:
    return [
        {
            "id": index,
            "start": float((index - 1) * 2),
            "end": float(index * 2),
            "text": f"This is a short test subtitle line number {index}.",
        }
        for index in range(1, int(size) + 1)
    ]


def _probe_wav_bytes(seconds: float = 1.5, rate: int = 16000) -> bytes:
    frames = bytearray()
    count = int(seconds * rate)
    for index in range(count):
        sample = int(1800 * math.sin(2 * math.pi * 440 * index / rate))
        frames.extend(struct.pack("<h", sample))
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(rate)
        wav.writeframes(bytes(frames))
    return buffer.getvalue()


def _default_local_probe(settings: Settings) -> dict:
    with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as handle:
        path = Path(handle.name)
        handle.write(_probe_wav_bytes())
    try:
        # The diagnostic probe must never download, even if the caller enabled
        # downloads and the local cache changed after the presence check.
        return local_stt.transcribe_local(replace(settings, allow_model_download=False), path)
    finally:
        try:
            path.unlink()
        except OSError:
            pass


def _timestamp_checks(result: dict, label: str) -> list[Check]:
    remote = not label.lower().startswith("stt local")
    segments = result.get("segments") if isinstance(result, dict) else None
    if isinstance(segments, list) and segments:
        valid = [
            segment
            for segment in segments
            if isinstance(segment, dict)
            and isinstance(segment.get("start"), (int, float))
            and isinstance(segment.get("end"), (int, float))
        ]
        if valid:
            return [
                Check(
                    f"{label} timestamps",
                    PASS,
                    f"returned {len(valid)} segment(s) with numeric start/end",
                )
            ]
        return [
            Check(
                f"{label} timestamps",
                FAIL,
                "segments were returned without numeric start/end fields",
                (
                    "Use an OpenAI-compatible STT model/endpoint that returns numeric segment start/end "
                    "timestamps with response_format=verbose_json; check STT_BASE_URL, STT_API_KEY and "
                    "STT_MODEL in backend/.env, then rerun check_model.py."
                    if remote
                    else "Check WHISPER_MODEL points to a complete faster-whisper CTranslate2 model and check WHISPER_DEVICE/WHISPER_COMPUTE_TYPE, then rerun check_model.py."
                ),
            )
        ]
    if isinstance(segments, list):
        return [
            Check(
                f"{label} timestamps",
                WARN,
                "segments list was empty for the synthetic probe tone; speech chunks may still return timestamps",
                "Try a short real speech clip through generation; if timestamps stay absent, use a model that supports verbose_json.",
            )
        ]
    return [
        Check(
            f"{label} timestamps",
            WARN,
            "response had no segments; cue timings would be estimated from plain text",
            "Use an STT model/endpoint that supports response_format=verbose_json for real segment timestamps.",
        )
    ]


async def _models_probe(
    client: ProviderClient,
    role: str,
    label: str,
    endpoint: str,
) -> tuple[list[Check], list[str] | None, bool]:
    setting = "STT_MODEL" if role == "stt" else "TRANSLATE_MODEL"
    base = "STT" if role == "stt" else "Translation"
    try:
        models = await client.list_models(role)
    except ProviderError as exc:
        if exc.upstream_status in (404, 405):
            return (
                [
                    Check(
                        f"{base} endpoint reachable",
                        PASS,
                        f"{endpoint} responded (no /models list on this server)",
                    )
                ],
                None,
                True,
            )
        if exc.code == "not_configured":
            return (
                [
                    Check(
                        f"{base} endpoint reachable",
                        FAIL,
                        f"{endpoint} has no credentials configured ({exc.code})",
                        f"Set {setting.replace('_MODEL', '_API_KEY')} (or the shared GAPGPT_API_KEY) in backend/.env, or use a loopback endpoint that needs no key, then restart the backend.",
                    )
                ],
                None,
                False,
            )
        if exc.code == "provider_auth":
            return (
                [
                    Check(
                        f"{base} endpoint reachable",
                        FAIL,
                        f"{endpoint} rejected the credentials ({exc.code})",
                        f"Set a valid {setting.replace('_MODEL', '_API_KEY')} (or the shared GAPGPT_API_KEY) in backend/.env and restart the backend.",
                    )
                ],
                None,
                False,
            )
        if exc.code == "model_not_found":
            return (
                [
                    Check(
                        f"{base} endpoint reachable",
                        FAIL,
                        f"{endpoint} rejected {setting} while listing models",
                        f"Set a valid {setting} in backend/.env for {endpoint}.",
                    )
                ],
                None,
                False,
            )
        return (
            [
                Check(
                    f"{base} endpoint reachable",
                    FAIL,
                    f"{endpoint} is not usable ({exc.code})",
                    f"Check {setting.replace('_MODEL', '_BASE_URL')} and that the server is running, then restart the backend.",
                )
            ],
            None,
            False,
        )
    return (
        [
            Check(
                f"{base} endpoint reachable",
                PASS,
                f"{endpoint} /models responded ({len(models)} model(s))",
            )
        ],
        models,
        True,
    )


async def check_translation(
    settings: Settings,
    *,
    client: ProviderClient | None = None,
    target_lang: str = "fa",
    batch_sizes: tuple[int, ...] = (1, 5, 20),
) -> list[Check]:
    checks: list[Check] = []
    if not settings.translate_model:
        return [
            Check(
                "Translation model",
                FAIL,
                "TRANSLATE_MODEL is not set",
                "Set TRANSLATE_MODEL to a model exposed by your configured OpenAI-compatible endpoint, or pick a hosted provider.",
            )
        ]

    own_client = client is None
    if client is None:
        client = ProviderClient(settings)
    endpoint = redact_text(settings.translate_endpoint)
    model = settings.translate_model
    try:
        probe_checks, models, reachable = await _models_probe(client, "translate", "Translation", endpoint)
        checks.extend(probe_checks)
        if not reachable:
            checks.append(
                Check(
                    "Translation model present",
                    FAIL,
                    f"could not verify '{model}': endpoint unavailable or rejected",
                )
            )
            checks.append(Check("Translation format (1 cue)", FAIL, "not checked: endpoint unavailable"))
            checks.append(Check("Translation format (5 cues)", FAIL, "not checked: endpoint unavailable"))
            checks.append(Check("Translation format (20 cues)", FAIL, "not checked: endpoint unavailable"))
            return checks

        format_checks: list[Check] = []
        request_succeeded = False
        last_error_code: str | None = None
        lang_name = language_name(target_lang)
        for size in batch_sizes:
            batch = _probe_batch(size)
            expected_ids = [int(cue["id"]) for cue in batch]
            messages = _messages_for(lang_name, batch)
            max_tokens = min(8192, max(1500, size * 128))
            label = f"Translation format ({size} cue{'s' if size != 1 else ''})"
            try:
                raw = await client.chat(messages, max_tokens=max_tokens)
            except ProviderError as exc:
                last_error_code = exc.code
                format_checks.append(
                    Check(
                        label,
                        FAIL,
                        f"request failed ({exc.code})",
                        _FORMAT_SUGGESTION if exc.code != "model_not_found" else f"Set TRANSLATE_MODEL to a model the endpoint actually serves (currently '{model}').",
                    )
                )
                if exc.code in ("provider_auth", "provider_unreachable", "not_configured"):
                    break
                continue
            request_succeeded = True
            parsed, error = parse_translations(raw, expected_ids)
            if parsed is None:
                format_checks.append(
                    Check(
                        label,
                        FAIL,
                        f"returned a non-compliant reply: {error}",
                        _FORMAT_SUGGESTION,
                    )
                )
            else:
                format_checks.append(
                    Check(
                        label,
                        PASS,
                        f"returned all {size} '[id] translation' line(s)",
                    )
                )

        if request_succeeded:
            detail = f"'{model}' responded to a chat completion request"
            if models is not None and model not in models:
                detail += " (not listed by /models)"
            checks.append(Check("Translation model present", PASS, detail))
        elif last_error_code == "model_not_found":
            checks.append(
                Check(
                    "Translation model present",
                    FAIL,
                    f"endpoint rejected '{model}' as not found",
                    f"Set TRANSLATE_MODEL to a model served by {endpoint}. Check /models or the server UI for exact ids.",
                )
            )
        else:
            checks.append(
                Check(
                    "Translation model present",
                    FAIL,
                    f"could not verify '{model}' ({last_error_code or 'request failed'})",
                    "Check TRANSLATE_MODEL and the endpoint logs, then rerun check_model.py.",
                )
            )
        checks.extend(format_checks)
        return checks
    finally:
        if own_client:
            await client.aclose()


async def check_stt(
    settings: Settings,
    *,
    client: ProviderClient | None = None,
    probe_local: bool = True,
    local_probe: Callable[[Settings], dict] | None = None,
) -> list[Check]:
    checks: list[Check] = []
    if settings.whisper_model:
        info = local_stt.inspect_local_model(settings)
        if not info.get("present"):
            suggestion = info.get("detail") or ""
            if info.get("error_code") == "model_download_disabled":
                suggestion = (
                    "Set WHISPER_MODEL to an existing faster-whisper model folder, or set "
                    "ALLOW_MODEL_DOWNLOAD=true to download it from Hugging Face once. "
                    "check_model.py itself never downloads models."
                )
            elif info.get("source") == "name":
                suggestion = (
                    "Run a generation once with ALLOW_MODEL_DOWNLOAD=true, or pre-download the model "
                    "and point WHISPER_MODEL at the local folder."
                )
            checks.append(
                Check(
                    "STT local model present",
                    FAIL,
                    str(info.get("detail") or "local model not found"),
                    suggestion,
                )
            )
            return checks

        location = info.get("path") or settings.whisper_model
        checks.append(
            Check(
                "STT local model present",
                PASS,
                f"{info.get('detail')}: {location}",
            )
        )
        if not probe_local:
            checks.append(
                Check(
                    "STT local timestamps",
                    WARN,
                    "local timestamp probe skipped (--no-local-probe)",
                    "Rerun check_model.py without --no-local-probe to load the local model and verify segment timestamps.",
                )
            )
            return checks

        probe = local_probe or _default_local_probe
        try:
            result = await asyncio.to_thread(probe, settings)
        except local_stt.LocalModelError as exc:
            checks.append(
                Check(
                    "STT local timestamps",
                    FAIL,
                    f"local transcription probe failed ({exc.code})",
                    exc.message,
                )
            )
            return checks
        except Exception as exc:  # model load/runtime failures: keep details safe
            checks.append(
                Check(
                    "STT local timestamps",
                    FAIL,
                    f"local transcription probe failed ({type(exc).__name__})",
                    "In backend/, install faster-whisper (`uv pip install faster-whisper`), check WHISPER_DEVICE/WHISPER_COMPUTE_TYPE and that WHISPER_MODEL is a complete CTranslate2 model folder.",
                )
            )
            return checks
        checks.extend(_timestamp_checks(result, "STT local"))
        return checks

    if not settings.stt_model:
        return [
            Check(
                "STT model",
                FAIL,
                "Neither WHISPER_MODEL (local) nor STT_MODEL (remote) is set",
                "Set WHISPER_MODEL to a local faster-whisper folder, or set STT_BASE_URL/STT_API_KEY/STT_MODEL for an OpenAI-compatible STT endpoint.",
            )
        ]

    own_client = client is None
    if client is None:
        client = ProviderClient(settings)
    endpoint = redact_text(settings.stt_endpoint)
    model = settings.stt_model
    try:
        probe_checks, models, reachable = await _models_probe(client, "stt", "STT", endpoint)
        checks.extend(probe_checks)
        if not reachable:
            checks.append(
                Check(
                    "STT model present",
                    FAIL,
                    f"could not verify '{model}': endpoint unavailable or rejected",
                    _REMOTE_STT_SUGGESTION,
                )
            )
            checks.append(Check("STT remote timestamps", FAIL, "not checked: endpoint unavailable"))
            return checks

        try:
            result = await client.transcribe("probe.wav", _probe_wav_bytes(), mime="audio/wav")
        except ProviderError as exc:
            if exc.code == "model_not_found":
                checks.append(
                    Check(
                        "STT model present",
                        FAIL,
                        f"endpoint rejected STT_MODEL '{model}' as not found",
                        f"Set STT_MODEL to a speech-to-text model served by {endpoint}, or use WHISPER_MODEL for local faster-whisper.",
                    )
                )
            elif exc.code == "provider_auth":
                checks.append(
                    Check(
                        "STT model present",
                        FAIL,
                        "endpoint rejected the STT credentials",
                        _REMOTE_STT_SUGGESTION,
                    )
                )
            else:
                checks.append(
                    Check(
                        "STT model present",
                        FAIL,
                        f"transcription probe failed ({exc.code})",
                        _REMOTE_STT_SUGGESTION,
                    )
                )
            checks.append(Check("STT remote timestamps", FAIL, "not checked: transcription request failed"))
            return checks

        detail = f"'{model}' responded to a transcription request"
        if models is not None and model not in models:
            detail += " (not listed by /models)"
        checks.append(Check("STT model present", PASS, detail))
        checks.extend(_timestamp_checks(result, "STT remote"))
        return checks
    finally:
        if own_client:
            await client.aclose()


async def run_checks(
    settings: Settings,
    *,
    target_lang: str = "fa",
    batch_sizes: tuple[int, ...] = (1, 5, 20),
    client: ProviderClient | None = None,
    probe_local: bool = True,
    local_probe: Callable[[Settings], dict] | None = None,
) -> Report:
    report = Report()
    report.checks.extend(
        await check_translation(
            settings,
            client=client,
            target_lang=target_lang,
            batch_sizes=batch_sizes,
        )
    )
    report.checks.extend(
        await check_stt(
            settings,
            client=client,
            probe_local=probe_local,
            local_probe=local_probe,
        )
    )
    return report


def report_json(report: Report) -> str:
    return json.dumps(report.to_dict(), ensure_ascii=False, indent=2)
