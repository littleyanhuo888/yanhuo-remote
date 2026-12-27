[CmdletBinding()]
param([string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'Programs\YanhuoRemote'))

$ErrorActionPreference = 'Stop'

$installRoot = (Resolve-Path -LiteralPath $InstallDir).ProviderPath
$exe = Join-Path $installRoot 'YanhuoRemote.exe'
$resources = Join-Path $installRoot 'resources'
$appDir = Join-Path $resources 'app'
$appAsar = Join-Path $resources 'app.asar'
$legacyBackup = Join-Path $resources 'app.asar.legacy-backup'

if (-not (Test-Path -LiteralPath $exe)) {
  throw "YanhuoRemote desktop runtime not found: $exe"
}
$pair = Get-ChildItem -LiteralPath $installRoot -Directory -Filter 'resources.original-backup-*' |
  Sort-Object Name -Descending | Where-Object {
    $suffix = $_.Name.Substring('resources.original-backup-'.Length)
    $suffix -match '^\d{8}-\d{6}(-[a-f0-9]+)?$' -and
      (Test-Path -LiteralPath "$exe.original-backup-$suffix" -PathType Leaf)
  } | Select-Object -First 1
if ($pair) {
  $stamp = $pair.Name.Substring('resources.original-backup-'.Length)
  $oldExe = "$exe.original-backup-$stamp"
  if (!(Test-Path -LiteralPath (Join-Path $pair.FullName 'app.asar') -PathType Leaf) -or
      (Test-Path -LiteralPath (Join-Path $pair.FullName 'app')) -or
      (Test-Path -LiteralPath (Join-Path $pair.FullName 'yanhuo-v2-install.json'))) {
    throw 'Unsafe or incomplete desktop backup'
  }
  $lock = [IO.File]::Open((Join-Path $installRoot '.desktop-install.lock'), 'OpenOrCreate','ReadWrite','None')
  $save = '.before-rollback-' + [guid]::NewGuid()
  $undo = [Collections.Stack]::new()
  try {
    foreach ($move in @(@($resources,"$resources$save"),@($exe,"$exe$save"),@($pair.FullName,$resources),@($oldExe,$exe))) {
      Move-Item -LiteralPath $move[0] -Destination $move[1]
      $undo.Push($move)
    }
    Write-Output "Restored $stamp. Previous version suffix $save"
  } catch {
    $failure = $_
    while ($undo.Count) {
      $move = $undo.Pop()
      Move-Item -LiteralPath $move[1] -Destination $move[0]
    }
    throw $failure
  } finally { $lock.Dispose() }
  return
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

if (Test-Path -LiteralPath $appDir) {
  $timestamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $v2Backup = Join-Path $resources "app.v2-rollback-backup-$timestamp"
  Move-Item -LiteralPath $appDir -Destination $v2Backup
  Write-Host "V2 app directory backed up to: $v2Backup"
}

try { Move-Item -LiteralPath $backupToRestore -Destination $appAsar }
catch {
  if ($v2Backup) { Move-Item -LiteralPath $v2Backup -Destination $appDir }
  throw
}
Write-Host 'Legacy YanhuoRemote app.asar restored.'
Write-Host 'The desktop and Start Menu shortcuts now load the legacy package again.'
