import { gzipSync } from 'node:zlib';
import { key, redact } from '../lib/cwa.mjs';
const H = 'https://opendata.cwa.gov.tw';
const dump = (tag, buf) => { const s = gzipSync(buf, { level: 9 }).toString('base64'); for (let i = 0; i < s.length; i += 8000) console.log(`@${tag}:${s.slice(i, i + 8000)}`); };
async function get(url) {
    const r = await fetch(url, { headers: { Authorization: key }, signal: AbortSignal.timeout(200000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return Buffer.from(await r.arrayBuffer());
}
// 物件骨架：陣列只留第一個元素
const shape = (o, d = 0) => Array.isArray(o) ? [`len ${o.length}`, shape(o[0], d + 1)] : o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, shape(v, d + 1)])) : o;
for (const d of ['O-A0001-001', 'O-A0003-001']) {
    dump(`${d}.json`, redact((await get(`${H}/fileapi/v1/opendataapi/${d}?format=JSON`)).toString('utf8')));
    try { dump(`${d}.pdf`, await get(`${H}/opendatadoc/Observation/${d}.pdf`)); } catch (e) { console.log(d, e.message); }
}
for (const d of ['C-B0024-001', 'C-B0024-002']) {
    const j = JSON.parse((await get(`${H}/fileapi/v1/opendataapi/${d}?format=JSON`)).toString('utf8'));
    console.log(d, redact(JSON.stringify(shape(j))).slice(0, 6000));
    try { dump(`${d}.pdf`, await get(`${H}/opendatadoc/Climate/${d}.pdf`)); } catch (e) { console.log(d, 'pdf', e.message); }
}
dump('C-B0074-002.json', redact((await get(`${H}/fileapi/v1/opendataapi/C-B0074-002?format=JSON`)).toString('utf8')));
dump('C-B0074-001.json', redact((await get(`${H}/fileapi/v1/opendataapi/C-B0074-001?format=JSON`)).toString('utf8')));
