[CmdletBinding()]
param(
  [string]$PackageDir = $PSScriptRoot,
  [string]$InstallRoot = '',
  [switch]$KeepRunningProcesses
)

$ErrorActionPreference = 'Stop'

# HARD GUARD: the V2 mobile-web package must NEVER overwrite the original desktop IDE.
# Electron ignores resources\app.asar whenever a resources\app directory exists, which is
# exactly the mistake this script used to make. The only legitimate desktop client is the
# full IDE built from paradev-build/apps/desktop. Use install-original-ui-localmode.ps1.
$forbidden = Join-Path $env:LOCALAPPDATA 'Programs\YanhuoRemote'
$candidates = @($InstallRoot, (Join-Path $env:USERPROFILE 'AppData\Local\Programs\YanhuoRemote'))
foreach ($candidate in $candidates) {
  if ([string]::IsNullOrWhiteSpace($candidate)) { continue }
  $normalized = [IO.Path]::GetFullPath($candidate).TrimEnd('\', '/')
  $forbiddenNormalized = [IO.Path]::GetFullPath($forbidden).TrimEnd('\', '/')
  if ($normalized -ieq $forbiddenNormalized -or $normalized -imatch [regex]::Escape('Programs\YanhuoRemote') + '$') {
    throw "BLOCKED: this V2 web package must never be installed into '$normalized'. That path belongs to the original paradev-build desktop IDE (resources\app.asar). Use scripts/install-original-ui-localmode.ps1 instead."
  }
}

if ([string]::IsNullOrWhiteSpace($InstallRoot)) {
  throw 'BLOCKED: -InstallRoot is required and must NOT be %LOCALAPPDATA%\Programs\YanhuoRemote. The V2 mobile-web package has no legitimate desktop install target; use the web UI or install-original-ui-localmode.ps1 for the desktop IDE.'
}

$packageApp = Join-Path $PackageDir 'app'
if (-not (Test-Path -LiteralPath (Join-Path $packageApp 'main.js'))) {
  throw "Package app payload not found: $packageApp"
}

$installRoot = $InstallRoot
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
