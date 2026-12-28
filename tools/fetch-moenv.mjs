// 抓環境部「空氣品質指標(AQI)」(aqx_p_432) 國家測站資料，整理成網頁讀取的精簡 JSON。
// 由 GitHub Actions 每小時執行 (.github/workflows/moenv-data.yml)；API key 只從環境變數讀取，不寫入輸出或記錄。
//
// 用法：
//   MOENV_API_KEY=<key> node tools/fetch-moenv.mjs --out <輸出檔>
//   node tools/fetch-moenv.mjs --input <已下載的 API 回應 JSON> --out <輸出檔>   (測試／離線)
// 選項：--min <站數>  有座標與時間的測站少於此數時視為異常，不寫檔、exit 1 (預設 50)
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DATASET = 'aqx_p_432';
const API_BASE = process.env.MOENV_API_BASE || 'https://data.moenv.gov.tw/api/v2';
const TIMEOUT_MS = 60000;
const RETRIES = 3;

function arg(name, def) {
    const i = process.argv.indexOf(name);
    return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : def;
}

export const key = process.env.MOENV_API_KEY || '';
// 任何要印出的文字都先遮掉 key
export const redact = s => (key ? String(s).split(key).join('***') : String(s));

function fail(msg) {
    console.error(`❌ ${redact(msg)}`);
    process.exit(1);
}

// 欄位名稱大小寫不一 (pm2.5／PM2.5)：統一轉小寫後取值
export function lower(rec) {
    const o = {};
    for (const [k, v] of Object.entries(rec || {})) o[k.toLowerCase()] = v;
    return o;
}

// 發布時間為台灣時間字串，例如 "2026/12/15 22:00:00" 或 "2026-12-15 22:00"；帶時區的 ISO 字串照原樣解析
export function parseTwTime(s) {
    const t = String(s ?? '').trim();
    if (!t) return null;
    if (/[zZ]|[+-]\d\d:?\d\d$/.test(t)) {
        const ms = Date.parse(t);
        return Number.isFinite(ms) ? ms : null;
    }
    const m = t.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (!m) return null;
    const [, y, mo, d, h, mi, se] = m.map(Number);
    return Date.UTC(y, mo - 1, d, h - 8, mi, se || 0);
}

