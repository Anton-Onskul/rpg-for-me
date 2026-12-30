@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Install Node.js 22 LTS or newer from https://nodejs.org/ and run again.
  pause
  exit /b 1
)
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)"
if errorlevel 1 (
  echo Node.js 22 or newer is required.
  pause
  exit /b 1
)
rem First run needs internet to install server dependencies. No Playwright required.
node -e "require('ws'); require('qrcode')" >nul 2>nul
if errorlevel 1 (
  call npm ci --omit=dev
  if errorlevel 1 goto fail
)
node build.js
if errorlevel 1 goto fail
node server\local.js
if errorlevel 1 goto fail
exit /b 0
:fail
echo Failed to start local server. See the error above.
pause
exit /b 1
