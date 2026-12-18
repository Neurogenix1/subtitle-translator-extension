"""Security Stage 3 tests: repository hygiene, cookie warnings and pre-commit guard."""

from __future__ import annotations

import logging
import subprocess
from dataclasses import replace
from pathlib import Path

from fastapi.testclient import TestClient

import app.main as main
import app.security as security

REPO = Path(__file__).resolve().parents[2]

REQUIRED_IGNORED = [
    ".env",
    ".env.local",
    ".env.bak-opencode",
    "backend/.env",
    "backend/.env.production",
    "cookies.txt",
    "backend/cookies.txt",
    "cookies-export.txt",
    "session.cookies",
    "session.cookies.txt",
    "cookies.sqlite",
    ".pairing-token",
    "backend/.pairing-token",
    "backend/.backend.pid",
    "server.pem",
    "server.key",
    "bundle.p12",
    "cert.pfx",
    "keystore.jks",
    ".netrc",
    ".npmrc",
    ".pypirc",
    ".aws/credentials",
    ".ssh/id_rsa",
    "backend/.env.backup",
    "config.bak",
    "config.bak-2026",
    "notes.orig",
    "old.old",
    "backend/cache/entry.json",
    "backend/tmp/upload.bin",
    "logs/app.log",
    "server.log",
    ".venv/bin/python",
    "backend/.venv/bin/python",
    "app/__pycache__/main.pyc",
    "backend/.pytest_cache/README.md",
    ".mypy_cache/cache.json",
    ".ruff_cache/content",
    ".tox/env",
    ".nox/env",
    ".coverage",
    "coverage.xml",
    "htmlcov/index.html",
    "dist/app.js",
    "build/output.js",
    "node_modules/pkg/index.js",
    "coverage/index.html",
    "test-profile/Preferences",
    "profiles/Default/Preferences",
    "user-data-1/Default/Preferences",
    "chrome-user-data/Default/Preferences",
    "browser-data/Default/Preferences",
    "User Data/Default/Preferences",
    "custom-profiles/Default/Preferences",
    ".puppeteer-cache/Default/Preferences",
    ".playwright/Default/Preferences",
    "playwright-report/index.html",
    "test-results/result.json",
]


def test_gitignore_covers_secrets_cookies_tokens_keys_backups_caches_and_profiles():
    trackable = [
        ".env.example",
        "README.md",
        ".gitignore",
        ".gitleaks.toml",
        ".pre-commit-config.yaml",
        "backend/.env.example",
        "docs/USAGE.md",
        "README.fa.md",
        "extension/manifest.json",
        "backend/tests/test_stage3_security.py",
    ]
    payload = b"\0".join(path.encode("utf-8") for path in REQUIRED_IGNORED + trackable) + b"\0"
    result = subprocess.run(
        ["git", "check-ignore", "-z", "--no-index", "--stdin"],
        cwd=REPO,
        input=payload,
        capture_output=True,
    )
    assert result.returncode == 0, result.stderr.decode("utf-8", "replace")
    ignored = {part.decode("utf-8") for part in result.stdout.split(b"\0") if part}
    for path in REQUIRED_IGNORED:
        assert path in ignored, f"path should be gitignored: {path}"
    for path in trackable:
        assert path not in ignored, f"path must remain trackable: {path}"


def test_cookie_warnings_cover_configured_missing_default_and_browser(settings, tmp_path):
    base = replace(settings, ytdlp_cookie_file=None, ytdlp_cookies_from_browser=None)
    absent = tmp_path / "absent-cookies.txt"

    assert security.cookie_safety_warnings(base, default_cookie_file=absent) == []

    configured = tmp_path / "configured-cookies.txt"
    configured.write_text("# Netscape HTTP Cookie File\nSID=fixture\n", encoding="utf-8")
    with_file = replace(base, ytdlp_cookie_file=str(configured))
    warnings = security.cookie_safety_warnings(with_file, default_cookie_file=absent)
    assert len(warnings) == 1
    assert "YTDLP_COOKIE_FILE is configured and the cookie file exists" in warnings[0]
    assert "never commit" in warnings[0]
    assert str(configured) not in warnings[0]

    missing = replace(base, ytdlp_cookie_file=str(tmp_path / "missing-cookies.txt"))
    warnings = security.cookie_safety_warnings(missing, default_cookie_file=absent)
    assert len(warnings) == 1
    assert "cookie file was not found" in warnings[0]

    default_file = tmp_path / "cookies.txt"
    default_file.write_text("SID=fixture\n", encoding="utf-8")
    warnings = security.cookie_safety_warnings(base, default_cookie_file=default_file)
    assert len(warnings) == 1
    assert "backend/cookies.txt exists on disk" in warnings[0]
    assert "not used" in warnings[0]

    with_browser = replace(base, ytdlp_cookies_from_browser="chrome:Profile 1")
    warnings = security.cookie_safety_warnings(with_browser, default_cookie_file=absent)
    assert len(warnings) == 1
    assert "YTDLP_COOKIES_FROM_BROWSER is set" in warnings[0]
    assert "Profile 1" not in warnings[0]
    assert "secondary YouTube account" in warnings[0]

    both = replace(with_file, ytdlp_cookies_from_browser="chrome:Profile 1")
    warnings = security.cookie_safety_warnings(both, default_cookie_file=absent)
    assert len(warnings) == 2
    assert "ignored because YTDLP_COOKIE_FILE takes precedence" in warnings[1]
    assert "Profile 1" not in warnings[1]


def test_startup_logs_cookie_warning_without_leaking_cookie_contents(settings, tmp_path, caplog):
    cookie_path = tmp_path / "cookies.txt"
    body = "SID=fixture; HSID=fixture"
    cookie_path.write_text(f"# Netscape HTTP Cookie File\n{body}\n", encoding="utf-8")
    configured = replace(
        settings,
        ytdlp_cookie_file=str(cookie_path),
        ytdlp_cookies_from_browser="firefox:Profile 1",
    )
    app = main.create_app(configured)
    caplog.set_level(logging.WARNING, logger="ytst.api")
    with TestClient(app):
        pass

    text = caplog.text
    assert "Cookie safety: YTDLP_COOKIE_FILE is configured and the cookie file exists" in text
    assert "Cookie safety: YTDLP_COOKIES_FROM_BROWSER is set but ignored" in text
    assert body not in text
    assert str(cookie_path) not in text
    assert "Profile 1" not in text


def test_pre_commit_config_runs_gitleaks_on_staged_changes():
    pre_commit = (REPO / ".pre-commit-config.yaml").read_text(encoding="utf-8")
    assert "id: gitleaks" in pre_commit
    assert "entry: gitleaks git --pre-commit --staged --redact" in pre_commit
    assert "language: system" in pre_commit
    assert "pass_filenames: false" in pre_commit

    gitleaks_config = (REPO / ".gitleaks.toml").read_text(encoding="utf-8")
    assert "useDefault = true" in gitleaks_config
    assert "backend/tests/test_security" in gitleaks_config
    assert "extension/tests/error-handling" in gitleaks_config
    assert "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA" in gitleaks_config
