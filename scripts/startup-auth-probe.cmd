@echo off
setlocal
set "OUT=%~1"
if "%OUT%"=="" set "OUT=%~dp0startup-probe.log"
echo === probe %DATE% %TIME% ===>"%OUT%"
whoami>>"%OUT%" 2>&1
echo APPDATA=%APPDATA%>>"%OUT%"
echo LOCALAPPDATA=%LOCALAPPDATA%>>"%OUT%"
echo USERPROFILE=%USERPROFILE%>>"%OUT%"
echo HOME=%HOME%>>"%OUT%"
echo --- default profile auth --- >>"%OUT%"
"C:\Users\Carlos\AppData\Local\devin\cli\bin\devin.exe" auth status>>"%OUT%" 2>&1
echo DEFAULT_EXITCODE=%ERRORLEVEL% >>"%OUT%"
set "USERPROFILE=C:\Users\Carlos"
set "APPDATA=%USERPROFILE%\AppData\Roaming"
set "LOCALAPPDATA=%USERPROFILE%\AppData\Local"
set "HOME=%USERPROFILE%"
echo --- explicit profile auth --- >>"%OUT%"
echo APPDATA=%APPDATA%>>"%OUT%"
echo LOCALAPPDATA=%LOCALAPPDATA%>>"%OUT%"
echo USERPROFILE=%USERPROFILE%>>"%OUT%"
"C:\Users\Carlos\AppData\Local\devin\cli\bin\devin.exe" auth status>>"%OUT%" 2>&1
echo EXPLICIT_EXITCODE=%ERRORLEVEL% >>"%OUT%"
echo --- network probe --- >>"%OUT%"
curl.exe -sS -o nul -w "DISCORD_HTTP=%%{http_code}\n" https://discord.com >>"%OUT%" 2>&1
echo CURL_EXIT=%ERRORLEVEL% >>"%OUT%"
exit /b 0
