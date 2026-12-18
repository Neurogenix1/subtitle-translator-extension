#!/usr/bin/env sh
set -eu
PORT=8000
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
YTST_PID_FILE="$ROOT/backend/.backend.pid"
export YTST_PID_FILE

if ! command -v uv >/dev/null 2>&1; then
  echo "[ytst] uv was not found on PATH. Install uv first: https://docs.astral.sh/uv/" >&2
  exit 1
fi

port_in_use() {
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1
  elif command -v ss >/dev/null 2>&1; then
    ss -ltn 2>/dev/null | awk -v port=":$PORT" '$4 ~ port "$" { found=1 } END { exit found ? 0 : 1 }'
  elif command -v netstat >/dev/null 2>&1; then
    netstat -an 2>/dev/null | awk -v port="$PORT" '$0 ~ ("[:.]" port "[[:space:]].*LISTEN") { found=1 } END { exit found ? 0 : 1 }'
  else
    return 1
  fi
}

if port_in_use; then
  echo "[ytst] Port $PORT is already in use. The backend may already be running, or another app is using it." >&2
  echo "[ytst] Run ./stop.sh first if you want to restart it." >&2
  exit 1
fi

cd "$ROOT/backend"
if ! uv run python -m app.pairing; then
  echo "[ytst] Could not prepare the pairing token file." >&2
  exit 1
fi
echo "[ytst] Starting backend on http://127.0.0.1:$PORT ..."
exec uv run python "$ROOT/scripts/backend_ctl.py" start
