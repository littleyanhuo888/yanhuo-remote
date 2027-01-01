param(
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'Programs\YanhuoRemote'),
    [string]$BuiltDir = (Join-Path $PSScriptRoot '..\..\yanhuo-desktop\apps\desktop\release\win-unpacked'),
    [string]$GuardHomeDir = '',
    [string]$GuardHostDir = '',
    [string]$GuardTaskName = '',
    [switch]$SkipGuardInstall
)

$ErrorActionPreference = 'Stop'
$install = (Resolve-Path -LiteralPath $InstallDir).ProviderPath
$built = (Resolve-Path -LiteralPath $BuiltDir).ProviderPath
$desktopDir = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..\yanhuo-desktop\apps\desktop')).ProviderPath
$desktopBuild = Join-Path $desktopDir 'release'
$desktopCache = Join-Path $desktopDir '.cache'
$allowedUnderRelease = (Test-Path -LiteralPath $desktopBuild -PathType Container) -and
    $built.StartsWith(((Resolve-Path -LiteralPath $desktopBuild).ProviderPath) + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)
$allowedUnderCache = (Test-Path -LiteralPath $desktopCache -PathType Container) -and
    $built.StartsWith(((Resolve-Path -LiteralPath $desktopCache).ProviderPath) + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase) -and
    ($built -match '\\release\\win-unpacked$')
if (!$allowedUnderRelease -and !$allowedUnderCache) {
    throw 'BuiltDir must be an unpacked release under yanhuo-desktop/apps/desktop/release or an isolated .cache/*/release/win-unpacked candidate'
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
        'resources\resources\bin\hostd.exe',
        'resources\resources\bin\control-plane-manifest.json',
        'resources\resources\remote-host\host-service.js',
        'resources\resources\remote-host\runtime-manifest.json'
    )) {
        if (!(Test-Path -LiteralPath (Join-Path $directory $path) -PathType Leaf)) { throw "desktop file missing (stale or incomplete build): $path" }
    }
    $bin = Join-Path $resources 'resources\bin'
    $manifest = Get-Content -LiteralPath (Join-Path $bin 'control-plane-manifest.json') -Raw | ConvertFrom-Json
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $bin 'controld.exe')).Hash -ne $manifest.outputs.'controld.exe'.sha256) {
        throw 'controld.exe SHA-256 mismatch'
    }
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $bin 'hostd.exe')).Hash -ne $manifest.outputs.'hostd.exe'.sha256) {
        throw 'hostd.exe SHA-256 mismatch'
    }
    foreach ($blocked in 'app', 'yanhuo-v2-install.json') {
        if (Test-Path -LiteralPath (Join-Path $resources $blocked)) {
            throw "unexpected V2 mobile payload inside new desktop resources: $blocked"
        }
    }
}

function Get-ProbePort {
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    try {
        $listener.Start()
        return $listener.LocalEndpoint.Port
    } finally { $listener.Stop() }
}

function Get-ProbeCommands {
    foreach ($scheme in 'superset','paradev') {
        $path = "Software\Classes\$scheme\shell\open\command"
        $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($path)
        try {
            $entry = @{ Path = $path; Existed = $null -ne $key }
            if ($key -and ($key.GetValueNames() -contains '')) {
                $entry.Value = $key.GetValue('', $null, 'DoNotExpandEnvironmentNames')
                $entry.Kind = $key.GetValueKind('')
            }
            $entry
        } finally { if ($key) { $key.Dispose() } }
    }
}

function Restore-ProbeCommands($entries) {
    $failures = @()
    foreach ($entry in $entries) {
        $root = [Microsoft.Win32.Registry]::CurrentUser
        $key = $null
        try {
            if ($entry.ContainsKey('Value')) {
                $key = $root.CreateSubKey($entry.Path)
                $key.SetValue('', $entry.Value, $entry.Kind)
            } else {
                $key = $root.OpenSubKey($entry.Path, $true)
                if ($key) {
                    $key.DeleteValue('', $false)
                    if (!$entry.Existed -and !$key.ValueCount -and !$key.SubKeyCount) {
                        $root.DeleteSubKey($entry.Path, $false)
                    }
                }
            }
        } catch { $failures += $_ }
        finally { if ($key) { $key.Dispose() } }
    }
    if ($failures) { throw ($failures -join ', ') }
}

