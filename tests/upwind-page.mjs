// 上風範圍與歷史玫瑰圖 (需要瀏覽器)。由 run-tests.mjs 呼叫；結果寫到 02_data/upwind_cases.csv 與 web_check.md。
import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { nationalApi } from './lib/routes.mjs';

const HOUR = 3600 * 1000;
const KM_LAT = 1 / 110.57, wait = ms => new Promise(r => setTimeout(r, ms));
const DISCLAIMER = '方向提示，不是污染源判定';
const json = v => ({ body: JSON.stringify(v), headers: { 'Content-Type': 'application/json' } });

// 固定的玫瑰圖：西北 (14) 明顯偏多，南 (8) 樣本不足；排除三段期間又搬過家，是說明文字最長的情況
export function fakeRoseFile(id) {
    const rose = (pollutant, season) => ({
        pollutant, season, n_excluded: 2744, period_start: pollutant === 'so2' ? '2025-04-01' : '2023-12-01', period_end: '2026-11-30', threshold: 25,
        sectors: Array.from({ length: 16 }, (_, sector) => sector === 8 ? { sector, n: 12, cpf: null, ci_low: null, ci_high: null }
            : sector === 14 ? { sector, n: 900, cpf: 0.6, ci_low: 0.52, ci_high: 0.68 } : { sector, n: 1000, cpf: 0.2, ci_low: 0.14, ci_high: 0.26 })
    });
    return { schema_version: 1, station_id: `moenv:${id}`, period_start: '2023-12-01', period_end: '2026-11-30', source: 'test', disclaimer: DISCLAIMER, site_since: '2023-12-04',
        excluded: [{ start: '2023-12-01', end: '2024-02-26' }, { start: '2024-07-07', end: '2025-01-14' }, { start: '2026-10-18', end: null }],
        roses: ['pm25', 'so2', 'no2'].flatMap(p => ['all', 'spring', 'summer', 'autumn', 'winter'].map(s => rose(p, s))) };
}

