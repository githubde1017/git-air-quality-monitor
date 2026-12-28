// 國家測站的風向箭頭、污染物與 24 小時趨勢 (需要瀏覽器)。由 run-tests.mjs 呼叫。
// 資料用 2026-12-28 21 時的真實回應，時間平移到測試的模擬時鐘。
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { normalize } from '../tools/fetch-moenv.mjs';
import { buildHistory, historyRows } from '../tools/fetch-moenv-history.mjs';
import { nationalApi } from './lib/routes.mjs';
import { realFixture } from './moenv-history-tool.mjs';

const HOUR = 3600 * 1000;
const wait = ms => new Promise(r => setTimeout(r, ms));
const json = v => () => ({ body: JSON.stringify(v), headers: { 'Content-Type': 'application/json' } });

export async function nationalPageChecks({ ROOT, NOW, openPage, check, noErrors, waitDone, pages }) {
    const time = new Date(Math.floor(NOW / HOUR) * HOUR).toISOString();
    const stations = normalize(await realFixture('moenv-aqx_p_432-real-20261228.json.gz')).stations;
    const realEnd = Date.parse(stations[0].time), shift = Date.parse(time) - realEnd;
    const hist = buildHistory([historyRows(await realFixture('moenv-aqx_p_488-real-20261228.json.gz')).map(r => ({ ...r, time: r.time + shift }))], Date.parse(time));
    for (const s of stations) s.time = time;
    const set = (id, v) => Object.assign(stations.find(s => s.id === id), v);
    set('1', { ws: 5, wd: 0 });       // 北風：箭頭朝下 (南)
    set('2', { ws: 5, wd: 90 });      // 東風：箭頭朝左 (西)
    set('4', { ws: 0.2, wd: 45 });    // 靜風
    set('5', { ws: null, wd: null, no2: null });
    set('6', { ws: 3, wd: null });
    // 1 號站：第 5、6 格沒有資料，第 9 格前後都缺，形成單獨一點
    for (const k of ['aqi', 'pm25']) for (const i of [5, 6, 8, 10]) hist.stations['1'][k][i] = null;
    delete hist.stations['2'];
    const doc = { source: 'test', fetchedAt: time, latest: time, count: stations.length, stations };
    let reqs = 0;
    const page = await openPage(pages, { national: nationalApi(doc), history: () => { reqs++; return json(hist)(); } });
    await page.waitFor(waitDone);

    const names = await page.evaluate(`[[2, 0], [2, 360], [2, 45], [2, 11], [2, 12], [2, 225], [2, 349], [0.2, 90], [0.3, 90], [3, null], [null, 90], [null, null]].map(a => windText(...a))`);
    check('風向文字：16 方位、靜風 (0.2 m/s 以下)、缺值分開寫，不顯示成 0',
        JSON.stringify(names) === JSON.stringify(['北風（0°），2 m/s', '北風（360°），2 m/s', '東北風（45°），2 m/s', '北風（11°），2 m/s', '北北東風（12°），2 m/s', '西南風（225°），2 m/s', '北風（349°），2 m/s',
            '靜風（0.2 m/s）', '東風（90°），0.3 m/s', '風向無資料，3 m/s', '東風（90°），風速無資料', '無資料']), JSON.stringify(names));

    const arrows = await page.evaluate(`['1','2','4','5','6'].map(id => nationalMarkers.get('moenv-' + id).options.windTo)`);
    check('風向箭頭：北風朝南、東風朝西；靜風、無風向的站不畫', JSON.stringify(arrows) === '[180,270,null,null,null]', JSON.stringify(arrows));

    // 直接看 canvas 像素：北風的站，圓點正下方有黑色箭頭，正上方沒有
    const px = await page.evaluate(`(async () => { map.stop(); const m = nationalMarkers.get('moenv-1'); map.setView(m.getLatLng(), 14, { animate: false }); await new Promise(r => setTimeout(r, 400));
        const c = nationalRenderer._container, ctx = c.getContext('2d'), k = c.width / nationalRenderer._bounds.getSize().x, p = m._point.subtract(nationalRenderer._bounds.min).multiplyBy(k);
        const dark = (dx, dy) => { const d = ctx.getImageData(Math.round(p.x + dx * k), Math.round(p.y + dy * k), 1, 1).data; return d[3] > 200 && d[0] < 60 && d[1] < 60 && d[2] < 60; };
        const at = () => ({ down: dark(0, 17), up: dark(0, -17), left: dark(-17, 0), right: dark(17, 0) });
        const before = at(); m.setStyle({ windTo: 270 }); await new Promise(r => setTimeout(r, 200)); const west = at(); m.setStyle({ windTo: null }); await new Promise(r => setTimeout(r, 200)); const none = at(); m.setStyle({ windTo: 180 });
        return { before, west, none, hitCenter: m._containsPoint(m._point), hitArrow: m._containsPoint(m._point.add([0, 22])) }; })()`);
    check('風向箭頭畫在正確的一側；風向改變或消失時舊箭頭會清掉',
        JSON.stringify(px.before) === '{"down":true,"up":false,"left":false,"right":false}' && JSON.stringify(px.west) === '{"down":false,"up":false,"left":true,"right":false}' && !Object.values(px.none).some(Boolean), JSON.stringify(px));
    check('風向箭頭不增加點擊範圍，不會擋住旁邊的測站', px.hitCenter && !px.hitArrow);
    const perf = await page.evaluate(`(async () => { map.setView(DEFAULT_VIEW.center, 7, { animate: false }); await new Promise(r => setTimeout(r, 300)); const t = () => { const a = performance.now(); for (let i = 0; i < 20; i++) nationalRenderer._draw(); return (performance.now() - a) / 20; }; t(); return t(); })()`);
    check('風向箭頭：84 站含箭頭重畫一次 10 ms 以內', perf < 10, `${perf.toFixed(2)} ms`);

    // ---- 彈窗與趨勢 ----
    check('沒點開國家測站前，不下載趨勢資料', reqs === 0, `requests=${reqs}`);
    const open = id => page.evaluate(`(async () => { map.closePopup(); nationalMarkers.get('moenv-${id}').openPopup(); await new Promise(r => setTimeout(r, 600)); return document.querySelector('.leaflet-popup-content').innerText; })()`);
    const t1 = await open('1'), t5 = await open('5');
    const s1 = stations.find(s => s.id === '1');
    check('彈窗列出污染物、單位與風', [`PM2.5: ${s1.pm25} μg/m³`, `PM10: ${s1.pm10} μg/m³`, `臭氧 O₃: ${s1.o3} ppb`, `SO₂: ${s1.so2} ppb`, `CO: ${s1.co} ppm`, '風: 北風（0°），5 m/s'].every(x => t1.includes(x)), t1);
    check('彈窗缺值寫「無資料」，不寫 0', t5.includes('NO₂: 無資料') && t5.includes('風: 無資料'), t5);
    const g = await page.evaluate(`(async () => { nationalMarkers.get('moenv-1').openPopup(); await new Promise(r => setTimeout(r, 400)); const q = s => [...document.querySelectorAll('.nat-charts ' + s)];
        const seg = q('path.line').map(p => ({ M: (p.getAttribute('d').match(/M/g) || []).length, L: (p.getAttribute('d').match(/L/g) || []).length }));
        const out = { seg, dots: q('circle.dot1').length, caps: q('.nat-cap').map(e => e.textContent), note: document.querySelector('.nat-note').textContent, axis: q('.nat-axis').map(e => [...e.children].map(c => c.textContent)) };
        const svg = q('svg')[0], r = svg.getBoundingClientRect(), at = i => svg.dispatchEvent(new PointerEvent('pointerdown', { clientX: r.left + (i + 0.5) / 24 * r.width, clientY: r.top + 5, pointerType: 'touch', bubbles: true }));
        at(23); out.last = document.querySelector('.nat-note').textContent; out.marks = q('circle.mark').map(e => e.getAttribute('visibility')); at(5); out.gap = document.querySelector('.nat-note').textContent; out.gapMarks = q('circle.mark').map(e => e.getAttribute('visibility')); return out; })()`);
    // 有值的格：0–4、7、9、11–23；7 與 9 各自前後都缺。連成線的只有 0–4 (4 段) 與 11–23 (12 段)
    check('趨勢圖：缺資料的小時線會斷開，不連成假的線；單獨一點畫成圓點', g.seg.length === 2 && g.seg.every(s => s.M === 4 && s.L === 16) && g.dots === 4, JSON.stringify(g));
    const v = hist.stations['1'];
    check('趨勢圖：標題列寫有資料的小時數，點圖顯示該小時兩個數值，缺值寫「無資料」',
        g.note === '24 小時趨勢（只有 20 小時有資料，點圖看數值）' && g.last === `12/12 16 時：AQI ${v.aqi[23]}，PM2.5 ${v.pm25[23]}` && g.gap === '12/11 22 時：AQI 無資料，PM2.5 無資料' && g.marks.every(m => m === 'visible') && g.gapMarks.every(m => m === 'hidden'), JSON.stringify(g));
    const lohi = a => { const k = a.filter(x => x !== null); return `${Math.min(...k)}–${Math.max(...k)}`; };
    check('趨勢圖：起訖時間為台灣時間，範圍與資料相同', JSON.stringify(g.axis) === '[["12/11 17 時","12/12 16 時"],["12/11 17 時","12/12 16 時"]]' && g.caps[0] === `AQI ${lohi(v.aqi)}` && g.caps[1] === `PM2.5 ${lohi(v.pm25)}`, JSON.stringify([g.axis, g.caps]));
    const t2 = await open('2');
    check('趨勢圖：此站沒有趨勢資料時說明；同一份趨勢檔只下載一次', t2.includes('24 小時趨勢：此站沒有資料') && reqs === 1, `requests=${reqs}`);

    // ---- 版面 ----
    const longest = stations.filter(s => s.pollutant).sort((a, b) => b.name.length - a.name.length)[0].id;
    for (const [w, h, mobile] of [[1280, 800, false], [375, 667, true], [320, 568, true]]) {
        await page.setViewport(w, h, mobile);
        await page.evaluate(`map.invalidateSize({ animate: false }); map.setView(DEFAULT_VIEW.center, DEFAULT_VIEW.zoom, { animate: false }); true`);
        await wait(300);
        const p = await page.evaluate(`(async () => { map.closePopup(); const m = nationalMarkers.get('moenv-${longest}'); m.openPopup(); await new Promise(r => setTimeout(r, 900));
            const R = e => { const b = e.getBoundingClientRect(); return [b.left, b.top, b.right, b.bottom].map(Math.round); }, el = m.getPopup().getElement(), p = R(el), c = el.querySelector('.leaflet-popup-content');
            const covered = ['.map-floating-timer', '.map-floating-legend'].filter(s => { const e = document.querySelector(s); if (getComputedStyle(e).visibility === 'hidden') return false; const q = R(e); return q[0] < p[2] && q[2] > p[0] && q[1] < p[3] && q[3] > p[1]; });
            const wide = [...el.querySelectorAll('.nat-charts svg, .nat-axis span, .nat-obs span, .nat-note')].filter(e => { const b = e.getBoundingClientRect(), k = c.getBoundingClientRect(); return b.left < k.left - 1 || b.right > k.right + 1; }).length;
            const out = { map: R(map.getContainer()), popup: p, scroll: [c.scrollHeight, c.clientHeight], covered, wide }; return out; })()`);
        check(`國家測站彈窗 ${w}×${h}：整個在地圖內，不用捲動，沒有被倒數計時或圖例蓋住`,
            p.popup[0] >= p.map[0] && p.popup[1] >= p.map[1] && p.popup[2] <= p.map[2] && p.popup[3] <= p.map[3] && p.scroll[0] <= p.scroll[1] && p.covered.length === 0 && p.wide === 0, JSON.stringify(p));
        if (process.argv.includes('--save-screenshots')) await writeFile(path.join(ROOT, '02_data', `screenshot_national_${w}.png`), await page.screenshot());
        const restored = await page.evaluate(`(async () => { map.closePopup(); await new Promise(r => setTimeout(r, 300)); return getComputedStyle(document.querySelector('.map-floating-legend')).visibility; })()`);
        check(`國家測站彈窗 ${w}×${h}：關掉後圖例恢復`, restored === 'visible');
    }

    // 風的資料過期：箭頭全部拿掉
    const stale = await page.evaluate(`(() => { __setNow(${NOW + 4 * HOUR}); recheckStaleness(); return [...nationalMarkers.values()].filter(m => m.options.windTo !== null).length; })()`);
    check('國家測站過期後不再畫風向箭頭', stale === 0, `${stale}`);
    noErrors(page, '國家測站風向與趨勢');
    await page.close();

    // ---- 新舊版本交錯 ----
    const oldDoc = { ...doc, stations: stations.map(({ id, name, county, pm25, aqi, status, pollutant, time: t, lat, lng }) => ({ id, name, county, pm25, aqi, status, pollutant, time: t, lat, lng })) };
    const p2 = await openPage(pages, { national: nationalApi(oldDoc), history: () => ({ status: 404, body: 'not found' }) });
    await p2.waitFor(waitDone);
    const old = await p2.evaluate(`(async () => { nationalMarkers.get('moenv-1').openPopup(); await new Promise(r => setTimeout(r, 700)); return { text: document.querySelector('.leaflet-popup-content').innerText, arrows: [...nationalMarkers.values()].filter(m => m.options.windTo !== null).length, n: nationalMarkers.size }; })()`);
    check('新網頁讀到舊資料檔 (沒有新欄位、沒有趨勢檔)：原有內容照常，新欄位不顯示，趨勢寫「暫時無法取得」',
        old.n === 84 && old.arrows === 0 && old.text.includes(`PM2.5: ${s1.pm25} μg/m³`) && !old.text.includes('PM10') && !old.text.includes('風:') && old.text.includes('24 小時趨勢：暫時無法取得'), JSON.stringify(old));
    const errs = p2.errors.filter(e => !e.includes('404'));
    check('趨勢檔 404：除了 404 本身沒有其他 console error', errs.length === 0, errs.join(' | '));
    await p2.close();
}
