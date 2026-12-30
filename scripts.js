// --- 全域變數定義 ---
// 測站資料：id -> 紀錄 { id, name, city, val, time, level, lat, lng, marker, onMap, card, gen }
// marker 建立後重複使用；篩選／輪播只增減圖層上的 marker，不重建
const stations = new Map();
const knownCities = new Set();
const LIST_LIMIT = 100;      // 右側清單最多顯示筆數 (避免 DOM 過重)
let listRecs = [];           // 目前顯示在清單中的紀錄
let syncGen = 0;             // 第幾次同步，用來找出已下架的測站
let markersLayer = L.layerGroup();
let myChart = null;
let selectedCity = '所有';
let selectedQuality = '所有';
let playTimer = null;
const qualityLevels = ['良好', '普通', '不良', '危害', '異常'];
let currentPlayIdx = -1;

// 觀測時間超過此門檻視為過期，歸入「異常」(毫秒，預設 2 小時)
const STALE_THRESHOLD_MS = 2 * 60 * 60 * 1000;
const TW_TIME_FMT = new Intl.DateTimeFormat('zh-TW', {
    timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false
});

// --- 贊助連結 ---
// 只開新分頁到收款平台，付款全在平台完成，本站不碰卡號，也不記錄誰按過。
// 把平台給的贊助網址貼在下一行的引號裡。留空就整塊不顯示。
const SUPPORT_URL = 'https://vocus.cc/pay/donate/@victoryourself?donateSourceType=exclusiveLink';

// 只接受這些平台的贊助網址，貼錯就當作沒填，不會把人帶到別的地方。換平台時在這裡加一行
const SUPPORT_PLATFORMS = {
    'vocus.cc': { name: '方格子', path: /^\/pay\/donate\/@[A-Za-z0-9._-]+$/ },
    'p.ecpay.com.tw': { name: '綠界', path: /^\/[A-Za-z0-9]+$/ },
    'portaly.cc': { name: 'Portaly', path: /^\/[A-Za-z0-9._-]+\/support$/ }
};
function showSupport(text = SUPPORT_URL) {
    let link = '', site = null;
    try {
        const url = new URL(text.trim());
        site = Object.hasOwn(SUPPORT_PLATFORMS, url.host) ? SUPPORT_PLATFORMS[url.host] : null;
        if (site && url.protocol === 'https:' && !url.username && site.path.test(url.pathname)) link = url.origin + url.pathname + url.search;
    } catch { /* 沒填或不是網址 */ }
    const a = document.getElementById('support-link');
    if (link) {
        a.href = link;
        document.getElementById('support-platform').textContent = site.name;
    } else a.removeAttribute('href');
    document.getElementById('support').hidden = !link;
}
showSupport();

// --- 1. 地圖初始化 (立即執行) ---
// 上萬個點改用 Canvas 繪製 (preferCanvas + 共用 renderer)，避免上萬個 SVG 節點
const canvasRenderer = L.canvas({ padding: 0.5 });
const DEFAULT_VIEW = { center: [23.6, 121.0], zoom: 7 };   // 台灣全圖；定位被拒時回到這裡
const map = L.map('map', { zoomControl: false, tap: true, preferCanvas: true, renderer: canvasRenderer }).setView(DEFAULT_VIEW.center, DEFAULT_VIEW.zoom);
// 定位：先用省電的方式 (Wi-Fi、基地台，通常幾秒)，拿不到再用高精度 (含 GPS) 試一次，最多兩次。
// timeout 由瀏覽器從使用者允許後才起算，所以允許後最久等 10 + 20 = 30 秒；
// 瀏覽器完全沒回應 (授權視窗一直開著) 時另有上限，避免按鈕一直停在「定位中」：第一次 60 秒、第二次 25 秒。
// maximumAge：5 分鐘內取得過的位置可直接用。(2026-12-28 Android 回報：只試一次、只等 10 秒就逾時)
const LOCATE = {
    attempts: [
        { enableHighAccuracy: false, timeout: 10000, maximumAge: 5 * 60 * 1000, giveUpMs: 60000 },
        { enableHighAccuracy: true, timeout: 20000, maximumAge: 5 * 60 * 1000, giveUpMs: 25000 }
    ],
    coarseM: 1000,        // 誤差超過這個距離就在彈窗註明位置較粗略
    noticeMs: 30000       // 定位失敗的說明至少留在狀態列 30 秒
};
// OSM 圖磚使用政策：須標示出處；官方建議用不帶子網域的 tile.openstreetmap.org
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> 貢獻者'
}).addTo(map);
markersLayer.addTo(map);

// --- 人文巡檢引擎：按年份的節日／節氣資料 ---
// 放假日與補假在 holidays.js (HOLIDAYS_BY_YEAR)，由 tools/update-holidays.mjs 從人事總處官方 CSV 產生。
// 節氣由 solar-terms.js 以天文演算法計算，不需逐年維護。
// 查無該年放假資料時只顯示農曆與節氣，不顯示節日。
const HOLIDAYS = typeof HOLIDAYS_BY_YEAR === 'object' ? HOLIDAYS_BY_YEAR : {};

// 時鐘、節日、節氣、倒數一律以台灣時間 (UTC+8，無日光節約) 計算，海外瀏覽也相同
const TW_OFFSET_MS = 8 * 3600 * 1000;
const LUNAR_FMT = new Intl.DateTimeFormat('zh-TW-u-ca-chinese', { timeZone: 'Asia/Taipei', month: 'long', day: 'numeric' });
const CLOCK_FMT = new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });

function twParts(ms) {
    const d = new Date(ms + TW_OFFSET_MS);
    return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

// 台灣時間某日 00:00 對應的 UTC 毫秒
function twMidnight(year, month, day) {
    return Date.UTC(year, month - 1, day) - TW_OFFSET_MS;
}

// 瀏覽器 (ICU) 農曆與中央氣象署日曆資料表不一致的月份，依氣象署校正：
// 2027 年正月初一氣象署為 2/6 (朔 2/6 23:56)，ICU 算成 2/7，整個正月差一天
const LUNAR_OVERRIDES = [{ start: [2027, 2, 6], days: 30, month: '正月' }];

function formatLunar(date) {
    const ms = date.getTime();
    for (const o of LUNAR_OVERRIDES) {
        const n = Math.floor((ms - twMidnight(...o.start)) / 86400000);
        if (n >= 0 && n < o.days) return `${o.month}${n + 1}日`;
    }
    return LUNAR_FMT.format(date);
}

function getSpecialDateInfo(date) {
    const { year, month, day } = twParts(date.getTime());
    const key = `${month}-${day}`;
    const cal = HOLIDAYS[year];
    const lunar = formatLunar(date);
    // 節氣以天文演算法計算 (solar-terms.js)，任何年份都有；放假日只在有官方資料的年份顯示
    const term = typeof SolarTerms === 'object' ? SolarTerms.mapForYear(year)[key] : undefined;
    const special = (cal && cal[key]) || term;
    return { text: special || `${year} 穩定巡檢中`, lunar, year, hasCalendar: !!cal };
}

function updateClocks() {
    const now = new Date();
    const info = getSpecialDateInfo(now);

    // 更新側欄時鐘
    document.getElementById('side-time').innerText = CLOCK_FMT.format(now);
    document.getElementById('lunar-info').innerText = `農曆 ${info.lunar} | ${info.text}`;

    // 更新開場文字 (若視窗還在；跨年倒數期間由 renderNewYear 接手)
    const greetingEl = document.getElementById('dynamic-greeting');
    if (greetingEl && !newYear.active) greetingEl.innerText = info.text;
    checkNewYear(now.getTime());

    // 倒數計時：永遠指向下一個元旦 (台灣時間 00:00)
    const nextYear = info.year + 1;
    const diff = twMidnight(nextYear, 1, 1) - now.getTime();
    const dd = Math.floor(diff / 86400000);
    const hh = Math.floor((diff/3600000)%24);
    const mm = Math.floor((diff/60000)%60);
    const ss = Math.floor((diff/1000)%60);
    document.getElementById('countdown-timer').innerHTML = `距離 ${nextYear}：<b>${dd}天 ${hh}時 ${mm}分 ${ss}秒</b>`;
}

// --- 3. 核心：全台數據分頁串接 (非阻塞模式) ---
// 環保署開放資料 API (含 nextLink 機制)；伺服器每頁上限 1000 筆；加選 phenomenonTime 以判斷資料是否過期
const API_URL = 'https://sta.colife.org.tw/STA_AirQuality_EPAIoT/v1.0/Datastreams?$top=1000&$expand=Thing($select=name,properties),Thing/Locations($select=location/coordinates),Observations($orderby=phenomenonTime%20desc;$top=1;$select=result,phenomenonTime)&$filter=name%20eq%20%27PM2.5%27';

// 環境部國家測站 (aqx_p_432)：由 GitHub Actions 每 20 分鐘帶 API key 抓取，發布到 moenv-data 分支；網頁只讀公開 JSON，不接觸 key
// 部署在 GitHub Pages 時依網址推出 repo，改名、fork 或搬到組織都不用改程式：<帳號>.github.io/<repo>/ 讀 <帳號>/<repo>，
// 根網址 <帳號>.github.io/ 讀 <帳號>/<帳號>.github.io；本機或其他網域用預設 repo
const NATIONAL_REPO_DEFAULT = 'taiwan-air-quality-map/taiwan-air-quality-map.github.io';
function nationalRepo(loc = window.location) {
    const m = /^([a-z0-9-]+)\.github\.io$/i.exec(loc.hostname);
    const seg = loc.pathname.split('/').filter(Boolean)[0];
    if (!m) return NATIONAL_REPO_DEFAULT;
    return `${m[1]}/${seg && !/\.html?$/i.test(seg) ? seg : `${m[1]}.github.io`}`;
}
const NATIONAL_URL = `https://raw.githubusercontent.com/${nationalRepo()}/moenv-data/moenv-stations.json`;
const TREND_URL = `https://raw.githubusercontent.com/${nationalRepo()}/moenv-data/moenv-history.json`;   // 最近 24 小時，點開國家測站時才下載
// 國家測站每小時發布，再加上排程與 CDN 快取延遲，門檻放寬為 3 小時
const NATIONAL_STALE_MS = 3 * 60 * 60 * 1000;

// 單頁逾時，避免卡住整個同步。2026-12-22 實測資料源單頁約 25～27 秒，30 秒太接近會頻繁逾時重試 (重試時伺服器端查詢多半仍在跑，反而加重負擔)
const FETCH_TIMEOUT_MS = 60000;
let syncPromise = null;           // 同步進行中的 Promise；有值時忽略新的更新請求

// 同一時間只允許一條同步：進行中再按「更新」會被忽略，不會產生第二條抓取
function fetchData() {
    if (syncPromise) {
        addLog("⏳ 同步進行中，已略過重複的更新請求");
        return syncPromise;
    }
    syncPromise = runSync().finally(() => { syncPromise = null; });
    return syncPromise;
}

async function fetchPage(url) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    try {
        const res = await fetch(url, { signal: ctrl.signal });
        if (!res.ok) {
            const err = new Error(`API 回應異常 (HTTP ${res.status})`);
            // 4xx 多半是請求本身有誤，重試無益；408、429 與 5xx 可重試
            err.retryable = !(res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429);
            throw err;
        }
        return await res.json();
    } catch (e) {
        if (e.name === 'AbortError') throw new Error(`API 逾時 (${FETCH_TIMEOUT_MS / 1000} 秒)`);
        throw e;
    } finally {
        clearTimeout(timer);
    }
}

