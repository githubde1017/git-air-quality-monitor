# 本機備援觸發：呼叫 GitHub workflow_dispatch 跑「環境部國家測站資料」workflow。
# GitHub 內建排程常整輪跳過（實測執行率 4–8%），由 Windows 工作排程器每 20 分鐘跑一次這支腳本補上。
# token 由 install-moenv-dispatch.ps1 以 DPAPI 加密存在 %USERPROFILE%\.airq\gh_dispatch_token.xml，
# 只有同一個 Windows 使用者能解開；本腳本不把 token 寫進紀錄或輸出。
# PowerShell 5.1 相容。結束碼：0 成功、1 失敗。
[CmdletBinding()]
param(
    [string]$Repo = 'taiwan-air-quality-map/taiwan-air-quality-map.github.io',
    [string]$Workflow = 'moenv-data.yml',
    [string]$Ref = 'main',
    [string]$TokenFile = (Join-Path $env:USERPROFILE '.airq\gh_dispatch_token.xml'),
    [string]$LogFile = (Join-Path $env:USERPROFILE '.airq\moenv-dispatch.log')
)

$ErrorActionPreference = 'Stop'

function Write-DispatchLog([string]$Message) {
    $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-ddTHH:mm:sszzz'), $Message
    $dir = Split-Path -Parent $LogFile
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    Add-Content -Path $LogFile -Value $line -Encoding UTF8
    # 只保留最後 1000 行
    $all = @(Get-Content -Path $LogFile -Encoding UTF8)
    if ($all.Count -gt 1000) {
        Set-Content -Path $LogFile -Value $all[($all.Count - 1000)..($all.Count - 1)] -Encoding UTF8
    }
    Write-Output $line
}

if (-not (Test-Path $TokenFile)) {
    Write-DispatchLog "FAIL 找不到 token 檔 $TokenFile，請先執行 install-moenv-dispatch.ps1"
    exit 1
}

try {
    $secure = Import-Clixml -Path $TokenFile
    $token = (New-Object System.Management.Automation.PSCredential ('x', $secure)).GetNetworkCredential().Password
} catch {
    Write-DispatchLog ("FAIL 無法解開 token 檔：{0}" -f $_.Exception.Message)
    exit 1
}

[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$uri = "https://api.github.com/repos/$Repo/actions/workflows/$Workflow/dispatches"
$headers = @{
    Authorization          = "Bearer $token"
    Accept                 = 'application/vnd.github+json'
    'X-GitHub-Api-Version' = '2022-11-28'
    'User-Agent'           = 'airq-moenv-dispatch'
}
$body = @{ ref = $Ref } | ConvertTo-Json -Compress

try {
    $resp = Invoke-WebRequest -Uri $uri -Method Post -Headers $headers -Body $body -ContentType 'application/json' -UseBasicParsing -TimeoutSec 30
    Write-DispatchLog ("OK HTTP {0} 已觸發 {1}@{2}" -f [int]$resp.StatusCode, $Workflow, $Ref)
    exit 0
} catch {
    $code = $null
    if ($_.Exception.Response) { $code = [int]$_.Exception.Response.StatusCode }
    Write-DispatchLog ("FAIL HTTP {0} {1}" -f $code, $_.Exception.Message)
    exit 1
} finally {
    $token = $null
    $headers = $null
}
