// 本機污染源分析的冒煙測試：服務起來後逐一打端點，結果寫到 02_data/smoke.json。
// 用法：node tools/smoke-source.mjs [--url http://127.0.0.1:8088] [--startup-seconds 46.6]
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const arg = (name, def) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : def; };
const base = arg('--url', 'http://127.0.0.1:8088'), started = arg('--startup-seconds', null);
const get = async p => { const r = await fetch(base + p, { signal: AbortSignal.timeout(20000) }); return { status: r.status, text: await r.text() }; };
const checks = [];
const step = async (name, fn) => {
    const t0 = Date.now();
    try { checks.push({ name, ok: true, detail: await fn(), ms: Date.now() - t0 }); } catch (e) { checks.push({ name, ok: false, detail: e.message, ms: Date.now() - t0 }); }
};
const need = (cond, msg) => { if (!cond) throw new Error(msg); };

let stations = [];
await step('/health 回 ok，且有測站、時資料與分析結果', async () => {
    const r = await get('/health'), j = JSON.parse(r.text);
    need(r.status === 200 && j.status === 'ok' && j.stations > 0 && j.hourly_rows > 0 && j.cpf_rows > 0, `HTTP ${r.status} ${r.text.slice(0, 200)}`);
    return j;
});
await step('/api/stations 有測站', async () => {
    const r = await get('/api/stations');
    stations = JSON.parse(r.text);
    need(r.status === 200 && stations.length > 0, `HTTP ${r.status}`);
    return `${stations.length} 站`;
});
await step('每一站的玫瑰圖都讀得到，且帶免責文字', async () => {
    for (const s of stations) {
        const r = await get(`/api/roses/${encodeURIComponent(s.station_id)}`), j = JSON.parse(r.text);
        need(r.status === 200 && j.roses.length > 0 && j.roses.every(x => x.sectors.length === 16) && j.disclaimer === '方向提示，不是污染源判定', `${s.station_id} HTTP ${r.status}`);
    }
    return `${stations.length} 站`;
});
await step('不存在的測站回 404', async () => { const r = await get('/api/roses/nope'); need(r.status === 404, `HTTP ${r.status}`); return 404; });
await step('本機網頁與共用的玫瑰圖程式讀得到', async () => {
    const html = await get('/');
    const src = html.text.match(/src="([^"]*rose\.js)"/)?.[1];
    need(html.status === 200 && src, `HTTP ${html.status}`);
    const js = await get(new URL(src, `${base}/`).pathname);
    need(js.status === 200 && js.text.includes('const Rose'), `rose.js HTTP ${js.status}`);
    return 'ok';
});
if (started !== null) checks.push({ name: '3 分鐘內可用', ok: Number(started) <= 180, detail: `${started} 秒` });

const ok = checks.every(c => c.ok);
const out = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '02_data', 'smoke.json');
await writeFile(out, JSON.stringify({ ok, checks }, null, 2) + '\n');
for (const c of checks) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}  — ${JSON.stringify(c.detail)}`);
process.exit(ok ? 0 : 1);
