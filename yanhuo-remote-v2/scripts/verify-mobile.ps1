#requires -Version 5.1
<#
.SYNOPSIS
  YanhuoRemote V2 mobile/web acceptance verifier for Windows.

.DESCRIPTION
  Runs the frozen contract checks, redline scans, Go vet/race tests, web typecheck,
  web unit tests, production build, and Playwright E2E when a suite is present.
  The script never installs Playwright or any other dependency. Every step reports
  PASS, FAIL, or SKIP and writes command logs plus a JSON summary outside the repo.
#>
[CmdletBinding()]
param(
  [string]$RepoRoot = '',
  [string]$GoExe = '',
  [string]$GccExe = '',
  [string]$NodeExe = '',
  [string]$NpmCmd = '',
  [string]$LogDir = '',
  [int]$CommandTimeoutSeconds = 600,
  [int]$GoTestTimeoutSeconds = 2400
)

$ErrorActionPreference = 'Stop'
try {
  [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
} catch {
  # Console encoding is cosmetic; verification must continue in legacy consoles.
}

$script:Results = New-Object 'System.Collections.Generic.List[object]'
$script:Utf8Bom = New-Object System.Text.UTF8Encoding($true)

function Write-Utf8File {
  param(
    [string]$Path,
    [string]$Text
  )
  [System.IO.File]::WriteAllText($Path, $Text, $script:Utf8Bom)
}

function Add-Result {
  param(
    [string]$Name,
    [string]$Status,
    [string]$Detail = '',
    [string]$Command = '',
    [int]$ExitCode = -1,
    [string]$LogPath = ''
  )

  $item = [pscustomobject]@{
    name = $Name
    status = $Status.ToUpperInvariant()
    detail = $Detail
    command = $Command
    exitCode = $ExitCode
    logPath = $LogPath
  }
  [void]$script:Results.Add($item)

  $color = 'Yellow'
  if ($item.status -eq 'PASS') {
    $color = 'Green'
  } elseif ($item.status -eq 'FAIL') {
    $color = 'Red'
  }
  Write-Host ("[{0}] {1}" -f $item.status, $item.name) -ForegroundColor $color
  if ($Detail) {
    Write-Host ("  {0}" -f $Detail)
  }
  if ($Command) {
    Write-Host ("  cmd: {0}" -f $Command)
  }
  if ($LogPath) {
    Write-Host ("  log: {0}" -f $LogPath)
  }
}

function Quote-ProcessArgument {
  param([string]$Value)
  if ($null -eq $Value -or $Value.Length -eq 0) {
    return '""'
  }
  if ($Value -notmatch '[\s"]') {
    return $Value
  }
  $escaped = $Value -replace '(\\+)"', '$1$1\"'
  $escaped = $escaped -replace '(\\+)$', '$1$1'
  return '"' + $escaped + '"'
}

function Join-ProcessArguments {
  param([string[]]$Arguments)
  if ($null -eq $Arguments -or $Arguments.Count -eq 0) {
    return ''
  }
  $parts = @()
  foreach ($argument in $Arguments) {
    $parts += (Quote-ProcessArgument -Value $argument)
  }
  return ($parts -join ' ')
}

function Get-FirstFailureLine {
  param([string]$Text)
  if ([string]::IsNullOrWhiteSpace($Text)) {
    return ''
  }
  $lines = $Text -split "`r?`n"
  $patterns = @(
    '^--- FAIL:',
    '^FAIL\b',
    'error TS[0-9]+',
    '^# ',
    'AssertionError',
    'Error:',
    'error:',
    'cannot find',
    'panic:'
  )
  foreach ($pattern in $patterns) {
    foreach ($line in $lines) {
      $clean = $line -replace "$([char]27)\[[0-9;]*m", ''
      $clean = $clean.Trim()
      if ($clean -match $pattern) {
        $clean = $clean -replace '\s+', ' '
        if ($clean.Length -gt 240) {
          return $clean.Substring(0, 240) + '...'
        }
        return $clean
      }
    }
  }
  foreach ($line in $lines) {
    $clean = $line -replace "$([char]27)\[[0-9;]*m", ''
    $clean = $clean.Trim()
    if ($clean) {
      $clean = $clean -replace '\s+', ' '
      if ($clean.Length -gt 240) {
        return $clean.Substring(0, 240) + '...'
      }
      return $clean
    }
  }
  return ''
}

function Invoke-ExternalProcess {
  param(
    [string]$Name,
    [string]$FilePath,
    [string[]]$Arguments,
    [string]$WorkingDirectory,
    [string]$LogPath,
    [hashtable]$Environment = $null,
    [int]$TimeoutSeconds = 600
  )

  $argumentText = Join-ProcessArguments -Arguments $Arguments
  $displayCommand = '"' + $FilePath + '"'
  if ($argumentText) {
    $displayCommand = $displayCommand + ' ' + $argumentText
  }
  Write-Host ("[RUN] {0}" -f $Name)
  Write-Host ("  cmd: {0}" -f $displayCommand)
  Write-Host ("  cwd: {0}" -f $WorkingDirectory)

  $stdoutText = ''
  $stderrText = ''
  $exitCode = -1
  $timedOut = $false
  $startError = ''
  $elapsedMs = 0
  $stopwatch = [System.Diagnostics.Stopwatch]::StartNew()
  $process = New-Object System.Diagnostics.Process

  try {
    $startInfo = New-Object System.Diagnostics.ProcessStartInfo
    $startInfo.FileName = $FilePath
    $startInfo.Arguments = $argumentText
    $startInfo.WorkingDirectory = $WorkingDirectory
    $startInfo.UseShellExecute = $false
    $startInfo.RedirectStandardOutput = $true
    $startInfo.RedirectStandardError = $true
    $startInfo.CreateNoWindow = $true
    $startInfo.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $startInfo.StandardErrorEncoding = [System.Text.Encoding]::UTF8
    if ($null -ne $Environment) {
      foreach ($key in $Environment.Keys) {
        if ($null -eq $Environment[$key]) {
          [void]$startInfo.EnvironmentVariables.Remove($key)
        } else {
          $startInfo.EnvironmentVariables[$key] = [string]$Environment[$key]
        }
      }
    }
    $process.StartInfo = $startInfo

    [void]$process.Start()
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    $timeoutMs = [Math]::Max(1, $TimeoutSeconds) * 1000
    $exited = $process.WaitForExit($timeoutMs)
    if (-not $exited) {
      $timedOut = $true
      try {
        $process.Kill()
      } catch {
        # The process may have exited between the timeout and Kill().
      }
    }
    $process.WaitForExit()
    try {
      $stdoutText = $stdoutTask.Result
    } catch {
      $stdoutText = ''
    }
    try {
      $stderrText = $stderrTask.Result
    } catch {
      $stderrText = ''
    }
    if (-not $timedOut) {
      $exitCode = $process.ExitCode
    }
  } catch {
    $startError = $_.Exception.Message
    try {
      if ($null -ne $process -and -not $process.HasExited) {
        $process.Kill()
      }
    } catch {
      # Best effort cleanup only.
    }
  } finally {
    $stopwatch.Stop()
    $elapsedMs = [int]$stopwatch.ElapsedMilliseconds
    try {
      $process.Dispose()
    } catch {
      # Dispose failure is irrelevant to the command result.
    }
  }

  $environmentText = ''
  if ($null -ne $Environment -and $Environment.Count -gt 0) {
    $pairs = @()
    foreach ($key in ($Environment.Keys | Sort-Object)) {
      $pairs += ($key + '=' + [string]$Environment[$key])
    }
    $environmentText = ($pairs -join '; ')
  }

  $logText = @(
    ('name: ' + $Name),
    ('command: ' + $displayCommand),
    ('cwd: ' + $WorkingDirectory),
    ('environment-overrides: ' + $environmentText),
    ('exitCode: ' + $exitCode),
    ('timedOut: ' + $timedOut),
    ('startError: ' + $startError),
    ('elapsedMs: ' + $elapsedMs),
    '',
    '--- STDOUT ---',
    $stdoutText,
    '',
    '--- STDERR ---',
    $stderrText
  ) -join "`r`n"
  Write-Utf8File -Path $LogPath -Text $logText

  return [pscustomobject]@{
    Name = $Name
    Command = $displayCommand
    ExitCode = $exitCode
    TimedOut = $timedOut
    StartError = $startError
    ElapsedMs = $elapsedMs
    Stdout = $stdoutText
    Stderr = $stderrText
    LogPath = $LogPath
  }
}

function Get-SafeFileName {
  param([string]$Name)
  return ($Name -replace '[^A-Za-z0-9_.-]', '_')
}

function Invoke-CommandStep {
  param(
    [string]$Name,
    [string]$FilePath,
    [string[]]$Arguments,
    [string]$WorkingDirectory,
    [hashtable]$Environment = $null,
    [int]$TimeoutSeconds = 600,
    [string]$PassDetail = ''
  )

  $logPath = Join-Path $script:LogDir ((Get-SafeFileName -Name $Name) + '.log')
  $run = Invoke-ExternalProcess -Name $Name -FilePath $FilePath -Arguments $Arguments -WorkingDirectory $WorkingDirectory -LogPath $logPath -Environment $Environment -TimeoutSeconds $TimeoutSeconds
  if ($run.ExitCode -eq 0) {
    $detail = if ($PassDetail) { $PassDetail } else { 'exit 0' }
    $detail = $detail + ('; elapsed ' + [math]::Round($run.ElapsedMs / 1000.0, 1) + 's')
    Add-Result -Name $Name -Status 'PASS' -Detail $detail -Command $run.Command -ExitCode $run.ExitCode -LogPath $run.LogPath
  } else {
    $first = Get-FirstFailureLine -Text $run.Stderr
    if (-not $first) {
      $first = Get-FirstFailureLine -Text $run.Stdout
    }
    if ($run.TimedOut) {
      $first = 'timeout after ' + $TimeoutSeconds + 's' + $(if ($first) { '; ' + $first } else { '' })
    } elseif ($run.StartError) {
      $first = 'process start failed: ' + $run.StartError
    }
    if (-not $first) {
      $first = 'no diagnostic output captured'
    }
    Add-Result -Name $Name -Status 'FAIL' -Detail ('exit ' + $run.ExitCode + '; first: ' + $first) -Command $run.Command -ExitCode $run.ExitCode -LogPath $run.LogPath
  }
  return $run
}

function Resolve-CommandPath {
  param([string]$CommandName)
  $command = Get-Command -Name $CommandName -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($null -ne $command) {
    return $command.Source
  }
  return ''
}

function Resolve-ExplicitOrDefaultPath {
  param(
    [string]$ExplicitPath,
    [string[]]$Candidates
  )
  if ($ExplicitPath) {
    if (Test-Path -LiteralPath $ExplicitPath -PathType Leaf) {
      return (Resolve-Path -LiteralPath $ExplicitPath).ProviderPath
    }
    return ''
  }
  foreach ($candidate in $Candidates) {
    if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
      return (Resolve-Path -LiteralPath $candidate).ProviderPath
    }
  }
  return ''
}

