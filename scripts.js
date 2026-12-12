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

// --- 1. 地圖初始化 (立即執行) ---
// 上萬個點改用 Canvas 繪製 (preferCanvas + 共用 renderer)，避免上萬個 SVG 節點
const canvasRenderer = L.canvas({ padding: 0.5 });
const map = L.map('map', { zoomControl: false, tap: true, preferCanvas: true, renderer: canvasRenderer }).setView([23.6, 121.0], 7);
// OSM 圖磚使用政策：須標示出處；官方建議用不帶子網域的 tile.openstreetmap.org
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> 貢獻者'
}).addTo(map);
markersLayer.addTo(map);

// --- 人文巡檢引擎：按年份的節日／節氣資料 ---
// 放假日與補假依行政院人事行政總處「政府行政機關辦公日曆表」(115、116 年)；
// 節氣日期依中央氣象署「日曆資料表」(臺灣時間)。元宵節為農曆正月十五 (非放假日)。
// 新年度請比照格式新增；查無該年資料時只顯示農曆，不顯示節日。
const CALENDAR_BY_YEAR = {
    2026: {
        holidays: {
            "1-1": "元旦（開國紀念日）",
            "2-15": "小年夜（除夕前一日）", "2-16": "農曆除夕", "2-17": "春節初一", "2-18": "春節初二",
            "2-19": "春節初三", "2-20": "春節初四（補假）", "2-21": "春節初五",
            "2-27": "和平紀念日補假", "2-28": "和平紀念日", "3-3": "元宵節",
            "4-3": "兒童節補假", "4-4": "兒童節", "4-5": "清明節（民族掃墓節）", "4-6": "清明節補假",
            "5-1": "勞動節", "6-19": "端午節", "9-25": "中秋節", "9-28": "教師節",
            "10-9": "國慶日補假", "10-10": "國慶日", "10-25": "臺灣光復節", "10-26": "臺灣光復節補假",
            "12-25": "行憲紀念日（聖誕節）"
        },
        terms: {
            "1-5": "小寒", "1-20": "大寒", "2-4": "立春", "2-18": "雨水", "3-5": "驚蟄", "3-20": "春分",
            "4-5": "清明", "4-20": "穀雨", "5-5": "立夏", "5-21": "小滿", "6-5": "芒種", "6-21": "夏至",
            "7-7": "小暑", "7-23": "大暑", "8-7": "立秋", "8-23": "處暑", "9-7": "白露", "9-23": "秋分",
            "10-8": "寒露", "10-23": "霜降", "11-7": "立冬", "11-22": "小雪", "12-7": "大雪", "12-22": "冬至"
        }
    },
    2027: {
        holidays: {
            "1-1": "元旦（開國紀念日）",
            "2-4": "小年夜（除夕前一日）", "2-5": "農曆除夕", "2-6": "春節初一", "2-7": "春節初二",
            "2-8": "春節初三", "2-9": "春節初四（補假）", "2-10": "春節初五（補假）", "2-20": "元宵節",
            "2-28": "和平紀念日", "3-1": "和平紀念日補假",
            "4-4": "兒童節", "4-5": "清明節（民族掃墓節）", "4-6": "兒童節補假",
            "4-30": "勞動節補假", "5-1": "勞動節", "6-9": "端午節", "9-15": "中秋節", "9-28": "教師節",
            "10-10": "國慶日", "10-11": "國慶日補假", "10-25": "臺灣光復節",
            "12-24": "行憲紀念日補假", "12-25": "行憲紀念日（聖誕節）", "12-31": "元旦補假"
        },
        terms: {
            "1-5": "小寒", "1-20": "大寒", "2-4": "立春", "2-19": "雨水", "3-6": "驚蟄", "3-21": "春分",
            "4-5": "清明", "4-20": "穀雨", "5-6": "立夏", "5-21": "小滿", "6-6": "芒種", "6-21": "夏至",
            "7-7": "小暑", "7-23": "大暑", "8-8": "立秋", "8-23": "處暑", "9-8": "白露", "9-23": "秋分",
            "10-8": "寒露", "10-23": "霜降", "11-7": "立冬", "11-22": "小雪", "12-7": "大雪", "12-22": "冬至"
        }
    }
};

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

