@echo off
setlocal
set "ROOT=%~dp0.."
for %%I in ("%ROOT%") do set "ROOT=%%~fI"
set "DEVIN_DISCORD_NO_PAUSE=1"
set "USERPROFILE=C:\Users\Carlos"
set "APPDATA=%USERPROFILE%\AppData\Roaming"
set "LOCALAPPDATA=%USERPROFILE%\AppData\Local"
set "HOME=%USERPROFILE%"
if not exist "%ROOT%\data" mkdir "%ROOT%\data"
set "LOG=%ROOT%\data\startup-task.log"
echo ===== %DATE% %TIME% arrancando devin-discord =====>>"%LOG%"
call "%ROOT%\devin-discord.bat" >>"%LOG%" 2>&1
set "CODE=%ERRORLEVEL%"
echo ===== %DATE% %TIME% salida codigo %CODE% =====>>"%LOG%"
exit /b %CODE%