function Resolve-GoExecutable {
  param([string]$ExplicitPath)
  $candidates = @(
    'C:\Go\bin\go.exe',
    (Resolve-CommandPath -CommandName 'go.exe'),
    (Resolve-CommandPath -CommandName 'go')
  )
  return (Resolve-ExplicitOrDefaultPath -ExplicitPath $ExplicitPath -Candidates $candidates)
}

function Resolve-NodeExecutable {
  param([string]$ExplicitPath)
  $candidates = @(
    (Resolve-CommandPath -CommandName 'node.exe'),
    (Resolve-CommandPath -CommandName 'node')
  )
  return (Resolve-ExplicitOrDefaultPath -ExplicitPath $ExplicitPath -Candidates $candidates)
}

function Resolve-NpmExecutable {
  param(
    [string]$ExplicitPath,
    [string]$NodePath
  )
  $candidates = @()
  if ($NodePath) {
    $candidates += (Join-Path (Split-Path -Parent $NodePath) 'npm.cmd')
  }
  $candidates += (Resolve-CommandPath -CommandName 'npm.cmd')
  $candidates += (Resolve-CommandPath -CommandName 'npm')
  return (Resolve-ExplicitOrDefaultPath -ExplicitPath $ExplicitPath -Candidates $candidates)
}