function getSpecialDateInfo(date) {
    const { year, month, day } = twParts(date.getTime());
    const key = `${month}-${day}`;
    const cal = CALENDAR_BY_YEAR[year];
    const lunar = LUNAR_FMT.format(date);
    const special = cal ? (cal.holidays[key] || cal.terms[key]) : undefined;
    return { text: special || `${year} 穩定巡檢中`, lunar, year, hasCalendar: !!cal };
}

function updateClocks() {
    const now = new Date();
    const info = getSpecialDateInfo(now);

    // 更新側欄時鐘
    document.getElementById('side-time').innerText = CLOCK_FMT.format(now);
    document.getElementById('lunar-info').innerText = `農曆 ${info.lunar} | ${info.text}`;

    // 更新開場文字 (若視窗還在)
    const greetingEl = document.getElementById('dynamic-greeting');
    if(greetingEl) greetingEl.innerText = info.text;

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

const FETCH_TIMEOUT_MS = 30000;   // 單頁逾時，避免卡住整個同步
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
            return await fetchPage(url);
        } catch (e) {
            if (attempt >= RETRY.max || e.retryable === false) throw e;
            const wait = RETRY.baseMs * 2 ** attempt;
            addLog(`🔁 第 ${pageNo} 頁失敗，${wait / 1000} 秒後重試 (${attempt + 1}/${RETRY.max})：${e.message}`);
            console.warn(`第 ${pageNo} 頁抓取失敗，準備重試`, e);
            await new Promise(r => setTimeout(r, wait));
        }
    }
}

async function runSync() {
    addLog("🌐 啟動 IoT 大數據串接...");
    const gen = ++syncGen;
    let nextURL = API_URL;
    let received = 0;
    let page = 1;
    nextSyncAt = null;
    updateNextSyncLabel();

    try {
        while (nextURL) {
            const json = await fetchPageWithRetry(nextURL, page);
            const newData = Array.isArray(json.value) ? json.value : [];
            received += newData.length;
            nextURL = json['@iot.nextLink'] || null;

            // 每一頁只把新資料加上地圖／清單，不清空重畫
            ingestPage(newData, gen);
            addLog(`📡 第 ${page} 頁同步完成 (累計 ${received} 站)...`);
            page++;
        }
        removeMissingStations(gen);
        addLog(`✅ 全台同步完成 (共 ${stations.size} 測站)`);
        updateFreshness();
        updateChart(); // 數據全抓完後更新圖表
    } catch (e) {
        if (received > 0) {
            // 重試仍失敗：保留已抓到的資料 (不移除本次未出現的測站)，標示部分完成
            addLog(`⚠️ 部分完成：本次取得 ${received} 站，第 ${page} 頁重試後仍失敗（${e.message}）`);
            console.warn('同步部分完成', e);
        } else {
            addLog(`❌ 同步中斷: ${e.message}`);
            console.error(e);
        }
        updateFreshness();   // 中途失敗也更新已取得資料的最新時間與警示
        updateChart();
    } finally {
        scheduleNextSync();
    }
}

// --- 定時自動重新同步 ---
// 每 AUTO_SYNC_MS 自動同步一次；同步中或分頁在背景時跳過，回到前景時若已過時間就補一次
const AUTO_SYNC_MS = 10 * 60 * 1000;
const AUTO_SYNC_CHECK_MS = 30 * 1000;
const HM_FMT = new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
let nextSyncAt = null;

function scheduleNextSync() {
    nextSyncAt = Date.now() + AUTO_SYNC_MS;
    updateNextSyncLabel();
}

