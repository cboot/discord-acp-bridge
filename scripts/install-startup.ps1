param(
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$bat = Join-Path $root 'devin-discord.bat'
$startup = [Environment]::GetFolderPath('Startup')
$shortcutPath = Join-Path $startup 'devin-discord.lnk'

if ($Uninstall) {
  if (Test-Path $shortcutPath) {
    Remove-Item -Force $shortcutPath
    Write-Output "eliminado: $shortcutPath"
  } else {
    Write-Output "no existía: $shortcutPath"
  }
  exit 0
}

if (-not (Test-Path $bat)) {
  throw "no existe el puente: $bat"
}
if (-not (Test-Path $startup)) {
  throw "no existe la carpeta de arranque: $startup"
}

$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = $bat
$shortcut.WorkingDirectory = $root
$shortcut.WindowStyle = 7 # minimizado
$shortcut.Description = 'Devin Discord bridge (devin-discord.bat)'
$shortcut.Save()

Write-Output "registrado en arranque: $shortcutPath"
Write-Output "target: $bat"