function Assert-DesktopHealth([string]$directory) {
    do { $port = Get-ProbePort } while ($port -eq 4881)
    do { $cdp = Get-ProbePort } while ($cdp -in 4881, $port)
    $profileDir = Join-Path ([IO.Path]::GetTempPath()) ("yanhuo-probe-" + [guid]::NewGuid())
    $info = [Diagnostics.ProcessStartInfo]::new((Join-Path $directory 'YanhuoRemote.exe'))
    $info.UseShellExecute = $false
    $info.WindowStyle = 'Hidden'
    $info.WorkingDirectory = $directory
    $vars = $info.EnvironmentVariables
    $vars.Remove('ELECTRON_RUN_AS_NODE')
    foreach ($key in 'USERPROFILE','HOME','YANHUO_DESKTOP_HOME') { $vars[$key] = $profileDir }
    $vars['APPDATA'] = Join-Path $profileDir 'AppData\Roaming'
    $vars['LOCALAPPDATA'] = Join-Path $profileDir 'AppData\Local'
    $vars['YANHUO_ISOLATED_TEST_MODE'] = '1'
    $vars['YANHUO_ISOLATED_TEST_CONTROL_PORT'] = "$port"
    $vars['YANHUO_ISOLATED_TEST_CDP_PORT'] = "$cdp"
    $vars['YH_CONTROLD_ADMIN_PASSWORD'] = [guid]::NewGuid().ToString('N')
    [IO.Directory]::CreateDirectory($vars['APPDATA']) | Out-Null
    [IO.Directory]::CreateDirectory($vars['LOCALAPPDATA']) | Out-Null
    $probe = $null
    $commands = Get-ProbeCommands
    try {
        $probe = [Diagnostics.Process]::Start($info)
        $watch = [Diagnostics.Stopwatch]::StartNew()
        while (!$probe.HasExited -and $watch.Elapsed.TotalSeconds -lt 45) {
            try {
                $health = Invoke-RestMethod "http://127.0.0.1:$port/healthz" -TimeoutSec 2 -MaximumRedirection 0
                if ($health.ok -eq $true -and $health.service -eq 'yanhuo-control' -and !$probe.HasExited) { return }
            } catch { }
            Start-Sleep -Milliseconds 300
        }
        throw "Isolated desktop failed health check on port $port"
    } finally {
        try {
            if ($probe -and !$probe.HasExited) {
                if ($PSVersionTable.PSVersion.Major -ge 7) { $probe.Kill($true) }
                else { & taskkill.exe /PID $probe.Id /T /F | Out-Null }
                $probe.WaitForExit(5000) | Out-Null
            }
        } finally { Restore-ProbeCommands $commands }
        if ((Split-Path $profileDir -Parent) -eq [IO.Path]::GetTempPath().TrimEnd('\') -and
            (Split-Path $profileDir -Leaf) -match '^yanhuo-probe-[0-9a-f-]{36}$') {
            Remove-Item -LiteralPath $profileDir -Recurse -Force -ErrorAction SilentlyContinue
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
Assert-DesktopHealth $built
$liveResources = Join-Path $install 'resources'
$liveExe = Join-Path $install 'YanhuoRemote.exe'
$lock = [IO.File]::Open((Join-Path $install '.desktop-install.lock'), [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
$stamp = (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)
$stage = Join-Path $install "desktop-update-$stamp"
$resourcesBackup = Join-Path $install "resources.original-backup-$stamp"
$exeBackup = Join-Path $install "YanhuoRemote.exe.original-backup-$stamp"
function Resolve-GuardHomeDir {
    param([string]$HomeDir)
    if (![string]::IsNullOrWhiteSpace($HomeDir)) { return $HomeDir }
    if ($env:YANHUO_DESKTOP_HOME) { return $env:YANHUO_DESKTOP_HOME }
    if ($env:SUPERSET_HOME_DIR) { return $env:SUPERSET_HOME_DIR }
    return (Join-Path $env:USERPROFILE '.yanhuo-desktop')
}

function Resolve-GuardInfo {
    param([string]$HomeDir)
    $resolved = Resolve-GuardHomeDir -HomeDir $HomeDir
    $guardPath = Join-Path $resolved 'guard.json'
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

$resourcesMoved = $false
$exeMoved = $false
$newResourcesLive = $false
$newExeLive = $false
$pausedGuard = $null

try {
    if (!(Test-Path -LiteralPath $liveResources -PathType Container) -or !(Test-Path -LiteralPath $liveExe -PathType Leaf)) {
        throw "existing desktop installation is incomplete: $install"
    }
    New-Item -ItemType Directory -Path $stage | Out-Null
    robocopy (Join-Path $built 'resources') (Join-Path $stage 'resources') /E /XJ /R:1 /W:1 /NFL /NDL /NJS /NJH | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "desktop resources staging failed: $LASTEXITCODE" }
    Copy-Item -LiteralPath (Join-Path $built 'YanhuoRemote.exe') -Destination $stage
    Assert-DesktopPackage $stage
    foreach ($path in 'YanhuoRemote.exe', 'resources\app.asar', 'resources\resources\bin\controld.exe', 'resources\resources\bin\hostd.exe') {
        if ((Get-FileHash -LiteralPath (Join-Path $built $path)).Hash -ne (Get-FileHash -LiteralPath (Join-Path $stage $path)).Hash) {
            throw "staged desktop file differs from the build: $path"
        }
    }

    $pausedGuard = Pause-HostGuard -HomeDir $GuardHomeDir -Reason 'desktop-install'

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

    if (!$SkipGuardInstall) {
        $resolvedHome = Resolve-GuardHomeDir -HomeDir $GuardHomeDir
        $targetHostDir = if ([string]::IsNullOrWhiteSpace($GuardHostDir)) { Join-Path $env:LOCALAPPDATA 'YanhuoHost' } else { $GuardHostDir }
        $newHostdExe = Join-Path $liveResources 'resources\bin\hostd.exe'
        $installArgs = @('guard', 'install', '--home', $resolvedHome, '--host-dir', $targetHostDir)
        if (![string]::IsNullOrWhiteSpace($GuardTaskName)) {
            $installArgs += @('--task-name', $GuardTaskName)
        }
        & $newHostdExe @installArgs
        if ($LASTEXITCODE -ne 0) {
            throw "hostd guard install failed (exit $LASTEXITCODE)"
        }
        [Console]::Out.WriteLine("guard task installed (hostDir=$targetHostDir)")

        if ($pausedGuard -and $pausedGuard.pid) {
            $oldPid = [int]$pausedGuard.pid
            $oldGuardProc = Get-Process -Id $oldPid -ErrorAction SilentlyContinue
            if ($oldGuardProc) {
                Stop-Process -Id $oldPid -Force -ErrorAction SilentlyContinue
                $oldGuardProc | Wait-Process -Timeout 5 -ErrorAction SilentlyContinue
            }
            $guardJsonPath = Join-Path $resolvedHome 'guard.json'
            if (Test-Path -LiteralPath $guardJsonPath -PathType Leaf) {
                try {
                    $curInfo = Get-Content -LiteralPath $guardJsonPath -Raw | ConvertFrom-Json
                    if ([int]$curInfo.pid -eq $oldPid) {
                        Remove-Item -LiteralPath $guardJsonPath -Force -ErrorAction SilentlyContinue
                    }
                } catch {}
            }
            $installedHostdExe = Join-Path $targetHostDir 'hostd.exe'
            $runArgs = @('guard', 'run', '--home', $resolvedHome)
            if (![string]::IsNullOrWhiteSpace($GuardTaskName)) {
                $runArgs += @('--task-name', $GuardTaskName)
            }
            Start-Process -FilePath $installedHostdExe -ArgumentList $runArgs -WindowStyle Hidden | Out-Null
            $deadline = (Get-Date).AddSeconds(10)
            $restarted = $false
            while ((Get-Date) -lt $deadline) {
                $nextInfo = Resolve-GuardInfo -HomeDir $resolvedHome
                if ($nextInfo -and [int]$nextInfo.pid -ne $oldPid) {
                    try {
                        $hdrs = @{ Authorization = "Bearer $($nextInfo.token)" }
                        Invoke-RestMethod -Uri "$($nextInfo.endpoint.TrimEnd('/'))/v1/status" -Headers $hdrs -TimeoutSec 2 | Out-Null
                        $restarted = $true
                        break
                    } catch {}
                }
                Start-Sleep -Milliseconds 150
            }
            if (!$restarted) {
                Write-Warning "Updated hostd guard did not report healthy within 10s"
            } else {
                [Console]::Out.WriteLine("guard restarted (new binary)")
            }
            $pausedGuard = $null
        }
    }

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
    Resume-HostGuard -Info $pausedGuard
    $lock.Dispose()
    if ((Test-Path -LiteralPath $stage -PathType Container) -and !(Get-ChildItem -LiteralPath $stage -Force | Select-Object -First 1)) {
        Remove-Item -LiteralPath $stage -ErrorAction SilentlyContinue
    }
}

exit 0
