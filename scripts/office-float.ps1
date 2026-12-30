param(
  [string]$Provider='aliyun',
  [string]$Model='deepseek-v4.1-flash-1214',
  [switch]$TestRun
)
$ErrorActionPreference='Stop'
$root=Split-Path $PSScriptRoot -Parent
$homeDir=if($env:DSH_HOME){$env:DSH_HOME}else{Join-Path $HOME '.dsh'}
$profileDir=Join-Path $homeDir 'profiles/officefloat'
$work=if($TestRun){Join-Path $root ('tmp/float-'+[guid]::NewGuid().ToString('N'))}else{Join-Path $homeDir 'office-float'}
$mutex=[Threading.Mutex]::new($false, "Local\DSH.OfficeFloat.$TestRun")
try { $acquired=$mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $acquired=$true }
if(!$acquired){$mutex.Dispose();return}
function Write-OfficeJson($path,$obj){
  [IO.File]::WriteAllText($path,(ConvertTo-Json -InputObject $obj -Depth 9),[Text.UTF8Encoding]::new($false))
}
try {
  if(!(Test-Path $profileDir)){
    New-Item -ItemType Directory -Path $profileDir | Out-Null
    Write-OfficeJson (Join-Path $profileDir 'package.json') @{name='dsh-profile-officefloat';private=$true;dsh=@{profile=@{bundles=@('@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app')}}}
    foreach($file in 'cordis.yml','cordis.patch.yml'){[IO.File]::WriteAllText((Join-Path $profileDir $file),'[]')}
  }
  if((Get-Content -Raw (Join-Path $profileDir 'package.json')|ConvertFrom-Json).name -ne 'dsh-profile-officefloat'){throw 'Unexpected DSH profile'}
  New-Item -ItemType Directory -Force -Path $work|Out-Null
  $env:DSH_OFFICE_FLOAT_HOME=$work
  $env:DSH_OFFICE_FLOAT_INSTANCE=[guid]::NewGuid().ToString('N')
  $overlay=Join-Path $work 'float.yml'
  $logs=@{id='session-persistence-jsonl';name='@deepseek-ai/dsh-session-persistence-jsonl';config=@{root=(Join-Path $work 'sessions')}}
  $entry=@{id='office-float';name=(Join-Path $root 'src/office-float.mjs').Replace('\','/');config=@{
    provider=$Provider;model=$Model;instance=$env:DSH_OFFICE_FLOAT_INSTANCE;test=$TestRun.IsPresent}}
  Write-OfficeJson $overlay @($logs,@{insert=@($entry)})
  Push-Location $work
  try {
    $ErrorActionPreference='Continue'
    dsh --profile officefloat --patch $overlay --no-open --port 0 2>&1 | ForEach-Object {
      if("$_" -notmatch 'https?://|token|secret|password'){"$_"}
    } | Out-File -FilePath (Join-Path $work 'status.log') -Encoding utf8
    if($LASTEXITCODE -ne 0){throw "DSH exited $LASTEXITCODE"}
  } finally {Pop-Location}
} finally {
  $mutex.ReleaseMutex()
  $mutex.Dispose()
}
