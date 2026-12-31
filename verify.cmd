@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"
node scripts\verify.mjs --probe
if errorlevel 2 goto failed
if errorlevel 1 start "agent-inbox" /min "%~dp0start.cmd"
node scripts\verify.mjs
if errorlevel 1 goto failed
pause
exit /b 0
:failed
pause
exit /b 1
