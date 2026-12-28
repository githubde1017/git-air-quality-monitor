// 雨量圖層的網頁測試，由 run-tests.mjs 呼叫 (共用它的瀏覽器、時鐘模擬與假資料)
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { normalize } from '../tools/fetch-rain.mjs';
import { demoDoc, demoForecast } from '../tools/demo-rain.mjs';

const wait = ms => new Promise(r => setTimeout(r, ms));
const CLICK_RAIN = `document.getElementById('mode-rain').click(); true`;
const LOADED = `Rain.state.ok !== null && Rain.state.loading === null`;

// page 版面檢查：目前模式看得到的按鈕與下拉都完整在畫面內，且沒有橫向捲動
const LAYOUT = `(() => {
    const vw = innerWidth, d = document.getElementById('dashboard');
    const els = [...d.querySelectorAll('button, select')].filter(el => !el.closest('.aq-only'));
    const bad = els.map(el => [el.id || el.textContent, el.getBoundingClientRect()]).filter(([, r]) => r.width === 0 || r.left < -0.5 || r.right > vw + 0.5).map(([n]) => n);
    const cut = els.filter(el => el.tagName === 'BUTTON' && el.scrollWidth > el.clientWidth + 1).map(el => el.textContent);
    return { vw, n: els.length, docScroll: document.documentElement.scrollWidth, dashOverflow: d.scrollWidth - d.clientWidth, bad, cut };
})()`;

