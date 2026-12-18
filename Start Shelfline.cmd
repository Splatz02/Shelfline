@echo off
cd /d "%~dp0"
if exist "%LOCALAPPDATA%\Programs\Shelfline\Shelfline.exe" (
  start "" "%LOCALAPPDATA%\Programs\Shelfline\Shelfline.exe"
  exit /b
)
if exist "node_modules\.bin\electron.cmd" (
  call npm.cmd start
  exit /b
)
echo Install Shelfline from https://github.com/Splatz02/Shelfline/releases
pause
