@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
pushd "%~dp0" || goto :bad_dir
where node.exe >nul 2>&1 || goto :missing_node
node.exe -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=18)?0:1)"
if errorlevel 1 goto :old_node

set "installer=安装Electron-45.4.1（预计2至10分钟）.cmd"
if not exist "%installer%" goto :launch
if exist ".git" goto :launch
if exist "scripts\pack-portable.mjs" goto :launch
if defined AO_ELECTRON if exist "%AO_ELECTRON%" goto :launch
if exist "node_modules\electron\dist\electron.exe" goto :launch
if defined LOCALAPPDATA if exist "%LOCALAPPDATA%\AgentOrchestrator\desktop-runtime\node_modules\electron\dist\electron.exe" goto :launch

echo 当前为 BatonOps Lite 轻量包，尚未安装 Electron 45.4.1 运行时。

echo 1  联网安装 Electron，成功后启动调度

echo 2  退出，改用 Full 完整包或稍后手动安装

setlocal EnableDelayedExpansion
if not defined AO_LAUNCHER_CHOICE set /p "AO_LAUNCHER_CHOICE=请输入 1 或 2，直接回车取消："
if not "!AO_LAUNCHER_CHOICE!"=="1" goto :cancel
endlocal
setlocal
set "AO_LAUNCHER_NO_PAUSE=1"
call "%~dp0%installer%"
if errorlevel 1 goto :install_failed
endlocal

:launch
call "%~dp0ao.cmd" ui %*
set "result=%errorlevel%"
popd
if "%result%"=="0" exit /b 0
echo 启动失败，请查看上方提示。

if not "%AO_LAUNCHER_NO_PAUSE%"=="1" pause
exit /b %result%

:old_node
echo 当前检测到的 Node.js 版本如下，请升级到 Node.js 22.18+。

node.exe -e "console.log('v'+process.versions.node)"
goto :node_help
:missing_node
echo 未找到 Node.js，请安装 Node.js 22.18 及以上版本。

:node_help
echo 请前往 https://nodejs.org/ 下载，安装后重启终端或重新双击 启动调度.cmd。

goto :failed

:install_failed
endlocal
echo Electron 安装失败，未启动调度。请检查上方提示后重试。

goto :failed
:cancel
endlocal
echo 已取消。请前往 Releases 下载含 Electron 的 Full 完整包（解压即用），

echo 或稍后手动双击 %installer%。

:failed
popd
goto :stop
:bad_dir
echo 无法进入程序目录，请将压缩包完整解压到可访问的文件夹。

:stop
if not "%AO_LAUNCHER_NO_PAUSE%"=="1" pause
exit /b 1
