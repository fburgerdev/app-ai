@echo off
rem Starts the app without a window, run by "Brain app.vbs" in the Startup folder
rem (install-autostart.cmd). What it prints goes to startup.txt in the data folder.
cd /d "%~dp0..\.."
set "DATA=%LOCALAPPDATA%\app-ai"
if not exist "%DATA%" mkdir "%DATA%"
set "OUT=%DATA%\startup.txt"
echo %date% %time% starting > "%OUT%"
git pull --ff-only -q >> "%OUT%" 2>&1
call npm install --no-audit --no-fund >> "%OUT%" 2>&1
set "RESTARTS=0"
rem Keep the node line at its byte offset....................................................................................................................................
:run
echo %date% %time% app starts >> "%OUT%"
node "%CD%\server\index.js" >> "%OUT%" 2>&1
set "CODE=%errorlevel%"
rem The node line names the full path, so its command line says app-ai\server and a
rem command that stops other node servers can tell it apart. It stays at the same byte
rem offset across versions: cmd.exe reads this file by offset while it runs, so an update
rem that lands under a running copy carries on at the line just above.
rem The app updates itself: it exits with code 75 after taking a new version, and
rem this starts it again. If a new version does not start, it goes back.
if "%CODE%"=="75" goto run
if exist "%DATA%\update-prev.txt" (
  set /p PREV=<"%DATA%\update-prev.txt"
  git rev-parse HEAD > "%DATA%\update-bad.txt"
  del "%DATA%\update-prev.txt"
  echo %date% %time% the new version did not start; going back >> "%OUT%"
  call git reset --hard -q %%PREV%% >> "%OUT%" 2>&1
  call npm install --no-audit --no-fund >> "%OUT%" 2>&1
  goto run
)
echo %date% %time% app stopped with code %CODE% >> "%OUT%"
rem 0 is a stop on purpose (or the app already running). Anything else (a crash, or the
rem process stopped from outside) starts it again after a pause, up to 20 times. No
rem blocks here: a copy that came from an older version has no RESTARTS yet.
if "%CODE%"=="0" goto :eof
set /a RESTARTS+=1
if %RESTARTS% gtr 20 goto :eof
ping -n 6 127.0.0.1 >nul
goto run