function Resolve-GccExecutable {
  param([string]$ExplicitPath)
  $candidates = @()
  if ($env:CC) {
    $candidates += $env:CC
  }
  $candidates += (Resolve-CommandPath -CommandName 'gcc.exe')
  $candidates += (Resolve-CommandPath -CommandName 'gcc')
  $resolved = Resolve-ExplicitOrDefaultPath -ExplicitPath $ExplicitPath -Candidates $candidates
  if ($resolved) {
    return $resolved
  }

  $packagesRoot = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages'
  if (Test-Path -LiteralPath $packagesRoot) {
    $fallback = Get-ChildItem -Path (Join-Path $packagesRoot 'BrechtSanders.WinLibs.POSIX.UCRT*\mingw64\bin\gcc.exe') -ErrorAction SilentlyContinue | Sort-Object -Property FullName -Descending | Select-Object -First 1
    if ($null -ne $fallback) {
      return $fallback.FullName
    }
  }
  return ''
}

function Test-ContractHash {
  param(
    [string]$Name,
    [string]$Path,
    [string]$ExpectedHash
  )
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
    Add-Result -Name $Name -Status 'FAIL' -Detail ('missing file: ' + $Path)
    return
  }
  $actual = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actual -eq $ExpectedHash.ToLowerInvariant()) {
    Add-Result -Name $Name -Status 'PASS' -Detail $actual
  } else {
    Add-Result -Name $Name -Status 'FAIL' -Detail ('expected ' + $ExpectedHash.ToLowerInvariant() + '; actual ' + $actual)
  }
}

