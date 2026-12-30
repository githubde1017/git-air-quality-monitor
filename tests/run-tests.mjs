// 功能測試：本機 HTTP 伺服器 + Edge 無頭模式 + 假 API 回應 + 時鐘模擬。
// 用法：node tests/run-tests.mjs [--save-screenshots]   加上參數時把雨量版面截圖存到 02_data/
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchBrowser } from './lib/cdp.mjs';
import { startServer } from './lib/server.mjs';
import { ensureCdnCache, cdnSriMap, makeRouter, pagedApi, nationalApi } from './lib/routes.mjs';
import { normalize } from '../tools/fetch-moenv.mjs';
import { moenvHistoryChecks } from './moenv-history-tool.mjs';
import { nationalPageChecks } from './national-page.mjs';
import { upwindChecks } from './upwind-page.mjs';
import { locateChecks } from './locate.mjs';
import { windToolChecks } from './wind-tool.mjs';
import { windPageChecks } from './wind-page.mjs';
import { countyFrameChecks } from './county-frame.mjs';
import { rainToolChecks } from './rain-tool.mjs';
import { rainForecastChecks } from './rain-forecast-tool.mjs';
import { rainPageChecks, rainLayoutChecks } from './rain-page.mjs';

// AQ_ROOT 可指向其他版本的網站資料夾 (例如舊版) 做對照
const ROOT = process.env.AQ_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOW = Date.parse('2026-12-12T08:00:00Z');          // 模擬的「現在」(台灣 16:00)
const FRESH = NOW - 60 * 1000;                           // 1 分鐘前
const STALE = NOW - 3 * 3600 * 1000;                     // 3 小時前 (超過 2 小時門檻)
const XSS_NAME = '<img src=x onerror="window.__xss=1">測站';
const XSS_CITY = '<img src=y onerror="window.__xss=2">市';
const API = 'https://sta.colife.org.tw/STA_AirQuality_EPAIoT/v1.0/Datastreams';

function item(id, name, city, val, time, coord) {
    return {
        '@iot.id': id,
        Thing: { name, properties: { city }, Locations: [{ location: { coordinates: coord || [121 + id * 0.01, 24 + id * 0.01] } }] },
        Observations: val === undefined ? [] : [{ result: val, phenomenonTime: typeof time === 'string' ? time : new Date(time).toISOString() }]
    };
}

// 情境 A：各種狀況混合，分兩頁
const MIXED = [
    { skip: 0, json: { value: [
        item(1, 'A 良好', '台北市', 10, FRESH),
        item(2, 'B 普通', '台北市', 50, FRESH),
        item(3, 'C 過期', '新北市', 20, STALE),
        item(4, 'D 無觀測', '新北市', undefined)
    ], '@iot.nextLink': `${API}?$top=1000&$skip=1000` } },
    { skip: 1000, json: { value: [
        item(5, 'E 負值', '桃園市', -1, FRESH),
        item(6, XSS_NAME, XSS_CITY, 160, FRESH),
        item(7, 'G 不良', '台中市', 100, FRESH),
        item(8, 'H 區間時間', '台中市', 30, '2026-12-12T06:00:00Z/2026-12-12T07:30:00Z')
    ] } }
];
const EXPECTED_LEVELS = { 1: '良好', 2: '普通', 3: '異常', 4: '異常', 5: '異常', 6: '危害', 7: '不良', 8: '良好' };

// 情境 B：整批過期
const ALL_STALE = [{ skip: 0, json: { value: [
    item(1, '甲', '台北市', 10, STALE), item(2, '乙', '高雄市', 80, STALE - 3600 * 1000)
] } }];

const CLOCK_INIT = `(() => {
  const RealDate = Date; let offset = ${NOW} - RealDate.now();
  class FakeDate extends RealDate {
    constructor(...a) { if (a.length === 0) super(RealDate.now() + offset); else super(...a); }
    static now() { return RealDate.now() + offset; }
  }
  globalThis.Date = FakeDate;
  globalThis.__setNow = ms => { offset = ms - RealDate.now(); };
})();`;

