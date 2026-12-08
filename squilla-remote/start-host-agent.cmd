@echo off
rem SquillaRemote host-agent 启动脚本(双击运行)
rem 读取 %APPDATA%\squilla-remote\config.json 里保存的中继地址和 token。
chcp 65001 >nul
title SquillaRemote host-agent
cd /d "%~dp0apps\host-agent"
npx tsx src/index.ts
pause
