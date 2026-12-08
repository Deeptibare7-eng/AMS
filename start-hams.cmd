@echo off
rem Starts IT-HAMS on http://localhost:3002 on its own, outside the Claude app.
rem Double-click this file (or run it in a terminal). Keep the window open: the app runs
rem until you close the window or press Ctrl+C. Add --no-browser to skip opening the browser.
title IT-HAMS (localhost:3002) - close this window to stop
cd /d "%~dp0"

set "PGCTL=C:\Program Files\PostgreSQL\16\bin\pg_ctl.exe"

rem 1. The private database on port 5433 (not running after a reboot).
"%PGCTL%" -D local-postgres\data status >nul 2>&1
if errorlevel 1 (
  echo Starting the database on port 5433...
  "%PGCTL%" -D local-postgres\data -l local-postgres\postgres.log -o "-p 5433 -c listen_addresses=localhost" -w start >nul
  if errorlevel 1 (
    echo The database did not start. See local-postgres\postgres.log
    pause
    exit /b 1
  )
)
echo Database is running on port 5433.

rem 2. The app, unless something already listens on port 3002.
netstat -ano | findstr /r /c:":3002 .*LISTENING" >nul
if not errorlevel 1 (
  echo IT-HAMS is already running on http://localhost:3002
  if /i not "%~1"=="--no-browser" start "" http://localhost:3002
  pause
  exit /b 0
)

rem 3. Trust the Windows certificate store, so calls to Claude work behind the company network,
rem    which re-signs HTTPS traffic with its own certificate (Node otherwise reports
rem    SELF_SIGNED_CERT_IN_CHAIN and the app shows "Could not reach Claude (network)").
set "NODE_USE_SYSTEM_CA=1"

echo Starting IT-HAMS on http://localhost:3002 ...
if /i not "%~1"=="--no-browser" start "" /min cmd /c "timeout /t 5 /nobreak >nul & start "" http://localhost:3002"
node src\server.js
echo.
echo IT-HAMS stopped.
pause
