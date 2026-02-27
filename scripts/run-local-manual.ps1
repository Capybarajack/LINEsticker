[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'

function Set-ProcessEnvValue {
    param(
        [Parameter(Mandatory = $true)][string]$Name,
        [Parameter(Mandatory = $true)][string]$Value
    )

    [Environment]::SetEnvironmentVariable($Name, $Value, 'Process')
}

function Join-EndpointUrl {
    param(
        [Parameter(Mandatory = $true)][string]$BaseUrl,
        [Parameter(Mandatory = $true)][string]$Path
    )

    return ($BaseUrl.TrimEnd('/') + $Path)
}

function Test-HealthEndpoint {
    param(
        [Parameter(Mandatory = $true)][string]$Url,
        [Parameter(Mandatory = $true)][string]$ExpectedStatus,
        [int]$TimeoutSeconds = 60,
        [int]$PollMilliseconds = 1000
    )

    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    $lastError = 'No response'

    while ((Get-Date) -lt $deadline) {
        try {
            $response = Invoke-RestMethod -Method Get -Uri $Url -TimeoutSec 5
            $actualStatus = $null

            if ($null -ne $response -and $response.PSObject.Properties.Name -contains 'status') {
                $actualStatus = [string]$response.status
            }

            if ([string]::IsNullOrWhiteSpace($actualStatus)) {
                $lastError = 'Missing status field in response.'
            }
            elseif ($actualStatus -ieq $ExpectedStatus) {
                return [PSCustomObject]@{
                    Passed = $true
                    Detail = "status=$actualStatus"
                }
            }
            else {
                $lastError = "Unexpected status '$actualStatus' (expected '$ExpectedStatus')."
            }
        }
        catch {
            $lastError = $_.Exception.Message
        }

        Start-Sleep -Milliseconds $PollMilliseconds
    }

    return [PSCustomObject]@{
        Passed = $false
        Detail = $lastError
    }
}

$strictDefaults = [ordered]@{
    API_PORT = '8877'
    INTERNAL_TOKEN = 'local-dev-token'
    API_BASE_URL = 'http://localhost:8877'
    REMBG_SERVICE_URL = 'http://localhost:8108'
    QUEUE_MODE = 'local'
    LOCAL_QUEUE_POLL_MS = '500'
    JOB_QUEUE_NAME = 'sticker-pack-jobs'
    DATA_DIR = 'F:\openClaw\LINEsticker\data'
}

foreach ($entry in $strictDefaults.GetEnumerator()) {
    Set-ProcessEnvValue -Name $entry.Key -Value $entry.Value
}

$geminiKey = [Environment]::GetEnvironmentVariable('GEMINI_API_KEY', 'Process')
if ([string]::IsNullOrWhiteSpace($geminiKey)) {
    $geminiKey = [Environment]::GetEnvironmentVariable('GEMINI_API_KEY', 'User')
}
if (-not [string]::IsNullOrWhiteSpace($geminiKey)) {
    Set-ProcessEnvValue -Name 'GEMINI_API_KEY' -Value $geminiKey
}
Write-Host 'Applied strict local manual defaults.' -ForegroundColor Cyan

$devLocalScript = Join-Path $PSScriptRoot 'dev-local.ps1'
if (-not (Test-Path $devLocalScript)) {
    Write-Error "Required script not found: $devLocalScript"
    exit 1
}

try {
    & $devLocalScript -NoWeb
    $devLocalExitCode = $LASTEXITCODE
}
catch {
    Write-Error "Failed to start local services via scripts/dev-local.ps1 -NoWeb. $($_.Exception.Message)"
    exit 1
}

if ($devLocalExitCode -ne 0) {
    Write-Error "scripts/dev-local.ps1 reported startup failure (exit code: $devLocalExitCode)."
    exit $devLocalExitCode
}

$apiBaseUrl = [Environment]::GetEnvironmentVariable('API_BASE_URL', 'Process')
$rembgBaseUrl = [Environment]::GetEnvironmentVariable('REMBG_SERVICE_URL', 'Process')

$checks = @(
    [PSCustomObject]@{
        Name = 'API /health'
        Url = (Join-EndpointUrl -BaseUrl $apiBaseUrl -Path '/health')
        ExpectedStatus = 'ok'
    },
    [PSCustomObject]@{
        Name = 'API /ready'
        Url = (Join-EndpointUrl -BaseUrl $apiBaseUrl -Path '/ready')
        ExpectedStatus = 'ready'
    },
    [PSCustomObject]@{
        Name = 'rembg /health'
        Url = (Join-EndpointUrl -BaseUrl $rembgBaseUrl -Path '/health')
        ExpectedStatus = 'ok'
    },
    [PSCustomObject]@{
        Name = 'rembg /ready'
        Url = (Join-EndpointUrl -BaseUrl $rembgBaseUrl -Path '/ready')
        ExpectedStatus = 'ready'
    }
)

$rows = @()
$hasFailures = $false

foreach ($check in $checks) {
    $result = Test-HealthEndpoint -Url $check.Url -ExpectedStatus $check.ExpectedStatus -TimeoutSeconds 60 -PollMilliseconds 1000

    if (-not $result.Passed) {
        $hasFailures = $true
    }

    $rows += [PSCustomObject]@{
        Check = $check.Name
        Status = if ($result.Passed) { 'PASS' } else { 'FAIL' }
        Url = $check.Url
        Detail = $result.Detail
    }
}

Write-Host ''
if ($hasFailures) {
    Write-Host 'Local manual startup health summary:' -ForegroundColor Yellow
}
else {
    Write-Host 'Local manual startup health summary:' -ForegroundColor Green
}
$rows | Format-Table -AutoSize | Out-String | Write-Host

if ($hasFailures) {
    Write-Error "Startup did not become healthy. Review FAIL rows above, then run .\scripts\dev-local-stop.ps1 if you need to stop processes."
    exit 1
}

Write-Host 'All health checks passed. Services are running with local manual defaults.' -ForegroundColor Green