export async function rainPageChecks({ ROOT, NOW, openPage, check, noErrors, waitDone, pages }) {
    const raw = JSON.parse(await readFile(path.join(ROOT, 'tests/fixtures/cwa-O-A0002-001.json'), 'utf8'));
    const makeDoc = () => { const { stations } = normalize(raw); return { source: '交通部中央氣象署 O-A0002-001 雨量觀測資料', latest: '2026-12-12T07:50:00.000Z', count: stations.length, stations }; };
    // 預報：TEST02 有估計值與鄉鎮機率，TEST01 雷達未估出，TEST03 沒有對應；鄉鎮名稱帶 <img> 驗證不被執行
    const HOUR = 3600 * 1000;
    const makeForecast = () => ({
        source: '交通部中央氣象署 F-B0046-001、F-D0047-093', fetchedAt: '2026-12-12T07:55:00.000Z',
        nowcast: { issuedAt: '2026-12-12T07:40:00.000Z', validTo: '2026-12-12T08:40:00.000Z' },
        pop: { fetchedAt: '2026-12-12T07:55:00.000Z', start: '2026-12-12T04:00:00.000Z', stepHours: 3, count: 32 },
        towns: [{ code: 'A', name: '測試縣乙鄉', pop: Array.from({ length: 32 }, (_, k) => (k === 3 ? null : (k * 10) % 100)) }, { code: 'B', name: '<img src=z onerror="window.__xss=7">鎮', pop: Array(32).fill(20) }],
        stations: { 466940: { t: 0, r: 6.5 }, TEST01: { t: 0, r: null }, TEST02: { t: 0, r: 22.4 }, TEST07: { t: 0, r: 1 }, TEST09: { t: 1, r: 0.05 } }
    });
    const respond = json => ({ body: JSON.stringify(json), headers: { 'Content-Type': 'application/json' } });

    // ---------- 切換、時段、排行、縣市、彈窗 ----------
    {
        let requests = 0, reply = () => respond(makeDoc());
        const page = await openPage(pages, { rain: () => { requests++; return reply(); }, rainForecast: () => respond(makeForecast()) });
        await page.waitFor(waitDone);
        const air0 = await page.evaluate(`({ markers: markersLayer.getLayers().length, size: stations.size, cards: document.querySelectorAll('.station-card').length })`);
        check('雨量：沒切到雨量時不下載雨量資料', requests === 0, `requests=${requests}`);

        await page.evaluate(`document.getElementById('auto-play-check').checked = true; true`);
        await page.evaluate(CLICK_RAIN);
        await page.waitFor(LOADED);
        const a = await page.evaluate(`({ recs: Rain.state.recs.length, drawn: Rain.layer().getLayers().length, onMap: map.hasLayer(Rain.layer()), air: map.hasLayer(markersLayer) || map.hasLayer(nationalLayer),
            play: document.getElementById('auto-play-check').checked, info: document.getElementById('rain-info').textContent, time: document.getElementById('rain-time').textContent,
            source: document.getElementById('rain-source').textContent, pressed: document.querySelector('#rain-windows [aria-pressed="true"]').textContent,
            hidden: ['station-info-list', 'quality-select', 'national-info', 'refresh-now-btn'].every(id => getComputedStyle(document.getElementById(id).closest('.aq-only')).display === 'none') })`);
        check('雨量：切換後畫出全部測站，空品圖層與控制項收起，輪播暫停', a.recs === 11 && a.drawn === 11 && a.onMap && !a.air && !a.play && a.hidden, JSON.stringify(a));
        check('雨量：預設 24 小時，顯示站數、有雨站數、無資料站數、觀測時間與氣象署出處',
            a.pressed === '24 小時' && a.info === '24 小時：11 站，6 站有雨，3 站無資料' && a.time.includes('2026/12/12 15:50') && a.source.includes('中央氣象署'), JSON.stringify(a));

        const rank = `[...document.querySelectorAll('#rain-rank .rain-row')].map(b => b.querySelector('.rain-name').textContent + '|' + b.querySelector('.rain-mm').textContent)`;
        const r24 = await page.evaluate(rank);
        check('雨量排行：24 小時由大到小，停更站 (500 mm) 與沒下雨、缺值的站不列入',
            JSON.stringify(r24.slice(0, 3)) === JSON.stringify(['測試豪雨|210.0 mm', '測試大雨|79.5 mm', '<img src=x onerror="window.__xss=9">站|5.0 mm']) && r24.length === 6 && !r24.join().includes('停更') && !r24.join().includes('缺值'), JSON.stringify(r24));
        const wins = await page.evaluate(`(() => { const out = {}; for (const b of [...document.querySelectorAll('#rain-windows button')].filter(b => b.dataset.win !== 'next1h')) { b.click();
            out[b.textContent] = [document.querySelector('#rain-rank .rain-mm').textContent, document.querySelector('#rain-windows [aria-pressed="true"]').textContent, document.getElementById('rain-legend').textContent.includes(b.textContent + '累積')]; } return out; })()`);
        const expectTop = { '10 分鐘': '8.0 mm', '1 小時': '41.0 mm', '3 小時': '99.5 mm', '6 小時': '140.0 mm', '12 小時': '180.0 mm', '24 小時': '210.0 mm', '今日': '150.0 mm' };
        check('雨量：7 個時段切換後，排行第一名、按鈕狀態與圖例都跟著換',
            Object.entries(expectTop).every(([k, v]) => wins[k]?.[0] === v && wins[k][1] === k && wins[k][2]) && Object.keys(wins).length === 7, JSON.stringify(wins));
        const today = await page.evaluate(`document.getElementById('rain-info').textContent`);
        check('雨量：「今日」標示觀測日期', today.startsWith('今日（12/12 0 時起）'), today);

        const cls = await page.evaluate(`(() => { Rain.setWindow('h24'); const g = v => Rain.gradeOf({ lagging: false, vals: { h1: null, h3: null, h24: null, ...v } });
            return { grades: [g({ h24: 79.9 }), g({ h24: 80 }), g({ h1: 40 }), g({ h3: 100 }), g({ h24: 200 }), g({ h3: 200 }), g({ h24: 350 }), g({ h24: 500 })],
                     cls: [null, 0, 0.1, 80, 200, 350, 999].map(v => Rain.classOf(v)) }; })()`);
        check('雨量分級：大雨／豪雨／大豪雨／超大豪雨門檻與色階分界正確，缺值與 0 分開',
            JSON.stringify(cls.grades) === JSON.stringify(['', '大雨', '大雨', '豪雨', '豪雨', '大豪雨', '大豪雨', '超大豪雨']) && JSON.stringify(cls.cls) === '[-2,-1,0,3,4,5,5]', JSON.stringify(cls));

        // 讀該站自己的彈窗：前一個彈窗關閉時有淡出動畫，用選擇器會讀到還沒消失的舊彈窗
        const pops = await page.evaluate(`(async () => { const out = {}; for (const id of ['TEST02', 'TEST03', 'TEST04', 'TEST05', 'TEST07', 'TEST09']) { const m = Rain.markers.get(id); m.openPopup(); await new Promise(r => setTimeout(r, 60));
            out[id] = m.getPopup().getElement().textContent; map.closePopup(); } return { out, xss: window.__xss, imgs: document.querySelectorAll('.leaflet-popup-content img, #rain-rank img, #rain-county img').length }; })()`);
        check('雨量彈窗：列出 7 個時段，達標時註明非氣象署特報', pops.out.TEST02.includes('24 小時: 210.0 mm') && pops.out.TEST02.includes('10 分鐘: 8.0 mm') && pops.out.TEST02.includes('達豪雨標準（依觀測值對照，非氣象署特報）'), pops.out.TEST02);
        check('雨量彈窗：缺值顯示「無資料」、雨跡「微量」、故障「儀器故障」，停更站不顯示舊數值',
            !/\d\.\d mm/.test(pops.out.TEST03) && pops.out.TEST03.includes('24 小時: 無資料') && pops.out.TEST04.includes('1 小時: 0.0 mm（微量）') && pops.out.TEST04.includes('10 分鐘: 無資料（儀器故障）')
            && pops.out.TEST05.includes('6 小時: 0.0 mm') && pops.out.TEST05.includes('12 小時: 無資料') && !/\d\.\d mm/.test(pops.out.TEST07.split('未來 1 小時')[0]) && pops.out.TEST07.includes('已停止更新'), JSON.stringify(pops.out));
        check('雨量：站名與縣市含 <img onerror> 不被執行，以純文字顯示', pops.xss === undefined && pops.imgs === 0 && pops.out.TEST09.includes('<img src=x'), JSON.stringify([pops.xss, pops.imgs]));

        const county = await page.evaluate(`(() => { const s = document.getElementById('rain-county'); s.value = '基隆市'; s.dispatchEvent(new Event('change'));
            const v = { opts: s.options.length, drawn: Rain.layer().getLayers().length, rows: document.querySelectorAll('.rain-row').length, title: document.getElementById('rain-rank-title').textContent };
            Rain.setWindow('m10'); v.empty = document.getElementById('rain-rank').textContent; Rain.setWindow('h24'); s.value = '所有'; s.dispatchEvent(new Event('change')); v.back = Rain.layer().getLayers().length; return v; })()`);
        check('雨量縣市篩選：地圖與排行一起篩，沒雨時說明，選回全部會復原',
            county.opts === 6 && county.drawn === 1 && county.rows === 1 && county.title.startsWith('基隆市') && county.empty === '這段時間沒有測站量到雨' && county.back === 11, JSON.stringify(county));

        const row = await page.evaluate(`(async () => { map.stop(); document.querySelector('.rain-row').click(); await new Promise(r => setTimeout(r, 300)); return document.querySelector('.leaflet-popup-content')?.textContent || ''; })()`);
        check('雨量排行：點一列會開出該站彈窗', row.includes('測試豪雨（雨量站 TEST02）'), row);
        const near = await page.evaluate(`Rain.nearbyPopup(25.13, 121.74).textContent`);
        check('雨量模式定位：顯示最近雨量站的 1 小時、24 小時與今日雨量', near.includes('最近雨量站：基隆') && near.includes('24 小時: 3.0 mm'), near);

        // 更新：沿用 marker；失敗保留上次資料；過期顯示警示
        const stamp = await page.evaluate(`L.stamp(Rain.markers.get('TEST02'))`);
        await page.evaluate(`document.getElementById('rain-refresh').click(); true`);
        await page.waitFor(LOADED);
        check('雨量更新：重用既有 marker', stamp === await page.evaluate(`L.stamp(Rain.markers.get('TEST02'))`) && requests === 2, `requests=${requests}`);
        reply = () => ({ status: 503, body: 'busy' });
        await page.evaluate(`document.getElementById('rain-refresh').click(); true`);
        await page.waitFor(LOADED);
        const kept = await page.evaluate(`({ n: Rain.state.recs.length, time: document.getElementById('rain-time').textContent })`);
        check('雨量更新失敗：沿用上次資料並註明', kept.n === 11 && kept.time.includes('沿用上次資料'), JSON.stringify(kept));
        reply = () => respond(makeDoc());
        const stale = await page.evaluate(`(() => { const b = document.getElementById('rain-banner'); const before = getComputedStyle(b).display;
            Rain.state.nextAt = Infinity; __setNow(${NOW} + 79 * 60000); Rain.tick(); const at79 = getComputedStyle(b).display;
            __setNow(${NOW} + 81 * 60000); Rain.tick(); const r = { before, at79, after: getComputedStyle(b).display, text: b.textContent }; __setNow(${NOW}); Rain.tick(); return r; })()`);
        check('雨量過期：最新觀測超過 90 分鐘才顯示警示', stale.before === 'none' && stale.after === 'block' && stale.text.includes('雨量資料已過期') && stale.at79 === 'none', JSON.stringify(stale));

        // 切回空品：原有圖層、站數、輪播開關不變
        const back = await page.evaluate(`(() => { document.getElementById('mode-air').click();
            const v = { markers: markersLayer.getLayers().length, size: stations.size, cards: document.querySelectorAll('.station-card').length, on: map.hasLayer(markersLayer) && map.hasLayer(nationalLayer), rain: map.hasLayer(Rain.layer()),
                pane: map.getPane('rainPane').style.display, play: document.getElementById('auto-play-check').checked, list: getComputedStyle(document.getElementById('station-info-list')).display };
            document.getElementById('auto-play-check').checked = false; return v; })()`);
        check('切回空品：站數、清單、圖層與輪播開關和切換前相同，雨量圖層不擋點擊',
            back.markers === air0.markers && back.size === air0.size && back.cards === air0.cards && back.on && !back.rain && back.pane === 'none' && back.play && back.list !== 'none', JSON.stringify({ air0, back }));
        const errs = page.errors.filter(e => !/status of 503/.test(e));
        check('雨量：除了模擬的 503 之外沒有 console error', errs.length === 0, errs.slice(0, 3).join(' | '));
        await page.close();
    }

    // ---------- 未來 1 小時估計與 3 天降雨機率 ----------
    {
        let fcReply = () => respond(makeForecast());
        const page = await openPage(pages, { rain: () => respond(makeDoc()), rainForecast: () => fcReply() });
        await page.waitFor(waitDone);
        await page.evaluate(CLICK_RAIN);
        await page.waitFor(LOADED);
        const pick = `document.querySelector('#rain-windows [data-win="next1h"]').click(); true`;
        const read = `({ info: document.getElementById('rain-info').textContent, time: document.getElementById('rain-time').textContent, source: document.getElementById('rain-source').textContent,
            title: document.getElementById('rain-rank-title').textContent, rank: [...document.querySelectorAll('#rain-rank .rain-row')].map(b => b.querySelector('.rain-name').textContent + '|' + b.querySelector('.rain-mm').textContent),
            text: document.getElementById('rain-rank').textContent, legend: document.getElementById('rain-legend').textContent, banner: getComputedStyle(document.getElementById('rain-banner')).display, bannerText: document.getElementById('rain-banner').textContent })`;
        await page.evaluate(pick);
        const n = await page.evaluate(read);
        check('未來 1 小時：標出有效時間、站數與「雷達外延估計，不是測站預報」', n.info === '未來 1 小時（15:40–16:40）：11 站，3 站估出降雨，6 站無資料' && n.time.includes('不是測站預報') && n.source.includes('F-B0046-001') && n.legend.includes('雷達未估出降雨') && n.banner === 'none', JSON.stringify(n));
        check('未來 1 小時排行：依估計值排序，標題寫「雨量估計」', n.title.includes('未來 1 小時雨量估計') && JSON.stringify(n.rank) === JSON.stringify(['測試豪雨|22.4 mm', '基隆|6.5 mm', '測試停更|1.0 mm']), JSON.stringify(n.rank));

        const pops = await page.evaluate(`(async () => { const out = {}; for (const id of ['TEST01', 'TEST02', 'TEST03', 'TEST09']) { const m = Rain.markers.get(id); m.openPopup(); await new Promise(r => setTimeout(r, 60));
            const el = m.getPopup().getElement(); out[id] = { text: el.textContent, rows: [...el.querySelectorAll('.rain-pop tr')].map(tr => [...tr.children].map(c => c.textContent)) }; map.closePopup(); }
            return { out, xss: window.__xss, imgs: document.querySelectorAll('.leaflet-popup-content img').length }; })()`);
        const T2 = pops.out.TEST02;
        check('彈窗：觀測、未來 1 小時估計 (含有效時間) 與鄉鎮降雨機率分開標示，且寫明不是雨量',
            T2.text.includes('24 小時: 210.0 mm') && T2.text.includes('未來 1 小時（雷達外延估計，15:40–16:40）22.4 mm') && T2.text.includes('測試縣乙鄉 3 天降雨機率（%，不是雨量）'), T2.text.slice(0, 400));
        // 現在 16:00，15 點那段 (第 2 段，10%) 還沒結束，要從它開始；共 24 段；缺值顯示「–」不是 0
        check('降雨機率表：從目前時段起 24 段、依台灣日期與時刻排列，缺值不是 0',
            JSON.stringify(T2.rows[0]) === '["時","0","3","6","9","12","15","18","21"]' && JSON.stringify(T2.rows[1]) === '["12/12","","","","","","10","20","–"]' && T2.rows[2][0] === '12/13'
            && T2.rows.slice(1).flatMap(r => r.slice(1)).filter(Boolean).length === 24, JSON.stringify(T2.rows));
        check('彈窗：雷達未估出降雨時不寫成 0 mm，並註明不等於不會下雨', pops.out.TEST01.text.includes('未估出降雨（不等於不會下雨）'), pops.out.TEST01.text);
        const NOTE = '小雨時可能不準，僅供參考';
        const count = t => t.split(NOTE).length - 1;
        const obsTime = await page.evaluate(`(() => { Rain.setWindow('h24'); const t = document.getElementById('rain-time').textContent; Rain.setWindow('next1h'); return t; })()`);
        check('未來 1 小時加註小雨可能不準：側欄與彈窗各一次；沒有估計值的測站與累積雨量不加註',
            count(n.time) === 1 && count(T2.text) === 1 && count(pops.out.TEST01.text) === 1 && count(pops.out.TEST03.text) === 0 && count(obsTime) === 0, JSON.stringify([n.time, obsTime]));
        check('彈窗：沒有對應預報的測站說明原因', pops.out.TEST03.text.includes('測站不在雷達估計範圍') && pops.out.TEST03.text.includes('沒有適用的預報'), pops.out.TEST03.text);
        check('預報：鄉鎮名稱含 <img onerror> 不被執行', pops.xss === undefined && pops.imgs === 0 && pops.out.TEST09.text.includes('<img src=z'), JSON.stringify([pops.xss, pops.imgs]));
        const near = await page.evaluate(`Rain.nearbyPopup(24.2, 121.4).textContent`);
        check('定位：附近雨量加上未來 1 小時估計（含小雨可能不準）與 24 小時最高降雨機率', count(near) === 1 && near.includes('未來 1 小時（雷達估計）: 22.4 mm') && near.includes('未來 24 小時最高降雨機率: 80%'), near);

        const expired = await page.evaluate(`(() => { Rain.state.nextAt = Infinity; __setNow(${NOW} + 41 * 60000); Rain.tick(); const v = ${read}; __setNow(${NOW}); Rain.tick(); return v; })()`);
        check('未來 1 小時過期後：地圖與排行不再顯示舊估計，並警示', expired.info.includes('已過期') && expired.rank.length === 0 && expired.banner === 'block' && expired.bannerText.includes('不代表不會下雨'), JSON.stringify(expired));

        // 預報更新失敗：累積雨量不受影響，還沒過期的預報沿用
        fcReply = () => ({ status: 503, body: 'busy' });
        await page.evaluate(`document.getElementById('rain-refresh').click(); true`);
        await page.waitFor(LOADED);
        const keep = await page.evaluate(`(() => { const a = document.querySelectorAll('#rain-rank .rain-row').length; Rain.setWindow('h24'); return { a, ok: Rain.state.ok, info: document.getElementById('rain-info').textContent, time: document.getElementById('rain-time').textContent }; })()`);
        check('預報更新失敗：沿用還沒過期的預報，累積雨量照常', keep.a === 3 && keep.ok === true && keep.info.startsWith('24 小時：11 站') && !keep.time.includes('更新失敗'), JSON.stringify(keep));
        const errs = page.errors.filter(e => !/status of 503/.test(e));
        check('預報：除了模擬的 503 之外沒有 console error', errs.length === 0, errs.slice(0, 3).join(' | '));
        await page.close();
    }
    for (const [label, reply] of [['404 (還沒發布)', null], ['格式不符', () => respond({ stations: [] })]]) {
        const page = await openPage(pages, { rain: () => respond(makeDoc()), rainForecast: reply });
        await page.waitFor(waitDone);
        await page.evaluate(CLICK_RAIN);
        await page.waitFor(LOADED);
        const v = await page.evaluate(`(async () => { const m = Rain.markers.get('TEST02'); m.openPopup(); await new Promise(r => setTimeout(r, 60)); const popup = m.getPopup().getElement().textContent; map.closePopup();
            const info = document.getElementById('rain-info').textContent; Rain.setWindow('next1h'); return { popup, info, fc: document.getElementById('rain-info').textContent, rank: document.getElementById('rain-rank').textContent }; })()`);
        check(`預報抓不到：${label}，累積雨量照常，預報寫「暫時無法取得」`, v.info === '24 小時：11 站，6 站有雨，3 站無資料' && v.popup.includes('210.0 mm') && v.popup.split('暫時無法取得').length === 3 && v.fc.includes('暫時無法取得') && v.rank === '沒有可用的估計資料', JSON.stringify(v));
        await page.close();
    }

    // ---------- 第一次就抓不到 ----------
    {
        const page = await openPage(pages);   // 沒給雨量資料：路由回 404，等同 rain-data 分支還沒建立
        await page.waitFor(waitDone);
        await page.evaluate(CLICK_RAIN);
        await page.waitFor(LOADED);
        const v = await page.evaluate(`({ info: document.getElementById('rain-info').textContent, banner: document.getElementById('rain-banner').textContent, rank: document.getElementById('rain-rank').textContent })`);
        check('雨量資料還沒發布 (404)：說明暫時無法取得，不顯示成沒下雨', v.info.includes('暫時無法取得') && v.banner.includes('不代表沒下雨') && v.rank === '沒有可用的雨量資料', JSON.stringify(v));
        await page.close();
    }

    // ---------- 一鍵 demo ----------
    {
        let out = '', code = 0;
        try { out = execFileSync(process.execPath, ['tools/demo-rain.mjs', '--check'], { cwd: ROOT, encoding: 'utf8', timeout: 60000 }); }
        catch (e) { code = e.status ?? 1; out = String(e.stdout) + String(e.stderr); }
        check('一鍵 demo：node tools/demo-rain.mjs 不需授權碼，首頁 200 且有 1,300 站測試雨量', code === 0, out.trim());
    }
}

