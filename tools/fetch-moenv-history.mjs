// 整理國家測站最近 24 小時的 AQI 與 PM2.5，供網頁彈窗畫趨勢圖。
// 由 GitHub Actions 執行 (.github/workflows/moenv-data.yml)，排在 fetch-moenv.mjs 之後；失敗不影響即時資料。
// 三個來源依序合併，後面的蓋掉前面的：上一版趨勢檔 → 環境部歷史資料集 aqx_p_488 → 這次的即時資料。
// 歷史資料集會補上漏跑的小時；它抓不到時，靠前後兩者仍能每小時累積一筆。沒有資料的小時是 null，不補值。
//
// 用法：MOENV_API_KEY=<key> node tools/fetch-moenv-history.mjs --stations <moenv-stations.json> --out <輸出檔> [--prev <上一版趨勢檔>]
//       加上 --input <已下載的 aqx_p_488 回應> 時不連線 (測試／離線)
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { download, lower, num, parseTwTime, redact } from './fetch-moenv.mjs';

const DATASET = 'aqx_p_488';
const PAGE = 1000;       // API 每次最多 1000 筆
const MAX_PAGES = 4;     // 84 站 × 24 小時約 2,000 筆
const HOUR = 3600 * 1000;
export const HOURS = 24;

const valid = v => { const n = num(v); return n !== null && n >= 0 ? n : null; };
const recordsOf = raw => (Array.isArray(raw) ? raw : Array.isArray(raw?.records) ? raw.records : null);

// aqx_p_488 的紀錄 → { id, time, aqi, pm25 }；時間欄位與即時資料不同，叫 datacreationdate
export function historyRows(raw) {
    const records = recordsOf(raw);
    if (!records) throw new Error('歷史資料格式不符：找不到 records 陣列');
    return records.map(lower).map(r => ({ id: String(r.siteid ?? ''), time: parseTwTime(r.datacreationdate), aqi: valid(r.aqi), pm25: valid(r['pm2.5']) }));
}

// 上一版趨勢檔 → 同樣的紀錄；格式不對就當作沒有
export function prevRows(doc) {
    const start = Date.parse(String(doc?.start ?? ''));
    if (!Number.isFinite(start) || typeof doc.stations !== 'object' || doc.stations === null) return [];
    const rows = [];
    for (const [id, s] of Object.entries(doc.stations)) {
        for (let i = 0; i < HOURS; i++) rows.push({ id, time: start + i * HOUR, aqi: valid(s?.aqi?.[i]), pm25: valid(s?.pm25?.[i]) });
    }
    return rows;
}

// 每站兩條長度 24 的陣列，第 i 格是 start + i 小時；end 為最新發布的整點
export function buildHistory(rowSets, end) {
    const start = Math.floor(end / HOUR) * HOUR - (HOURS - 1) * HOUR;
    const stations = {};
    for (const r of rowSets.flat()) {
        if (!r.id || r.time === null || (r.aqi === null && r.pm25 === null)) continue;
        const i = Math.floor((r.time - start) / HOUR);
        if (i < 0 || i >= HOURS) continue;
        const s = stations[r.id] ??= { aqi: Array(HOURS).fill(null), pm25: Array(HOURS).fill(null) };
        if (r.aqi !== null) s.aqi[i] = r.aqi;
        if (r.pm25 !== null) s.pm25[i] = r.pm25;
    }
    return { start: new Date(start).toISOString(), hours: HOURS, stations };
}

// 逐頁抓到涵蓋 24 小時為止。加上測站編號排序，分頁才不會漏站
async function downloadRows(end) {
    const rows = [];
    for (let p = 0; p < MAX_PAGES; p++) {
        const page = historyRows(await download(DATASET, `&limit=${PAGE}&offset=${p * PAGE}&sort=datacreationdate%20desc,siteid%20asc`));
        rows.push(...page);
        if (page.length < PAGE || page.some(r => r.time !== null && r.time <= end - HOURS * HOUR)) break;
    }
    return rows;
}

const isMain = !!process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
    const arg = name => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : undefined; };
    const out = arg('--out');
    try {
        if (!arg('--stations') || !out) throw new Error('缺少 --stations 或 --out');
        const live = JSON.parse(await readFile(arg('--stations'), 'utf8'));
        const end = Date.parse(live.latest);
        if (!Number.isFinite(end)) throw new Error('即時資料沒有發布時間');
        let prev = [], past = [];
        if (arg('--prev')) {
            try { prev = prevRows(JSON.parse(await readFile(arg('--prev'), 'utf8'))); }
            catch (e) { console.log(`沒有可用的上一版趨勢檔（${e.code ?? e.message}）`); }
        }
        try {
            past = arg('--input') ? historyRows(JSON.parse(await readFile(arg('--input'), 'utf8'))) : await downloadRows(end);
        } catch (e) {
            console.log(`::warning::環境部歷史資料抓不到，只用上一版與這次的資料：${redact(e.message)}`);
        }
        const now = live.stations.map(s => ({ id: s.id, time: Date.parse(s.time), aqi: valid(s.aqi), pm25: valid(s.pm25) }));
        const doc = { source: `環境部環境資料開放平臺 ${DATASET}、aqx_p_432`, ...buildHistory([prev, past, now], end) };
        await mkdir(path.dirname(path.resolve(out)), { recursive: true });
        await writeFile(out, JSON.stringify(doc));
        const filled = Array.from({ length: HOURS }, (_, i) => Object.values(doc.stations).filter(s => s.aqi[i] !== null || s.pm25[i] !== null).length);
        console.log(`✅ 趨勢 ${Object.keys(doc.stations).length} 站，${filled.filter(n => n > 0).length}/${HOURS} 小時有資料（歷史 ${past.length} 筆、上一版 ${prev.length} 筆），已寫入 ${out}`);
    } catch (e) {
        console.error(`❌ ${redact(e.message)}`);
        process.exit(1);
    }
}
