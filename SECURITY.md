# Security Policy

## Reporting a vulnerability

Please report security vulnerabilities privately through **GitHub Security Advisories** (the **Security** tab of this repository → **Report a vulnerability**). Do not open a public issue for a vulnerability.

Never paste API keys, pairing tokens, cookies, browser profiles, `.env` contents, private video URLs, or other secrets into issues, discussions, pull requests, logs, or screenshots. Redact personal paths and secret values before sharing diagnostics.

The backend is a personal-use local service bound to `127.0.0.1:8000` without TLS. Do not expose port 8000 to a network or the internet, and keep `backend/.env`, `backend/.pairing-token`, and any cookie files private.

This is a BETA release; please include the affected version, reproducible steps, and a redacted `Copy diagnostics` report when reporting a security concern.
