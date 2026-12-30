# 安裝本機備援觸發（由 David 在自己的 PowerShell 執行，不需系統管理員）：
#   1. 隱藏輸入 fine-grained token，以 DPAPI 加密存到 %USERPROFILE%\.airq\gh_dispatch_token.xml
#   2. 先實際觸發一次，成功才往下
#   3. 把 moenv-dispatch.ps1 複製到 %USERPROFILE%\.airq\
#   4. 建立 Windows 工作排程「airq-moenv-dispatch」：每 20 分鐘（:10、:30、:50）背景執行，不跳視窗
# 移除：  .\install-moenv-dispatch.ps1 -Uninstall   （刪排程、token 檔、本機腳本副本與紀錄；GitHub 上的 token 請另外到 GitHub 撤銷）
# 只換 token：.\install-moenv-dispatch.ps1 -TokenOnly
# PowerShell 5.1 相容。
[CmdletBinding()]
param(
    [switch]$Uninstall,
    [switch]$TokenOnly
)

$ErrorActionPreference = 'Stop'
$TaskName = 'airq-moenv-dispatch'
$Home2 = Join-Path $env:USERPROFILE '.airq'
$TokenFile = Join-Path $Home2 'gh_dispatch_token.xml'
$Target = Join-Path $Home2 'moenv-dispatch.ps1'
$Source = Join-Path $PSScriptRoot 'moenv-dispatch.ps1'

if ($Uninstall) {
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Write-Host "已移除排程 $TaskName"
    } else {
        Write-Host "沒有排程 $TaskName"
    }
    foreach ($f in @($TokenFile, $Target, (Join-Path $Home2 'moenv-dispatch.log'))) {
        if (Test-Path $f) { Remove-Item -LiteralPath $f -Force; Write-Host "已刪除 $f" }
    }
    Write-Host '提醒：GitHub 上的 token 請到 Settings > Developer settings > Fine-grained tokens 撤銷。'
    exit 0
}

if (-not (Test-Path $Source)) { throw "找不到 $Source，請在 repo 的 tools\local 資料夾執行" }
if (-not (Test-Path $Home2)) { New-Item -ItemType Directory -Force -Path $Home2 | Out-Null }
$hasTask = [bool](Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)
if ($TokenOnly -and -not $hasTask) { throw "還沒有排程 $TaskName，請不加 -TokenOnly 跑完整安裝" }

# 1. token（先存暫存檔，試觸發成功才取代正式檔，換錯 token 不會弄壞原本能用的）
$secure = Read-Host -AsSecureString '貼上 fine-grained token（畫面不會顯示），按 Enter'
$plain = (New-Object System.Management.Automation.PSCredential ('x', $secure)).GetNetworkCredential().Password
if ([string]::IsNullOrWhiteSpace($plain)) { throw '沒有輸入 token' }
if (-not $plain.StartsWith('github_pat_')) {
    Write-Warning 'token 不是 github_pat_ 開頭，可能不是 fine-grained token；仍繼續，若觸發失敗請重建。'
}
$plain = $null
$tmpToken = "$TokenFile.new"
$secure | Export-Clixml -Path $tmpToken

# 2. 用這份腳本和新 token 試觸發一次（成功才換掉正式的腳本，失敗時原本的排程照舊）
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $Source -TokenFile $tmpToken
if ($LASTEXITCODE -ne 0) {
    Remove-Item -LiteralPath $tmpToken -Force -ErrorAction SilentlyContinue
    $state = if ($hasTask) { '原本的 token 與排程維持不變' } else { '排程沒有建立' }
    throw "試觸發失敗：請確認 token 的 Resource owner 是 taiwan-air-quality-map、只選了 taiwan-air-quality-map/taiwan-air-quality-map.github.io、權限 Actions 為 Read and write，且沒過期。$state。"
}
# 3. 換上腳本與 token
Copy-Item -LiteralPath $Source -Destination $Target -Force
Move-Item -LiteralPath $tmpToken -Destination $TokenFile -Force
Write-Host "token 已加密存到 $TokenFile（只有目前的 Windows 使用者能解開）"
if ($TokenOnly) { Write-Host 'token 已更新，排程沿用。'; exit 0 }

# 4. 建立排程
$now = Get-Date
$start = $now.Date.AddHours($now.Hour).AddMinutes(10)
while ($start -le $now) { $start = $start.AddMinutes(20) }
$trigger = New-ScheduledTaskTrigger -Once -At $start -RepetitionInterval (New-TimeSpan -Minutes 20)
$psArgs = '--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File "{0}"' -f $Target
$action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument $psArgs -WorkingDirectory $Home2
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $TaskName -Trigger $trigger -Action $action -Settings $settings -Principal $principal `
    -Description 'airq 備援：每 20 分鐘呼叫 GitHub workflow_dispatch 更新環境部國家測站資料（tools/local/moenv-dispatch.ps1）' -Force | Out-Null

$info = Get-ScheduledTaskInfo -TaskName $TaskName
Write-Host ("已建立排程 {0}，下次執行 {1}；紀錄檔 {2}" -f $TaskName, $info.NextRunTime, (Join-Path $Home2 'moenv-dispatch.log'))
