// --- 雨量圖層：全台雨量站累積雨量、未來 1 小時雷達估計、所在鄉鎮 3 天降雨機率 ---
// 資料由 GitHub Actions 帶授權碼抓取 (tools/fetch-rain.mjs)，發布到 rain-data 分支；網頁只讀公開 JSON，不接觸授權碼。
// 沒切到「雨量」時不下載任何雨量資料。沿用 scripts.js 的 map、fetchPage、popupBox、formatTW、addLog、pauseAutoPlay。
const Rain = (() => {
    // 本機 demo (tools/demo-rain.mjs) 會先設定 window.RAIN_DATA_URL，改讀測試資料
    const DATA_URL = window.RAIN_DATA_URL || `https://raw.githubusercontent.com/${nationalRepo()}/rain-data/rain-stations.json`;
    // 預報是獨立的檔案：抓不到時只影響預報，累積雨量照常
    const FORECAST_URL = window.RAIN_FORECAST_URL || `https://raw.githubusercontent.com/${nationalRepo()}/rain-data/rain-forecast.json`;
    const TOP_N = 20;
    const REFRESH_MS = 10 * 60 * 1000;            // 來源每 10 分鐘更新
    const STALE_MS = 90 * 60 * 1000;              // 整批最新觀測超過此時間：標示過期
    const STATION_LAG_MS = 60 * 60 * 1000;        // 單站比整批最新觀測落後超過此時間：當作無資料，不進排行
    const PANE = 'rainPane';

    // breaks：各級距下限 (mm)，由淺到深 6 級；低於第一級視為沒下雨。
    // 1、3、24 小時的級距含氣象署大雨 (80/24h、40/1h)、豪雨 (200/24h、100/3h)、大豪雨 (350/24h、200/3h) 門檻
    const WINDOWS = [
        { key: 'm10', label: '10 分鐘', breaks: [0.1, 1, 3, 5, 10, 20] },
        { key: 'h1', label: '1 小時', breaks: [0.1, 5, 10, 20, 40, 60] },
        { key: 'h3', label: '3 小時', breaks: [0.1, 10, 25, 50, 100, 200] },
        { key: 'h6', label: '6 小時', breaks: [0.1, 10, 30, 60, 120, 200] },
        { key: 'h12', label: '12 小時', breaks: [0.1, 20, 40, 80, 150, 250] },
        { key: 'h24', label: '24 小時', breaks: [0.1, 20, 40, 80, 200, 350] },
        { key: 'today', label: '今日', breaks: [0.1, 20, 40, 80, 200, 350] },
        { key: 'next1h', label: '未來 1 小時', breaks: [0.1, 5, 10, 20, 40, 60], forecast: true }
    ];
    const OBSERVED = WINDOWS.filter(w => !w.forecast);
    const POP_PERIODS = 24;                       // 3 天，每 3 小時一段
    const POP_OLD_MS = 12 * 60 * 60 * 1000;       // 氣象署每 6 小時更新；超過 12 小時沒抓到新的就註明
    const COLORS = ['#56b4e9', '#1f78c8', '#08306b', '#7b3fa0', '#c2185b', '#7f0000'];   // 最淺一級也要和底圖的海面分得開
    const DRY = '#ffffff', MISSING = '#6c757d';

    const state = {
        active: false, win: 'h24', county: '所有',
        recs: [], latest: null, source: '', ok: null, error: '',
        loading: null, nextAt: 0, resumePlay: false,
        fc: { ok: null, nowcast: null, pop: null, towns: [], stations: {}, source: '' }
    };
    const markers = new Map();    // id -> marker；更新資料與切換時段時重用，開著的彈窗不會被關掉
    let layer = null, renderer = null;

    const $ = id => document.getElementById(id);
    const windowDef = () => WINDOWS.find(w => w.key === state.win);
    const fmt = mm => (mm === null ? '無資料' : `${mm.toFixed(1)} mm`);
    const num = v => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

    // 單站在某時段的雨量；觀測時間落後太多時不採用，避免把舊值當成現在的雨量
    function valueOf(rec, key = state.win) {
        if (key === 'next1h') {
            const n = nowcastOf(rec);
            // 雷達未估出降雨：地圖上和「沒下雨」一樣畫白點，但文字一律寫「未估出」，不寫 0 mm
            return n === 'none' ? 0 : typeof n === 'number' ? n : null;
        }
        return rec.lagging ? null : rec.vals[key];
    }

    const HM = ms => HM_FMT.format(new Date(ms));
    const nowcastValid = () => !!state.fc.nowcast && Date.now() < state.fc.nowcast.to;

    // 未來 1 小時估計：數字 (mm)、'none' (雷達未估出降雨) 或 null (沒有資料、已過期、測站在格網外)
    function nowcastOf(rec) {
        if (!nowcastValid()) return null;
        const r = state.fc.stations[rec.id]?.r;
        if (r === undefined) return null;
        return r === null ? 'none' : num(r);
    }

    // 2026-12-28 19–20 時比對：小雨時估出 17 站只有 1 站真的有雨；大雨時還沒驗證，所以不寫準確率
    const LIGHT_RAIN_NOTE = '小雨時可能不準，僅供參考';

    function nowcastText(rec) {
        if (!nowcastValid()) return state.fc.nowcast ? '已過期，等待更新' : '暫時無法取得';
        const n = nowcastOf(rec);
        return n === 'none' ? '未估出降雨（不等於不會下雨）' : n === null ? '測站不在雷達估計範圍' : fmt(n);
    }

    // 測站所在鄉鎮從現在起 3 天的降雨機率。回傳 { name, periods: [{ start, pop }] } 或 null
    function popOf(rec) {
        const { pop, towns, stations: map3d } = state.fc;
        const town = pop ? towns[map3d[rec.id]?.t] : undefined;
        if (!town) return null;
        const step = pop.stepHours * 3600 * 1000, now = Date.now();
        const periods = town.pop.map((v, i) => ({ start: pop.start + i * step, pop: v })).filter(p => p.start + step > now).slice(0, POP_PERIODS);
        return periods.length > 0 ? { name: town.name, periods } : null;
    }

    function classOf(mm, breaks = windowDef().breaks) {
        if (mm === null) return -2;
        let c = -1;
        while (c + 1 < breaks.length && mm >= breaks[c + 1]) c++;
        return c;                 // -1 沒下雨、0–5 由小到大
    }

    // 氣象署豪(大)雨分級：只用官方有定義的 1、3、24 小時累積，不是氣象署發布的特報
    function gradeOf(rec) {
        const [h1, h3, h24] = ['h1', 'h3', 'h24'].map(k => valueOf(rec, k) ?? 0);
        if (h24 >= 500) return '超大豪雨';
        if (h24 >= 350 || h3 >= 200) return '大豪雨';
        if (h24 >= 200 || h3 >= 100) return '豪雨';
        if (h24 >= 80 || h1 >= 40) return '大雨';
        return '';
    }

    const matches = rec => state.county === '所有' || rec.county === state.county;

    // 外部資料一律轉型；字串之後只用 textContent 顯示
    function readDoc(json) {
        if (!Array.isArray(json?.stations)) throw new Error('雨量資料格式不符');
        const recs = [];
        for (const s of json.stations) {
            const lat = Number(s?.lat), lng = Number(s?.lng), time = Date.parse(String(s?.time ?? ''));
            if (!Number.isFinite(lat) || !Number.isFinite(lng) || !Number.isFinite(time)) continue;
            recs.push({
                id: String(s.id ?? ''), name: String(s.name ?? ''), county: String(s.county ?? ''), town: String(s.town ?? ''),
                lat, lng, time, notes: s.notes && typeof s.notes === 'object' ? s.notes : {},
                vals: Object.fromEntries(OBSERVED.map(w => [w.key, num(s[w.key])]))
            });
        }
        const latest = recs.reduce((a, r) => (a === null || r.time > a ? r.time : a), null);
        for (const r of recs) r.lagging = latest - r.time > STATION_LAG_MS;
        return { recs, latest, source: String(json.source ?? '') };
    }

    function readForecast(json) {
        const from = Date.parse(String(json?.nowcast?.issuedAt ?? '')), to = Date.parse(String(json?.nowcast?.validTo ?? ''));
        const start = Date.parse(String(json?.pop?.start ?? '')), stepHours = Number(json?.pop?.stepHours);
        const towns = (Array.isArray(json?.towns) ? json.towns : []).map(t => ({
            name: String(t?.name ?? ''),
            pop: (Array.isArray(t?.pop) ? t.pop : []).map(v => { const n = num(v); return n !== null && n <= 100 ? n : null; })
        }));
        const stationMap = json?.stations && typeof json.stations === 'object' ? json.stations : null;
        const nowcast = Number.isFinite(from) && Number.isFinite(to) ? { from, to } : null;
        const pop = Number.isFinite(start) && stepHours > 0 && towns.length > 0 ? { start, stepHours, fetchedAt: Date.parse(String(json.pop.fetchedAt ?? '')) } : null;
        if (!stationMap || (!nowcast && !pop)) throw new Error('預報資料格式不符');
        return { nowcast, pop, towns, stations: stationMap, source: String(json.source ?? '') };
    }

    // 同一時間只抓一次；失敗時保留上次資料。累積雨量與預報各抓各的，互不等待
    function load() {
        if (!state.loading) state.loading = Promise.all([loadStations(), loadForecast()]).finally(() => { state.loading = null; });
        return state.loading;
    }

    async function loadForecast() {
        try {
            const json = await fetchPage(`${FORECAST_URL}?t=${Math.floor(Date.now() / 600000)}`);
            state.fc = { ...readForecast(json), ok: true };
        } catch (e) {
            state.fc.ok = false;   // 保留上次的預報；過期由時間判斷
            console.warn('降雨預報取得失敗', e);
        }
        render();
    }

    async function loadStations() {
        if (state.ok === null) $('rain-info').textContent = '雨量資料：載入中…';
        try {
            // raw.githubusercontent.com 會快取數分鐘；每 10 分鐘換一次查詢字串
            const json = await fetchPage(`${DATA_URL}?t=${Math.floor(Date.now() / 600000)}`);
            Object.assign(state, readDoc(json), { ok: true, error: '' });
            updateCounties();
        } catch (e) {
            state.ok = false;
            state.error = e.message;
            console.warn('雨量資料取得失敗', e);
        }
        state.nextAt = Date.now() + REFRESH_MS;
        render();
    }

    // 彈窗連同邊框不超出地圖：320px 手機的內容寬度要縮到 260px
    function popupSize() {
        const { x, y } = map.getSize();
        const maxWidth = Math.max(200, Math.min(290, x - 60));
        return { minWidth: Math.min(250, maxWidth), maxWidth, maxHeight: Math.max(200, y - 90) };
    }

    // 3 天降雨機率表：一列一天，一欄 3 小時
    function popTable(info) {
        const table = document.createElement('table');
        table.className = 'rain-pop';
        const row = (cells, tag) => {
            const tr = document.createElement('tr');
            for (const c of cells) {
                const el = document.createElement(c.head ? 'th' : tag);
                el.textContent = c.text;
                if (c.pop !== undefined && c.pop !== null) el.style.background = `rgba(31, 120, 200, ${(c.pop / 100 * 0.75).toFixed(2)})`;
                tr.appendChild(el);
            }
            return tr;
        };
        table.appendChild(row([{ text: '時', head: true }, ...[0, 3, 6, 9, 12, 15, 18, 21].map(h => ({ text: String(h) }))], 'th'));
        const days = new Map();
        for (const p of info.periods) {
            const d = new Date(p.start + TW_OFFSET_MS);
            const key = `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
            if (!days.has(key)) days.set(key, Array.from({ length: 8 }, () => ({ text: '' })));
            days.get(key)[Math.floor(d.getUTCHours() / 3)] = { text: p.pop === null ? '–' : String(p.pop), pop: p.pop };
        }
        for (const [key, cells] of days) table.appendChild(row([{ text: key, head: true }, ...cells], 'td'));
        return table;
    }

    function buildPopup(rec) {
        const box = popupBox(`${rec.name}（雨量站 ${rec.id}）`, [`${rec.county}${rec.town}`]);
        const add = (cls, text) => {
            const div = document.createElement('div');
            div.className = cls;
            if (text) div.textContent = text;
            box.appendChild(div);
            return div;
        };
        const grid = add('rain-obs');
        for (const w of OBSERVED) {
            const note = rec.notes[w.key] === 'trace' ? '（微量）' : rec.notes[w.key] === 'fault' ? '（儀器故障）' : '';
            const span = document.createElement('span');
            span.textContent = `${w.label}: ${fmt(valueOf(rec, w.key))}${note}`;
            grid.appendChild(span);
        }
        const grade = gradeOf(rec);
        if (grade) add('rain-line', `達${grade}標準（依觀測值對照，非氣象署特報）`);
        if (rec.lagging) add('rain-line', '此站已停止更新，不顯示舊數值');
        add('rain-line', `觀測: ${formatTW(rec.time)}`);

        const range = nowcastValid() ? `，${HM(state.fc.nowcast.from)}–${HM(state.fc.nowcast.to)}` : '';
        add('rain-fc-head', `未來 1 小時（雷達外延估計${range}）`);
        add('rain-line', nowcastText(rec));
        if (nowcastOf(rec) !== null) add('rain-line rain-note', `※ ${LIGHT_RAIN_NOTE}`);
        const info = popOf(rec);
        if (info) {
            add('rain-fc-head', `${info.name} 3 天降雨機率（%，不是雨量）`);
            box.appendChild(popTable(info));
            if (Date.now() - state.fc.pop.fetchedAt > POP_OLD_MS) add('rain-line', `${formatTW(state.fc.pop.fetchedAt)} 取得，可能不是最新預報`);
        } else {
            add('rain-fc-head', '3 天降雨機率');
            add('rain-line', state.fc.pop && state.fc.stations[rec.id]?.t === undefined ? '此站離鄉鎮預報點太遠，沒有適用的預報' : '暫時無法取得');
        }
        return box;
    }

    function styleFor(cls) {
        if (cls === -2) return { radius: 3, fillColor: MISSING, color: '#fff', weight: 0.5, fillOpacity: 0.6 };
        if (cls === -1) return { radius: 3, fillColor: DRY, color: '#5d6d7e', weight: 1, fillOpacity: 0.9 };
        return { radius: 5 + cls, fillColor: COLORS[cls], color: '#fff', weight: 1, fillOpacity: 0.92 };
    }

    function ensureLayer() {
        if (layer) return;
        map.createPane(PANE).style.zIndex = 460;   // 高於國家測站 (450)，低於彈窗 (700)
        renderer = L.canvas({ pane: PANE, padding: 0.5 });
        layer = L.layerGroup();
    }

    function drawMarkers() {
        ensureLayer();
        const keep = new Set(), wet = [];
        for (const rec of state.recs) {
            keep.add(rec.id);
            const cls = classOf(valueOf(rec));
            let m = markers.get(rec.id);
            if (!m) {
                m = L.circleMarker([rec.lat, rec.lng], { pane: PANE, renderer, ...styleFor(cls) });
                // 開啟時才產生內容；高度不超過地圖，手機上內容較長時在彈窗內捲動
                m.bindPopup(() => buildPopup(m.rainRec), popupSize());
                markers.set(rec.id, m);
            } else {
                m.setLatLng([rec.lat, rec.lng]);
                m.setStyle(styleFor(cls));
                m.setRadius(styleFor(cls).radius);
            }
            m.rainRec = rec;
            if (matches(rec)) {
                layer.addLayer(m);
                if (cls >= 0) wet.push([valueOf(rec), m]);
            } else {
                layer.removeLayer(m);
            }
        }
        for (const [id, m] of markers) {
            if (keep.has(id)) continue;
            layer.removeLayer(m);
            markers.delete(id);
        }
        // 雨大的站畫在最上面，不被旁邊沒下雨的站蓋住
        if (state.active) wet.sort((a, b) => a[0] - b[0]).forEach(([, m]) => m.bringToFront());
    }

    function ranking() {
        return state.recs
            .filter(r => matches(r) && classOf(valueOf(r)) >= 0)
            .sort((a, b) => valueOf(b) - valueOf(a) || a.id.localeCompare(b.id))
            .slice(0, TOP_N);
    }

    function drawRanking() {
        const list = $('rain-rank');
        const top = ranking();
        const fc = windowDef().forecast;
        $('rain-rank-title').textContent = `${state.county === '所有' ? '全台' : state.county} ${windowDef().label}${fc ? '雨量估計' : '累積雨量'}前 ${TOP_N} 名`;
        if (top.length === 0) {
            const li = document.createElement('li');
            li.className = 'rain-empty';
            const hasValue = state.recs.some(r => matches(r) && valueOf(r) !== null);
            li.textContent = fc ? (hasValue ? '雷達未估出降雨（不等於不會下雨）' : '沒有可用的估計資料')
                : hasValue ? '這段時間沒有測站量到雨' : '沒有可用的雨量資料';
            list.replaceChildren(li);
            return;
        }
        list.replaceChildren(...top.map((rec, i) => {
            const li = document.createElement('li');
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'rain-row';
            btn.style.borderLeftColor = COLORS[classOf(valueOf(rec))];
            const texts = [['rain-no', String(i + 1)], ['rain-name', rec.name], ['rain-place', `${rec.county}${rec.town}`], ['rain-mm', fmt(valueOf(rec))]];
            for (const [cls, text] of texts) {
                const span = document.createElement('span');
                span.className = cls;
                span.textContent = text;
                btn.appendChild(span);
            }
            btn.onclick = () => {
                const m = markers.get(rec.id);
                if (m) m.openPopup();
                flyToStation(rec, m);
            };
            li.appendChild(btn);
            return li;
        }));
    }

    // 飛到測站時預留彈窗的高度：手機地圖矮，測站若停在正中央，彈窗上半部會超出地圖
    function flyToStation(rec, marker) {
        const zoom = 13, mapHeight = map.getSize().y;
        const popupHeight = marker?.getPopup()?.getElement()?.offsetHeight || 0;
        const topMargin = isSmallMap() ? 8 : 60;      // 大地圖上方有倒數計時
        const shift = Math.max(0, topMargin + popupHeight + 25 - mapHeight / 2);
        map.flyTo(map.unproject(map.project([rec.lat, rec.lng], zoom).subtract([0, shift]), zoom), zoom);
    }

    // 地圖太小時，倒數計時與圖例會蓋住彈窗內容：雨量彈窗開著時先藏起來
    const isSmallMap = () => { const { x, y } = map.getSize(); return x < 700 || y < 560; };
    function setPopupOpen(open) {
        document.body.classList.toggle('rain-popup-open', open && state.active && isSmallMap());
    }

    function drawLegend() {
        const { label, breaks, forecast } = windowDef();
        const rows = breaks.map((b, i) => [COLORS[i], i + 1 < breaks.length ? `${b}–${breaks[i + 1]}` : `${b} 以上`]).reverse();
        rows.push([DRY, forecast ? '雷達未估出降雨' : '沒下雨'], [MISSING, '無資料']);
        const head = document.createElement('div');
        head.className = 'legend-item legend-note';
        head.textContent = `${label}${forecast ? '估計' : '累積'} (mm)`;
        $('rain-legend').replaceChildren(head, ...rows.map(([color, text]) => {
            const div = document.createElement('div');
            div.className = 'legend-item';
            const dot = document.createElement('span');
            dot.className = 'dot';
            dot.style.background = color;
            if (color === DRY) dot.style.boxShadow = 'inset 0 0 0 1px #5d6d7e';
            div.append(dot, document.createTextNode(text));
            return div;
        }));
    }

    // 未來 1 小時的說明：來源、有效時間與限制，和觀測值分開寫
    function drawForecastInfo() {
        const { nowcast, ok, source } = state.fc;
        const banner = $('rain-banner');
        let warn = '';
        if (nowcastValid()) {
            const shown = state.recs.filter(matches);
            const wet = shown.filter(r => classOf(valueOf(r)) >= 0).length;
            const missing = shown.filter(r => valueOf(r) === null).length;
            $('rain-info').textContent = `未來 1 小時（${HM(nowcast.from)}–${HM(nowcast.to)}）：${shown.length} 站，${wet} 站估出降雨${missing > 0 ? `，${missing} 站無資料` : ''}`;
        } else {
            $('rain-info').textContent = `未來 1 小時雨量：${ok === null ? '載入中…' : nowcast ? '已過期，等待更新' : '暫時無法取得'}`;
            if (ok !== null) warn = '⚠️ 目前沒有可用的未來 1 小時估計，不代表不會下雨';
        }
        $('rain-time').textContent = `※ ${LIGHT_RAIN_NOTE}。雷達回波外延估計，不是測站預報；未估出不等於不會下雨`;
        $('rain-source').textContent = source ? `資料來源：${source}` : '';
        banner.textContent = warn;
        banner.style.display = warn ? 'block' : 'none';
    }

    function drawInfo() {
        if (windowDef().forecast) { drawForecastInfo(); return; }
        const info = $('rain-info'), banner = $('rain-banner');
        let warn = '';
        if (state.recs.length === 0) {
            info.textContent = state.ok === null ? '雨量資料：載入中…'
                : state.ok ? '雨量資料：目前沒有測站' : `雨量資料：暫時無法取得（${state.error}）`;
            if (state.ok === false) warn = '⚠️ 雨量資料暫時無法取得，地圖上沒有雨量站不代表沒下雨';
        } else {
            const shown = state.recs.filter(matches);
            const wet = shown.filter(r => classOf(valueOf(r)) >= 0).length;
            const missing = shown.filter(r => valueOf(r) === null).length;
            // 「今日」以觀測時間的日期為準，不用看網頁當下的日期，資料過期時才不會誤標
            const day = state.win === 'today' ? `（${formatTW(state.latest).slice(5, 10)} 0 時起）` : '';
            info.textContent = `${windowDef().label}${day}：${shown.length} 站，${wet} 站有雨${missing > 0 ? `，${missing} 站無資料` : ''}`;
            if (Date.now() - state.latest > STALE_MS) warn = `⚠️ 雨量資料已過期（最新觀測 ${formatTW(state.latest)}），以下不是現在的雨量`;
        }
        $('rain-time').textContent = state.latest === null ? '' : `最新觀測：${formatTW(state.latest)}（台灣時間）${state.ok === false ? '，本次更新失敗，沿用上次資料' : ''}`;
        $('rain-source').textContent = state.source ? `資料來源：${state.source}` : '';
        banner.textContent = warn;
        banner.style.display = warn ? 'block' : 'none';
    }

    function render() {
        drawMarkers();
        drawRanking();
        drawLegend();
        drawInfo();
    }

    function updateCounties() {
        const sel = $('rain-county');
        const names = [...new Set(state.recs.map(r => r.county).filter(Boolean))].sort();
        if (state.county !== '所有' && !names.includes(state.county)) state.county = '所有';
        sel.replaceChildren(...['所有', ...names].map(n => {
            const o = document.createElement('option');
            o.value = n;
            o.textContent = n === '所有' ? '所有縣市' : n;
            return o;
        }));
        sel.value = state.county;
    }

    function setWindow(key) {
        if (!WINDOWS.some(w => w.key === key)) return;
        state.win = key;
        for (const b of $('rain-windows').children) b.setAttribute('aria-pressed', String(b.dataset.win === key));
        render();
    }

    function setCounty(name) {
        state.county = name;
        render();
        const pts = state.recs.filter(matches).map(r => [r.lat, r.lng]);
        if (name === '所有') map.flyTo(DEFAULT_VIEW.center, DEFAULT_VIEW.zoom);
        else if (pts.length > 0) map.flyToBounds(countyFrame(name, pts) ?? pts, { padding: [40, 40], maxZoom: 12 });
    }

    // 空品與雨量共用一張地圖：切換時只換圖層與側欄，不動空品的同步、篩選與資料
    function setActive(on) {
        if (on === state.active) return;
        state.active = on;
        document.body.classList.toggle('rain-mode', on);
        $('mode-air').setAttribute('aria-pressed', String(!on));
        $('mode-rain').setAttribute('aria-pressed', String(on));
        map.closePopup();
        if (on) {
            ensureLayer();
            // 輪播每 5 秒會運鏡：雨量模式先停，切回空品再恢復原本狀態
            state.resumePlay = pauseAutoPlay();
            if (state.resumePlay) map.stop().setView(DEFAULT_VIEW.center, DEFAULT_VIEW.zoom, { animate: false });
            $('chart-floating-window').style.display = 'none';
            map.removeLayer(markersLayer).removeLayer(nationalLayer);
            map.getPane(PANE).style.display = '';
            layer.addTo(map);
            render();
            if (Date.now() >= state.nextAt) load();
        } else {
            map.removeLayer(layer);
            map.getPane(PANE).style.display = 'none';   // 隱藏整個 canvas，否則會擋住空品測站的點擊
            map.addLayer(markersLayer).addLayer(nationalLayer);
            if (state.resumePlay) $('auto-play-check').checked = true;
            state.resumePlay = false;
        }
    }

    // 每 30 秒檢查：該更新就抓，否則只重算過期標示
    function tick() {
        if (!state.active || document.visibilityState === 'hidden') return;
        if (Date.now() >= state.nextAt) load();
        else if (windowDef().forecast) render();   // 估計只有 1 小時有效，過期時地圖與排行也要跟著變
        else drawInfo();
    }

    function nearbyPopup(lat, lng) {
        const here = L.latLng(lat, lng);
        let best = null, dist = Infinity;
        for (const r of state.recs) {
            if (valueOf(r) === null) continue;
            const d = here.distanceTo([r.lat, r.lng]);
            if (d < dist) { best = r; dist = d; }
        }
        if (!best) return popupBox('📍 你附近的雨量', ['目前沒有可用的雨量資料']);
        const day = popOf(best)?.periods.slice(0, 8).map(p => p.pop).filter(v => v !== null) ?? [];
        return popupBox('📍 你附近的雨量', [`最近雨量站：${best.name}（${formatKm(dist)}）`,
            ...['h1', 'h24', 'today'].map(k => `${WINDOWS.find(w => w.key === k).label}: ${fmt(valueOf(best, k))}`), `觀測: ${formatTW(best.time)}`,
            `未來 1 小時（雷達估計）: ${nowcastText(best)}`,
            ...(nowcastOf(best) !== null ? [`※ ${LIGHT_RAIN_NOTE}`] : []),
            ...(day.length > 0 ? [`${popOf(best).name}未來 24 小時最高降雨機率: ${Math.max(...day)}%`] : [])]);
    }

    window.addEventListener('load', () => {
        $('rain-windows').replaceChildren(...WINDOWS.map(w => {
            const b = document.createElement('button');
            b.type = 'button';
            b.dataset.win = w.key;
            b.textContent = w.label;
            b.setAttribute('aria-pressed', String(w.key === state.win));
            b.onclick = () => setWindow(w.key);
            return b;
        }));
        $('mode-air').onclick = () => setActive(false);
        $('mode-rain').onclick = () => setActive(true);
        $('rain-county').onchange = e => setCounty(e.target.value);
        $('rain-refresh').onclick = () => load();
        setInterval(tick, 30 * 1000);
        map.on('popupopen', () => setPopupOpen(true)).on('popupclose', () => setPopupOpen(false));
        // 手機轉向後地圖大小改變，彈窗上限跟著調整 (下次開啟時生效)
        map.on('resize', () => { const size = popupSize(); for (const m of markers.values()) Object.assign(m.getPopup().options, size); });
        document.addEventListener('visibilitychange', tick);
    });

    return { state, WINDOWS, markers, nowcastOf, popOf, setActive, setWindow, setCounty, load, tick, classOf, gradeOf, valueOf, ranking, nearbyPopup, layer: () => layer };
})();
