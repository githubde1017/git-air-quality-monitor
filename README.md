# TWIoT PM2.5 科技巡檢系統 (v3.5.0)

## 📋 系統簡介

本系統是一款環境監測用的物聯網（IoT）可視化平台。系統整合全台微型感測器數據，以分頁遞迴抓取 PM2.5 最新觀測值，並標示資料是否過期。

在 **v3.5.0** 版本中，加入環境部國家測站圖層：微型感測器資料源停更時，地圖上仍有約 80 個國家測站的即時 PM2.5 可看。

---

## 🚀 核心功能與升級亮點

### 1. 人文巡檢引擎（節氣演算法＋按年份假日資料）

* **全年度節慶偵測**：`holidays.js` 收錄行政院人事行政總處「政府行政機關辦公日曆表」的放假日與補假日，由 `tools/update-holidays.mjs` 從官方 CSV 產生。目前收錄 2026 年（除夕 2/16、中秋 9/25）與 2027 年（除夕 2/5、中秋 9/15）。
* **二十四節氣（天文演算法）**：`solar-terms.js` 以 VSOP87 精簡版計算太陽視黃經每 15° 的時刻，換算台灣日期，任何年份都可用。與中央氣象署 2026、2027 年官方表比對，日期 48/48 全對，時刻誤差最大約 0.6 分鐘。
* **台灣時間**：時鐘、節日、節氣、倒數一律以 Asia/Taipei 計算，在海外瀏覽結果相同。農曆依瀏覽器計算，2027 年正月（瀏覽器差一天）依中央氣象署校正。
* **查無年份放假資料時**：顯示農曆與節氣，不顯示可能錯誤的節日。
* **動態祝禱系統**：開場煙火視窗依當天日期自動顯示節日或節氣。
* **倒數計時器**：自動倒數至下一個元旦，不需每年改程式。
* **跨年倒數煙火**：已進入地圖時，元旦（台灣時間）前 10 秒切成全螢幕大倒數 10…1，00:00 放煙火並顯示「XXXX 新年快樂」，3 分鐘後自動回到地圖；按「回到地圖 ×」可提早關閉（當次不再開啟）。開場視窗還開著時不另外啟動。每年自動適用，不需改程式。

### 2. 資料時效標示

* 每個測站同時讀取觀測值與觀測時間（`phenomenonTime`）。
* 觀測時間超過 `STALE_THRESHOLD_MS`（預設 2 小時）、無觀測或數值異常者，一律歸入灰色「異常／離線／過期」。良好／普通／不良／危害的門檻（35／75／150）不變。
* 狀態列顯示資料最新時間（台灣時間）；若整批資料都已過期，地圖上方會出現醒目但不擋操作的警示。
* 頁面長時間開著時，每分鐘依目前時間重算一次等級，資料過了門檻會自動轉為「異常」。
* 資料源少數測站經緯度順序顛倒（緯度 > 90）時自動對調；明顯錯誤的座標（如 [0,0]）仍會畫出，但運鏡只取台灣及離島範圍。

### 2b. 環境部國家測站圖層（v3.5.0）

