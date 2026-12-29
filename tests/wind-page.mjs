// 上風範圍加入氣象署測站的風 (需要瀏覽器)。由 run-tests.mjs 呼叫；判斷規則的案例寫到 02_data/wind_cases.csv。
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { nationalApi } from './lib/routes.mjs';
import { fakeRoseFile } from './upwind-page.mjs';

const HOUR = 3600 * 1000, DISCLAIMER = '方向提示，不是污染源判定';
const wait = ms => new Promise(r => setTimeout(r, ms));

export async function windPageChecks({ ROOT, NOW, openPage, check, noErrors, waitDone }) {
    const T = Math.floor(NOW / HOUR) * HOUR, time = new Date(T).toISOString();
    const O = { lat: 22.6, lng: 120.3 };
    // [名稱, 方位, 公里, 海拔, 風速, 風向] → 資料檔的一列
    const row = ([name, deg, km, alt, ws, wd], o = O) => [name, o.lat + km * Math.cos(deg * Math.PI / 180) / 110.57, o.lng + km * Math.sin(deg * Math.PI / 180) / (111.32 * Math.cos(o.lat * Math.PI / 180)), alt, ws, wd];
    const around = dirs => dirs.map((wd, i) => [`鄰${i + 1}`, i * 55, 2 + i, 20, 2, wd]);

    const st = (id, over) => ({ id, name: `測站${id}`, county: '高雄市', pm25: 20, aqi: 60, status: '普通', pollutant: '細懸浮微粒', pm10: 40, o3: 30, o3_8: 30, no2: 20, so2: 3, co: 0.4, ws: 2.5, wd: 315, time, ...O, ...over });
    const list = [st('1'), st('2', { lat: 23.5, ws: null, wd: null }), st('3', { lat: 24.2, wd: null }), st('4', { lat: 24.6 }), st('6', { lat: 23.1, ws: 0.6 }), st('140', { lat: 25.1, wd: 90 }), st('71', { lat: 22.1, wd: 270 }), st('50', { lat: 21.6, wd: 270 }), st('5', { lat: 21.2, wd: 135 }), st('311', { lat: 20.8, wd: 150 }), st('14', { lat: 20.4, wd: 100 }), st('203', { lat: 20, wd: 90 })];
    const doc = { source: 'test', fetchedAt: time, latest: time, count: list.length, stations: list };
    const at = lat => ({ lat, lng: O.lng });
    // 1 號：6 站只有 1 站相近；2 號：缺風，3 站一致；3 號：缺風，2 站相反；4 號：3 站都相近；6 號：弱風，旁邊有風；203 號：10 公里內沒有海拔相近的鄰站
    const windDoc = { schema_version: 1, source: 'test', fetchedAt: time, time, fields: ['name', 'lat', 'lng', 'alt', 'ws', 'wd'], stations: [
        ...around([320, 90, 100, 180, 200, 60]).map(r => row(r)), ...around([350, 10, 5]).map(r => row(r, at(23.5))), ...around([0, 180]).map(r => row(r, at(24.2))), ...around([300, 330, 315]).map(r => row(r, at(24.6))), ...around([90, 95]).map(r => row(r, at(23.1))), ...around([350, 10, 5]).map(r => row(r, at(25.1))), ...around([350, 10, 5]).map(r => row(r, at(22.1))), ...around([350, 10, 5]).map(r => row(r, at(21.6))), ...[21.2, 20.8, 20.4].flatMap(lat => around([350, 10, 5]).map(r => row(r, at(lat))))] };
    const reqs = [];
    let mode = 'ok', delay = 0;
    const wind = async u => { reqs.push(u.pathname); await wait(delay); return mode === 'ok' ? { body: JSON.stringify(windDoc), headers: { 'Content-Type': 'application/json' } } : { status: 404, body: 'not found' }; };
    const pages = [{ skip: 0, json: { value: [{ '@iot.id': 1, Thing: { name: '感測器', properties: { city: '高雄市' }, Locations: [{ location: { coordinates: [O.lng, O.lat + 0.01] } }] }, Observations: [{ result: 20, phenomenonTime: new Date(NOW - 60000).toISOString() }] }] } }];
    const rose = u => ({ body: JSON.stringify(u.pathname.endsWith('/index.json') ? { schema_version: 1, station_ids: ['1', '2', '140', '71', '50', '5', '311', '14', '203'] } : fakeRoseFile('1')), headers: { 'Content-Type': 'application/json' } });   // 有歷史風向分頁時彈窗最高
    const page = await openPage(pages, { national: nationalApi(doc), wind, rose });
    await page.waitFor(waitDone);

    // ---- 判斷規則 ----
    const own = { ws: 2, wd: 0 }, none = { ws: null, wd: null }, ok = (o, w) => o.ok && Object.entries(w).every(([k, v]) => (Array.isArray(v) ? v.includes(o[k]) : (o[k] ?? false) === v));
    const cases = [
        ['鄰站都相近', own, around([350, 10, 44, 316]), { dir: 0, n: 4, similar: 4, unsure: false }],
        ['相差剛好 45 度算相近，46 度不算', own, around([45, 46]), { n: 2, similar: 1, unsure: false }],
        ['6 站 3 站相近：不標不確定', own, around([0, 5, 355, 90, 180, 270]), { n: 6, similar: 3, unsure: false }],
        ['6 站 2 站相近 (三分之一)：標不確定，但方向仍照自己的風', own, around([0, 5, 95, 90, 180, 270]), { dir: 0, n: 6, similar: 2, unsure: true }],
        ['只有 1 站，不下判斷', own, around([180]), { n: 1, similar: 0, unsure: false }],
        ['不採用：太遠、海拔差太多、弱風、風向不定', own, [['遠', 0, 9.9, 20, 2, 180], ['超過', 90, 10.3, 20, 2, 180], ['山', 0, 3, 121, 2, 180], ['弱', 0, 3, 20, 0.9, 180], ['不定', 0, 3, 20, 3, null]], { n: 1, similar: 0, unsure: false }],
        ['山上的站只和海拔相近的站比', { ...own, id: 'moenv-64' }, [['山', 0, 3, 838, 3, 10], ['平地', 0, 3, 20, 3, 180]], { n: 1, similar: 1 }],
        ['觀測時間差超過 1 小時：不比對', own, around([180, 180, 180]), { dir: 0, n: 0, unsure: false }, 2],
        ['鄰站資料過期：不比對', own, around([180, 180, 180]), { dir: 0, n: 0, unsure: false }, 4],
        ['缺風：350 和 10 度平均是 0 度，不是 180 度', none, around([350, 10]), { dir: 0, half: 45, estimated: true, km: 7.2 }],
        ['缺風：鄰站相反，不推估', none, around([0, 180]), null, 0, '風向不一致'],
        ['缺風：只有 1 站，不推估', none, around([90]), null, 0, '無風向資料'],
        ['缺風：鄰站資料過期，不推估', none, around([90, 90]), null, 4, '無風向資料'],
        ['自己弱風：不用鄰站取代', { ws: 0.5, wd: 90 }, around([0, 0, 0]), null, 0, '風太弱'],
        ['自己的資料過期：不推估', { ...none, age: 4 }, around([0, 0, 0]), null, 0, '資料已過期'],
        ['路邊測站 (林森)：不用自己的風，改由鄰站推估', { ...own, wd: 90, id: 'moenv-140' }, around([350, 10]), { dir: 0, half: 45, estimated: true, local: '受街道影響', km: 7.2 }],
        ['路邊測站 (林森)：自己弱風也照樣由鄰站推估', { ws: 0.5, wd: 90, id: 'moenv-140' }, around([350, 10]), { dir: 0, estimated: true, local: '受街道影響' }],
        ['路邊測站 (中壢，海拔 142 公尺)：只用海拔相近的鄰站', { ws: 2, wd: 280, id: 'moenv-68' }, [['近', 0, 3, 150, 2, 40], ['近', 90, 4, 200, 2, 60], ['高', 180, 3, 300, 2, 200]], { dir: 50, n: 2, estimated: true, local: '受街道影響' }],
        ['路邊測站：鄰站不一致，不推估，也不退回自己的風', { ...own, id: 'moenv-140' }, around([0, 180]), null, 0, '受街道影響，附近測站風向不一致'],
        ['路邊測站：鄰站不足，不推估，也不退回自己的風', { ...own, id: 'moenv-140' }, around([0]), null, 0, '受街道影響，附近測站資料不足'],
        ['復興：吹北風時自己記成西風，改由鄰站推估', { ...own, wd: 270, id: 'moenv-71' }, around([350, 10]), { dir: 0, half: 45, estimated: true, local: '受周圍環境影響', km: 7.2 }],
        ['復興：自己弱風也照樣由鄰站推估', { ws: 0.5, wd: 110, id: 'moenv-71' }, around([350, 10]), { dir: 0, estimated: true, local: '受周圍環境影響' }],
        ['復興：鄰站不一致，不推估，也不退回自己的風', { ...own, id: 'moenv-71' }, around([0, 180]), null, 0, '受周圍環境影響，附近測站風向不一致'],
        ['復興：鄰站不足，不推估，也不退回自己的風', { ...own, id: 'moenv-71' }, around([0]), null, 0, '受周圍環境影響，附近測站資料不足'],
        ['鳳山：吹北風時自己記成西風，改由鄰站推估', { ...own, wd: 265, id: 'moenv-50' }, around([350, 10]), { dir: 0, half: 45, estimated: true, local: '受周圍環境影響', km: 7.2 }],
        ['鳳山：自己弱風也照樣由鄰站推估', { ws: 0.8, wd: 265, id: 'moenv-50' }, around([350, 10]), { dir: 0, estimated: true, local: '受周圍環境影響' }],
        ['鳳山：鄰站不一致，不推估，也不退回自己的風', { ...own, id: 'moenv-50' }, around([0, 180]), null, 0, '受周圍環境影響，附近測站風向不一致'],
        ['鳳山：鄰站不足，不推估，也不退回自己的風', { ...own, id: 'moenv-50' }, around([0]), null, 0, '受周圍環境影響，附近測站資料不足'],
        ['土城：不用自己的風，改由鄰站推估', { ...own, wd: 135, id: 'moenv-5' }, around([350, 10]), { dir: 0, half: 45, estimated: true, local: '受周圍環境影響', km: 7.2 }],
        ['土城：自己弱風也照樣由鄰站推估', { ws: 0.8, wd: 135, id: 'moenv-5' }, around([350, 10]), { dir: 0, estimated: true, local: '受周圍環境影響' }],
        ['土城：鄰站不一致，不推估，也不退回自己的風', { ...own, id: 'moenv-5' }, around([0, 180]), null, 0, '受周圍環境影響，附近測站風向不一致'],
        ['土城：鄰站不足，不推估，也不退回自己的風', { ...own, id: 'moenv-5' }, around([0]), null, 0, '受周圍環境影響，附近測站資料不足'],
        ['樹林：不用自己的風，改由鄰站推估', { ...own, wd: 150, id: 'moenv-311' }, around([350, 10]), { dir: 0, half: 45, estimated: true, local: '受周圍環境影響', km: 7.2 }],
        ['樹林：自己弱風也照樣由鄰站推估', { ws: 0.8, wd: 150, id: 'moenv-311' }, around([350, 10]), { dir: 0, estimated: true, local: '受周圍環境影響' }],
        ['樹林：鄰站不一致，不推估，也不退回自己的風', { ...own, id: 'moenv-311' }, around([0, 180]), null, 0, '受周圍環境影響，附近測站風向不一致'],
        ['樹林：鄰站不足，不推估，也不退回自己的風', { ...own, id: 'moenv-311' }, around([0]), null, 0, '受周圍環境影響，附近測站資料不足'],
        ['古亭：不用自己的風，改由鄰站推估', { ...own, wd: 100, id: 'moenv-14' }, around([350, 10]), { dir: 0, half: 45, estimated: true, local: '從 2026 年起逐漸偏離附近測站', km: 7.2 }],
        ['古亭：自己弱風也照樣由鄰站推估', { ws: 0.8, wd: 100, id: 'moenv-14' }, around([350, 10]), { dir: 0, estimated: true, local: '從 2026 年起逐漸偏離附近測站' }],
        ['古亭：鄰站不一致，不推估，也不退回自己的風', { ...own, id: 'moenv-14' }, around([0, 180]), null, 0, '從 2026 年起逐漸偏離附近測站，附近測站風向不一致'],
        ['古亭：鄰站不足，不推估，也不退回自己的風', { ...own, id: 'moenv-14' }, around([0]), null, 0, '從 2026 年起逐漸偏離附近測站，附近測站資料不足'],
        ['鹿谷：只隱藏歷史風向圖，上風範圍仍照自己的風', { ws: 2, wd: 90, id: 'moenv-203' }, [['山', 0, 3, 1000, 2, 80], ['山', 90, 4, 1100, 2, 100]], { dir: 90, estimated: false, local: false, n: 2 }],
        ['鹿谷：自己弱風時不畫，不拿鄰站取代', { ws: 0.5, wd: 90, id: 'moenv-203' }, [['山', 0, 3, 1000, 2, 80], ['山', 90, 4, 1100, 2, 100]], null, 0, '風太弱'],
        ['隔壁的測站 (永和、板橋) 不受影響，照自己的風', { ...own, id: 'moenv-70' }, around([350, 10]), { dir: 0, estimated: false, local: false, n: 2 }],
        ['同縣市的其他測站 (前鎮) 不受影響，照自己的風', { ...own, id: 'moenv-57' }, around([350, 10]), { dir: 0, estimated: false, local: false, n: 2 }],
        ['路邊測站：自己的資料過期，不推估', { ...own, age: 4, id: 'moenv-140' }, around([0, 0]), null, 0, '資料已過期']
    ];
    const input = cases.map(([, r, rows, , age = 0]) => [{ id: 'moenv-1', ...O, time: T - (r.age ?? 0) * HOUR, ws: r.ws, wd: r.wd, ...(r.id ? { id: r.id } : {}) }, { time: T - age * HOUR, stations: rows.map(x => row(x)).map(([name, lat, lng, alt, ws, wd]) => ({ name, lat, lng, alt, ws, wd })) }]);
    const got = await page.evaluate(`${JSON.stringify(input)}.map(([rec, src]) => { const w = Upwind.plan(rec, ${NOW}, src); return { ...w, n: w.near?.length ?? 0, near: undefined }; })`);
    const rows = cases.map(([name, , , want, , reason], i) => [name, want ? JSON.stringify(want) : `不畫（${reason}）`, got[i].ok ? JSON.stringify(got[i]) : `不畫（${got[i].reason}）`, want ? ok(got[i], want) : !got[i].ok && got[i].reason.includes(reason)]);
    if (!process.env.AQ_ROOT) await writeFile(path.join(ROOT, '02_data', 'wind_cases.csv'), '\ufeff' + [['案例', '預期', '結果', '通過'], ...rows].map(r => r.map(v => (/[",]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : v)).join()).join('\n') + '\n');
    check(`氣象署的風：${rows.length} 個判斷案例全部符合`, rows.every(r => r[3]), JSON.stringify(rows.filter(r => !r[3])));

    // ---- 畫面 ----
    check('沒點國家測站前不下載氣象署的風', reqs.length === 0, JSON.stringify(reqs));
    const read = `(() => { const c = document.getElementById('upwind-chip'); return { chip: c.classList.contains('open') ? c.innerText : '', wedge: document.querySelectorAll('.leaflet-upwind-pane path').length, arrows: [...document.querySelectorAll('.upwind-arrow svg')].map(e => +e.dataset.similar), turn: [...document.querySelectorAll('.upwind-arrow polygon')].map(e => e.getAttribute('transform')), popup: document.querySelector('.leaflet-popup-content')?.innerText ?? '' }; })()`;
    const open = async (p, id, ms = 700) => { await p.evaluate(`map.closePopup(); nationalMarkers.get('moenv-${id}').openPopup(); true`); await wait(ms); return p.evaluate(read); };
    const o1 = await open(page, 1);
    check('鄰站多半不同向：寫出方向不確定、幾站相近、最近的站、距離與兩邊的時間，扇形仍照自己的風', o1.wedge === 1 && ['（方向不確定）', '西北風', '風：本站 16:00', '氣象署 16:00', '10 公里內 6 站：1 站風向相近、5 站不同（橘色箭頭），最近 鄰1 2.0 公里', DISCLAIMER].every(t => o1.chip.includes(t)) && o1.popup.includes('上風範圍不確定（'), JSON.stringify(o1));
    check('每個採用的鄰站畫一個箭頭，指向風吹去的方向，相近與不同分得出來', o1.arrows.join() === '1,0,0,0,0,0' && o1.turn[0] === 'rotate(140)' && o1.turn[1] === 'rotate(270)', JSON.stringify([o1.arrows, o1.turn]));
    const o2 = await open(page, 2);
    check('自己沒有風：由附近 3 站推估，寫明是推估、哪些站、時間', o2.wedge === 1 && ['北風（2°）', '由附近 3 個氣象署測站推估', '16:00', '最近 鄰1 2.0 公里', DISCLAIMER].every(t => o2.chip.includes(t)) && o2.popup.includes('推估的上風範圍') && o2.popup.includes('風: 無資料'), JSON.stringify(o2));
    const o3 = await open(page, 3), o4 = await open(page, 4), o5 = await open(page, 6);
    check('自己沒有風、鄰站又不一致：不畫，彈窗說明原因', o3.wedge === 0 && o3.arrows.length === 0 && o3.chip === '' && o3.popup.includes('附近測站風向不一致'), JSON.stringify(o3));
    check('鄰站都相近：不標不確定', o4.wedge === 1 && !o4.chip.includes('不確定') && o4.chip.includes('3 站：風向都相近') && o4.arrows.join() === '1,1,1', JSON.stringify(o4));
    check('自己弱風：維持不畫', o5.wedge === 0 && o5.popup.includes('風太弱'), JSON.stringify(o5));
    const o6 = await open(page, 140), tabs = await page.evaluate(`document.querySelectorAll('.nat-tabs').length`);
    await open(page, 2);
    const tabs2 = await page.evaluate(`document.querySelectorAll('.nat-tabs').length`);
    check('路邊測站：上風範圍照鄰站推估並寫明原因，彈窗仍顯示實測的風', o6.wedge === 1 && ['北風（2°）', '本站的風受街道影響，改由附近 3 個氣象署測站推估', '最近 鄰1 2.0 公里', DISCLAIMER].every(t => o6.chip.includes(t)) && o6.popup.includes('推估的上風範圍') && o6.popup.includes('東風'), JSON.stringify(o6));
    check('路邊測站：目錄裡有玫瑰圖也不顯示歷史風向分頁，其他站照常', tabs === 0 && tabs2 === 1, JSON.stringify([tabs, tabs2]));
    const o7 = await open(page, 71), tabs3 = await page.evaluate(`document.querySelectorAll('.nat-tabs').length`);
    check('復興：上風範圍照鄰站推估、原因寫周圍環境，不顯示歷史風向分頁，彈窗仍顯示實測的風', o7.wedge === 1 && tabs3 === 0 && ['北風（2°）', '本站的風受周圍環境影響，改由附近 3 個氣象署測站推估', DISCLAIMER].every(t => o7.chip.includes(t)) && o7.popup.includes('推估的上風範圍') && o7.popup.includes('西風'), JSON.stringify([o7, tabs3]));
    const o8 = await open(page, 50), tabs4 = await page.evaluate(`document.querySelectorAll('.nat-tabs').length`);
    check('鳳山：上風範圍照鄰站推估、原因寫周圍環境，不顯示歷史風向分頁，彈窗仍顯示實測的風', o8.wedge === 1 && tabs4 === 0 && ['北風（2°）', '本站的風受周圍環境影響，改由附近 3 個氣象署測站推估', DISCLAIMER].every(t => o8.chip.includes(t)) && o8.popup.includes('推估的上風範圍') && o8.popup.includes('西風'), JSON.stringify([o8, tabs4]));
    for (const [id, name, why, wd] of [[5, '土城', '受周圍環境影響', '東南風'], [311, '樹林', '受周圍環境影響', '東南東風|南南東風'], [14, '古亭', '從 2026 年起逐漸偏離附近測站', '東風']]) {
        const o = await open(page, id), n = await page.evaluate(`document.querySelectorAll('.nat-tabs').length`);
        check(`${name}：上風範圍照鄰站推估並寫出自己的原因，不顯示歷史風向分頁，彈窗仍顯示實測的風`, o.wedge === 1 && n === 0 && ['北風（2°）', `本站的風${why}，改由附近 3 個氣象署測站推估`, DISCLAIMER].every(t => o.chip.includes(t)) && o.popup.includes('推估的上風範圍') && wd.split('|').some(t => o.popup.includes(t)), JSON.stringify([o, n]));
    }
    const lugu = await open(page, 203), tabs5 = await page.evaluate(`document.querySelectorAll('.nat-tabs').length`);
    check('鹿谷：不顯示歷史風向分頁並寫明原因，上風範圍照自己的風、不寫受周圍環境影響', lugu.wedge === 1 && tabs5 === 0 && lugu.chip.includes('東風') && lugu.chip.includes('風：本站 16:00') && lugu.popup.includes('看上風範圍') && lugu.popup.includes('歷史風向圖暫不顯示：混到搬來鹿谷之前的資料') && !/影響|推估|偏離/.test(lugu.popup + lugu.chip), JSON.stringify([lugu, tabs5]));
    check('箭頭不擋點擊；10 分鐘內只下載一次', reqs.length === 1 && await page.evaluate(`[...document.querySelectorAll('.leaflet-upwind-pane, .upwind-arrow')].every(e => getComputedStyle(e).pointerEvents === 'none')`), String(reqs.length));
    await open(page, 1);
    check('按 × 後箭頭一起收掉', await page.evaluate(`(() => { document.querySelector('.upwind-close').click(); return document.querySelectorAll('.upwind-arrow').length === 0; })()`));

    // ---- 版面：字最多的情況 ----
    for (const [w, h, mobile] of [[1280, 800, false], [375, 667, true], [320, 568, true]]) {
        await page.setViewport(w, h, mobile);
        await page.evaluate(`map.invalidateSize({ animate: false }); map.setView([22.6, 120.3], 11, { animate: false }); true`);
        for (const id of [1, 2, 140, 71, 14, 203]) {
            await open(page, id);
            const v = await page.evaluate(`(async () => { const c0 = document.querySelector('.leaflet-popup-content'), scroll = c0.scrollHeight <= c0.clientHeight; document.querySelector('button.upwind-line').click(); await new Promise(r => setTimeout(r, 900)); const b = e => e.getBoundingClientRect(), m = b(map.getContainer()), c = b(document.getElementById('upwind-chip')), hit = (p, q) => p.left < q.right && q.left < p.right && p.top < q.bottom && q.top < p.bottom, g = b(document.querySelector('.leaflet-upwind-pane path'));
                const others = ['.map-floating-timer', '.map-floating-legend', '.leaflet-control-attribution', '.leaflet-control-zoom'].filter(s => { const e = document.querySelector(s); return e && getComputedStyle(e).visibility !== 'hidden' && hit(c, b(e)); });
                return { scroll, inMap: c.left >= m.left && c.right <= m.right && c.bottom <= m.bottom, chipH: Math.round(c.height), others, wedgeIn: g.left >= m.left - 1 && g.right <= m.right + 1 && g.top >= m.top - 1 && g.bottom <= m.bottom + 1, clear: !hit(c, g), arrowsIn: [...document.querySelectorAll('.upwind-arrow')].every(e => { const a = b(e); return a.left >= m.left && a.right <= m.right && a.top >= m.top && !hit(a, c); }), doc: document.documentElement.scrollWidth <= innerWidth }; })()`);
            check(`${{ 1: '方向不確定', 2: '推估', 140: '路邊測站推估', 71: '復興推估', 14: '古亭推估', 203: '鹿谷' }[id]}的說明 ${w}×${h}：彈窗不用捲動，說明在地圖內，沒蓋到扇形、鄰站箭頭或其他元件，沒有橫向捲動`, v.scroll && v.inMap && v.others.length === 0 && v.wedgeIn && v.clear && v.arrowsIn && v.doc, JSON.stringify(v));
            if (process.argv.includes('--save-screenshots')) await writeFile(path.join(ROOT, '02_data', `screenshot_upwind_${w}_${{ 1: 'unsure', 2: 'estimated', 140: 'street', 71: 'fuxing', 14: 'guting', 203: 'lugu' }[id]}.png`), await page.screenshot());
        }
    }
    noErrors(page, '氣象署的風');
    await page.close();

    // ---- 時間對不上、風資料晚到、抓不到 ----
    const pOld = await openPage(pages, { national: nationalApi(doc), wind: () => ({ body: JSON.stringify({ ...windDoc, time: new Date(T - 2 * HOUR).toISOString() }), headers: { 'Content-Type': 'application/json' } }) });
    await pOld.waitFor(waitDone);
    const old = await open(pOld, 1);
    check('氣象署的風差了 2 小時：不比對，並寫明時間', old.wedge === 1 && old.arrows.length === 0 && old.chip.includes('氣象署的風是 14:00，時間差太多，沒有比對'), JSON.stringify(old));
    await pOld.close();
    delay = 600;
    const p2 = await openPage(pages, { national: nationalApi(doc), wind });
    await p2.waitFor(waitDone);
    const early = await open(p2, 2, 250);
    await wait(1200);
    const late = await p2.evaluate(read);
    check('自己沒有風、氣象署的風晚到：彈窗先說明無風向，到了再補上推估', early.wedge === 0 && early.popup.includes('無風向資料') && late.wedge === 1 && late.popup.includes('推估的上風範圍'), JSON.stringify([early, late]));
    await p2.close();
    delay = 0; mode = 'missing';
    const p3 = await openPage(pages, { national: nationalApi(doc), wind });
    await p3.waitFor(waitDone);
    const f1 = await open(p3, 1), f2 = await open(p3, 2), f3 = await open(p3, 140), f4 = await open(p3, 71), f5 = await open(p3, 50);
    check('抓不到氣象署的風：路邊測站不畫，也不退回自己的風', f3.wedge === 0 && f3.popup.includes('本站的風受街道影響') && [f4, f5].every(f => f.wedge === 0 && f.popup.includes('本站的風受周圍環境影響')), JSON.stringify([f3, f4, f5]));
    check('抓不到氣象署的風：退回只用測站自己的風，並寫明沒有比對', f1.wedge === 1 && f1.arrows.length === 0 && f1.chip.includes('西北風') && f1.chip.includes('9.0 公里') && f1.chip.includes('氣象署風資料暫時無法取得') && !f1.chip.includes('不確定') && f2.wedge === 0 && f2.popup.includes('無風向資料'), JSON.stringify([f1, f2]));
    const errs = p3.errors.filter(e => !e.includes('404'));
    check('抓不到氣象署的風：除了 404 本身沒有其他錯誤', errs.length === 0, errs.join(' | '));
    await p3.close();
}
