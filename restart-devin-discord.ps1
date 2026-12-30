param(
  [int]$DelaySeconds = 0,
  [int]$TimeoutSeconds = 20
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSCommandPath
Set-Location $root

$logDir = Join-Path $root 'data'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$restartLog = Join-Path $logDir 'bot-restart.log'

function Write-Log([string]$msg) {
  $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
  Write-Host $line
  Add-Content -Path $restartLog -Value $line
}

function Get-PortOwner([int]$port) {
  Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue |
    Select-Object -First 1
}

$port = 39171
$owner = Get-PortOwner $port

if ($owner) {
  $pidToKill = [int]$owner.OwningProcess
  $proc = Get-CimInstance Win32_Process -Filter "ProcessId = $pidToKill" -ErrorAction SilentlyContinue
  $cmd = if ($proc) { [string]$proc.CommandLine } else { '' }
  $isBot = $proc -and $proc.Name -eq 'node.exe' -and $cmd -match 'src[\\/]index\.js'

  if (-not $isBot) {
    Write-Log "AVISO: el puerto $port lo tiene PID $pidToKill ($($proc.Name)) -> '$cmd'; no lo toco"
    exit 1
  }

  Write-Log "cerrando bot PID $pidToKill -> $cmd"
  Stop-Process -Id $pidToKill -Force
} else {
  Write-Log "no hay bot escuchando en 127.0.0.1:$port"
}

$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
do {
  Start-Sleep -Milliseconds 250
  $owner = Get-PortOwner $port
  $alive = $owner -and (Get-Process -Id ([int]$owner.OwningProcess) -ErrorAction SilentlyContinue)
} while ($owner -and $alive -and (Get-Date) -lt $deadline)

if ($owner -and $alive) {
  Write-Log "AVISO: el puerto $port sigue ocupado tras ${TimeoutSeconds}s"
  exit 1
}

if ($DelaySeconds -gt 0) {
  Write-Log "esperando ${DelaySeconds}s antes de arrancar"
  Start-Sleep -Seconds $DelaySeconds
}

$botLog = Join-Path $logDir 'bot.log'
Write-Log "arrancando bot en background -> $botLog"

# Lanzar via WMI fuera del arbol actual: si el reinicio lo pide una sesion
# que vive dentro del propio bridge, Start-Process moriria con esa rama.
$nodeExe = (Get-Command node.exe -ErrorAction Stop).Source
$innerCmd = 'cd /d "{0}" && "{1}" src\index.js >> "{2}" 2>&1' -f $root, $nodeExe, $botLog
$created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
  CommandLine = "cmd.exe /c $innerCmd"
}
if ($created.ReturnValue -ne 0) {
  Write-Log "AVISO: Win32_Process.Create fallo ($($created.ReturnValue))"
  exit 1
}
Write-Log "proceso desacoplado creado (PID $($created.ProcessId))"

$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
do {
  Start-Sleep -Milliseconds 500
  $owner = Get-PortOwner $port
} while (-not $owner -and (Get-Date) -lt $deadline)

if ($owner) {
  Write-Log "bot arriba (PID $([int]$owner.OwningProcess))"
} else {
  Write-Log "AVISO: no detecté el puerto $port tras ${TimeoutSeconds}s; revisa $botLog"
  exit 1
}
