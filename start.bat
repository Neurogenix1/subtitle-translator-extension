@echo off
setlocal

where uv >nul 2>nul
if errorlevel 1 (
  echo [ytst] uv was not found on PATH. Install uv first: https://docs.astral.sh/uv/
  exit /b 1
)

netstat -ano -p tcp | findstr /R /C:":8000 .*LISTENING" >nul
if not errorlevel 1 (
  echo [ytst] Port 8000 is already in use. The backend may already be running, or another app is using it.
  echo [ytst] Run stop.bat first if you want to restart it.
  echo [ytst] Press any key to close this window.
  pause >nul
  exit /b 1
)

cd /d "%~dp0backend"
uv run python -m app.pairing
if errorlevel 1 (
  echo [ytst] Could not prepare the pairing token file.
  echo [ytst] Press any key to close this window.
  pause >nul
  exit /b 1
)
echo [ytst] Starting backend on http://127.0.0.1:8000 ...
uv run uvicorn app.main:app --host 127.0.0.1 --port 8000
set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" (
  echo [ytst] Backend exited with code %EXIT_CODE%.
  pause >nul
)
exit /b %EXIT_CODE%
