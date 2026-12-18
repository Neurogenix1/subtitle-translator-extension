#!/usr/bin/env python3
"""Start and safely stop the local backend with a verified PID file.

The PID file lives at ``backend/.backend.pid`` (gitignored). ``stop`` only
terminates the process whose PID matches the file AND whose command line is
the expected uvicorn command for ``app.main:app`` on 127.0.0.1:8000. If port
8000 is held by another process, nothing is killed.
"""

from __future__ import annotations

import os
import re
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path
from typing import Callable, Iterable, TextIO

REPO_ROOT = Path(__file__).resolve().parent.parent
BACKEND_DIR = REPO_ROOT / "backend"
DEFAULT_PID_FILE = BACKEND_DIR / ".backend.pid"
HOST = "127.0.0.1"
PORT = 8000
APP_TARGET = "app.main:app"

_PID_RE = re.compile(r"^[1-9][0-9]{0,9}$")
_HOST_RE = re.compile(r"(?:^|\s)--host(?:=|\s+)[\"']?127\.0\.0\.1[\"']?(?=\s|$)")
_PORT_RE = re.compile(r"(?:^|\s)--port(?:=|\s+)[\"']?8000[\"']?(?=\s|$)")


def pid_file_path() -> Path:
    override = os.environ.get("YTST_PID_FILE", "").strip()
    return Path(override) if override else DEFAULT_PID_FILE


def backend_command(python: str | None = None) -> list[str]:
    return [
        python or sys.executable,
        "-m",
        "uvicorn",
        APP_TARGET,
        "--host",
        HOST,
        "--port",
        str(PORT),
    ]


def command_line_matches(command_line: object) -> bool:
    """True only for the backend uvicorn command line (or its uv wrapper)."""
    text = str(command_line or "").strip()
    if not text:
        return False
    lower = text.lower()
    if "uvicorn" not in lower or APP_TARGET not in lower:
        return False
    return bool(_HOST_RE.search(lower) and _PORT_RE.search(lower))


def parse_pid(text: object) -> int | None:
    raw = str(text or "").strip()
    if not _PID_RE.fullmatch(raw):
        return None
    return int(raw)


def read_pid_file(path: Path | None = None) -> int | None:
    target = path or pid_file_path()
    try:
        return parse_pid(target.read_text(encoding="ascii", errors="ignore"))
    except OSError:
        return None


def write_pid_file(pid: int, path: Path | None = None) -> None:
    target = path or pid_file_path()
    target.parent.mkdir(parents=True, exist_ok=True)
    temp = target.with_name(f"{target.name}.{os.getpid()}.tmp")
    temp.write_text(f"{int(pid)}\n", encoding="ascii")
    os.replace(temp, target)


def remove_pid_file(expected_pid: int | None = None, path: Path | None = None) -> None:
    target = path or pid_file_path()
    try:
        if expected_pid is not None and read_pid_file(target) != expected_pid:
            return
        target.unlink()
    except OSError:
        pass


