// 抓中央氣象署「氣象觀測站-全測站逐時氣象資料」(O-A0001-001)，只留署屬站與署屬自動站的風，整理成網頁讀取的精簡 JSON。
// 由 GitHub Actions 執行 (.github/workflows/rain-data.yml)；授權碼只從環境變數讀取，不寫入輸出或記錄。
//
// 用法：
//   CWA_API_KEY=<授權碼> node tools/fetch-wind.mjs --out <輸出檔>
//   node tools/fetch-wind.mjs --input <已下載的 API 回應 JSON> --out <輸出檔>   (測試／離線)
// 選項：--min <站數>       風速風向都有值的測站少於此數時視為異常，不寫檔、exit 1 (預設 300)
//       --skip-if-no-key   沒有授權碼時只發警告、不寫檔、exit 0 (排程用)
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { arg, downloadJson, fail, key, restUrl } from './lib/cwa.mjs';

const DATASET = 'O-A0001-001';
const OWN = /^(46|C0)/;            // 46：署屬有人站；C0：署屬自動站。其他代碼是農業、公路等單位的站，設置條件不一，不採用
const FUTURE_MS = 60 * 60 * 1000;  // 觀測時間比現在晚超過 1 小時視為錯誤

const num = v => { const s = String(v ?? '').trim(), n = Number(s); return s !== '' && Number.isFinite(n) ? n : null; };

// 風速 (m/s)。-99 是缺值或資料異常，絕不寫成 0
export const readSpeed = v => { const n = num(v); return n !== null && n >= 0 ? n : null; };
// 風向 (度，風的來向，360 為北)。-99 缺值、990 風向不定都沒有方向；靜風時官方給風向 0，也不是北風
export const readDir = (v, ws) => { const n = num(v); return n !== null && ws !== null && ws > 0.2 && n >= 0 && n <= 360 ? n % 360 : null; };

export function normalize(raw, now = Date.now()) {
    const list = raw?.records?.Station ?? raw?.cwaopendata?.dataset?.Station;
    if (!Array.isArray(list)) throw new Error('API 回應格式不符：找不到 Station 陣列');
    const byTime = new Map();
    for (const r of list) {
        const id = String(r?.StationId ?? '').trim(), geo = r?.GeoInfo ?? {};
        if (!OWN.test(id)) continue;
        const c = (Array.isArray(geo.Coordinates) ? geo.Coordinates : []).find(x => x?.CoordinateName === 'WGS84');
        const lat = num(c?.StationLatitude), lng = num(c?.StationLongitude), alt = num(geo.StationAltitude), time = Date.parse(String(r?.ObsTime?.DateTime ?? ''));
        const ws = readSpeed(r?.WeatherElement?.WindSpeed);
        if (lat === null || lng === null || alt === null || ws === null || !Number.isFinite(time) || time > now + FUTURE_MS) continue;
        if (!byTime.has(time)) byTime.set(time, new Map());
        byTime.get(time).set(id, [String(r.StationName ?? ''), Math.round(lat * 1e4) / 1e4, Math.round(lng * 1e4) / 1e4, Math.round(alt), ws, readDir(r.WeatherElement.WindDirection, ws)]);
    }
    // 同一份資料只留最多站的那個整點，不同時間的風不混在一起比
    const [time, stations] = [...byTime].sort((a, b) => b[1].size - a[1].size || b[0] - a[0])[0] ?? [null, new Map()];
    return { total: list.length, time, stations: [...stations.values()] };
}

const isMain = !!process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
    const out = arg('--out'), input = arg('--input'), min = Number(arg('--min', '300'));
    if (!out) fail('缺少 --out <輸出檔>');
    if (!Number.isInteger(min) || min < 1) fail('--min 必須是正整數');
    if (!input && !key && process.argv.includes('--skip-if-no-key')) {
        console.log('::warning::尚未設定 repo secret CWA_API_KEY，本次略過（不更新氣象署風資料）');
        process.exit(0);
    }
    if (!input && !key) fail('沒有設定環境變數 CWA_API_KEY（GitHub repo secret）');
    let result;
    try { result = normalize(input ? JSON.parse(await readFile(input, 'utf8')) : await downloadJson(restUrl(DATASET))); }
    catch (e) { fail(`取得資料失敗：${e.message}`); }
    const { stations, total, time } = result, usable = stations.filter(s => s[5] !== null || s[4] <= 0.2).length;
    if (usable < min) fail(`有風資料的署屬測站只有 ${usable} 站（原始 ${total} 筆），少於 ${min}，不寫檔`);
    const doc = {
        schema_version: 1,
        source: `交通部中央氣象署 ${DATASET} 氣象觀測站逐時氣象資料`,
        fetchedAt: new Date().toISOString(),
        time: new Date(time).toISOString(),
        fields: ['name', 'lat', 'lng', 'alt', 'ws', 'wd'],
        stations
    };
    await mkdir(path.dirname(path.resolve(out)), { recursive: true });
    await writeFile(out, JSON.stringify(doc));
    console.log(`✅ 風：${stations.length} 站（原始 ${total} 筆），觀測時間 ${doc.time}，已寫入 ${out}`);
}
