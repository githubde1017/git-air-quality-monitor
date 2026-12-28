import { gzipSync } from 'node:zlib';
import { key } from '../lib/cwa.mjs';
export const H = 'https://opendata.cwa.gov.tw';
export const dump = (tag, v) => { const s = gzipSync(typeof v === 'string' ? v : JSON.stringify(v), { level: 9 }).toString('base64'); for (let i = 0; i < s.length; i += 8000) console.log(`@${tag}:${s.slice(i, i + 8000)}`); };
export async function get(url, ms = 200000) {
    const r = await fetch(url, { headers: { Authorization: key }, signal: AbortSignal.timeout(ms) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
}
