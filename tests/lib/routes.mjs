// 測試用網路路由：CDN 檔案改由本機快取提供（先下載並以 index.html 的 SRI 驗證），
// 地圖圖磚回 1x1 PNG，其他外部請求一律擋下，確保每次條件相同。
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const CACHE_DIR = path.resolve(HERE, '..', '.cache', 'cdn');
export const PNG_1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

// 版本固定的 CDN 檔（與 index.html 一致）；舊版未鎖版本的網址也對應到同一份檔案，讓前後比較條件一致
const CDN_FILES = [
    { re: /unpkg\.com\/leaflet(@[^/]+)?\/dist\/leaflet\.js/, file: 'leaflet.js', src: 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js', type: 'text/javascript' },
    { re: /unpkg\.com\/leaflet(@[^/]+)?\/dist\/leaflet\.css/, file: 'leaflet.css', src: 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css', type: 'text/css' },
    { re: /cdn\.jsdelivr\.net\/npm\/chart\.js/, file: 'chart.umd.min.js', src: 'https://cdn.jsdelivr.net/npm/chart.js@4.6.3/dist/chart.umd.min.js', type: 'text/javascript' }
];

export async function ensureCdnCache() {
    await mkdir(CACHE_DIR, { recursive: true });
    for (const f of CDN_FILES) {
        const p = path.join(CACHE_DIR, f.file);
        if (!existsSync(p)) {
            const res = await fetch(f.src);
            if (!res.ok) throw new Error(`下載 ${f.src} 失敗 ${res.status}`);
            await writeFile(p, Buffer.from(await res.arrayBuffer()));
        }
    }
}

export function sri(buf) {
    return 'sha384-' + createHash('sha384').update(buf).digest('base64');
}

export async function cdnSriMap() {
    const out = {};
    for (const f of CDN_FILES) out[f.src] = sri(await readFile(path.join(CACHE_DIR, f.file)));
    return out;
}

// 環境部國家測站資料 (moenv-data 分支的 JSON)；未指定時回傳空的有效資料，避免 404 變成 console error
export const NATIONAL_HOST = 'raw.githubusercontent.com';
export function nationalApi(doc, { delay = 0, status = 200, onRequest } = {}) {
    return (u) => {
        onRequest?.(u.toString());
        if (status !== 200) return { status, body: 'not found', delay };
        return { body: JSON.stringify(typeof doc === 'function' ? doc() : doc), headers: { 'Content-Type': 'application/json' }, delay };
    };
}
const EMPTY_NATIONAL = nationalApi({ source: 'test', fetchedAt: null, latest: '', count: 0, stations: [] });

// 24 小時趨勢 (moenv-history.json)；未指定時回空的有效資料
const EMPTY_HISTORY = () => ({ body: JSON.stringify({ start: '2026-12-11T09:00:00.000Z', hours: 24, stations: {} }), headers: { 'Content-Type': 'application/json' } });

// 歷史玫瑰圖 (rose-data 分支)；未指定時回空目錄，等於沒有任何測站有玫瑰圖
const EMPTY_ROSE = u => (u.pathname.endsWith('/index.json') ? { body: '{"schema_version":1,"station_ids":[]}', headers: { 'Content-Type': 'application/json' } } : { status: 404, body: 'not found' });

// 氣象署測站的風 (cwa-wind.json)；未指定時回沒有任何測站的有效資料
const EMPTY_WIND = () => ({ body: '{"schema_version":1,"time":"2026-12-11T09:00:00.000Z","stations":[]}', headers: { 'Content-Type': 'application/json' } });

// rainHandler 未指定時雨量資料回 404 (等同 rain-data 分支還沒建立)；沒切到雨量模式的測試不會發出這個請求
export function makeRouter(apiHandler, nationalHandler = EMPTY_NATIONAL, rainHandler = null, forecastHandler = null, historyHandler = EMPTY_HISTORY, roseHandler = EMPTY_ROSE, windHandler = EMPTY_WIND) {
    return async (url, req) => {
        const u = new URL(url);
        if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') return null;
        for (const f of CDN_FILES) {
            if (f.re.test(url)) return { body: await readFile(path.join(CACHE_DIR, f.file)), headers: { 'Content-Type': f.type } };
        }
        if (u.hostname.endsWith('unpkg.com') && /\.png$/.test(u.pathname)) return { body: PNG_1x1, headers: { 'Content-Type': 'image/png' } };
        if (u.hostname.endsWith('tile.openstreetmap.org')) return { body: PNG_1x1, headers: { 'Content-Type': 'image/png' } };
        if (u.hostname === 'sta.colife.org.tw') return apiHandler(u, req);
        if (u.hostname === NATIONAL_HOST && u.pathname.endsWith('/moenv-data/moenv-stations.json')) return nationalHandler(u, req);
        if (u.hostname === NATIONAL_HOST && u.pathname.endsWith('/moenv-data/moenv-history.json')) return historyHandler(u, req);
        if (u.hostname === NATIONAL_HOST && u.pathname.includes('/rose-data/roses/')) return roseHandler(u, req);
        if (u.hostname === NATIONAL_HOST && u.pathname.endsWith('/rain-data/cwa-wind.json')) return windHandler(u, req);
        if (rainHandler && u.hostname === NATIONAL_HOST && u.pathname.endsWith('/rain-data/rain-stations.json')) return rainHandler(u, req);
        if (forecastHandler && u.hostname === NATIONAL_HOST && u.pathname.endsWith('/rain-data/rain-forecast.json')) return forecastHandler(u, req);
        return { status: 404, body: 'blocked by test router' };
    };
}

// 依 $skip 對應分頁的 API 回應；count 有值且請求帶 $count=true 時加上 @iot.count (模擬真實 API，用於並行分頁)
export function pagedApi(pages, { delay = 0, onRequest, count } = {}) {
    return (u) => {
        const skip = Number(u.searchParams.get('$skip') || 0);
        onRequest?.(u.toString(), skip);
        const idx = pages.findIndex(p => p.skip === skip);
        if (idx < 0) return { status: 404, body: '{}', delay };
        const json = count !== undefined && u.searchParams.get('$count') === 'true' ? { '@iot.count': count, ...pages[idx].json } : pages[idx].json;
        return { body: JSON.stringify(json), headers: { 'Content-Type': 'application/json' }, delay };
    };
}
