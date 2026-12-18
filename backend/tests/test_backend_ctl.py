"""Tests for the PID-verified start/stop helper (no real backend is launched)."""

from __future__ import annotations

import importlib.util
import io
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]
HELPER = REPO / "scripts" / "backend_ctl.py"


def _load_helper():
    spec = importlib.util.spec_from_file_location("ytst_backend_ctl_test", HELPER)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


backend_ctl = _load_helper()


@pytest.mark.parametrize("text", ["", "abc", "0", "-1", "12 34", "12345678901", "009", "1\n2"])
def test_parse_pid_rejects_invalid_values(text):
    assert backend_ctl.parse_pid(text) is None


def test_parse_pid_accepts_positive_integer_and_whitespace():
    assert backend_ctl.parse_pid(" 1234\n") == 1234
    assert backend_ctl.parse_pid(42) == 42


@pytest.mark.parametrize(
    "command",
    [
        "C:\\backend\\.venv\\Scripts\\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8000",
        "python -m uvicorn app.main:app --host 127.0.0.1 --port 8000 --log-level info",
        'uv run uvicorn "app.main:app" --host="127.0.0.1" --port=8000',
        "/opt/backend/.venv/bin/python -m uvicorn app.main:app --host 127.0.0.1 --port 8000",
    ],
)
def test_command_line_matches_real_backend_commands(command):
    assert backend_ctl.command_line_matches(command) is True


@pytest.mark.parametrize(
    "command",
    [
        "",
        None,
        "python unrelated.py",
        "python -m uvicorn app.main:app --host 0.0.0.0 --port 8000",
        "python -m uvicorn app.main:app --host 127.0.0.1 --port 8001",
        "python -m uvicorn other.app:app --host 127.0.0.1 --port 8000",
        "uvicorn app.main:app --host 127.0.0.1",
    ],
)
def test_command_line_matches_rejects_other_processes(command):
    assert backend_ctl.command_line_matches(command) is False


def test_backend_command_targets_loopback_only():
    cmd = backend_ctl.backend_command("python.exe")
    assert cmd == [
        "python.exe",
        "-m",
        "uvicorn",
        "app.main:app",
        "--host",
        "127.0.0.1",
        "--port",
        "8000",
    ]


def test_pid_file_round_trip_and_conditional_removal(tmp_path):
    pid_file = tmp_path / ".backend.pid"
    backend_ctl.write_pid_file(4321, pid_file)
    assert pid_file.read_text(encoding="ascii") == "4321\n"
    assert backend_ctl.read_pid_file(pid_file) == 4321

    backend_ctl.remove_pid_file(9999, pid_file)
    assert pid_file.exists()
    backend_ctl.remove_pid_file(4321, pid_file)
    assert not pid_file.exists()
    backend_ctl.remove_pid_file(4321, pid_file)
    assert backend_ctl.read_pid_file(pid_file) is None


def test_stop_no_pid_file_and_no_listener(monkeypatch, tmp_path, capsys):
    pid_file = tmp_path / ".backend.pid"
    monkeypatch.setattr(backend_ctl, "pid_file_path", lambda: pid_file)
    monkeypatch.setattr(backend_ctl, "list_listening_pids", lambda port: set())
    out = io.StringIO()
    assert backend_ctl.stop_backend(out) == 0
    assert "not running" in out.getvalue()


def test_stop_refuses_when_port_held_without_pid_file(monkeypatch, tmp_path):
    pid_file = tmp_path / ".backend.pid"
    monkeypatch.setattr(backend_ctl, "pid_file_path", lambda: pid_file)
    monkeypatch.setattr(backend_ctl, "list_listening_pids", lambda port: {777})
    monkeypatch.setattr(
        backend_ctl,
        "terminate_process_tree",
        lambda pid: (_ for _ in ()).throw(AssertionError("must not terminate")),
    )
    out = io.StringIO()
    assert backend_ctl.stop_backend(out) == 1
    assert "PID 777" in out.getvalue()
    assert "not stopping" in out.getvalue()


def test_stop_refuses_pid_with_mismatched_command_line(monkeypatch, tmp_path):
    pid_file = tmp_path / ".backend.pid"
    backend_ctl.write_pid_file(1234, pid_file)
    monkeypatch.setattr(backend_ctl, "pid_file_path", lambda: pid_file)
    monkeypatch.setattr(backend_ctl, "list_listening_pids", lambda port: {1234})
    monkeypatch.setattr(backend_ctl, "get_command_line", lambda pid: "python unrelated.py")
    monkeypatch.setattr(
        backend_ctl,
        "terminate_process_tree",
        lambda pid: (_ for _ in ()).throw(AssertionError("must not terminate")),
    )
    out = io.StringIO()
    assert backend_ctl.stop_backend(out) == 1
    assert "does not match" in out.getvalue()
    assert "nothing stopped" in out.getvalue()
    assert pid_file.exists()