* 地圖上的**黑框大圓**是環境部國家空品測站（約 80 站），資料來自環境部環境資料開放平臺 `aqx_p_432`「空氣品質指標(AQI)」，彈窗顯示 PM2.5、AQI 與狀態。
* 該 API 需要 API key，且不允許其他網站的網頁直接呼叫，所以改由 GitHub Actions（`.github/workflows/moenv-data.yml`）每 20 分鐘（第 7、27、47 分）帶 key 抓取（GitHub 排程常延遲或漏跑，實測每小時一次時 22 小時只跑 3 次，所以多排幾輪），整理成 `moenv-stations.json` 發布到 `moenv-data` 分支（每次只保留一個 commit）；網頁從 `raw.githubusercontent.com` 讀取。key 存在 repo secret `MOENV_API_KEY`，不會出現在網頁或 git 裡。
* 國家測站每小時發布，過期門檻為 3 小時（`NATIONAL_STALE_MS`）；不混入縣市下拉、清單與統計圖，也不受品質篩選影響，可用「顯示環境部國家測站」開關隱藏。
* 微型感測器整批過期但國家測站新鮮時，警示改為提醒看黑框大圓；國家測站抓不到時狀態列顯示「暫時無法取得」，沿用上次資料。
* 首次啟用（repo 管理者）：到環境部環境資料開放平臺 https://data.moenv.gov.tw/ 註冊會員並申請 API Key → GitHub repo Settings → Secrets and variables → Actions 新增 `MOENV_API_KEY` → Actions 頁面手動執行一次「環境部國家測站資料」。
* 本機測試抓取：`MOENV_API_KEY=<key> node tools/fetch-moenv.mjs --out out/moenv-stations.json`（`out/` 已排除於版控）。有效測站少於 `--min`（預設 50）或有 PM2.5 數值的站少於 `--min-pm25`（預設為 `--min` 的 6 成）時不寫檔並 exit 1，避免欄位名稱改變時發布全空的資料。離線測試可用 `--input <已下載的 API 回應>`；排程用 `--skip-if-no-key`，secret 未設定時只發警告、不發布。
* 網站位址：https://githubde1017.github.io/git-air-quality-monitor/ 。部署在 GitHub Pages 時，網頁依網址（`<帳號>.github.io/<repo>/`）自動讀取同一個 repo 的 `moenv-data` 分支，改名或 fork 不需改程式；本機開啟時讀 `NATIONAL_REPO_DEFAULT`。
* 國家測站使用獨立 pane（z-index 450）與 canvas，固定疊在微型感測器之上，點擊優先開出國家測站；每次同步重用既有 marker，開著的彈窗不會被關掉。
* 注意：公開 repo 若 60 天沒有任何活動，GitHub 會自動停用排程 workflow，屆時到 Actions 頁面重新啟用。

### 3. 科技感定位特效

* **雙層泛光圈**：點擊定位按鈕後，透過 CSS `::before` 與 `::after` 觸發兩層藍色雷達擴散動畫。
* **雷達標記圖示**：定位成功後，在地圖上生成具呼吸燈脈衝（Pulse Ring）效果的點位圖標。

### 4. 大數據遞迴抓取與繪製

* **分頁遞迴**：依 `@iot.nextLink` 完整抓取全台約 11,000 個 PM2.5 測站（伺服器每頁上限 1,000 筆）。
* **增量繪製**：每頁只把新資料加上地圖，不清空重畫；地圖以 Canvas 繪製，篩選與輪播重複使用既有標記。
* **單一同步**：同步進行中再按「⚡ 更新」會被略過，不會產生兩條抓取；單頁逾時 30 秒即中止。
* **單頁重試**：單頁失敗（逾時、網路錯誤、5xx、408、429）以指數退避重試，最多 3 次；仍失敗時保留已抓到的測站並顯示「部分完成」；第 1 頁就失敗但已有上次資料時，顯示「沿用上次資料」。
* **定時自動更新**：每 10 分鐘（`AUTO_SYNC_MS`）自動重新同步；同步中或分頁在背景時略過，回到前景若已過期會立即補一次。狀態列顯示下次更新時間（台灣時間）。
* **自動運鏡輪播**：每 5 秒依空氣品質等級自動切換視角與篩選，跳過目前縣市 0 站的等級；全部為 0 站，或同步結束後完全沒有測站資料時，暫停並顯示原因。
* **雙向聯動圖表**：Chart.js 統計圖表與地圖標記雙向綁定。各等級皆大於 0 筆時用對數軸；任一等級為 0 筆時改用線性軸（對數軸無法表示 0）。

---

### 5. 手機與無障礙

* 375px、320px 寬螢幕無橫向捲動，按鈕完整可見。
* 不鎖定縮放，使用者可雙指放大或用瀏覽器縮放；放大 2 倍時版面仍完整。
* 地圖右下角標示 OpenStreetMap 圖磚出處。

---

## 🛠 技術架構

