#Requires -Version 5.1
<#
.SYNOPSIS
  DSH Keep Awake: hold a system power request so Windows does not enter
  Modern Standby (S0 low-power idle) while the screen is off.

.DESCRIPTION
  Runs a hidden long-lived PowerShell worker that calls
  SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED).
  The display is still allowed to turn off; only system sleep is blocked.
  The request is released when the worker exits.

  Actions:
    start      start the worker now (idempotent)
    stop       stop the worker and release the request
    status     show running state, pid, autostart state, log path
    install    register autostart at logon (scheduled task, Run key fallback)
               and start it now
    uninstall  remove autostart, then stop the worker
    run        internal: the worker loop (used by start / scheduled task)

.NOTES
  State:  <script dir>\.state\state.json
  Log:    <script dir>\logs\keepawake.log
  Version 1.0
#>
[CmdletBinding()]
param(
  [ValidateSet('start', 'stop', 'status', 'install', 'uninstall', 'run')]
  [string]$Action = 'start',

  [int]$HeartbeatSeconds = 30
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$script:Root      = $PSScriptRoot
$script:StateDir  = Join-Path $script:Root '.state'
$script:LogDir    = Join-Path $script:Root 'logs'
$script:StateFile = Join-Path $script:StateDir 'state.json'
$script:LogFile   = Join-Path $script:LogDir 'keepawake.log'
$script:TaskName  = 'DSH Keep Awake'
$script:RunKey    = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$script:RunValue  = 'DSH-KeepAwake'
$script:MutexName = 'Local\DshKeepAwake'

# ES_CONTINUOUS (0x80000000) | ES_SYSTEM_REQUIRED (0x00000001)
$script:HoldFlags = [uint32]2147483649
# ES_CONTINUOUS only -> clears the previous request
$script:ClearFlags = [uint32]2147483648

$script:NativeCode = @'
using System;
using System.Runtime.InteropServices;

public static class DshKeepAwake
{
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint SetThreadExecutionState(uint esFlags);
}
'@

function Write-KaLog {
  param([string]$Message)
  $line = '{0} {1}' -f (Get-Date).ToString('o'), $Message
  try {
    if (-not (Test-Path -LiteralPath $script:LogDir)) {
      New-Item -ItemType Directory -Force -Path $script:LogDir | Out-Null
    }
    if ((Test-Path -LiteralPath $script:LogFile) -and ((Get-Item -LiteralPath $script:LogFile).Length -gt 2MB)) {
      Move-Item -LiteralPath $script:LogFile -Destination ($script:LogFile + '.1') -Force
    }
    Add-Content -LiteralPath $script:LogFile -Value $line -Encoding UTF8
  } catch {
    # logging must never take the worker down
  }
}

function Get-KaState {
  if (-not (Test-Path -LiteralPath $script:StateFile)) { return $null }
  try {
    return (Get-Content -LiteralPath $script:StateFile -Raw -Encoding UTF8 | ConvertFrom-Json)
  } catch {
    return $null
  }
}

function Remove-KaState {
  try { Remove-Item -LiteralPath $script:StateFile -Force -ErrorAction SilentlyContinue } catch { }
}

function Test-KaMutexHeld {
  $m = $null
  try {
    $exists = [System.Threading.Mutex]::TryOpenExisting($script:MutexName, [ref]$m)
    return $exists
  } catch {
    return $false
  } finally {
    if ($m) { $m.Dispose() }
  }
}

function Test-KaRunning {
  if (Test-KaMutexHeld) { return $true }
  $st = Get-KaState
  if (-not $st) { return $false }
  $p = Get-Process -Id $st.pid -ErrorAction SilentlyContinue
  if (-not $p) { return $false }
  try {
    if ($p.StartTime.ToString('o') -ne $st.processStart) { return $false }
  } catch {
    return $false
  }
  return $true
}

function Get-KaAutostart {
  $parts = New-Object System.Collections.Generic.List[string]
  try {
    if (Get-ScheduledTask -TaskName $script:TaskName -ErrorAction SilentlyContinue) {
      $parts.Add('scheduled task')
    }
  } catch { }
  try {
    $v = (Get-ItemProperty -LiteralPath $script:RunKey -Name $script:RunValue -ErrorAction SilentlyContinue).$script:RunValue
    if ($v) { $parts.Add('HKCU Run') }
  } catch { }
  if ($parts.Count -eq 0) { return 'not installed' }
  return ($parts -join ' + ')
}

function Invoke-KaWorker {
  $mutex = $null
  $acquired = $false
  try {
    $mutex = New-Object System.Threading.Mutex($false, $script:MutexName)
    try {
      $acquired = $mutex.WaitOne(0)
    } catch [System.Threading.AbandonedMutexException] {
      $acquired = $true
    }
    if (-not $acquired) {
      Write-KaLog 'worker: another instance already holds the mutex; exiting.'
      return
    }

    if (-not ('DshKeepAwake' -as [type])) {
      Add-Type -TypeDefinition $script:NativeCode -Language CSharp
    }

    $previous = [DshKeepAwake]::SetThreadExecutionState($script:HoldFlags)
    if ($previous -eq 0) {
      $err = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
      throw ('SetThreadExecutionState failed, Win32 error {0}' -f $err)
    }

    if (-not (Test-Path -LiteralPath $script:StateDir)) {
      New-Item -ItemType Directory -Force -Path $script:StateDir | Out-Null
    }

    $me = Get-Process -Id $PID
    $state = [ordered]@{
      version      = '1.0'
      pid          = $PID
      processStart = $me.StartTime.ToString('o')
      startedAt    = (Get-Date).ToString('o')
      lastBeat     = (Get-Date).ToString('o')
      flags        = 'ES_CONTINUOUS|ES_SYSTEM_REQUIRED'
      script       = $PSCommandPath
    }
    $state | ConvertTo-Json | Set-Content -LiteralPath $script:StateFile -Encoding UTF8
    Write-KaLog ('worker started pid={0} flags=0x{1:X8}' -f $PID, [uint32]$script:HoldFlags)

    $failures = 0
    while ($true) {
      Start-Sleep -Seconds $HeartbeatSeconds
      $r = [DshKeepAwake]::SetThreadExecutionState($script:HoldFlags)
      if ($r -eq 0) {
        $failures++
        $err = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
        Write-KaLog ('reassert failed Win32={0} (count={1})' -f $err, $failures)
        if ($failures -ge 5) {
          throw ('SetThreadExecutionState kept failing, Win32 error {0}' -f $err)
        }
      } else {
        $failures = 0
        $state.lastBeat = (Get-Date).ToString('o')
        try { $state | ConvertTo-Json | Set-Content -LiteralPath $script:StateFile -Encoding UTF8 } catch { }
      }
    }
  } finally {
    if ($acquired) {
      try {
        if ('DshKeepAwake' -as [type]) {
          [void][DshKeepAwake]::SetThreadExecutionState($script:ClearFlags)
        }
      } catch { }
      Write-KaLog 'worker stopped (request released)'
      Remove-KaState
      try { $mutex.ReleaseMutex() } catch { }
    }
    if ($mutex) { $mutex.Dispose() }
  }
}

function Invoke-KaStart {
  if (Test-KaRunning) {
    $st = Get-KaState
    if ($st) {
      Write-Host ('keep-awake already running (pid {0}).' -f $st.pid)
    } else {
      Write-Host 'keep-awake already running.'
    }
    return
  }

  $hostExe = (Get-Process -Id $PID).Path
  if (-not $hostExe) { throw 'cannot resolve the current PowerShell executable.' }
  $argLine = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $PSCommandPath + '" -Action run'
  Start-Process -FilePath $hostExe -ArgumentList $argLine -WindowStyle Hidden | Out-Null

  $deadline = (Get-Date).AddSeconds(8)
  while ((Get-Date) -lt $deadline -and -not (Test-KaRunning)) {
    Start-Sleep -Milliseconds 250
  }
  if (-not (Test-KaRunning)) {
    throw 'keep-awake failed to start (worker did not stay alive). Run with -Action status for details.'
  }
  $st = Get-KaState
  if ($st) {
    Write-Host ('keep-awake started (pid {0}).' -f $st.pid)
  } else {
    Write-Host 'keep-awake started.'
  }
  Write-KaLog 'cmd: start'
}

function Invoke-KaStop {
  $st = Get-KaState
  if (-not $st) {
    if (Test-KaMutexHeld) {
      throw 'keep-awake appears to be running but has no state file; stop it from the same window that started it.'
    }
    Write-Host 'keep-awake is not running.'
    return
  }

  $p = Get-Process -Id $st.pid -ErrorAction SilentlyContinue
  if ($p) {
    try {
      Stop-Process -Id $p.Id -Force -ErrorAction Stop
      Write-Host ('keep-awake stopped (pid {0}).' -f $p.Id)
      Write-KaLog ('cmd: stop pid={0}' -f $p.Id)
    } catch {
      throw ('could not stop pid {0}: {1}' -f $p.Id, $_.Exception.Message)
    }
  } else {
    Write-Host 'keep-awake is not running (removing stale state).'
  }

  Start-Sleep -Milliseconds 400
  Remove-KaState
  if (Test-KaRunning) {
    throw 'keep-awake is still running after stop.'
  }
}

function Invoke-KaStatus {
  $st = Get-KaState
  $running = Test-KaRunning
  if ($running) {
    Write-Host 'keep-awake: RUNNING'
    if ($st) {
      Write-Host ('  pid:       {0}' -f $st.pid)
      Write-Host ('  started:   {0}' -f $st.startedAt)
      Write-Host ('  last beat: {0}' -f $st.lastBeat)
      Write-Host ('  script:    {0}' -f $st.script)
    }
  } else {
    Write-Host 'keep-awake: not running'
    if ($st) { Remove-KaState }
  }
  Write-Host ('  autostart: {0}' -f (Get-KaAutostart))
  Write-Host ('  log:       {0}' -f $script:LogFile)
  Write-Host '  note: run `powercfg /requests` in an elevated prompt to see the active SYSTEM request.'
}

function Invoke-KaInstall {
  $psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  if (-not (Test-Path -LiteralPath $psExe)) { $psExe = 'powershell.exe' }
  $arg = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $PSCommandPath + '" -Action run'

  $registered = $false
  try {
    $action = New-ScheduledTaskAction -Execute $psExe -Argument $arg
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User ('{0}\{1}' -f $env:USERDOMAIN, $env:USERNAME)
    $principal = New-ScheduledTaskPrincipal -UserId ('{0}\{1}' -f $env:USERDOMAIN, $env:USERNAME) -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
    Register-ScheduledTask -TaskName $script:TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'DSH keep-awake: hold ES_SYSTEM_REQUIRED so Modern Standby does not freeze background tools while the screen is off.' -Force | Out-Null
    $registered = $true
    Write-Host ('autostart: scheduled task "{0}" registered (at logon).' -f $script:TaskName)
  } catch {
    Write-Warning ('scheduled task registration failed: {0}' -f $_.Exception.Message)
  }

  if (-not $registered) {
    try {
      New-Item -Path $script:RunKey -Force | Out-Null
      $cmd = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $PSCommandPath + '" -Action run'
      Set-ItemProperty -LiteralPath $script:RunKey -Name $script:RunValue -Value $cmd
      Write-Host 'autostart: HKCU Run entry installed (fallback).'
    } catch {
      throw ('could not install autostart: {0}' -f $_.Exception.Message)
    }
  } else {
    try {
      Start-ScheduledTask -TaskName $script:TaskName
    } catch {
      Write-Warning ('Start-ScheduledTask failed: {0}' -f $_.Exception.Message)
    }
  }

  $deadline = (Get-Date).AddSeconds(10)
  while ((Get-Date) -lt $deadline -and -not (Test-KaRunning)) {
    Start-Sleep -Milliseconds 300
  }

  if (-not (Test-KaRunning)) {
    Invoke-KaStart
  } else {
    $st = Get-KaState
    if ($st) { Write-Host ('keep-awake: RUNNING (pid {0}).' -f $st.pid) }
  }
  Write-KaLog 'cmd: install'
}

function Invoke-KaUninstall {
  try {
    Unregister-ScheduledTask -TaskName $script:TaskName -Confirm:$false -ErrorAction Stop
    Write-Host ('removed scheduled task "{0}".' -f $script:TaskName)
  } catch { }

  try {
    if ((Get-ItemProperty -LiteralPath $script:RunKey -Name $script:RunValue -ErrorAction SilentlyContinue)) {
      Remove-ItemProperty -LiteralPath $script:RunKey -Name $script:RunValue -ErrorAction Stop
      Write-Host 'removed HKCU Run entry.'
    }
  } catch { }

  Invoke-KaStop
  Write-KaLog 'cmd: uninstall'
}

switch ($Action) {
  'start'     { Invoke-KaStart }
  'stop'      { Invoke-KaStop }
  'status'    { Invoke-KaStatus }
  'install'   { Invoke-KaInstall }
  'uninstall' { Invoke-KaUninstall }
  'run'       { Invoke-KaWorker }
}