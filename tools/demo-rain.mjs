// 雨量圖層一鍵 demo：不需要授權碼、不需要安裝套件。用程式產生約 1,300 站的測試雨量與測試預報，走正式的整理流程，再開本機網站。
// 用法：node tools/demo-rain.mjs [--port 8787]     按 Ctrl+C 結束
//       node tools/demo-rain.mjs --check           開站後自動驗證首頁與雨量資料，印出結果後結束
// 頁面上會固定顯示「測試資料」。空品資料仍照常讀取線上真實資料。
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalize } from './fetch-rain.mjs';
import { buildDoc } from './fetch-rain-forecast.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATIONS = 1300;
const FILES = { '/': 'index.html', '/index.html': 'index.html', '/scripts.js': 'scripts.js', '/rain.js': 'rain.js', '/rose.js': 'rose.js', '/upwind.js': 'upwind.js', '/styles.css': 'styles.css', '/holidays.js': 'holidays.js', '/solar-terms.js': 'solar-terms.js' };
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const DATA_PATH = '/demo/rain-stations.json';
const FORECAST_PATH = '/demo/rain-forecast.json';

// 台灣本島概略輪廓 [緯度, 經度]，只用來撒測試站
const OUTLINE = [[25.28, 121.55], [25.0, 121.98], [24.6, 121.85], [24.0, 121.6], [23.1, 121.38], [22.7, 121.1], [21.95, 120.83], [22.5, 120.38], [23.1, 120.1], [23.8, 120.22], [24.4, 120.62], [25.05, 121.1]];
// 縣市概略中心，測試站歸到最近的一個 (不是真實行政界線)
const COUNTIES = [['基隆市', 25.13, 121.74], ['臺北市', 25.08, 121.56], ['新北市', 24.95, 121.55], ['桃園市', 24.9, 121.25], ['新竹縣', 24.7, 121.13], ['苗栗縣', 24.5, 120.93], ['臺中市', 24.22, 120.95],
    ['彰化縣', 23.98, 120.48], ['南投縣', 23.85, 120.97], ['雲林縣', 23.7, 120.38], ['嘉義縣', 23.45, 120.55], ['臺南市', 23.15, 120.33], ['高雄市', 22.98, 120.65], ['屏東縣', 22.5, 120.63], ['宜蘭縣', 24.6, 121.65], ['花蓮縣', 23.75, 121.4], ['臺東縣', 22.95, 121.1]];

const blob = (lat, lng, a, b, r) => Math.exp(-((lat - a) ** 2 + (lng - b) ** 2) / (2 * r * r));

function rng(seed) {
    let s = seed >>> 0;
    return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

function inside(lat, lng) {
    let hit = false;
    for (let i = 0, j = OUTLINE.length - 1; i < OUTLINE.length; j = i++) {
        const [a, b] = OUTLINE[i], [c, d] = OUTLINE[j];
        if ((b > lng) !== (d > lng) && lat < (c - a) * (lng - b) / (d - b) + a) hit = !hit;
    }
    return hit;
}

// 產生與氣象署 API 相同外形的回應：東北部一個雨區、西南部一個較小的雨區，其餘沒下雨，並混入少量特殊代碼
export function demoRaw(now = Date.now(), count = STATIONS) {
    const rand = rng(20261225);
    const obs = new Date(Math.floor(now / 600000) * 600000 - 600000 + 8 * 3600000).toISOString().slice(0, 19) + '+08:00';
    const Station = [];
    while (Station.length < count) {
        const lat = 21.9 + rand() * 3.4, lng = 120.0 + rand() * 2.0;
        if (!inside(lat, lng)) continue;
        const n = Station.length + 1;
        const day = 420 * blob(lat, lng, 24.75, 121.68, 0.28) + 130 * blob(lat, lng, 22.8, 120.7, 0.2);
        const noise = 0.7 + rand() * 0.6;
        const mm = share => (day < 2 ? 0 : Math.round(day * share * noise * 2) / 2);
        const v = { Now: mm(0.6), Past10Min: mm(0.03), Past1hr: mm(0.13), Past3hr: mm(0.3), Past6hr: mm(0.45), Past12hr: mm(0.7), Past24hr: mm(1) };
        const special = n % 97 === 0 ? -99 : n % 211 === 0 ? 'X' : null;
        const county = COUNTIES.reduce((best, c) => { const d = (c[1] - lat) ** 2 + (c[2] - lng) ** 2; return d < best[1] ? [c[0], d] : best; }, ['', Infinity])[0];
        Station.push({
            StationName: `測試站 ${String(n).padStart(4, '0')}`, StationId: `DEMO${String(n).padStart(4, '0')}`, ObsTime: { DateTime: obs },
            GeoInfo: { CountyName: county, TownName: '', Coordinates: [{ CoordinateName: 'WGS84', StationLatitude: lat, StationLongitude: lng }] },
            RainfallElement: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, { Precipitation: special ?? x }]))
        });
    }
    return { records: { Station } };
}

