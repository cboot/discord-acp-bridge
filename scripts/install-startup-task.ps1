param(
  [switch]$Uninstall,
  [string]$TaskName = 'DevinDiscordBridge'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$dataDir = Join-Path $root 'data'
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
$resultLog = Join-Path $dataDir 'startup-task-install.log'

function Write-Result([string]$msg) {
  $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
  Write-Host $line
  Add-Content -Path $resultLog -Value $line
}

function Test-Administrator {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = [Security.Principal.WindowsPrincipal]$identity
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

if (-not (Test-Administrator)) {
  $args = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"")
  if ($Uninstall) { $args += '-Uninstall' }
  if ($TaskName -ne 'DevinDiscordBridge') { $args += @('-TaskName', "`"$TaskName`"") }
  Write-Result 'elevando permisos para registrar la tarea (acepta el aviso de UAC)'
  $p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -Wait -PassThru -ArgumentList ($args -join ' ')
  exit $p.ExitCode
}

try {
  if ($Uninstall) {
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($existing) {
      Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction Stop
      Write-Result "tarea eliminada: $TaskName"
    } else {
      Write-Result "no existía la tarea: $TaskName"
    }
    exit 0
  }

  $bat = Join-Path $root 'devin-discord.bat'
  $wrapper = Join-Path $PSScriptRoot 'start-devin-discord-unattended.cmd'
  $probeCmd = Join-Path $PSScriptRoot 'startup-auth-probe.cmd'
  $probeLog = Join-Path $dataDir 'startup-auth-probe.log'

  foreach ($f in @($bat, $wrapper, $probeCmd)) {
    if (-not (Test-Path $f)) { throw "no existe: $f" }
  }

  $userId = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  $principal = New-ScheduledTaskPrincipal -UserId $userId -LogonType S4U -RunLevel Limited
  $probeTaskName = "$TaskName-AuthProbe"

  Get-ScheduledTask -TaskName $probeTaskName -ErrorAction SilentlyContinue |
    ForEach-Object { Unregister-ScheduledTask -TaskName $probeTaskName -Confirm:$false }
  if (Test-Path $probeLog) { Remove-Item -Force $probeLog }

  Write-Result "probando autenticación Devin con ejecución S4U como $userId"
  $probeAction = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument ('/c ""{0}" "{1}""' -f $probeCmd, $probeLog)
  $probeSettings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 2) -MultipleInstances IgnoreNew
  Register-ScheduledTask -TaskName $probeTaskName -Action $probeAction -Principal $principal -Settings $probeSettings -Force -ErrorAction Stop | Out-Null
  Start-ScheduledTask -TaskName $probeTaskName -ErrorAction Stop

  $deadline = (Get-Date).AddSeconds(45)
  $probeText = ''
  do {
    Start-Sleep -Seconds 2
    if (Test-Path $probeLog) {
      $probeText = Get-Content -Path $probeLog -Raw -ErrorAction SilentlyContinue
    }
  } while (($probeText -notmatch 'EXPLICIT_EXITCODE=') -and (Get-Date) -lt $deadline)

  $probeInfo = Get-ScheduledTaskInfo -TaskName $probeTaskName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $probeTaskName -Confirm:$false -ErrorAction SilentlyContinue

  if ($probeText -notmatch 'EXPLICIT_EXITCODE=') {
    throw "la prueba S4U no terminó; revisa $probeLog (LastTaskResult=$($probeInfo.LastTaskResult))"
  }
  if ($probeText -notmatch '(?m)^Logged in') {
    throw 'la ejecución S4U no pudo autenticarse en Devin; no registro una tarea que arrancaría sin credenciales válidas'
  }
  if ($probeText -notmatch 'CURL_EXIT=0') {
    throw 'la ejecución S4U no pudo acceder a Discord por red; no registro una tarea que arrancaría sin conectividad'
  }

  Write-Result 'prueba S4U correcta; registrando tarea de arranque'
  $action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument ('/c ""{0}""' -f $wrapper) -WorkingDirectory $root
  $trigger = New-ScheduledTaskTrigger -AtStartup
  try { $trigger.Delay = 'PT30S' } catch {}
  $settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -MultipleInstances IgnoreNew

  Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $action `
    -Trigger $trigger `
    -Principal $principal `
    -Settings $settings `
    -Description 'Arranque sin sesión del puente devin-discord (devin-discord.bat)' `
    -Force `
    -ErrorAction Stop | Out-Null

  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction Stop
  Write-Result "tarea registrada: $TaskName · usuario=$userId · logon=S4U · estado=$($task.State)"
  Write-Result "se ejecutará 30s después del arranque; log: $(Join-Path $dataDir 'startup-task.log')"
  Write-Result 'nota: no se ha arrancado ahora porque ya puede haber una instancia usando el puerto 39171'
  exit 0
} catch {
  Write-Result ("ERROR: " + $_.Exception.Message)
  exit 1
}
