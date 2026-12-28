// 國家測站的地面高程：AWS 公開的 Terrarium 高程圖磚 (z12，每格約 35 公尺)
import { readFile } from 'node:fs/promises';
import { inflateSync } from 'node:zlib';
import { dump } from './lib.mjs';
const Z = 12, N = 2 ** Z, cache = new Map();
function png(b) {
    const parts = []; let p = 8, w, h, ct;
    while (p < b.length) { const n = b.readUInt32BE(p), t = b.toString('latin1', p + 4, p + 8); if (t === 'IHDR') { w = b.readUInt32BE(p + 8); h = b.readUInt32BE(p + 12); ct = b[p + 17]; } if (t === 'IDAT') parts.push(b.subarray(p + 8, p + 8 + n)); p += 12 + n; }
    const c = ct === 6 ? 4 : 3, d = inflateSync(Buffer.concat(parts)), s = w * c, o = Buffer.alloc(s * h);
    for (let y = 0; y < h; y++) { const f = d[y * (s + 1)]; for (let x = 0; x < s; x++) { const a = x >= c ? o[y * s + x - c] : 0, u = y ? o[(y - 1) * s + x] : 0, q = x >= c && y ? o[(y - 1) * s + x - c] : 0; let v = 0; if (f === 1) v = a; else if (f === 2) v = u; else if (f === 3) v = (a + u) >> 1; else if (f === 4) { const e = a + u - q, pa = Math.abs(e - a), pb = Math.abs(e - u), pc = Math.abs(e - q); v = pa <= pb && pa <= pc ? a : pb <= pc ? u : q; } o[y * s + x] = d[y * (s + 1) + 1 + x] + v; } }
    return { o, c, w };
}
const out = {};
for (const [id, name, lat, lng] of JSON.parse(await readFile(new URL('./moenv.json', import.meta.url), 'utf8'))) {
    const X = (lng + 180) / 360 * N, r = lat * Math.PI / 180, Y = (1 - Math.asinh(Math.tan(r)) / Math.PI) / 2 * N, k = `${Math.floor(X)}/${Math.floor(Y)}`;
    if (!cache.has(k)) { const res = await fetch(`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${Z}/${k}.png`); if (!res.ok) throw new Error(`HTTP ${res.status}`); cache.set(k, png(Buffer.from(await res.arrayBuffer()))); }
    const { o, c, w } = cache.get(k), i = (Math.floor((Y % 1) * 256) * w + Math.floor((X % 1) * 256)) * c;
    out[id] = [name, Math.round(o[i] * 256 + o[i + 1] + o[i + 2] / 256 - 32768)];
}
console.log(JSON.stringify(out)); dump('dem.json', out);
