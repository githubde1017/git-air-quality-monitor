# 一鍵跑完所有測試：後端 (Docker)、冒煙、網頁。結果在 02_data。
# 用法：  .\run-all-tests.ps1
# 只跑網頁：.\run-all-tests.ps1 -SkipBackend
# 需要：Docker Desktop 已啟動、Node 22、Microsoft Edge。PowerShell 5.1 相容。
[CmdletBinding()]
param([switch]$SkipBackend)

$ErrorActionPreference = 'Stop'
$failed = @()

function Invoke-Step([string]$Name, [scriptblock]$Action) {
    Write-Host ""
    Write-Host "== $Name =="
    $global:LASTEXITCODE = 0
    try { & $Action } catch { Write-Host $_.Exception.Message; $global:LASTEXITCODE = 1 }
    if ($global:LASTEXITCODE -ne 0) { $script:failed += $Name; Write-Host "未通過：$Name" }
}

foreach ($tool in @('node') + $(if ($SkipBackend) { @() } else { @('docker') })) {
    if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) { Write-Host "找不到 $tool，請先安裝"; exit 1 }
}

if (-not $SkipBackend) {
    Push-Location (Join-Path $PSScriptRoot 'source-analysis')
    try {
        $port = '8088'
        if (Test-Path '.env') {
            $line = Get-Content '.env' | Where-Object { $_ -match '^\s*APP_PORT\s*=\s*(\d+)' } | Select-Object -Last 1
            if ($line -match '(\d+)\s*$') { $port = $Matches[1] }
        }
        # 先建映像，啟動時間只算容器起來到可用
        Invoke-Step '建立映像' { docker compose build }
        $watch = [Diagnostics.Stopwatch]::StartNew()
        Invoke-Step '啟動服務' { docker compose up -d --wait }
        $seconds = [math]::Round($watch.Elapsed.TotalSeconds, 1)
        Invoke-Step '後端測試' { docker compose exec -T app python -m pytest -q }
        Invoke-Step '冒煙測試' { node ../tools/smoke-source.mjs --url "http://127.0.0.1:$port" --startup-seconds $seconds }
    } finally { Pop-Location }
}
Invoke-Step '網頁測試' { node (Join-Path $PSScriptRoot 'tests/run-tests.mjs') }

Write-Host ""
if ($failed.Count) { Write-Host "有 $($failed.Count) 項未通過：$($failed -join '、')"; exit 1 }
Write-Host '全部通過'
exit 0