def test_stop_refuses_when_port_has_foreign_listener(monkeypatch, tmp_path):
    pid_file = tmp_path / ".backend.pid"
    backend_ctl.write_pid_file(1234, pid_file)
    monkeypatch.setattr(backend_ctl, "pid_file_path", lambda: pid_file)
    monkeypatch.setattr(backend_ctl, "list_listening_pids", lambda port: {1234, 999})
    monkeypatch.setattr(
        backend_ctl,
        "get_command_line",
        lambda pid: "python -m uvicorn app.main:app --host 127.0.0.1 --port 8000",
    )
    monkeypatch.setattr(
        backend_ctl,
        "terminate_process_tree",
        lambda pid: (_ for _ in ()).throw(AssertionError("must not terminate")),
    )
    out = io.StringIO()
    assert backend_ctl.stop_backend(out) == 1
    assert "PID 999" in out.getvalue()
    assert "not stopping" in out.getvalue()
    assert pid_file.exists()


def test_stop_terminates_only_verified_pid(monkeypatch, tmp_path):
    pid_file = tmp_path / ".backend.pid"
    backend_ctl.write_pid_file(1234, pid_file)
    state = {"stopped": False, "killed": []}

    monkeypatch.setattr(backend_ctl, "pid_file_path", lambda: pid_file)
    monkeypatch.setattr(
        backend_ctl,
        "list_listening_pids",
        lambda port: set() if state["stopped"] else {1234},
    )
    monkeypatch.setattr(
        backend_ctl,
        "get_command_line",
        lambda pid: "python -m uvicorn app.main:app --host 127.0.0.1 --port 8000",
    )

    def fake_terminate(pid):
        state["killed"].append(pid)
        state["stopped"] = True
        return True

    monkeypatch.setattr(backend_ctl, "terminate_process_tree", fake_terminate)
    out = io.StringIO()
    assert backend_ctl.stop_backend(out) == 0
    assert state["killed"] == [1234]
    assert "Stopped backend process 1234" in out.getvalue()
    assert not pid_file.exists()


def test_stop_uses_current_command_lookup_by_default(monkeypatch, tmp_path):
    """The default lookup is resolved at call time (testable without binding)."""
    pid_file = tmp_path / ".backend.pid"
    backend_ctl.write_pid_file(1234, pid_file)
    monkeypatch.setattr(backend_ctl, "pid_file_path", lambda: pid_file)
    monkeypatch.setattr(backend_ctl, "list_listening_pids", lambda port: {1234})
    monkeypatch.setattr(
        backend_ctl,
        "get_command_line",
        lambda pid: "python -m uvicorn app.main:app --host 127.0.0.1 --port 8000",
    )
    monkeypatch.setattr(backend_ctl, "terminate_process_tree", lambda pid: False)
    out = io.StringIO()
    assert backend_ctl.stop_backend(out) == 1
    assert "Could not stop backend process 1234" in out.getvalue()


def test_stop_reports_failure_to_terminate(monkeypatch, tmp_path):
    pid_file = tmp_path / ".backend.pid"
    backend_ctl.write_pid_file(1234, pid_file)
    monkeypatch.setattr(backend_ctl, "pid_file_path", lambda: pid_file)
    monkeypatch.setattr(backend_ctl, "list_listening_pids", lambda port: {1234})
    monkeypatch.setattr(
        backend_ctl,
        "get_command_line",
        lambda pid: "python -m uvicorn app.main:app --host 127.0.0.1 --port 8000",
    )
    monkeypatch.setattr(backend_ctl, "terminate_process_tree", lambda pid: False)
    out = io.StringIO()
    assert backend_ctl.stop_backend(out) == 1
    assert "Could not stop backend process 1234" in out.getvalue()
    assert pid_file.exists()


def test_start_refuses_when_port_is_already_in_use(monkeypatch, tmp_path, capsys):
    monkeypatch.setattr(backend_ctl, "pid_file_path", lambda: tmp_path / ".backend.pid")
    monkeypatch.setattr(backend_ctl, "list_listening_pids", lambda port: {555})
    monkeypatch.setattr(
        backend_ctl.subprocess,
        "Popen",
        lambda *args, **kwargs: (_ for _ in ()).throw(AssertionError("must not spawn")),
    )
    out = io.StringIO()
    assert backend_ctl.start_backend(out) == 1
    assert out.getvalue() == ""
    assert "already in use by PID 555" in capsys.readouterr().err


def test_main_requires_action(monkeypatch):
    monkeypatch.setattr(sys, "argv", ["backend_ctl.py"])
    with pytest.raises(SystemExit):
        backend_ctl.main([])
