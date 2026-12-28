// 抓中央氣象署「自動雨量站-雨量觀測資料」(O-A0002-001)，整理成網頁讀取的精簡 JSON。
// 由 GitHub Actions 執行 (.github/workflows/rain-data.yml)；授權碼只從環境變數讀取，不寫入輸出或記錄。
//
// 用法：
//   CWA_API_KEY=<授權碼> node tools/fetch-rain.mjs --out <輸出檔>
//   node tools/fetch-rain.mjs --input <已下載的 API 回應 JSON> --out <輸出檔>   (測試／離線)
// 選項：--min <站數>        有座標與時間的測站少於此數時視為異常，不寫檔、exit 1 (預設 800)
//       --min-values <站數> 1 小時與 24 小時「都有數值」的測站下限 (預設為 --min 的 6 成)
//       --save-raw <檔案>   另存一份原始回應，供核對欄位 (已遮蔽授權碼)
//       --skip-if-no-key    沒有授權碼時只發警告、不寫檔、exit 0 (排程用)
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DATASET = 'O-A0002-001';
const API_BASE = process.env.CWA_API_BASE || 'https://opendata.cwa.gov.tw/api/v1/rest/datastore';
const TIMEOUT_MS = 60000;
const RETRIES = 3;
const RETRY_BASE_MS = Number(process.env.CWA_RETRY_BASE_MS || 2000);

// 網頁欄位 → API 的 RainfallElement 欄位與累積小時數。today (Now) 為當日 0 時起的累積
export const WINDOWS = {
    today: { field: 'Now', hours: 24 },
    m10: { field: 'Past10Min', hours: 1 / 6 },
    h1: { field: 'Past1hr', hours: 1 },
    h3: { field: 'Past3hr', hours: 3 },
    h6: { field: 'Past6hr', hours: 6 },
    h12: { field: 'Past12hr', hours: 12 },
    h24: { field: 'Past24hr', hours: 24 }
};

const key = process.env.CWA_API_KEY || '';
const redact = s => (key ? String(s).split(key).join('***') : String(s));

function arg(name, def) {
    const i = process.argv.indexOf(name);
    return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : def;
}

function fail(msg) {
    console.error(`❌ ${redact(msg)}`);
    process.exit(1);
}

// 欄位名稱大小寫不一 (實際回應的 6 小時欄位與其他時段寫法不同)：不分大小寫取值
function elementOf(r, field) {
    const el = r?.RainfallElement ?? {};
    const k = Object.keys(el).find(x => x.toLowerCase() === field.toLowerCase());
    return k === undefined ? undefined : el[k]?.Precipitation;
}

// 雨量值轉換。回傳 { mm, flag }：mm 為 null 表示沒有可用數值，絕不把缺值寫成 0。
//   -99 缺值／異常 → null；X 儀器故障 → null；T 雨跡 → 0 並標 trace
//   -98 連續 6 小時無降水 → 6 小時以內的時段為 0，更長的時段無法確定 → null
//   其他負值或看不懂的內容 → null，並以 unknown 計數，方便發現資料定義改變
export function readRain(raw, hours) {
    const s = String(raw ?? '').trim();
    if (s === '') return { mm: null, flag: 'missing' };
    if (/^x$/i.test(s)) return { mm: null, flag: 'fault' };
    if (/^t$/i.test(s)) return { mm: 0, flag: 'trace' };
    const n = Number(s);
    if (!Number.isFinite(n)) return { mm: null, flag: 'unknown' };
    if (n >= 0) return { mm: n, flag: '' };
    if (n === -99) return { mm: null, flag: 'missing' };
    if (n === -98) return hours <= 6 ? { mm: 0, flag: 'dry6h' } : { mm: null, flag: 'dry6h' };
    return { mm: null, flag: 'unknown' };
}

