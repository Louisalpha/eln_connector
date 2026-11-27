@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
set "INELN_NODE="
call :probe "node.exe"
if not defined INELN_NODE call :probe "%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe"
if not defined INELN_NODE call :probe "%~dp0dist\鹰谷实验记录助手-便携版\runtime\node.exe"
if not defined INELN_NODE (
  echo 请安装 Node.js v24，或将便携包解压到 dist 下。
  pause
  exit /b 1
)
"%INELN_NODE%" "%~dp0src\local-gui-server.mjs" --open
exit /b %errorlevel%

:probe
"%~1" -e "process.exit(process.versions.node.split('.')[0]==='24'?0:1)" >nul 2>nul
if not errorlevel 1 set "INELN_NODE=%~1"
exit /b
