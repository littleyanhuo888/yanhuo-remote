[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'

$installRoot = Join-Path $env:USERPROFILE 'AppData\Local\Programs\YanhuoRemote'
$exe = Join-Path $installRoot 'YanhuoRemote.exe'
$resources = Join-Path $installRoot 'resources'
$appDir = Join-Path $resources 'app'
$appAsar = Join-Path $resources 'app.asar'
$legacyBackup = Join-Path $resources 'app.asar.legacy-backup'

if (-not (Test-Path -LiteralPath $exe)) {
  throw "YanhuoRemote desktop runtime not found: $exe"
}
if (Test-Path -LiteralPath $appAsar) {
  throw "app.asar already exists; refusing to overwrite it: $appAsar"
}

$backupToRestore = $null
if (Test-Path -LiteralPath $legacyBackup) {
  $backupToRestore = $legacyBackup
} else {
  $candidate = Get-ChildItem -LiteralPath $resources -Filter 'app.asar.legacy-backup-*' -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending |
    Select-Object -First 1
  if ($candidate) {
    $backupToRestore = $candidate.FullName
  }
}
if (-not $backupToRestore) {
  throw 'No legacy app.asar backup was found. Cannot roll back.'
}

$running = Get-Process -Name YanhuoRemote -ErrorAction SilentlyContinue | Where-Object { $_.Path -ieq $exe }
if ($running) {
  $running | Stop-Process -Force
  Start-Sleep -Milliseconds 800
}

if (Test-Path -LiteralPath $appDir) {
  $timestamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $v2Backup = Join-Path $resources "app.v2-rollback-backup-$timestamp"
  Move-Item -LiteralPath $appDir -Destination $v2Backup
  Write-Host "V2 app directory backed up to: $v2Backup"
}

Move-Item -LiteralPath $backupToRestore -Destination $appAsar
Write-Host 'Legacy YanhuoRemote app.asar restored.'
Write-Host 'The desktop and Start Menu shortcuts now load the legacy package again.'
