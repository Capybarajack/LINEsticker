[CmdletBinding()]
param(
    [switch]$NoWeb,
    [switch]$NoRemBg,
    [switch]$NoApi,
    [switch]$NoWorker,
    [string]$InternalToken
)

$ErrorActionPreference = 'Stop'

function Test-CommandAvailable {
    param([Parameter(Mandatory = $true)][string]$Name)
    return [bool](Get-Command $Name -ErrorAction SilentlyContinue)
}

function Test-TcpPort {
    param(
        [Parameter(Mandatory = $true)][string]$HostName,
        [Parameter(Mandatory = $true)][int]$Port,
        [int]$TimeoutMs = 1000
    )

    $client = New-Object System.Net.Sockets.TcpClient
    $asyncResult = $null

    try {
        $asyncResult = $client.BeginConnect($HostName, $Port, $null, $null)
        if (-not $asyncResult.AsyncWaitHandle.WaitOne($TimeoutMs, $false)) {
            return $false
        }

        $client.EndConnect($asyncResult)
        return $true
    }
    catch {
        return $false
    }
    finally {
        if ($asyncResult) {
            $asyncResult.AsyncWaitHandle.Close()
        }
        $client.Close()
    }
}

function Get-OrSetProcessEnv {
    param(
        [Parameter(Mandatory = $true)][string]$Name,
        [Parameter(Mandatory = $true)][string]$DefaultValue
    )

    $current = [Environment]::GetEnvironmentVariable($Name, 'Process')
    if ([string]::IsNullOrWhiteSpace($current)) {
        [Environment]::SetEnvironmentVariable($Name, $DefaultValue, 'Process')
        return $DefaultValue
    }

    return $current
}

function Start-DevService {
    param(
        [Parameter(Mandatory = $true)][string]$PowerShellExe,
        [Parameter(Mandatory = $true)][string]$ServiceName,
        [Parameter(Mandatory = $true)][string]$Command,
        [Parameter(Mandatory = $true)][string]$WorkingDirectory
    )

    $windowTitle = "LINEsticker $ServiceName"
    $escapedTitle = $windowTitle.Replace("'", "''")
    $escapedLogLine = "[$ServiceName] $Command".Replace("'", "''")

    $launchScript = @"
`$Host.UI.RawUI.WindowTitle = '$escapedTitle'
Write-Host '$escapedLogLine' -ForegroundColor Cyan
$Command
"@

    return Start-Process -FilePath $PowerShellExe `
        -WorkingDirectory $WorkingDirectory `
        -ArgumentList @('-NoExit', '-ExecutionPolicy', 'Bypass', '-Command', $launchScript) `
        -PassThru
}

$repoRoot = Split-Path -Parent $PSScriptRoot
$pidFile = Join-Path $PSScriptRoot '.dev-local-pids.json'

Set-Location -Path $repoRoot

$needsNode = (-not $NoApi) -or (-not $NoWorker) -or (-not $NoWeb)
$needsPython = -not $NoRemBg
$pythonCmd = $null
$pythonVersionSelector = $null

if (-not (Test-CommandAvailable 'node')) {
    Write-Error "Node.js was not found in PATH. Install Node.js LTS and retry."
    Write-Host "Install hint: https://nodejs.org/ then run: npm install" -ForegroundColor Yellow
    exit 1
}

if (-not (Test-CommandAvailable 'npm.cmd')) {
    Write-Error "npm.cmd was not found in PATH. Install Node.js LTS and retry."
    Write-Host "Install hint: https://nodejs.org/ then run: npm install" -ForegroundColor Yellow
    exit 1
}

if ($needsNode) {
    if (-not (Test-Path (Join-Path $repoRoot 'node_modules'))) {
        Write-Error "JavaScript dependencies are missing (node_modules not found)."
        Write-Host "Install hint: npm install" -ForegroundColor Yellow
        exit 1
    }
}