def get_command_line(pid: int) -> str | None:
    """Return the process command line without raising if the PID is gone."""
    pid = int(pid)
    if os.name == "nt":
        powershell = shutil.which("powershell") or shutil.which("pwsh")
        if not powershell:
            return None
        script = (
            f"$p = Get-CimInstance Win32_Process -Filter 'ProcessId={pid}'; "
            "if ($p) { $p.CommandLine }"
        )
        try:
            result = subprocess.run(
                [powershell, "-NoProfile", "-NonInteractive", "-Command", script],
                capture_output=True,
                text=True,
                errors="replace",
                timeout=8,
            )
        except (OSError, subprocess.SubprocessError):
            return None
        line = (result.stdout or "").strip()
        return line or None

    proc_cmdline = Path(f"/proc/{pid}/cmdline")
    try:
        raw = proc_cmdline.read_bytes()
    except OSError:
        raw = b""
    if raw:
        parts = [part for part in raw.decode("utf-8", "replace").split("\x00") if part]
        return " ".join(parts).strip() or None
    if Path("/proc").is_dir():
        return None
    ps = shutil.which("ps")
    if not ps:
        return None
    try:
        result = subprocess.run(
            [ps, "-p", str(pid), "-o", "command="],
            capture_output=True,
            text=True,
            errors="replace",
            timeout=5,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    line = (result.stdout or "").strip()
    return line or None


def list_listening_pids(port: int = PORT) -> set[int] | None:
    """Return PIDs listening on ``port``; None means detection is unavailable."""
    if os.name == "nt":
        netstat = shutil.which("netstat")
        if not netstat:
            return None
        try:
            result = subprocess.run(
                [netstat, "-ano", "-p", "tcp"],
                capture_output=True,
                text=True,
                errors="replace",
                timeout=8,
            )
        except (OSError, subprocess.SubprocessError):
            return None
        pids: set[int] = set()
        for line in (result.stdout or "").splitlines():
            parts = line.split()
            if len(parts) < 5 or parts[0].upper() != "TCP":
                continue
            if not parts[3].upper().startswith("LISTEN"):
                continue
            if not re.search(rf":{int(port)}$", parts[1]):
                continue
            try:
                pids.add(int(parts[4]))
            except ValueError:
                continue
        return pids

    lsof = shutil.which("lsof")
    if lsof:
        try:
            result = subprocess.run(
                [lsof, "-nP", f"-iTCP:{int(port)}", "-sTCP:LISTEN", "-t"],
                capture_output=True,
                text=True,
                errors="replace",
                timeout=8,
            )
        except (OSError, subprocess.SubprocessError):
            return None
        if result.returncode in (0, 1):
            pids = set()
            for token in (result.stdout or "").split():
                try:
                    pids.add(int(token))
                except ValueError:
                    continue
            return pids

    ss = shutil.which("ss")
    if ss:
        try:
            result = subprocess.run(
                [ss, "-ltnp"],
                capture_output=True,
                text=True,
                errors="replace",
                timeout=8,
            )
        except (OSError, subprocess.SubprocessError):
            return None
        pids = set()
        needle = f":{int(port)}"
        for line in (result.stdout or "").splitlines():
            parts = line.split()
            if len(parts) < 4:
                continue
            if not parts[3].endswith(needle):
                continue
            for match in re.finditer(r"pid=(\d+)", line):
                pids.add(int(match.group(1)))
        return pids
    return None


def _pid_alive(pid: int) -> bool:
    if os.name == "nt":
        return command_line_matches(get_command_line(pid))
    try:
        os.kill(int(pid), 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    stat = Path(f"/proc/{int(pid)}/stat")
    try:
        fields = stat.read_text(encoding="utf-8", errors="ignore").split()
        if len(fields) >= 3 and fields[2] == "Z":
            return False
    except OSError:
        pass
    return True


def _descendant_pids(pid: int) -> list[int]:
    if os.name == "nt":
        return []
    ps = shutil.which("ps")
    if not ps:
        return []
    try:
        result = subprocess.run(
            [ps, "-eo", "pid=,ppid="],
            capture_output=True,
            text=True,
            errors="replace",
            timeout=5,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    children: dict[int, list[int]] = {}
    for line in (result.stdout or "").splitlines():
        parts = line.split()
        if len(parts) != 2:
            continue
        try:
            child, parent = int(parts[0]), int(parts[1])
        except ValueError:
            continue
        children.setdefault(parent, []).append(child)
    found: list[int] = []
    stack = list(children.get(int(pid), []))
    seen: set[int] = set()
    while stack:
        child = stack.pop()
        if child in seen:
            continue
        seen.add(child)
        found.append(child)
        stack.extend(children.get(child, []))
    return found


def terminate_process_tree(pid: int) -> bool:
    """Terminate only the already-verified backend PID and its descendants."""
    pid = int(pid)
    if os.name == "nt":
        taskkill = shutil.which("taskkill")
        if not taskkill:
            return False
        try:
            subprocess.run(
                [taskkill, "/PID", str(pid), "/T", "/F"],
                capture_output=True,
                text=True,
                errors="replace",
                timeout=15,
            )
        except (OSError, subprocess.SubprocessError):
            return False
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            if not _pid_alive(pid):
                return True
            time.sleep(0.1)
        return not _pid_alive(pid)

    descendants = _descendant_pids(pid)
    targets = [pid] + descendants
    for target in targets:
        try:
            os.kill(target, signal.SIGTERM)
        except OSError:
            pass
    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline:
        if not any(_pid_alive(target) for target in targets):
            return True
        time.sleep(0.1)
    for target in targets:
        if _pid_alive(target):
            try:
                os.kill(target, signal.SIGKILL)
            except OSError:
                pass
    time.sleep(0.2)
    return not any(_pid_alive(target) for target in targets)


def _print_listener_message(port: int, listeners: Iterable[int], out: TextIO) -> None:
    pids = ", ".join(str(pid) for pid in sorted(set(listeners)))
    print(
        f"[ytst] Port {port} is held by another process (PID {pids}); not stopping it.",
        file=out,
    )


def stop_backend(
    out: TextIO | None = None,
    *,
    command_lookup: Callable[[int], str | None] | None = None,
) -> int:
    out = out or sys.stdout
    if command_lookup is None:
        command_lookup = get_command_line
    port = PORT
    listeners = list_listening_pids(port)
    pid = read_pid_file()
    if pid is None:
        if listeners:
            _print_listener_message(port, listeners, out)
            return 1
        if pid_file_path().exists():
            print("[ytst] PID file is invalid; nothing stopped.", file=out)
            return 1
        print("[ytst] Backend is not running (no PID file).", file=out)
        return 0

    cmd = command_lookup(pid)
    if not cmd or not command_line_matches(cmd):
        foreign = sorted(listener for listener in (listeners or set()) if listener != pid)
        if foreign:
            _print_listener_message(port, foreign, out)
        else:
            print(
                f"[ytst] PID file points to PID {pid}, but its command line does not "
                "match the subtitle backend; nothing stopped.",
                file=out,
            )
        return 1

    foreign = sorted(listener for listener in (listeners or set()) if listener != pid)
    if foreign:
        _print_listener_message(port, foreign, out)
        return 1

    if not terminate_process_tree(pid):
        print(f"[ytst] Could not stop backend process {pid}.", file=out)
        return 1
    remove_pid_file(pid)

    remaining = list_listening_pids(port)
    if remaining:
        _print_listener_message(port, remaining, out)
        return 1
    print(f"[ytst] Stopped backend process {pid}.", file=out)
    return 0


def start_backend(out: TextIO | None = None) -> int:
    out = out or sys.stdout
    listeners = list_listening_pids(PORT)
    if listeners:
        pids = ", ".join(str(pid) for pid in sorted(listeners))
        print(
            f"[ytst] Port {PORT} is already in use by PID {pids}; not starting a second backend.",
            file=sys.stderr,
        )
        return 1
    stale = read_pid_file()
    if stale is not None:
        if command_line_matches(get_command_line(stale)):
            print(
                f"[ytst] Backend PID {stale} is already running; not starting another.",
                file=sys.stderr,
            )
            return 1
        remove_pid_file(stale)

    print(f"[ytst] Starting backend on http://{HOST}:{PORT} ...", file=out, flush=True)
    try:
        proc = subprocess.Popen(backend_command(), cwd=str(BACKEND_DIR))
    except OSError as exc:
        print(f"[ytst] Could not start backend: {exc}", file=sys.stderr)
        return 1
    write_pid_file(proc.pid)
    try:
        while True:
            try:
                returncode = proc.wait()
                break
            except KeyboardInterrupt:
                try:
                    returncode = proc.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    terminate_process_tree(proc.pid)
                    returncode = 130
                break
    finally:
        remove_pid_file(proc.pid)
    return int(returncode)


def main(argv: list[str] | None = None) -> int:
    import argparse

    parser = argparse.ArgumentParser(description="Manage the local subtitle backend safely.")
    parser.add_argument("action", choices=("start", "stop"))
    args = parser.parse_args(argv)
    if args.action == "start":
        return start_backend()
    return stop_backend()


if __name__ == "__main__":
    raise SystemExit(main())
