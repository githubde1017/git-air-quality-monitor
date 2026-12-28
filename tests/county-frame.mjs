// 選縣市後的運鏡範圍 (需要瀏覽器)。由 run-tests.mjs 呼叫。
// 2026-12-29 實例：20 個標「臺北市」的感測器座標在屏東測站，選臺北市時地圖縮到全島；南投縣、彰化縣、新竹縣、苗栗縣也有類似的站。
import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import path from 'node:path';
import { normalize } from '../tools/fetch-rain.mjs';

// 標錯的實例 (公開網站實看，座標為鄰近國家測站或地圖目測)：[標示縣市, 筆數, 緯度, 經度]
const MISLABELED = [
    ['臺北市', 20, 22.67308, 120.48803],   // 屏東
    ['南投縣', 1, 25.012972, 121.458664],  // 板橋
    ['彰化縣', 1, 24.696907, 120.89869],   // 頭份
    ['彰化縣', 1, 24.61, 120.79],          // 後龍
    ['新竹縣', 1, 24.99471, 121.30501],    // 桃園
    ['苗栗縣', 1, 24.162197, 120.61692],   // 西屯
    ['苗栗縣', 1, 23.45, 121.0]            // 玉山附近
];
const FAR_ISLANDS = ['東沙島', '南沙島', '彭佳嶼'];   // 離本島或主島很遠，不拉開運鏡

// 攔下 flyToBounds，只記錄要飛去的範圍，不等動畫
const SPY = `window.flown = null; window.realFly = map.flyToBounds.bind(map);
    map.flyToBounds = b => { const x = L.latLngBounds(b); window.flown = [x.getSouth(), x.getWest(), x.getNorth(), x.getEast()]; return map; }; true`;

