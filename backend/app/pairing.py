"""CLI used by start.bat/start.sh to create the pairing token and print it once.

Run from backend/ with: uv run python -m app.pairing
The token is never written to logs; it is only printed here for the user to
paste into the extension popup's Backend pairing field.
"""

from __future__ import annotations

import sys

from .config import load_settings
from .security import load_or_create_pairing_token


def main() -> int:
    try:
        settings = load_settings()
        token = load_or_create_pairing_token(settings.pairing_token_file)
    except Exception:
        print("[ytst] Could not load or create the pairing token file.", file=sys.stderr)
        return 1
    print(f"[ytst] Pairing token (paste into the extension popup once): {token}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
