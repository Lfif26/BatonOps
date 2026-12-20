@echo off
cd /d "%~dp0"
call "%~dp0ao.cmd" ui
if errorlevel 1 pause