if ($needsPython) {
    if (-not (Test-CommandAvailable 'py')) {
        Write-Error "Python launcher 'py' was not found in PATH. rembg local runs require Python 3.13 via 'py -3.13'."
        Write-Host "Install hint: install Python 3.13 from https://www.python.org/downloads/ and ensure the py launcher is available." -ForegroundColor Yellow
        exit 1
    }

    $pythonCmd = 'py'
    $pythonVersionSelector = '-3.13'

    $pythonVersionOut = (& $pythonCmd $pythonVersionSelector -c "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}')" 2>$null)
    if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($pythonVersionOut)) {
        Write-Error "Python 3.13 is not available via 'py -3.13'. Install Python 3.13 and retry."
        Write-Host "Install hint: py -0p (list installed interpreters), then install Python 3.13 if missing." -ForegroundColor Yellow
        exit 1
    }

    $pythonMajor = 0
    $pythonMinor = 0
    $pythonVersionParts = $pythonVersionOut.Trim().Split('.')
    $versionParsed = $pythonVersionParts.Count -ge 2 -and `
        [int]::TryParse($pythonVersionParts[0], [ref]$pythonMajor) -and `
        [int]::TryParse($pythonVersionParts[1], [ref]$pythonMinor)

    if (-not $versionParsed -or $pythonMajor -ne 3 -or $pythonMinor -ne 13) {
        Write-Error "Unexpected interpreter selected by 'py -3.13': $($pythonVersionOut.Trim()). rembg local runs require Python 3.13."
        exit 1
    }

    & $pythonCmd $pythonVersionSelector -c "import fastapi, uvicorn, rembg, PIL, multipart" *> $null
    if ($LASTEXITCODE -ne 0) {
        Write-Error "Python dependencies for rembg service are missing."
        Write-Host "Install hint: $pythonCmd $pythonVersionSelector -m pip install -r services/rembg-service/requirements.txt" -ForegroundColor Yellow
        exit 1
    }
}

$queueMode = [Environment]::GetEnvironmentVariable('QUEUE_MODE', 'Process')
if ([string]::IsNullOrWhiteSpace($queueMode)) {
    $queueMode = 'local'
    [Environment]::SetEnvironmentVariable('QUEUE_MODE', $queueMode, 'Process')
}
else {
    $queueMode = $queueMode.ToLowerInvariant()
}

if ($queueMode -eq 'redis' -and -not (Test-TcpPort -HostName 'localhost' -Port 6379 -TimeoutMs 1000)) {
    Write-Warning "Redis at localhost:6379 is not reachable. API/worker may fail until Redis is running."
}

$resolvedEnv = [ordered]@{}

if ($PSBoundParameters.ContainsKey('InternalToken')) {
    $resolvedEnv.INTERNAL_TOKEN = $InternalToken
}
else {
    $existingToken = [Environment]::GetEnvironmentVariable('INTERNAL_TOKEN', 'Process')
    if ([string]::IsNullOrWhiteSpace($existingToken)) {
        $resolvedEnv.INTERNAL_TOKEN = 'local-dev-token'
    }
    else {
        $resolvedEnv.INTERNAL_TOKEN = $existingToken
    }
}

[Environment]::SetEnvironmentVariable('INTERNAL_TOKEN', $resolvedEnv.INTERNAL_TOKEN, 'Process')
$resolvedEnv.API_BASE_URL = Get-OrSetProcessEnv -Name 'API_BASE_URL' -DefaultValue 'http://localhost:8787'
$resolvedEnv.QUEUE_MODE = Get-OrSetProcessEnv -Name 'QUEUE_MODE' -DefaultValue 'local'
$resolvedEnv.REDIS_URL = Get-OrSetProcessEnv -Name 'REDIS_URL' -DefaultValue 'redis://localhost:6379'
$resolvedEnv.LOCAL_QUEUE_POLL_MS = Get-OrSetProcessEnv -Name 'LOCAL_QUEUE_POLL_MS' -DefaultValue '1000'
$resolvedEnv.REMBG_SERVICE_URL = Get-OrSetProcessEnv -Name 'REMBG_SERVICE_URL' -DefaultValue 'http://localhost:8008'
$resolvedEnv.RETRY_MAX_ATTEMPTS = Get-OrSetProcessEnv -Name 'RETRY_MAX_ATTEMPTS' -DefaultValue '2'
$resolvedEnv.RETRY_BACKOFF_MS = Get-OrSetProcessEnv -Name 'RETRY_BACKOFF_MS' -DefaultValue '3000'
$resolvedEnv.ZIP_TTL_HOURS = Get-OrSetProcessEnv -Name 'ZIP_TTL_HOURS' -DefaultValue '24'
$resolvedEnv.VITE_API_BASE_URL = Get-OrSetProcessEnv -Name 'VITE_API_BASE_URL' -DefaultValue 'http://localhost:8787'

