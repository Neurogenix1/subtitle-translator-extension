#!/usr/bin/env sh
set -eu
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
YTST_PID_FILE="$ROOT/backend/.backend.pid"
export YTST_PID_FILE
if [ -x "$ROOT/backend/.venv/bin/python" ]; then
  exec "$ROOT/backend/.venv/bin/python" "$ROOT/scripts/backend_ctl.py" stop
fi
if ! command -v uv >/dev/null 2>&1; then
  echo "[ytst] uv was not found on PATH; cannot stop the backend safely." >&2
  exit 1
fi
exec uv run --project "$ROOT/backend" --no-sync python "$ROOT/scripts/backend_ctl.py" stop
