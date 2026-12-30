# 本機備援觸發（國家測站資料）

GitHub 內建排程常常整輪跳過，這組腳本讓你的 Windows 電腦每 20 分鐘叫 GitHub 跑一次「環境部國家測站資料」。電腦關機或睡眠時不會跑，會退回 GitHub 自己的排程。

## 1. 產生 token（用 githubde1017 帳號，約 2 分鐘）

1. 開 https://github.com/settings/personal-access-tokens/new
2. Token name：`airq-moenv-dispatch`；Expiration：自選（到期後重跑第 3 節換 token）
3. Resource owner：選組織 **taiwan-air-quality-map**（token 只能用在一個帳號或組織底下）
4. Repository access：**Only select repositories** → 只選 `taiwan-air-quality-map.github.io`
5. Permissions → Repository permissions → **Actions：Read and write**（其他都不要開）
6. 按 Generate token，複製 `github_pat_` 開頭的那串（只會顯示一次）

## 2. 安裝（一般 PowerShell，不用系統管理員）

```powershell
git clone --depth 1 https://github.com/taiwan-air-quality-map/taiwan-air-quality-map.github.io F:\taiwan-air-quality-map
cd F:\taiwan-air-quality-map\tools\local
.\install-moenv-dispatch.ps1
```

提示時貼上 token（畫面不顯示）按 Enter。腳本會先實際觸發一次，成功才建立排程 `airq-moenv-dispatch`（每小時 :10、:30、:50，背景執行不跳視窗）。

- token 以 Windows DPAPI 加密存在 `%USERPROFILE%\.airq\gh_dispatch_token.xml`，只有你的 Windows 帳號解得開，不進 git。
- 執行紀錄：`%USERPROFILE%\.airq\moenv-dispatch.log`（`OK HTTP 204` 表示成功）。

## 3. 換 token

```powershell
.\install-moenv-dispatch.ps1 -TokenOnly
```

新 token 試觸發失敗時，原本的 token 與排程不變。

## 4. 移除

```powershell
.\install-moenv-dispatch.ps1 -Uninstall
```

刪除排程與 `%USERPROFILE%\.airq\` 內的 token、腳本副本、紀錄。GitHub 上的 token 另到 https://github.com/settings/personal-access-tokens 撤銷。
