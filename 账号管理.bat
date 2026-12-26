@echo off
title MysCheckIn Account Manager

rem ============================================================
rem  Double-click this file to open the account manager page.
rem  It starts tools\accounts_server.ps1 (127.0.0.1 only).
rem  No BetterGI update needed, no admin rights needed.
rem
rem  Optional args are passed through, e.g.:
rem    -NoBrowser -Port 17995
rem ============================================================

set "PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if not exist "%PS%" set "PS=powershell.exe"

"%PS%" -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\accounts_server.ps1" %*
set "CODE=%ERRORLEVEL%"

if not "%CODE%"=="0" (
  echo.
  echo  Failed to start ^(exit code %CODE%^). Please send the error above to the author.
  echo.
  pause
)
