// 定位流程 (需要瀏覽器)。由 run-tests.mjs 呼叫。
// 2026-12-28 Android 回報：只試一次、只等 10 秒就逾時，狀態列還顯示英文原始錯誤。
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { normalize } from '../tools/fetch-rain.mjs';

const FAIL_TEXT = '❌ 找不到你的位置，地圖留在原處，輪播已暫停。請確認手機的定位功能已開啟，到窗邊或戶外再按一次「定位」；也可以用縣市選單找測站';

// 假的瀏覽器定位：plan 依序決定每次呼叫的結果；{ code } 失敗、{ acc, ageMs } 成功、'hang' 不回應 (回應函式留在 geo.pending)
const FAKE = `
    window.geo = { calls: [], plan: [], pending: [] };
    window.geoOk = (ok, s) => ok({ coords: { latitude: 24.015, longitude: 121.015, accuracy: s.acc }, timestamp: Date.now() - (s.ageMs || 0) });
    Object.defineProperty(navigator.geolocation, 'getCurrentPosition', { configurable: true, value: (ok, err, opt) => {
        const step = geo.plan[geo.calls.length];
        geo.calls.push({ high: opt.enableHighAccuracy, timeout: opt.timeout, maxAge: opt.maximumAge });
        if (step === 'hang') { geo.pending.push({ ok, err }); return; }
        setTimeout(() => step.code ? err({ code: step.code, message: step.code === 1 ? 'User denied Geolocation' : 'Timeout expired' }) : geoOk(ok, step), 60);
    } });
    window.locStart = (plan, view = [25.03, 121.56], zoom = 13) => {
        geo.calls.length = geo.pending.length = 0; geo.plan = plan;
        pinnedLog = null; map.closePopup(); map.stop(); map.setView(view, zoom, { animate: false });
        if (window.userMarker) { map.removeLayer(userMarker); window.userMarker = null; }
        if (window.userAccuracy) { map.removeLayer(userAccuracy); window.userAccuracy = null; }
        const b = document.getElementById('locate-btn'); b.classList.remove('searching');
        document.getElementById('auto-play-check').checked = true;
        b.click();
    };
    window.locState = () => ({ calls: geo.calls.length, btn: document.getElementById('locate-btn').textContent, searching: document.getElementById('locate-btn').classList.contains('searching'),
        summary: document.getElementById('station-status-summary').innerText, play: document.getElementById('auto-play-check').checked,
        lat: +map.getCenter().lat.toFixed(3), lng: +map.getCenter().lng.toFixed(3), zoom: map.getZoom(), marker: !!window.userMarker, circle: window.userAccuracy ? userAccuracy.getRadius() : null,
        popup: document.querySelector('.leaflet-popup-content')?.textContent || '',
        listeners: (map._events.locationfound || []).length + (map._events.locationerror || []).length });
    window.nap = ms => new Promise(r => setTimeout(r, ms)); true`;

