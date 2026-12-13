# Starts the local YanhuoRemote backend: Postgres (5433), API (3001), web (3000), relay (4734).
# A service that already listens is skipped, so the script is safe to run again.
$tools = $PSScriptRoot
$repo = Join-Path (Split-Path -Parent $tools) 'paradev-build'
$statusLog = Join-Path $tools 'start-backend.log'
$localAppData = [Environment]::GetFolderPath('LocalApplicationData')
$env:Path = "$localAppData\Programs\Git\usr\bin;C:\npm-global;D:\;$env:Path"

function Write-Status([string]$Message) {
	$line = '{0:yyyy-MM-dd HH:mm:ss} {1}' -f (Get-Date), $Message
	$line
	Add-Content -Path $statusLog -Value $line
}

function Test-Listening([int]$Port) {
	[bool](Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)
}

function Wait-Listening([int]$Port, [int]$Seconds) {
	$deadline = (Get-Date).AddSeconds($Seconds)
	while ((Get-Date) -lt $deadline) {
		if (Test-Listening $Port) { return $true }
		Start-Sleep -Milliseconds 500
	}
	Test-Listening $Port
}

function Start-Hidden([string]$Dir, [string]$Command) {
	Start-Process -FilePath 'cmd.exe' -ArgumentList '/d', '/c', $Command -WorkingDirectory $Dir -WindowStyle Hidden
}

if (-not (Test-Listening 5433)) {
	Write-Status 'starting postgres'
	$pgCtl = Start-Process -FilePath (Join-Path $tools 'pgsql\bin\pg_ctl.exe') `
		-ArgumentList 'start', '-w', '-t', '120', '-D', 'pgdata', '-l', 'pgsql-server.log', '-o', '"-p 5433"' `
		-WorkingDirectory $tools -WindowStyle Hidden -PassThru
	$pgCtl.WaitForExit()
}

if (-not (Test-Listening 3001)) {
	Write-Status 'starting api'
	$env:REALTIME_BIND = '0.0.0.0'
	Start-Hidden (Join-Path $repo 'apps\api') '..\..\node_modules\.bin\dotenv.exe -e ..\..\.env -- node .\node_modules\next\dist\bin\next dev --hostname 0.0.0.0 --port 3001 >> api-error.log 2>&1'
}

if (-not (Test-Listening 3000)) {
	Write-Status 'starting web'
	Start-Hidden (Join-Path $repo 'apps\web') 'bun run predev && ..\..\node_modules\.bin\dotenv.exe -e ..\..\.env -- node .\node_modules\next\dist\bin\next dev --hostname 0.0.0.0 --port 3000 >> web.log 2>&1'
}

if (-not (Test-Listening 4734)) {
	Write-Status 'starting relay'
	$env:RELAY_NODE_BIND = '0.0.0.0'
	$env:RELAY_NODE_PORT = '4734'
	Start-Hidden (Join-Path $repo 'apps\relay-node') 'node dist\index.js >> relay4734.log 2>&1'
}

foreach ($service in @(@('postgres', 5433), @('api', 3001), @('web', 3000), @('relay', 4734))) {
	$state = if (Wait-Listening $service[1] 90) { 'up' } else { 'NOT LISTENING' }
	Write-Status ('{0} :{1} {2}' -f $service[0], $service[1], $state)
}