// 單頁失敗時以指數退避重試 (1、2、4 秒)，仍失敗才拋出
const RETRY = { max: 3, baseMs: 1000 };
async function fetchPageWithRetry(url, pageNo) {
    for (let attempt = 0; ; attempt++) {
        try {
            const json = await fetchPage(url);
            // HTTP 200 但沒有測站陣列 (資料源故障頁)：當成失敗重試，不可當成「0 站」而把既有測站全部移除
            if (!Array.isArray(json?.value)) throw new Error('API 回應格式異常（缺少測站資料）');
            return json;
        } catch (e) {
            if (attempt >= RETRY.max || e.retryable === false) throw e;
            const wait = RETRY.baseMs * 2 ** attempt;
            addLog(`🔁 第 ${pageNo} 頁失敗，${wait / 1000} 秒後重試 (${attempt + 1}/${RETRY.max})：${e.message}`);
            console.warn(`第 ${pageNo} 頁抓取失敗，準備重試`, e);
            await new Promise(r => setTimeout(r, wait));
        }
    }
}

// 分頁並行：第 1 頁帶 $count=true 取得總數，其餘頁以 $skip 直接指定、同時抓 PARALLEL_PAGES 頁。
// 實測 (2026-12-22) 單頁約 25 秒，3 頁並行仍約 25 秒；並行數只用實測過的 3。
// 第 1 頁沒有總數、筆數不是整頁 (伺服器改了每頁上限) 或總數異常時，退回原本依 @iot.nextLink 逐頁抓。
const PAGE_SIZE = 1000;
const PARALLEL_PAGES = 3;
const MAX_PAGES = 50;   // 總數異常時不爆量發請求
const pageUrl = skip => `${API_URL}&$orderby=%40iot.id%20asc&$skip=${skip}`;

async function runSync() {
    addLog("🌐 啟動 IoT 大數據串接...");
    const nationalDone = fetchNational();   // 與微型感測器並行；本身不會拋錯
    const gen = ++syncGen;
    let nextURL = `${API_URL}&$count=true`;
    let received = 0;
    let page = 1;
    let microError = null;
    nextSyncAt = null;
    syncReceived = 0;
    updateNextSyncLabel();

    try {
        // 第 1 頁 (含總數)
        const first = await fetchPageWithRetry(nextURL, 1);
        const firstData = first.value;
        received += firstData.length;
        nextURL = first['@iot.nextLink'] || null;
        ingestPage(firstData, gen);
        pageDone(received);
        const total = Number(first['@iot.count']);
        const parallelOk = Number.isInteger(total) && total > PAGE_SIZE && nextURL && firstData.length === PAGE_SIZE
            && Math.ceil(total / PAGE_SIZE) <= MAX_PAGES;
        const pages = parallelOk ? Math.ceil(total / PAGE_SIZE) : 1;
        const workers = Math.min(PARALLEL_PAGES, pages - 1);
        addLog(`📡 第 1 頁同步完成 (累計 ${received} 站${pages > 1 ? `，共 ${pages} 頁，${workers} 頁並行` : ''})...`);
        page = 2;

        if (pages > 1) {
            const firstNext = nextURL;
            const skips = [];
            for (let p = 2; p <= pages; p++) skips.push((p - 1) * PAGE_SIZE);
            const failed = [];
            let firstErr = null, done = 1, lastNext = null, cursor = 0, anyRetryable = false;
            const worker = async () => {
                while (cursor < skips.length) {
                    const skip = skips[cursor++];
                    const pageNo = skip / PAGE_SIZE + 1;
                    try {
                        const json = await fetchPageWithRetry(pageUrl(skip), pageNo);
                        const data = json.value;
                        received += data.length;
                        ingestPage(data, gen);
                        pageDone(received);
                        if (skip === skips[skips.length - 1]) lastNext = json['@iot.nextLink'] || null;
                        done++;
                        addLog(`📡 第 ${pageNo} 頁同步完成 (${done}/${pages} 頁，累計 ${received} 站)...`);
                    } catch (e) {
                        failed.push(pageNo);
                        if (!firstErr) firstErr = e;
                        if (e.retryable !== false) anyRetryable = true;
                    }
                }
            };
            await Promise.all(Array.from({ length: workers }, worker));
            if (firstErr && failed.length === skips.length && !anyRetryable) {
                // 並行頁全部被拒 (4xx，例如伺服器不再接受 $skip／$orderby)：退回依 nextLink 逐頁抓
                addLog(`↩️ 並行抓取不被接受（${firstErr.message}），改為逐頁抓取`);
                nextURL = firstNext;
                page = 2;
            } else if (firstErr) {
                page = failed.sort((a, b) => a - b).join('、');   // 給 catch 的訊息用
                throw firstErr;
            } else {
                // 抓取期間測站變多：最後一頁仍有下一頁時，接著逐頁抓完
                nextURL = lastNext;
                page = pages + 1;
            }
        }

        while (nextURL) {
            const json = await fetchPageWithRetry(nextURL, page);
            const newData = json.value;
            received += newData.length;
            nextURL = json['@iot.nextLink'] || null;

            // 每一頁只把新資料加上地圖／清單，不清空重畫
            ingestPage(newData, gen);
            pageDone(received);
            addLog(`📡 第 ${page} 頁同步完成 (累計 ${received} 站)...`);
            page++;
        }
        // 整輪 0 站：視為資料源異常。先前有資料就沿用；首次載入則說明原因，不顯示「同步完成 (共 0 測站)」
        if (received === 0) throw new Error('資料源回傳 0 站');
        removeMissingStations(gen);
        addLog(`✅ 全台同步完成 (共 ${stations.size} 測站)`);
        updateFreshness();
        updateChart(); // 數據全抓完後更新圖表
    } catch (e) {
        if (received > 0) {
            // 重試仍失敗：保留已抓到的資料 (不移除本次未出現的測站)，標示部分完成
            addLog(`⚠️ 部分完成：本次取得 ${received} 站，第 ${page} 頁重試後仍失敗（${e.message}）`);
            console.warn('同步部分完成', e);
        } else if (stations.size > 0) {
            addLog(`⚠️ 本次同步失敗，沿用上次資料（${e.message}）`);
            console.warn('同步失敗，沿用上次資料', e);
        } else {
            microError = e.message;
            addLog(`❌ 同步中斷: ${e.message}`);
            console.error(e);
        }
        updateFreshness();   // 中途失敗也更新已取得資料的最新時間與警示
        updateChart();
    } finally {
        await nationalDone;
        // 微型感測器一站都沒拿到、但國家測站有資料：說明網站仍可用，不只顯示紅字錯誤
        if (microError && gen === syncGen && national.recs.length > 0) {
            addLog(`⚠️ 微型感測器資料源無回應（${microError}），目前顯示環境部國家測站 ${national.recs.length} 站`);
        }
        scheduleNextSync();
        updateFreshness();   // 同步結束：「同步中…」改回時間或「無」，並判斷過期警示
    }
}

// --- 環境部國家測站圖層 ---
// 約 80 站；不進縣市下拉、清單與統計圖 (那些是微型感測器的統計)
// 使用獨立 pane 與 canvas，固定疊在上萬個微型感測器之上，點擊也優先命中國家測站
const NATIONAL_PANE = 'nationalPane';
map.createPane(NATIONAL_PANE).style.zIndex = 450;   // overlayPane 為 400、popup 為 700
const nationalRenderer = L.canvas({ pane: NATIONAL_PANE, padding: 0.5 });
const national = { recs: [], latest: null, ok: null, error: '' };
const nationalLayer = L.layerGroup().addTo(map);
const nationalMarkers = new Map();   // id -> marker；同步時重用，開著的彈窗不會被關掉