export function demoDoc(now = Date.now()) {
    const { stations } = normalize(demoRaw(now), now);
    return {
        source: '測試資料（程式產生，非真實觀測）', fetchedAt: new Date(now).toISOString(),
        latest: stations.reduce((a, s) => (s.time > a ? s.time : a), ''), count: stations.length, stations
    };
}

// 測試預報：雨區往西南移動的雷達格點，加上每個縣市一組降雨機率 (demo 不細分鄉鎮)
export function demoForecast(now = Date.now()) {
    const issued = Math.floor(now / 600000) * 600000 - 600000;
    const grid = { lng0: 118, lat0: 20, res: 0.0125, nx: 441, ny: 561, issued, values: [] };
    for (let j = 0; j < grid.ny; j++) {
        for (let i = 0; i < grid.nx; i++) {
            const lat = grid.lat0 + j * grid.res, lng = grid.lng0 + i * grid.res;
            const mm = 45 * blob(lat, lng, 24.6, 121.55, 0.25) + 14 * blob(lat, lng, 22.7, 120.6, 0.18);
            grid.values.push(mm < 0.1 ? -99 : Math.round(mm * 10) / 10);
        }
    }
    const start = Math.floor(now / (3 * 3600000)) * 3 * 3600000;
    const towns = COUNTIES.map(([name, lat, lng], c) => ({
        code: `DEMO${c}`, name: `${name}（測試）`, lat, lng,
        pop: Array.from({ length: 32 }, (_, k) => Math.max(0, Math.min(90, Math.round((45 + 40 * Math.sin((k + c) / 4) - c) / 10) * 10)))
    }));
    const index = {};
    for (const s of normalize(demoRaw(now), now).stations) {
        const t = COUNTIES.findIndex(c => c[0] === s.county);
        index[s.id] = { lat: s.lat, lng: s.lng, lat67: s.lat + 0.0018, lng67: s.lng - 0.0081, townCode: `DEMO${t}` };
    }
    return { ...buildDoc({ index, grid, pop: { start, towns }, now }), source: '測試資料（程式產生，非真實預報）' };
}

export async function startDemo(port = 0) {
    const badge = '<div style="position:fixed;right:8px;top:8px;z-index:4000;background:#b7410e;color:#fff;padding:4px 10px;border-radius:4px;font-size:13px;font-weight:bold;pointer-events:none">雨量與預報為測試資料</div>';
    const server = http.createServer(async (req, res) => {
        const p = new URL(req.url, 'http://x').pathname;
        try {
            if (p === DATA_PATH) {
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
                return res.end(JSON.stringify(demoDoc()));   // 每次重算時間，頁面開著也不會變過期
            }
            if (p === FORECAST_PATH) {
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
                return res.end(JSON.stringify(demoForecast()));
            }
            const file = FILES[p];
            if (!file) { res.writeHead(404); return res.end('not found'); }
            let body = await readFile(path.join(ROOT, file), 'utf8');
            if (file === 'index.html') {
                body = body.replace('<script src="rain.js">', `<script>window.RAIN_DATA_URL = ${JSON.stringify(DATA_PATH)}; window.RAIN_FORECAST_URL = ${JSON.stringify(FORECAST_PATH)};</script>\n    <script src="rain.js">`)
                    .replace('<body>', `<body>${badge}`);
            }
            res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)], 'Cache-Control': 'no-store' });
            res.end(body);
        } catch (e) {
            res.writeHead(500);
            res.end(String(e.message));
        }
    });
    await new Promise((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve));
    return { url: `http://127.0.0.1:${server.address().port}/`, close: () => new Promise(r => { server.close(r); server.closeAllConnections(); }) };
}

const isMain = !!process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
    const i = process.argv.indexOf('--port');
    const checking = process.argv.includes('--check');
    const port = i >= 0 ? Number(process.argv[i + 1]) : checking ? 0 : 8787;
    let demo;
    try {
        demo = await startDemo(port);
    } catch (e) {
        console.error(e.code === 'EADDRINUSE' ? `❌ 連接埠 ${port} 已被使用，請改用 --port <其他號碼>` : `❌ 無法啟動：${e.message}`);
        process.exit(1);
    }
    if (checking) {
        const t0 = Date.now();
        const home = await fetch(demo.url);
        const html = await home.text();
        const doc = await (await fetch(new URL(DATA_PATH, demo.url))).json();
        const fc = await (await fetch(new URL(FORECAST_PATH, demo.url))).json();
        const ok = fc.nowcast && fc.pop && Object.keys(fc.stations).length === STATIONS && home.status === 200 && html.includes('RAIN_DATA_URL') && doc.count === STATIONS && doc.stations.some(s => s.h24 >= 200);
        console.log(`${ok ? '✅' : '❌'} 首頁 HTTP ${home.status}，測試雨量 ${doc.count} 站，測試預報 ${Object.keys(fc.stations).length} 站，${Date.now() - t0} ms`);
        await demo.close();
        process.exit(ok ? 0 : 1);
    }
    console.log(`✅ demo 已啟動：${demo.url}\n   用瀏覽器開啟後按「雨量」。雨量是測試資料，不是真實觀測。按 Ctrl+C 結束。`);
}
