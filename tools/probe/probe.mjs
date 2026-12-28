import { writeFile, mkdir } from 'node:fs/promises';
const K = process.env.MOENV_API_KEY;
const red = s => String(s).split(K).join('***');
const get = async u => { const t0 = Date.now(); const r = await fetch(u, { signal: AbortSignal.timeout(90000) }); const t = await r.text(); try { const j = JSON.parse(t); return { status: r.status, r: Array.isArray(j) ? j : j.records ?? [], ms: Date.now() - t0 }; } catch { return { status: r.status, r: [], text: red(t.slice(0, 200)) }; } };
const slim = r => ({ sitename: r.sitename, siteid: r.siteid, aqi: r.aqi, 'pm2.5': r['pm2.5'], datacreationdate: r.datacreationdate });
await mkdir('out', { recursive: true });
try {
    for (const sort of ['datacreationdate%20desc', 'datacreationdate%20desc,siteid%20asc']) {
        const all = [];
        const ps = await Promise.all([0, 1000, 2000].map(o => get(`https://data.moenv.gov.tw/api/v2/aqx_p_488?format=JSON&offset=${o}&limit=1000&sort=${sort}&api_key=${K}`)));
        ps.forEach(p => { console.log('page', sort, p.status, p.r.length, p.ms, p.text ?? ''); all.push(...p.r); });
        const u = new Set(all.map(r => r.siteid + '|' + r.datacreationdate)); const t = {};
        for (const k of u) { const h = k.split('|')[1]; t[h] = (t[h] || 0) + 1; }
        console.log('uniq', u.size, 'of', all.length, JSON.stringify(t));
        for (const k of ['aqi', 'pm2.5']) { const odd = {}; for (const r of all) if (!/^\d+(\.\d+)?$/.test(String(r[k]))) odd[r[k]] = (odd[r[k]] || 0) + 1; console.log('odd', k, JSON.stringify(odd)); }
        await writeFile(`out/488-${sort.includes('siteid') ? 'b' : 'a'}.json`, JSON.stringify(ps.map(p => ({ records: p.r.map(slim) }))));
    }
    const now = await get(`https://data.moenv.gov.tw/api/v2/aqx_p_432?format=JSON&limit=1000&offset=0&api_key=${K}`);
    console.log('432', now.r.length, now.r[0]?.publishtime);
    await writeFile('out/432.json', JSON.stringify({ records: now.r }));
} catch (e) { console.log('ERR', red(e.message)); process.exitCode = 1; }
