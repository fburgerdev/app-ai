@echo off
setlocal
set "VBS=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\Brain app.vbs"
if not exist "%VBS%" (
  echo No app-ai autostart entry to remove.
  exit /b 0
)
del /f /q "%VBS%"
if exist "%VBS%" (
  echo Could not remove "%VBS%". 1>&2
  exit /b 1
)
echo Removed app-ai autostart. Any running app session continues until it closes.