// 需要真實排版與滑鼠事件的項目
export async function rainLayoutChecks({ NOW, openPage, check, noErrors, waitDone, pages, saveScreenshot }) {
    const doc = demoDoc(NOW), forecast = demoForecast(NOW);
    const json = v => () => ({ body: JSON.stringify(v), headers: { 'Content-Type': 'application/json' } });
    const page = await openPage(pages, { rain: json(doc), rainForecast: json(forecast) });
    await page.waitFor(waitDone);
    const times = [];
    for (let i = 0; i < 3; i++) {
        times.push(await page.evaluate(`(async () => { Rain.setActive(false); Rain.state.nextAt = 0; const t0 = performance.now(); Rain.setActive(true);
            while (Rain.state.loading) await new Promise(r => setTimeout(r, 5)); await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); return performance.now() - t0; })()`));
    }
    const avg = times.reduce((a, b) => a + b, 0) / times.length;
    const drawn = await page.evaluate(`Rain.layer().getLayers().length`);
    check('雨量速度：1,300 站從切換到畫完平均 3 秒以內 (3 次)', drawn === 1300 && avg <= 3000, `avg=${Math.round(avg)}ms, ${times.map(Math.round).join('／')}, markers=${drawn}`);

    // 真實滑鼠點擊：雨量模式點得到雨量站
    const pt = await page.evaluate(`(async () => { map.stop(); map.closePopup(); const r = Rain.ranking()[0]; map.setView([r.lat, r.lng], 13, { animate: false }); await new Promise(x => setTimeout(x, 500));
        const p = map.latLngToContainerPoint([r.lat, r.lng]), b = map.getContainer().getBoundingClientRect(); return { x: b.left + p.x, y: b.top + p.y, name: r.name }; })()`);
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
        await page.send('Input.dispatchMouseEvent', { type, x: pt.x, y: pt.y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 });
    }
    await wait(500);
    const popup = await page.evaluate(`document.querySelector('.leaflet-popup-content')?.textContent || ''`);
    check('雨量：滑鼠點地圖上的雨量站會開出該站彈窗', popup.includes(pt.name), JSON.stringify({ pt, popup }));
    await page.evaluate(`map.closePopup(); map.setView(DEFAULT_VIEW.center, DEFAULT_VIEW.zoom, { animate: false }); true`);

    for (const [w, h, mobile] of [[1280, 800, false], [375, 812, true], [320, 640, true]]) {
        await page.setViewport(w, h, mobile);
        await page.evaluate(`map.invalidateSize(); map.setView(DEFAULT_VIEW.center, DEFAULT_VIEW.zoom, { animate: false }); true`);
        await wait(500);
        const v = await page.evaluate(LAYOUT);
        check(`雨量版面 ${w}px：無橫向捲動，按鈕與下拉完整可見、文字沒被切`, v.docScroll <= v.vw && v.dashOverflow <= 0 && v.bad.length === 0 && v.cut.length === 0 && v.n > 10, JSON.stringify(v));
        await saveScreenshot?.(page, `rain_${w}`);
        // 彈窗 (含 3 天機率表) 完整在地圖內，不超出畫面
        const p = await page.evaluate(`(async () => { map.stop(); Rain.setWindow('next1h'); const r = Rain.ranking()[0]; map.setView([r.lat, r.lng], 11, { animate: false }); Rain.markers.get(r.id).openPopup(); await new Promise(x => setTimeout(x, 900));
            const box = map.getContainer().getBoundingClientRect(), el = Rain.markers.get(r.id).getPopup().getElement(), b = el.getBoundingClientRect(), t = el.querySelector('.rain-pop').getBoundingClientRect(), c = el.querySelector('.leaflet-popup-content').getBoundingClientRect();
            return { map: [box.left, box.top, box.right, box.bottom].map(Math.round), popup: [b.left, b.top, b.right, b.bottom].map(Math.round), table: [t.left, t.right].map(Math.round), content: [c.left, c.right].map(Math.round) }; })()`);
        check(`預報彈窗 ${w}px：整個彈窗在地圖範圍內，機率表沒有超出彈窗`, p.popup[0] >= p.map[0] && p.popup[1] >= p.map[1] && p.popup[2] <= p.map[2] && p.popup[3] <= p.map[3] && p.table[0] >= p.content[0] - 1 && p.table[1] <= p.content[1] + 1, JSON.stringify(p));
        await saveScreenshot?.(page, `rain_forecast_${w}`);
        // 點排行：地圖飛過去停下後，彈窗整個看得到，也沒有被倒數計時或圖例蓋住
        const fly = await page.evaluate(`(async () => { map.closePopup(); map.setView([23.6, 121], 7, { animate: false }); const r = Rain.ranking()[0]; const el = () => Rain.markers.get(r.id).getPopup().getElement();
            document.querySelector('.rain-row').click(); let last = '', same = 0; for (let i = 0; i < 60 && same < 5; i++) { await new Promise(x => setTimeout(x, 100)); const b = el().getBoundingClientRect(), k = [b.left, b.top].map(Math.round) + '|' + map.getZoom(); same = k === last ? same + 1 : 0; last = k; }
            const R = e => { const b = e.getBoundingClientRect(); return [b.left, b.top, b.right, b.bottom].map(Math.round); }, p = R(el());
            const covered = ['.map-floating-timer', '.map-floating-legend'].filter(s => { const e = document.querySelector(s); if (getComputedStyle(e).visibility === 'hidden') return false; const q = R(e); return q[0] < p[2] && q[2] > p[0] && q[1] < p[3] && q[3] > p[1]; });
            const out = { map: R(map.getContainer()), popup: p, zoom: map.getZoom(), covered }; map.closePopup(); out.restored = getComputedStyle(document.querySelector('.map-floating-legend')).visibility; Rain.markers.get(r.id).openPopup(); return out; })()`);
        check(`點排行 ${w}px：彈窗整個在地圖內，沒有被倒數計時或圖例蓋住，關掉後恢復`, fly.zoom === 13 && fly.popup[0] >= fly.map[0] && fly.popup[1] >= fly.map[1] && fly.popup[2] <= fly.map[2] && fly.popup[3] <= fly.map[3] && fly.covered.length === 0 && fly.restored === 'visible', JSON.stringify(fly));
        const small = await page.evaluate(`(async () => { map.closePopup(); const c = map.getContainer(); c.style.height = '330px'; map.invalidateSize({ animate: false }); const r = Rain.ranking()[0]; map.setView([r.lat, r.lng], 11, { animate: false });
            Rain.markers.get(r.id).openPopup(); await new Promise(x => setTimeout(x, 900)); const b = Rain.markers.get(r.id).getPopup().getElement().getBoundingClientRect(), box = c.getBoundingClientRect();
            c.style.height = ''; map.invalidateSize({ animate: false }); return { map: [box.top, box.bottom].map(Math.round), popup: [b.top, b.bottom].map(Math.round) }; })()`);
        check(`預報彈窗 ${w}px：地圖變矮 (手機轉向) 後仍完整在地圖內`, small.popup[0] >= small.map[0] && small.popup[1] <= small.map[1], JSON.stringify(small));
        await page.evaluate(`map.closePopup(); Rain.setWindow('h24'); true`);
    }
    noErrors(page, '雨量版面');
    await page.close();
}
