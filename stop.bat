@echo off
setlocal

for /f "tokens=5" %%A in ('netstat -ano -p tcp ^| findstr /R /C:":8000 .*LISTENING"') do (
  taskkill /F /PID %%A >nul 2>nul
  if not errorlevel 1 echo [ytst] Stopped process %%A on port 8000.
)

netstat -ano -p tcp | findstr /R /C:":8000 .*LISTENING" >nul
if not errorlevel 1 (
  echo [ytst] Port 8000 is still in use. Run this script as Administrator or stop the process manually.
  exit /b 1
)
echo [ytst] Port 8000 is free.
exit /b 0
