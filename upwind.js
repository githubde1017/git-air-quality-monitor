// --- 上風範圍與歷史污染玫瑰圖 (v3.17.0) ---
// 點國家測站時，用最近一小時的風往來向畫扇形，標出範圍內也偏高的微型感測器。這是方向提示，不是污染源判定。
// 方向以測站自己的風為準；附近的氣象署測站用來檢查這個方向可不可靠。測站沒有風的資料，或風受周圍影響 (LOCAL_WIND) 時，才由附近測站推估。
// 沿用 scripts.js 的 map、national、stations、windText、isStale、nationalRepo、fetchPage；畫法在 rose.js。
const Upwind = (() => {
    // 都是起始值，不是法規或文獻值
    const HALF_DEG = 30;               // 扇形左右各幾度
    const MIN_WS = 1;                  // m/s，低於此值風向不可靠
    const MIN_KM = 2, MAX_KM = 10;     // 半徑：風速 × 1 小時，限制在這個範圍
    const HIGH_PM25 = 35;              // μg/m³，測站與感測器的偏高門檻
    const HIGH_RATIO = 1.5;            // 感測器還要達到附近中位數的幾倍
    const LOCAL_KM = 10;               // 附近中位數的範圍
    const REFRESH_MS = 5000;           // 顯示中定時重算：感測器分頁陸續載入、資料過期都會反映
    // 氣象署測站的採用條件與判斷門檻：依 02_data/wind_check.md 的比對結果訂的
    const NEAR_KM = 10, NEAR_ALT = 100;   // 距離與海拔差的上限；高差超過 100 公尺時風向常不同
    const SIMILAR_DEG = 45;               // 和測站的風向相差多少以內算相近
    const MIN_NEAR = 2;                   // 至少幾站才下判斷
    const UNSURE_SHARE = 1 / 3;           // 相近的站不超過這個比例：方向標為不確定
    const EST_HALF_DEG = 45, EST_AGREE = 0.7;   // 推估的扇形畫寬一點；各站風向的一致度 (0–1) 低於此值就不推估
    // 風向不能代表大範圍的測站，值是畫面上接在「本站的風」後面的原因。依據 02_data/street_wind.md。
    // 68 中壢、140 林森：街道近地面的回流，風向成鏡像；50 鳳山、71 復興：只量得到東西向，南北風被擋住；5 土城、311 樹林：三年都和鄰站對不上，推測是遮蔽
    // 14 古亭不是環境的問題：2026 年才逐步偏離鄰站 (相近的時數 99% → 35%)。等 2026-12 以後的歷史資料確認恢復，就把它從這裡拿掉
    // 這幾站的上風範圍由附近測站推估，歷史風向圖也不顯示 (圖是用它們自己的風算的，方向會錯)
    const LOCAL_WIND = new Map([['68', '受街道影響'], ['140', '受街道影響'], ['5', '受周圍環境影響'], ['50', '受周圍環境影響'], ['71', '受周圍環境影響'], ['311', '受周圍環境影響'], ['14', '從 2026 年起逐漸偏離附近測站']]);
    // 只隱藏歷史風向圖、上風範圍照常用自己的風，值是彈窗寫的原因。203 鹿谷是移動測站，2025-05-01 才從臺南麻豆搬來，編號沒變，圖有 77% 的時數是麻豆的。只用搬遷後的資料重算後就拿掉
    const NO_ROSE = new Map([['203', '歷史風向圖暫不顯示：混到搬來鹿谷之前的資料']]);
    const siteNo = rec => rec.id.replace(/^moenv-/, ''), localWhy = rec => LOCAL_WIND.get(siteNo(rec));
    const WIND_GAP_MS = 60 * 60 * 1000;   // 兩邊的觀測時間最多差多少才比對
    const WIND_URL = window.CWA_WIND_URL || `https://raw.githubusercontent.com/${nationalRepo()}/rain-data/cwa-wind.json`;
    // 海拔 50 公尺以上的國家測站 (公尺)；資料檔沒有海拔，由公開高程圖磚 (AWS Terrain Tiles) 查得。沒列的都在 50 公尺以下，新設的山區測站要補上
    const SITE_ALT = { 9: 249, 17: 107, 20: 141, 21: 236, 22: 73, 23: 117, 26: 55, 27: 384, 28: 251, 29: 61, 30: 52, 31: 72, 32: 79, 36: 95, 37: 60, 61: 70, 64: 836, 68: 142, 69: 167, 72: 451, 80: 222, 88: 97, 203: 1081, 204: 55 };
    const ROSE_URL = window.ROSE_DATA_URL || `https://raw.githubusercontent.com/${nationalRepo()}/rose-data/roses`;

    const angleDiff = (a, b) => Math.abs(((a - b) % 360 + 540) % 360 - 180);

    const reach = ws => Math.min(MAX_KM, Math.max(MIN_KM, ws * 3.6));

    // 測站自己的風能不能畫、畫多大。wd 是風的來向，扇形就朝那個方向
    function wedge(rec, now = Date.now()) {
        if (isStale(rec.time, now, NATIONAL_STALE_MS)) return { ok: false, reason: '資料已過期，不畫上風範圍' };
        if (typeof rec.ws !== 'number' || typeof rec.wd !== 'number') return { ok: false, missing: true, reason: '無風向資料，不畫上風範圍' };
        if (rec.ws < MIN_WS) return { ok: false, reason: '風太弱，方向不可靠，不畫上風範圍' };
        return { ok: true, dir: rec.wd % 360, km: reach(rec.ws) };
    }

    // 以測站為原點的距離 (公里) 與方位 (度)；10 公里內用平面近似就夠
    function polar(o, p) {
        const x = (p.lng - o.lng) * 111.32 * Math.cos(o.lat * Math.PI / 180), y = (p.lat - o.lat) * 110.57;
        return { km: Math.hypot(x, y), deg: (Math.atan2(x, y) * 180 / Math.PI + 360) % 360 };
    }
    const inWedge = (w, q) => q.km > 0 && q.km <= w.km && angleDiff(q.deg, w.dir) <= (w.half ?? HALF_DEG);

    function median(vals) {
        if (vals.length === 0) return null;
        const v = [...vals].sort((a, b) => a - b), m = v.length >> 1;
        return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
    }

    // ---- 附近的氣象署測站 ----
    const wind = { time: null, stations: [], loading: null, nextAt: 0 };
    // 點國家測站時才下載，10 分鐘內不重抓；抓不到就沿用上次的，沒有上次就只用測站自己的風
    function loadWind() {
        if (!wind.loading && Date.now() >= wind.nextAt) {
            wind.nextAt = Date.now() + 10 * 60 * 1000;
            wind.loading = fetchPage(`${WIND_URL}?t=${Math.floor(Date.now() / 600000)}`).then(j => {
                const time = Date.parse(j?.time);
                if (j?.schema_version !== 1 || !Array.isArray(j.stations) || !Number.isFinite(time)) throw new Error('氣象署風資料格式不符');
                Object.assign(wind, { time, stations: j.stations.map(([name, lat, lng, alt, ws, wd]) => ({ name, lat, lng, alt, ws, wd })) });
            }).catch(() => {}).finally(() => { wind.loading = null; });
        }
        return wind.loading ?? Promise.resolve();
    }

    // 採用的測站：10 公里內、海拔差 100 公尺以內、風速 1 m/s 以上且有風向；由近到遠
    function neighbours(rec, now = Date.now(), src = wind) {
        if (src.time === null || isStale(src.time, now, NATIONAL_STALE_MS)) return [];
        const alt = SITE_ALT[siteNo(rec)] ?? 20;
        return src.stations.filter(s => typeof s.wd === 'number' && s.ws >= MIN_WS && Math.abs(s.alt - alt) <= NEAR_ALT && Math.abs(s.lat - rec.lat) < 0.1 && Math.abs(s.lng - rec.lng) < 0.11)
            .map(s => ({ ...s, km: polar(rec, s).km })).filter(s => s.km <= NEAR_KM).sort((a, b) => a.km - b.km);
    }

    // 風向用單位向量平均，350 度和 10 度平均是 0 度而不是 180 度；agree 是一致度，各站同向為 1、互相抵銷為 0
    function meanDir(list) {
        let x = 0, y = 0;
        for (const s of list) { x += Math.sin(s.wd * Math.PI / 180); y += Math.cos(s.wd * Math.PI / 180); }
        return { dir: (Math.round(Math.atan2(x, y) * 180 / Math.PI) + 360) % 360, agree: list.length ? Math.hypot(x, y) / list.length : 0 };
    }

    // 最後要畫的扇形：自己有風就照自己的風畫，並附上鄰站比對；自己沒有風的資料、或在 LOCAL_WIND 裡，才由鄰站推估
    function plan(rec, now = Date.now(), src = wind) {
        const own = wedge(rec, now), local = isStale(rec.time, now, NATIONAL_STALE_MS) ? undefined : localWhy(rec), why = local && `本站的風${local}`;
        const w = local ? { ok: false, missing: true, reason: `${why}，附近測站資料不足，不畫上風範圍` } : own;
        if (!w.ok && !w.missing) return w;
        const near = neighbours(rec, now, src);
        if (w.ok) {
            if (near.length === 0 || Math.abs(src.time - rec.time) > WIND_GAP_MS) return w;
            for (const s of near) s.similar = angleDiff(s.wd, w.dir) <= SIMILAR_DEG;
            const similar = near.filter(s => s.similar).length;
            return { ...w, near, similar, windTime: src.time, unsure: near.length >= MIN_NEAR && similar / near.length <= UNSURE_SHARE };
        }
        if (near.length < MIN_NEAR) return w;
        const m = meanDir(near);
        if (m.agree < EST_AGREE) return { ...w, reason: `${why ?? '無風向資料'}，附近測站風向不一致，不畫上風範圍` };
        for (const s of near) s.similar = angleDiff(s.wd, m.dir) <= SIMILAR_DEG;
        const ws = Math.round(median(near.map(s => s.ws)) * 10) / 10;
        return { ok: true, estimated: true, local, dir: m.dir, ws, km: reach(ws), half: EST_HALF_DEG, near, similar: near.filter(s => s.similar).length, windTime: src.time };
    }

    const hhmm = t => formatTW(t).match(/\d{1,2}:\d{2}/)?.[0] ?? '';
    // 風從哪裡來的說明：哪些站、多遠、幾點
    function windSource(rec, w) {
        const own = w.estimated ? '' : `風：本站 ${hhmm(rec.time)}`;
        if (!w.near) {
            const why = wind.loading ? '氣象署測站比對中' : wind.time === null ? '氣象署風資料暫時無法取得，沒有比對'
                : Math.abs(wind.time - rec.time) > WIND_GAP_MS ? `氣象署的風是 ${hhmm(wind.time)}，時間差太多，沒有比對` : '10 公里內沒有可比對的氣象署測站';
            return `${own}；${why}`;
        }
        const n = w.near.length, first = w.near[0], nearest = `最近 ${first.name} ${first.km.toFixed(1)} 公里`;
        if (w.estimated) return `${w.local ? `本站的風${w.local}，改` : '本站沒有風向資料，'}由附近 ${n} 個氣象署測站推估（${hhmm(w.windTime)}，${nearest}）`;
        const count = w.similar === n ? '風向都相近' : `${w.similar ? `${w.similar} 站風向相近、` : ''}${n - w.similar} 站不同（橘色箭頭）`;
        return `${own}；氣象署 ${hhmm(w.windTime)}，10 公里內 ${n} 站：${count}，${nearest}`;
    }

    // 範圍內的感測器；測站本身 PM2.5 偏高時，才挑出讀值也偏高的
    function survey(rec, w, sensors) {
        const near = [];
        for (const s of sensors) {
            const val = Number(s.val);
            if (s.level === '異常' || !Number.isFinite(val) || Math.abs(s.lat - rec.lat) > 0.1 || Math.abs(s.lng - rec.lng) > 0.11) continue;
            const q = polar(rec, s);
            if (q.km <= LOCAL_KM) near.push({ s, val, inside: inWedge(w, q) });
        }
        const mid = median(near.map(n => n.val));
        const limit = mid === null ? null : Math.max(HIGH_PM25, mid * HIGH_RATIO);
        const stationHigh = typeof rec.val === 'number' && rec.val >= HIGH_PM25;
        const inside = near.filter(n => n.inside);
        return { total: inside.length, limit, stationHigh, high: stationHigh ? inside.filter(n => n.val >= limit).map(n => n.s) : [] };
    }

    function describe(rec, w, r) {
        const first = `${rec.name}的上風範圍${w.unsure ? '（方向不確定）' : ''}：${w.estimated ? windText(w.ws, w.dir) : windText(rec.ws, rec.wd)}，${w.km.toFixed(1)} 公里`;
        const val = typeof rec.val === 'number' ? `${rec.val} μg/m³` : '無資料';
        const second = r.total === 0 ? (syncPromise ? '感測器資料載入中' : '範圍內沒有即時的感測器')
            : !r.stationHigh ? `此站 PM2.5 目前不高（${val}），範圍內有 ${r.total} 個感測器`
            : `範圍內 ${r.total} 個感測器，${r.high.length} 個也偏高（${Math.round(r.limit * 10) / 10} μg/m³ 以上）`;
        return [first, windSource(rec, w), second];
    }

    // ---- 地圖 ----
    const PANE = 'upwindPane';
    let layer = null, renderer = null, chip = null, current = null, timer = null, shown = '';

    function setup() {
        if (layer) return;
        const pane = map.createPane(PANE);
        pane.style.zIndex = 440;              // 微型感測器 (400) 之上、國家測站 (450) 之下
        pane.style.pointerEvents = 'none';    // 不擋點擊
        renderer = L.svg({ pane: PANE, padding: 0.5 });
        layer = L.layerGroup().addTo(map);
        chip = document.createElement('div');
        chip.id = 'upwind-chip';
        chip.setAttribute('role', 'status');
        document.getElementById('map-container').appendChild(chip);
    }

    function outline(rec, w) {
        const pts = [[rec.lat, rec.lng]], k = 111.32 * Math.cos(rec.lat * Math.PI / 180), half = w.half ?? HALF_DEG;
        for (let d = -half; d <= half; d += 3) {
            const a = (w.dir + d) * Math.PI / 180;
            pts.push([rec.lat + w.km * Math.cos(a) / 110.57, rec.lng + w.km * Math.sin(a) / k]);
        }
        return pts;
    }

    // 鄰站的風：小箭頭指向風吹去的方向，和國家測站的箭頭相同；相近紫色、不同橘色
    function arrow(s) {
        const to = (s.wd + 180) % 360, color = s.similar ? '#6a1b9a' : '#e65100';
        return L.marker([s.lat, s.lng], { pane: PANE, interactive: false, keyboard: false, icon: L.divIcon({ className: 'upwind-arrow', iconSize: [22, 22],
            html: `<svg viewBox="-11 -11 22 22" width="22" height="22" data-similar="${s.similar ? 1 : 0}"><polygon transform="rotate(${Number(to)})" points="0,-10 5.5,-2 2,-2 2,9 -2,9 -2,-2 -5.5,-2" fill="${color}" stroke="#fff" stroke-width="1.2"/></svg>` }) });
    }

    function draw(rec) {
        const w = plan(rec);
        if (!w.ok) { clear(); return; }
        const r = survey(rec, w, stations.values()), lines = describe(rec, w, r);
        const key = JSON.stringify([rec.id, w, lines, r.high.map(s => s.id)]);
        if (key === shown) return;
        shown = key;
        layer.clearLayers();
        const pts = outline(rec, w), opt = { pane: PANE, renderer, interactive: false };
        L.polygon(pts, { ...opt, color: '#6a1b9a', weight: 2, dashArray: w.unsure || w.estimated ? '2 6' : '6 4', fillColor: '#8e24aa', fillOpacity: w.unsure ? 0.06 : 0.16 }).addTo(layer);
        for (const s of w.near ?? []) arrow(s).addTo(layer);
        for (const s of r.high) L.circleMarker([s.lat, s.lng], { ...opt, radius: 10, color: '#6a1b9a', weight: 3, fill: false }).addTo(layer);
        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'upwind-close';
        close.setAttribute('aria-label', '關閉上風範圍');
        close.textContent = '×';
        close.onclick = clear;
        chip.replaceChildren(...[...lines, Rose.DISCLAIMER].map((t, i) => {
            const div = document.createElement(i === lines.length ? 'strong' : 'div');
            div.textContent = t;
            return div;
        }), close);
        chip.classList.add('open');
        // 不確定或推估時，把鄰站也放進畫面，看得到各站風向的差別
        current.bounds = L.latLngBounds(w.unsure || w.estimated ? [...pts, ...w.near.map(s => [s.lat, s.lng])] : pts);
    }

    function clear() {
        clearInterval(timer);
        timer = null; current = null; shown = '';
        layer?.clearLayers();
        chip?.classList.remove('open');
        chip?.replaceChildren();
    }

    // 切到雨量、關掉國家測站圖層、測站從資料中消失：一起收掉
    function refresh() {
        if (!current) return;
        const rec = national.recs.find(r => r.id === current.id), check = document.getElementById('national-check');
        if (!rec || (check && !check.checked) || document.body.classList.contains('rain-mode')) { clear(); return; }
        loadWind();   // 到期才會真的重抓，下一輪重算就用新的
        draw(rec);
    }

    function select(rec) {
        setup();
        if (!plan(rec).ok) { clear(); return; }
        if (current?.id !== rec.id) { clear(); current = { id: rec.id, bounds: null }; }
        draw(rec);
        timer ??= setInterval(refresh, REFRESH_MS);
    }

    map.on('popupopen', e => {
        const rec = e.popup._source?.nationalRec;
        if (!rec) return;
        const loading = loadWind();
        select(rec);
        loading.then(() => {
            const popup = nationalMarkers.get(rec.id)?.getPopup(), w = plan(rec);
            if (current?.id === rec.id) {
                draw(rec);
                const button = popup?.isOpen() && popup.getElement()?.querySelector('button.upwind-line');
                if (button && w.ok) button.textContent = buttonText(w);
                return;
            }
            // 要靠鄰站推估的站、鄰站的風剛到：彈窗還開著就重建一次，補上推估的扇形
            if (popup?.isOpen() && w.estimated) { popup.update(); select(rec); }
        });
    });

    // ---- 彈窗 ----
    // 玫瑰圖檔：先看目錄裡有沒有這一站，沒有就完全不顯示分頁，也不會發出注定 404 的請求
    const roses = { ids: null, loading: null, nextAt: 0, files: new Map() };
    // 目錄載好之後 roses.ids 才有值；抓不到時 10 分鐘內不重試
    function roseIndex() {
        if (!roses.loading && Date.now() >= roses.nextAt) {
            roses.nextAt = Date.now() + 10 * 60 * 1000;
            roses.loading = fetchPage(`${ROSE_URL}/index.json`).then(j => { roses.ids = new Set(j.station_ids); }).catch(() => {}).finally(() => { roses.loading = null; });
        }
        return roses.loading ?? Promise.resolve();
    }
    function roseFile(id) {
        if (!roses.files.has(id)) {
            roses.files.set(id, fetchPage(`${ROSE_URL}/${id}.json`).then(j => {
                if (j?.schema_version !== 1 || !Array.isArray(j.roses) || j.roses.length === 0) throw new Error('玫瑰圖資料格式不符');
                return j;
            }).catch(e => { roses.files.delete(id); throw e; }));
        }
        return roses.files.get(id);
    }

    const node = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };

    function picker(label, options, value, onchange) {
        const s = node('select');
        s.setAttribute('aria-label', label);
        for (const [v, t] of options) s.appendChild(new Option(t, v, false, v === value));
        s.onchange = () => onchange(s.value);
        return s;
    }

    function legendRight() {
        const e = document.querySelector('.map-floating-legend');
        return !e || getComputedStyle(e).visibility === 'hidden' ? 10 : e.offsetLeft + e.offsetWidth;
    }
    const chipHeight = () => document.getElementById('upwind-chip')?.offsetHeight ?? 0;

    const chosen = { pollutant: 'pm25', season: Rose.seasonOf(Date.now()) };   // 換站時沿用
    function renderRose(box, doc) {
        const has = (p, s) => doc.roses.find(r => r.pollutant === p && r.season === s);
        const rose = has(chosen.pollutant, chosen.season) ?? has(chosen.pollutant, 'all') ?? doc.roses[0];
        const redo = part => { Object.assign(chosen, part); renderRose(box, doc); };
        const side = node('div', 'rose-side'), row = node('div', 'rose-pick');
        row.append(
            picker('污染物', Object.entries(Rose.POLLUTANTS).filter(([p]) => doc.roses.some(r => r.pollutant === p)), rose.pollutant, v => redo({ pollutant: v })),
            picker('季節', Object.entries(Rose.SEASONS).filter(([s]) => has(rose.pollutant, s)), rose.season, v => redo({ season: v })));
        const ym = d => d.slice(0, 7).replace('-', '/'), years = `${ym(rose.period_start)}–${ym(rose.period_end)}`;
        side.append(row, node('div', 'rose-main', Rose.text(rose)),
            node('div', 'rose-sub', `${years}，${rose.threshold} ${Rose.UNITS[rose.pollutant]} 以上算高`),
            node('strong', 'rose-sub', Rose.DISCLAIMER));
        box.replaceChildren(Rose.svg(rose, 92), side);
    }

    const buttonText = w => `${w.unsure ? '上風範圍不確定' : w.estimated ? '推估的上風範圍' : '看上風範圍'}（${Rose.DISCLAIMER}）`;
    // 由 buildNationalPopup 呼叫：加上「上風範圍」一行；有玫瑰圖的站在趨勢區加分頁
    function decorate(box, trendBox, rec) {
        const w = plan(rec);
        box.classList.add('nat-box');
        const line = node(w.ok ? 'button' : 'div', 'nat-line upwind-line', w.ok ? buttonText(w) : w.reason);
        if (w.ok) {
            line.type = 'button';
            line.onclick = () => {
                select(rec);
                map.closePopup();
                if (!current?.bounds) return;
                // 上方留給倒數計時，下方留給說明，左邊留給圖例 (手機上圖例會讓位)，測站和扇形都不被蓋住
                map.fitBounds(current.bounds, { paddingTopLeft: [legendRight() + 20, 75], paddingBottomRight: [30, chipHeight() + 45], maxZoom: 14 });
            };
        }
        box.insertBefore(line, trendBox);
        const id = siteNo(rec);
        if (localWhy(rec)) return;
        if (NO_ROSE.has(id)) { box.insertBefore(node('div', 'nat-line', NO_ROSE.get(id)), trendBox); return; }
        if (roses.ids) { if (roses.ids.has(id)) addTabs(box, trendBox, id); return; }
        // 目錄晚一步到：請彈窗重建一次 (update 會重新呼叫 buildNationalPopup，這時目錄已在，直接走上一行，不會再重建)
        roseIndex().then(() => { if (roses.ids?.has(id)) nationalMarkers.get(rec.id)?.getPopup()?.update(); });
    }

    // 彈窗裡的「24 小時趨勢／歷史風向」分頁；玫瑰圖點了才下載
    function addTabs(box, trendBox, id) {
        const tabs = node('div', 'nat-tabs'), roseBox = node('div', 'nat-rose');
        roseBox.hidden = true;
        const buttons = [['24 小時趨勢', trendBox], ['歷史風向', roseBox]].map(([t, panel]) => {
            const b = node('button', '', t);
            b.type = 'button';
            b.onclick = () => {
                for (const [x, p] of buttons) { p.hidden = p !== panel; x.setAttribute('aria-pressed', String(p === panel)); }
                if (panel !== roseBox || roseBox.childElementCount) return;
                roseBox.textContent = '歷史風向：載入中…';
                roseFile(id).then(doc => renderRose(roseBox, doc), () => { roseBox.textContent = '歷史風向：暫時無法取得'; });
            };
            return [b, panel];
        });
        buttons.forEach(([b], i) => b.setAttribute('aria-pressed', String(i === 0)));
        tabs.append(...buttons.map(([b]) => b));
        box.insertBefore(tabs, trendBox);
        box.insertBefore(roseBox, trendBox.nextSibling);
    }

    return { wedge, plan, neighbours, meanDir, polar, inWedge, survey, describe, decorate, clear, refresh, loadWind, get current() { return current; } };
})();
