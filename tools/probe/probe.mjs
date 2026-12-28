// 探查 aqx_p_488 歷史資料能查到多早、月份與測站篩選是否有效（一次性，不合併）
import { mkdir, writeFile } from 'node:fs/promises';
const K = process.env.MOENV_API_KEY;
const red = s => String(s).split(K).join('***');
const base = `https://data.moenv.gov.tw/api/v2/aqx_p_488?format=JSON&api_key=${K}`;
await mkdir('out', { recursive: true });
async function get(q) {
    const t = Date.now();
    try {
        const r = await fetch(base + q, { signal: AbortSignal.timeout(60000) });
        const x = await r.text();
        let j; try { j = JSON.parse(x); } catch { return { err: `HTTP ${r.status} ${red(x).slice(0, 150)}` }; }
        const a = Array.isArray(j) ? j : j.records ?? [];
        return { a, ms: Date.now() - t, total: j.total, keys: Array.isArray(j) ? 'array' : Object.keys(j).join() };
    } catch (e) { return { err: red(e.message) }; }
}
const lc = r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k.toLowerCase(), v]));
const cases = {
    desc: '&limit=5&sort=datacreationdate%20desc',
    asc: '&limit=5&sort=datacreationdate%20asc',
    ym_us_2026_11: '&limit=1000&year_month=2026_11',
    ym_dash_2026_11: '&limit=1000&year_month=2026-11',
    ym_sp_2026_11: '&limit=1000&year_month=2026%2011',
    ym_us_2017_01: '&limit=1000&year_month=2017_01',
    ym_us_2016_12: '&limit=1000&year_month=2016_12',
    ym_us_2016_11: '&limit=1000&year_month=2016_11',
    f_site: '&limit=5&filters=siteid,EQ,58',
    f_site_ym: '&limit=1000&year_month=2026_11&filters=siteid,EQ,58',
    f_date: '&limit=5&filters=datacreationdate,GR,2026-11-01%2000:00&sort=datacreationdate%20asc',
    f_county_ym: '&limit=1000&year_month=2025_01&filters=county,EQ,' + encodeURIComponent('高雄市'),
};
for (const [n, q] of Object.entries(cases)) {
    const r = await get(q);
    if (r.err) { console.log(n, 'ERR', r.err); continue; }
    const a = r.a.map(lc), d = a.map(x => x.datacreationdate).sort();
    const pct = f => a.length ? Math.round(100 * a.filter(x => x[f] !== undefined && !['', '-', null].includes(x[f])).length / a.length) : 0;
    console.log(n, `n=${a.length} total=${r.total} ${r.ms}ms ${d[0]} ~ ${d.at(-1)} 站=${new Set(a.map(x => x.siteid)).size} 有值% ws=${pct('windspeed')} wd=${pct('winddirec')} pm25=${pct('pm2.5')} so2=${pct('so2')} no2=${pct('no2')}`);
    if (a[0]) console.log('   ', JSON.stringify(a[0]));
    await writeFile(`out/${n}.json`, JSON.stringify(r.a));
}
