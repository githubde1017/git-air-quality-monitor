// 抓兩種降雨預報並對應到雨量站，整理成網頁讀取的 rain-forecast.json。由 GitHub Actions 在 fetch-rain.mjs 之後執行。
//   F-B0046-001  未來 1 小時雷達定量降雨預報：約 1.25 公里格點 (TWD67)，雷達回波外延的估計值 (mm)，取測站所在格
//   F-D0047-093  鄉鎮未來 3 天逐 3 小時降雨機率 (%)，不是雨量；取測站所在鄉鎮
// 氣象署沒有測站層級的雨量預報，以上都是對應值，網頁必須標明。
//
// 用法：
//   CWA_API_KEY=<授權碼> node tools/fetch-rain-forecast.mjs --index <測站索引> --out <輸出檔> [--prev <上一版輸出>]
//   離線：--nowcast-input <JSON> --pop-input <JSON[,JSON…]>
// 兩種來源互相獨立：其中一種失敗仍輸出另一種；降雨機率失敗時沿用 --prev 裡還沒過期的內容。都沒有才 exit 1、不寫檔。
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { arg, downloadJson, fail, field, fileUrl, key, redact, restUrl } from './lib/cwa.mjs';

const NOWCAST = 'F-B0046-001';
const POP = 'F-D0047-093';
const POP_ELEMENT = '3小時降雨機率';
// 22 縣市的 3 天預報代號 F-D0047-001、005 … 085。一次最多查 5 個，多給的會被默默忽略 (2026-12-28 實測)
const COUNTY_IDS = Array.from({ length: 22 }, (_, i) => `F-D0047-${String(1 + 4 * i).padStart(3, '0')}`);
const IDS_PER_CALL = 5;
const MIN_TOWNS = 350;                    // 全台 368 個鄉鎮市區；明顯不足時視為異常
const HOUR = 3600 * 1000;
const NOWCAST_VALID_MS = HOUR;
// 南沙島、東沙島行政上屬高雄市旗津區，彭佳嶼屬基隆市中正區，但離預報代表點 60 公里以上，不能套用該區的預報
const MAX_TOWN_KM = 50;