// 彈窗的污染物欄位：[資料欄位, 顯示名稱, 單位]
const POLLUTANTS = [['val', 'PM2.5', 'μg/m³'], ['pm10', 'PM10', 'μg/m³'], ['o3', '臭氧 O₃', 'ppb'], ['no2', 'NO₂', 'ppb'], ['so2', 'SO₂', 'ppb'], ['co', 'CO', 'ppm']];
// 缺值 (null) 顯示「無資料」；undefined 表示資料檔還是沒有這個欄位的舊版，整欄不顯示
const optNum = v => (v === undefined ? undefined : typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

// --- 風向 ---
// wd 是風的來向 (0／360 北、90 東)，與氣象署慣例相同；箭頭畫的是相反方向，也就是風吹去的方向。
// 0.2 m/s 以下視為靜風，風向沒有代表性，不畫箭頭
const CALM_MS = 0.2;
const WIND_NAMES = ['北', '北北東', '東北', '東北東', '東', '東南東', '東南', '南南東', '南', '南南西', '西南', '西南西', '西', '西北西', '西北', '北北西'];

function windText(ws, wd) {
    if (ws === null && wd === null) return '無資料';
    const speed = ws === null ? '風速無資料' : `${ws} m/s`;
    if (ws !== null && ws <= CALM_MS) return `靜風（${speed}）`;
    if (wd === null) return `風向無資料，${speed}`;
    return `${WIND_NAMES[Math.round(wd / 22.5) % 16]}風（${wd}°），${speed}`;
}

// 要畫的箭頭角度 (風吹去的方向)；不該畫時回 null
function windArrow(rec) {
    const ok = typeof rec.ws === 'number' && typeof rec.wd === 'number' && rec.ws > CALM_MS && rec.wd <= 360 && !isStale(rec.time, Date.now(), NATIONAL_STALE_MS);
    return ok ? (rec.wd + 180) % 360 : null;
}

// 國家測站圓點加風向箭頭：畫在同一張 canvas，不增加 DOM 元素；點擊範圍仍是圓點本身，箭頭不會擋住別的測站
const ARROW_LEN = 14;   // 箭頭超出圓邊的長度 (px)
const NationalMarker = L.CircleMarker.extend({
    options: { windTo: null },
    _updateBounds() {
        L.CircleMarker.prototype._updateBounds.call(this);
        const { min, max } = this._pxBounds;
        this._pxBounds = L.bounds(min.subtract([ARROW_LEN, ARROW_LEN]), max.add([ARROW_LEN, ARROW_LEN]));   // 重畫時連箭頭一起清掉
    },
    _updatePath() {
        L.CircleMarker.prototype._updatePath.call(this);
        if (this.options.windTo !== null && this._renderer._drawing && !this._empty()) drawWindArrow(this._renderer._ctx, this._point, this._radius, this.options.windTo);
    }
});

function drawWindArrow(ctx, point, radius, toDeg) {
    ctx.save();
    ctx.translate(point.x, point.y);
    ctx.rotate(toDeg * Math.PI / 180);   // 之後 -y 方向就是風吹去的方向
    const from = -radius, tip = -(radius + ARROW_LEN - 1);
    ctx.lineJoin = 'round';
    // 先描白邊再填黑，深淺底圖上都看得清楚
    for (const [color, width] of [['#fff', 3], ['#111', 0]]) {
        ctx.beginPath();
        ctx.moveTo(-1.5, from); ctx.lineTo(-1.5, tip + 7); ctx.lineTo(-5, tip + 7); ctx.lineTo(0, tip);
        ctx.lineTo(5, tip + 7); ctx.lineTo(1.5, tip + 7); ctx.lineTo(1.5, from);
        ctx.closePath();
        ctx.globalAlpha = 1;
        if (width) { ctx.strokeStyle = color; ctx.lineWidth = width; ctx.stroke(); } else { ctx.fillStyle = color; ctx.fill(); }
    }
    ctx.restore();
}

async function fetchNational() {
    try {
        await loadNational();
        drawNational();
        updateFreshness();
    } catch (e) {
        console.warn('國家測站顯示更新失敗', e);   // 不讓例外中斷自動同步排程
    }
}

async function loadNational() {
    try {
        // raw.githubusercontent.com 會快取數分鐘；每 10 分鐘換一次查詢字串
        const json = await fetchPage(`${NATIONAL_URL}?t=${Math.floor(Date.now() / 600000)}`);
        if (!Array.isArray(json?.stations)) throw new Error('國家測站資料格式異常');   // 走下方 catch：保留上次資料
        const list = json.stations;
        const now = Date.now();
        const recs = list.map(s => {
            const time = Date.parse(String(s?.time ?? ''));
            const t = Number.isFinite(time) ? time : null;
            const val = s?.pm25 === null || s?.pm25 === undefined ? null : s.pm25;
            return {
                id: `moenv-${String(s?.id ?? '')}`,
                name: String(s?.name ?? ''),
                city: String(s?.county ?? ''),
                status: String(s?.status ?? ''),
                pollutant: String(s?.pollutant ?? ''),   // 舊版資料沒有此欄位：不顯示
                aqi: s?.aqi === null || s?.aqi === undefined ? null : String(s.aqi),
                val, time: t,
                ...Object.fromEntries(['pm10', 'o3', 'no2', 'so2', 'co', 'ws', 'wd'].map(k => [k, optNum(s?.[k])])),
                lat: Number(s?.lat), lng: Number(s?.lng)
            };
        }).filter(r => Number.isFinite(r.lat) && Number.isFinite(r.lng));
        // 先前有資料，這次卻一站可用的都沒有：視為資料異常，走下方 catch 保留上次資料
        if (recs.length === 0 && national.recs.length > 0) throw new Error('國家測站資料為 0 站');
        // 資料源曾整批重複 (2026-12-23 84 站變 168 筆)：同 id 只留發布時間較新的
        const uniq = new Map();
        for (const r of recs) {
            const prev = uniq.get(r.id);
            if (!prev || (r.time ?? -Infinity) > (prev.time ?? -Infinity)) uniq.set(r.id, r);
        }
        national.recs = [...uniq.values()];
        for (const r of national.recs) Object.assign(r, nationalLevel(r, now));
        national.latest = national.recs.reduce((a, r) => (r.time !== null && (a === null || r.time > a) ? r.time : a), null);
        national.ok = true;
        national.error = '';
    } catch (e) {
        national.ok = false;   // 保留上次的國家測站資料
        national.error = e.message;
        console.warn('國家測站資料取得失敗', e);
    }
}

function buildNationalPopup(rec) {
    const lines = [`縣市: ${rec.city}`, `AQI: ${rec.aqi ?? '無資料'}${rec.status ? `（${rec.status}）` : ''}`,
                   ...(rec.pollutant ? [`主要污染物: ${rec.pollutant}`] : []),
                   `等級: ${rec.level}（依 ${rec.levelBasis}）`];
    const box = popupBox(`${rec.name}（環境部國家測站）`, lines);
    const add = (cls, text = '') => {
        const div = document.createElement('div');
        div.className = cls;
        div.textContent = text;
        box.appendChild(div);
        return div;
    };
    const grid = add('nat-obs');
    for (const [key, label, unit] of POLLUTANTS) {
        if (rec[key] === undefined) continue;
        const span = document.createElement('span');
        span.textContent = `${label}: ${rec[key] === null ? '無資料' : `${rec[key]} ${unit}`}`;
        grid.appendChild(span);
    }
    if (rec.ws !== undefined || rec.wd !== undefined) add('nat-line', `風: ${windText(rec.ws ?? null, rec.wd ?? null)}`);
    add('nat-line', `發布: ${formatTW(rec.time)}`);
    const trendBox = add('nat-trend');
    renderTrend(trendBox, rec);
    // 內容先開出來，趨勢抓到後再補上；高度已預留，彈窗不會跳動
    if (typeof Upwind === 'object') Upwind.decorate(box, trendBox, rec);   // 上風範圍與歷史玫瑰圖 (upwind.js)
    loadTrend().then(changed => { if (changed) renderTrend(trendBox, rec); });
    return box;
}

// --- 國家測站 24 小時趨勢 (AQI、PM2.5) ---
// 每站兩條長度 24 的陣列，每小時一格；沒有資料的小時是 null，線在那裡斷開，不連成假的線
const TREND_REFRESH_MS = 10 * 60 * 1000;
const TREND_HOURS = 24;
const HOUR_MS = 3600 * 1000;
const TREND_SERIES = [['aqi', 'AQI', 50], ['pm25', 'PM2.5', 20]];   // [欄位, 名稱, 縱軸上限至少多少]：空氣很好時不把小波動放大
const trend = { ok: null, start: null, stations: {}, nextAt: 0, loading: null };

// 回傳這次有沒有真的去抓 (true 表示要重畫)
async function loadTrend() {
    if (!trend.loading && Date.now() < trend.nextAt) return false;
    trend.loading ??= (async () => {
        try {
            const json = await fetchPage(`${TREND_URL}?t=${Math.floor(Date.now() / TREND_REFRESH_MS)}`);
            const start = Date.parse(String(json?.start ?? ''));
            if (!Number.isFinite(start) || typeof json.stations !== 'object' || json.stations === null) throw new Error('趨勢資料格式不符');
            Object.assign(trend, { ok: true, start, stations: json.stations });
        } catch (e) {
            trend.ok = false;   // 保留上次的趨勢；圖上有起訖時間，看得出是哪段時間
            console.warn('24 小時趨勢取得失敗', e);
        }
        trend.nextAt = Date.now() + (trend.ok ? TREND_REFRESH_MS : 60 * 1000);   // 失敗時 1 分鐘後再點開就會重試
        trend.loading = null;
    })();
    await trend.loading;
    return true;
}

function trendValues(rec, key) {
    const arr = trend.stations[rec.id.replace(/^moenv-/, '')]?.[key];
    return Array.from({ length: TREND_HOURS }, (_, i) => optNum(Array.isArray(arr) ? arr[i] : null) ?? null);
}

const trendHour = i => {
    const d = new Date(trend.start + i * HOUR_MS + TW_OFFSET_MS);
    return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${d.getUTCHours()} 時`;
};

function renderTrend(box, rec) {
    const series = TREND_SERIES.map(([key, label, minTop]) => ({ label, minTop, vals: trendValues(rec, key) }));
    const count = Math.max(...series.map(s => s.vals.filter(v => v !== null).length));
    const note = document.createElement('div');
    note.className = 'nat-note';
    if (trend.start === null || count === 0) {
        note.textContent = trend.ok === null ? '24 小時趨勢：載入中…' : trend.start === null ? '24 小時趨勢：暫時無法取得' : '24 小時趨勢：此站沒有資料';
        box.replaceChildren(note);
        return;
    }
    // 標題列平常寫說明，滑過或點圖時換成那個小時的數值：少占一行，320px 手機才放得下
    const summary = `24 小時趨勢（${count < TREND_HOURS ? `只有 ${count} 小時有資料，` : ''}點圖看數值）`;
    note.textContent = summary;
    const row = document.createElement('div');
    row.className = 'nat-charts';
    const charts = series.map(s => trendChart(s));
    row.append(...charts.map(c => c.el));
    // 兩張圖共用同一個時間：滑過或點任一張，都顯示那個小時的兩個數值
    const show = i => {
        charts.forEach(c => c.mark(i));
        note.textContent = i === null ? summary : `${trendHour(i)}：${series.map(s => `${s.label} ${s.vals[i] ?? '無資料'}`).join('，')}`;
    };
    for (const c of charts) {
        const pick = e => {
            const r = c.svg.getBoundingClientRect();
            show(Math.max(0, Math.min(TREND_HOURS - 1, Math.round((e.clientX - r.left) / r.width * TREND_W / TREND_STEP - 0.5))));
        };
        c.svg.addEventListener('pointerdown', pick);
        c.svg.addEventListener('pointermove', pick);
        c.svg.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse') show(null); });
    }
    box.replaceChildren(note, row);
}

const TREND_W = 120, TREND_H = 44, TREND_STEP = TREND_W / TREND_HOURS;

function trendChart({ label, minTop, vals }) {
    const svgEl = (tag, attrs) => {
        const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
        for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
        return el;
    };
    const known = vals.filter(v => v !== null);
    const lo = Math.min(...known), hi = Math.max(...known);
    const range = known.length === 0 ? '無資料' : lo === hi ? String(lo) : `${lo}–${hi}`;
    const top = Math.max(minTop, hi) * 1.1;
    const x = i => (i + 0.5) * TREND_STEP;
    const y = v => TREND_H - 1 - v / top * (TREND_H - 4);
    const svg = svgEl('svg', { viewBox: `0 0 ${TREND_W} ${TREND_H}`, role: 'img', 'aria-label': `${label} 最近 24 小時，範圍 ${range}` });
    svg.appendChild(svgEl('line', { x1: 0, x2: TREND_W, y1: TREND_H - 0.5, y2: TREND_H - 0.5, class: 'axis' }));
    // 連續有資料的小時連成線；中間缺一小時就斷開，前後都缺的單點畫成圓點
    let d = '';
    vals.forEach((v, i) => {
        if (v === null) return;
        const prev = i > 0 && vals[i - 1] !== null, next = i + 1 < vals.length && vals[i + 1] !== null;
        d += `${prev ? 'L' : 'M'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`;
        if (!prev && !next) svg.appendChild(svgEl('circle', { cx: x(i), cy: y(v), r: 1.8, class: 'dot1' }));
    });
    if (d) svg.appendChild(svgEl('path', { d, class: 'line' }));
    const cursor = svgEl('line', { y1: 0, y2: TREND_H, class: 'cursor', visibility: 'hidden' });
    const dot = svgEl('circle', { r: 3, class: 'mark', visibility: 'hidden' });
    svg.append(cursor, dot);
    const el = document.createElement('div');
    const cap = document.createElement('div'), axis = document.createElement('div');
    cap.className = 'nat-cap';
    cap.textContent = `${label} ${range}`;
    axis.className = 'nat-axis';
    for (const i of [0, TREND_HOURS - 1]) axis.appendChild(document.createElement('span')).textContent = trendHour(i);
    el.append(cap, svg, axis);
    return {
        el, svg,
        mark(i) {
            const on = i !== null;
            cursor.setAttribute('visibility', on ? 'visible' : 'hidden');
            dot.setAttribute('visibility', on && vals[i] !== null ? 'visible' : 'hidden');
            if (!on) return;
            cursor.setAttribute('x1', x(i));
            cursor.setAttribute('x2', x(i));
            if (vals[i] !== null) { dot.setAttribute('cx', x(i)); dot.setAttribute('cy', y(vals[i])); }
        }
    };
}

// 彈窗連同邊框不超出地圖；地圖很矮時在彈窗內捲動
function nationalPopupSize() {
    const { x, y } = map.getSize();
    const maxWidth = Math.max(200, Math.min(290, x - 60));
    const compact = window.matchMedia('(max-width: 768px) and (max-height: 700px)').matches;   // 與 styles.css 的矮手機樣式同一條件，邊距較小
    const roomy = x >= 700 && y >= 560;   // 大地圖上倒數計時不隱藏，移動地圖時留出它的位置
    return { minWidth: Math.min(250, maxWidth), maxWidth, maxHeight: Math.max(180, y - (compact ? 46 : 60)), autoPanPaddingTopLeft: roomy ? [5, 65] : [5, 5] };
}

// 輪播飛行途中拖曳地圖，Leaflet 會停在非整數縮放層級且不重畫 canvas，圓點和底圖錯開：拖曳結束時補到整數層級
map.on('dragend', () => { const z = map.getZoom(); if (!Number.isInteger(z)) map.setZoom(Math.round(z), { animate: false }); });

// 小地圖上，倒數計時、過期警示與圖例會蓋住彈窗：國家測站彈窗開著時先藏起來 (雨量彈窗由 rain.js 處理)
map.on('popupopen popupclose', e => {
    const { x, y } = map.getSize();
    document.body.classList.toggle('national-popup-open', e.type === 'popupopen' && (e.popup._source instanceof NationalMarker || e.popup._source === window.userMarker) && (x < 700 || y < 560));
});
map.on('resize', () => { const size = nationalPopupSize(); for (const m of nationalMarkers.values()) Object.assign(m.getPopup().options, size); });

function drawNational() {
    const check = document.getElementById('national-check');
    const show = !check || check.checked;
    const keep = new Set();
    for (const rec of national.recs) {
        keep.add(rec.id);
        let m = nationalMarkers.get(rec.id);
        if (!m) {
            m = new NationalMarker([rec.lat, rec.lng], {
                pane: NATIONAL_PANE, renderer: nationalRenderer, radius: 9,
                color: '#111', weight: 3, fillOpacity: 0.95
            });
            m.bindPopup(() => buildNationalPopup(m.nationalRec), nationalPopupSize());
            nationalMarkers.set(rec.id, m);
        } else {
            m.setLatLng([rec.lat, rec.lng]);
        }
        m.setStyle({ fillColor: getColor(rec.level), windTo: windArrow(rec) });
        m.nationalRec = rec;
        if (m.isPopupOpen()) m.getPopup().update();   // 已開啟的彈窗維持開啟，內容換成最新
        rec.marker = m;
        if (show) nationalLayer.addLayer(m); else nationalLayer.removeLayer(m);
    }
    for (const [id, m] of nationalMarkers) {
        if (keep.has(id)) continue;
        nationalLayer.removeLayer(m);
        nationalMarkers.delete(id);
    }
}

function nationalSummary() {
    if (national.ok === null) return '環境部國家測站：同步中…';
    if (national.recs.length === 0) return national.ok ? '環境部國家測站：目前沒有資料' : '環境部國家測站：暫時無法取得';
    const fresh = !isStale(national.latest, Date.now(), NATIONAL_STALE_MS);
    return `環境部國家測站：${national.recs.length} 站，發布時間 ${formatTW(national.latest)}${fresh ? '' : '（已過期）'}${national.ok ? '' : '，本次更新失敗，沿用上次資料'}`;
}

// --- 定時自動重新同步 ---
// 每 AUTO_SYNC_MS 自動同步一次；同步中或分頁在背景時跳過，回到前景時若已過時間就補一次
const AUTO_SYNC_MS = 10 * 60 * 1000;
const AUTO_SYNC_CHECK_MS = 30 * 1000;
const HM_FMT = new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
let nextSyncAt = null;
let syncReceived = 0;   // 本輪同步已取得的微型感測器筆數 (顯示進度用)

// 每頁抓完就更新「資料最新時間」與進度：手機上整輪同步可能要 2～3 分鐘，
// 原本要等全部頁抓完才更新，期間一直顯示「無」(2026-12-23 iPhone 回報)
function pageDone(received) {
    syncReceived = received;
    updateFreshness();
    updateNextSyncLabel();
}

function scheduleNextSync() {
    nextSyncAt = Date.now() + AUTO_SYNC_MS;
    updateNextSyncLabel();
}

function updateNextSyncLabel() {
    const el = document.getElementById('next-sync');
    if (!el) return;
    el.textContent = nextSyncAt === null
        ? `下次自動更新：同步中…${syncReceived > 0 ? `（已取得 ${syncReceived} 筆）` : ''}`
        : `下次自動更新：${HM_FMT.format(new Date(nextSyncAt))}（台灣時間，每 ${AUTO_SYNC_MS / 60000} 分鐘）`;
}

function autoSyncTick() {
    if (syncPromise || nextSyncAt === null || document.visibilityState === 'hidden') return false;
    if (Date.now() < nextSyncAt) return false;
    fetchData();
    return true;
}

// 把 API 原始資料轉成測站紀錄 (外部字串一律轉成字串，之後只用 textContent 顯示)
function readItem(item, now) {
    const props = item?.Thing?.properties || {};
    const coord = item?.Thing?.Locations?.[0]?.location?.coordinates;
    let lat = Array.isArray(coord) ? Number(coord[1]) : NaN;
    let lng = Array.isArray(coord) ? Number(coord[0]) : NaN;
    // 資料源有少數測站經緯度順序顛倒 (緯度 > 90 不可能)，對調回來，避免運鏡縮到全世界
    if (Math.abs(lat) > 90 && Math.abs(lng) <= 90) [lat, lng] = [lng, lat];
    const raw = item?.Observations?.[0]?.result;
    return {
        name: String(item?.Thing?.name ?? ''),
        city: String(props.city || props.county || ''),
        val: raw === null || raw === undefined ? null : raw,
        time: getObsTime(item),
        level: classifyItem(item, now),
        lat, lng,
        hasCoord: Number.isFinite(lat) && Number.isFinite(lng),
        inArea: lat >= TW_AREA.minLat && lat <= TW_AREA.maxLat && lng >= TW_AREA.minLng && lng <= TW_AREA.maxLng
    };
}

// 運鏡範圍只採台灣及離島附近的點；資料源少數座標錯誤 (如 [0,0]) 仍照畫，但不拉著運鏡縮到全世界
const TW_AREA = { minLat: 20, maxLat: 27, minLng: 116, maxLng: 123 };

// 各縣市的範圍 [南, 西, 北, 東]：內政部縣市界的外框，向外取到小數兩位 (約 1 公里)。
// 選縣市時只用落在該縣市範圍內的點運鏡：資料源有些感測器的縣市或座標標錯
// (2026-12-29 實例：20 個標「臺北市」的感測器座標在屏東測站，一選臺北市就縮到全島)。
// 標錯的可能是一整批，用「離群」判斷不可靠，所以改用固定範圍。
// 不含離本島或主島很遠、會把畫面拉開的小島：高雄市的東沙島與南沙太平島、基隆市的彭佳嶼；這些站仍照畫。
const COUNTY_AREA = new Map([
    ['臺北市', [24.96, 121.45, 25.22, 121.67]], ['新北市', [24.67, 121.28, 25.31, 122.01]], ['基隆市', [25.05, 121.62, 25.20, 121.81]],
    ['桃園市', [24.58, 120.98, 25.13, 121.48]], ['新竹市', [24.71, 120.87, 24.86, 121.04]], ['新竹縣', [24.42, 120.92, 24.95, 121.42]],
    ['苗栗縣', [24.28, 120.62, 24.75, 121.27]], ['臺中市', [23.99, 120.45, 24.45, 121.46]], ['彰化縣', [23.78, 120.22, 24.21, 120.69]],
    ['南投縣', [23.43, 120.61, 24.25, 121.35]], ['雲林縣', [23.43, 119.99, 23.87, 120.74]], ['嘉義市', [23.43, 120.38, 23.52, 120.51]],
    ['嘉義縣', [23.21, 120.11, 23.64, 120.96]], ['臺南市', [22.88, 120.02, 23.42, 120.66]], ['高雄市', [22.46, 120.17, 23.48, 121.05]],
    ['屏東縣', [21.89, 120.35, 22.89, 120.91]], ['宜蘭縣', [24.30, 121.31, 24.99, 121.97]], ['花蓮縣', [23.09, 120.98, 24.38, 121.78]],
    ['臺東縣', [21.94, 120.73, 23.45, 121.62]], ['澎湖縣', [23.18, 119.31, 23.78, 119.70]], ['金門縣', [24.37, 118.15, 25.00, 119.48]],
    ['連江縣', [25.94, 119.90, 26.39, 120.52]]
]);
const countyArea = name => COUNTY_AREA.get(String(name).replace(/台/g, '臺')) ?? null;
const inCountyArea = ([s, w, n, e], lat, lng) => lat >= s && lat <= n && lng >= w && lng <= e;

// 選縣市後運鏡要涵蓋的點 (空品與雨量共用)：範圍內的測站；一站都沒有時看整個縣市。
// 查不到範圍的名稱 (「所有」、資料源的怪字串) 回傳 null，由呼叫端照原本方式處理
function countyFrame(name, points) {
    const area = countyArea(name);
    if (!area) return null;
    const inside = points.filter(([lat, lng]) => inCountyArea(area, lat, lng));
    return inside.length > 0 ? inside : [[area[0], area[1]], [area[2], area[3]]];
}

function ingestPage(items, gen) {
    const now = Date.now();
    let newCities = false;
    for (const item of items) {
        const info = readItem(item, now);
        const id = item?.['@iot.id'] ?? `${info.name}@${info.lat},${info.lng}`;
        let rec = stations.get(id);
        if (!rec) {
            rec = { id, marker: null, markerLevel: null, onMap: false, card: null, ...info };
            stations.set(id, rec);
        } else {
            const moved = rec.lat !== info.lat || rec.lng !== info.lng;
            Object.assign(rec, info);
            if (moved && rec.marker && rec.hasCoord) rec.marker.setLatLng([rec.lat, rec.lng]);
        }
        rec.gen = gen;
        if (rec.city && !knownCities.has(rec.city)) { knownCities.add(rec.city); newCities = true; }

        syncMarker(rec);
        if (rec.card) updateCard(rec);
        else if (listRecs.length < LIST_LIMIT && matchesFilter(rec)) appendCard(rec);
    }
    if (newCities) updateCityDropdown();
}

// 同步完成後移除本次沒出現的測站
function removeMissingStations(gen) {
    let cityRemoved = false;
    for (const [id, rec] of stations) {
        if (rec.gen === gen) continue;
        if (rec.onMap) markersLayer.removeLayer(rec.marker);
        stations.delete(id);
    }
    rebuildList();   // 等級可能改變，清單依目前篩選重排 (最多 LIST_LIMIT 筆)
    const cities = new Set();
    for (const rec of stations.values()) if (rec.city) cities.add(rec.city);
    for (const c of knownCities) if (!cities.has(c)) { knownCities.delete(c); cityRemoved = true; }
    if (cityRemoved) updateCityDropdown(true);
}

// --- 4. 介面渲染 (地圖與清單) ---
function matchesFilter(rec) {
    return (selectedCity === '所有' || rec.city === selectedCity) &&
           (selectedQuality === '所有' || rec.level === selectedQuality);
}

function displayValue(rec) {
    return rec.val === null ? '無資料' : String(rec.val);
}

function popupBox(titleText, lines) {
    const box = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = titleText;
    box.appendChild(title);
    for (const line of lines) {
        box.appendChild(document.createElement('br'));
        box.appendChild(document.createTextNode(line));
    }
    return box;
}

function formatKm(m) {
    const r = Math.round(m / 10) * 10;
    return r < 1000 ? `${r} 公尺` : `${(m / 1000).toFixed(1)} 公里`;
}

// 最近的國家測站 (排除過期)；用來對照微型感測器與使用者位置。needPm25：只找有 PM2.5 數值的站
function nearestNational(lat, lng, needPm25 = false) {
    let best = null, bestD = Infinity;
    const here = L.latLng(lat, lng);
    for (const r of national.recs) {
        if (r.level === '異常' || (needPm25 && r.val === null)) continue;
        const d = here.distanceTo([r.lat, r.lng]);
        if (d < bestD) { best = r; bestD = d; }
    }
    return best ? { rec: best, dist: bestD } : null;
}

// 使用者附近的空品摘要：半徑內「非異常」微型感測器的 PM2.5 中位數，加上最近的國家測站
const NEARBY_RADIUS_M = 2000;
function nearbySummary(lat, lng) {
    const here = L.latLng(lat, lng);
    const vals = [];
    for (const r of stations.values()) {
        if (r.level === '異常' || !Number.isFinite(r.lat) || !Number.isFinite(r.lng)) continue;
        if (here.distanceTo([r.lat, r.lng]) <= NEARBY_RADIUS_M) vals.push(Number(r.val));
    }
    vals.sort((a, b) => a - b);
    const n = vals.length;
    const mid = n === 0 ? null : (n % 2 ? vals[(n - 1) / 2] : (vals[n / 2 - 1] + vals[n / 2]) / 2);
    const median = mid === null ? null : Math.round(mid * 10) / 10;   // 顯示到小數一位
    return { count: n, median, level: median === null ? null : getLevel(median), nat: nearestNational(lat, lng) };
}

function buildNearbyPopup(lat, lng) {
    const s = nearbySummary(lat, lng);
    const lines = [s.count > 0
        ? `${NEARBY_RADIUS_M / 1000} 公里內微型感測器 ${s.count} 站，PM2.5 中位數 ${s.median}（${s.level}）`
        : `${NEARBY_RADIUS_M / 1000} 公里內沒有即時的微型感測器`];
    if (s.nat) {
        const r = s.nat.rec;
        lines.push(`最近國家測站：${r.name}（${formatKm(s.nat.dist)}）AQI ${r.aqi ?? '無資料'}，${r.level}`);
        if (r.pollutant) lines.push(`主要污染物：${r.pollutant}`);
    }
    return popupBox('📍 你附近的空氣', lines);
}

function buildPopup(rec) {
    const lines = [`數值: ${displayValue(rec)}`, `等級: ${rec.level}`, `觀測: ${formatTW(rec.time)}`];
    const area = countyArea(rec.city);
    if (area && !inCountyArea(area, rec.lat, rec.lng)) lines.push(`※ 資料源標示為${rec.city}，但座標不在${rec.city}，位置或縣市可能有誤`);
    const near = nearestNational(rec.lat, rec.lng, true);
    if (near && near.dist <= 10000) {
        lines.push(`對照國家測站: ${near.rec.name}（${formatKm(near.dist)}）PM2.5 ${displayValue(near.rec)}`);
    }
    return popupBox(rec.name, lines);
}

function createMarker(rec) {
    const marker = L.circleMarker([rec.lat, rec.lng], {
        renderer: canvasRenderer,
        radius: 6,
        fillColor: getColor(rec.level),
        color: '#fff',
        weight: 1,
        fillOpacity: 0.8
    });
    marker.bindPopup(() => buildPopup(rec));   // 開啟時才產生內容，數值永遠最新
    rec.markerLevel = rec.level;
    return marker;
}

// 依目前篩選讓 marker 出現或隱藏；marker 只建立一次，之後重複使用
function syncMarker(rec) {
    const want = rec.hasCoord && matchesFilter(rec);
    if (want) {
        if (!rec.marker) rec.marker = createMarker(rec);
        else if (rec.markerLevel !== rec.level) {
            rec.marker.setStyle({ fillColor: getColor(rec.level) });
            rec.markerLevel = rec.level;
        }
        if (!rec.onMap) { markersLayer.addLayer(rec.marker); rec.onMap = true; }
    } else if (rec.onMap) {
        markersLayer.removeLayer(rec.marker);
        rec.onMap = false;
    }
}

function fillCard(card, rec) {
    card.style.borderLeft = `5px solid ${getColor(rec.level)}`;
    card.firstChild.textContent = rec.name;
    card.lastChild.textContent = `${rec.city} | PM2.5: ${displayValue(rec)}`;
}

function appendCard(rec) {
    const listEl = document.getElementById('station-info-list');
    if (!listEl) return;
    const card = document.createElement('div');
    card.className = 'station-card';
    const nameEl = document.createElement('div');
    nameEl.style.fontWeight = 'bold';
    const subEl = document.createElement('div');
    subEl.style.fontSize = '12px';
    subEl.style.color = '#666';
    card.append(nameEl, subEl);
    fillCard(card, rec);
    card.onclick = () => {
        if (!rec.hasCoord) return;
        map.flyTo([rec.lat, rec.lng], 15);
        syncMarker(rec);
        if (rec.marker && rec.onMap) rec.marker.openPopup();
    };
    rec.card = card;
    listRecs.push(rec);
    listEl.appendChild(card);
}

function updateCard(rec) {
    fillCard(rec.card, rec);
}

// 清單最多 LIST_LIMIT 筆，篩選改變時才整份重建
function rebuildList() {
    const listEl = document.getElementById('station-info-list');
    for (const rec of listRecs) rec.card = null;
    listRecs = [];
    if (listEl) listEl.replaceChildren();
    for (const rec of stations.values()) {
        if (listRecs.length >= LIST_LIMIT) break;
        if (matchesFilter(rec)) appendCard(rec);
    }
}

// 篩選條件改變 (下拉、圖表點擊、輪播)：重用既有 marker，只增減差異
function applyFilters(flyTo = true) {
    const points = [], outside = [];
    for (const rec of stations.values()) {
        syncMarker(rec);
        if (rec.onMap) (rec.inArea ? points : outside).push([rec.lat, rec.lng]);
    }
    rebuildList();
    const frame = countyFrame(selectedCity, points) ?? (points.length > 0 ? points : outside);

    // 視角運鏡
    if (flyTo && frame.length > 0) {
        map.flyToBounds(frame, { padding: [50, 50], maxZoom: 14, duration: 1.5 });
    }
}

// --- 5. 統計圖表 (含點擊空白重置功能) ---
function updateChart() {
    const canvas = document.getElementById('station-chart');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');

    // 計算各等級數量
    const counts = { '良好': 0, '普通': 0, '不良': 0, '危害': 0, '異常': 0 };
    for (const rec of stations.values()) {
        if (selectedCity === '所有' || rec.city === selectedCity) {
            if (counts[rec.level] !== undefined) counts[rec.level]++;
        }
    }

    if (myChart) myChart.destroy();

    // 對數軸無法表示 0 (log 0 無定義，0 筆的長條會消失且可能讓軸範圍異常)，
    // 因此任一等級為 0 筆時改用線性軸；全部大於 0 時維持對數軸避免差異過大
    const hasZero = Object.values(counts).some(v => v === 0);
    const yScale = hasZero
        ? { type: 'linear', beginAtZero: true, ticks: { precision: 0 } }
        : { type: 'logarithmic' };

    myChart = new Chart(ctx, {
        type: 'bar',
        data: {
            labels: Object.keys(counts),
            datasets: [{
                data: Object.values(counts),
                backgroundColor: ['#28a745', '#ffc107', '#fd7e14', '#dc3545', '#6c757d'],
                borderWidth: 1
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            scales: { y: yScale },
            plugins: { legend: { display: false } },
            onClick: (e, elements) => {
                // 關鍵修復：判斷點擊的是長條還是背景
                if (elements.length > 0) {
                    const idx = elements[0].index;
                    selectedQuality = Object.keys(counts)[idx];
                    addLog(`📊 篩選圖表: ${selectedQuality}`);
                } else {
                    selectedQuality = '所有';
                    addLog(`📊 重置圖表篩選`);
                }
                // 同步更新下拉選單與地圖
                document.getElementById('quality-select').value = selectedQuality;
                applyFilters(true);
            },
            onHover: (event, chartElement) => {
                event.native.target.style.cursor = chartElement[0] ? 'pointer' : 'default';
            }
        }
    });
}

// --- 6. 自動輪播系統 ---
function handleAutoPlay() {
    if (playTimer) clearInterval(playTimer);
    playTimer = setInterval(autoPlayStep, 5000); // 每 5 秒切換
}

// 暫停輪播 (輪播每 5 秒會運鏡移動地圖)；原本開著且有給原因才寫狀態列。回傳原本是否開著
function pauseAutoPlay(reason) {
    const check = document.getElementById('auto-play-check');
    const was = check.checked;
    check.checked = false;
    document.getElementById('play-status').innerText = '輪播暫停';
    if (was && reason) addLog(`⏸️ ${reason}`);
    return was;
}

// 目前縣市篩選下，各等級可畫在地圖上的測站數
function levelCountsForCity() {
    const counts = Object.fromEntries(qualityLevels.map(l => [l, 0]));
    for (const rec of stations.values()) {
        if (rec.hasCoord && (selectedCity === '所有' || rec.city === selectedCity)) counts[rec.level]++;
    }
    return counts;
}

// 輪播一步：跳過 0 站的等級；全部為 0 時暫停並說明原因
function autoPlayStep() {
    const statusEl = document.getElementById('play-status');
    const isEnabled = document.getElementById('auto-play-check').checked;
    if (!isEnabled) { statusEl.innerText = "輪播暫停"; return; }
    if (stations.size === 0) {
        // 同步進行中或尚未開始：等待；同步已結束仍 0 站：暫停並說明
        statusEl.innerText = syncPromise || nextSyncAt === null ? "等待數據..." : "輪播暫停：目前沒有任何測站資料";
        return;
    }

    const counts = levelCountsForCity();
    let next = -1;
    for (let i = 1; i <= qualityLevels.length; i++) {
        const idx = (currentPlayIdx + i) % qualityLevels.length;
        if (counts[qualityLevels[idx]] > 0) { next = idx; break; }
    }
    if (next < 0) {
        statusEl.innerText = `輪播暫停：${selectedCity === '所有' ? '全台' : selectedCity}沒有可顯示的測站`;
        return;
    }

    const unchanged = qualityLevels[next] === selectedQuality;
    currentPlayIdx = next;
    selectedQuality = qualityLevels[next];
    const onlyOne = qualityLevels.filter(l => counts[l] > 0).length === 1;

    // 更新 UI
    document.getElementById('quality-select').value = selectedQuality;
    statusEl.innerText = `巡檢中: ${selectedQuality}${onlyOne ? '（其他等級 0 站）' : ''}`;
    if (!unchanged) applyFilters(true); // 觸發運鏡；只剩同一等級時不重複運鏡
}

// --- 工具與輔助函式 ---
function getLevel(v) {
    if (v < 0) return '異常';
    if (v <= 35) return '良好';
    if (v <= 75) return '普通';
    if (v <= 150) return '不良';
    return '危害';
}

// 取觀測時間 (毫秒)；phenomenonTime 可能是區間 "start/end"，取結束時間
function getObsTime(item) {
    const t = item?.Observations?.[0]?.phenomenonTime;
    if (!t) return null;
    const ms = Date.parse(String(t).split('/').pop());
    return Number.isFinite(ms) ? ms : null;
}

function isStale(obsTime, now = Date.now(), limitMs = STALE_THRESHOLD_MS) {
    return obsTime === null || now - obsTime > limitMs;
}

// 等級判定：數值門檻沿用 getLevel；無觀測、負值或過期一律歸「異常」
function classifyItem(item, now = Date.now()) {
    return levelOf(item?.Observations?.[0]?.result, getObsTime(item), now);
}

function levelOf(raw, obsTime, now = Date.now(), limitMs = STALE_THRESHOLD_MS) {
    const val = raw === null || raw === undefined || raw === '' ? NaN : Number(raw);
    if (!Number.isFinite(val)) return '異常';
    if (isStale(obsTime, now, limitMs)) return '異常';
    return getLevel(val);
}

// 國家測站等級：依環境部 AQI (0–50 良好、51–100 普通、101–150 不良、151 以上危害，
// 不良對應官方「對敏感族群不健康」，危害合併官方 151 以上各級)；
// 沒有 AQI (如設備維護) 時退回 PM2.5 門檻；過期一律異常
function aqiLevel(aqi) {
    if (aqi <= 50) return '良好';
    if (aqi <= 100) return '普通';
    if (aqi <= 150) return '不良';
    return '危害';
}

function nationalLevel(rec, now = Date.now()) {
    const aqi = rec.aqi === null || rec.aqi === undefined || rec.aqi === '' ? NaN : Number(rec.aqi);
    if (Number.isFinite(aqi) && aqi >= 0) {
        return { level: isStale(rec.time, now, NATIONAL_STALE_MS) ? '異常' : aqiLevel(aqi), levelBasis: 'AQI' };
    }
    return { level: levelOf(rec.val, rec.time, now, NATIONAL_STALE_MS), levelBasis: 'PM2.5，無 AQI' };
}

// 頁面長時間開著時，資料會隨時間變過期：定期重算等級 (不重新抓取)
const STALE_RECHECK_MS = 60 * 1000;
function recheckStaleness() {
    if (syncPromise) return;
    const now = Date.now();
    let natChanged = false;
    for (const rec of national.recs) {
        const nl = nationalLevel(rec, now);
        // 風的資料過期時等級可能沒變 (沒有 AQI 的站本來就是異常)，箭頭仍要拿掉
        if (nl.level !== rec.level || rec.marker?.options.windTo !== windArrow(rec)) { Object.assign(rec, nl); natChanged = true; }
    }
    if (natChanged) drawNational();
    if (stations.size === 0) { updateFreshness(); return; }
    let changed = 0;
    for (const rec of stations.values()) {
        const lv = levelOf(rec.val, rec.time, now);
        if (lv !== rec.level) { rec.level = lv; changed++; }
    }
    updateFreshness();
    if (changed > 0) {
        applyFilters(false);
        updateChart();
    }
}

function formatTW(ms) {
    return ms === null ? '無' : TW_TIME_FMT.format(new Date(ms));
}

// 狀態列顯示資料最新時間；整批都過期時顯示警示 (不擋操作)
function updateFreshness() {
    let latest = null;
    for (const rec of stations.values()) {
        if (rec.time !== null && (latest === null || rec.time > latest)) latest = rec.time;
    }
    // nextSyncAt 為 null 表示同步進行中 (每輪結束才排下一次)
    const syncing = nextSyncAt === null;
    const infoEl = document.getElementById('data-freshness');
    // 第一輪還沒拿到任何微型感測器：國家測站先回來時顯示「同步中…」而不是「無」
    if (infoEl) infoEl.textContent = latest === null && stations.size === 0 && syncing ? '資料最新時間：同步中…' : `資料最新時間：${formatTW(latest)}（台灣時間）`;
    const natEl = document.getElementById('national-info');
    if (natEl) natEl.textContent = nationalSummary();
    const banner = document.getElementById('stale-banner');
    // 同步途中先回來的頁可能剛好都是過期站：同步中只會收起警示、不新顯示，等整輪結束再判斷
    if (banner && !(syncing && banner.style.display !== 'block' && stations.size > 0 && isStale(latest))) {
        const allStale = stations.size > 0 && isStale(latest);
        const natFresh = national.recs.length > 0 && !isStale(national.latest, Date.now(), NATIONAL_STALE_MS);
        banner.textContent = !allStale ? ''
            : natFresh
                ? `⚠️ 微型感測器已逾 ${STALE_THRESHOLD_MS / 3600000} 小時未更新（最新 ${formatTW(latest)}），灰點非即時；黑框大圓點為環境部國家測站（${formatTW(national.latest)} 發布）`
                : `⚠️ 資料源已逾 ${STALE_THRESHOLD_MS / 3600000} 小時未更新（最新 ${formatTW(latest)}），以下數值非即時`;
        banner.style.display = allStale ? 'block' : 'none';
    }
}

function getColor(l) {
    return {'良好':'#28a745','普通':'#ffc107','不良':'#fd7e14','危害':'#dc3545','異常':'#6c757d'}[l];
}

// 狀態列只顯示最新一條。pinMs：這則要留在畫面上的時間 (毫秒)，期間的新訊息接在它下面，
// 不會把它蓋掉 (例如定位被拒的說明，否則同步中每頁的進度訊息幾秒內就蓋過去)
let pinnedLog = null;
function addLog(msg, pinMs = 0) {
    const el = document.getElementById('station-status-summary');
    if (pinMs > 0) pinnedLog = { msg, until: Date.now() + pinMs };
    else if (pinnedLog && Date.now() >= pinnedLog.until) pinnedLog = null;
    if (el) el.innerText = pinnedLog && pinnedLog.msg !== msg ? `${pinnedLog.msg}\n${msg}` : msg;
}

// 縣市下拉：只插入新出現的縣市 (依排序位置)；rebuild=true 時才整份重建
function updateCityDropdown(rebuild = false) {
    const s = document.getElementById('city-select');
    const currentVal = s.value;
    if (rebuild) {
        while (s.options.length > 1) s.remove(1);
    }
    const existing = new Set([...s.options].slice(1).map(o => o.value));
    for (const c of [...knownCities].sort()) {
        if (existing.has(c)) continue;
        const opt = document.createElement('option');
        opt.value = c;
        opt.textContent = c;
        let before = null;
        for (let i = 1; i < s.options.length; i++) {
            if (s.options[i].value > c) { before = s.options[i]; break; }
        }
        s.insertBefore(opt, before);
        existing.add(c);
    }
    s.value = existing.has(currentVal) ? currentVal : '所有'; // 保持用戶原本的選擇
    // 選中的縣市已不在資料中：篩選一併退回「所有」，避免畫面與篩選狀態不一致
    if (selectedCity !== '所有' && !existing.has(selectedCity)) {
        selectedCity = '所有';
        applyFilters(false);
    }
}

function closeStartModal() {
    if (newYear.active) {
        newYear.dismissed = newYear.year;   // 使用者關掉跨年畫面：今年不再自動開啟
        stopNewYearTimer();
        newYear.active = false;
        restoreModalText();
    } else {
        // 元旦 00:00 之後才關掉開場視窗：開場畫面已顯示元旦與煙火，不再跳出第二次慶祝
        const win = newYearWindow(Date.now());
        if (win && Date.now() >= win.target) newYear.dismissed = win.year;
    }
    document.getElementById('modal').style.display = 'none';
    stopFireworks();
}

// --- 跨年倒數與煙火 (台灣時間) ---
// 已進入地圖時，元旦前 10 秒全螢幕大倒數，00:00 放煙火並顯示新年快樂，3 分鐘後自動回到地圖。
// 開場視窗還開著時不另外啟動 (開場畫面本身已有煙火與元旦文字)；使用者關掉後當年不再開啟。
const NY_COUNTDOWN_MS = 10 * 1000;
const NY_CELEBRATE_MS = 3 * 60 * 1000;
const NY_TICK_MS = 200;   // 倒數期間較密的更新，避免秒數跳號
const newYear = { active: false, target: null, year: null, fired: false, dismissed: null, timer: null };
const MODAL_TEXT = { brand: null, close: null };   // 第一次跨年時從 index.html 讀取原文字，結束後還原

// 回傳目前落在倒數或慶祝區間內的元旦 (UTC 毫秒)，否則 null
function newYearWindow(nowMs) {
    const { year } = twParts(nowMs);
    for (const y of [year, year + 1]) {
        const t = twMidnight(y, 1, 1);
        if (nowMs >= t - NY_COUNTDOWN_MS && nowMs < t + NY_CELEBRATE_MS) return { target: t, year: y };
    }
    return null;
}

function checkNewYear(nowMs) {
    const win = newYearWindow(nowMs);
    if (!win) {
        if (newYear.active) endNewYear();
        return;
    }
    if (!newYear.active) {
        if (newYear.dismissed === win.year || isModalOpen()) return;
        startNewYear(win);
    }
    renderNewYear(nowMs);
}

function startNewYear(win) {
    Object.assign(newYear, { active: true, target: win.target, year: win.year, fired: false });
    const modal = document.getElementById('modal');
    if (MODAL_TEXT.brand === null) {
        MODAL_TEXT.brand = modal.querySelector('.brand-text').textContent;
        MODAL_TEXT.close = modal.querySelector('.close-btn').textContent;
    }
    // 清掉開場煙火停止時留在 canvas 上的最後一格
    const canvas = document.getElementById('fireworks-canvas');
    if (canvas) canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
    modal.classList.add('new-year');
    modal.style.display = 'flex';
    document.querySelector('#modal .close-btn').textContent = '回到地圖 ×';
    stopNewYearTimer();
    newYear.timer = setInterval(() => checkNewYear(Date.now()), NY_TICK_MS);
}

function renderNewYear(nowMs) {
    const remaining = newYear.target - nowMs;
    const brand = document.querySelector('#modal .brand-text');
    const greet = document.getElementById('dynamic-greeting');
    if (remaining > 0) {
        brand.textContent = `跨年倒數 ${newYear.year}`;
        greet.textContent = String(Math.ceil(remaining / 1000));
        return;
    }
    brand.textContent = MODAL_TEXT.brand;
    greet.textContent = `${newYear.year} 新年快樂`;
    document.getElementById('modal').classList.add('celebrate');
    if (!newYear.fired) {
        newYear.fired = true;
        initFireworks();
    }
}

function endNewYear() {
    stopNewYearTimer();
    newYear.active = false;
    restoreModalText();
    document.getElementById('modal').style.display = 'none';
    stopFireworks();
}

function stopNewYearTimer() {
    if (newYear.timer !== null) { clearInterval(newYear.timer); newYear.timer = null; }
}

function restoreModalText() {
    const modal = document.getElementById('modal');
    modal.classList.remove('new-year', 'celebrate');
    if (MODAL_TEXT.brand === null) return;
    modal.querySelector('.brand-text').textContent = MODAL_TEXT.brand;
    modal.querySelector('.close-btn').textContent = MODAL_TEXT.close;
}

// 煙火特效：關閉開場視窗後停止發射計時器與動畫
const fireworks = { timer: null, rafId: null, particles: [] };

function isModalOpen() {
    return document.getElementById('modal').style.display !== 'none';
}

// 更新粒子並移除已淡出者；倒序走訪，splice 不會漏掉下一顆
function stepParticles(particles, draw) {
    for (let i = particles.length - 1; i >= 0; i--) {
        const p = particles[i];
        p.x += Math.cos(p.angle) * p.speed;
        p.y += Math.sin(p.angle) * p.speed + 0.5; // 重力
        p.alpha -= 0.01;
        if (p.alpha <= 0) { particles.splice(i, 1); continue; }
        if (draw) draw(p);
    }
}

function stopFireworks() {
    if (fireworks.timer !== null) { clearInterval(fireworks.timer); fireworks.timer = null; }
    if (fireworks.rafId !== null) { cancelAnimationFrame(fireworks.rafId); fireworks.rafId = null; }
    fireworks.particles.length = 0;
}

function initFireworks() {
    const canvas = document.getElementById('fireworks-canvas');
    if (!canvas || !isModalOpen()) return;
    stopFireworks();
    const ctx = canvas.getContext('2d');
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;

    const particles = fireworks.particles;
    const drawParticle = p => {
        ctx.globalAlpha = p.alpha;
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, 2, 0, Math.PI * 2);
        ctx.fill();
    };
    function animate() {
        fireworks.rafId = null;
        if (!isModalOpen()) { stopFireworks(); return; } // 關閉視窗後停止渲染

        ctx.globalAlpha = 1;
        ctx.fillStyle = 'rgba(0, 0, 0, 0.1)';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        stepParticles(particles, drawParticle);
        fireworks.rafId = requestAnimationFrame(animate);
    }
    animate();

    // 定時發射煙火
    fireworks.timer = setInterval(() => {
        if (!isModalOpen()) { stopFireworks(); return; }
        const x = Math.random() * canvas.width;
        const y = canvas.height * 0.5 + Math.random() * 200;
        const color = `hsl(${Math.random() * 360}, 100%, 60%)`;
        for (let i = 0; i < 40; i++) {
            particles.push({
                x: x, y: y, color: color,
                angle: Math.random() * Math.PI * 2,
                speed: Math.random() * 4 + 1,
                alpha: 1
            });
        }
    }, 600);
}

// --- 程式進入點 (Entry Point) ---
window.onload = () => {
    // 1. 優先：啟動 UI 相關 (時鐘、煙火)，讓用戶覺得系統反應快
    updateClocks();
    initFireworks();
    setInterval(updateClocks, 1000);

    // 2. 異步：開始抓資料 (不會卡住畫面)
    fetchData();

    // 3. 邏輯：啟動輪播監聽與過期重算
    handleAutoPlay();
    setInterval(recheckStaleness, STALE_RECHECK_MS);
    setInterval(autoSyncTick, AUTO_SYNC_CHECK_MS);
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') autoSyncTick();
    });

    // 4. 事件綁定
    document.getElementById('city-select').onchange = (e) => {
        selectedCity = e.target.value; applyFilters(true); updateChart();
    };
    document.getElementById('quality-select').onchange = (e) => {
        selectedQuality = e.target.value; applyFilters(true);
    };
    document.getElementById('national-check').onchange = () => drawNational();
    // 定位：監聽函式固定一份，每次請求前先清掉上次沒觸發的，避免重複點擊後累積
    const locateBtn = document.getElementById('locate-btn');
    let locateTry = 0;            // 目前是第幾種方式 (LOCATE.attempts 的索引)
    let locateGiveUpTimer = null;
    function endLocate(btnText) {
        clearTimeout(locateGiveUpTimer);
        map.off('locationfound', onLocationFound).off('locationerror', onLocationError);
        locateBtn.classList.remove('searching');
        locateBtn.innerHTML = btnText;
        restoreLocateBtnLater();   // 2 秒後恢復按鈕文字，但保留標記
    }
    function onLocationFound(e) {
        endLocate('✅ 已定位');
        // 誤差與位置的時間照實寫出：Wi-Fi、基地台的位置可能差幾公里，也可能是幾分鐘前的
        const acc = Number.isFinite(e.accuracy) ? e.accuracy : null;
        const ageMin = Number.isFinite(e.timestamp) ? Math.floor((Date.now() - e.timestamp) / 60000) : 0;   // 超過 10 分鐘是裝置時鐘不準，不顯示
        const detail = [acc !== null ? `誤差約 ${formatKm(Math.max(acc, 10))}` : '', ageMin >= 1 && ageMin <= 10 ? `${ageMin} 分鐘前的位置` : ''].filter(Boolean).join('，');
        addLog(`✅ 已取得你的位置${detail ? `（${detail}）` : ''}`, 10000);
        // 視角自己設，不用 map.locate 的 setView：逾時放棄後才晚到的結果就不會移動地圖。誤差大時自動縮小到看得到整個範圍
        if (e.bounds) map.setView(e.latlng, Math.min(map.getBoundsZoom(e.bounds), 15));

        // 清除舊標記並新增科技標記
        if (window.userMarker) map.removeLayer(window.userMarker);
        if (window.userAccuracy) map.removeLayer(window.userAccuracy);
        window.userAccuracy = acc !== null
            ? L.circle(e.latlng, { radius: acc, interactive: false, color: '#3498db', weight: 1, fillOpacity: 0.12 }).addTo(map).bringToBack()
            : null;
        const techIcon = L.divIcon({
            className: 'tech-radar-marker',
            html: '<div class="radar-center"></div><div class="radar-ring"></div>',
            iconSize: [12, 12],
            iconAnchor: [6, 6]
        });
        const { lat, lng } = e.latlng;
        // 輪播會在 5 秒內把地圖移走並切換等級篩選：定位後暫停輪播、改回顯示所有等級與所有縣市 (先前可能選了別的縣市)，讓使用者看得到自己附近
        pauseAutoPlay('已暫停輪播，方便查看你附近的測站');
        const hadFilter = selectedQuality !== '所有' || selectedCity !== '所有';
        if (hadFilter) {
            selectedQuality = selectedCity = '所有';
            document.getElementById('quality-select').value = '所有';
            document.getElementById('city-select').value = '所有';
            applyFilters(false);   // 不運鏡，地圖留在使用者位置
        }
        window.userMarker = L.marker(e.latlng, { icon: techIcon }).addTo(map);
        // 附近空品摘要：開啟時才計算，資料更新後再點一次標記就是最新
        window.userMarker.bindPopup(() => {
            const box = typeof Rain === 'object' && Rain.state.active ? Rain.nearbyPopup(lat, lng) : buildNearbyPopup(lat, lng);
            if (acc !== null && acc > LOCATE.coarseM) box.append(document.createElement('br'), `※ 你的位置誤差約 ${formatKm(acc)}，附近測站僅供參考`);
            return box;
        }).openPopup();

        if (hadFilter) updateChart();   // 放最後：圖表程式庫沒載入時，不影響定位標記與附近摘要
    }
    // 2 秒後恢復按鈕文字；期間又按了定位 (定位中) 就不蓋掉
    let restoreBtnTimer = null;
    function restoreLocateBtnLater() {
        clearTimeout(restoreBtnTimer);   // 前一次定位留下的計時器，不可提早蓋掉這一次的結果
        restoreBtnTimer = setTimeout(() => { if (!locateBtn.classList.contains('searching')) locateBtn.innerHTML = '📍 定位'; }, 2000);
    }
    // 定位失敗：不留監看；暫停輪播，地圖不再自己移動。
    // 被拒絕 (code 1，例如 iPhone Safari 不允許取得位置) 不重試，停在台灣全圖，狀態列提示一次怎麼開啟
    // (2026-12-23 iPhone 回報：拒絕定位後輪播仍每 5 秒運鏡，看起來像地圖一直跑位)
    // 逾時或暫時拿不到 (code 3、2) 換高精度再試一次；還是不行才說明，地圖留在原處
    function onLocationError(err) {
        const denied = err && err.code === 1;
        if (!denied && locateTry + 1 < LOCATE.attempts.length) {
            locateTry++;
            const next = LOCATE.attempts[locateTry];
            addLog(`🛰️ 還在找你的位置，改用高精度再試一次，最多再等 ${Math.round(next.timeout / 1000)} 秒...`, next.giveUpMs);
            requestLocation();
            return;
        }
        endLocate(denied ? '🚫 未授權' : '❌ 失敗');
        pauseAutoPlay();
        if (denied) {
            map.stop();
            map.setView(DEFAULT_VIEW.center, DEFAULT_VIEW.zoom, { animate: false });
            addLog('📍 未取得定位權限：地圖停在台灣全圖，輪播已暫停。要使用定位，請在手機設定允許瀏覽器取得位置，再按「定位」', LOCATE.noticeMs);
        } else {
            addLog('❌ 找不到你的位置，地圖留在原處，輪播已暫停。請確認手機的定位功能已開啟，到窗邊或戶外再按一次「定位」；也可以用縣市選單找測站', LOCATE.noticeMs);
        }
    }
    // 瀏覽器一直沒有回應 (多半是授權視窗還開著)：停止等待，晚到的結果不再處理
    function onLocationNoReply() {
        endLocate('❌ 失敗');
        pauseAutoPlay();
        addLog('❌ 瀏覽器一直沒有回應定位要求，地圖留在原處，輪播已暫停。如果畫面上有詢問位置的視窗，請先按允許，再按一次「定位」', LOCATE.noticeMs);
    }
    function requestLocation() {
        map.off('locationfound', onLocationFound).off('locationerror', onLocationError);
        map.once('locationfound', onLocationFound).once('locationerror', onLocationError);
        const { giveUpMs, ...options } = LOCATE.attempts[locateTry];
        clearTimeout(locateGiveUpTimer);
        locateGiveUpTimer = setTimeout(onLocationNoReply, giveUpMs);
        map.locate({ setView: false, ...options });
    }
    locateBtn.onclick = function() {
        // 定位進行中忽略再點：避免前一次逾時失敗把後一次的成功監聽移掉
        if (locateBtn.classList.contains('searching')) return;
        locateBtn.classList.add('searching'); // 啟動 CSS 雙層光圈
        locateBtn.innerHTML = '🛰️ 定位中';
        addLog('🛰️ 正在取得你的位置，如果跳出詢問視窗請按允許...', LOCATE.attempts[0].giveUpMs);
        locateTry = 0;
        requestLocation();
    };
    // 使用者自己拖曳、縮放或點地圖時暫停輪播，避免手機上看到一半地圖被運鏡拉走
    const pauseByUser = () => pauseAutoPlay('你正在操作地圖，已暫停輪播（可用輪播開關再開啟）');
    map.getContainer().addEventListener('pointerdown', pauseByUser);
    map.getContainer().addEventListener('wheel', pauseByUser, { passive: true });
    document.getElementById('show-chart-btn').onclick = () => {
        document.getElementById('chart-floating-window').style.display = 'block';
        updateChart(); // 開啟時重繪一次
    };
    document.getElementById('chart-close').onclick = () => {
        document.getElementById('chart-floating-window').style.display = 'none';
    };
    document.getElementById('chart-close').className = 'close-x'; // 確保樣式套用
    document.getElementById('refresh-now-btn').onclick = () => {
        fetchData(); // 手動觸發重新同步
    };
    document.getElementById('legend-trigger').onclick = () => {
        const body = document.getElementById('legend-body');
        body.style.display = body.style.display === 'none' ? 'block' : 'none';
    };
};
