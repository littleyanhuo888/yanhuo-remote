[CmdletBinding()]
param(
  [string]$PackageDir = $PSScriptRoot,
  [switch]$KeepRunningProcesses
)

$ErrorActionPreference = 'Stop'

$packageApp = Join-Path $PackageDir 'app'
if (-not (Test-Path -LiteralPath (Join-Path $packageApp 'main.js'))) {
  throw "Package app payload not found: $packageApp"
}

$installRoot = Join-Path $env:USERPROFILE 'AppData\Local\Programs\YanhuoRemote'
$exe = Join-Path $installRoot 'YanhuoRemote.exe'
$resources = Join-Path $installRoot 'resources'
if (-not (Test-Path -LiteralPath $exe)) {
  throw "YanhuoRemote desktop runtime not found: $exe"
}
if (-not (Test-Path -LiteralPath $resources)) {
  throw "YanhuoRemote resources directory not found: $resources"
}

$running = Get-Process -Name YanhuoRemote -ErrorAction SilentlyContinue | Where-Object { $_.Path -ieq $exe }
if ($running) {
  if ($KeepRunningProcesses) {
    throw 'YanhuoRemote is running. Close it first, or rerun without -KeepRunningProcesses.'
  }
  $running | Stop-Process -Force
  Start-Sleep -Milliseconds 800
}

$timestamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$appAsar = Join-Path $resources 'app.asar'
$legacyBackup = Join-Path $resources 'app.asar.legacy-backup'
if (Test-Path -LiteralPath $appAsar) {
  $backupTarget = $legacyBackup
  if (Test-Path -LiteralPath $backupTarget) {
    $backupTarget = Join-Path $resources "app.asar.legacy-backup-$timestamp"
  }
  Move-Item -LiteralPath $appAsar -Destination $backupTarget
  Write-Host "Legacy app.asar backed up to: $backupTarget"
}

$appDir = Join-Path $resources 'app'
if (Test-Path -LiteralPath $appDir) {
  $appBackup = Join-Path $resources "app.v2-backup-$timestamp"
  Move-Item -LiteralPath $appDir -Destination $appBackup
  Write-Host "Previous V2 app directory backed up to: $appBackup"
}

Copy-Item -LiteralPath $packageApp -Destination $appDir -Recurse

$installInfo = [PSCustomObject]@{
  installedAt = (Get-Date).ToUniversalTime().ToString('o')
  packageDir = (Resolve-Path -LiteralPath $PackageDir).Path
  payload = 'resources/app'
  legacyBackupPresent = Test-Path -LiteralPath $legacyBackup
}
$installInfo | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $resources 'yanhuo-v2-install.json') -Encoding UTF8

Write-Host 'YanhuoRemote V2 desktop package installed.'
Write-Host "Payload: $appDir"
Write-Host 'The existing desktop and Start Menu shortcuts now load the V2 package.'