$rembgPort = 8008
try {
    $rembgUri = [Uri]$resolvedEnv.REMBG_SERVICE_URL
    if ($rembgUri.Port -gt 0) {
        $rembgPort = $rembgUri.Port
    }
}
catch {
    Write-Warning "REMBG_SERVICE_URL '$($resolvedEnv.REMBG_SERVICE_URL)' is invalid. Falling back to rembg port 8008."
}

$powerShellExe = (Get-Command 'pwsh' -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source)
if (-not $powerShellExe) {
    $powerShellExe = (Get-Command 'powershell.exe' -ErrorAction Stop).Source
}

$serviceSpecs = @(
    [PSCustomObject]@{
        Name = 'rembg-service'
        Enabled = -not $NoRemBg
        Command = "$pythonCmd $pythonVersionSelector -m uvicorn app:app --host 0.0.0.0 --port $rembgPort"
        WorkingDirectory = Join-Path $repoRoot 'services/rembg-service'
        Url = $resolvedEnv.REMBG_SERVICE_URL
    },
    [PSCustomObject]@{
        Name = 'api'
        Enabled = -not $NoApi
        Command = 'npm.cmd --workspace services/api run dev'
        WorkingDirectory = $repoRoot
        Url = $resolvedEnv.API_BASE_URL
    },
    [PSCustomObject]@{
        Name = 'worker'
        Enabled = -not $NoWorker
        Command = 'npm.cmd --workspace services/worker run dev'
        WorkingDirectory = $repoRoot
        Url = '(background)'
    },
    [PSCustomObject]@{
        Name = 'web'
        Enabled = -not $NoWeb
        Command = 'npm.cmd --workspace apps/mobile-web run dev'
        WorkingDirectory = $repoRoot
        Url = 'http://localhost:5173 (vite default)'
    }
)

$summaryRows = @()
$pidEntries = @()
$launchFailed = $false

foreach ($svc in $serviceSpecs) {
    if (-not $svc.Enabled) {
        $summaryRows += [PSCustomObject]@{
            Service = $svc.Name
            Status = 'Skipped'
            Url = $svc.Url
            Pid = '-'
        }
        continue
    }

    try {
        $process = Start-DevService `
            -PowerShellExe $powerShellExe `
            -ServiceName $svc.Name `
            -Command $svc.Command `
            -WorkingDirectory $svc.WorkingDirectory

        $startTime = $null
        try {
            $startTime = $process.StartTime.ToString('o')
        }
        catch {
            $startTime = $null
        }

        $pidEntries += [PSCustomObject]@{
            service = $svc.Name
            pid = $process.Id
            startTime = $startTime
            url = $svc.Url
        }

        $summaryRows += [PSCustomObject]@{
            Service = $svc.Name
            Status = 'Started'
            Url = $svc.Url
            Pid = $process.Id
        }
    }
    catch {
        $launchFailed = $true
        $summaryRows += [PSCustomObject]@{
            Service = $svc.Name
            Status = 'Failed'
            Url = $svc.Url
            Pid = '-'
        }
        Write-Warning "Failed to start $($svc.Name): $($_.Exception.Message)"
    }
}

if ($pidEntries.Count -gt 0) {
    $pidRecord = [PSCustomObject]@{
        createdAt = (Get-Date).ToString('o')
        repoRoot = $repoRoot
        entries = $pidEntries
    }
    $pidRecord | ConvertTo-Json -Depth 5 | Set-Content -Path $pidFile -Encoding UTF8
    Write-Host "PID record written: $pidFile" -ForegroundColor DarkGray
}

Write-Host ''
Write-Host 'Local dev service summary:' -ForegroundColor Green
$summaryRows | Format-Table -AutoSize | Out-String | Write-Host

if ($launchFailed) {
    exit 1
}