function updateNextSyncLabel() {
    const el = document.getElementById('next-sync');
    if (!el) return;
    el.textContent = nextSyncAt === null
        ?'下次自動更新：同步中…'
        : `下次自動更新：${HM_FMT.format(new Date(nextSyncAt))}（每 ${AUTO_SYNC_MS / 60000} 分鐘）`;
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

function buildPopup(rec) {
    const box = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = rec.name;
    box.appendChild(title);
    for (const line of [`數值: ${displayValue(rec)}`, `等級: ${rec.level}`, `觀測: ${formatTW(rec.time)}`]) {
        box.appendChild(document.createElement('br'));
        box.appendChild(document.createTextNode(line));
    }
    return box;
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
    if (points.length === 0) points.push(...outside);

    // 視角運鏡
    if (flyTo && points.length > 0) {
        map.flyToBounds(points, { padding: [50, 50], maxZoom: 14, duration: 1.5 });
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
    playTimer = setInterval(() => {
        const isEnabled = document.getElementById('auto-play-check').checked;
        if (!isEnabled || stations.size === 0) {
            document.getElementById('play-status').innerText = isEnabled ? "等待數據..." : "輪播暫停";
            return;
        }

        currentPlayIdx = (currentPlayIdx + 1) % qualityLevels.length;
        selectedQuality = qualityLevels[currentPlayIdx];

        // 更新 UI
        document.getElementById('quality-select').value = selectedQuality;
        document.getElementById('play-status').innerText = `巡檢中: ${selectedQuality}`;
        applyFilters(true); // 觸發運鏡
    }, 5000); // 每 5 秒切換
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

function isStale(obsTime, now = Date.now()) {
    return obsTime === null || now - obsTime > STALE_THRESHOLD_MS;
}

// 等級判定：數值門檻沿用 getLevel；無觀測、負值或過期一律歸「異常」
function classifyItem(item, now = Date.now()) {
    return levelOf(item?.Observations?.[0]?.result, getObsTime(item), now);
}

function levelOf(raw, obsTime, now = Date.now()) {
    const val = raw === null || raw === undefined || raw === '' ? NaN : Number(raw);
    if (!Number.isFinite(val)) return '異常';
    if (isStale(obsTime, now)) return '異常';
    return getLevel(val);
}

// 頁面長時間開著時，資料會隨時間變過期：定期重算等級 (不重新抓取)
const STALE_RECHECK_MS = 60 * 1000;
function recheckStaleness() {
    if (syncPromise || stations.size === 0) return;
    const now = Date.now();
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
    const infoEl = document.getElementById('data-freshness');
    if (infoEl) infoEl.textContent = `資料最新時間：${formatTW(latest)}（台灣時間）`;
    const banner = document.getElementById('stale-banner');
    if (banner) {
        const allStale = stations.size > 0 && isStale(latest);
        banner.textContent = allStale
            ? `⚠️ 資料源已逾 ${STALE_THRESHOLD_MS / 3600000} 小時未更新（最新 ${formatTW(latest)}），以下數值非即時`
            : '';
        banner.style.display = allStale ? 'block' : 'none';
    }
}

function getColor(l) {
    return {'良好':'#28a745','普通':'#ffc107','不良':'#fd7e14','危害':'#dc3545','異常':'#6c757d'}[l];
}

function addLog(msg) {
    const el = document.getElementById('station-status-summary');
    if (el) {
        el.innerText = msg; // 顯示最新一條狀態
        // 若要保留歷史紀錄可改為 el.innerText += '\n' + msg;
    }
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
    document.getElementById('modal').style.display = 'none';
    stopFireworks();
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
    // 修改後的定位邏輯 (整合至 v3.2.0)
    document.getElementById('locate-btn').onclick = function() {
        const btn = this;
        btn.classList.add('searching'); // 啟動 CSS 雙層光圈
        btn.innerHTML = '🛰️ 定位中';
        addLog("🛰️ 正在請求地理位置授權...");

        map.locate({ setView: true, maxZoom: 15, timeout: 10000 });

        // 定位成功的處理
        map.once('locationfound', (e) => {
            btn.classList.remove('searching');
            btn.innerHTML = '✅ 已定位';
            addLog("✅ 衛星定位完成");

            // 清除舊標記並新增科技標記
            if (window.userMarker) map.removeLayer(window.userMarker);

            const techIcon = L.divIcon({
                className: 'tech-radar-marker',
                html: '<div class="radar-center"></div><div class="radar-ring"></div>',
                iconSize: [12, 12],
                iconAnchor: [6, 6]
            });

            window.userMarker = L.marker(e.latlng, { icon: techIcon }).addTo(map);

            // 2秒後恢復按鈕文字，但保留標記
            setTimeout(() => { btn.innerHTML = '📍 定位'; }, 2000);
        });

        // 定位失敗的處理
        map.once('locationerror', (err) => {
            btn.classList.remove('searching');
            btn.innerHTML = '❌ 失敗';
            addLog(`❌ 定位失敗: ${err.message}`);
            setTimeout(() => { btn.innerHTML = '📍 定位'; }, 2000);
        });
    };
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
