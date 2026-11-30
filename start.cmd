@echo off
rem Double-click to start the app and open it in your browser, with a window.
rem For starting it with Windows and without a window, see deploy\windows\install-autostart.cmd.
cd /d "%~dp0"
rem Take the newest version from GitHub first; carry on with this one if that fails.
git pull --ff-only -q 2>nul && call npm install --no-audit --no-fund >nul 2>nul
if not exist node_modules (
  echo Installing, this takes a minute the first time...
  call npm install
)
set "OPEN=--open"
set "RESTARTS=0"
:run
rem By its full path, so its command line names app-ai\server and a command that stops
rem other node servers can tell it apart.
node "%~dp0server\index.js" %OPEN%
set "CODE=%errorlevel%"
rem 75: the app took a new version from GitHub and wants to be started again.
if "%CODE%"=="75" ( set "OPEN=" & goto run )
rem 0 is a stop on purpose (or the app already running). Anything else (a crash, or the
rem process stopped from outside) starts it again after a pause, up to 20 times.
if not "%CODE%"=="0" if %RESTARTS% lss 20 (
  set /a RESTARTS+=1
  echo The app stopped unexpectedly ^(code %CODE%^); starting it again in 5 seconds...
  ping -n 6 127.0.0.1 >nul
  set "OPEN="
  goto run
)
pause