export async function countyFrameChecks({ ROOT, NOW, openPage, check, noErrors, waitDone }) {
    const raw = JSON.parse(gunzipSync(await readFile(path.join(ROOT, 'tests/fixtures/cwa-O-A0002-001-real-20261228.json.gz'))).toString('utf8'));
    const { stations } = normalize(raw);
    const near = stations.filter(s => !FAR_ISLANDS.includes(s.name));
    const counties = [...new Set(stations.map(s => s.county))];
    check('運鏡測試資料：真實雨量站涵蓋 22 縣市與 3 個遠島', counties.length === 22 && stations.length - near.length === 3, `${counties.length} 縣市，${stations.length} 站`);

    // 微型感測器：以真實雨量站的縣市與座標當作標示正確的感測器，再加上標錯的實例
    let id = 0;
    const item = (city, lat, lng, name) => ({
        '@iot.id': ++id, Thing: { name, properties: { city }, Locations: [{ location: { coordinates: [lng, lat] } }] },
        Observations: [{ result: 10, phenomenonTime: new Date(NOW - 60000).toISOString() }]
    });
    const good = near.map(s => item(s.county, s.lat, s.lng, s.name));
    const bad = MISLABELED.flatMap(([city, n, lat, lng]) => Array.from({ length: n }, () => item(city, lat, lng, '標錯')));
    const json = v => () => ({ body: JSON.stringify(v), headers: { 'Content-Type': 'application/json' } });
    const page = await openPage([{ skip: 0, json: { value: [...bad, ...good] } }], {
        rain: json({ source: 'test', latest: stations[0].time, count: stations.length, stations }),
        rainForecast: json({ fetchedAt: '2026-12-12T07:55:00.000Z', nowcast: { issuedAt: '2026-12-12T07:40:00.000Z', validTo: '2026-12-12T08:40:00.000Z' }, pop: null, towns: [], stations: {} })
    });
    await page.waitFor(waitDone);
    await page.evaluate(SPY);

    const pick = (sel, city) => page.evaluate(`(() => { flown = null; const s = document.getElementById('${sel}'); s.value = ${JSON.stringify(city)}; s.dispatchEvent(new Event('change'));
        return { value: s.value, flown, area: countyArea(${JSON.stringify(city)}) }; })()`);
    // 飛去的範圍不超出縣市範圍，且標示正確的站全部看得到
    const judge = (r, pts) => r.flown && r.area && r.flown[0] >= r.area[0] && r.flown[1] >= r.area[1] && r.flown[2] <= r.area[2] && r.flown[3] <= r.area[3]
        && pts.every(s => s.lat >= r.flown[0] && s.lat <= r.flown[2] && s.lng >= r.flown[1] && s.lng <= r.flown[3]);

    for (const [mode, sel] of [['空品', 'city-select'], ['雨量', 'rain-county']]) {
        if (mode === '雨量') {
            await page.evaluate(`document.getElementById('mode-rain').click(); true`);
            await page.waitFor(`Rain.state.active && Rain.state.recs.length > 0`, { timeout: 10000 });
        }
        const wrong = [];
        for (const c of counties) {
            const r = await pick(sel, c);
            if (r.value !== c || !judge(r, near.filter(s => s.county === c))) wrong.push(`${c} ${JSON.stringify(r.flown)}`);
        }
        check(`${mode}：22 縣市逐一選，運鏡都不超出該縣市，標示正確的站全部在畫面內`, wrong.length === 0, wrong.join('；'));
        if (mode === '雨量') {
            const v = await page.evaluate(`(() => { const s = document.getElementById('rain-county'); s.value = '高雄市'; s.dispatchEvent(new Event('change'));
                return { drawn: ['東沙島', '南沙島'].every(n => Rain.state.recs.some(r => r.name === n && r.county === '高雄市')), markers: Rain.layer().getLayers().length, want: Rain.state.recs.filter(r => r.county === '高雄市').length }; })()`);
            check('雨量：高雄市的東沙島、南沙島不拉開運鏡，但仍畫在地圖上', v.drawn && v.markers === v.want, JSON.stringify(v));
            await page.evaluate(`document.getElementById('mode-air').click(); true`);
        }
    }

    const popup = await page.evaluate(`(() => { selectedCity = '所有'; applyFilters(false); const all = [...stations.values()]; const NOTE = '位置或縣市可能有誤';
        const noted = all.filter(r => buildPopup(r).textContent.includes(NOTE));
        return { noted: noted.length, wrongNoted: noted.filter(r => r.name !== '標錯').length, drawn: all.filter(r => r.name === '標錯').every(r => r.onMap),
            text: buildPopup(all.find(r => r.name === '標錯')).textContent }; })()`);
    check('標錯的感測器仍畫在地圖上，彈窗註明座標和標示的縣市不符；標示正確的站都不加註', popup.noted === bad.length && popup.wrongNoted === 0 && popup.drawn
        && popup.text.includes('※ 資料源標示為臺北市，但座標不在臺北市'), JSON.stringify(popup));

    // 篩選後只剩標錯的站：看該縣市，不飛去標錯的位置；查不到範圍的名稱照原本方式
    const only = await page.evaluate(`(() => { for (const r of stations.values()) if (r.name !== '標錯') r.level = '普通';
        selectedCity = '臺北市'; selectedQuality = '良好'; flown = null; applyFilters(true); const a = flown;
        return { a, area: countyArea('臺北市'), tai: countyArea('台北市') === countyArea('臺北市'), odd: ['所有', '', 'constructor', '<img>'].map(n => countyFrame(n, [[0, 0]])) }; })()`);
    check('縣市篩選後只剩標錯的站：地圖仍移到該縣市', JSON.stringify(only.a) === JSON.stringify(only.area), JSON.stringify(only));
    check('「台」「臺」視為相同；查不到範圍的名稱不套用', only.tai && only.odd.every(v => v === null), JSON.stringify(only.odd));

    // 真的飛一次：臺北市停下來後在臺北，且比全島近得多
    const real = await page.evaluate(`(async () => { map.flyToBounds = realFly; map.setView(DEFAULT_VIEW.center, DEFAULT_VIEW.zoom, { animate: false }); selectedQuality = '所有'; applyFilters(true);
        await new Promise(r => { map.once('moveend', r); setTimeout(r, 4000); }); const c = map.getCenter(); return { lat: +c.lat.toFixed(2), lng: +c.lng.toFixed(2), zoom: map.getZoom() }; })()`);
    check('選臺北市：地圖停在臺北，不是全島', real.zoom >= 11 && Math.abs(real.lat - 25.08) < 0.05 && Math.abs(real.lng - 121.56) < 0.05, JSON.stringify(real));
    noErrors(page, '縣市運鏡');
    await page.close();
}