function Test-DangerousHtmlScan {
  param([string]$WebSrcDir)
  $bad = New-Object 'System.Collections.Generic.List[string]'
  $files = Get-ChildItem -LiteralPath $WebSrcDir -Recurse -File -Include '*.ts', '*.tsx' | Where-Object {
    $_.FullName -notmatch '__tests__' -and $_.Name -notmatch '\.test\.'
  }
  $scanned = 0
  foreach ($file in $files) {
    $scanned += 1
    $lineNumber = 0
    foreach ($line in (Get-Content -LiteralPath $file.FullName)) {
      $lineNumber += 1
      if (($line -match 'dangerouslySetInnerHTML\s*=') -or ($line -match '\.\s*innerHTML\s*=')) {
        [void]$bad.Add($file.FullName + ':' + $lineNumber)
      }
    }
  }
  if ($bad.Count -eq 0) {
    Add-Result -Name 'redline-no-dangerous-html' -Status 'PASS' -Detail ('scanned ' + $scanned + ' production ts/tsx files; no innerHTML/dangerouslySetInnerHTML assignment')
  } else {
    Add-Result -Name 'redline-no-dangerous-html' -Status 'FAIL' -Detail ('dangerous HTML assignment candidates: ' + ($bad.ToArray() -join ', '))
  }
}

