#!/usr/bin/env python3
"""Check the configured translation and STT backends without downloading models.

Run from backend/:  uv run python scripts/check_model.py
Exit code: 0 for pass/warn, 1 for fail. Prints a short pass/warn/fail report
with fix suggestions. Use --json for machine-readable output (useful in a
Model report issue).
"""

from __future__ import annotations

import argparse
import asyncio
import sys
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.config import load_settings  # noqa: E402
from app.model_check import report_json, run_checks  # noqa: E402


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Verify the configured translation and speech-to-text backends without downloading models."
    )
    parser.add_argument("--target-lang", default="fa", help="Target language code used for format checks (default: fa)")
    parser.add_argument("--no-local-probe", action="store_true", help="Skip loading a present local faster-whisper model for the timestamp probe")
    parser.add_argument("--json", action="store_true", help="Print the report as JSON")
    parser.add_argument("--env-file", type=Path, default=None, help="Optional .env path (default: backend/.env)")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    settings = load_settings(args.env_file) if args.env_file else load_settings()
    report = asyncio.run(
        run_checks(
            settings,
            target_lang=args.target_lang,
            probe_local=not args.no_local_probe,
        )
    )
    print(report_json(report) if args.json else report.render())
    return 1 if report.status == "fail" else 0


if __name__ == "__main__":
    raise SystemExit(main())
