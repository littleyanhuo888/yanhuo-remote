@echo off
setlocal
cd /d "%~dp0paradev-build\packages\cli" || exit /b 1
set "PATH=C:\npm-global\node_modules\bun\bin;%PATH%"
bun.exe scripts\islo-host.ts
if errorlevel 1 pause