function coord(v) {
    if (v === null || v === undefined || String(v).trim() === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? Math.round(n * 1e5) / 1e5 : null;
}

// API (records.Station) 與檔案下載 (cwaopendata.dataset.Station) 外層不同，內層欄位相同
function stationList(raw) {
    const list = raw?.records?.Station ?? raw?.cwaopendata?.dataset?.Station ?? raw?.cwaopendata?.Dataset?.Station;
    if (Array.isArray(list)) return list;
    throw new Error('API 回應格式不符：找不到 Station 陣列');
}

const FUTURE_MS = 60 * 60 * 1000;   // 觀測時間比現在晚超過 1 小時視為錯誤：留著會讓其他測站全被當成停更

export function normalize(raw, now = Date.now()) {
    const list = stationList(raw);
    const flags = {};     // 各種非一般數值出現的次數
    const byId = new Map();
    let skipped = 0;
    for (const r of list) {
        const geo = r?.GeoInfo ?? {};
        // 只用 WGS84；TWD67 與地圖底圖差約 800 公尺，沒有 WGS84 就略過，不拿來頂替
        const c = (Array.isArray(geo.Coordinates) ? geo.Coordinates : []).find(x => x?.CoordinateName === 'WGS84');
        const lat = coord(c?.StationLatitude), lng = coord(c?.StationLongitude);
        const time = Date.parse(String(r?.ObsTime?.DateTime ?? ''));
        const id = String(r?.StationId ?? '').trim();
        if (!id || lat === null || lng === null || !Number.isFinite(time) || time > now + FUTURE_MS) { skipped++; continue; }
        const prev = byId.get(id);
        if (prev && Date.parse(prev.time) >= time) continue;
        const st = {
            id,
            name: String(r.StationName ?? ''),
            county: String(geo.CountyName ?? ''),
            town: String(geo.TownName ?? ''),
            lat, lng,
            time: new Date(time).toISOString()
        };
        const notes = {};
        for (const [k, w] of Object.entries(WINDOWS)) {
            const v = readRain(elementOf(r, w.field), w.hours);
            st[k] = v.mm;
            if (v.flag) {
                flags[v.flag] = (flags[v.flag] || 0) + 1;
                if (v.flag === 'trace' || v.flag === 'fault') notes[k] = v.flag;   // 網頁要顯示的只有這兩種
            }
        }
        if (Object.keys(notes).length > 0) st.notes = notes;
        byId.set(id, st);
    }
    return { total: list.length, skipped, flags, stations: [...byId.values()] };
}

async function download() {
    if (!key) fail('沒有設定環境變數 CWA_API_KEY（GitHub repo secret）');
    // 授權碼放 HTTP header，不放網址，避免出現在錯誤訊息或中途的存取記錄
    const url = `${API_BASE}/${DATASET}?format=JSON`;
    let lastErr;
    for (let i = 0; i < RETRIES; i++) {
        let retryable = true;
        try {
            const res = await fetch(url, { headers: { Authorization: key }, signal: AbortSignal.timeout(TIMEOUT_MS) });
            const text = await res.text();
            if (!res.ok) {
                // 401／403 為授權碼錯誤，重試無益
                retryable = res.status !== 401 && res.status !== 403;
                throw new Error(`HTTP ${res.status}：${text.slice(0, 200)}`);
            }
            try { return JSON.parse(text); }
            catch { throw new Error(`回應不是 JSON：${text.slice(0, 200)}`); }
        } catch (e) {
            lastErr = e;
            console.warn(`⚠️ 第 ${i + 1} 次下載失敗：${redact(e.message)}`);
            if (!retryable) break;
            if (i < RETRIES - 1) await new Promise(r => setTimeout(r, RETRY_BASE_MS * 2 ** i));
        }
    }
    throw lastErr;
}

const isMain = !!process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
    const out = arg('--out');
    const input = arg('--input');
    const min = Number(arg('--min', '800'));
    const minValues = Number(arg('--min-values', String(Math.ceil(min * 0.6))));
    if (!out) fail('缺少 --out <輸出檔>');
    if (!Number.isInteger(min) || min < 1 || !Number.isInteger(minValues) || minValues < 0) fail('--min／--min-values 必須是正整數');
    if (!input && !key && process.argv.includes('--skip-if-no-key')) {
        console.log('::warning::尚未設定 repo secret CWA_API_KEY，本次略過（不更新雨量資料）');
        process.exit(0);
    }
    let raw;
    try {
        raw = input ? JSON.parse(await readFile(input, 'utf8')) : await download();
    } catch (e) {
        fail(`取得資料失敗：${e.message}`);
    }
    const rawOut = arg('--save-raw');
    if (rawOut) {
        await mkdir(path.dirname(path.resolve(rawOut)), { recursive: true });
        await writeFile(rawOut, redact(JSON.stringify(raw, null, 1)));
        console.log(`📝 原始回應（已遮蔽授權碼）寫入 ${rawOut}`);
    }
    let result;
    try { result = normalize(raw); } catch (e) { fail(e.message); }
    const { stations, total, skipped, flags } = result;
    const flagText = Object.entries(flags).map(([k, n]) => `${k} ${n}`).join('、') || '無';
    if (stations.length < min) fail(`有效測站只有 ${stations.length} 站（原始 ${total} 筆，略過 ${skipped} 筆），少於 ${min}，不寫檔`);
    const withValues = stations.filter(s => s.h1 !== null && s.h24 !== null).length;
    if (withValues < minValues) fail(`1 小時與 24 小時都有數值的測站只有 ${withValues} 站，少於 ${minValues}（欄位或代碼定義可能變了；特殊值次數：${flagText}），不寫檔`);
    // 某個時段全部測站都沒有數值：多半是欄位改名。其他時段照常發布，但要看得到警告
    const emptyWindows = Object.keys(WINDOWS).filter(k => stations.every(s => s[k] === null));
    if (emptyWindows.length > 0) {
        console.log(`::warning::${emptyWindows.map(k => WINDOWS[k].field).join('、')} 全部測站都沒有數值，欄位可能改名；目前欄位：${Object.keys(stationList(raw)[0]?.RainfallElement ?? {}).join('、')}`);
    }
    if (flags.unknown) console.log(`::warning::雨量資料出現 ${flags.unknown} 個文件沒有定義的值，已當作無資料`);
    const latest = stations.reduce((a, s) => (s.time > a ? s.time : a), '');
    const doc = {
        source: `交通部中央氣象署 ${DATASET} 雨量觀測資料`,
        fetchedAt: new Date().toISOString(),
        latest,
        count: stations.length,
        stations
    };
    await mkdir(path.dirname(path.resolve(out)), { recursive: true });
    await writeFile(out, JSON.stringify(doc));
    console.log(`✅ ${stations.length} 站（原始 ${total} 筆，略過 ${skipped} 筆），最新觀測 ${latest}，特殊值次數：${flagText}，已寫入 ${out}`);
}
