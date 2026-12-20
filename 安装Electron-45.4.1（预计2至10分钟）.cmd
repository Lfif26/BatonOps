@echo off
setlocal
title BatonOps Lite - Install Electron 45.4.1
pushd "%~dp0" || goto :failed
echo BatonOps Lite - Electron 45.4.1
echo Requires internet. Typical estimate: 2-10 minutes, depending on download speed.
echo Started: %DATE% %TIME%
where node.exe >nul 2>&1 || goto :missing_node
where npm.cmd >nul 2>&1 || goto :missing_node
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=18)?0:1)"
if errorlevel 1 goto :missing_node
if not exist "scripts\setup-desktop.mjs" goto :missing_setup
call npm.cmd run setup:desktop
if errorlevel 1 goto :failed_pop
if not exist "%LOCALAPPDATA%\AgentOrchestrator\desktop-runtime\node_modules\electron\dist\electron.exe" goto :failed_pop
popd
echo Electron is ready. You can now open the BatonOps launcher.
echo Finished: %DATE% %TIME%
pause
exit /b 0

:missing_node
echo Node.js 22.18 or newer and its bundled npm must be on PATH.
goto :failed_pop

:missing_setup
echo BatonOps setup script was not found. Keep this file in the unpacked Lite folder.
goto :failed_pop

:failed_pop
popd
:failed
echo Installation failed. Check the messages above.
echo Ended: %DATE% %TIME%
pause
exit /b 1