// 缺值在 API 裡是空字串或 "-"：一律回 null，不可變成 0
export function num(v) {
    if (v === null || v === undefined || String(v).trim() === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

// 濃度與風速不會是負值，負值當缺值
function nonNeg(v) {
    const n = num(v);
    return n !== null && n >= 0 ? n : null;
}

// 風向 (度)，風的來向：0／360 為北、90 為東。超出 0–360 當缺值
export function windDir(v) {
    const n = nonNeg(v);
    return n !== null && n <= 360 ? n : null;
}

export function normalize(raw) {
    const records = Array.isArray(raw) ? raw : Array.isArray(raw?.records) ? raw.records : null;
    if (!records) throw new Error('API 回應格式不符：找不到 records 陣列');
    // 2026-12-23 起 API 回應同一站重複出現 (84 站變 168 筆)：依 siteid 去重，保留發布時間較新的那筆
    const byId = new Map();
    for (const r0 of records) {
        const r = lower(r0);
        const time = parseTwTime(r.publishtime);
        const lat = num(r.latitude), lng = num(r.longitude);
        if (time === null || lat === null || lng === null) continue;
        const id = String(r.siteid || r.sitename || '');
        const prev = byId.get(id);
        if (prev && Date.parse(prev.time) >= time) continue;
        byId.set(id, {
            id,
            name: String(r.sitename ?? ''),
            county: String(r.county ?? ''),
            pm25: num(r['pm2.5']),
            aqi: num(r.aqi),
            status: String(r.status ?? ''),
            pollutant: String(r.pollutant ?? ''),
            // 單位：pm10 μg/m³；o3、o3_8、no2、so2 ppb；co ppm；ws 公尺/秒；wd 度 (來向)
            pm10: nonNeg(r.pm10), o3: nonNeg(r.o3), o3_8: nonNeg(r.o3_8hr), no2: nonNeg(r.no2), so2: nonNeg(r.so2), co: nonNeg(r.co),
            ws: nonNeg(r.wind_speed), wd: windDir(r.wind_direc),
            time: new Date(time).toISOString(),
            lat, lng
        });
    }
    return { total: records.length, stations: [...byId.values()] };
}

export async function download(dataset = DATASET, query = '&limit=1000&offset=0') {
    if (!key) throw new Error('沒有設定環境變數 MOENV_API_KEY（GitHub repo secret）');
    const url = `${API_BASE}/${dataset}?format=JSON${query}&api_key=${encodeURIComponent(key)}`;
    let lastErr;
    for (let i = 0; i < RETRIES; i++) {
        try {
            const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
            const text = await res.text();
            if (!res.ok) throw new Error(`HTTP ${res.status}：${text.slice(0, 200)}`);
            try { return JSON.parse(text); }
            catch { throw new Error(`回應不是 JSON：${text.slice(0, 200)}`); }
        } catch (e) {
            lastErr = e;
            console.warn(`⚠️ 第 ${i + 1} 次下載失敗：${redact(e.message)}`);
            if (i < RETRIES - 1) await new Promise(r => setTimeout(r, 2000 * 2 ** i));
        }
    }
    throw lastErr;
}

const isMain = !!process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
    const out = arg('--out');
    const input = arg('--input');
    const min = Number(arg('--min', '50'));
    // 有 PM2.5 數值的站數下限：欄位名稱若與預期不同，數值會全變 null，此時不發布
    const minPm = Number(arg('--min-pm25', String(Math.ceil(min * 0.6))));
    if (!out) fail('缺少 --out <輸出檔>');
    // 排程用：secret 尚未設定時只發警告、不寫檔、exit 0，避免每小時寄失敗通知
    if (!input && !key && process.argv.includes('--skip-if-no-key')) {
        console.log('::warning::尚未設定 repo secret MOENV_API_KEY，本次略過（不更新國家測站資料）');
        process.exit(0);
    }
    if (!Number.isInteger(min) || min < 1 || !Number.isInteger(minPm) || minPm < 0) fail('--min／--min-pm25 必須是正整數');
    let raw;
    try {
        raw = input ? JSON.parse(await readFile(input, 'utf8')) : await download();
    } catch (e) {
        fail(`取得資料失敗：${e.message}`);
    }
    // 核對欄位用：存一份原始回應，先去掉可能帶 key 的 __extras／_links，並把任何 key 字串換成 ***
    const rawOut = arg('--save-raw');
    if (rawOut) {
        const copy = Array.isArray(raw) ? raw : { ...raw };
        if (!Array.isArray(copy)) { delete copy.__extras; delete copy._links; }
        await mkdir(path.dirname(path.resolve(rawOut)), { recursive: true });
        await writeFile(rawOut, redact(JSON.stringify(copy, null, 1)));
        console.log(`📝 原始回應（已遮蔽 key）寫入 ${rawOut}`);
    }
    let result;
    try { result = normalize(raw); } catch (e) { fail(e.message); }
    if (result.stations.length < min) fail(`有效測站只有 ${result.stations.length} 站（原始 ${result.total} 筆），少於 ${min}，不寫檔`);
    const withPm = result.stations.filter(s => s.pm25 !== null).length;
    if (withPm < minPm) fail(`有 PM2.5 數值的測站只有 ${withPm} 站，少於 ${minPm}（欄位名稱可能變了），不寫檔`);
    // 風向風速欄位改名時 PM2.5 仍正常：照常發布，但在 Actions 留下警告，不要靜靜地整批變無資料
    if (result.stations.every(s => s.wd === null)) console.log('::warning::全部測站都沒有風向數值（wind_direc 欄位名稱可能變了）');
    const latest = result.stations.reduce((a, s) => (s.time > a ? s.time : a), '');
    const doc = {
        source: `環境部環境資料開放平臺 ${DATASET} 空氣品質指標(AQI)`,
        fetchedAt: new Date().toISOString(),
        latest,
        count: result.stations.length,
        stations: result.stations
    };
    await mkdir(path.dirname(path.resolve(out)), { recursive: true });
    await writeFile(out, JSON.stringify(doc));
    console.log(`✅ ${result.stations.length} 站（原始 ${result.total} 筆），最新發布 ${latest}，已寫入 ${out}`);
}
