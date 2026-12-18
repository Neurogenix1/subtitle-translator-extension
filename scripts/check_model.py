#!/usr/bin/env python3
"""Root launcher for backend/scripts/check_model.py.

Usage from the repository root:
    uv run --project backend python scripts/check_model.py
"""

from __future__ import annotations

import runpy
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BACKEND_DIR = ROOT / "backend"
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

if __name__ == "__main__":
    runpy.run_path(str(BACKEND_DIR / "scripts" / "check_model.py"), run_name="__main__")