* **Frontend**: HTML5, CSS3 (Advanced Animations)
* **Mapping**: Leaflet.js 1.9.4（Canvas renderer, L.circleMarker & L.divIcon）
* **Data Analysis**: Chart.js 4.6.3
* **Data Source**: 環境部 IoT 開放平台（SensorThings API, sta.colife.org.tw）＋環境部環境資料開放平臺 aqx_p_432（國家測站，經 GitHub Actions 轉成公開 JSON）
* 第三方套件皆鎖定版本並加上 SRI（`integrity` + `crossorigin`），升級時需同步更新雜湊值。

---

## 📂 檔案結構

* `index.html`: 系統骨架，包含煙火模態框、地圖容器及儀表板佈局。
* `styles.css`: 科技感樣式、定位脈衝動畫及行動端適配。
* `scripts.js`: 核心邏輯層，負責 API 數據抓取、重試與自動更新、時效判定、人文時鐘及圖表交互。
* `holidays.js`: 國定假日資料（由工具產生，勿手動編輯）。
* `solar-terms.js`: 二十四節氣天文演算法。
* `tools/update-holidays.mjs`: 國定假日年度更新工具。
* `tools/fetch-moenv.mjs`: 環境部國家測站資料抓取工具（GitHub Actions 每 20 分鐘執行）。
* `.github/workflows/moenv-data.yml`: 每 20 分鐘抓國家測站資料並發布到 `moenv-data` 分支。
* `.github/workflows/ci.yml`: 每次 push／PR 跑功能測試；main 通過且 Pages 來源為 GitHub Actions 時部署網站。
* `tests/`: 自動測試與效能量測腳本（Node 22 + 本機 Microsoft Edge 無頭模式，不需安裝套件）。`tests/fixtures/moenv-aqx_p_432.json` 是依公開文件手寫的國家測站範例回應，拿到真實回應後應替換（先刪除 `__extras`、`_links`，那裡可能帶 api_key）。
* `02_data/`: 驗證紀錄、效能數據與截圖。

---

## 🔧 安裝與使用

1. 下載本專案網頁檔案（`index.html`, `styles.css`, `scripts.js`, `holidays.js`, `solar-terms.js`）至同一目錄。
2. 使用瀏覽器（建議 Chrome 或 Edge）開啟 `index.html`。
3. **定位說明**：點擊右側儀表板的 **📍 定位** 按鈕，並於瀏覽器彈窗中允許位置存取授權。

### 執行測試

前置條件：Node 22 以上（使用內建 WebSocket）與本機 Microsoft Edge（預設路徑找不到時設定環境變數 `EDGE_PATH`）。不需安裝任何套件；第一次執行會從 CDN 下載 Leaflet／Chart.js 到 `tests/.cache/`（已排除於版控），並以 `index.html` 的 SRI 比對。

```
node tests/run-tests.mjs                                   # 功能測試（假 API 資料、時鐘與時區模擬、節氣與假日比對官方表、國家測站工具／workflow／圖層）
node tests/real-api.mjs [YYYYMMDD]                         # 真實 API 完整載入，截圖寫入 02_data/
node tests/screenshot-newyear.mjs [YYYYMMDD]               # 跨年倒數與煙火截圖（模擬時鐘），寫入 02_data/
node tests/record-api.mjs <資料夾>                          # 錄製真實 API 全部分頁
node tests/perf.mjs --root <網站資料夾> --api <錄製資料夾> --runs 3 --delay 500 --label after   # 效能量測
```

**自動測試（CI）**：`.github/workflows/ci.yml` 在每次 push（`moenv-data`、`gh-pages` 除外）與 PR 時，於 GitHub 的 Windows 機器（內建 Edge）執行 `node tests/run-tests.mjs`。main 測試通過後，若 Pages 來源設為「GitHub Actions」（Settings → Pages → Source），才部署網站（只放 `index.html`、`scripts.js`、`styles.css`、`holidays.js`、`solar-terms.js`）；來源仍是「從 main 分支部署」時部署步驟自動略過，網站照舊由 main 直接發布。切換到 GitHub Actions 後：到 Actions 頁手動 Run workflow 一次讓網站改由 CI 部署；之後 main 測試失敗時網站不會更新；網站上只剩上述 5 個檔案，`02_data/`、`tests/` 等原本可由網址開啟的檔案會失效。查不到 Pages 來源時 workflow 會標紅，不會靜默略過。

