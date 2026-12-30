@echo off
rem Q-Ace setup: double-click for the wizard, or run "setup.bat --help".
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 22.13 or newer is required. Get it from https://nodejs.org
  pause
  exit /b 1
)
node "%~dp0packages\create-q-ace\setup.mjs" %*
set "code=%errorlevel%"
rem Keep the window open when something failed, so the message can be read.
if not "%code%"=="0" pause
exit /b %code%
