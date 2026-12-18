@echo off
setlocal
set "ROOT=%~dp0"
set "YTST_PID_FILE=%ROOT%backend\.backend.pid"
if not exist "%ROOT%backend\.venv\Scripts\python.exe" goto use_uv
"%ROOT%backend\.venv\Scripts\python.exe" "%ROOT%scripts\backend_ctl.py" stop
exit /b %ERRORLEVEL%
:use_uv
where uv >nul 2>nul
if errorlevel 1 (
  echo [ytst] uv was not found on PATH; cannot stop the backend safely.
  exit /b 1
)
uv run --project "%ROOT%backend" --no-sync python "%ROOT%scripts\backend_ctl.py" stop
exit /b %ERRORLEVEL%