### 年度維護：國定假日（每年 6～7 月執行一次）

人事行政總處通常在每年 6～7 月公布次年的「政府行政機關辦公日曆表」（116 年版於 2026 年 7 月上架）。6 月執行時若工具回報「找不到」，7 月再跑一次。需要 Node 22 以上（使用內建 fetch 與 Big5 解碼）。

1. 執行 `node tools/update-holidays.mjs <次年西元年>`，例如 `node tools/update-holidays.mjs 2028`。工具會從 data.gov.tw 資料集 14718 下載該年 CSV、產生假日表、印出與 `holidays.js` 的差異並更新檔案。
2. 若官網連線不穩：到 https://data.gov.tw/dataset/14718 手動下載「<民國年>年中華民國政府行政機關辦公日曆表」CSV（不要選 Google 行事曆專用版），改用 `node tools/update-holidays.mjs 2028 --csv <下載的檔案>`。
3. 想先看差異不寫檔：加 `--dry-run`。
4. 執行 `node tests/run-tests.mjs` 確認全部通過，再 commit `holidays.js`。

節氣由 `solar-terms.js` 以天文演算法計算，不需要每年更新。

---

## 📝 版本更新紀錄

* **v3.2.0**: 穩定版，導入人文時鐘與分頁抓取機制。
* **v3.2.7**: 導入科技定位特效，擴充 2026 年國定假日與 24 節氣清單。
* **v3.3.0**（2026-12）:
  * 正確性：讀取觀測時間，逾 2 小時的過期資料歸「異常」，狀態列顯示資料最新時間，整批過期時顯示警示。
  * 時效：年份、倒數、開場文字改依當前日期；節日／節氣改為按年份資料，新增 2027。
  * 修正 2026 表：清明節 4/5、兒童節 4/4、大暑 7/23、秋分 9/23、冬至 12/22；補上小年夜、教師節 9/28、光復節 10/25 與各補假日；README 除夕日期更正為 2/16。
  * 效能：Canvas 繪製、分頁增量加點、篩選與輪播重用標記、縣市下拉增量更新。
  * 錯誤與安全：防止重複同步、單頁逾時、外部字串一律以 textContent 顯示、CDN 鎖版本加 SRI、圖表 0 筆處理、關閉開場視窗後停止煙火計時器與動畫。
* **v3.4.0**（2026-12）:
  * 節氣改用天文演算法（VSOP87 精簡版），與中央氣象署 2026、2027 表日期 48/48 全對，不需逐年維護。
  * 國定假日移到 `holidays.js`，新增 `tools/update-holidays.mjs` 從人事總處官方 CSV 產生，並以 2026、2027 驗證一致；README 補每年 6～7 月的維護步驟。
  * 時鐘、節日、節氣、倒數一律以台灣時間計算；農曆 2027 年正月依氣象署校正。
  * 每 10 分鐘自動重新同步（背景分頁略過、回前景補抓），狀態列顯示下次更新時間（台灣時間）。
  * 單頁失敗以指數退避重試 3 次，仍失敗時保留已抓資料並顯示「部分完成」；第 1 頁失敗時沿用上次資料。
  * 輪播跳過 0 站等級，全部 0 站或完全沒有資料時暫停並說明原因。
  * 手機 375／320px 右側被切修正；viewport 不再禁止縮放；地圖加 OpenStreetMap 出處。
* **v3.5.0**（2026-12）:
  * 微型感測器資料源自 2026-12-10 起停更，新增環境部國家測站圖層（aqx_p_432，約 80 站）補位；由 GitHub Actions 每小時帶 key 抓取，key 不進網頁與 git。
  * 微型感測器整批過期而國家測站新鮮時，警示改為引導看國家測站。
  * 跨年倒數煙火：元旦前 10 秒全螢幕倒數，00:00 放煙火並顯示新年快樂，3 分鐘後自動回到地圖。

---

作者：DavidY-tw
