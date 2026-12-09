param(
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'Programs\YanhuoRemote'),
    [string]$BuiltDir = (Join-Path $PSScriptRoot '..\..\paradev-build\apps\desktop\release\win-unpacked')
)

$ErrorActionPreference = 'Stop'
$install = $InstallDir
$built = $BuiltDir

if (!(Test-Path (Join-Path $built 'resources\app.asar'))) {
    throw "built app.asar missing: $built"
}
if (!(Test-Path (Join-Path $install 'resources'))) {
    throw "install resources missing: $install"
}

$running = Get-Process YanhuoRemote -ErrorAction SilentlyContinue
if ($running) {
    $running | Stop-Process -Force
    Start-Sleep 2
}

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$resBackup = Join-Path $install ("resources.original-backup-" + $stamp)
$exeBackup = Join-Path $install ("YanhuoRemote.exe.original-backup-" + $stamp)

Rename-Item -LiteralPath (Join-Path $install 'resources') -NewName (Split-Path $resBackup -Leaf)
Copy-Item -LiteralPath (Join-Path $install 'YanhuoRemote.exe') -Destination $exeBackup

robocopy (Join-Path $built 'resources') (Join-Path $install 'resources') /E /NFL /NDL /NJH /NJS | Out-Null
if ($LASTEXITCODE -ge 8) {
    throw "robocopy resources failed: $LASTEXITCODE"
}

Copy-Item -LiteralPath (Join-Path $built 'YanhuoRemote.exe') -Destination (Join-Path $install 'YanhuoRemote.exe') -Force

Write-Output "installed backup=$resBackup exeBackup=$exeBackup"
Write-Output ("asar bytes=" + (Get-Item (Join-Path $install 'resources\app.asar')).Length)
