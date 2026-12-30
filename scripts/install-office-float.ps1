# Install a shortcut to this checkout. Only the private Qt runtime is installed locally.
param([switch]$Launch)
$ErrorActionPreference='Stop'
$root=Split-Path $PSScriptRoot -Parent
$homeDir=if($env:DSH_HOME){$env:DSH_HOME}else{Join-Path $HOME '.dsh'}
$ui=Join-Path $homeDir 'office-float/ui-runtime'
if(!(Test-Path -LiteralPath (Join-Path $ui 'PySide6/QtWidgets.pyd'))){
  py -3 -m pip install --disable-pip-version-check --only-binary=:all: --target $ui 'PySide6-Essentials==6.12.1'
  if($LASTEXITCODE){throw 'Qt setup failed'}
}
py -3 -E -P -B -c "import pythoncom,win32gui,win32process,win32com.client"
if($LASTEXITCODE){throw 'Install pywin32 for the Python launcher first'}
$profileDir=Join-Path $homeDir 'profiles/officefloat'
$providerPatch=Join-Path $profileDir 'cordis.patch.yml'
if(!(Test-Path $providerPatch)){
  $desktop=Join-Path $homeDir 'profiles/desktop/cordis.patch.yml'
  $config=[IO.File]::ReadAllText($desktop)
  $section=[regex]::Match($config,'(?ms)^      aliyun:\r?\n(?:^        [^\r\n]*\r?\n)+').Value
  if(!$section -or $section -notmatch 'apiKeyEnv: ALIYUN_API_KEY' -or $section -match '(?im)^\s*(apiKey|password|secret|authorization|token):'){throw 'Configure the model provider in the officefloat profile'}
  if(Test-Path $profileDir){throw 'Existing officefloat profile is incomplete'}
  New-Item -ItemType Directory -Path $profileDir | Out-Null
  [IO.File]::WriteAllText((Join-Path $profileDir 'package.json'),'{"name":"dsh-profile-officefloat","private":true,"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base","@deepseek-ai/dsh-web-app"]}}}')
  [IO.File]::WriteAllText((Join-Path $profileDir 'cordis.yml'),'[]')
  [IO.File]::WriteAllText($providerPatch,"- id: llm-pi-ai`n  name: '@deepseek-ai/dsh-llm-pi-ai'`n  config:`n    providers:`n"+$section)
}
$name='DSH '+(-join ([char[]](0x9009,0x533a,0x52a9,0x624b)))
$path=Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) ($name+'.lnk')
$shell=New-Object -ComObject WScript.Shell
$link=$shell.CreateShortcut($path)
$launchFile=Join-Path $PSScriptRoot 'office-float.ps1'
if((Test-Path -LiteralPath $path) -and !$link.Arguments.Contains($launchFile)){throw 'Unrelated shortcut already exists'}
$link.TargetPath=(Get-Command powershell.exe).Source
$link.Arguments='-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "'+$launchFile+'"'
$link.WorkingDirectory=$root
$link.Description='DSH Office / WPS   Ctrl + Alt + Space'
$exe=Join-Path (Get-Item (Get-Command dsh).Source).Directory.Parent.Parent.Parent.Parent.FullName 'DeepSeek Harness.exe'
if(Test-Path $exe){$link.IconLocation=$exe+',0'}
$link.Save()
Write-Output $path
if($Launch){Start-Process -FilePath $link.TargetPath -ArgumentList $link.Arguments -WorkingDirectory $root -WindowStyle Hidden}
