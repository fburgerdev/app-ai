@echo off
rem Double-click to start the app and open it in your browser, with a window.
cd /d "%~dp0"
rem Take the newest version from GitHub first; carry on with this one if that fails.
git pull --ff-only -q 2>nul && call npm install --no-audit --no-fund >nul 2>nul
if not exist node_modules (
  echo Installing...
  call npm install
)
set "OPEN=--open"
set "RESTARTS=0"
rem Keep the node line at its byte offset..................................................................
:run
node "%~dp0server\index.js" %OPEN%
set "CODE=%errorlevel%"
rem The node line names the full path, so its command line says app-ai\server and a
rem command that stops other node servers can tell it apart. It stays at the same byte
rem offset across versions: cmd.exe reads this file by offset while it runs, so an update
rem that lands under a running copy carries on at the line just above.
rem To start it with Windows, without a window: deploy\windows\install-autostart.cmd.
rem 75: the app took a new version from GitHub and wants to be started again.
if "%CODE%"=="75" ( set "OPEN=" & goto run )
rem 0 is a stop on purpose (or the app already running). Anything else (a crash, or the
rem process stopped from outside) starts it again after a pause, up to 20 times. No
rem blocks here: a copy that came from an older version has no RESTARTS yet.
if "%CODE%"=="0" goto stopped
set /a RESTARTS+=1
if %RESTARTS% gtr 20 goto stopped
echo The app stopped unexpectedly (code %CODE%); starting it again in 5 seconds...
ping -n 6 127.0.0.1 >nul
set "OPEN="
goto run
:stopped
pause
