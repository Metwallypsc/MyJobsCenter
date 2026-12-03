@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed or not in PATH.
  pause
  exit /b 1
)
if not exist ".env" (
  echo First-time setup: copy .env.example to .env and add your RapidAPI key.
  echo The app will open, but pulling jobs needs RAPIDAPI_KEY.
)
if not exist "node_modules" (
  echo Dependencies are missing. Run: npm install
  pause
  exit /b 1
)
node server.js --open
pause