const toNum = v => {
    if (v === null || v === undefined || String(v).trim() === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
};

export function parseGrid(raw) {
    const ds = field(field(raw, 'cwaopendata'), 'dataset');
    const p = field(field(ds, 'datasetInfo'), 'parameterSet');
    const [lng0, lat0, res, nx, ny] = ['StartPointLongitude', 'StartPointLatitude', 'GridResolution', 'GridDimensionX', 'GridDimensionY'].map(k => toNum(field(p, k)));
    const issued = Date.parse(String(field(p, 'DateTime') ?? ''));
    const text = field(field(ds, 'contents'), 'content');
    if ([lng0, lat0, res, nx, ny].includes(null) || !(res > 0) || !Number.isFinite(issued) || typeof text !== 'string') throw new Error(`${NOWCAST} 格式不符：缺少格網參數或內容`);
    const values = text.split(/[\s,]+/).filter(Boolean).map(Number);
    if (values.length !== nx * ny || values.some(v => !Number.isFinite(v))) throw new Error(`${NOWCAST} 格點數 ${values.length} 與 ${nx}×${ny} 不符`);
    return { lng0, lat0, res, nx, ny, issued, values };
}

// 測站所在格的估計值。undefined：在格網範圍外；null：該格是 -99
// -99 官方定義為無效值，但實測台灣陸地沒有回波的地方幾乎都是 -99 (不是 0)，兩者分不開，所以不寫成 0
export function gridValue(grid, lat67, lng67) {
    if (lat67 === null || lng67 === null) return undefined;
    const i = Math.round((lng67 - grid.lng0) / grid.res), j = Math.round((lat67 - grid.lat0) / grid.res);
    if (i < 0 || j < 0 || i >= grid.nx || j >= grid.ny) return undefined;
    const v = grid.values[j * grid.nx + i];   // 左下角為第一點，先往東再往北
    return v >= 0 ? v : null;
}

export function parsePop(raws) {
    const towns = new Map();
    let starts = null;
    for (const raw of raws) {
        const counties = field(field(raw, 'records'), 'Locations');
        if (!Array.isArray(counties)) throw new Error(`${POP} 格式不符：找不到 Locations`);
        for (const c of counties) {
            for (const t of field(c, 'Location') ?? []) {
                const el = (field(t, 'WeatherElement') ?? []).find(e => field(e, 'ElementName') === POP_ELEMENT);
                const times = field(el, 'Time');
                const code = String(field(t, 'Geocode') ?? '');
                if (!code || !Array.isArray(times) || times.length === 0) continue;
                const byStart = new Map(times.map(x => {
                    const n = toNum(field((field(x, 'ElementValue') ?? [])[0], 'ProbabilityOfPrecipitation'));
                    return [Date.parse(String(field(x, 'StartTime'))), n !== null && n >= 0 && n <= 100 ? n : null];
                }));
                if (starts === null) starts = [...byStart.keys()].sort((a, b) => a - b);
                towns.set(code, {
                    code, name: `${field(c, 'LocationsName') ?? ''}${field(t, 'LocationName') ?? ''}`,
                    lat: toNum(field(t, 'Latitude')), lng: toNum(field(t, 'Longitude')),
                    pop: starts.map(s => byStart.get(s) ?? null)
                });
            }
        }
    }
    if (towns.size < MIN_TOWNS) throw new Error(`${POP} 只有 ${towns.size} 個鄉鎮，少於 ${MIN_TOWNS}`);
    if (starts.some((s, i) => !Number.isFinite(s) || (i > 0 && s - starts[i - 1] !== 3 * HOUR))) throw new Error(`${POP} 的時段不是連續 3 小時`);
    if (![...towns.values()].some(t => t.pop.some(v => v !== null))) throw new Error(`${POP} 全部沒有降雨機率數值`);
    return { start: starts[0], towns: [...towns.values()] };
}

function km(a, b) {
    const rad = Math.PI / 180;
    return 6371 * Math.hypot((a.lat - b.lat) * rad, (a.lng - b.lng) * rad * Math.cos(a.lat * rad));
}

// 測站 id → { t: towns 的索引, r: 未來 1 小時 mm 或 null (雷達未估出降雨) }；沒有對應的欄位就不寫
export function mapStations(index, grid, towns) {
    const at = new Map((towns ?? []).map((t, i) => [t.code, i]));
    const out = {};
    for (const [id, s] of Object.entries(index)) {
        const e = {};
        const t = at.get(s.townCode);
        if (t !== undefined && towns[t].lat !== null && towns[t].lng !== null && km(s, towns[t]) <= MAX_TOWN_KM) e.t = t;
        const r = grid ? gridValue(grid, s.lat67, s.lng67) : undefined;
        if (r !== undefined) e.r = r;
        if ('t' in e || 'r' in e) out[id] = e;
    }
    return out;
}

const popEnd = pop => Date.parse(pop.start) + pop.stepHours * HOUR * pop.count;

export function buildDoc({ index, grid = null, pop = null, prev = null, now = Date.now() }) {
    let popInfo = null, towns = [];
    if (pop) {
        towns = pop.towns;
        popInfo = { fetchedAt: new Date(now).toISOString(), start: new Date(pop.start).toISOString(), stepHours: 3, count: towns[0].pop.length };
    } else if (prev?.pop && Array.isArray(prev.towns) && prev.towns.length > 0 && popEnd(prev.pop) > now) {
        towns = prev.towns;
        popInfo = prev.pop;
    }
    if (!grid && !popInfo) return null;
    return {
        source: `交通部中央氣象署 ${NOWCAST} 未來1小時雷達定量降雨預報、${POP} 鄉鎮天氣預報`,
        fetchedAt: new Date(now).toISOString(),
        nowcast: grid ? { issuedAt: new Date(grid.issued).toISOString(), validTo: new Date(grid.issued + NOWCAST_VALID_MS).toISOString() } : null,
        pop: popInfo,
        towns,
        stations: mapStations(index, grid, towns)
    };
}

const readJson = async file => JSON.parse(await readFile(file, 'utf8'));

async function loadNowcast(input, now) {
    const grid = parseGrid(input ? await readJson(input) : await downloadJson(fileUrl(NOWCAST)));
    if (grid.issued + NOWCAST_VALID_MS <= now) throw new Error(`${NOWCAST} 已過期 (${new Date(grid.issued).toISOString()})`);
    return grid;
}

async function loadPop(input) {
    if (input) return parsePop(await Promise.all(input.split(',').map(readJson)));
    const raws = [];
    for (let i = 0; i < COUNTY_IDS.length; i += IDS_PER_CALL) {
        raws.push(await downloadJson(restUrl(POP, `&locationId=${COUNTY_IDS.slice(i, i + IDS_PER_CALL).join(',')}&ElementName=${encodeURIComponent(POP_ELEMENT)}`)));
    }
    return parsePop(raws);
}

const isMain = !!process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
    const out = arg('--out'), indexFile = arg('--index'), prevFile = arg('--prev');
    const nowcastInput = arg('--nowcast-input'), popInput = arg('--pop-input');
    const now = Date.parse(arg('--now', '')) || Date.now();   // --now 只供離線測試
    if (!out || !indexFile) fail('缺少 --out <輸出檔> 或 --index <測站索引>');
    if (!key && (!nowcastInput || !popInput)) fail('沒有設定環境變數 CWA_API_KEY（GitHub repo secret）');
    let index;
    try { index = await readJson(indexFile); } catch (e) { fail(`讀不到測站索引：${e.message}`); }
    const warn = (what, e) => { console.log(`::warning::${what}：${redact(e.message)}`); return null; };
    const [grid, pop, prev] = await Promise.all([
        loadNowcast(nowcastInput, now).catch(e => warn('未來 1 小時雨量這次抓不到', e)),
        loadPop(popInput).catch(e => warn('降雨機率這次抓不到，沿用上一版 (若未過期)', e)),
        prevFile ? readJson(prevFile).catch(() => null) : null
    ]);
    const doc = buildDoc({ index, grid, pop, prev, now });
    if (!doc) fail('兩種預報都沒有可用資料，不寫檔');
    const all = Object.values(doc.stations), total = Object.keys(index).length;
    const withPop = all.filter(s => 't' in s).length, inGrid = all.filter(s => 'r' in s).length;
    if (doc.pop && withPop < total * 0.9) console.log(`::warning::只有 ${withPop}／${total} 站對得到鄉鎮，鄉鎮代碼可能改變`);
    await mkdir(path.dirname(path.resolve(out)), { recursive: true });
    const text = JSON.stringify(doc);
    await writeFile(out, text);
    console.log(`✅ 未來 1 小時：${doc.nowcast ? `${doc.nowcast.issuedAt} 起，${inGrid} 站在格網內，${all.filter(s => s.r > 0).length} 站估出降雨` : '無'}；降雨機率：${doc.pop ? `${doc.towns.length} 鄉鎮，${withPop}／${total} 站，${pop ? '新資料' : '沿用上一版'}` : '無'}；${Buffer.byteLength(text)} bytes，已寫入 ${out}`);
}
