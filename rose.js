// --- 歷史污染玫瑰圖：公開網頁 (upwind.js) 和本機分析頁 (source-analysis) 共用同一份畫法 ---
// CPF = 某風向的高濃度小時數 ÷ 該風向的總小時數。只表示「高濃度時風常從哪裡來」，沒有距離、排放量或因果。
const Rose = (() => {
    const NAMES = ['北', '北北東', '東北', '東北東', '東', '東南東', '東南', '南南東', '南', '南南西', '西南', '西南西', '西', '西北西', '西北', '北北西'];
    const POLLUTANTS = { pm25: 'PM2.5', so2: 'SO₂', no2: 'NO₂' };
    const UNITS = { pm25: 'μg/m³', so2: 'ppb', no2: 'ppb' };
    const SEASONS = { all: '全年', spring: '春', summer: '夏', autumn: '秋', winter: '冬' };
    const DISCLAIMER = '方向提示，不是污染源判定';
    // 台灣時間的季節，月份分法和 cpf.py 相同。預設看當季：全年的圖會混進「冬天本來就高、又吹北風」的季節差異
    const seasonOf = ms => ['winter', 'spring', 'summer', 'autumn'][Math.floor(Number(new Intl.DateTimeFormat('en', { timeZone: 'Asia/Taipei', month: 'numeric' }).format(ms)) % 12 / 3)];
    const known = s => typeof s?.cpf === 'number' && Number.isFinite(s.cpf);

    // base：各風向合計的高濃度比例。信賴區間下限高於 base 的風向才算「明顯偏多」
    // (區間已依 16 個風向同時 95% 放寬，見 source-analysis/app/cpf.py)
    function analyze(rose) {
        const ok = rose.sectors.filter(known);
        const n = ok.reduce((a, s) => a + s.n, 0);
        const base = n ? ok.reduce((a, s) => a + s.n * s.cpf, 0) / n : null;
        return { n, base, flagged: base === null ? [] : ok.filter(s => s.ci_low > base).map(s => s.sector) };
    }

    function text(rose) {
        const { n, flagged } = analyze(rose);
        if (n === 0) return '樣本不足';
        if (flagged.length === 0) return '高濃度沒有明顯偏向哪個風向';
        const names = [...flagged].sort((a, b) => rose.sectors[b].cpf - rose.sectors[a].cpf).map(i => NAMES[i]);
        return `高濃度較常伴隨${names.slice(0, 3).join('、')}風${names.length > 3 ? `等 ${names.length} 個風向` : ''}`;
    }

    // 這張圖沒有採用哪些資料：風向異常的期間、測站搬到現在位置之前的。都沒有（或檔案是舊格式）就回空字串
    const MONTHS = { spring: [3, 4, 5], summer: [6, 7, 8], autumn: [9, 10, 11], winter: [12, 1, 2] };
    const ym = d => d.slice(0, 7).replace('-', '/');
    function touches(period, season) {
        if (season === 'all' || period.end === null) return true;
        const at = d => Number(d.slice(0, 4)) * 12 + Number(d.slice(5, 7)) - 1;
        for (let m = at(period.start); m <= at(period.end); m++) if (MONTHS[season].includes(m % 12 + 1)) return true;
        return false;
    }
    function basis(rose, doc) {
        const out = [];
        if (rose.n_excluded > 0) {
            // 只列和這一季有重疊的期間
            const spans = (doc.excluded ?? []).filter(p => touches(p, rose.season)).map(p => (p.end === null ? `${ym(p.start)} 起` : ym(p.start) === ym(p.end) ? ym(p.start) : `${ym(p.start)}–${ym(p.end)}`));
            out.push(`已排除風向異常的 ${rose.n_excluded.toLocaleString('en-US')} 小時${spans.length ? `：${spans.join('、')}` : ''}`);
        }
        if (doc.site_since) out.push(`位置改變過，只用 ${ym(doc.site_since)} 起的資料`);
        return out.join('；');
    }

    const el = (tag, attrs, body) => {
        const e = document.createElementNS('http://www.w3.org/2000/svg', tag);
        for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
        if (body !== undefined) e.textContent = body;
        return e;
    };

    // 北在上、順時針。扇形長度是 CPF，虛線圓是整體比例；橘色是明顯偏多的風向，樣本不足的風向留空
    function svg(rose, size = 96) {
        const { base, flagged } = analyze(rose);
        const root = el('svg', { viewBox: '-60 -60 120 120', width: size, height: size, role: 'img', class: 'rose-svg',
            'aria-label': `${POLLUTANTS[rose.pollutant]} ${SEASONS[rose.season]}污染玫瑰圖：${text(rose)}` });
        const R = 46, top = Math.max(0.5, ...rose.sectors.filter(known).map(s => s.cpf));
        root.appendChild(el('circle', { r: R, fill: 'none', stroke: '#ccc', 'stroke-width': 1 }));
        const at = (deg, r) => { const a = (deg - 90) * Math.PI / 180; return `${(r * Math.cos(a)).toFixed(2)} ${(r * Math.sin(a)).toFixed(2)}`; };
        for (const s of rose.sectors) {
            if (!known(s)) continue;
            const c = s.sector * 22.5, r = Math.max(0.5, s.cpf / top * R), on = flagged.includes(s.sector);
            const p = el('path', { d: `M0 0L${at(c - 10.4, r)}A${r.toFixed(2)} ${r.toFixed(2)} 0 0 1 ${at(c + 10.4, r)}Z`, fill: on ? '#d9480f' : '#8fb3d9', 'data-sector': s.sector, ...(on ? { class: 'on' } : {}) });
            p.appendChild(el('title', {}, `${NAMES[s.sector]}風：${Math.round(s.cpf * 100)}%（${s.n} 小時）`));
            root.appendChild(p);
        }
        if (base !== null) root.appendChild(el('circle', { r: (base / top * R).toFixed(2), fill: 'none', stroke: '#333', 'stroke-width': 1, 'stroke-dasharray': '3 2', class: 'base' }));
        for (const [i, t] of [[0, '北'], [4, '東'], [8, '南'], [12, '西']]) {
            const [x, y] = at(i * 22.5, 53.5).split(' ');
            root.appendChild(el('text', { x, y, 'text-anchor': 'middle', 'dominant-baseline': 'central', 'font-size': 10, fill: '#333' }, t));
        }
        return root;
    }

    return { NAMES, POLLUTANTS, UNITS, SEASONS, DISCLAIMER, seasonOf, analyze, text, basis, svg };
})();
if (typeof module === 'object') module.exports = Rose;   // 給 Node 測試用
