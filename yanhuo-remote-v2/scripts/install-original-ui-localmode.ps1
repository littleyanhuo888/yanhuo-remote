param(
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'Programs\YanhuoRemote'),
    [string]$BuiltDir = (Join-Path $PSScriptRoot '..\..\paradev-build\apps\desktop\release\win-unpacked')
)

$ErrorActionPreference = 'Stop'
$install = (Resolve-Path -LiteralPath $InstallDir).ProviderPath
$built = (Resolve-Path -LiteralPath $BuiltDir).ProviderPath
$desktopDir = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..\paradev-build\apps\desktop')).ProviderPath
$desktopBuild = (Resolve-Path -LiteralPath (Join-Path $desktopDir 'release')).ProviderPath
$desktopCache = Join-Path $desktopDir '.cache'
$allowedUnderRelease = $built.StartsWith($desktopBuild + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)
$allowedUnderCache = (Test-Path -LiteralPath $desktopCache -PathType Container) -and
    $built.StartsWith(((Resolve-Path -LiteralPath $desktopCache).ProviderPath) + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase) -and
    ($built -match '\\release\\win-unpacked$')
if (!$allowedUnderRelease -and !$allowedUnderCache) {
    throw 'BuiltDir must be an unpacked release under paradev-build/apps/desktop/release or an isolated .cache/*/release/win-unpacked candidate'
}
if ($built -match '\\release\\latest(\\|$)') {
    throw "refusing to install from legacy stale cache path: $built"
}

function Assert-DesktopPackage([string]$directory) {
    $resources = Join-Path $directory 'resources'
    $asar = Get-Item -LiteralPath (Join-Path $resources 'app.asar')
    if ($asar.PSIsContainer -or $asar.Length -le 50MB) {
        throw "app.asar is not a full desktop IDE package at $directory"
    }
    foreach ($path in @(
        'YanhuoRemote.exe',
        'resources\resources\bin\controld.exe',
        'resources\resources\bin\control-plane-manifest.json',
        'resources\resources\remote-host\host-service.js',
        'resources\resources\remote-host\runtime-manifest.json'
    )) {
        if (!(Test-Path -LiteralPath (Join-Path $directory $path) -PathType Leaf)) { throw "desktop file missing (stale or incomplete build): $path" }
    }
    foreach ($blocked in 'app', 'yanhuo-v2-install.json') {
        if (Test-Path -LiteralPath (Join-Path $resources $blocked)) {
            throw "unexpected V2 mobile payload inside new desktop resources: $blocked"
        }
    }
}

Assert-DesktopPackage $built
$checkScript = Join-Path $desktopDir 'scripts\check-remote-host-runtime.ts'
$bunCmd = Get-Command bun -ErrorAction SilentlyContinue
if ($bunCmd -and (Test-Path -LiteralPath $checkScript -PathType Leaf)) {
    Push-Location $desktopDir
    try {
        & $bunCmd.Source run scripts/check-remote-host-runtime.ts --release $built --repo --linux
        if ($LASTEXITCODE -ne 0) {
            throw "packaged release integrity verification failed for $built (exit $LASTEXITCODE)"
        }
    } finally {
        Pop-Location
    }
}
$liveResources = Join-Path $install 'resources'
$liveExe = Join-Path $install 'YanhuoRemote.exe'
$lock = [IO.File]::Open((Join-Path $install '.desktop-install.lock'), [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
$stamp = (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)
$stage = Join-Path $install "desktop-update-$stamp"
$resourcesBackup = Join-Path $install "resources.original-backup-$stamp"
$exeBackup = Join-Path $install "YanhuoRemote.exe.original-backup-$stamp"
$resourcesMoved = $false
$exeMoved = $false
$newResourcesLive = $false
$newExeLive = $false

try {
    if (!(Test-Path -LiteralPath $liveResources -PathType Container) -or !(Test-Path -LiteralPath $liveExe -PathType Leaf)) {
        throw "existing desktop installation is incomplete: $install"
    }
    New-Item -ItemType Directory -Path $stage | Out-Null
    robocopy (Join-Path $built 'resources') (Join-Path $stage 'resources') /E /XJ /R:1 /W:1 /NFL /NDL /NJS /NJH | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "desktop resources staging failed: $LASTEXITCODE" }
    Copy-Item -LiteralPath (Join-Path $built 'YanhuoRemote.exe') -Destination $stage
    Assert-DesktopPackage $stage
    foreach ($path in 'YanhuoRemote.exe', 'resources\app.asar', 'resources\resources\bin\controld.exe') {
        if ((Get-FileHash -LiteralPath (Join-Path $built $path)).Hash -ne (Get-FileHash -LiteralPath (Join-Path $stage $path)).Hash) {
            throw "staged desktop file differs from the build: $path"
        }
    }

    $controlExe = Join-Path $liveResources 'resources\bin\controld.exe'
    $running = @(Get-Process YanhuoRemote, controld -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -in $liveExe, $controlExe })
    if ($running.Count -gt 0) {
        $running | Stop-Process -Force
        $running | Wait-Process -Timeout 10
    }

    Move-Item -LiteralPath $liveResources -Destination $resourcesBackup
    $resourcesMoved = $true
    Move-Item -LiteralPath $liveExe -Destination $exeBackup
    $exeMoved = $true
    Move-Item -LiteralPath (Join-Path $stage 'resources') -Destination $liveResources
    $newResourcesLive = $true
    Move-Item -LiteralPath (Join-Path $stage 'YanhuoRemote.exe') -Destination $liveExe
    $newExeLive = $true
    Assert-DesktopPackage $install

    Write-Output "installed backup=$resourcesBackup exeBackup=$exeBackup"
} catch {
    $installError = $_
    try {
        if ($newExeLive) { Move-Item -LiteralPath $liveExe -Destination (Join-Path $stage 'YanhuoRemote.exe') }
        if ($exeMoved) { Move-Item -LiteralPath $exeBackup -Destination $liveExe }
        if ($newResourcesLive) { Move-Item -LiteralPath $liveResources -Destination (Join-Path $stage 'resources') }
        if ($resourcesMoved) { Move-Item -LiteralPath $resourcesBackup -Destination $liveResources }
    } catch {
        throw "desktop update failed: $installError. Automatic rollback failed: $_. Backups: $resourcesBackup, $exeBackup"
    }
    throw $installError
} finally {
    $lock.Dispose()
    if ((Test-Path -LiteralPath $stage -PathType Container) -and !(Get-ChildItem -LiteralPath $stage -Force | Select-Object -First 1)) {
        Remove-Item -LiteralPath $stage -ErrorAction SilentlyContinue
    }
}

exit 0
