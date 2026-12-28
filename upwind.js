// --- 上風範圍與歷史污染玫瑰圖 (v3.10.0) ---
// 點國家測站時，用最近一小時的風往來向畫扇形，標出範圍內也偏高的微型感測器。這是方向提示，不是污染源判定。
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
    const ROSE_URL = window.ROSE_DATA_URL || `https://raw.githubusercontent.com/${nationalRepo()}/rose-data/roses`;

    const angleDiff = (a, b) => Math.abs(((a - b) % 360 + 540) % 360 - 180);

    // 能不能畫、畫多大。wd 是風的來向，扇形就朝那個方向
    function wedge(rec, now = Date.now()) {
        if (isStale(rec.time, now, NATIONAL_STALE_MS)) return { ok: false, reason: '資料已過期，不畫上風範圍' };
        if (typeof rec.ws !== 'number' || typeof rec.wd !== 'number') return { ok: false, reason: '無風向資料，不畫上風範圍' };
        if (rec.ws < MIN_WS) return { ok: false, reason: '風太弱，方向不可靠，不畫上風範圍' };
        return { ok: true, dir: rec.wd % 360, km: Math.min(MAX_KM, Math.max(MIN_KM, rec.ws * 3.6)) };
    }

    // 以測站為原點的距離 (公里) 與方位 (度)；10 公里內用平面近似就夠
    function polar(o, p) {
        const x = (p.lng - o.lng) * 111.32 * Math.cos(o.lat * Math.PI / 180), y = (p.lat - o.lat) * 110.57;
        return { km: Math.hypot(x, y), deg: (Math.atan2(x, y) * 180 / Math.PI + 360) % 360 };
    }
    const inWedge = (w, q) => q.km > 0 && q.km <= w.km && angleDiff(q.deg, w.dir) <= HALF_DEG;

    function median(vals) {
        if (vals.length === 0) return null;
        const v = [...vals].sort((a, b) => a - b), m = v.length >> 1;
        return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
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
        const first = `${rec.name}的上風範圍：${windText(rec.ws, rec.wd)}，${w.km.toFixed(1)} 公里`;
        const val = typeof rec.val === 'number' ? `${rec.val} μg/m³` : '無資料';
        const second = r.total === 0 ? (syncPromise ? '感測器資料載入中' : '範圍內沒有即時的感測器')
            : !r.stationHigh ? `此站 PM2.5 目前不高（${val}），範圍內有 ${r.total} 個感測器`
            : `範圍內 ${r.total} 個感測器，${r.high.length} 個也偏高（${Math.round(r.limit * 10) / 10} μg/m³ 以上）`;
        return [first, second];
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
        const pts = [[rec.lat, rec.lng]], k = 111.32 * Math.cos(rec.lat * Math.PI / 180);
        for (let d = -HALF_DEG; d <= HALF_DEG; d += 3) {
            const a = (w.dir + d) * Math.PI / 180;
            pts.push([rec.lat + w.km * Math.cos(a) / 110.57, rec.lng + w.km * Math.sin(a) / k]);
        }
        return pts;
    }

    function draw(rec) {
        const w = wedge(rec);
        if (!w.ok) { clear(); return; }
        const r = survey(rec, w, stations.values()), lines = describe(rec, w, r);
        const key = JSON.stringify([rec.id, w, lines, r.high.map(s => s.id)]);
        if (key === shown) return;
        shown = key;
        layer.clearLayers();
        const pts = outline(rec, w), opt = { pane: PANE, renderer, interactive: false };
        L.polygon(pts, { ...opt, color: '#6a1b9a', weight: 2, dashArray: '6 4', fillColor: '#8e24aa', fillOpacity: 0.16 }).addTo(layer);
        for (const s of r.high) L.circleMarker([s.lat, s.lng], { ...opt, radius: 10, color: '#6a1b9a', weight: 3, fill: false }).addTo(layer);
        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'upwind-close';
        close.setAttribute('aria-label', '關閉上風範圍');
        close.textContent = '×';
        close.onclick = clear;
        chip.replaceChildren(...[...lines, Rose.DISCLAIMER].map((t, i) => {
            const div = document.createElement(i === 2 ? 'strong' : 'div');
            div.textContent = t;
            return div;
        }), close);
        chip.classList.add('open');
        current.bounds = L.latLngBounds(pts);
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
        draw(rec);
    }

    function select(rec) {
        setup();
        if (!wedge(rec).ok) { clear(); return; }
        if (current?.id !== rec.id) { clear(); current = { id: rec.id, bounds: null }; }
        draw(rec);
        timer ??= setInterval(refresh, REFRESH_MS);
    }

    map.on('popupopen', e => { const rec = e.popup._source?.nationalRec; if (rec) select(rec); });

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

    // 由 buildNationalPopup 呼叫：加上「上風範圍」一行；有玫瑰圖的站在趨勢區加分頁
    function decorate(box, trendBox, rec) {
        const w = wedge(rec);
        box.classList.add('nat-box');
        const line = node(w.ok ? 'button' : 'div', 'nat-line upwind-line', w.ok ? `看上風範圍（${Rose.DISCLAIMER}）` : w.reason);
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
        const id = rec.id.replace(/^moenv-/, '');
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

    return { wedge, polar, inWedge, survey, describe, decorate, clear, refresh, get current() { return current; } };
})();