function Test-RelayEventsNoDirectFilePersistence {
  param([string]$EventsPath)
  if (-not (Test-Path -LiteralPath $EventsPath -PathType Leaf)) {
    Add-Result -Name 'redline-relay-events-no-file-persistence' -Status 'FAIL' -Detail ('missing file: ' + $EventsPath)
    return
  }
  $text = [System.IO.File]::ReadAllText($EventsPath)
  $patterns = @('os\.WriteFile', 'ioutil\.WriteFile', 'os\.Create\(', 'os\.OpenFile\(')
  $hits = @()
  foreach ($pattern in $patterns) {
    if ($text -match $pattern) {
      $hits += $pattern
    }
  }
  if ($hits.Count -eq 0) {
    Add-Result -Name 'redline-relay-events-no-file-persistence' -Status 'PASS' -Detail 'internal/relay/events.go contains no direct os file write/create/open persistence calls'
  } else {
    Add-Result -Name 'redline-relay-events-no-file-persistence' -Status 'FAIL' -Detail ('file persistence API candidates in events.go: ' + ($hits -join ', '))
  }
}

function Test-DesktopInstallGuard {
  param([string]$InstallerPath)
  if (-not (Test-Path -LiteralPath $InstallerPath -PathType Leaf)) {
    Add-Result -Name 'redline-desktop-install-guard' -Status 'FAIL' -Detail ('missing file: ' + $InstallerPath)
    return
  }
  $text = [System.IO.File]::ReadAllText($InstallerPath)
  if ($text.Contains('Programs\YanhuoRemote') -and $text.Contains('must never be installed into')) {
    Add-Result -Name 'redline-desktop-install-guard' -Status 'PASS' -Detail 'install-desktop-package.ps1 still contains the Programs\YanhuoRemote hard guard'
  } else {
    Add-Result -Name 'redline-desktop-install-guard' -Status 'FAIL' -Detail 'install-desktop-package.ps1 hard guard text not found'
  }
}

function Invoke-PlaywrightStep {
  param(
    [string]$WebDir,
    [string]$NpmPath,
    [int]$TimeoutSeconds
  )
  $playwrightPackage = Join-Path $WebDir 'node_modules\@playwright\test\package.json'
  if (-not (Test-Path -LiteralPath $playwrightPackage -PathType Leaf)) {
    Add-Result -Name 'web-playwright-e2e' -Status 'SKIP' -Detail '@playwright/test is not installed in web/node_modules; per redline policy the verifier does not install it'
    return
  }
  $configs = Get-ChildItem -LiteralPath $WebDir -File -Filter 'playwright.config.*' -ErrorAction SilentlyContinue
  if ($null -eq $configs -or $configs.Count -eq 0) {
    Add-Result -Name 'web-playwright-e2e' -Status 'SKIP' -Detail 'Playwright package exists but no web/playwright.config.* suite was found'
    return
  }
  if (-not $NpmPath) {
    Add-Result -Name 'web-playwright-e2e' -Status 'SKIP' -Detail 'Playwright suite exists but npm executable was not resolved'
    return
  }
  [void](Invoke-CommandStep -Name 'web-playwright-e2e' -FilePath $NpmPath -Arguments @('exec', '--', 'playwright', 'test') -WorkingDirectory $WebDir -TimeoutSeconds $TimeoutSeconds -PassDetail 'Playwright E2E completed')
}

$script:StartedAt = Get-Date
if (-not $RepoRoot) {
  $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
  $RepoRoot = Split-Path -Parent $scriptDir
}
$script:RepoRoot = (Resolve-Path -LiteralPath $RepoRoot).ProviderPath
$script:WebDir = Join-Path $script:RepoRoot 'web'
$script:GoModPath = Join-Path $script:RepoRoot 'go.mod'
$script:WebPackagePath = Join-Path $script:WebDir 'package.json'

if (-not $LogDir) {
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $LogDir = Join-Path $env:TEMP ('yanhuo-verify-mobile-' + $stamp + '-' + $PID)
}
if (-not (Test-Path -LiteralPath $LogDir)) {
  [void](New-Item -ItemType Directory -Path $LogDir -Force)
}
$script:LogDir = (Resolve-Path -LiteralPath $LogDir).ProviderPath

Write-Host 'YanhuoRemote V2 mobile acceptance verifier'
Write-Host ('repo: ' + $script:RepoRoot)
Write-Host ('logs: ' + $script:LogDir)

