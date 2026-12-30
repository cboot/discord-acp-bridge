param(
  [Parameter(Mandatory=$true)][string]$Cwd,
  [Parameter(Mandatory=$true)][string]$PromptFile,
  [string]$Mode = 'smart',
  [string]$Model = '',
  [string]$ExportFile = '',
  [string]$LogFile = ''
)

$ErrorActionPreference = 'Stop'

$callerDir = (Get-Location).Path
$resolvedCwd = (Resolve-Path $Cwd).Path
$promptPath = (Resolve-Path $PromptFile).Path

$devin = $env:DEVIN_EXE
if (-not $devin) {
  $devin = 'C:\Users\Carlos\AppData\Local\devin\cli\bin\devin.exe'
}
if (-not (Test-Path $devin)) {
  throw "no existe devin.exe: $devin"
}

function Resolve-OutputPath([string]$p) {
  if (-not $p) { return '' }
  if ([System.IO.Path]::IsPathRooted($p)) { return $p }
  return (Join-Path $callerDir $p)
}

$exportPath = Resolve-OutputPath $ExportFile
$logPath = Resolve-OutputPath $LogFile
foreach ($p in @($exportPath, $logPath) | Where-Object { $_ }) {
  $dir = Split-Path -Parent $p
  if ($dir) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
}

$args = @(
  '--prompt-file', $promptPath,
  '--permission-mode', $Mode
)
if ($Model) {
  $args += @('--model', $Model)
}
if ($exportPath) {
  $args += @('--export', $exportPath)
}
$args += '--print'

Push-Location $resolvedCwd
try {
  if ($logPath) {
    & $devin @args 2>&1 | Tee-Object -FilePath $logPath
  } else {
    & $devin @args
  }
  exit $LASTEXITCODE
}
finally {
  Pop-Location
}
