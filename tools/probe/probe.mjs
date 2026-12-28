// 一次性探查：只印欄位與數值，不寫檔、不發布。
const K = process.env.MOENV_API_KEY, C = process.env.CWA_API_KEY;
const red = s => String(s).split(K).join('***').split(C).join('***');
const get = async u => { const r = await fetch(u, { signal: AbortSignal.timeout(90000) }); const t = await r.text(); try { return { status: r.status, json: JSON.parse(t), bytes: t.length }; } catch { return { status: r.status, text: red(t.slice(0, 200)) }; } };
const recs = j => Array.isArray(j) ? j : j?.records ?? [];
try {
    const a = await get(`https://data.moenv.gov.tw/api/v2/aqx_p_432?format=JSON&limit=1000&offset=0&api_key=${K}`);
    const ra = recs(a.json);
    console.log('432', a.status, ra.length, JSON.stringify(ra[0]));
    const times = {}; for (const r of ra) times[r.publishtime] = (times[r.publishtime] || 0) + 1; console.log('432 times', JSON.stringify(times));
    console.log('432 fields', red(JSON.stringify(a.json?.fields ?? null)));
    for (const k of ['wind_speed', 'wind_direc', 'pm10', 'o3', 'no2', 'so2', 'co', 'pm2.5', 'aqi']) {
        const odd = {}; let n = 0; for (const r of ra) { const v = String(r[k]); if (!/^\d+(\.\d+)?$/.test(v)) odd[v] = (odd[v] || 0) + 1; else n++; }
        console.log('432', k, n, 'odd', JSON.stringify(odd));
    }
    for (const q of ['sort=datacreationdate%20desc&limit=300', 'limit=5']) {
        const b = await get(`https://data.moenv.gov.tw/api/v2/aqx_p_488?format=JSON&offset=0&${q}&api_key=${K}`);
        const rb = recs(b.json); const t = {}; for (const r of rb) t[r.datacreationdate] = (t[r.datacreationdate] || 0) + 1;
        console.log('488', q, b.status, rb.length, JSON.stringify(rb[0] ?? b.text), JSON.stringify(t));
    }
    // 風向慣例核對：氣象署測站 (WindDirection 為風的來向) 對最近的環境部測站
    const c = await get(`https://opendata.cwa.gov.tw/api/v1/rest/datastore/O-A0003-001?Authorization=${C}&format=JSON`);
    const cs = (c.json?.records?.Station ?? []).map(s => ({ n: s.StationName, t: s.ObsTime?.DateTime, ws: Number(s.WeatherElement?.WindSpeed), wd: Number(s.WeatherElement?.WindDirection), p: s.GeoInfo?.Coordinates?.find(x => x.CoordinateName === 'WGS84') }));
    console.log('CWA', c.status, cs.length, JSON.stringify(cs[0]));
    const best = {}; for (const r of ra) if (!best[r.siteid] || r.publishtime > best[r.siteid].publishtime) best[r.siteid] = r;
    const rows = [];
    for (const r of Object.values(best)) {
        const la = +r.latitude, ln = +r.longitude, wd = parseFloat(r.wind_direc), ws = parseFloat(r.wind_speed);
        let m = null, d = 1e9; for (const s of cs) { if (!s.p || !(s.ws >= 0) || !(s.wd >= 0) || s.wd > 360) continue; const x = Math.hypot((+s.p.StationLatitude - la) * 111, (+s.p.StationLongitude - ln) * 101); if (x < d) { d = x; m = s; } }
        if (m && d < 12 && Number.isFinite(wd)) rows.push({ a: r.sitename, wd, ws, b: m.n, cwd: m.wd, cws: m.ws, km: d.toFixed(1), diff: Math.abs(((wd - m.wd + 540) % 360) - 180) });
    }
    rows.forEach(x => console.log('CMP', JSON.stringify(x)));
    console.log('obs', best[1]?.publishtime, cs[0]?.t);
} catch (e) { console.log('ERR', red(e.message)); process.exitCode = 1; }