if (-not (Test-Path -LiteralPath $script:GoModPath -PathType Leaf)) {
  Add-Result -Name 'repo-layout' -Status 'FAIL' -Detail ('go.mod not found: ' + $script:GoModPath)
} elseif (-not (Test-Path -LiteralPath $script:WebPackagePath -PathType Leaf)) {
  Add-Result -Name 'repo-layout' -Status 'FAIL' -Detail ('web/package.json not found: ' + $script:WebPackagePath)
} else {
  Add-Result -Name 'repo-layout' -Status 'PASS' -Detail 'go.mod and web/package.json present'
}

$goPath = Resolve-GoExecutable -ExplicitPath $GoExe
if ($goPath) {
  Add-Result -Name 'prereq-go' -Status 'PASS' -Detail $goPath
} else {
  Add-Result -Name 'prereq-go' -Status 'FAIL' -Detail 'Go executable not found; use -GoExe or install C:\Go\bin\go.exe'
}

$nodePath = Resolve-NodeExecutable -ExplicitPath $NodeExe
if ($nodePath) {
  Add-Result -Name 'prereq-node' -Status 'PASS' -Detail $nodePath
} else {
  Add-Result -Name 'prereq-node' -Status 'FAIL' -Detail 'node executable not found; use -NodeExe'
}

$npmPath = Resolve-NpmExecutable -ExplicitPath $NpmCmd -NodePath $nodePath
if ($npmPath) {
  Add-Result -Name 'prereq-npm' -Status 'PASS' -Detail $npmPath
} else {
  Add-Result -Name 'prereq-npm' -Status 'FAIL' -Detail 'npm.cmd not found; use -NpmCmd'
}

$gccPath = Resolve-GccExecutable -ExplicitPath $GccExe
if ($gccPath) {
  Add-Result -Name 'prereq-gcc' -Status 'PASS' -Detail $gccPath
} else {
  Add-Result -Name 'prereq-gcc' -Status 'FAIL' -Detail 'gcc not found in -GccExe/CC/PATH or WinLibs fallback; go race will be skipped'
}

Test-ContractHash -Name 'contract-hash-mobile-v2' -Path (Join-Path $script:RepoRoot 'internal\protocol\mobile_v2.go') -ExpectedHash '4b51b4f12a7d5e43f0326168ef59cb4ba8ce286cf39d9814f470cb987eeb679c'
Test-ContractHash -Name 'contract-hash-web-types' -Path (Join-Path $script:WebDir 'src\lib\types.ts') -ExpectedHash '00314c64cab568563e13ec0b7bb54fa66837bb7306c704f5aa2bb63c4419c32a'

Test-DangerousHtmlScan -WebSrcDir (Join-Path $script:WebDir 'src')
Test-RelayEventsNoDirectFilePersistence -EventsPath (Join-Path $script:RepoRoot 'internal\relay\events.go')
Test-DesktopInstallGuard -InstallerPath (Join-Path $script:RepoRoot 'scripts\install-desktop-package.ps1')

