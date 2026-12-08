$ErrorActionPreference = 'Stop'
$install = 'C:\Users\华为\AppData\Local\Programs\YanhuoRemote'
$built = 'D:\我下载的\vibe coding\远程访问Windows临时魔改版\yanhuo remote\paradev-build\apps\desktop\release\win-unpacked'

if (!(Test-Path (Join-Path $built 'resources\app.asar'))) {
    throw 'built app.asar missing'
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
