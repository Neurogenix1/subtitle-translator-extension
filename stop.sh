#!/usr/bin/env sh
set -eu
PORT=8000

list_pids() {
  if command -v lsof >/dev/null 2>&1; then
    lsof -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null || true
  elif command -v ss >/dev/null 2>&1; then
    ss -ltnp 2>/dev/null | awk -v port=":$PORT" '$4 ~ port "$" { line=$0; while (match(line, /pid=[0-9]+/)) { print substr(line, RSTART+4, RLENGTH-4); line=substr(line, RSTART+RLENGTH) } }' | sort -u || true
  fi
}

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

PIDS="$(list_pids)"
if [ -z "$PIDS" ] && command -v fuser >/dev/null 2>&1; then
  fuser -k -n tcp "$PORT" >/dev/null 2>&1 || true
fi
for pid in $PIDS; do
  [ "$pid" = "$$" ] && continue
  if kill "$pid" 2>/dev/null; then
    echo "[ytst] Stopped process $pid on port $PORT."
  fi
done
if [ -n "$PIDS" ]; then
  sleep 1
fi
REMAINING="$(list_pids)"
for pid in $REMAINING; do
  [ "$pid" = "$$" ] && continue
  if kill -9 "$pid" 2>/dev/null; then
    echo "[ytst] Force-stopped process $pid on port $PORT."
  fi
done
if port_in_use; then
  echo "[ytst] Port $PORT is still in use. Stop the process manually." >&2
  exit 1
fi
echo "[ytst] Port $PORT is free."
exit 0
