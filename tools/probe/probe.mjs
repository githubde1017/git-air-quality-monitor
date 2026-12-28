// 一次性：抓高雄市 2023-12-01 ～ 2026-11-30 國家測站逐時資料，存成原始字串 CSV（不合併）
import { mkdir, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
const K = process.env.MOENV_API_KEY;
const red = s => String(s).split(K).join('***');
const COLS = ['siteid', 'sitename', 'county', 'longitude', 'latitude', 'datacreationdate', 'pm2.5', 'pm10', 'so2', 'no2', 'nox', 'co', 'o3', 'windspeed', 'winddirec'];
const months = []; for (let y = 2023, m = 12; y < 2026 || m <= 12; m === 12 ? (y++, m = 1) : m++) months.push(`${y}-${String(m).padStart(2, '0')}-01 00:00`);
let calls = 0;
async function page(start, off) {
    const f = encodeURIComponent(`county,EQ,高雄市|datacreationdate,GR,${start}`);
    const u = `https://data.moenv.gov.tw/api/v2/aqx_p_488?format=JSON&api_key=${K}&limit=1000&offset=${off}&sort=datacreationdate%20asc,siteid%20asc&filters=${f}`;
    for (let i = 0; i < 5; i++) {
        try {
            calls++;
            const r = await fetch(u, { signal: AbortSignal.timeout(60000) }); const x = await r.text(); const j = JSON.parse(x);
            return (Array.isArray(j) ? j : j.records).map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k.toLowerCase(), v])));
        } catch (e) { console.log('retry', start, off, red(e.message).slice(0, 120)); await new Promise(r => setTimeout(r, 3000 * (i + 1))); }
    }
    throw new Error(`失敗 ${start} ${off}`);
}
async function month(i) {
    const [a, b] = [months[i], months[i + 1]], rows = [];
    for (let off = 0; ; off += 1000) {
        const p = await page(a, off); rows.push(...p.filter(r => r.datacreationdate >= a && r.datacreationdate < b));
        if (p.length < 1000 || p.at(-1).datacreationdate >= b) break;
    }
    console.log(a.slice(0, 7), rows.length, '站', new Set(rows.map(r => r.sitename)).size, 'siteid nan', rows.filter(r => !/^\d+$/.test(r.siteid)).length, '縣市', [...new Set(rows.map(r => r.county))].join());
    return rows;
}
const N = months.length - 1, res = Array(N); let next = 0;
await Promise.all([0, 1, 2].map(async () => { while (next < N) { const i = next++; res[i] = await month(i); } }));
const q = v => v === null || v === undefined ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v);
const csv = [COLS.join(), ...res.flat().map(r => COLS.map(c => q(r[c])).join())].join('\n') + '\n';
await mkdir('data', { recursive: true });
const gz = gzipSync(csv, { level: 9 }); await writeFile('data/kaohsiung.csv.gz', gz);
console.log('months', N, 'rows', res.flat().length, 'calls', calls, 'gz', gz.length);
