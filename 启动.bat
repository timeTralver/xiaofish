@echo off
setlocal
set "D=%~dp0"
if not exist "%D%temp" mkdir "%D%temp" >nul 2>&1
set "TEMP=%D%temp"
set "TMP=%D%temp"
start "" powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "%D%remote.ps1"
exit
