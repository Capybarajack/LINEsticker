[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'

$pidFile = Join-Path $PSScriptRoot '.dev-local-pids.json'

if (-not (Test-Path $pidFile)) {
    Write-Warning "PID record not found: $pidFile"
    Write-Host "Start services first with .\scripts\dev-local.ps1 so stop can target the correct processes."
    exit 1
}

$record = Get-Content -Path $pidFile -Raw | ConvertFrom-Json
$rows = @()

foreach ($entry in $record.entries) {
    $process = Get-Process -Id $entry.pid -ErrorAction SilentlyContinue

    if (-not $process) {
        $rows += [PSCustomObject]@{
            Service = $entry.service
            Pid = $entry.pid
            Status = 'Not running'
        }
        continue
    }

    $startMatches = $true
    if ($entry.startTime) {
        try {
            $startMatches = ($process.StartTime.ToString('o') -eq [string]$entry.startTime)
        }
        catch {
            $startMatches = $false
        }
    }

    if (-not $startMatches) {
        $rows += [PSCustomObject]@{
            Service = $entry.service
            Pid = $entry.pid
            Status = 'PID reused (skipped)'
        }
        continue
    }

    try {
        Stop-Process -Id $entry.pid -ErrorAction Stop
        $rows += [PSCustomObject]@{
            Service = $entry.service
            Pid = $entry.pid
            Status = 'Stopped'
        }
    }
    catch {
        $rows += [PSCustomObject]@{
            Service = $entry.service
            Pid = $entry.pid
            Status = 'Stop failed'
        }
    }
}

Write-Host 'Local dev stop summary:' -ForegroundColor Green
$rows | Format-Table -AutoSize | Out-String | Write-Host

Remove-Item -Path $pidFile -Force -ErrorAction SilentlyContinue

