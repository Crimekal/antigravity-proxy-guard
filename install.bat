@echo off
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\setup.ps1"
if errorlevel 1 (
  echo.
  echo [!] Setup finished with warnings. Please check the messages above.
  pause
) else (
  timeout /t 3 >nul
)