export async function locateChecks({ ROOT, openPage, check, noErrors, waitDone, pages }) {
    const { stations } = normalize(JSON.parse(await readFile(path.join(ROOT, 'tests/fixtures/cwa-O-A0002-001.json'), 'utf8')));
    const json = v => () => ({ body: JSON.stringify(v), headers: { 'Content-Type': 'application/json' } });
    const forecast = { fetchedAt: '2026-12-12T07:55:00.000Z', nowcast: { issuedAt: '2026-12-12T07:40:00.000Z', validTo: '2026-12-12T08:40:00.000Z' },
        pop: { fetchedAt: '2026-12-12T07:55:00.000Z', start: '2026-12-12T04:00:00.000Z', stepHours: 3, count: 32 }, towns: [], stations: {} };
    const page = await openPage(pages, { rain: json({ source: 'test', latest: '2026-12-12T07:50:00.000Z', count: stations.length, stations }), rainForecast: json(forecast) });
    await page.waitFor(waitDone);
    await page.evaluate(FAKE);
    const run = js => page.evaluate(`(async () => { ${js} })()`);
    const s = JSON.stringify;

    // 兩種模式各跑一次相同流程
    for (const mode of ['空品', '雨量']) {
        if (mode === '雨量') {
            await page.evaluate(`document.getElementById('mode-rain').click(); true`);
            await page.waitFor(`Rain.state.active && Rain.state.recs.length > 0`, { timeout: 10000 });
        }
        const title = mode === '空品' ? '你附近的空氣' : '你附近的雨量';

        const ok2 = await run(`locStart([{ code: 3 }, { acc: 25 }]); await nap(90); const mid = locState(); await nap(500); return { mid, end: locState(), opts: geo.calls };`);
        check(`${mode}：第一次逾時後換高精度再試，第二次成功就顯示位置與附近摘要`,
            ok2.end.calls === 2 && ok2.end.btn === '✅ 已定位' && !ok2.end.searching && ok2.end.marker && ok2.end.lat === 24.015 && ok2.end.lng === 121.015 && ok2.end.zoom === 15
            && ok2.end.popup.includes(title) && !ok2.end.popup.includes('誤差') && ok2.end.summary.includes('✅ 已取得你的位置（誤差約 30 公尺）') && ok2.end.listeners === 0, s(ok2.end));
        check(`${mode}：等待第二次時仍顯示定位中，狀態列說明還在找、最多再等 20 秒`,
            ok2.mid.searching && ok2.mid.btn === '🛰️ 定位中' && ok2.mid.summary.startsWith('🛰️ 還在找你的位置，改用高精度再試一次，最多再等 20 秒'), s(ok2.mid));
        check(`${mode}：兩次的設定：先低精度 10 秒，再高精度 20 秒，都接受 5 分鐘內的位置`,
            s(ok2.opts) === s([{ high: false, timeout: 10000, maxAge: 300000 }, { high: true, timeout: 20000, maxAge: 300000 }]), s(ok2.opts));

        const fail = await run(`locStart([{ code: 3 }, { code: 3 }, { code: 3 }]); await nap(500); const a = locState(); await nap(2200); return { a, later: locState() };`);
        check(`${mode}：兩次都逾時就停止，中文說明怎麼做，不顯示英文錯誤，地圖留在原處`,
            fail.a.calls === 2 && fail.a.btn === '❌ 失敗' && fail.a.summary === FAIL_TEXT && !/[A-Za-z]/.test(fail.a.summary) && fail.a.play === false
            && fail.a.lat === 25.03 && fail.a.lng === 121.56 && fail.a.zoom === 13 && !fail.a.marker && fail.a.listeners === 0, s(fail.a));
        check(`${mode}：失敗後不再自己重試，按鈕恢復可再按`, fail.later.calls === 2 && fail.later.btn === '📍 定位' && !fail.later.searching, s(fail.later));

        const denied = await run(`locStart([{ code: 1 }, { acc: 20 }]); await nap(500); return locState();`);
        check(`${mode}：被拒絕時不試第二次，回台灣全圖、暫停輪播、說明怎麼開權限`,
            denied.calls === 1 && denied.btn === '🚫 未授權' && denied.lat === 23.6 && denied.lng === 121 && denied.zoom === 7 && denied.play === false && denied.summary.includes('未取得定位權限') && denied.listeners === 0, s(denied));

        const coarse = await run(`locStart([{ acc: 3200, ageMs: 130000 }]); await nap(600); return locState();`);
        check(`${mode}：位置粗略時畫出誤差範圍、地圖縮小，彈窗與狀態列寫出誤差與幾分鐘前`,
            coarse.calls === 1 && coarse.circle === 3200 && coarse.zoom < 15 && coarse.popup.includes(title) && coarse.popup.includes('※ 你的位置誤差約 3.2 公里，附近測站僅供參考')
            && coarse.summary.includes('誤差約 3.2 公里，2 分鐘前的位置'), s(coarse));
    }
    await page.evaluate(`document.getElementById('mode-air').click(); true`);

    const deny2 = await run(`locStart([{ code: 3 }, { code: 1 }]); await nap(500); return locState();`);
    check('第二次才被拒絕：照被拒絕處理，不再試', deny2.calls === 2 && deny2.btn === '🚫 未授權' && deny2.zoom === 7, s(deny2));
    const unavailable = await run(`locStart([{ code: 2 }, { acc: 25 }]); await nap(500); return locState();`);
    check('暫時拿不到位置 (code 2) 也換高精度再試一次', unavailable.calls === 2 && unavailable.btn === '✅ 已定位', s(unavailable));

    const clicks = await run(`const b = document.getElementById('locate-btn'); locStart(['hang', { acc: 25 }]); b.click(); b.click(); const first = locState();
        geo.pending[0].err({ code: 3, message: 'Timeout expired' }); b.click(); b.click(); const second = locState(); await nap(400); return { first, second, end: locState() };`);
    check('重複點擊：兩次等待期間再按都被忽略，請求與監聽不累積',
        clicks.first.calls === 1 && clicks.first.listeners === 2 && clicks.second.calls === 2 && clicks.second.listeners === 2 && clicks.end.calls === 2 && clicks.end.btn === '✅ 已定位' && clicks.end.listeners === 0, s(clicks));

    // 一直沒回應 (授權視窗沒按)：到上限就停；晚到的結果不移動地圖。上限縮短成 300 毫秒來測
    const hang = await run(`const keep = LOCATE.attempts.map(a => a.giveUpMs); LOCATE.attempts.forEach(a => { a.giveUpMs = 300; });
        locStart(['hang', { acc: 25 }]); await nap(150); const wait = locState(); await nap(350); const stop = locState();
        geoOk(geo.pending[0].ok, { acc: 25 }); await nap(200); const late = locState();
        LOCATE.attempts.forEach((a, i) => { a.giveUpMs = keep[i]; }); return { wait, stop, late, keep };`);
    check('瀏覽器一直沒回應：第一次最多等 60 秒、第二次 25 秒就停止並說明授權視窗，按鈕不會卡住',
        s(hang.keep) === '[60000,25000]' && hang.wait.searching && hang.wait.summary.includes('請按允許') && hang.stop.btn === '❌ 失敗' && !hang.stop.searching && hang.stop.calls === 1 && hang.stop.listeners === 0
        && hang.stop.summary.includes('如果畫面上有詢問位置的視窗，請先按允許'), s(hang));
    check('放棄後才晚到的位置：不移動地圖、不加標記', hang.late.lat === 25.03 && hang.late.lng === 121.56 && hang.late.zoom === 13 && !hang.late.marker, s(hang.late));

    const pinned = await run(`locStart(['hang']); addLog('📡 同步中...'); const t = locState().summary; geo.pending[0].err({ code: 1, message: 'x' }); return t;`);
    check('等待定位時，同步訊息接在下面，不蓋掉「正在取得你的位置」', pinned.startsWith('🛰️ 正在取得你的位置') && pinned.includes('同步中'), pinned);
    noErrors(page, '定位流程');
    await page.close();

    const small = await openPage(pages);
    await small.waitFor(waitDone);
    await small.setViewport(393, 813);
    await small.evaluate(FAKE);
    const cover = await small.evaluate(`(async () => { map.invalidateSize(); const vis = () => getComputedStyle(document.querySelector('.map-floating-legend')).visibility;
        locStart([{ acc: 3200 }]); await nap(600); const open = vis(); map.closePopup(); await nap(100); return { open, closed: vis() }; })()`);
    check('手機寬度：定位彈窗開著時圖例先藏起來，不蓋住誤差說明；關掉就恢復', cover.open === 'hidden' && cover.closed === 'visible', s(cover));
    noErrors(small, '手機寬度定位');
    await small.close();

    // 用瀏覽器真的定位功能 (模擬座標) 走一次，不用假的 getCurrentPosition
    const real = await openPage(pages);
    await real.waitFor(waitDone);
    await real.conn.send('Browser.grantPermissions', { permissions: ['geolocation'] });
    await real.send('Emulation.setGeolocationOverride', { latitude: 24.015, longitude: 121.015, accuracy: 40 });
    await real.evaluate(`document.getElementById('locate-btn').click(); true`);
    await real.waitFor(`document.getElementById('locate-btn').textContent === '✅ 已定位'`, { timeout: 15000, interval: 50 });
    const r = await real.evaluate(`({ lat: +map.getCenter().lat.toFixed(3), summary: document.getElementById('station-status-summary').innerText, popup: document.querySelector('.leaflet-popup-content')?.textContent || '' })`);
    check('瀏覽器真的定位功能（模擬座標）：走完整流程成功', r.lat === 24.015 && r.summary.includes('誤差約 40 公尺') && r.popup.includes('你附近的空氣'), s(r));
    await real.conn.send('Browser.resetPermissions');
    noErrors(real, '真實定位功能');
    await real.close();
}
