@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
title BatonOps Lite - Install Electron 45.4.1
pushd "%~dp0" || goto :failed
echo BatonOps Lite - Electron 45.4.1
echo 将联网下载并校验桌面运行环境，预计需要 2 至 10 分钟。请勿关闭窗口。

echo 开始时间 %DATE% %TIME%

where node.exe >nul 2>&1 || goto :missing_node
where npm.cmd >nul 2>&1 || goto :missing_npm
node.exe -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=18)?0:1)"
if errorlevel 1 goto :missing_node
if not exist "scripts\setup-desktop.mjs" goto :missing_setup
call npm.cmd run setup:desktop
if errorlevel 1 goto :failed_pop
if not exist "%LOCALAPPDATA%\AgentOrchestrator\desktop-runtime\node_modules\electron\dist\electron.exe" goto :missing_exe
popd
echo Electron 45.4.1 已就绪。

if not "%AO_LAUNCHER_NO_PAUSE%"=="1" echo 下一步请双击 启动调度.cmd。

if not "%AO_LAUNCHER_NO_PAUSE%"=="1" pause
exit /b 0

:missing_node
echo 请从 https://nodejs.org/ 安装或升级到 Node.js 22.18 及以上版本，然后重新运行本脚本。

goto :failed_pop

:missing_npm
echo 未找到 npm，请重新安装 Node.js 自带的 npm 并检查 PATH。

goto :failed_pop

:missing_exe
echo 未找到安装后的 electron.exe，请检查安装目录和安全软件的拦截记录。

goto :failed_pop

:missing_setup
echo 缺少 scripts\setup-desktop.mjs，请完整解压 Lite 包后在原目录运行本脚本。

goto :failed_pop

:failed_pop
popd
:failed
echo 安装失败，请检查上方提示及网络连接后重试。

if not "%AO_LAUNCHER_NO_PAUSE%"=="1" pause
exit /b 1
