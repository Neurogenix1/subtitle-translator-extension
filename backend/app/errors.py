"""Central error catalogue access shared with the extension.

The single source of truth is ``extension/error-catalogue.json``. Backend errors
use its canonical codes/messages (English) and the extension localizes the same
entries for its UI. The API contract remains ``{detail: {code, message}}``.
"""

from __future__ import annotations

import json
from functools import lru_cache
from pathlib import Path

CATALOGUE_PATH = Path(__file__).resolve().parents[2] / "extension" / "error-catalogue.json"


@lru_cache(maxsize=1)
def load_catalogue() -> dict:
    with CATALOGUE_PATH.open("r", encoding="utf-8") as handle:
        data = json.load(handle)
    if not isinstance(data, dict) or not isinstance(data.get("entries"), dict):
        raise RuntimeError("Invalid error catalogue")
    return data


def normalize_code(code: str | None, default: str = "internal_error") -> str:
    raw = str(code or "").strip()
    if not raw:
        return default
    aliases = load_catalogue().get("aliases") or {}
    return str(aliases.get(raw, raw))


def entry(code: str | None, variant: str | None = None) -> dict:
    catalogue = load_catalogue()
    canonical = normalize_code(code, "unknown_error")
    entries = catalogue.get("entries") or {}
    item = entries.get(canonical) or entries.get("unknown_error") or {}
    if variant and isinstance(item.get("variants"), dict):
        variant_entry = item["variants"].get(variant)
        if isinstance(variant_entry, dict):
            merged = dict(item)
            merged.update(variant_entry)
            return merged
    return item


def message(code: str | None, lang: str = "en", variant: str | None = None) -> str:
    item = entry(code, variant)
    texts = item.get("message") or {}
    return str(texts.get(lang) or texts.get("en") or "Unexpected error.")


def action(code: str | None, lang: str = "en", variant: str | None = None) -> str:
    item = entry(code, variant)
    texts = item.get("action") or {}
    return str(texts.get(lang) or texts.get("en") or "")


def warning_message(code: str | None, lang: str = "en") -> str:
    item = entry(code)
    texts = item.get("warning") or item.get("message") or {}
    return str(texts.get(lang) or texts.get("en") or "Warning.")


def warning_payload(code: str, *, cue_ids: list[int] | None = None) -> dict:
    payload: dict = {"code": normalize_code(code), "message": warning_message(code, "en")}
    if cue_ids:
        payload["cue_ids"] = list(cue_ids)
    return payload