export async function upwindChecks({ ROOT, NOW, openPage, check, noErrors, waitDone }) {
    const log = [];
    const ck = (name, ok, detail = '') => { log.push([name, !!ok]); check(name, ok, detail); };

    // ---- 玫瑰圖共用程式 (不需要瀏覽器) ----
    const Rose = createRequire(import.meta.url)(path.join(ROOT, 'rose.js'));
    const f = fakeRoseFile('1').roses[0], a = Rose.analyze(f);
    ck('玫瑰圖：整體比例依小時數加權，只有信賴區間下限高於整體的風向算明顯', Math.abs(a.base - (900 * 0.6 + 14000 * 0.2) / 14900) < 1e-9 && JSON.stringify(a.flagged) === '[14]' && Rose.text(f) === '高濃度較常伴隨西北風', JSON.stringify(a));
    ck('玫瑰圖：全部樣本不足、或沒有明顯風向時照實說', Rose.text({ ...f, sectors: f.sectors.map(s => ({ ...s, cpf: null })) }) === '樣本不足' && Rose.text({ ...f, sectors: f.sectors.map(s => ({ ...s, cpf: 0.2, ci_low: 0.1 })) }) === '高濃度沒有明顯偏向哪個風向');

    const doc0 = fakeRoseFile('1'), r0 = s => doc0.roses.find(r => r.pollutant === 'pm25' && r.season === s), plain = { ...f, n_excluded: 0 };
    const basis = [
        [r0('all'), doc0, '已排除風向異常的 2,744 小時：2023/12–2024/02、2024/07–2025/01、2026/10 起；位置改變過，只用 2023/12 起的資料'],
        [r0('spring'), { ...doc0, site_since: null }, '已排除風向異常的 2,744 小時：2026/10 起'],
        [r0('summer'), { excluded: [{ start: '2025-06-04', end: '2025-06-17' }, { start: '2025-09-10', end: '2025-10-21' }], site_since: null }, '已排除風向異常的 2,744 小時：2025/06'],
        [r0('winter'), { excluded: [{ start: '2025-11-20', end: '2026-01-05' }, { start: '2026-03-01', end: '2026-11-30' }], site_since: null }, '已排除風向異常的 2,744 小時：2025/11–2026/01'],
        [plain, { excluded: [{ start: '2025-06-04', end: '2025-06-17' }], site_since: null }, ''],
        [{ ...f, n_excluded: undefined }, {}, '']
    ].map(([r, d, want]) => [Rose.basis(r, d), want]);
    ck('玫瑰圖：寫出這一季排除的時數與期間、測站搬遷；沒有排除或舊格式的檔案不寫', basis.every(([g, w]) => g === w), JSON.stringify(basis.filter(([g, w]) => g !== w)));

    const T = d => Date.parse(`${d}+08:00`);
    ck('玫瑰圖：季節依台灣時間的月份，月底半夜不會算錯', ['2026-02-28T23:59', '2026-03-01T00:00', '2026-05-31T23:59', '2026-06-01T00:00', '2026-09-01T00:00', '2026-11-30T23:59', '2026-12-01T00:00', '2027-01-15T12:00'].map(d => Rose.seasonOf(T(d))).join() === 'winter,spring,spring,summer,autumn,autumn,winter,winter');

    // ---- 測試資料：1 號站在 (22.6, 120.3)，風速 2.5 m/s → 半徑 9 公里 ----
    const time = new Date(Math.floor(NOW / HOUR) * HOUR).toISOString();
    const st = (id, over) => ({ id, name: `測站${id}`, county: '高雄市', pm25: 60, aqi: 120, status: '對敏感族群不健康', pollutant: '細懸浮微粒', pm10: 80, o3: 30, o3_8: 30, no2: 20, so2: 3, co: 0.4, ws: 2.5, wd: 315, time, lat: 22.6, lng: 120.3, ...over });
    const list = [st('1'), st('2', { lat: 23.5, ws: 0.9 }), st('3', { lat: 23.8, wd: null }), st('4', { lat: 24.1, pm25: 12 }), st('5', { lat: 24.4, time: new Date(NOW - 5 * HOUR).toISOString() })];
    const doc = { source: 'test', fetchedAt: time, latest: time, count: list.length, stations: list };
    // 感測器：[id, 方位, 公里, PM2.5]
    const at = (id, deg, km, val, base = 22.6) => ({
        '@iot.id': id, Thing: { name: `感測器${id}`, properties: { city: '高雄市' }, Locations: [{ location: { coordinates: [120.3 + km * Math.sin(deg * Math.PI / 180) / (111.32 * Math.cos(base * Math.PI / 180)), base + km * Math.cos(deg * Math.PI / 180) * KM_LAT] } }] },
        Observations: [{ result: val, phenomenonTime: new Date(NOW - 60000).toISOString() }]
    });
    const sensors = [at(1, 315, 3, 70), at(2, 340, 8, 65), at(3, 300, 5, 38), at(4, 315, 9.5, 90), at(5, 350, 4, 90), at(6, 135, 3, 90), ...[7, 8, 9, 10, 11].map(i => at(i, 90 + i * 10, 4, 30)), at(20, 315, 3, 80, 24.1)];
    const pages = [{ skip: 0, json: { value: sensors } }];
    const reqs = [];
    const rose = u => { reqs.push(u.pathname.split('/').pop()); return u.pathname.endsWith('/index.json') ? json({ schema_version: 1, station_ids: ['1'] }) : u.pathname.endsWith('/1.json') ? json(fakeRoseFile('1')) : { status: 404, body: '' }; };
    const page = await openPage(pages, { national: nationalApi(doc), rose });
    await page.waitFor(waitDone);

    // ---- 幾何 ----
    const cases = [
        ['北風朝北', { ws: 3, wd: 0 }, 0, 10], ['360 度等於北', { ws: 2, wd: 360 }, 0, 7.2], ['東風朝東', { ws: 2, wd: 90 }, 90, 7.2], ['西南風朝西南', { ws: 1, wd: 225 }, 225, 3.6],
        ['剛好 1 m/s 要畫', { ws: 1, wd: 10 }, 10, 3.6], ['弱風不畫', { ws: 0.9, wd: 10 }, null], ['靜風不畫', { ws: 0, wd: 0 }, null], ['缺風向不畫', { ws: 3, wd: null }, null], ['缺風速不畫', { ws: null, wd: 90 }, null],
        ['舊資料檔沒有風的欄位', {}, null], ['資料過期不畫', { ws: 3, wd: 90, age: 4 }, null], ['強風最長 10 公里', { ws: 15, wd: 180 }, 180, 10]
    ];
    const got = await page.evaluate(`${JSON.stringify(cases)}.map(([, r]) => Upwind.wedge({ time: ${NOW} - (r.age ?? 0) * ${HOUR}, ws: r.ws, wd: r.wd }, ${NOW}))`);
    const pts = [['正北 5 公里', 0, 0, 5, true], ['偏 29.9 度在內', 0, 29.9, 5, true], ['偏 30.1 度在外', 0, 30.1, 5, false], ['跨 0 度：350 度', 10, 350, 5, true], ['跨 0 度：339 度在外', 10, 339, 5, false], ['跨 0 度：風向 350、感測器 15', 350, 15, 5, true], ['反方向', 0, 180, 5, false], ['超出半徑', 0, 0, 7.1, false], ['測站本身的位置', 0, 0, 0, false]];
    const inside = await page.evaluate(`${JSON.stringify(pts)}.map(([, dir, deg, km]) => { const o = { lat: 22.6, lng: 120.3 }, a = deg * Math.PI / 180; return Upwind.inWedge({ ok: true, dir, km: 7 }, Upwind.polar(o, { lat: 22.6 + km * Math.cos(a) / 110.57, lng: 120.3 + km * Math.sin(a) / (111.32 * Math.cos(22.6 * Math.PI / 180)) })); })`);
    const rows = [
        ...cases.map(([n, r, dir, km], i) => { const g = got[i]; return [n, JSON.stringify(r), dir === null ? '不畫' : `${dir} 度、${km} 公里`, g.ok ? `${g.dir} 度、${+g.km.toFixed(2)} 公里` : '不畫', dir === null ? !g.ok && !!g.reason : g.ok && g.dir === dir && Math.abs(g.km - km) < 1e-9]; }),
        ...pts.map(([n, dir, deg, km, want], i) => [n, `風向 ${dir}，感測器在 ${deg} 度 ${km} 公里`, want ? '在內' : '在外', inside[i] ? '在內' : '在外', inside[i] === want])
    ];
    const cell = v => /[",]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : v;
    if (!process.env.AQ_ROOT) await writeFile(path.join(ROOT, '02_data', 'upwind_cases.csv'), '\ufeff' + [['案例', '輸入', '預期', '結果', '通過'], ...rows].map(r => r.map(cell).join()).join('\n') + '\n');
    ck(`上風範圍幾何：${rows.length} 個案例全部符合`, rows.every(r => r[4]), JSON.stringify(rows.filter(r => !r[4])));

    // ---- 畫在地圖上 ----
    ck('沒點國家測站前：不畫扇形，也不下載玫瑰圖目錄', reqs.length === 0 && await page.evaluate(`Upwind.current === null && !document.getElementById('upwind-chip')`), JSON.stringify(reqs));
    const open = id => page.evaluate(`(async () => { map.closePopup(); nationalMarkers.get('moenv-${id}').openPopup(); await new Promise(r => setTimeout(r, 700)); const c = document.getElementById('upwind-chip');
        return { chip: c.classList.contains('open') ? c.innerText : '', paths: document.querySelectorAll('.leaflet-upwind-pane path').length, popup: document.querySelector('.leaflet-popup-content').innerText, tabs: document.querySelectorAll('.nat-tabs button').length }; })()`);
    const o1 = await open('1');
    // 目錄晚到時彈窗只重建一次 (曾經重建到停不下來，整頁當掉)
    const builds = await page.evaluate(`(async () => { let n = 0; const real = Upwind.decorate; Upwind.decorate = (...a) => { n++; return real(...a); }; map.closePopup(); nationalMarkers.get('moenv-1').openPopup(); await new Promise(r => setTimeout(r, 600)); Upwind.decorate = real; return n; })()`);
    ck('玫瑰圖分頁不會讓彈窗一直重建', builds >= 1 && builds <= 2, String(builds));
    // 中位數 65 (12 站中 11 站在 10 公里內)，門檻 max(35, 1.5 × 中位數)；範圍內是 1、2、3 號
    const survey = await page.evaluate(`(() => { const rec = national.recs.find(r => r.id === 'moenv-1'), s = Upwind.survey(rec, Upwind.wedge(rec), stations.values()); return { total: s.total, limit: s.limit, high: s.high.map(x => x.id).sort() }; })()`);
    const vals = [70, 65, 38, 90, 90, 90, 30, 30, 30, 30, 30].sort((x, y) => x - y), limit = Math.max(35, vals[5] * 1.5);
    ck('範圍內的感測器與偏高門檻計算正確', survey.total === 3 && survey.limit === limit && JSON.stringify(survey.high) === JSON.stringify([[1, 70], [2, 65], [3, 38]].filter(x => x[1] >= limit).map(x => x[0])) && survey.high.length > 0, JSON.stringify({ survey, limit }));
    ck('點測站後畫出扇形、圈出偏高的感測器，旁邊有免責文字', o1.paths === 1 + survey.high.length && o1.chip.includes(DISCLAIMER) && o1.chip.includes('西北風') && o1.chip.includes('9.0 公里') && o1.chip.includes('範圍內 3 個感測器'), JSON.stringify(o1));
    ck('扇形不擋點擊：上面的感測器仍可點開', await page.evaluate(`(() => { const p = document.querySelector('.leaflet-upwind-pane'); return getComputedStyle(p).pointerEvents === 'none' && [...p.querySelectorAll('svg, path')].every(e => getComputedStyle(e).pointerEvents === 'none'); })()`));
    const o4 = await open('4');
    ck('測站 PM2.5 不高時不圈感測器，並說明目前不高', o4.paths === 1 && o4.chip.includes('此站 PM2.5 目前不高（12 μg/m³）') && o4.chip.includes(DISCLAIMER), JSON.stringify(o4));
    const o2 = await open('2'), o3 = await open('3'), o5 = await open('5');
    ck('弱風、缺風向、過期：不畫扇形，彈窗說明原因', [o2, o3, o5].every(o => o.paths === 0 && o.chip === '') && o2.popup.includes('風太弱，方向不可靠') && o3.popup.includes('無風向資料，不畫') && o5.popup.includes('資料已過期'), JSON.stringify([o2, o3, o5]));
    await open('1');
    const kept = await page.evaluate(`(async () => { map.closePopup(); await new Promise(r => setTimeout(r, 300)); const a = document.querySelectorAll('.leaflet-upwind-pane path').length; document.querySelector('.upwind-close').click(); const b = document.querySelectorAll('.leaflet-upwind-pane path').length; return { a, b, chip: document.getElementById('upwind-chip').classList.contains('open'), cur: Upwind.current }; })()`);
    ck('關掉彈窗後扇形留著，按 × 才收掉', kept.a > 0 && kept.b === 0 && !kept.chip && kept.cur === null, JSON.stringify(kept));
    await open('1');
    const gone = await page.evaluate(`(() => { const c = document.getElementById('national-check'); c.checked = false; c.onchange(); Upwind.refresh(); const a = Upwind.current; c.checked = true; c.onchange(); return a; })()`);
    ck('隱藏國家測站圖層時扇形一起收掉', gone === null);

    // ---- 玫瑰圖分頁 ----
    ck('只有目錄列出的測站才有「歷史風向」分頁；沒點分頁前不下載玫瑰圖', o1.tabs === 2 && [o2, o3, o4, o5].every(o => o.tabs === 0) && JSON.stringify(reqs) === '["index.json"]', JSON.stringify(reqs));
    await open('1');
    const rs = await page.evaluate(`(async () => { const w = ms => new Promise(r => setTimeout(r, ms)); document.querySelectorAll('.nat-tabs button')[1].click(); await w(400); const q = s => document.querySelector('.nat-rose ' + s);
        const read = () => ({ text: document.querySelector('.nat-rose').innerText, wedges: document.querySelectorAll('.nat-rose path').length, on: [...document.querySelectorAll('.nat-rose path.on')].map(p => +p.dataset.sector), trend: getComputedStyle(document.querySelector('.nat-trend')).display });
        const a = { ...read(), season: document.querySelectorAll('.nat-rose select')[1].value }, s = q('select'); s.value = 'so2'; s.onchange(); const b = read(); document.querySelectorAll('.nat-tabs button')[0].click(); const c = getComputedStyle(document.querySelector('.nat-rose')).display + '/' + getComputedStyle(document.querySelector('.nat-trend')).display; return { a, b, c }; })()`);
    ck('歷史風向預設看當季', rs.a.season === 'winter', rs.a.season);
    ck('歷史風向：畫出 15 個有樣本的風向，標出西北，有期間、門檻與免責文字', rs.a.wedges === 15 && JSON.stringify(rs.a.on) === '[14]' && rs.a.trend === 'none' && ['高濃度較常伴隨西北風', '2023/12–2026/11 共 14,912 小時', '25 μg/m³ 以上算高', '已排除風向異常的 2,744 小時', DISCLAIMER].every(t => rs.a.text.includes(t)), JSON.stringify(rs));
    ck('換污染物時期間與單位跟著換；切回趨勢分頁正常', rs.b.text.includes('2025/04–2026/11') && rs.b.text.includes('ppb') && rs.c === 'none/block', JSON.stringify(rs));

    // ---- 版面 ----
    const shot = process.argv.includes('--save-screenshots');
    for (const [w, h, mobile] of [[1280, 800, false], [375, 667, true], [320, 568, true]]) {
        await page.setViewport(w, h, mobile);
        await page.evaluate(`map.invalidateSize({ animate: false }); map.setView([22.6, 120.3], 11, { animate: false }); true`);
        await wait(300);
        for (const tab of [0, 1]) {
            const p = await page.evaluate(`(async () => { const w = ms => new Promise(r => setTimeout(r, ms)); map.closePopup(); const m = nationalMarkers.get('moenv-1'); m.openPopup(); await w(700); document.querySelectorAll('.nat-tabs button')[${tab}].click(); await w(500);
                const R = e => { const b = e.getBoundingClientRect(); return [b.left, b.top, b.right, b.bottom].map(Math.round); }, el = m.getPopup().getElement(), c = el.querySelector('.leaflet-popup-content'), k = c.getBoundingClientRect();
                return { map: R(map.getContainer()), popup: R(el), scroll: [c.scrollHeight, c.clientHeight], title: c.querySelector('strong').getBoundingClientRect().top >= k.top - 1, covered: ['.map-floating-timer', '.map-floating-legend', '#upwind-chip'].filter(s => { const e = document.querySelector(s), st = getComputedStyle(e), q = e.getBoundingClientRect(), r = el.getBoundingClientRect(); return st.visibility !== 'hidden' && st.display !== 'none' && q.left < r.right && r.left < q.right && q.top < r.bottom && r.top < q.bottom; }), doc: document.documentElement.scrollWidth, vw: innerWidth, text: c.innerText.includes('${DISCLAIMER}'), wide: [...c.querySelectorAll('.nat-rose *, .nat-tabs *, .upwind-line')].filter(e => { const b = e.getBoundingClientRect(); return b.width && (b.left < k.left - 1 || b.right > k.right + 1); }).length }; })()`);
            ck(`彈窗 ${w}×${h} ${tab ? '歷史風向' : '趨勢'}分頁：在地圖內、不用捲動、沒有橫向捲動、標題沒被切掉、沒被其他元件蓋住、看得到免責文字`, p.popup[0] >= p.map[0] && p.popup[1] >= p.map[1] && p.popup[2] <= p.map[2] && p.popup[3] <= p.map[3] && p.scroll[0] <= p.scroll[1] && p.doc <= p.vw && p.wide === 0 && p.text && p.title && p.covered.length === 0, JSON.stringify(p));
            if (shot) await writeFile(path.join(ROOT, '02_data', `screenshot_upwind_${w}_${tab ? 'rose' : 'popup'}.png`), await page.screenshot());
        }
        const v = await page.evaluate(`(async () => { document.querySelector('button.upwind-line').click(); await new Promise(r => setTimeout(r, 900)); const b = e => e.getBoundingClientRect(), m = b(map.getContainer()), c = b(document.getElementById('upwind-chip')), hit = (p, q) => p.left < q.right && q.left < p.right && p.top < q.bottom && q.top < p.bottom;
            const others = ['.map-floating-timer', '.map-floating-legend', '.leaflet-control-attribution', '.leaflet-control-zoom'].filter(s => { const e = document.querySelector(s); return e && getComputedStyle(e).visibility !== 'hidden' && hit(c, b(e)); });
            const wedge = b(document.querySelector('.leaflet-upwind-pane path')); return { popup: !!document.querySelector('.leaflet-popup'), inMap: c.left >= m.left && c.right <= m.right && c.bottom <= m.bottom, w: Math.round(c.width), others, wedge: wedge.left >= m.left - 1 && wedge.right <= m.right + 1 && wedge.top >= m.top - 1 && wedge.bottom <= m.bottom + 1, clear: !hit(c, wedge) && !['.map-floating-timer', '.map-floating-legend'].some(s => { const e = document.querySelector(s); return getComputedStyle(e).visibility !== 'hidden' && hit(b(e), wedge); }), text: document.getElementById('upwind-chip').innerText.includes('${DISCLAIMER}'), doc: document.documentElement.scrollWidth <= innerWidth }; })()`);
        ck(`看上風範圍 ${w}×${h}：關掉彈窗並移到扇形，說明在地圖內，沒蓋到扇形、測站或其他元件`, !v.popup && v.inMap && v.others.length === 0 && v.wedge && v.clear && v.text && v.doc, JSON.stringify(v));
        if (shot) await writeFile(path.join(ROOT, '02_data', `screenshot_upwind_${w}_map.png`), await page.screenshot());
    }

    // 強東北風：扇形往右上，測站在左下角，不能被圖例蓋住
    await page.setViewport(1280, 800, false);
    const ne = await page.evaluate(`(async () => { const w = ms => new Promise(r => setTimeout(r, ms)); map.invalidateSize({ animate: false }); const rec = national.recs.find(r => r.id === 'moenv-1'), old = [rec.ws, rec.wd]; Object.assign(rec, { ws: 11, wd: 39 }); map.closePopup(); nationalMarkers.get('moenv-1').openPopup(); await w(500); document.querySelector('button.upwind-line').click(); await w(900);
        const p = map.latLngToContainerPoint([rec.lat, rec.lng]), e = document.querySelector('.map-floating-legend'), out = { x: Math.round(p.x), y: Math.round(p.y), legend: e.offsetLeft + e.offsetWidth }; Object.assign(rec, { ws: old[0], wd: old[1] }); return out; })()`);
    ck('看上風範圍：強東北風時測站不會被圖例蓋住', ne.x - 14 >= ne.legend, JSON.stringify(ne));

    // 風的資料過期：扇形自動收掉
    const stale = await page.evaluate(`(() => { __setNow(${NOW + 5 * HOUR}); Upwind.refresh(); return Upwind.current === null && document.querySelectorAll('.leaflet-upwind-pane path').length === 0; })()`);
    ck('資料過期後扇形自動收掉', stale);
    noErrors(page, '上風範圍與玫瑰圖');
    await page.close();

    // 上線後短時間內，新的 upwind.js 可能配到瀏覽器快取的舊 rose.js（沒有 basis），或舊格式的玫瑰圖檔
    const p5 = await openPage(pages, { national: nationalApi(doc), rose: u => (u.pathname.endsWith('/1.json') ? json((({ site_since, excluded, ...d }) => ({ ...d, roses: d.roses.map(({ n_excluded, ...r }) => r) }))(fakeRoseFile('1'))) : rose(u)) });
    await p5.waitFor(waitDone);
    const mixed = await p5.evaluate(`(async () => { const w = ms => new Promise(r => setTimeout(r, ms)), show = async () => { map.closePopup(); nationalMarkers.get('moenv-1').openPopup(); await w(700); document.querySelectorAll('.nat-tabs button')[1].click(); await w(400); return document.querySelector('.nat-rose').innerText; }; const a = await show(); delete Rose.basis; const b = await show(); return { a, b }; })()`);
    ck('舊格式的玫瑰圖檔、或快取到舊的 rose.js：歷史風向分頁照常顯示', [mixed.a, mixed.b].every(t => t.includes('高濃度較常伴隨西北風') && t.includes('共 14,912 小時') && !t.includes('已排除')), JSON.stringify(mixed));
    noErrors(p5, '新舊檔案混用');
    await p5.close();

    // 真實訪客的第一次點開：目錄晚一點才到，彈窗長高後仍不能被倒數計時蓋住
    for (const delay of [60, 150, 500]) {
        const p3 = await openPage(pages, { national: nationalApi(doc), rose: async u => { await wait(delay); return rose(u); } });
        await p3.waitFor(waitDone);
        await p3.setViewport(1280, 800, false);
        const first = await p3.evaluate(`(async () => { const w = ms => new Promise(r => setTimeout(r, ms)); map.invalidateSize({ animate: false }); map.setView([22.5, 120.3], 11, { animate: false }); await w(200); const m = nationalMarkers.get('moenv-1'); m.openPopup(); await w(1500); const b = e => e.getBoundingClientRect(), t = b(document.querySelector('.map-floating-timer')), p = b(m.getPopup().getElement()); return { tabs: !!document.querySelector('.nat-tabs'), popupTop: Math.round(p.top), timerBottom: Math.round(t.bottom) }; })()`);
        ck(`第一次點開、目錄晚 ${delay} 毫秒才到：有分頁，彈窗沒被倒數計時蓋住`, first.tabs && first.popupTop >= first.timerBottom, JSON.stringify(first));
        await p3.close();
    }

    // 輪播飛行途中拖曳地圖：圓點要和底圖對齊
    const p4 = await openPage(pages, { national: nationalApi(doc), rose });
    await p4.waitFor(waitDone);
    const mouse = (type, x, y) => p4.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
    await p4.evaluate(`map.setView([25, 121.3], 9, { animate: false }); map.flyTo([24.5, 121], 13, { duration: 3 }); true`);
    await wait(900);
    await mouse('mousePressed', 400, 400);
    for (let i = 1; i <= 8; i++) { await mouse('mouseMoved', 400 - 20 * i, 400); await wait(20); }
    await mouse('mouseReleased', 240, 400);
    await wait(1500);
    const off = await p4.evaluate(`(() => { let far = 0, n = 0; map.eachLayer(l => { if (l instanceof L.CircleMarker && l._point) { n++; far = Math.max(far, l._point.distanceTo(map.latLngToLayerPoint(l.getLatLng()))); } }); return { n, far: Math.round(far), zoom: map.getZoom() }; })()`);
    ck('飛行途中拖曳地圖後，圓點仍和底圖對齊', off.n > 0 && off.far <= 1 && Number.isInteger(off.zoom), JSON.stringify(off));
    await p4.close();

    // ---- 玫瑰圖還沒發布 ----
    const p2 = await openPage(pages, { national: nationalApi(doc), rose: () => ({ status: 404, body: 'not found' }) });
    await p2.waitFor(waitDone);
    const none = await p2.evaluate(`(async () => { nationalMarkers.get('moenv-1').openPopup(); await new Promise(r => setTimeout(r, 900)); return { text: document.querySelector('.leaflet-popup-content').innerText, tabs: document.querySelectorAll('.nat-tabs').length, chip: document.getElementById('upwind-chip').innerText }; })()`);
    ck('玫瑰圖檔不存在：不顯示分頁，彈窗其他內容與上風範圍照常', none.tabs === 0 && none.text.includes('PM2.5: 60 μg/m³') && none.text.includes('24 小時趨勢') && none.chip.includes(DISCLAIMER), JSON.stringify(none));
    const errs = p2.errors.filter(e => !e.includes('404'));
    ck('玫瑰圖檔不存在：除了 404 本身沒有其他錯誤', errs.length === 0, errs.join(' | '));
    await p2.close();

    if (!process.env.AQ_ROOT) await writeFile(path.join(ROOT, '02_data', 'web_check.md'), `# 上風範圍與歷史玫瑰圖：網頁檢查\n\n由 \`node tests/run-tests.mjs\` 產生，資料是固定的測試資料。\n\n| 項目 | 結果 |\n| --- | --- |\n${log.map(([n, ok]) => `| ${n} | ${ok ? '通過' : '未通過'} |`).join('\n')}\n`);
}
