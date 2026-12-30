# Run only with a dedicated DSH web test profile, with no existing Bots plugin.
param(
    [Parameter(Mandatory)][string]$Profile,
    [string]$Provider = 'aliyun',
    [string]$Model = 'deepseek-v4.1-flash-1214',
    [ValidateSet('low','medium','high')][string]$Effort = 'low',
    [ValidateSet('Word','Excel','PowerPoint','all','layout','plugins','editor','terminal','desktop','browser','aif','mixed','live','dialog-layout','dialog-tools','dialog-mixed','dialog','interrupt','capcity','workspace','winapp','webapp','field','real')][string]$App = 'all'
)
$ErrorActionPreference = 'Stop'
if ($Profile -in @('desktop','web','headless','tui')) { throw 'Use a dedicated test profile.' }
$root = Split-Path -Parent $PSScriptRoot
$dir = Join-Path $root ('tmp/office-bench-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $dir | Out-Null
$runner = if ($App -in @('Word','Excel','PowerPoint','all')) { 'tests/office-dsh-e2e.mjs' } else { 'tests/live-dsh-e2e.mjs' }
$plugin = (Join-Path $root $runner).Replace('\','/')
$overlay = Join-Path $dir 'office-bench.yml'
$entry = @{ id = 'officebench'; name = $plugin }
$logs = @{ id='session-persistence-jsonl'; name='@deepseek-ai/dsh-session-persistence-jsonl'; config=@{root=(Join-Path $dir 'sessions')} }
$patch = ConvertTo-Json -InputObject @($logs,@{ insert = @($entry) }) -Depth 5
[IO.File]::WriteAllText($overlay, $patch, [Text.UTF8Encoding]::new($false))
$settings = @{
  DSH_BENCH_NODE = (Get-Command node.exe).Source
  OFFICE_BENCH_LOG = (Join-Path $dir 'measurements.jsonl')
  OFFICE_BENCH_PROVIDER = $Provider
  OFFICE_BENCH_MODEL = $Model
  OFFICE_BENCH_EFFORT = $Effort
  OFFICE_BENCH_COMPACT = '1'
  OFFICE_BENCH_APP = $(if ($App -ne 'all') { $App } else { '' })
}
$before = @{}
$site = $null
Push-Location $dir
try {
  if ($App -in @('real','field','capcity','webapp') -and !$env:DSH_CAPCITY_CASE) {
    $checkout = if ($env:DSH_CAPCITY_ROOT) { $env:DSH_CAPCITY_ROOT } else { Join-Path (Split-Path $root) 'capcity_distr' }
    $src = Join-Path $root 'tests/capcity-site.py'
    $case = (New-Item -ItemType Directory -Path (Join-Path $dir 'capcity')).FullName
    $site = Start-Process -FilePath py.exe -ArgumentList '-3','-B','-X','utf8','-u',("`"$src`""),("`"$checkout`""),("`"$case`"") -WorkingDirectory $case -WindowStyle Hidden -PassThru -RedirectStandardError (Join-Path $case 'startup.err') -RedirectStandardOutput (Join-Path $case 'startup.log')
    for ($i=0; $i -lt 300 -and !$site.HasExited -and !(Test-Path (Join-Path $case 'origin')); $i++) {
      Start-Sleep -Milliseconds 250
    }
    if ($site.HasExited -or !(Test-Path (Join-Path $case 'origin'))) { throw "Capcity failed to start. See $case/startup.err" }
    $settings.DSH_CAPCITY_CASE = $case
  }
  foreach ($key in $settings.Keys) {
    $before[$key] = [Environment]::GetEnvironmentVariable($key)
    [Environment]::SetEnvironmentVariable($key, $settings[$key], 'Process')
  }
  Write-Output "Measurements: $($settings.OFFICE_BENCH_LOG)"
  Write-Output 'Stop the test host with Ctrl+C after the done entry.'
  dsh --profile $Profile --patch $overlay --no-open --port 0
} finally {
  if ($site -and !$site.HasExited) {
    New-Item -ItemType File -Path (Join-Path $case 'stop') -Force | Out-Null
    [void]$site.WaitForExit(10000)
  }
  Pop-Location
  foreach ($key in $before.Keys) { [Environment]::SetEnvironmentVariable($key, $before[$key], 'Process') }
}