const results = [];
function check(name, cond, detail = '') {
    results.push({ name, pass: !!cond, detail });
    console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

await ensureCdnCache();
const server = await startServer(ROOT);
const browser = await launchBrowser();

async function openPage(pages, { delay = 0, onRequest, closeModal = true, timezone, national, rain, rainForecast, history, rose, wind } = {}) {
    const page = await browser.newPage();
    if (timezone) await page.send('Emulation.setTimezoneOverride', { timezoneId: timezone });
    await page.setViewport(1366, 768);
    await page.setRouter(makeRouter(pagedApi(pages, { delay, onRequest }), national, rain, rainForecast, history, rose, wind));
    await page.addInitScript(CLOCK_INIT);
    await page.goto(server.url);
    if (closeModal) await page.evaluate(`document.getElementById('auto-play-check').checked = false; closeStartModal(); true`);
    return page;
}
const DONE = `typeof syncPromise !== 'undefined' && syncPromise === null && /全台同步完成/.test(document.getElementById('station-status-summary').textContent)`;
const noErrors = (page, label) => check(`${label}：無 console error / 例外`, page.errors.length === 0, page.errors.slice(0, 3).join(' | '));

try {
    // ---------- 1. 版本與 SRI ----------
    {
        const html = await readFile(path.join(ROOT, 'index.html'), 'utf8');
        const readme = await readFile(path.join(ROOT, 'README.md'), 'utf8');
        check('index.html 標題為 v3.18.1', /<title>[^<]*v3\.18\.1<\/title>/.test(html));
        check('README 版本與標題一致 (v3.18.1)', /^# .*v3\.18\.1/m.test(readme));
        const sris = await cdnSriMap();
        for (const [src, hash] of Object.entries(sris)) {
            const re = new RegExp(`(?:src|href)="${src.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"\\s+integrity="${hash.replace(/[+/]/g, m => '\\' + m)}"\\s+crossorigin="anonymous"`);
            check(`CDN 鎖版本且 SRI 正確：${src.split('/').slice(-1)[0]}`, re.test(html), hash);
        }
        check('index.html 無未鎖版本的 CDN 網址', !/unpkg\.com\/leaflet\/|npm\/chart\.js"/.test(html));

        // 國定假日工具：以人事總處官方 CSV 產生 2026、2027，必須與 holidays.js 完全一致
        if (!process.env.AQ_ROOT) {
            const { execFileSync } = await import('node:child_process');
            for (const y of [2026, 2027]) {
                let out = '', code = 0;
                try { out = execFileSync(process.execPath, ['tools/update-holidays.mjs', String(y), '--csv', `tests/fixtures/dgpa-calendar-${y}.csv`, '--check'], { cwd: ROOT, encoding: 'utf8' }); }
                catch (e) { code = e.status; out = String(e.stdout) + String(e.stderr); }
                check(`tools/update-holidays.mjs ${y}：官方 CSV 產出與 holidays.js 一致`, code === 0 && out.includes('完全一致'), out.trim().split('\n').slice(-2).join(' / '));
            }
        }
    }

    // ---------- 1b. 環境部國家測站：抓取工具、workflow、key 不外洩 ----------
    if (!process.env.AQ_ROOT) {
        const { execFile } = await import('node:child_process');
        const { mkdtemp, rm } = await import('node:fs/promises');
        const { existsSync } = await import('node:fs');
        const os = await import('node:os');
        const http = await import('node:http');
        const tmp = await mkdtemp(path.join(os.tmpdir(), 'aq-moenv-'));
        const run = (args, env = {}) => new Promise(resolve => {
            execFile(process.execPath, ['tools/fetch-moenv.mjs', ...args], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, MOENV_API_KEY: '', ...env } },
                (err, stdout, stderr) => resolve({ code: err ? err.code : 0, out: String(stdout) + String(stderr) }));
        });
        try {
            const fx = 'tests/fixtures/moenv-aqx_p_432.json';
            const outFile = path.join(tmp, 'a.json');
            const r1 = await run(['--input', fx, '--out', outFile, '--min', '3']);
            const doc = r1.code === 0 ? JSON.parse(await readFile(outFile, 'utf8')) : null;
            const byId = Object.fromEntries((doc?.stations || []).map(s => [s.id, s]));
            check('fetch-moenv：測試資料整理出 5 站 (無座標者略過)', r1.code === 0 && doc.count === 5 && !byId['99'], r1.out.trim());
            check('fetch-moenv：台灣時間轉 UTC、空字串 PM2.5 為 null、大寫欄位名也讀得到',
                byId['13']?.time === '2026-12-12T07:00:00.000Z' && byId['58']?.pm25 === null && byId['47']?.pm25 === 80 && byId['47']?.time === '2026-12-12T07:00:00.000Z' && byId['47']?.name === '臺南',
                JSON.stringify([byId['13'], byId['58'], byId['47']]));
            {
                const fxRaw = JSON.parse(await readFile(path.join(ROOT, fx), 'utf8'));
                const later = { ...fxRaw.records[0], aqi: '99', publishtime: '2026/12/12 16:00:00' };
                const d = normalize({ records: [...fxRaw.records, ...fxRaw.records, later] });
                const g = d.stations.find(s => s.id === '13');
                check('fetch-moenv：同一站重複出現時去重，保留發布時間較新的 (2026-12-23 API 整批重複)',
                    d.stations.length === 5 && g?.aqi === 99 && g.time === '2026-12-12T08:00:00.000Z', `${d.stations.length} 站, 古亭 aqi=${g?.aqi}`);
            }
            check('fetch-moenv：保留主要污染物 (大寫欄位亦可，空值為空字串)',
                byId['6']?.pollutant === '細懸浮微粒' && byId['47']?.pollutant === '細懸浮微粒' && byId['13']?.pollutant === '',
                JSON.stringify([byId['6']?.pollutant, byId['47']?.pollutant, byId['13']?.pollutant]));
            // 2026-12-16 真實 API 回應 (最外層直接是陣列，84 站)：預設門檻下要全部解析
            const outR = path.join(tmp, 'real.json');
            const rr = await run(['--input', 'tests/fixtures/moenv-aqx_p_432-real-20261216.json', '--out', outR]);
            const real = rr.code === 0 ? JSON.parse(await readFile(outR, 'utf8')) : null;
            const keelung = real?.stations.find(s => s.id === '1');
            check('fetch-moenv：真實回應 (2026-12-16) 84 站全部解析、PM2.5 皆有值、時間與座標正確',
                real?.count === 84 && real.stations.every(s => s.pm25 !== null) && real.latest === '2026-12-16T12:00:00.000Z' && keelung?.name === '基隆' && keelung.pm25 === 6 && keelung.lat === 25.129168,
                rr.out.trim());
            const outB = path.join(tmp, 'b.json');
            const r2 = await run(['--input', fx, '--out', outB]);
            check('fetch-moenv：有效站數少於門檻 (預設 50) 時 exit 1 且不寫檔', r2.code === 1 && !existsSync(outB) && r2.out.includes('少於 50'), r2.out.trim());
            const r3 = await run(['--out', outB]);
            check('fetch-moenv：沒有 MOENV_API_KEY 時 exit 1 並說明', r3.code === 1 && r3.out.includes('MOENV_API_KEY'), r3.out.trim());
            const r3b = await run(['--out', outB, '--skip-if-no-key']);
            check('fetch-moenv：排程模式沒有 key 時發警告、exit 0、不寫檔', r3b.code === 0 && r3b.out.includes('::warning::') && !existsSync(outB), r3b.out.trim());

            // PM2.5 欄位名稱變了 (例如 pm25)：數值全為 null，不可發布
            const { writeFile } = await import('node:fs/promises');
            const renamed = JSON.parse(await readFile(path.join(ROOT, fx), 'utf8'));
            for (const rec of renamed.records) { for (const k of Object.keys(rec)) if (k.toLowerCase() === 'pm2.5') { rec.pm25 = rec[k]; delete rec[k]; } }
            const fxRenamed = path.join(tmp, 'renamed.json');
            await writeFile(fxRenamed, JSON.stringify(renamed));
            const r5 = await run(['--input', fxRenamed, '--out', outB, '--min', '3']);
            check('fetch-moenv：PM2.5 欄位名稱不符 (數值全空) 時 exit 1 且不寫檔', r5.code === 1 && !existsSync(outB) && r5.out.includes('欄位名稱可能變了'), r5.out.trim());
            const r6 = await run(['--input', fx, '--out', outB, '--min', 'abc']);
            check('fetch-moenv：--min 非數字時直接報錯', r6.code === 1 && r6.out.includes('正整數'), r6.out.trim());

            // 伺服器把收到的網址 (含 api_key) 原樣回在錯誤訊息裡：工具輸出不得出現 key
            const KEY = 'FAKE-KEY-7f3a9c';
            const srv = http.createServer((req, res) => { res.writeHead(500); res.end(`error for ${req.url}`); });
            await new Promise(r => srv.listen(0, '127.0.0.1', r));
            const r4 = await run(['--out', outB], { MOENV_API_KEY: KEY, MOENV_API_BASE: `http://127.0.0.1:${srv.address().port}/api/v2` });
            srv.close();
            check('fetch-moenv：API 錯誤訊息含 key 時輸出一律遮蔽，重試 3 次後 exit 1', r4.code === 1 && !r4.out.includes(KEY) && r4.out.includes('***') && (r4.out.match(/次下載失敗/g) || []).length === 3, r4.out.trim().split('\n').slice(-2).join(' / '));
        } finally {
            await rm(tmp, { recursive: true, force: true });
        }
        const wf = await readFile(path.join(ROOT, '.github', 'workflows', 'moenv-data.yml'), 'utf8');
        check('workflow：key 從 secrets.MOENV_API_KEY 取得，main 只推 moenv-data、其他分支只推 moenv-data-preview',
            wf.includes('${{ secrets.MOENV_API_KEY }}') && (wf.match(/git push/g) || []).length === 1 && /git push -q -f \S+ "\$TARGET"\s*$/m.test(wf) && /TARGET: .*== 'refs\/heads\/main' && 'moenv-data' \|\| 'moenv-data-preview'/.test(wf) && !/\b(gh-pages|master|rain-data)\b/.test(wf.replace(/#.*$/gm, '')), '');
        check('workflow：權限只給 job、checkout 不保留 token、沒有 key 時略過發布',
            /^permissions: \{\}/m.test(wf) && wf.includes('persist-credentials: false') && wf.includes('--skip-if-no-key') && wf.includes("if: hashFiles('out/moenv-stations.json') != ''"), '');
        const js = await readFile(path.join(ROOT, 'scripts.js'), 'utf8');
        check('網頁程式不含 api_key，只讀 moenv-data 分支的公開 JSON', !/api_key/i.test(js) && js.includes('/moenv-data/moenv-stations.json'));
    }

    // ---------- 2. 過期資料、篩選、狀態列、XSS ----------
    {
        const page = await openPage(MIXED);
        await page.waitFor(DONE);
        check('SRI 驗證後 Leaflet 與 Chart.js 正常載入', await page.evaluate(`typeof L === 'object' && typeof Chart === 'function'`));
        const levels = await page.evaluate(`Object.fromEntries([...stations.values()].map(r => [r.id, r.level]))`);
        check('過期 (>2h)、無觀測、負值歸「異常」；區間時間取結束時間', JSON.stringify(levels) === JSON.stringify(EXPECTED_LEVELS), JSON.stringify(levels));
        const fresh = await page.evaluate(`document.getElementById('data-freshness').textContent`);
        check('狀態列顯示資料最新時間 (台灣時間)', fresh.includes('2026/12/12 15:59') && fresh.includes('台灣時間'), fresh);
        check('資料新鮮時不顯示過期警示', await page.evaluate(`getComputedStyle(document.getElementById('stale-banner')).display === 'none'`));
        check('圖例改為「異常／離線／過期」', await page.evaluate(`document.getElementById('legend-body').textContent.includes('異常／離線／過期')`));

        await page.evaluate(`(() => { const s = document.getElementById('quality-select'); s.value = '異常'; s.dispatchEvent(new Event('change')); })()`);
        const sup = await page.evaluate(`(() => {
            const box = document.getElementById('support'), a = document.getElementById('support-link'), dash = document.getElementById('dashboard');
            const set = SUPPORT_URL ? { hidden: box.hidden, href: a.href, blank: a.target, rel: a.rel } : null;
            const list = document.getElementById('station-info-list').clientHeight;
            const bad = ['', 'http://vocus.cc/pay/donate/@x', 'https://example.com/pay/donate/@x', 'javascript:alert(1)'].map(u => { showSupport(u); return box.hidden && !a.hasAttribute('href'); });
            showSupport();
            return { set, bad, list, last: dash.lastElementChild === box, wide: dash.scrollWidth <= dash.clientWidth };
        })()`);
        check('贊助：連結開新分頁到設定的網址，貼錯或沒填就不顯示', sup.bad.every(Boolean) && (!sup.set || (!sup.set.hidden && sup.set.href.startsWith('https://') && sup.set.blank === '_blank' && sup.set.rel.includes('noopener'))), JSON.stringify(sup));
        check('贊助：在側欄最底部，桌機測站清單仍有 120px 以上', sup.last && sup.wide && sup.list >= 120, `清單 ${sup.list}px`);
        const f = await page.evaluate(`({ cards: document.querySelectorAll('#station-info-list .station-card').length, markers: markersLayer.getLayers().length })`);
        check('篩選「異常」：清單 3 筆、地圖 3 點', f.cards === 3 && f.markers === 3, JSON.stringify(f));
        const markerIds = await page.evaluate(`(() => { const ids = [...stations.values()].map(r => r.marker && L.stamp(r.marker)); const s = document.getElementById('quality-select'); s.value = '所有'; s.dispatchEvent(new Event('change')); const again = [...stations.values()].map(r => r.marker && L.stamp(r.marker)); return { same: ids.every((v, i) => !v || v === again[i]), total: markersLayer.getLayers().length }; })()`);
        check('切換篩選時重用既有 marker (不重建)', markerIds.same && markerIds.total === 8, JSON.stringify(markerIds));
        const attr = await page.evaluate(`(() => { const a = document.querySelector('.leaflet-control-attribution a[href="https://www.openstreetmap.org/copyright"]');
            const r = a && a.getBoundingClientRect(); return { text: a?.textContent, visible: !!r && r.width > 0 && r.bottom <= innerHeight }; })()`);
        check('地圖右下角標示 OpenStreetMap 出處並連到版權頁', attr.text === 'OpenStreetMap' && attr.visible, JSON.stringify(attr));
        check('地圖使用 Canvas renderer', await page.evaluate(`!!document.querySelector('#map .leaflet-overlay-pane canvas') && !document.querySelector('#map .leaflet-overlay-pane svg')`));

        // XSS：名稱與縣市含 <img onerror>
        await page.evaluate(`(() => { const r = stations.get(6); r.marker.openPopup(); })()`);
        await new Promise(r => setTimeout(r, 800));
        const x = await page.evaluate(`({
            xss: window.__xss,
            imgs: document.querySelectorAll('#station-info-list img, .leaflet-popup-content img, #city-select img').length,
            card: [...document.querySelectorAll('.station-card')].some(c => c.textContent.includes('<img src=x')),
            popup: document.querySelector('.leaflet-popup-content')?.textContent || '',
            option: [...document.getElementById('city-select').options].some(o => o.textContent === ${JSON.stringify(XSS_CITY)})
        })`);
        check('測站名稱／縣市含 <img onerror> 不被執行，並以純文字顯示', x.xss === undefined && x.imgs === 0 && x.card && x.popup.includes('<img src=x') && x.option, JSON.stringify(x));
        const swapped = await page.evaluate(`(() => { const r = readItem({ Thing: { name: 's', properties: {}, Locations: [{ location: { coordinates: [25.08, 121.69] } }] } }, Date.now()); return [r.lat, r.lng]; })()`);
        check('經緯度顛倒 (緯度 > 90) 的座標會對調', JSON.stringify(swapped) === '[25.08,121.69]', JSON.stringify(swapped));
        noErrors(page, '情境 A');
        await page.close();
    }

    // ---------- 2b. 分頁增量、既有功能回歸、過期重算、縣市消失、座標錯誤、同步失敗 ----------
    {
        const pages = JSON.parse(JSON.stringify(MIXED));
        const page = await openPage(pages, { delay: 1200 });
        await page.waitFor(`stations.size === 4`, { timeout: 10000, interval: 50 });
        const p1 = await page.evaluate(`[...stations.values()].filter(r => r.onMap).map(r => L.stamp(r.marker))`);
        await page.waitFor(DONE, { timeout: 20000 });
        const p2 = await page.evaluate(`({ stamps: [1,2,3,4].map(id => stations.get(id).onMap ? L.stamp(stations.get(id).marker) : null), layers: markersLayer.getLayers().length })`);
        check('分頁增量：第 1 頁的 marker 在第 2 頁後仍是同一批 (未清空重建)', p1.length === 4 && JSON.stringify(p1) === JSON.stringify(p2.stamps) && p2.layers === 8, JSON.stringify({ p1, p2 }));

        // 清單卡片點擊 → 飛到 zoom 15 並開彈窗
        await page.evaluate(`document.querySelector('#station-info-list .station-card').click(); true`);
        try { await page.waitFor(`map.getZoom() === 15`, { timeout: 8000 }); } catch { /* 交給下方斷言 */ }
        const cardClick = await page.evaluate(`({ zoom: map.getZoom(), popup: document.querySelector('.leaflet-popup-content')?.textContent || '' })`);
        check('清單卡片點擊：飛到該站 (zoom 15) 並開啟彈窗', cardClick.zoom === 15 && cardClick.popup.includes('A 良好'), JSON.stringify(cardClick));

        // 圖表點擊長條／空白
        await page.evaluate(`document.getElementById('show-chart-btn').click(); true`);
        const chartClick = await page.evaluate(`(() => { const c = Chart.getChart('station-chart'); c.options.onClick(null, [{ index: 3 }]);
            const a = { sel: document.getElementById('quality-select').value, n: markersLayer.getLayers().length };
            c.options.onClick(null, []); const b = { sel: document.getElementById('quality-select').value, n: markersLayer.getLayers().length };
            return { a, b }; })()`);
        check('圖表點擊長條篩選、點空白重置', chartClick.a.sel === '危害' && chartClick.a.n === 1 && chartClick.b.sel === '所有' && chartClick.b.n === 8, JSON.stringify(chartClick));

        // 輪播切換
        const play = await page.evaluate(`(async () => { document.getElementById('auto-play-check').checked = true; currentPlayIdx = -1;
            const end = performance.now() + 6000;
            while (!document.getElementById('play-status').textContent.includes('巡檢中') && performance.now() < end) await new Promise(r => setTimeout(r, 20));
            const r ={ status: document.getElementById('play-status').textContent, sel: document.getElementById('quality-select').value, n: markersLayer.getLayers().length };
            document.getElementById('auto-play-check').checked = false; return r; })()`);
        check('自動輪播切換到「良好」並篩選地圖', play.status.includes('良好') && play.sel === '良好' && play.n === 2, JSON.stringify(play));
        const skip = await page.evaluate(`(() => { document.getElementById('auto-play-check').checked = true; selectedCity = '台北市'; currentPlayIdx = -1; const seq = [];
            for (let i = 0; i < 4; i++) { autoPlayStep(); seq.push(selectedQuality); }
            selectedCity = '所有'; document.getElementById('auto-play-check').checked = false; return seq; })()`);
        check('輪播跳過 0 站的等級（台北市只有良好、普通）', JSON.stringify(skip) === '["良好","普通","良好","普通"]', JSON.stringify(skip));

        // 過期重算：時間往後 2 小時，原本新鮮的資料變過期
        const re = await page.evaluate(`(() => { __setNow(${NOW} + 2 * 3600 * 1000); recheckStaleness();
            return { all: [...stations.values()].every(r => r.level === '異常'), banner: getComputedStyle(document.getElementById('stale-banner')).display }; })()`);
        check('頁面開著超過門檻：定期重算後全部歸「異常」並出現警示', re.all && re.banner === 'block', JSON.stringify(re));
        await page.evaluate(`__setNow(${NOW}); recheckStaleness(); true`);

        // 縣市消失：選桃園市後重新同步，資料中已無桃園市
        await page.evaluate(`(() => { const s = document.getElementById('quality-select'); s.value = '所有'; s.dispatchEvent(new Event('change'));
            const c = document.getElementById('city-select'); c.value = '桃園市'; c.dispatchEvent(new Event('change')); })()`);
        pages[1].json.value = pages[1].json.value.filter(i => i['@iot.id'] !== 5);
        await page.evaluate(`document.getElementById('refresh-now-btn').click(); true`);
        await new Promise(r => setTimeout(r, 300));
        await page.waitFor(DONE, { timeout: 20000 });
        const gone = await page.evaluate(`({ sel: document.getElementById('city-select').value, city: selectedCity, n: markersLayer.getLayers().length, size: stations.size,
            hasOpt: [...document.getElementById('city-select').options].some(o => o.value === '桃園市') })`);
        check('選中的縣市在重新同步後消失：下拉與篩選一致退回「所有」', gone.sel === '所有' && gone.city === '所有' && gone.n === 7 && gone.size === 7 && !gone.hasOpt, JSON.stringify(gone));
        noErrors(page, '回歸情境');
        await page.close();
    }
    {
        const bad = [{ skip: 0, json: { value: [
            item(1, '台北', '台北市', 10, FRESH, [121.5, 25.05]), item(2, '高雄', '高雄市', 20, FRESH, [120.3, 22.6]),
            item(3, '座標錯誤', '未知', 15, FRESH, [0, 0])
        ] } }];
        const page = await openPage(bad);
        await page.waitFor(DONE);
        await page.evaluate(`applyFilters(true); true`);
        await new Promise(r => setTimeout(r, 2200));
        const v = await page.evaluate(`({ zoom: map.getZoom(), c: map.getCenter(), drawn: stations.get(3).onMap })`);
        check('座標錯誤 ([0,0]) 的測站仍會畫出，但運鏡不會縮到全世界', v.zoom >= 7 && v.c.lat > 21 && v.c.lat < 26.5 && v.drawn, JSON.stringify(v));
        noErrors(page, '座標錯誤');
        await page.close();
    }
    {
        const fail = [{ skip: 0, json: { value: [item(1, '甲', '台北市', 10, STALE)], '@iot.nextLink': `${API}?$skip=999` } }];
        const page = await openPage(fail);
        await page.waitFor(`syncPromise === null && /部分完成|同步中斷/.test(document.getElementById('station-status-summary').textContent)`);
        const v = await page.evaluate(`({ fresh: document.getElementById('data-freshness').textContent, banner: getComputedStyle(document.getElementById('stale-banner')).display })`);
        check('同步中途失敗：仍顯示已取得資料的最新時間與過期警示', v.fresh.includes('2026/12/12 13:00') && v.banner === 'block', JSON.stringify(v));
        const empty = await page.evaluate(`(() => { stations.clear(); document.getElementById('auto-play-check').checked = true; autoPlayStep();
            document.getElementById('auto-play-check').checked = false; return document.getElementById('play-status').textContent; })()`);
        check('同步已結束但 0 站：輪播暫停並說明原因', empty === '輪播暫停：目前沒有任何測站資料', empty);
        await page.close();
    }

    // ---------- 2c. 定時自動重新同步 (時鐘模擬) ----------
    {
        let count = 0;
        const page = await openPage(MIXED, { onRequest: () => count++ });
        await page.waitFor(DONE);
        count = 0;
        const label0 = await page.evaluate(`document.getElementById('next-sync').textContent`);
        check('狀態列顯示下次自動更新時間 (台灣時間，10 分鐘後)', /下次自動更新：16:1\d（台灣時間/.test(label0), label0);
        const t1 = await page.evaluate(`(() => { __setNow(${NOW} + 9 * 60000); return autoSyncTick(); })()`);
        check('未到 10 分鐘不會自動同步', t1 === false && count === 0, `tick=${t1}, requests=${count}`);
        const t2 = await page.evaluate(`(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
            __setNow(${NOW} + 11 * 60000); return autoSyncTick(); })()`);
        check('分頁在背景時跳過自動同步', t2 === false && count === 0, `tick=${t2}, requests=${count}`);
        await page.evaluate(`Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
            document.dispatchEvent(new Event('visibilitychange')); true`);
        const during = await page.evaluate(`({ tick: autoSyncTick(), label: document.getElementById('next-sync').textContent })`);
        await page.waitFor(DONE);
        const label1 = await page.evaluate(`document.getElementById('next-sync').textContent`);
        check('回到前景且已過時間：補同步一次 (同步中再觸發不重複)', count === 2 && during.tick === false && during.label.includes('同步中') && /下次自動更新：16:2\d/.test(label1),
            `requests=${count}, during=${JSON.stringify(during)}, after=${label1}`);
        noErrors(page, '自動同步');
        await page.close();
    }

    // ---------- 2d. 單頁失敗重試與部分完成 ----------
    {
        const hits = { 0: 0, 1000: 0 };
        let failMode = 'twice';   // twice：第 2 頁前兩次 503；always：第 2 頁一直 503
        const handler = (u) => {
            const skip = Number(u.searchParams.get('$skip') || 0);
            hits[skip]++;
            if (skip === 1000 && (failMode === 'always' || (failMode === 'twice' && hits[1000] <= 2))) return { status: 503, body: 'busy' };
            if (skip === 0 && failMode === 'page1') return { status: 503, body: 'busy' };
            return pagedApi(MIXED)(u);
        };
        const page = await browser.newPage();
        await page.setViewport(1366, 768);
        await page.setRouter(makeRouter(handler));
        await page.addInitScript(CLOCK_INIT);
        await page.goto(server.url);
        await page.evaluate(`document.getElementById('auto-play-check').checked = false; closeStartModal(); true`);
        await page.waitFor(DONE, { timeout: 20000 });
        const r1 = await page.evaluate(`stations.size`);
        check('第 2 頁暫時失敗 (503 兩次)：指數退避重試後完整同步', hits[1000] === 3 && r1 === 8, `page2 requests=${hits[1000]}, stations=${r1}`);
        failMode = 'always'; hits[0] = 0; hits[1000] = 0;
        const t0 = Date.now();
        await page.evaluate(`document.getElementById('refresh-now-btn').click(); true`);
        await page.waitFor(`syncPromise === null && /部分完成/.test(document.getElementById('station-status-summary').textContent)`, { timeout: 30000 });
        const r2 = await page.evaluate(`({ size: stations.size, log: document.getElementById('station-status-summary').textContent, markers: markersLayer.getLayers().length })`);
        const waited = Date.now() - t0;
        check('第 2 頁重試 3 次仍失敗：保留已抓到的資料並顯示部分完成', hits[1000] === 4 && r2.size === 8 && r2.markers === 8 && r2.log.includes('第 2 頁') && waited >= 6500,
            `page2 requests=${hits[1000]}, waited=${waited}ms, ${JSON.stringify(r2)}`);
        failMode = 'page1';
        await page.evaluate(`document.getElementById('refresh-now-btn').click(); true`);
        await page.waitFor(`syncPromise === null && /沿用上次資料/.test(document.getElementById('station-status-summary').textContent)`, { timeout: 30000 });
        const r3 = await page.evaluate(`({ size: stations.size, markers: markersLayer.getLayers().length })`);
        check('第 1 頁重試仍失敗但已有上次資料：顯示「沿用上次資料」並保留測站', r3.size === 8 && r3.markers === 8, JSON.stringify(r3));
        const errs = page.errors.filter(e => !/status of 503/.test(e));
        check('重試與部分完成：除了模擬的 503 之外沒有 console error', errs.length === 0, errs.join(' | '));
        await page.close();
    }

    // ---------- 2d-2. HTTP 200 但內容異常：不可清掉既有測站 ----------
    {
        let mode = 'empty', natBad = false, natEmpty = false;   // 首次載入就是 0 站
        const reply = json => ({ body: JSON.stringify(json), headers: { 'Content-Type': 'application/json' } });
        const handler = (u) => {
            const skip = Number(u.searchParams.get('$skip') || 0);
            if (mode === 'novalue') return reply({ error: 'maintenance' });
            if (mode === 'page2' && skip === 1000) return reply({ value: null });
            if (mode === 'empty') return reply({ value: [] });
            return pagedApi(MIXED)(u);
        };
        const natDoc = { stations: [{ id: '13', name: '古亭', county: '臺北市', aqi: 40, pm25: 12, time: new Date(FRESH).toISOString(), lat: 25.02, lng: 121.53 }] };
        const page = await browser.newPage();
        await page.setViewport(1366, 768);
        await page.setRouter(makeRouter(handler, () => reply(natBad ? { message: 'error' } : natEmpty ? { stations: [] } : natDoc)));
        await page.addInitScript(CLOCK_INIT);
        await page.goto(server.url);
        await page.evaluate(`document.getElementById('auto-play-check').checked = false; closeStartModal(); true`);
        await page.waitFor(`typeof syncPromise !== 'undefined' && syncPromise === null && /資料源回傳 0 站/.test(document.getElementById('station-status-summary').textContent)`, { timeout: 20000 });
        const first = await page.evaluate(`({ size: stations.size, log: document.getElementById('station-status-summary').textContent })`);
        check('首次載入 API 就回 0 站：說明資料源沒有資料，不顯示「同步完成」', first.size === 0 && first.log.includes('資料源回傳 0 站') && !first.log.includes('同步完成'), JSON.stringify(first));
        const resync = async (m) => {
            mode = m;
            await page.evaluate(`document.getElementById('refresh-now-btn').click(); true`);
            await page.waitFor(`syncPromise === null`, { timeout: 30000 });
            return page.evaluate(`({ size: stations.size, markers: markersLayer.getLayers().length, nat: national.recs.length,
                log: document.getElementById('station-status-summary').textContent, info: document.getElementById('national-info').textContent })`);
        };
        await resync('ok');
        natBad = true;
        const a = await resync('novalue');
        check('API 回 200 但沒有測站陣列：重試後沿用上次資料，不清空地圖', a.size === 8 && a.markers === 8 && a.log.includes('沿用上次資料'), JSON.stringify(a));
        check('國家測站回 200 但格式異常：保留上次資料並註明沿用', a.nat === 1 && a.info.includes('本次更新失敗，沿用上次資料'), JSON.stringify(a));
        natBad = false; natEmpty = true;
        const b = await resync('page2');
        check('國家測站回傳空清單：保留上次資料並註明沿用', b.nat === 1 && b.info.includes('本次更新失敗，沿用上次資料'), JSON.stringify(b));
        natEmpty = false;
        check('第 2 頁回 200 但內容異常：保留全部測站並標示部分完成', b.size === 8 && b.log.includes('部分完成'), JSON.stringify(b));
        const c = await resync('empty');
        check('API 整輪回 0 站但先前有資料：沿用上次資料', c.size === 8 && c.log.includes('沿用上次資料'), JSON.stringify(c));
        const errs = page.errors.filter(e => !/資料源回傳 0 站/.test(e));   // 首次載入 0 站會刻意 console.error 一次
        check('回應內容異常：除了刻意模擬的 0 站之外沒有 console error', errs.length === 0, errs.join(' | '));
        const noChart = await page.evaluate(`(async () => {
            window.Chart = undefined; map.locate = () => map; selectedCity = '桃園市'; applyFilters(false);
            document.getElementById('locate-btn').click();
            try { map.fire('locationfound', { latlng: L.latLng(24.015, 121.015) }); } catch { /* 圖表失敗不可影響定位 */ }
            await new Promise(r => setTimeout(r, 300));
            return { marker: !!window.userMarker, popup: document.querySelector('.leaflet-popup-content')?.textContent || '' }; })()`);
        check('圖表程式庫沒載入時，定位標記與附近摘要仍正常', noChart.marker && noChart.popup.includes('你附近的空氣'), JSON.stringify(noChart));
        await page.close();
    }

    // ---------- 2e. 分頁並行 (第 1 頁回傳 @iot.count 時) ----------
    {
        // 第 1 頁是整頁 1000 站 (並行的前提)，第 2～5 頁各 2 站，總數 4500；
        // 除最後一頁外都有 nextLink：並行時只用第 5 頁的 (抓取期間測站變多 → 接著抓第 6 頁)，退回逐頁時整條串起來
        const FULL = Array.from({ length: 1000 }, (_, k) => item(10000 + k, `F${k}`, '新竹市', 15, FRESH, [120.9 + k * 1e-4, 24.8]));
        const PAR = [0, 1000, 2000, 3000, 4000, 5000].map((skip, i) => ({ skip, json: {
            value: skip === 0 ? FULL : [item(100 + i * 2, `P${i}a`, '台北市', 10, FRESH), item(101 + i * 2, `P${i}b`, '台北市', 20, FRESH)],
            ...(skip < 5000 ? { '@iot.nextLink': `${API}?$top=1000&$skip=${skip + 1000}` } : {}) } }));
        const starts = {}; const urls = [];
        let fail = null, rejectOrderby = false;
        const handler = (u) => {
            const skip = Number(u.searchParams.get('$skip') || 0);
            (starts[skip] ||= []).push(Date.now()); urls.push(u.toString());
            if (skip === fail) return { status: 503, body: 'busy' };
            if (rejectOrderby && u.searchParams.has('$skip') && u.searchParams.has('$orderby')) return { status: 400, body: 'bad request' };
            return pagedApi(PAR, { delay: 500, count: 4500 })(u);
        };
        const page = await browser.newPage();
        await page.setViewport(1366, 768);
        await page.setRouter(makeRouter(handler));
        await page.addInitScript(CLOCK_INIT);
        await page.goto(server.url);
        await page.evaluate(`document.getElementById('auto-play-check').checked = false; closeStartModal(); true`);
        await page.waitFor(DONE, { timeout: 20000 });
        const v = await page.evaluate(`({ size: stations.size, markers: markersLayer.getLayers().length, log: document.getElementById('station-status-summary').textContent })`);
        const par = [1000, 2000, 3000].map(s => starts[s]?.[0]);
        const spread = Math.max(...par) - Math.min(...par);
        check('分頁並行：取得總數後第 2～4 頁同時發出 (3 並行)，第 5 頁等空出位置，第 6 頁 (nextLink) 最後接著抓，1010 站全到',
            v.size === 1010 && v.markers === 1010 && par.every(Boolean) && spread < 300 && starts[4000]?.[0] >= Math.max(...par) + 400
                && starts[5000]?.[0] >= starts[4000][0] + 400,
            `spread=${spread}ms, p5=${starts[4000]?.[0] - Math.max(...par)}ms, ${JSON.stringify(v)}`);
        check('分頁並行：第 1 頁帶 $count=true，其餘頁指定 $orderby=@iot.id asc 與 $skip',
            /\$count=true/.test(urls[0]) && urls.filter(x => /\$skip=(1000|2000|3000|4000)/.test(x)).every(x => /\$orderby=%40iot\.id%20asc/.test(x)), urls.slice(0, 2).join(' | '));

        // 第 3 頁一直失敗：其他頁照樣抓完，第 3 頁上一輪的站 (P2a、P2b) 也保留，狀態顯示部分完成與失敗頁碼
        fail = 2000;
        // 記錄同步途中「下次自動更新」的每次變化：並行頁每抓完一頁都要更新已取得筆數
        await page.evaluate(`(() => { window.__nextTexts = []; const el = document.getElementById('next-sync');
            new MutationObserver(() => window.__nextTexts.push(el.textContent)).observe(el, { childList: true, characterData: true, subtree: true }); return true; })()`);
        await page.evaluate(`document.getElementById('refresh-now-btn').click(); true`);
        await page.waitFor(`syncPromise === null && /部分完成/.test(document.getElementById('station-status-summary').textContent)`, { timeout: 30000 });
        const f = await page.evaluate(`({ size: stations.size, kept: [104, 105].every(id => stations.has(id)), log: document.getElementById('station-status-summary').textContent })`);
        check('分頁並行：第 3 頁重試後仍失敗，其餘頁照抓、上一輪的站不被移除，顯示「第 3 頁」部分完成', f.size === 1010 && f.kept && f.log.includes('第 3 頁') && starts[2000].length >= 5, JSON.stringify(f));
        const nt = await page.evaluate(`({ texts: [...new Set(window.__nextTexts)], now: document.getElementById('next-sync').textContent })`);
        check('分頁並行：並行頁每抓完一頁就更新已取得筆數 (1000→1002→1004→1006)，失敗結束後改顯示下次時間',
            ['1000', '1002', '1004', '1006'].every(n => nt.texts.includes(`下次自動更新：同步中…（已取得 ${n} 筆）`)) && !nt.now.includes('同步中'), JSON.stringify(nt));

        // 伺服器不接受 $orderby (400)：並行頁全被拒，退回依 nextLink 逐頁抓，仍完整
        fail = null; rejectOrderby = true; urls.length = 0;
        await page.evaluate(`document.getElementById('refresh-now-btn').click(); true`);
        await page.waitFor(DONE, { timeout: 30000 });
        const fb = await page.evaluate(`({ size: stations.size, log: document.getElementById('station-status-summary').textContent })`);
        const seqUrls = urls.filter(x => !x.includes('%40iot.id%20asc'));   // 基底網址的 $expand 內本來就有 $orderby，以並行頁專用的排序參數區分
        check('分頁並行：並行頁全部 4xx 時退回逐頁抓取並完整同步', fb.size === 1010 && seqUrls.length === 6, `${JSON.stringify(fb)}, seq=${seqUrls.length}`);
        const errs = page.errors.filter(e => !/status of (503|400)/.test(e));
        check('分頁並行：除了模擬的 503／400 之外沒有 console error', errs.length === 0, errs.join(' | '));
        await page.close();

        // 有總數但第 1 頁不是整頁 (伺服器每頁上限改變)：不並行，依 nextLink 逐頁抓
        const reqs = [];
        const p2 = await browser.newPage();
        await p2.setViewport(1366, 768);
        await p2.setRouter(makeRouter(pagedApi(MIXED, { count: 8, onRequest: x => reqs.push(x) })));
        await p2.addInitScript(CLOCK_INIT);
        await p2.goto(server.url);
        await p2.evaluate(`document.getElementById('auto-play-check').checked = false; closeStartModal(); true`);
        await p2.waitFor(DONE, { timeout: 20000 });
        const n2 = await p2.evaluate(`stations.size`);
        check('分頁並行：第 1 頁不是整頁 1000 筆時不並行 (避免漏站)，逐頁抓完', n2 === 8 && reqs.length === 2 && !reqs.some(x => x.includes('%40iot.id%20asc')), `stations=${n2}, reqs=${reqs.length}`);
        await p2.close();
    }

    // ---------- 3. 整批過期警示 ----------
    {
        const page = await openPage(ALL_STALE);
        await page.waitFor(DONE);
        const b = await page.evaluate(`(() => { const el = document.getElementById('stale-banner'); const r = el.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return { display: getComputedStyle(el).display, pe: getComputedStyle(el).pointerEvents, text: el.textContent, hitIsMap: !!hit && !!hit.closest('#map') }; })()`);
        check('整批過期：顯示警示、不攔截地圖操作', b.display === 'block' && b.pe === 'none' && b.text.includes('未更新') && b.hitIsMap, JSON.stringify(b));
        const lv = await page.evaluate(`[...stations.values()].every(r => r.level === '異常')`);
        check('整批過期：全部歸「異常」', lv);
        const play = await page.evaluate(`(() => { document.getElementById('auto-play-check').checked = true; currentPlayIdx = -1; const seq = [];
            for (let i = 0; i < 3; i++) { autoPlayStep(); seq.push(selectedQuality); }
            const r = { seq, status: document.getElementById('play-status').textContent, markers: markersLayer.getLayers().length };
            selectedCity = '不存在市'; autoPlayStep(); r.empty = document.getElementById('play-status').textContent; selectedCity = '所有';
            document.getElementById('auto-play-check').checked = false; return r; })()`);
        check('資料全過期時輪播跳過 0 站等級、停在「異常」不留白；全部 0 站時暫停並說明', JSON.stringify(play.seq) === '["異常","異常","異常"]' && play.status.includes('其他等級 0 站') && play.markers === 2 && play.empty === '輪播暫停：不存在市沒有可顯示的測站', JSON.stringify(play));
        noErrors(page, '情境 B');
        await page.close();
    }

    // ---------- 3b. 環境部國家測站圖層 ----------
    {
        const raw = JSON.parse(await readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'moenv-aqx_p_432.json'), 'utf8'));
        const natDoc = timeMs => {
            const { stations } = normalize(raw);
            for (const s of stations) s.time = new Date(timeMs).toISOString();
            return { source: 'test', fetchedAt: new Date(NOW).toISOString(), latest: new Date(timeMs).toISOString(), count: stations.length, stations };
        };
        const NAT_FRESH = NOW - 30 * 60 * 1000;
        const NAT_EXPECTED = { 'moenv-13': '良好', 'moenv-6': '普通', 'moenv-58': '異常', 'moenv-47': '不良', 'moenv-63': '良好' };

        // 微型感測器正常 + 國家測站新鮮
        {
            const page = await openPage(MIXED, { national: nationalApi(natDoc(NAT_FRESH)) });
            await page.waitFor(DONE);
            const v = await page.evaluate(`({ layers: nationalLayer.getLayers().length, levels: Object.fromEntries(national.recs.map(r => [r.id, r.level])),
                info: document.getElementById('national-info').textContent, iot: stations.size, iotMarkers: markersLayer.getLayers().length,
                cities: [...document.getElementById('city-select').options].map(o => o.value),
                cards: [...document.querySelectorAll('.station-card')].some(c => c.textContent.includes('古亭')),
                chart: (() => { document.getElementById('show-chart-btn').click(); return Chart.getChart('station-chart').data.datasets[0].data.reduce((a, b) => a + b, 0); })() })`);
            check('國家測站：畫出 5 個黑框大圓，等級依 AQI 判定 (AQI 與 PM2.5 皆缺為異常)', v.layers === 5 && JSON.stringify(v.levels) === JSON.stringify(NAT_EXPECTED), JSON.stringify(v.levels));
            // AQI 與 PM2.5 分級不同時以 AQI 為準 (2026-12-22 大同站 PM2.5 7、AQI 53 普通卻畫綠色)
            const lv = await page.evaluate(`(() => { const t = Date.now(); const f = (aqi, val, time = t) => { const r = nationalLevel({ aqi, val, time }, t); return r.level + '/' + r.levelBasis; };
                return [f('53', 7), f('50', 7), f('100', 80), f('101', 7), f('150', 7), f('151', 7), f('320', 7), f(null, 40), f('', 7), f(null, null), f('53', 7, t - 4 * 3600000), f('-1', 7)]; })()`);
            check('國家測站等級：依 AQI 50／100／150 分界，無 AQI 退回 PM2.5，過期為異常',
                JSON.stringify(lv) === JSON.stringify(['普通/AQI', '良好/AQI', '普通/AQI', '不良/AQI', '不良/AQI', '危害/AQI', '危害/AQI',
                    '普通/PM2.5，無 AQI', '良好/PM2.5，無 AQI', '異常/PM2.5，無 AQI', '異常/AQI', '良好/PM2.5，無 AQI']), JSON.stringify(lv));
            // 定期重算也要依 AQI：AQI 53、PM2.5 5 的站重算後應為普通 (若退回 PM2.5 會變良好)
            const rc = await page.evaluate(`(() => { const r = national.recs.find(x => x.id === 'moenv-63'); const before = r.level; r.aqi = '53';
                recheckStaleness(); const out = { before, after: r.level, basis: r.levelBasis, fill: r.marker.options.fillColor }; r.aqi = '20'; recheckStaleness(); return out; })()`);
            check('國家測站定期重算依 AQI：AQI 53／PM2.5 5 由良好改為普通並重畫黃色', rc.before === '良好' && rc.after === '普通' && rc.basis === 'AQI' && rc.fill === '#ffc107', JSON.stringify(rc));
            const repos = await page.evaluate(`[
                nationalRepo({ hostname: 'githubde1017.github.io', pathname: '/git-air-quality-monitor/' }),
                nationalRepo({ hostname: 'githubde1017.github.io', pathname: '/git-air-quality-monitor/index.html' }),
                nationalRepo({ hostname: 'someone.github.io', pathname: '/my-fork/' }),
                nationalRepo({ hostname: 'my-org.github.io', pathname: '/' }),
                nationalRepo({ hostname: 'my-org.github.io', pathname: '/index.html' }),
                nationalRepo({ hostname: '127.0.0.1', pathname: '/' }),
                nationalRepo({ hostname: 'airq.example.tw', pathname: '/' })]`);
            check('國家測站資料網址依 GitHub Pages 網址推出 repo (改名、fork、組織根網址免改程式)，其他網域用預設',
                JSON.stringify(repos) === JSON.stringify(['githubde1017/git-air-quality-monitor', 'githubde1017/git-air-quality-monitor', 'someone/my-fork', 'my-org/my-org.github.io', 'my-org/my-org.github.io', 'taiwan-air-quality-map/taiwan-air-quality-map.github.io', 'taiwan-air-quality-map/taiwan-air-quality-map.github.io']), JSON.stringify(repos));
            check('國家測站：狀態列顯示站數與發布時間 (台灣時間)', v.info === '環境部國家測站：5 站，發布時間 2026/12/12 15:30', v.info);
            // 資料分支本身含重複站 (舊版工具產生)：網頁端也要去重
            const dd = await page.evaluate(`(async () => { const orig = window.fetch; const doc = ${JSON.stringify((() => { const d = natDoc(NAT_FRESH); d.stations = [...d.stations, ...d.stations]; return d; })())};
                window.fetch = async (u, o) => String(u).includes('moenv-stations.json') ? new Response(JSON.stringify(doc), { headers: { 'Content-Type': 'application/json' } }) : orig(u, o);
                await loadNational(); drawNational(); window.fetch = orig;
                return { recs: national.recs.length, layers: nationalLayer.getLayers().length, info: nationalSummary() }; })()`);
            check('國家測站：資料重複時網頁端去重，站數與圖層都是 5', dd.recs === 5 && dd.layers === 5 && dd.info.startsWith('環境部國家測站：5 站'), JSON.stringify(dd));
            check('國家測站不混入微型感測器的測站數、縣市下拉、清單與統計圖', v.iot === 8 && v.iotMarkers === 8 && !v.cities.includes('花蓮縣') && !v.cities.includes('臺南市') && !v.cards && v.chart === 8, JSON.stringify(v));

            // 篩選「異常」只影響微型感測器
            await page.evaluate(`(() => { const s = document.getElementById('quality-select'); s.value = '異常'; s.dispatchEvent(new Event('change')); })()`);
            const f = await page.evaluate(`({ iot: markersLayer.getLayers().length, nat: nationalLayer.getLayers().length })`);
            check('品質篩選不隱藏國家測站', f.iot === 3 && f.nat === 5, JSON.stringify(f));

            // 開關
            const t = await page.evaluate(`(() => { const c = document.getElementById('national-check'); c.checked = false; c.dispatchEvent(new Event('change'));
                const off = nationalLayer.getLayers().length; c.checked = true; c.dispatchEvent(new Event('change')); return { off, on: nationalLayer.getLayers().length }; })()`);
            check('「顯示環境部國家測站」開關可隱藏與恢復圖層', t.off === 0 && t.on === 5, JSON.stringify(t));

            // XSS 與彈窗
            await page.evaluate(`national.recs.find(r => r.id === 'moenv-63').marker.openPopup(); true`);
            await new Promise(r => setTimeout(r, 600));
            const x = await page.evaluate(`({ xss: window.__xss, imgs: document.querySelectorAll('.leaflet-popup-content img').length, text: document.querySelector('.leaflet-popup-content')?.textContent || '' })`);
            check('國家測站彈窗：名稱含 <img onerror> 以純文字顯示，並標示來源與 AQI', x.xss === undefined && x.imgs === 0 && x.text.includes('<img src=z') && x.text.includes('環境部國家測站') && x.text.includes('AQI: 20（良好）') && x.text.includes('等級: 良好（依 AQI）') && !x.text.includes('主要污染物'), JSON.stringify(x));
            await page.evaluate(`national.recs.find(r => r.id === 'moenv-6').marker.openPopup(); true`);
            await new Promise(r => setTimeout(r, 600));
            const pol = await page.evaluate(`document.querySelector('.leaflet-popup-content')?.textContent || ''`);
            check('國家測站彈窗：有主要污染物時顯示', pol.includes('主要污染物: 細懸浮微粒') && pol.includes('等級: 普通（依 AQI）'), pol);

            // 定位後的附近空品摘要 (假定位：不呼叫瀏覽器 geolocation)
            const near = await page.evaluate(`(async () => {
                map.closePopup(); map.locate = () => map;
                document.getElementById('auto-play-check').checked = true; selectedQuality = '不良'; document.getElementById('quality-select').value = '不良';   // 模擬輪播進行中，且先前選了別的縣市
                selectedCity = '桃園市'; document.getElementById('city-select').value = '桃園市'; applyFilters(false);
                const btn = document.getElementById('locate-btn'); btn.click(); btn.click(); btn.click();
                const listeners = [(map._events.locationfound || []).length, (map._events.locationerror || []).length];
                map.fire('locationfound', { latlng: L.latLng(24.015, 121.015) });
                await new Promise(r => setTimeout(r, 300));
                const text = document.querySelector('.leaflet-popup-content')?.textContent || '';
                const after = [(map._events.locationfound || []).length, (map._events.locationerror || []).length];
                return { listeners, after, text, xss: window.__xss, imgs: document.querySelectorAll('.leaflet-popup-content img').length,
                    play: document.getElementById('auto-play-check').checked, q: selectedQuality, qs: document.getElementById('quality-select').value, onMap: stations.get(1).onMap,
                    city: selectedCity, cs: document.getElementById('city-select').value };
            })()`);
            check('定位後暫停輪播、品質篩選改回「所有」，附近測站顯示在地圖上', near.play === false && near.q === '所有' && near.qs === '所有' && near.onMap === true, JSON.stringify({ play: near.play, q: near.q, qs: near.qs, onMap: near.onMap }));
            check('定位後縣市篩選改回「所有」（先前選了別的縣市也看得到附近測站）', near.city === '所有' && near.cs === '所有' && near.onMap === true, JSON.stringify({ city: near.city, cs: near.cs, onMap: near.onMap }));
            check('定位：重複點擊不累積監聽，成功後兩種監聽都清掉', JSON.stringify(near.listeners) === '[1,1]' && JSON.stringify(near.after) === '[0,0]', JSON.stringify([near.listeners, near.after]));
            check('定位後彈出附近空品：2 公里內非異常微型感測器中位數 (排除過期) 與最近國家測站',
                near.text.includes('你附近的空氣') && near.text.includes('2 公里內微型感測器 2 站，PM2.5 中位數 30（良好）')
                && near.text.includes('最近國家測站：<img src=z') && near.text.includes('AQI 20，良好') && near.xss === undefined && near.imgs === 0, near.text);

            // 微型感測器彈窗：10 公里內有國家測站時列出對照
            const cmp = await page.evaluate(`(async () => {
                map.closePopup();
                const qs = document.getElementById('quality-select'); qs.value = '所有'; qs.dispatchEvent(new Event('change'));   // 前面的測試留下「異常」篩選
                const iot = stations.get(1); const nat = national.recs.find(r => r.id === 'moenv-13');
                const orig = [nat.lat, nat.lng]; nat.lat = iot.lat + 0.01; nat.lng = iot.lng;
                iot.marker.openPopup(); await new Promise(r => setTimeout(r, 300));
                const withNat = document.querySelector('.leaflet-popup-content')?.textContent || '';
                map.closePopup(); [nat.lat, nat.lng] = orig;
                iot.marker.openPopup(); await new Promise(r => setTimeout(r, 300));
                const without = document.querySelector('.leaflet-popup-content')?.textContent || '';
                map.closePopup(); return { withNat, without };
            })()`);
            check('微型感測器彈窗：10 公里內有國家測站時顯示對照 PM2.5，太遠則不顯示',
                cmp.withNat.includes('對照國家測站: 古亭（1.1 公里）PM2.5 12') && !cmp.without.includes('對照國家測站'), JSON.stringify(cmp));

            // 疊放順序：國家測站與微型感測器同座標，微型 marker 之後重新加入 (模擬輪播)，點擊仍要命中國家測站
            const pt = await page.evaluate(`(async () => {
                map.closePopup();
                document.getElementById('chart-floating-window').style.display = 'none';   // 前面開過的統計圖會擋住地圖
                const nat = national.recs.find(r => r.id === 'moenv-13'); const iot = stations.get(1);
                nat.marker.setLatLng([iot.lat, iot.lng]);
                map.setView([iot.lat, iot.lng], 13, { animate: false });
                // 微型 marker 先移除再加回 (如同輪播換等級)，排到圖層最後；不運鏡，避免地圖移動
                selectedQuality = '異常'; applyFilters(false); selectedQuality = '所有'; applyFilters(false);
                await new Promise(r => setTimeout(r, 600));
                const p = map.latLngToContainerPoint([iot.lat, iot.lng]); const box = map.getContainer().getBoundingClientRect();
                const x = box.left + p.x, y = box.top + p.y; const el = document.elementFromPoint(x, y);
                return { x, y, topPane: el.closest('.leaflet-pane')?.className || el.tagName, iotOnMap: iot.onMap };
            })()`);
            for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
                await page.send('Input.dispatchMouseEvent', { type, x: pt.x, y: pt.y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 });
            }
            await new Promise(r => setTimeout(r, 500));
            const hit = { ...pt, popup: await page.evaluate(`document.querySelector('.leaflet-popup-content')?.textContent || ''`) };
            check('國家測站疊在微型感測器之上：同座標點擊開出國家測站彈窗', hit.popup.includes('古亭（環境部國家測站）') && /leaflet-national-pane/.test(hit.topPane) && hit.iotOnMap, JSON.stringify(hit));

            // 同步後重用 marker：開著的國家測站彈窗不會被關掉
            const keep = await page.evaluate(`(async () => {
                const before = L.stamp(national.recs.find(r => r.id === 'moenv-13').marker);
                document.getElementById('refresh-now-btn').click();
                await new Promise(r => setTimeout(r, 300));
                while (syncPromise) await new Promise(r => setTimeout(r, 50));
                return { same: before === L.stamp(national.recs.find(r => r.id === 'moenv-13').marker),
                         open: national.recs.find(r => r.id === 'moenv-13').marker.isPopupOpen(), layers: nationalLayer.getLayers().length };
            })()`);
            check('重新同步時重用國家測站 marker，已開啟的彈窗維持開啟', keep.same && keep.open && keep.layers === 5, JSON.stringify(keep));

            // 3 小時後重算：國家測站過期
            const re = await page.evaluate(`(() => { __setNow(${NOW} + 3 * 3600 * 1000); recheckStaleness();
                return { all: national.recs.every(r => r.level === '異常'), info: document.getElementById('national-info').textContent }; })()`);
            check('國家測站超過 3 小時：重算後全部歸「異常」並標示已過期', re.all && re.info.includes('（已過期）'), JSON.stringify(re));
            await page.evaluate(`__setNow(${NOW}); true`);
            noErrors(page, '國家測站');
            await page.close();
        }

        // 微型感測器整批過期 + 國家測站新鮮：警示指向國家測站
        {
            const page = await openPage(ALL_STALE, { national: nationalApi(natDoc(NAT_FRESH)) });
            await page.waitFor(DONE);
            const b = await page.evaluate(`({ display: getComputedStyle(document.getElementById('stale-banner')).display, text: document.getElementById('stale-banner').textContent })`);
            check('微型感測器過期但國家測站新鮮：警示說明改看黑框大圓的國家測站', b.display === 'block' && b.text.includes('微型感測器已逾 2 小時未更新') && b.text.includes('環境部國家測站（2026/12/12 15:30 發布）'), JSON.stringify(b));
            noErrors(page, '國家測站補位');
            await page.close();
        }

        // 國家測站資料不存在 (404)：微型感測器照常，狀態列說明
        {
            const page = await openPage(ALL_STALE, { national: nationalApi(null, { status: 404 }) });
            await page.waitFor(DONE);
            const v = await page.evaluate(`({ info: document.getElementById('national-info').textContent, banner: document.getElementById('stale-banner').textContent, iot: stations.size, nat: nationalLayer.getLayers().length })`);
            check('國家測站 404：微型感測器照常同步，狀態列顯示「暫時無法取得」，警示維持原文', v.info === '環境部國家測站：暫時無法取得' && v.iot === 2 && v.nat === 0 && v.banner.includes('資料源已逾'), JSON.stringify(v));
            const errs = page.errors.filter(e => !/status of 404/.test(e));
            check('國家測站 404：除了 404 本身沒有其他 console error', errs.length === 0, errs.join(' | '));
            await page.close();
        }

        // 國家測站本次失敗：沿用上次資料
        {
            let status = 200;
            const handler = u => nationalApi(natDoc(NAT_FRESH), { status })(u);
            const page = await openPage(MIXED, { national: handler });
            await page.waitFor(DONE);
            status = 503;
            await page.evaluate(`document.getElementById('refresh-now-btn').click(); true`);
            await new Promise(r => setTimeout(r, 300));
            await page.waitFor(DONE, { timeout: 30000 });
            const v = await page.evaluate(`({ info: document.getElementById('national-info').textContent, nat: nationalLayer.getLayers().length })`);
            check('國家測站本次更新失敗：保留上次 5 站並註明沿用', v.nat === 5 && v.info.includes('本次更新失敗，沿用上次資料'), JSON.stringify(v));
            await page.close();
        }

        // 微型感測器 API 一直 500 (2026-12-17 起的實況)：有國家測站時改顯示說明；兩邊都沒有時維持紅字
        for (const natOk of [true, false]) {
            const page = await browser.newPage();
            await page.setViewport(1366, 768);
            await page.setRouter(makeRouter(() => ({ status: 500, body: 'error' }), natOk ? nationalApi(natDoc(NAT_FRESH)) : nationalApi(null, { status: 404 })));
            await page.addInitScript(CLOCK_INIT);
            await page.goto(server.url);
            await page.evaluate(`document.getElementById('auto-play-check').checked = false; closeStartModal(); true`);
            await page.waitFor(`syncPromise === null && /資料源無回應|同步中斷/.test(document.getElementById('station-status-summary').textContent)`, { timeout: 40000 });
            const v = await page.evaluate(`({ log: document.getElementById('station-status-summary').textContent, nat: nationalLayer.getLayers().length, iot: stations.size, next: nextSyncAt !== null })`);
            if (natOk) check('微型感測器 API 500、國家測站正常：狀態列說明改看國家測站，地圖仍有 5 站，照常排下次同步',
                v.log === '⚠️ 微型感測器資料源無回應（API 回應異常 (HTTP 500)），目前顯示環境部國家測站 5 站' && v.nat === 5 && v.iot === 0 && v.next, JSON.stringify(v));
            else check('微型感測器 API 500、國家測站也沒有：維持「同步中斷」紅字', v.log === '❌ 同步中斷: API 回應異常 (HTTP 500)' && v.nat === 0 && v.next, JSON.stringify(v));
            await page.close();
        }
    }

    // ---------- 4. 重複按更新只有一條抓取 ----------
    {
        let count = 0;
        const page = await openPage(MIXED, { delay: 400, onRequest: () => count++ });
        await page.evaluate(`document.getElementById('refresh-now-btn').click(); document.getElementById('refresh-now-btn').click(); true`);
        await page.waitFor(DONE, { timeout: 20000 });
        check('初次同步中連按兩次更新：只抓一輪 (2 頁 = 2 次請求)', count === 2, `requests=${count}`);
        count = 0;
        await page.evaluate(`['a','b','c'].forEach(() => document.getElementById('refresh-now-btn').click()); true`);
        await new Promise(r => setTimeout(r, 500));
        await page.evaluate(`document.getElementById('refresh-now-btn').click(); true`);
        await page.waitFor(DONE, { timeout: 20000 });
        const n = await page.evaluate(`stations.size`);
        check('手動更新連按 4 次：只抓一輪，測站數不重複', count === 2 && n === 8, `requests=${count}, stations=${n}`);
        noErrors(page, '重複更新');
        await page.close();
    }

    // ---------- 4b. iPhone 回報 (2026-12-23)：同步途中的進度、定位被拒、自動更新不動視角 ----------
    {
        const page = await openPage(MIXED, { delay: 1500 });
        await page.waitFor(`national.ok !== null`, { timeout: 10000, interval: 50 });
        const pre = await page.evaluate(`({ n: stations.size, fresh: document.getElementById('data-freshness').textContent })`);
        check('第一輪第 1 頁還沒回來 (國家測站先回來)：顯示「同步中…」而不是「無」', pre.n === 0 && pre.fresh === '資料最新時間：同步中…', JSON.stringify(pre));
        await page.waitFor(`stations.size === 4`, { timeout: 10000, interval: 50 });
        const mid = await page.evaluate(`({ syncing: !!syncPromise, fresh: document.getElementById('data-freshness').textContent, next: document.getElementById('next-sync').textContent })`);
        check('同步途中：第 1 頁抓完就顯示資料最新時間與已取得筆數 (不再整輪都顯示「無」)',
            mid.syncing && mid.fresh === '資料最新時間：2026/12/12 15:59（台灣時間）' && mid.next === '下次自動更新：同步中…（已取得 4 筆）', JSON.stringify(mid));
        await page.waitFor(DONE, { timeout: 20000 });
        const end = await page.evaluate(`document.getElementById('next-sync').textContent`);
        check('同步完成後「下次自動更新」改顯示時間，不再帶進度', end.startsWith('下次自動更新：') && !end.includes('同步中') && !end.includes('已取得'), end);

        // 模擬 iPhone Safari 拒絕定位：走真的 Leaflet map.locate，瀏覽器 geolocation 回傳 code 1
        const VIEW = `({ lat: +map.getCenter().lat.toFixed(3), lng: +map.getCenter().lng.toFixed(3), zoom: map.getZoom() })`;
        const d = await page.evaluate(`(async () => {
            const sleep = ms => new Promise(r => setTimeout(r, ms));
            const geo = { calls: 0, code: 1 };
            const fail = (ok, err) => { geo.calls++; setTimeout(() => err({ code: geo.code, message: geo.code === 1 ? 'User denied Geolocation' : 'Timeout expired' }), 50); return 1; };
            Object.defineProperty(navigator.geolocation, 'getCurrentPosition', { value: fail, configurable: true });
            Object.defineProperty(navigator.geolocation, 'watchPosition', { value: fail, configurable: true });
            const logs = []; const origLog = addLog; addLog = (m, ...a) => { logs.push(m); origLog(m, ...a); };
            const btn = document.getElementById('locate-btn');
            const state = () => ({ ...${VIEW}, btn: btn.textContent, searching: btn.classList.contains('searching'), play: document.getElementById('auto-play-check').checked,
                status: document.getElementById('play-status').textContent, calls: geo.calls, locLogs: logs.filter(m => m.includes('定位')).length });

            document.getElementById('auto-play-check').checked = true;          // 手機預設輪播開著
            map.setView([24.99, 121.3], 12, { animate: false });                // 輪播運鏡到桃園附近
            btn.click(); await sleep(400);
            const denied = { ...state(), summary: document.getElementById('station-status-summary').textContent };
            await sleep(5600);                                                   // 超過一輪輪播 (5 秒)
            autoPlayStep();
            const later = state();
            map.setView([25.03, 121.56], 13, { animate: false });               // 使用者自己移到台北，再等自動更新
            nextSyncAt = Date.now() - 1; const ran = autoSyncTick();            // 到時間的自動更新
            while (syncPromise) await sleep(50);
            const synced = { ...state(), ran, summary: document.getElementById('station-status-summary').textContent };
            map.setView([23.6, 121.0], 7, { animate: false });
            btn.click(); await sleep(400);                                       // 按鈕恢復後可再按
            const again = state();
            // 其他失敗 (逾時)：地圖留在原處，不回台灣全圖
            await sleep(2100); geo.code = 3; map.setView([25.03, 121.56], 13, { animate: false });
            btn.click(); await sleep(400);
            const timeout = state();
            addLog = origLog;
            return { denied, later, synced, again, timeout, listeners: [(map._events.locationfound || []).length, (map._events.locationerror || []).length] };
        })()`);
        const atDefault = s => s.lat === 23.6 && s.lng === 121 && s.zoom === 7;
        check('定位被拒：地圖回到預設的台灣全圖、輪播暫停、按鈕顯示未授權且不在定位中',
            atDefault(d.denied) && d.denied.play === false && d.denied.status === '輪播暫停' && d.denied.btn === '🚫 未授權' && !d.denied.searching, JSON.stringify(d.denied));
        check('定位被拒：只提示一次，說明怎麼開啟權限', d.denied.locLogs === 1 && d.denied.summary.includes('未取得定位權限') && d.denied.summary.includes('允許瀏覽器取得位置'), JSON.stringify(d.denied));
        check('定位被拒：不重試 (5 秒後仍只呼叫一次定位)，地圖不再移動，按鈕恢復「📍 定位」',
            d.later.calls === 1 && atDefault(d.later) && d.later.btn === '📍 定位' && d.later.locLogs === 1, JSON.stringify(d.later));
        check('自動更新：同步完成後不重設地圖視角 (使用者移到台北後仍在台北)', d.synced.ran === true && d.synced.lat === 25.03 && d.synced.lng === 121.56 && d.synced.zoom === 13, JSON.stringify(d.synced));
        check('定位被拒的說明在 30 秒內不被同步進度蓋掉 (同步訊息接在下面)', d.synced.summary.includes('未取得定位權限') && d.synced.summary.includes('全台同步完成'), d.synced.summary);
        check('定位被拒後按鈕可再按：再按一次才再請求一次、提示一次', d.again.calls === 2 && d.again.locLogs === 2 && d.again.btn === '🚫 未授權', JSON.stringify(d.again));
        check('定位逾時：換高精度再試一次仍逾時，地圖留在原處 (不跳回台灣全圖)，按鈕顯示失敗', d.timeout.lat === 25.03 && d.timeout.lng === 121.56 && d.timeout.zoom === 13 && d.timeout.btn === '❌ 失敗' && d.timeout.calls === 4, JSON.stringify(d.timeout));
        check('定位失敗後兩種監聽都清掉', JSON.stringify(d.listeners) === '[0,0]', JSON.stringify(d.listeners));

        // 使用者操作地圖時暫停輪播
        const u = await page.evaluate(`(() => { const c = document.getElementById('auto-play-check'); c.checked = true;
            map.getContainer().dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
            return { play: c.checked, status: document.getElementById('play-status').textContent, summary: document.getElementById('station-status-summary').textContent }; })()`);
        check('使用者按住或拖曳地圖：輪播暫停，狀態列說明', u.play === false && u.status === '輪播暫停' && u.summary.includes('已暫停輪播'), JSON.stringify(u));
        noErrors(page, 'iPhone 定位與進度');
        await page.close();
    }

    // 第一輪同步：先回來的頁剛好全是過期站，途中不誤報「資料源已逾 2 小時未更新」
    {
        const pages = [
            { skip: 0, json: { value: [item(1, '舊1', '台北市', 10, STALE), item(2, '舊2', '台北市', 20, STALE)], '@iot.nextLink': `${API}?$top=1000&$skip=1000` } },
            { skip: 1000, json: { value: [item(3, '新', '台北市', 30, FRESH)] } }
        ];
        const page = await openPage(pages, { delay: 1500 });
        await page.waitFor(`stations.size === 2`, { timeout: 10000, interval: 50 });
        const mid = await page.evaluate(`({ syncing: !!syncPromise, banner: getComputedStyle(document.getElementById('stale-banner')).display, fresh: document.getElementById('data-freshness').textContent })`);
        await page.waitFor(DONE, { timeout: 20000 });
        const end = await page.evaluate(`getComputedStyle(document.getElementById('stale-banner')).display`);
        check('同步途中先回來的頁全過期：不顯示過期警示，整輪有新資料後也不顯示', mid.syncing && mid.banner === 'none' && mid.fresh.includes('13:00') && end === 'none', JSON.stringify({ mid, end }));
        noErrors(page, '同步途中過期警示');
        await page.close();
    }

    // ---------- 5. 圖表 0 筆 ----------
    {
        const page = await openPage(MIXED, { delay: 1500 });
        await page.evaluate(`document.getElementById('show-chart-btn').click(); true`);
        const t0 = await page.evaluate(`Chart.getChart('station-chart')?.options.scales.y.type`);
        check('尚無資料時開圖表：不報錯，改用線性軸', t0 === 'linear' && page.errors.length === 0, `type=${t0}`);
        await page.waitFor(DONE, { timeout: 20000 });
        await page.evaluate(`document.getElementById('show-chart-btn').click(); true`);
        const t1 = await page.evaluate(`Chart.getChart('station-chart').options.scales.y.type`);
        check('各等級皆 >0 時維持對數軸', t1 === 'logarithmic', `type=${t1}`);
        await page.evaluate(`(() => { const s = document.getElementById('city-select'); s.value = '台北市'; s.dispatchEvent(new Event('change')); })()`);
        const t2 = await page.evaluate(`({ type: Chart.getChart('station-chart').options.scales.y.type, data: Chart.getChart('station-chart').data.datasets[0].data })`);
        check('縣市篩選後有等級 0 筆：改線性軸且不報錯', t2.type === 'linear' && JSON.stringify(t2.data) === '[1,1,0,0,0]', JSON.stringify(t2));
        noErrors(page, '圖表');
        await page.close();
    }

    // ---------- 6. 跨年、節日、節氣 (時鐘模擬) ----------
    {
        const page = await openPage(MIXED, { closeModal: false });
        const at = async iso => page.evaluate(`(() => { __setNow(Date.parse(${JSON.stringify(iso)})); updateClocks();
            return { lunar: document.getElementById('lunar-info').textContent, cd: document.getElementById('countdown-timer').textContent,
                     greet: document.getElementById('dynamic-greeting').textContent }; })()`);
        // 取樣點提早 0.5 秒：剛好落在整分時，__setNow 到 updateClocks 之間幾毫秒就會變成「0分 59秒」(CI 2026-12-27 偶發失敗)
        let r = await at('2026-12-31T23:58:59.500+08:00');
        check('2026-12-31 23:59：倒數指向 2027 且剩 1 分鐘', r.cd.includes('距離 2027') && r.cd.includes('0天 0時 1分 0秒'), r.cd);
        check('2026-12-31 23:59：無節日顯示「2026 穩定巡檢中」', r.lunar.includes('2026 穩定巡檢中'), r.lunar);
        r = await at('2027-01-01T00:00:00+08:00');
        check('2027-01-01 00:00：倒數改指向 2028', r.cd.includes('距離 2028') && r.cd.includes('365天'), r.cd);
        check('2027-01-01 00:00：側欄與開場文字顯示元旦', r.lunar.includes('元旦（開國紀念日）') && r.greet === '元旦（開國紀念日）', `${r.lunar} / ${r.greet}`);
        const cases = [
            ['2026-04-04T09:00:00+08:00', '兒童節'], ['2026-04-05T09:00:00+08:00', '清明節（民族掃墓節）'],
            ['2026-07-23T09:00:00+08:00', '大暑'], ['2026-09-23T09:00:00+08:00', '秋分'], ['2026-12-22T09:00:00+08:00', '冬至'],
            ['2026-09-28T09:00:00+08:00', '教師節'], ['2026-10-25T09:00:00+08:00', '臺灣光復節'],
            ['2027-02-05T09:00:00+08:00', '農曆除夕'], ['2027-02-19T09:00:00+08:00', '雨水'], ['2027-06-09T09:00:00+08:00', '端午節'],
            ['2027-09-15T09:00:00+08:00', '中秋節'], ['2027-12-31T09:00:00+08:00', '元旦補假']
        ];
        const bad = [];
        for (const [iso, want] of cases) { const v = await at(iso); if (!v.lunar.endsWith(`| ${want}`)) bad.push(`${iso}→${v.lunar}`); }
        check(`2026／2027 節日與節氣抽查 ${cases.length} 天`, bad.length === 0, bad.join('; '));
        r = await at('2028-02-01T09:00:00+08:00');
        check('2028（無資料年份）：只顯示農曆與「2028 穩定巡檢中」', /^農曆 \S+ \| 2028 穩定巡檢中$/.test(r.lunar) && r.cd.includes('距離 2029'), r.lunar);
        r = await at('2028-02-04T18:00:00+08:00');
        check('2028（無放假資料）仍以演算法顯示節氣：2/4 立春', r.lunar.endsWith('| 立春'), r.lunar);

        // 節氣演算法 vs 中央氣象署官方表：逐筆比對日期與時刻
        const cwa = JSON.parse(await readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'cwa-solar-terms.json'), 'utf8'));
        const cmp = await page.evaluate(`(() => { const ref = ${JSON.stringify(cwa.terms)}; const rows = [];
            for (const [y, list] of Object.entries(ref)) { const calc = SolarTerms.forYear(+y);
                for (const e of list.split(',')) { const [name, md, hm] = e.split(' '); const [mo, d] = md.split('/').map(Number); const [h, mi] = hm.split(':').map(Number);
                    const c = calc.find(t => t.name === name);
                    rows.push({ y, name, dateOk: c.month === mo && c.day === d, errMin: (c.ms - Date.UTC(+y, mo - 1, d, h - 8, mi)) / 60000 }); } }
            return rows; })()`);
        const main = cmp.filter(x => x.y !== '2028');
        const dateOk = main.filter(x => x.dateOk).length;
        const maxErr = Math.max(...cmp.map(x => Math.abs(x.errMin)));
        check(`節氣演算法 vs 氣象署 2026、2027：日期 ${dateOk}/48 全對`, dateOk === 48 && main.length === 48, cmp.filter(x => !x.dateOk).map(x => x.y + x.name).join(','));
        check(`節氣演算法 vs 氣象署 (含 2028 年初 4 筆)：時刻誤差 ≤ 1 分鐘 (最大 ${maxErr.toFixed(2)} 分)`, maxErr <= 1 && cmp.every(x => x.dateOk), `max=${maxErr.toFixed(3)} min`);

        // 農曆：中央氣象署 2026、2027 日曆資料表的每月初一 (25 個) 都要顯示「X月1日」，前一天為 29 或 30 日
        const starts = { 2026: ['1-19', '2-17', '3-19', '4-17', '5-17', '6-15', '7-14', '8-13', '9-11', '10-10', '11-9', '12-9'],
                         2027: ['1-8', '2-6', '3-8', '4-7', '5-6', '6-5', '7-4', '8-2', '9-1', '9-30', '10-29', '11-28', '12-28'] };
        const lunarBad = await page.evaluate(`(() => { const s = ${JSON.stringify(starts)}; const bad = [];
            for (const [y, list] of Object.entries(s)) for (const md of list) { const [m, d] = md.split('-').map(Number);
                const ms = twMidnight(+y, m, d) + 12 * 3600000; const a = formatLunar(new Date(ms)), b = formatLunar(new Date(ms - 86400000));
                if (!/月1日$/.test(a) || !/(29|30)日$/.test(b)) bad.push(y + '-' + md + ':' + b + '→' + a); }
            const extra = [formatLunar(new Date(Date.parse('2027-02-20T12:00:00+08:00'))), formatLunar(new Date(Date.parse('2027-03-07T12:00:00+08:00')))];
            if (extra[0] !== '正月15日' || extra[1] !== '正月30日') bad.push('extra:' + extra.join(','));
            return bad; })()`);
        check('農曆與氣象署一致：2026、2027 共 25 個月初一，含 2027 正月校正 (元宵 2/20、正月三十 3/7)', lunarBad.length === 0, lunarBad.join('; '));

        noErrors(page, '時鐘');
        await page.close();

        // 海外時區：同一瞬間，結果必須與台灣時區完全相同
        const instants = ['2026-12-31T23:59:30+08:00', '2027-01-01T00:00:10+08:00', '2026-04-05T00:30:00+08:00', '2027-02-05T23:30:00+08:00'];
        const snap = async tz => {
            const p = await openPage(MIXED, { closeModal: false, timezone: tz });
            const out = [];
            // 取樣點加 0.5 秒：剛好落在整分整秒時，__setNow 到 updateClocks 之間幾毫秒就會讓倒數跨過分鐘界線 (CI 曾因此 30 分 vs 29 分偶發失敗)
            for (const iso of instants) out.push(await p.evaluate(`(() => { __setNow(Date.parse(${JSON.stringify(iso)}) + 500); updateClocks();
                return [document.getElementById('side-time').textContent, document.getElementById('lunar-info').textContent,
                        document.getElementById('countdown-timer').textContent.replace(/\\d+秒/, ''), document.getElementById('dynamic-greeting').textContent].join(' / '); })()`));
            const tzNow = await p.evaluate(`Intl.DateTimeFormat().resolvedOptions().timeZone`);
            await p.close();
            return { tzNow, out };
        };
        const base = await snap('Asia/Taipei');
        for (const tz of ['America/Los_Angeles', 'Asia/Tokyo']) {
            const r = await snap(tz);
            check(`時區 ${tz}：時鐘、節日、倒數與台灣時區結果相同`, r.tzNow === tz && JSON.stringify(r.out) === JSON.stringify(base.out), JSON.stringify(r.out.map((v, i) => v === base.out[i] ? 'same' : v)));
        }
        check('台灣時區基準：4/5 00:30 為清明節、12/31 23:59 倒數 2027', base.out[2].includes('清明節') && base.out[0].startsWith('23:59:3') && base.out[0].includes('距離 2027'), base.out.join(' || '));
    }

    // ---------- 6b. 跨年倒數與煙火 (時鐘模擬) ----------
    {
        const page = await openPage(MIXED);   // 已關閉開場視窗、進入地圖
        const at = async iso => page.evaluate(`(() => { __setNow(Date.parse(${JSON.stringify(iso)})); updateClocks();
            const m = document.getElementById('modal');
            return { show: m.style.display !== 'none', cls: m.classList.contains('new-year'), brand: m.querySelector('.brand-text').textContent,
                     greet: document.getElementById('dynamic-greeting').textContent, close: m.querySelector('.close-btn').textContent,
                     fw: fireworks.timer !== null && fireworks.rafId !== null, tick: newYear.timer !== null }; })()`);
        const seq = [];
        for (const iso of ['2026-12-31T23:59:49.500+08:00', '2026-12-31T23:59:50+08:00', '2026-12-31T23:59:55.200+08:00', '2026-12-31T23:59:59.900+08:00']) seq.push(await at(iso));
        check('跨年前 10 秒才出現全螢幕倒數 (10…1)，倒數時尚未放煙火',
            !seq[0].show && seq[1].show && seq[1].cls && seq[1].greet === '10' && seq[1].brand === '跨年倒數 2027' && seq[2].greet === '5' && seq[3].greet === '1' && !seq[3].fw && seq[3].tick && seq[1].close === '回到地圖 ×',
            JSON.stringify(seq.map(s => [s.show, s.greet, s.fw])));
        const zero = await at('2027-01-01T00:00:00+08:00');
        await new Promise(r => setTimeout(r, 800));
        const n = await page.evaluate(`fireworks.particles.length`);
        check('00:00 顯示「2027 新年快樂」並開始放煙火', zero.show && zero.greet === '2027 新年快樂' && zero.fw && n > 0, JSON.stringify({ ...zero, particles: n }));
        const end = await at('2027-01-01T00:03:00.500+08:00');
        check('慶祝 3 分鐘後自動回到地圖、煙火與計時器停止、文字還原', !end.show && !end.cls && !end.fw && !end.tick && end.brand === 'TWIoT PM2.5' && end.close === '進入監控系統 ×', JSON.stringify(end));

        // 使用者在倒數中關掉：當年不再開啟
        await at('2027-12-31T23:59:52+08:00');
        await page.evaluate(`document.querySelector('.close-btn').click(); true`);
        const after = [await at('2027-12-31T23:59:58+08:00'), await at('2028-01-01T00:00:01+08:00')];
        check('倒數中按「回到地圖」：當次不再開啟，也不放煙火', after.every(a => !a.show && !a.fw && !a.tick), JSON.stringify(after));
        // 隔年仍會正常倒數
        const next = await at('2028-12-31T23:59:55+08:00');
        check('隔年 (2028→2029) 照常倒數', next.show && next.brand === '跨年倒數 2029' && next.greet === '5', JSON.stringify(next));
        await at('2029-01-01T00:10:00+08:00');

        // 平常日不會出現
        const normal = await at('2026-12-16T21:00:00+08:00');
        check('非跨年時段不顯示倒數畫面', !normal.show && !normal.tick, JSON.stringify(normal));
        noErrors(page, '跨年');
        await page.close();

        // 開場視窗還開著跨過午夜：不另外啟動，開場畫面顯示元旦
        const p2 = await openPage(MIXED, { closeModal: false });
        const r = await p2.evaluate(`(() => { __setNow(Date.parse('2026-12-31T23:59:55+08:00')); updateClocks(); const a = newYear.active;
            __setNow(Date.parse('2027-01-01T00:00:01+08:00')); updateClocks();
            return { a, b: newYear.active, greet: document.getElementById('dynamic-greeting').textContent, brand: document.querySelector('.brand-text').textContent }; })()`);
        check('開場視窗還開著時不啟動跨年倒數，維持開場畫面 (00:00 顯示元旦)', !r.a && !r.b && r.greet === '元旦（開國紀念日）' && r.brand === 'TWIoT PM2.5', JSON.stringify(r));
        // 00:00 之後才關掉開場視窗：不會再跳出第二次慶祝；倒數中關掉開場視窗則照常進入倒數
        const late = await p2.evaluate(`(() => { __setNow(Date.parse('2027-01-01T00:01:00+08:00')); updateClocks(); closeStartModal();
            const r = []; for (const iso of ['2027-01-01T00:01:01+08:00', '2027-01-01T00:02:30+08:00']) { __setNow(Date.parse(iso)); updateClocks();
                r.push({ show: document.getElementById('modal').style.display !== 'none', active: newYear.active }); }
            return r; })()`);
        check('00:00 後才進站並關掉開場視窗：不再跳出第二次慶祝', late.every(x => !x.show && !x.active), JSON.stringify(late));
        // 回到倒數前：開場視窗重新打開後，在倒數階段關掉 → 進入倒數；開場煙火殘影會被清掉
        const early = await p2.evaluate(`(() => { document.getElementById('modal').style.display = 'flex'; initFireworks();
            __setNow(Date.parse('2027-12-31T23:59:30+08:00')); updateClocks();
            const c = document.getElementById('fireworks-canvas'); const ctx = c.getContext('2d'); ctx.fillStyle = '#f00'; ctx.fillRect(0, 0, c.width, c.height);
            closeStartModal(); __setNow(Date.parse('2027-12-31T23:59:55+08:00')); updateClocks();
            const px = ctx.getImageData(Math.floor(c.width / 2), Math.floor(c.height / 2), 1, 1).data;
            return { active: newYear.active, greet: document.getElementById('dynamic-greeting').textContent, red: px[0], alpha: px[3] }; })()`);
        check('倒數前關掉開場視窗：照常倒數，且 canvas 上的開場煙火殘影被清掉', early.active && early.greet === '5' && early.alpha === 0, JSON.stringify(early));
        await p2.evaluate(`__setNow(Date.parse('2028-01-01T00:10:00+08:00')); updateClocks(); true`);

        // 桌機與手機：倒數數字與「新年快樂」的字本身 (以 Range 量測，含放大動畫的 1.05 倍) 都在畫面內
        await p2.evaluate(`closeStartModal(); true`);
        const fit = [];
        for (const [w, h, mobile] of [[1366, 768, false], [375, 812, true], [320, 640, true], [812, 300, true]]) {
            await p2.setViewport(w, h, mobile);
            await new Promise(r2 => setTimeout(r2, 300));
            for (const iso of ['2027-12-31T23:59:51+08:00', '2028-01-01T00:00:00+08:00']) {
                fit.push(await p2.evaluate(`(() => { __setNow(Date.parse(${JSON.stringify(iso)})); updateClocks();
                    const el = document.getElementById('dynamic-greeting'); const rg = document.createRange(); rg.selectNodeContents(el);
                    const rects = [...rg.getClientRects()]; const r = rg.getBoundingClientRect(); const grow = r.width * 0.025;
                    const brand = document.querySelector('#modal .brand-text').getBoundingClientRect();
                    return { w: innerWidth, h: innerHeight, text: el.textContent, lines: new Set(rects.map(x => Math.round(x.top))).size,
                             ok: r.left - grow >= 0 && r.right + grow <= innerWidth && document.documentElement.scrollWidth <= innerWidth
                                 && brand.top >= 0 && r.bottom + grow <= innerHeight }; })()`));
            }
            await p2.evaluate(`__setNow(Date.parse('2028-01-01T00:10:00+08:00')); updateClocks(); true`);
        }
        check('1366／375／320px 與橫放 812×300：倒數數字與「新年快樂」完整在畫面內、只占一行', fit.every(f => f.ok && f.lines === 1), JSON.stringify(fit));
        await p2.close();
    }

    // ---------- 1c／2f. 雨量：抓取工具與 workflow、網頁圖層 ----------
    if (!process.env.AQ_ROOT) {
        await moenvHistoryChecks(check);
        await rainToolChecks(check);
        await windToolChecks(check);
        await rainForecastChecks(check);
        const ctx = { ROOT, NOW, openPage, check, noErrors, waitDone: DONE, pages: MIXED };
        await nationalPageChecks(ctx);
        await upwindChecks(ctx);
        await windPageChecks(ctx);
        await locateChecks(ctx);
        await countyFrameChecks(ctx);
        await rainPageChecks(ctx);
        const saveScreenshot = process.argv.includes('--save-screenshots')
            ? async (page, name) => writeFile(path.join(ROOT, '02_data', `screenshot_${name}.png`), await page.screenshot()) : null;
        await rainLayoutChecks({ ...ctx, saveScreenshot });
    }

    // ---------- 8. 版面：窄螢幕與使用者縮放 ----------
    {
        const page = await openPage(MIXED);
        await page.waitFor(DONE);
        const vp = await page.evaluate(`document.querySelector('meta[name=viewport]').content`);
        check('viewport 允許使用者縮放（無 maximum-scale／user-scalable=no）', !/user-scalable\s*=\s*(no|0)|maximum-scale/i.test(vp), vp);
        // 683px ≈ 1366px 桌機在瀏覽器 200% 縮放時的 CSS 寬度；188px ≈ 375px 手機雙指放大 2 倍時的版面寬度
        for (const [w, h, mobile] of [[320, 640, true], [375, 812, true], [683, 384, false], [188, 406, true]]) {
            await page.setViewport(w, h, mobile);
            await new Promise(r => setTimeout(r, 400));
            const v = await page.evaluate(`(() => {
                const vw = window.innerWidth;
                const bad = [...document.querySelectorAll('#dashboard button, #dashboard select, #play-status, .switch, #station-status-summary, .map-floating-timer')]
                    .filter(el => !el.closest('.rain-only'))   // 雨量模式的控制項在空品模式不顯示，另由雨量版面測試檢查
                    .map(el => [el.id || el.className || el.tagName, el.getBoundingClientRect()])
                    .filter(([, r]) => r.left < -0.5 || r.right > vw + 0.5 || r.width === 0)
                    .map(([n, r]) => n + ':' + Math.round(r.left) + '-' + Math.round(r.right));
                const d = document.getElementById('dashboard');
                return { vw, docScroll: document.documentElement.scrollWidth, dashOverflow: d.scrollWidth - d.clientWidth, bad };
            })()`);
            check(`${w}px 寬：頁面無橫向捲動，按鈕與下拉完整可見`, v.docScroll <= v.vw && v.dashOverflow <= 0 && v.bad.length === 0, JSON.stringify(v));
        }
        noErrors(page, '版面');
        await page.close();
    }

    // ---------- 7. 煙火停止與粒子移除 ----------
    {
        const page = await openPage(MIXED, { closeModal: false });
        await new Promise(r => setTimeout(r, 1500));
        const before = await page.evaluate(`({ timer: fireworks.timer !== null, raf: fireworks.rafId !== null, n: fireworks.particles.length })`);
        await page.evaluate(`document.querySelector('.close-btn').click(); true`);
        await new Promise(r => setTimeout(r, 1500));
        const after = await page.evaluate(`({ timer: fireworks.timer, raf: fireworks.rafId, n: fireworks.particles.length, modal: document.getElementById('modal').style.display })`);
        check('開場視窗開著時煙火在跑', before.timer && before.raf && before.n > 0, JSON.stringify(before));
        check('關閉開場視窗後 setInterval 與動畫皆停止', after.timer === null && after.raf === null && after.n === 0 && after.modal === 'none', JSON.stringify(after));
        const step = await page.evaluate(`(() => { const mk = a => ({ x: 0, y: 0, angle: 0, speed: 0, alpha: a, color: '#fff' });
            const arr = [mk(0.005), mk(0.005), mk(0.5), mk(0.005)]; stepParticles(arr); return arr.map(p => +p.alpha.toFixed(2)); })()`);
        check('相鄰多顆粒子同時淡出時全部移除 (修正 forEach+splice 漏迭代)', JSON.stringify(step) === '[0.49]', JSON.stringify(step));
        noErrors(page, '煙火');
        await page.close();
    }
} catch (e) {
    check('測試執行未中斷', false, e.stack || String(e));
} finally {
    await browser.close();
    await server.close();
}

const failed = results.filter(r => !r.pass);
console.log(`\n總計 ${results.length} 項，通過 ${results.length - failed.length}，失敗 ${failed.length}`);
process.exit(failed.length ? 1 : 0);
