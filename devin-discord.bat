@echo off
cd /d "%~dp0"
title Devin Discord Bot
node src\index.js
if /i not "%DEVIN_DISCORD_NO_PAUSE%"=="1" pause
