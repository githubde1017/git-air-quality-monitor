// 功能測試：本機 HTTP 伺服器 + Edge 無頭模式 + 假 API 回應 + 時鐘模擬。
// 用法：node tests/run-tests.mjs
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchBrowser } from './lib/cdp.mjs';
import { startServer } from './lib/server.mjs';
import { ensureCdnCache, cdnSriMap, makeRouter, pagedApi } from './lib/routes.mjs';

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

async function openPage(pages, { delay = 0, onRequest, closeModal = true, timezone } = {}) {
    const page = await browser.newPage();
    if (timezone) await page.send('Emulation.setTimezoneOverride', { timezoneId: timezone });
    await page.setViewport(1366, 768);
    await page.setRouter(makeRouter(pagedApi(pages, { delay, onRequest })));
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
        check('index.html 標題為 v3.4.0', /<title>[^<]*v3\.4\.0<\/title>/.test(html));
        check('README 版本與標題一致 (v3.4.0)', /^# .*v3\.4\.0/m.test(readme));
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
        let r = await at('2026-12-31T23:59:00+08:00');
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
            for (const iso of instants) out.push(await p.evaluate(`(() => { __setNow(Date.parse(${JSON.stringify(iso)})); updateClocks();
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
