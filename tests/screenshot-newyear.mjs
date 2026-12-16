// 跨年倒數與煙火截圖：模擬時鐘停在 12/31 23:59:5x 與 1/1 00:00，截圖存 02_data/。
// 用法：node tests/screenshot-newyear.mjs [截圖日期標記，預設今天 YYYYMMDD]
import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchBrowser } from './lib/cdp.mjs';
import { startServer } from './lib/server.mjs';
import { ensureCdnCache, makeRouter, pagedApi } from './lib/routes.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, '02_data');
const stamp = process.argv[2] || new Date().toISOString().slice(0, 10).replace(/-/g, '');
const START = Date.parse('2026-12-31T23:59:40+08:00');
const CLOCK_INIT = `(() => { const R = Date; let off = ${START} - R.now();
  class F extends R { constructor(...a) { if (a.length === 0) super(R.now() + off); else super(...a); } static now() { return R.now() + off; } }
  globalThis.Date = F; globalThis.__setNow = ms => { off = ms - R.now(); }; })();`;
const t = START;
const item = (id, val, lng, lat) => ({ '@iot.id': id, Thing: { name: `測站${id}`, properties: { city: '臺北市' }, Locations: [{ location: { coordinates: [lng, lat] } }] },
    Observations: [{ result: val, phenomenonTime: new Date(t - 60000).toISOString() }] });
const PAGES = [{ skip: 0, json: { value: Array.from({ length: 40 }, (_, i) => item(i + 1, 5 + i * 4, 121.3 + (i % 8) * 0.06, 24.9 + Math.floor(i / 8) * 0.05)) } }];

await mkdir(OUT, { recursive: true });
await ensureCdnCache();
const server = await startServer(ROOT);
const browser = await launchBrowser();
const files = [];
try {
    for (const vp of [{ name: 'desktop', w: 1366, h: 768, mobile: false }, { name: 'mobile', w: 375, h: 812, mobile: true }]) {
        const page = await browser.newPage();
        await page.setViewport(vp.w, vp.h, vp.mobile);
        await page.setRouter(makeRouter(pagedApi(PAGES)));
        await page.addInitScript(CLOCK_INIT);
        await page.goto(server.url);
        await page.evaluate(`document.getElementById('auto-play-check').checked = false; closeStartModal(); true`);
        await page.waitFor(`syncPromise === null && stations.size > 0`);
        const shots = [['countdown', '2026-12-31T23:59:53.2+08:00', 300], ['fireworks', '2027-01-01T00:00:00+08:00', 2500]];
        for (const [label, iso, wait] of shots) {
            await page.evaluate(`__setNow(Date.parse(${JSON.stringify(iso)})); updateClocks(); true`);
            await new Promise(r => setTimeout(r, wait));
            const f = `screenshot_newyear_${label}_${vp.name}_${stamp}.png`;
            await writeFile(path.join(OUT, f), await page.screenshot());
            files.push(`02_data/${f}`);
        }
        if (page.errors.length) console.log('errors:', page.errors.join(' | '));
        await page.close();
    }
} finally {
    await browser.close();
    await server.close();
}
console.log(files.join('\n'));
