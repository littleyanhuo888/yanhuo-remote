[CmdletBinding()]
param(
    [ValidateSet('debug', 'release')]
    [string]$Mode = 'debug',

    # 传 https URL 进入远程模式；显式传空字符串 (-ServerUrl '') 可强制离线模式。
    [string]$ServerUrl,

    [int]$VersionCode = 0,
    [string]$VersionName = '',

    [switch]$SkipNpmInstall
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

function Write-Step {
    param([string]$Message)
    Write-Host "[YH-Mobile] $Message" -ForegroundColor Cyan
}

function Write-Warn {
    param([string]$Message)
    Write-Host "[YH-Mobile][警告] $Message" -ForegroundColor Yellow
}

function Normalize-MobileServerUrl {
    param([string]$Value)

    $uri = $null
    if (-not [System.Uri]::TryCreate($Value, [System.UriKind]::Absolute, [ref]$uri)) {
        throw 'YH_MOBILE_SERVER_URL/-ServerUrl 不是合法绝对 URL。生产模式请使用 https://host 形式。'
    }

    if ($uri.UserInfo) {
        throw '服务器 URL 禁止包含用户名/密码（userinfo）；不得把凭据写进客户端配置。'
    }
    if ($uri.Query -or $uri.Fragment) {
        throw '服务器 URL 禁止包含 query/hash；请只配置服务器 origin 或固定路径，避免泄漏 token。'
    }

    $hostName = $uri.Host.Trim('[', ']').ToLowerInvariant()
    $isLoopback = ($hostName -eq 'localhost' -or $hostName -eq '127.0.0.1' -or $hostName -eq '::1')
    if (-not $isLoopback) {
        $parsedIp = $null
        if ([System.Net.IPAddress]::TryParse($hostName, [ref]$parsedIp)) {
            $isLoopback = [System.Net.IPAddress]::IsLoopback($parsedIp)
        }
    }
    $isLoopbackHttp = ($uri.Scheme -eq 'http' -and $isLoopback)

    if ($uri.Scheme -ne 'https' -and -not $isLoopbackHttp) {
        throw '服务器 URL 仅允许 https://；http:// 仅限 localhost/127.0.0.1/[::1] 开发例外。'
    }

    return $uri.GetLeftPart([System.UriPartial]::Path).TrimEnd('/')
}

function Get-CommandPath {
    param([string[]]$Names)

    foreach ($name in $Names) {
        $command = Get-Command $name -ErrorAction SilentlyContinue
        if ($command -and $command.Source) {
            return $command.Source
        }
    }
    return $null
}

function Get-NodeMajorVersion {
    param([string]$NodeExe)

    try {
        $versionText = (& $NodeExe --version 2>$null | Out-String).Trim()
        if ($versionText -match '^v?(\d+)') {
            return [int]$Matches[1]
        }
    } catch {
        return 0
    }
    return 0
}

function Get-JavacMajorVersion {
    param([string]$JavacPath)

    try {
        $versionText = (& $JavacPath -version 2>&1 | Out-String)
        if ($versionText -match 'javac\s+(\d+)(?:\.(\d+))?') {
            $first = [int]$Matches[1]
            if ($first -eq 1 -and $Matches.Count -ge 3 -and $Matches[2]) {
                return [int]$Matches[2]
            }
            return $first
        }
    } catch {
        return 0
    }
    return 0
}

function Add-JavaCandidate {
    param(
        [System.Collections.ArrayList]$Candidates,
        [string]$Path
    )

    if (-not [string]::IsNullOrWhiteSpace($Path)) {
        [void]$Candidates.Add($Path)
    }
}

function Add-JavaCandidatesFromRoot {
    param(
        [System.Collections.ArrayList]$Candidates,
        [string]$Root
    )

    if ([string]::IsNullOrWhiteSpace($Root) -or -not (Test-Path -LiteralPath $Root -PathType Container)) {
        return
    }

    if (Test-Path -LiteralPath (Join-Path $Root 'bin\javac.exe') -PathType Leaf) {
        Add-JavaCandidate -Candidates $Candidates -Path $Root
    }

    $children = Get-ChildItem -LiteralPath $Root -Directory -ErrorAction SilentlyContinue
    foreach ($child in $children) {
        if (Test-Path -LiteralPath (Join-Path $child.FullName 'bin\javac.exe') -PathType Leaf) {
            Add-JavaCandidate -Candidates $Candidates -Path $child.FullName
        }

        $grandchildren = Get-ChildItem -LiteralPath $child.FullName -Directory -ErrorAction SilentlyContinue
        foreach ($grandchild in $grandchildren) {
            if (Test-Path -LiteralPath (Join-Path $grandchild.FullName 'bin\javac.exe') -PathType Leaf) {
                Add-JavaCandidate -Candidates $Candidates -Path $grandchild.FullName
            }
        }
    }
}

function Get-UniquePaths {
    param([string[]]$Paths)

    $seen = @{}
    $result = @()
    foreach ($path in $Paths) {
        if ([string]::IsNullOrWhiteSpace($path)) {
            continue
        }
        $key = $path.TrimEnd('\').ToLowerInvariant()
        if (-not $seen.ContainsKey($key)) {
            $seen[$key] = $true
            $result += $path
        }
    }
    return $result
}

function Find-Jdk21 {
    $candidateList = New-Object System.Collections.ArrayList
    Add-JavaCandidate -Candidates $candidateList -Path ([Environment]::GetEnvironmentVariable('JAVA_HOME', 'Process'))
    Add-JavaCandidate -Candidates $candidateList -Path ([Environment]::GetEnvironmentVariable('JAVA_HOME', 'User'))
    Add-JavaCandidate -Candidates $candidateList -Path ([Environment]::GetEnvironmentVariable('JAVA_HOME', 'Machine'))

    $programFiles = @(
        [Environment]::GetEnvironmentVariable('ProgramFiles', 'Process'),
        [Environment]::GetEnvironmentVariable('ProgramFiles(x86)', 'Process')
    )
    foreach ($pf in $programFiles) {
        if ([string]::IsNullOrWhiteSpace($pf)) {
            continue
        }
        Add-JavaCandidatesFromRoot -Candidates $candidateList -Root (Join-Path $pf 'Java')
        Add-JavaCandidatesFromRoot -Candidates $candidateList -Root (Join-Path $pf 'Eclipse Adoptium')
        Add-JavaCandidatesFromRoot -Candidates $candidateList -Root (Join-Path $pf 'Microsoft')
        Add-JavaCandidatesFromRoot -Candidates $candidateList -Root (Join-Path $pf 'Amazon Corretto')
        Add-JavaCandidatesFromRoot -Candidates $candidateList -Root (Join-Path $pf 'Android\Android Studio\jbr')
    }

    $localAppData = [Environment]::GetEnvironmentVariable('LOCALAPPDATA', 'Process')
    if (-not [string]::IsNullOrWhiteSpace($localAppData)) {
        Add-JavaCandidate -Candidates $candidateList -Path (Join-Path $localAppData 'Programs\Android Studio\jbr')
    }
    $userProfile = [Environment]::GetEnvironmentVariable('USERPROFILE', 'Process')
    if (-not [string]::IsNullOrWhiteSpace($userProfile)) {
        Add-JavaCandidatesFromRoot -Candidates $candidateList -Root (Join-Path $userProfile '.gradle\jdks')
    }

    $candidates = Get-UniquePaths -Paths ([string[]]$candidateList.ToArray())
    $observed = @()
    foreach ($candidate in $candidates) {
        $javac = Join-Path $candidate 'bin\javac.exe'
        if (-not (Test-Path -LiteralPath $javac -PathType Leaf)) {
            $observed += "$candidate（缺少 bin\\javac.exe）"
            continue
        }
        $major = Get-JavacMajorVersion -JavacPath $javac
        $observed += "$candidate（javac major=$major）"
        if ($major -eq 21) {
            return [PSCustomObject]@{
                Home = (Resolve-Path -LiteralPath $candidate).Path
                Observed = $observed
            }
        }
    }

    return [PSCustomObject]@{
        Home = $null
        Observed = $observed
    }
}

function Get-EnvironmentVariableAny {
    param([string]$Name)

    foreach ($scope in @('Process', 'User', 'Machine')) {
        $value = [Environment]::GetEnvironmentVariable($Name, $scope)
        if (-not [string]::IsNullOrWhiteSpace($value)) {
            return $value
        }
    }
    return $null
}

function ConvertFrom-JavaPropertiesValue {
    param([string]$Value)

    # local.properties 常见写法本身使用正斜杠；这里还原键值语法与 \uXXXX 转义。
    $result = $Value
    $unicodeEscape = [regex]'\\u([0-9a-fA-F]{4})'
    $match = $unicodeEscape.Match($result)
    while ($match.Success) {
        $unicodeChar = [char][Convert]::ToInt32($match.Groups[1].Value, 16)
        $result = $result.Substring(0, $match.Index) + [string]$unicodeChar + $result.Substring($match.Index + $match.Length)
        $match = $unicodeEscape.Match($result)
    }
    $result = $result -replace '\\:', ':'
    $result = $result -replace '\\=', '='
    $result = $result -replace '\\\\', '\'
    return $result.Trim()
}

function Read-LocalPropertiesSdkDir {
    param([string]$Path)

    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        return $null
    }

    foreach ($line in Get-Content -LiteralPath $Path -ErrorAction SilentlyContinue) {
        if ($line -match '^\s*sdk\.dir\s*[:=]\s*(.+?)\s*$') {
            return ConvertFrom-JavaPropertiesValue -Value $Matches[1]
        }
    }
    return $null
}

function Validate-AndroidSdk {
    param(
        [string]$Path,
        [int]$CompileSdk
    )

    if ([string]::IsNullOrWhiteSpace($Path)) {
        return [PSCustomObject]@{ Ok = $false; Reason = '空路径' }
    }
    if (-not (Test-Path -LiteralPath $Path -PathType Container)) {
        return [PSCustomObject]@{ Ok = $false; Reason = '目录不存在' }
    }

    $platformDir = Join-Path $Path "platforms\android-$CompileSdk"
    if (-not (Test-Path -LiteralPath $platformDir -PathType Container)) {
        return [PSCustomObject]@{ Ok = $false; Reason = "缺少 platforms\\android-$CompileSdk" }
    }

    $buildToolsDir = Join-Path $Path 'build-tools'
    $hasBuildTools = $false
    if (Test-Path -LiteralPath $buildToolsDir -PathType Container) {
        $hasBuildTools = [bool](Get-ChildItem -LiteralPath $buildToolsDir -Directory -ErrorAction SilentlyContinue | Select-Object -First 1)
    }
    if (-not $hasBuildTools) {
        return [PSCustomObject]@{ Ok = $false; Reason = '缺少 build-tools（任一正式版本目录）' }
    }

    return [PSCustomObject]@{ Ok = $true; Reason = 'ok' }
}

function Find-AndroidSdk {
    param(
        [int]$CompileSdk,
        [string]$LocalPropertiesPath
    )

    $candidates = @()
    $androidHome = Get-EnvironmentVariableAny -Name 'ANDROID_HOME'
    $androidSdkRoot = Get-EnvironmentVariableAny -Name 'ANDROID_SDK_ROOT'
    if ($androidHome) {
        $candidates += $androidHome
    }
    if ($androidSdkRoot -and $androidSdkRoot -ne $androidHome) {
        $candidates += $androidSdkRoot
    }

    $localSdk = Read-LocalPropertiesSdkDir -Path $LocalPropertiesPath
    if ($localSdk) {
        $candidates += $localSdk
    }

    $localAppData = [Environment]::GetEnvironmentVariable('LOCALAPPDATA', 'Process')
    if (-not [string]::IsNullOrWhiteSpace($localAppData)) {
        $candidates += (Join-Path $localAppData 'Android\Sdk')
    }
    $candidates += 'C:\Android\Sdk'

    $inspections = @()
    foreach ($candidate in (Get-UniquePaths -Paths $candidates)) {
        $validation = Validate-AndroidSdk -Path $candidate -CompileSdk $CompileSdk
        if ($validation.Ok) {
            return [PSCustomObject]@{
                Home = (Resolve-Path -LiteralPath $candidate).Path
                Inspections = $inspections
            }
        }
        $inspections += "$candidate（$($validation.Reason)）"
    }

    return [PSCustomObject]@{
        Home = $null
        Inspections = $inspections
    }
}

function ConvertTo-JavaPropertiesValue {
    param([string]$Value)

    $builder = New-Object System.Text.StringBuilder
    foreach ($char in $Value.ToCharArray()) {
        $code = [int]$char
        switch -Regex ([string]$char) {
            '\\' { [void]$builder.Append('\\'); break }
            ':' { [void]$builder.Append('\:'); break }
            '=' { [void]$builder.Append('\='); break }
            default {
                if ($code -lt 32 -or $code -gt 126) {
                    [void]$builder.Append('\u' + $code.ToString('x4'))
                } else {
                    [void]$builder.Append($char)
                }
            }
        }
    }
    return $builder.ToString()
}

function Write-AndroidLocalProperties {
    param(
        [string]$Path,
        [string]$SdkHome
    )

    $escaped = ConvertTo-JavaPropertiesValue -Value ($SdkHome -replace '/', '\')
    $content = '# Generated by scripts/build-mobile-apk.ps1; machine-local and gitignored.' + [Environment]::NewLine
    $content += 'sdk.dir=' + $escaped + [Environment]::NewLine
    [System.IO.File]::WriteAllText($Path, $content, [System.Text.Encoding]::ASCII)
}

function Test-NeedsSubst {
    param([string]$Path)
    return (($Path -match '\s') -or ($Path -match '[^\x20-\x7E]'))
}

function Find-FreeSubstDrive {
    $used = @{}
    foreach ($drive in Get-PSDrive -PSProvider FileSystem) {
        $used[$drive.Name.ToUpperInvariant()] = $true
    }

    # subst 映射不一定总在 Get-PSDrive 快照中，再读取 subst 输出兜底。
    $substLines = & subst.exe 2>$null
    foreach ($line in $substLines) {
        if ($line -match '^\s*([A-Za-z]):') {
            $used[$Matches[1].ToUpperInvariant()] = $true
        }
    }

    for ($code = [int][char]'Z'; $code -ge [int][char]'D'; $code--) {
        $letter = [string][char]$code
        if (-not $used.ContainsKey($letter.ToUpperInvariant())) {
            return ($letter + ':')
        }
    }
    throw '没有可用于 subst 的空闲盘符（Z: 到 D: 均已占用）。请释放一个盘符后重试。'
}

function Invoke-NativeCommand {
    param(
        [string]$FilePath,
        [string[]]$Arguments,
        [string]$WorkingDirectory,
        [string]$Label
    )

    Write-Step "$Label（cwd=$WorkingDirectory）"
    Push-Location -LiteralPath $WorkingDirectory
    try {
        & $FilePath @Arguments
        $code = $LASTEXITCODE
    } finally {
        Pop-Location
    }

    if ($code -ne 0) {
        throw "$Label 失败，exit code=$code。"
    }
}

function Set-OrRemoveProcessEnvironment {
    param(
        [string]$Name,
        [string]$Value
    )

    if ($null -eq $Value) {
        Remove-Item -LiteralPath "Env:$Name" -ErrorAction SilentlyContinue
    } else {
        [Environment]::SetEnvironmentVariable($Name, $Value, 'Process')
    }
}

$exitCode = 1
$substDrive = $null
$originalServerUrl = [Environment]::GetEnvironmentVariable('YH_MOBILE_SERVER_URL', 'Process')
$originalJavaHome = [Environment]::GetEnvironmentVariable('JAVA_HOME', 'Process')
$originalAndroidHome = [Environment]::GetEnvironmentVariable('ANDROID_HOME', 'Process')
$originalAndroidSdkRoot = [Environment]::GetEnvironmentVariable('ANDROID_SDK_ROOT', 'Process')
$originalPath = [Environment]::GetEnvironmentVariable('Path', 'Process')

try {
    $Mode = $Mode.ToLowerInvariant()
    $scriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
    $projectRoot = (Resolve-Path -LiteralPath (Join-Path $scriptRoot '..')).Path
    $workspaceRoot = (Resolve-Path -LiteralPath (Join-Path $projectRoot '..')).Path
    $mobileRoot = Join-Path $projectRoot 'mobile'
    $androidRoot = Join-Path $mobileRoot 'android'
    $distRoot = Join-Path $projectRoot 'dist'

    if (-not (Test-Path -LiteralPath $mobileRoot -PathType Container)) {
        throw "缺少 mobile 壳目录：$mobileRoot。"
    }
    if (-not (Test-Path -LiteralPath $androidRoot -PathType Container)) {
        throw "缺少 Android 原生工程：$androidRoot。请先确认仓库包含 mobile/android；不要手工删除该目录。"
    }
    if (-not (Test-Path -LiteralPath (Join-Path $mobileRoot 'package.json') -PathType Leaf)) {
        throw "缺少 mobile/package.json：$mobileRoot。"
    }
    if (-not (Test-Path -LiteralPath (Join-Path $mobileRoot 'package-lock.json') -PathType Leaf)) {
        throw '缺少 mobile/package-lock.json；依赖必须锁定，请先在 mobile 中执行 npm install 生成锁文件。'
    }

    # ── 双模式配置：-ServerUrl 显式优先，其次沿用环境变量；显式空字符串强制离线。 ──
    $effectiveServerUrl = $null
    if ($PSBoundParameters.ContainsKey('ServerUrl')) {
        if (-not [string]::IsNullOrWhiteSpace($ServerUrl)) {
            $effectiveServerUrl = Normalize-MobileServerUrl -Value $ServerUrl
        }
    } else {
        $ambientServerUrl = [Environment]::GetEnvironmentVariable('YH_MOBILE_SERVER_URL', 'Process')
        if (-not [string]::IsNullOrWhiteSpace($ambientServerUrl)) {
            $effectiveServerUrl = Normalize-MobileServerUrl -Value $ambientServerUrl
        }
    }

    if ($effectiveServerUrl) {
        [Environment]::SetEnvironmentVariable('YH_MOBILE_SERVER_URL', $effectiveServerUrl, 'Process')
        Write-Step "远程 URL 模式：$effectiveServerUrl"
    } else {
        Remove-Item -LiteralPath 'Env:YH_MOBILE_SERVER_URL' -ErrorAction SilentlyContinue
        $webIndex = Join-Path $projectRoot 'web\dist\index.html'
        if (-not (Test-Path -LiteralPath $webIndex -PathType Leaf)) {
            throw '离线壳模式缺少 web/dist/index.html。本脚本不会删除或重建 web/dist；请先在 yanhuo-remote-v2/web 中执行 npm run build。'
        }
        Write-Step '离线壳模式：打包 web/dist'
    }

    # ── Release 版本与签名校验：release 必填版本号；签名只认环境变量。 ──
    $effectiveVersionCode = $VersionCode
    $effectiveVersionName = $VersionName.Trim()
    if ($Mode -eq 'release') {
        if ($effectiveVersionCode -le 0) {
            throw 'Release 构建必须传入正整数 -VersionCode（例如 -VersionCode 2）。'
        }
        if ([string]::IsNullOrWhiteSpace($effectiveVersionName)) {
            throw 'Release 构建必须传入非空 -VersionName（例如 -VersionName 1.1.0）。'
        }
    } else {
        if ($effectiveVersionCode -le 0) {
            $effectiveVersionCode = 1
        }
        if ([string]::IsNullOrWhiteSpace($effectiveVersionName)) {
            $effectiveVersionName = '1.0.0-debug'
        }
    }
    Write-Step "Android 版本：versionCode=$effectiveVersionCode, versionName=$effectiveVersionName"

    if ($Mode -eq 'release') {
        $releaseStoreFile = [Environment]::GetEnvironmentVariable('YH_RELEASE_STORE_FILE', 'Process')
        $releaseStorePassword = [Environment]::GetEnvironmentVariable('YH_RELEASE_STORE_PASSWORD', 'Process')
        $releaseKeyAlias = [Environment]::GetEnvironmentVariable('YH_RELEASE_KEY_ALIAS', 'Process')
        $releaseKeyPassword = [Environment]::GetEnvironmentVariable('YH_RELEASE_KEY_PASSWORD', 'Process')
        $missingSigning = @()
        foreach ($entry in @(
                @('YH_RELEASE_STORE_FILE', $releaseStoreFile),
                @('YH_RELEASE_STORE_PASSWORD', $releaseStorePassword),
                @('YH_RELEASE_KEY_ALIAS', $releaseKeyAlias),
                @('YH_RELEASE_KEY_PASSWORD', $releaseKeyPassword)
            )) {
            if ([string]::IsNullOrWhiteSpace([string]$entry[1])) {
                $missingSigning += [string]$entry[0]
            }
        }
        if ($missingSigning.Count -gt 0) {
            throw ('Release 签名配置不完整，缺少：' + ($missingSigning -join ', ') + '。请在当前进程环境设置后再运行；不要把密码写入脚本或仓库。')
        }

        $storeCandidate = [string]$releaseStoreFile
        if (-not [System.IO.Path]::IsPathRooted($storeCandidate)) {
            $storeCandidate = Join-Path (Join-Path $androidRoot 'app') $storeCandidate
        }
        if (-not (Test-Path -LiteralPath $storeCandidate -PathType Leaf)) {
            throw "Release keystore 不存在：$storeCandidate（相对路径按 mobile/android/app 解析）。"
        }
        if ((Split-Path -Leaf $storeCandidate).ToLowerInvariant() -eq 'debug.keystore') {
            Write-Warn 'release 正在使用名为 debug.keystore 的文件；请确认这只是本机联调行为，不要用作正式发布签名。'
        }
    }

    # ── 非 ASCII/空格仓库路径：用 subst 映射到纯 ASCII 盘符路径执行 npm/Gradle。 ──
    $buildWorkspaceRoot = $workspaceRoot
    if (Test-NeedsSubst -Path $workspaceRoot) {
        $substDrive = Find-FreeSubstDrive
        $substTarget = $workspaceRoot
        if ($substTarget.Length -gt 3) {
            $substTarget = $substTarget.TrimEnd('\')
        }
        Write-Step "仓库路径含空格或非 ASCII，创建临时映射 $substDrive => $substTarget"
        & subst.exe $substDrive $substTarget | Out-Null
        if ($LASTEXITCODE -ne 0) {
            throw "subst 映射失败（exit code=$LASTEXITCODE）：$substDrive => $substTarget。请以当前用户重试或手动选择空闲盘符。"
        }
        $buildWorkspaceRoot = $substDrive + '\'
    } else {
        Write-Step '仓库路径已是 ASCII 且无空格，无需 subst 映射'
    }

    if (-not $projectRoot.StartsWith($workspaceRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "项目目录 $projectRoot 不在仓库根 $workspaceRoot 之下，无法建立安全的 subst 相对路径。"
    }
    $projectRelative = $projectRoot.Substring($workspaceRoot.Length).TrimStart('\')
    $buildProjectRoot = Join-Path $buildWorkspaceRoot $projectRelative
    $buildMobileRoot = Join-Path $buildProjectRoot 'mobile'
    $buildAndroidRoot = Join-Path $buildMobileRoot 'android'

    if (Test-NeedsSubst -Path $buildMobileRoot) {
        throw "subst 后的 mobile 路径仍含空格或非 ASCII：$buildMobileRoot。请将 yanhuo-remote-v2 目录本身放在 ASCII 路径下。"
    }
    if (-not (Test-Path -LiteralPath $buildAndroidRoot -PathType Container)) {
        throw "subst 映射后仍找不到 Android 工程：$buildAndroidRoot。"
    }

    # ── 依赖检测：所有问题一次性输出，避免用户反复试错。 ──
    $dependencyErrors = @()

    $nodeExe = Get-CommandPath -Names @('node.exe', 'node')
    if (-not $nodeExe) {
        $dependencyErrors += '未找到 Node.js（node.exe）。请安装 Node.js 20+ 并确认 node/npm 在 PATH。'
    } else {
        $nodeMajor = Get-NodeMajorVersion -NodeExe $nodeExe
        if ($nodeMajor -lt 20) {
            $dependencyErrors += "Node.js 版本过低：$nodeExe（major=$nodeMajor）。Capacitor 7 构建建议 Node.js 20+。"
        }
    }

    $npmCmd = Get-CommandPath -Names @('npm.cmd')
    if (-not $npmCmd) {
        $dependencyErrors += '未找到 npm.cmd。请安装 Node.js/npm 并确认 npm.cmd 在 PATH（PowerShell 5.1 不直接调用 POSIX npm shim）。'
    }

    $jdkResult = Find-Jdk21
    if (-not $jdkResult.Home) {
        $observedText = '未发现任何候选 JDK'
        if ($jdkResult.Observed.Count -gt 0) {
            $observedText = ($jdkResult.Observed -join '；')
        }
        $dependencyErrors += "未找到 JDK 21（javac major=21）。Android 工程使用 JavaVersion.VERSION_21；请安装 JDK 21 或把 JAVA_HOME 指向 JDK 21。检测结果：$observedText"
    }

    $variablesGradle = Join-Path $buildAndroidRoot 'variables.gradle'
    $compileSdk = 35
    if (Test-Path -LiteralPath $variablesGradle -PathType Leaf) {
        $variablesText = Get-Content -LiteralPath $variablesGradle -Raw -ErrorAction SilentlyContinue
        if ($variablesText -match 'compileSdkVersion\s*=\s*(\d+)') {
            $compileSdk = [int]$Matches[1]
        }
    }

    $localPropertiesPath = Join-Path $buildAndroidRoot 'local.properties'
    $sdkResult = Find-AndroidSdk -CompileSdk $compileSdk -LocalPropertiesPath $localPropertiesPath
    if (-not $sdkResult.Home) {
        $inspectionText = '未检查到候选路径'
        if ($sdkResult.Inspections.Count -gt 0) {
            $inspectionText = ($sdkResult.Inspections -join '；')
        }
        $dependencyErrors += "未找到可用 Android SDK。请安装 Android Studio 或 cmdline-tools，并至少安装 platforms;android-$compileSdk 与 build-tools;35.x，然后设置 ANDROID_HOME。检测结果：$inspectionText"
    }

    if ($SkipNpmInstall) {
        $capCliForCheck = Join-Path $buildMobileRoot 'node_modules\@capacitor\cli\bin\capacitor'
        if (-not (Test-Path -LiteralPath $capCliForCheck -PathType Leaf)) {
            $dependencyErrors += '指定了 -SkipNpmInstall，但 mobile/node_modules 中缺少 @capacitor/cli；请去掉该参数或先执行 npm ci。'
        }
    }

    if ($dependencyErrors.Count -gt 0) {
        throw ("环境检查失败：`n - " + ($dependencyErrors -join "`n - "))
    }

    # 为 Gradle 子进程固定使用检测到的 JDK/SDK。
    [Environment]::SetEnvironmentVariable('JAVA_HOME', $jdkResult.Home, 'Process')
    [Environment]::SetEnvironmentVariable('ANDROID_HOME', $sdkResult.Home, 'Process')
    [Environment]::SetEnvironmentVariable('ANDROID_SDK_ROOT', $sdkResult.Home, 'Process')
    [Environment]::SetEnvironmentVariable('Path', ((Join-Path $jdkResult.Home 'bin') + ';' + $originalPath), 'Process')
    Write-AndroidLocalProperties -Path $localPropertiesPath -SdkHome $sdkResult.Home
    Write-Step "JDK 21：$($jdkResult.Home)"
    Write-Step "Android SDK：$($sdkResult.Home)"

    if (-not $SkipNpmInstall) {
        Invoke-NativeCommand -FilePath $npmCmd -Arguments @('ci', '--no-audit', '--no-fund') -WorkingDirectory $buildMobileRoot -Label 'npm ci'
    } else {
        Write-Step '按参数跳过 npm ci，复用 mobile/node_modules'
    }

    $capCli = Join-Path $buildMobileRoot 'node_modules\@capacitor\cli\bin\capacitor'
    Invoke-NativeCommand -FilePath $nodeExe -Arguments @($capCli, 'sync', 'android') -WorkingDirectory $buildMobileRoot -Label 'cap sync android'

    $gradleTask = 'assembleDebug'
    if ($Mode -eq 'release') {
        $gradleTask = 'assembleRelease'
    }
    $gradleWrapper = Join-Path $buildAndroidRoot 'gradlew.bat'
    Invoke-NativeCommand -FilePath $gradleWrapper -Arguments @($gradleTask, "-PyhVersionCode=$effectiveVersionCode", "-PyhVersionName=$effectiveVersionName", '--no-daemon', '--console=plain', '--stacktrace') -WorkingDirectory $buildAndroidRoot -Label "Gradle $gradleTask"

    $apkSource = Join-Path $buildAndroidRoot "app\build\outputs\apk\$Mode\app-$Mode.apk"
    if (-not (Test-Path -LiteralPath $apkSource -PathType Leaf)) {
        $unsignedRelease = Join-Path $buildAndroidRoot 'app\build\outputs\apk\release\app-release-unsigned.apk'
        if ($Mode -eq 'release' -and (Test-Path -LiteralPath $unsignedRelease -PathType Leaf)) {
            throw 'Gradle 产出了 app-release-unsigned.apk；这不满足 release 签名要求。请检查 YH_RELEASE_* 签名配置。'
        }
        throw "未找到预期 APK：$apkSource。"
    }

    $apkInfo = Get-Item -LiteralPath $apkSource
    if ($apkInfo.Length -le 0) {
        throw "APK 文件为空：$apkSource。"
    }

    New-Item -ItemType Directory -Force -Path $distRoot | Out-Null
    $timestamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $apkName = "yanhuo-remote-v2-$Mode-$timestamp.apk"
    $apkTarget = Join-Path $distRoot $apkName
    if (Test-Path -LiteralPath $apkTarget -PathType Leaf) {
        $apkName = "yanhuo-remote-v2-$Mode-$timestamp-$([Environment]::TickCount).apk"
        $apkTarget = Join-Path $distRoot $apkName
    }
    Copy-Item -LiteralPath $apkSource -Destination $apkTarget -Force
    $apkSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $apkTarget).Hash.ToLowerInvariant()
    $publishedAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
    $metaPath = [System.IO.Path]::ChangeExtension($apkTarget, '.json')
    $metaPayload = [ordered]@{
        apkFile     = $apkName
        mode        = $Mode
        versionCode = $effectiveVersionCode
        versionName = $effectiveVersionName
        sha256      = $apkSha256
        size        = $apkInfo.Length
        builtAt     = $publishedAt
        apk         = [ordered]@{
            versionCode             = $effectiveVersionCode
            versionName             = $effectiveVersionName
            minSupportedVersionCode = 1
            mandatory               = $false
            downloadUrl             = '/download/YanhuoRemote-latest.apk'
            sha256                  = $apkSha256
            changelog               = '云端更新'
            publishedAt             = $publishedAt
        }
    }
    $metaJson = $metaPayload | ConvertTo-Json -Depth 4
    [System.IO.File]::WriteAllText($metaPath, $metaJson + [Environment]::NewLine, (New-Object System.Text.UTF8Encoding($false)))

    Write-Host "[YH-Mobile] APK 已输出：$apkTarget" -ForegroundColor Green
    Write-Host "[YH-Mobile] 元数据 JSON 已输出：$metaPath (versionCode=$effectiveVersionCode, versionName=$effectiveVersionName, sha256=$apkSha256)" -ForegroundColor Green
    Write-Output $apkTarget
    $exitCode = 0
} catch {
    Write-Host "[YH-Mobile][错误] $($_.Exception.Message)" -ForegroundColor Red
    $exitCode = 1
} finally {
    if ($substDrive) {
        & subst.exe $substDrive /D 2>$null | Out-Null
        if ($LASTEXITCODE -eq 0) {
            Write-Host "[YH-Mobile] 已清理 subst 映射 $substDrive" -ForegroundColor DarkGray
        } else {
            Write-Host "[YH-Mobile][警告] subst 映射 $substDrive 清理失败，请手动执行：subst $substDrive /D" -ForegroundColor Yellow
        }
    }

    Set-OrRemoveProcessEnvironment -Name 'YH_MOBILE_SERVER_URL' -Value $originalServerUrl
    Set-OrRemoveProcessEnvironment -Name 'JAVA_HOME' -Value $originalJavaHome
    Set-OrRemoveProcessEnvironment -Name 'ANDROID_HOME' -Value $originalAndroidHome
    Set-OrRemoveProcessEnvironment -Name 'ANDROID_SDK_ROOT' -Value $originalAndroidSdkRoot
    Set-OrRemoveProcessEnvironment -Name 'Path' -Value $originalPath
}

exit $exitCode