if ($goPath -and (Test-Path -LiteralPath $script:GoModPath -PathType Leaf)) {
  [void](Invoke-CommandStep -Name 'go-vet' -FilePath $goPath -Arguments @('vet', './...') -WorkingDirectory $script:RepoRoot -TimeoutSeconds $CommandTimeoutSeconds -PassDetail 'go vet ./... completed')

  if ($gccPath) {
    $gccDir = Split-Path -Parent $gccPath
    $raceEnvironment = @{
      CGO_ENABLED = '1'
      CC = $gccPath
      PATH = $gccDir + ';' + $env:PATH
    }
    $raceRun = Invoke-CommandStep -Name 'go-test-race' -FilePath $goPath -Arguments @('test', '-race', '-count=1', './...') -WorkingDirectory $script:RepoRoot -Environment $raceEnvironment -TimeoutSeconds $GoTestTimeoutSeconds -PassDetail 'go test -race -count=1 ./... completed with CGO_ENABLED=1'
    if ($raceRun.ExitCode -ne 0) {
      $raceLogText = ''
      if (Test-Path -LiteralPath $raceRun.LogPath -PathType Leaf) {
        $raceLogText = [System.IO.File]::ReadAllText($raceRun.LogPath)
      }
      if ($raceLogText.Contains('TestBotStreamingTurnCompletesWithThinking')) {
        Write-Host '  note: TestBotStreamingTurnCompletesWithThinking appears in the failure log; it is reported as a real failure and is not excluded or hidden.'
      }
    }
  } else {
    Add-Result -Name 'go-test-race' -Status 'SKIP' -Detail 'gcc unavailable, so the race runtime cannot link; install WinLibs gcc or pass -GccExe'
  }
} else {
  Add-Result -Name 'go-vet' -Status 'SKIP' -Detail 'Go executable or go.mod unavailable'
  Add-Result -Name 'go-test-race' -Status 'SKIP' -Detail 'Go executable or go.mod unavailable'
}

if ($npmPath -and (Test-Path -LiteralPath $script:WebPackagePath -PathType Leaf)) {
  [void](Invoke-CommandStep -Name 'web-typecheck' -FilePath $npmPath -Arguments @('run', 'typecheck') -WorkingDirectory $script:WebDir -TimeoutSeconds $CommandTimeoutSeconds -PassDetail 'npm run typecheck completed')
  [void](Invoke-CommandStep -Name 'web-test' -FilePath $npmPath -Arguments @('test', '--', '--run') -WorkingDirectory $script:WebDir -TimeoutSeconds $CommandTimeoutSeconds -PassDetail 'npm test -- --run completed')
  [void](Invoke-CommandStep -Name 'web-build' -FilePath $npmPath -Arguments @('run', 'build') -WorkingDirectory $script:WebDir -TimeoutSeconds $CommandTimeoutSeconds -PassDetail 'npm run build completed')
} else {
  Add-Result -Name 'web-typecheck' -Status 'SKIP' -Detail 'npm executable or web/package.json unavailable'
  Add-Result -Name 'web-test' -Status 'SKIP' -Detail 'npm executable or web/package.json unavailable'
  Add-Result -Name 'web-build' -Status 'SKIP' -Detail 'npm executable or web/package.json unavailable'
}

Invoke-PlaywrightStep -WebDir $script:WebDir -NpmPath $npmPath -TimeoutSeconds $CommandTimeoutSeconds

$passCount = 0
$failCount = 0
$skipCount = 0
foreach ($result in $script:Results) {
  if ($result.status -eq 'PASS') {
    $passCount += 1
  } elseif ($result.status -eq 'FAIL') {
    $failCount += 1
  } elseif ($result.status -eq 'SKIP') {
    $skipCount += 1
  }
}
$overall = if ($failCount -eq 0) { 'PASS' } else { 'FAIL' }
$finishedAt = Get-Date
$summary = [pscustomobject]@{
  overall = $overall
  startedAt = $script:StartedAt.ToUniversalTime().ToString('o')
  finishedAt = $finishedAt.ToUniversalTime().ToString('o')
  durationSeconds = [math]::Round(($finishedAt - $script:StartedAt).TotalSeconds, 3)
  repoRoot = $script:RepoRoot
  logDir = $script:LogDir
  passCount = $passCount
  failCount = $failCount
  skipCount = $skipCount
  results = $script:Results.ToArray()
}
$summaryPath = Join-Path $script:LogDir 'verify-mobile-summary.json'
Write-Utf8File -Path $summaryPath -Text ($summary | ConvertTo-Json -Depth 8)

Write-Host ''
Write-Host ('SUMMARY: PASS={0} FAIL={1} SKIP={2}' -f $passCount, $failCount, $skipCount)
Write-Host ('OVERALL: ' + $overall)
Write-Host ('summary: ' + $summaryPath)

if ($failCount -eq 0) {
  exit 0
}
exit 1
