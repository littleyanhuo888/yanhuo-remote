[CmdletBinding()]
param(
  [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'Programs\YanhuoRemote'),
  [string]$GuardHomeDir = ''
)

function Resolve-GuardInfo {
  param([string]$HomeDir)
  if ([string]::IsNullOrWhiteSpace($HomeDir)) {
    if ($env:YANHUO_DESKTOP_HOME) { $HomeDir = $env:YANHUO_DESKTOP_HOME }
    elseif ($env:SUPERSET_HOME_DIR) { $HomeDir = $env:SUPERSET_HOME_DIR }
    else { $HomeDir = Join-Path $env:USERPROFILE '.yanhuo-desktop' }
  }
  $guardPath = Join-Path $HomeDir 'guard.json'
  if (!(Test-Path -LiteralPath $guardPath -PathType Leaf)) { return $null }
  try {
    $info = Get-Content -LiteralPath $guardPath -Raw | ConvertFrom-Json
    if (!$info.endpoint -or !$info.token) { return $null }
    return $info
  } catch { return $null }
}

function Pause-HostGuard {
  param([string]$HomeDir, [string]$Reason)
  $info = Resolve-GuardInfo -HomeDir $HomeDir
  if (!$info) { return $null }
  try {
    $headers = @{ Authorization = "Bearer $($info.token)" }
    $body = @{ reason = $Reason; ttlSeconds = 900; stopServices = $true; resumeChats = $true } | ConvertTo-Json
    Invoke-RestMethod -Method Post -Uri "$($info.endpoint.TrimEnd('/'))/v1/pause" -Headers $headers -ContentType 'application/json' -Body $body -TimeoutSec 15 | Out-Null
    [Console]::Out.WriteLine("guard paused ($Reason)")
    return $info
  } catch {
    Write-Warning "Failed to pause host guard: $_"
    return $null
  }
}

function Resume-HostGuard {
  param($Info)
  if (!$Info) { return }
  try {
    $headers = @{ Authorization = "Bearer $($Info.token)" }
    Invoke-RestMethod -Method Post -Uri "$($Info.endpoint.TrimEnd('/'))/v1/resume" -Headers $headers -ContentType 'application/json' -Body '{}' -TimeoutSec 15 | Out-Null
    [Console]::Out.WriteLine('guard resumed')
  } catch {
    Write-Warning "Failed to resume host guard: $_"
  }
}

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
  $pausedGuard = $null
  try {
    $pausedGuard = Pause-HostGuard -HomeDir $GuardHomeDir -Reason 'desktop-rollback'

    $controlExe = Join-Path $resources 'resources\bin\controld.exe'
    $hostdExe = Join-Path $resources 'resources\bin\hostd.exe'
    $running = @(Get-Process YanhuoRemote, controld, hostd -ErrorAction SilentlyContinue |
      Where-Object { $_.Path -in $exe, $controlExe, $hostdExe })
    if ($running.Count -gt 0) {
      $running | Stop-Process -Force -ErrorAction SilentlyContinue
      $running | Wait-Process -Timeout 10 -ErrorAction SilentlyContinue
    }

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
    $savedResources = "$resources$save"
    if ((Test-Path -LiteralPath $savedResources -PathType Container) -and !(Get-ChildItem -LiteralPath $savedResources -Force | Select-Object -First 1)) {
      Remove-Item -LiteralPath $savedResources -Force -ErrorAction SilentlyContinue
    }
    throw $failure
  } finally {
    Resume-HostGuard -Info $pausedGuard
    $lock.Dispose()
  }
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
