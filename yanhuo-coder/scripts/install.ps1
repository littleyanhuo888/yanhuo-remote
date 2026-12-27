param(
  [string]$BinDir = (Join-Path $HOME ".yanhuo-coder\bin"),
  [string]$Source = "",
  [switch]$NoPath,
  [switch]$DryRun,
  [switch]$Uninstall,
  [switch]$Json
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)

function Normalize-PathEntry {
  param([string]$Entry)
  if ([string]::IsNullOrWhiteSpace($Entry)) { return "" }
  $cleaned = $Entry.Trim().Trim('"').TrimEnd('\', '/')
  if ($cleaned -match '^[A-Za-z]:$') { $cleaned = "$cleaned\" }
  return ($cleaned -replace '/', '\').ToLowerInvariant()
}

function Update-UserPath {
  param(
    [string]$TargetDir,
    [ValidateSet("add", "remove")][string]$Action
  )
  $targetNorm = Normalize-PathEntry $TargetDir
  $targetExpandedNorm = Normalize-PathEntry ([Environment]::ExpandEnvironmentVariables($TargetDir))
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $true)
  if ($null -eq $key) {
    throw "Cannot open HKCU:\Environment registry key for writing."
  }
  $changed = $false
  try {
    $existing = $key.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    if ($null -eq $existing) { $existing = "" }
    $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
    try {
      $currentKind = $key.GetValueKind("Path")
      if ($currentKind -eq [Microsoft.Win32.RegistryValueKind]::String -or $currentKind -eq [Microsoft.Win32.RegistryValueKind]::ExpandString) {
        $kind = $currentKind
      }
    } catch {}

    $parts = @($existing -split ';' | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
    $matchesTarget = {
      param([string]$Entry)
      $n = Normalize-PathEntry $Entry
      $ne = Normalize-PathEntry ([Environment]::ExpandEnvironmentVariables($Entry))
      return ($n -eq $targetNorm -or $n -eq $targetExpandedNorm -or $ne -eq $targetNorm -or $ne -eq $targetExpandedNorm)
    }

    $matched = $false
    foreach ($part in $parts) {
      if (& $matchesTarget $part) {
        $matched = $true
        break
      }
    }

    if ($Action -eq "add" -and -not $matched) {
      $parts += $TargetDir
      $changed = $true
    } elseif ($Action -eq "remove" -and $matched) {
      $parts = @($parts | Where-Object { -not (& $matchesTarget $_) })
      $changed = $true
    }

    if ($changed) {
      $next = ($parts -join ';')
      $key.SetValue("Path", $next, $kind)
    }
  } finally {
    $key.Dispose()
  }

  if ($changed) {
    if (-not ("YanhuoEnvBroadcast" -as [type])) {
      Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class YanhuoEnvBroadcast {
  [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)]
  public static extern IntPtr SendMessageTimeout(
    IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam,
    uint fuFlags, uint uTimeout, out UIntPtr lpdwResult
  );
}
"@
    }
    $result = [UIntPtr]::Zero
    [void][YanhuoEnvBroadcast]::SendMessageTimeout(
      [IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, "Environment", 0x0002, 5000, [ref]$result
    )
  }

  return $changed
}

function Write-Result {
  param([hashtable]$Payload)
  if ($Json) {
    Write-Output ($Payload | ConvertTo-Json -Depth 4 -Compress)
    return
  }
  if ($Payload.action -eq "uninstall") {
    if ($Payload.dryRun) {
      Write-Host "[dry-run] Would remove $($Payload.destination)"
    } elseif ($Payload.removed) {
      Write-Host "Removed $($Payload.destination)"
    } else {
      Write-Host "No installed binary found at $($Payload.destination)"
    }
  } else {
    if ($Payload.dryRun) {
      Write-Host "[dry-run] Would install $($Payload.source) -> $($Payload.destination)"
    } elseif ($Payload.copied) {
      Write-Host "Installed $($Payload.source) -> $($Payload.destination)"
    } else {
      Write-Host "Binary already installed at $($Payload.destination)"
    }
  }
  Write-Host "PATH: $($Payload.pathDetail)"
  if (-not $Payload.dryRun -and -not $Payload.pathSkipped -and $Payload.pathUpdated) {
    Write-Host "Restart your terminal to pick up the updated User PATH."
  }
}

$resolvedBinDir = [System.IO.Path]::GetFullPath($BinDir)
$destination = Join-Path $resolvedBinDir "yanhuo.exe"

if ($Uninstall) {
  $exists = Test-Path -LiteralPath $destination
  if ($DryRun) {
    Write-Result @{
      action = "uninstall"
      ok = $true
      dryRun = $true
      binDir = $resolvedBinDir
      destination = $destination
      removed = $exists
      pathUpdated = $false
      pathSkipped = [bool]$NoPath
      pathDetail = if ($NoPath) { "PATH cleanup skipped (-NoPath)" } else { "would remove $resolvedBinDir from Windows User PATH if present" }
    }
    exit 0
  }

  $removed = $false
  if ($exists) {
    Remove-Item -LiteralPath $destination -Force
    $removed = $true
  }

  $pathUpdated = $false
  $pathDetail = "PATH cleanup skipped (-NoPath)"
  if (-not $NoPath) {
    $pathUpdated = Update-UserPath -TargetDir $resolvedBinDir -Action "remove"
    $pathDetail = if ($pathUpdated) { "removed $resolvedBinDir from User PATH (WM_SETTINGCHANGE broadcast sent)" } else { "$resolvedBinDir was not in User PATH" }
  }

  Write-Result @{
    action = "uninstall"
    ok = $true
    dryRun = $false
    binDir = $resolvedBinDir
    destination = $destination
    removed = $removed
    pathUpdated = $pathUpdated
    pathSkipped = [bool]$NoPath
    pathDetail = $pathDetail
  }
  exit 0
}

if ([string]::IsNullOrWhiteSpace($Source)) {
  $repoRoot = Split-Path -Parent $PSScriptRoot
  $Source = Join-Path $repoRoot "dist\windows-x64\yanhuo.exe"
}
$resolvedSource = [System.IO.Path]::GetFullPath($Source)
if (-not (Test-Path -LiteralPath $resolvedSource -PathType Leaf)) {
  throw "Compiled binary not found at $resolvedSource. Run 'bun run build:windows' first or pass -Source."
}

$sameFile = (Normalize-PathEntry $resolvedSource) -eq (Normalize-PathEntry $destination)
if ($DryRun) {
  Write-Result @{
    action = "install"
    ok = $true
    dryRun = $true
    source = $resolvedSource
    binDir = $resolvedBinDir
    destination = $destination
    copied = (-not $sameFile)
    pathUpdated = $false
    pathSkipped = [bool]$NoPath
    pathDetail = if ($NoPath) { "PATH registration skipped (-NoPath)" } else { "would ensure $resolvedBinDir is in Windows User PATH and broadcast WM_SETTINGCHANGE" }
  }
  exit 0
}

$copied = $false
if (-not $sameFile) {
  New-Item -ItemType Directory -Path $resolvedBinDir -Force | Out-Null
  $tempFile = Join-Path $resolvedBinDir (".yanhuo-install-$PID-$([guid]::NewGuid().ToString('N').Substring(0,8)).tmp")
  try {
    Copy-Item -LiteralPath $resolvedSource -Destination $tempFile -Force
    Move-Item -LiteralPath $tempFile -Destination $destination -Force
    $copied = $true
  } catch {
    if (Test-Path -LiteralPath $tempFile) { Remove-Item -LiteralPath $tempFile -Force -ErrorAction SilentlyContinue }
    throw
  }
}

$pathUpdated = $false
$pathDetail = "PATH registration skipped (-NoPath)"
if (-not $NoPath) {
  $pathUpdated = Update-UserPath -TargetDir $resolvedBinDir -Action "add"
  $pathDetail = if ($pathUpdated) { "added $resolvedBinDir to User PATH (WM_SETTINGCHANGE broadcast sent)" } else { "$resolvedBinDir is already in User PATH" }
}

Write-Result @{
  action = "install"
  ok = $true
  dryRun = $false
  source = $resolvedSource
  binDir = $resolvedBinDir
  destination = $destination
  copied = $copied
  pathUpdated = $pathUpdated
  pathSkipped = [bool]$NoPath
  pathDetail = $pathDetail
}
