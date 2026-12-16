// 真實 API 完整載入：桌機 (1366x768) 與手機 (375x812) 各一次，截圖存 02_data/，回報 console error。
// 用法：node tests/real-api.mjs [截圖日期標記，預設今天 YYYYMMDD]
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchBrowser } from './lib/cdp.mjs';
import { startServer } from './lib/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, '02_data');
const stamp = process.argv[2] || new Date().toISOString().slice(0, 10).replace(/-/g, '');
await mkdir(OUT, { recursive: true });

const server = await startServer(ROOT);
const browser = await launchBrowser();
const summary = [];
try {
    for (const vp of [{ name: 'desktop', w: 1366, h: 768, mobile: false }, { name: 'mobile', w: 375, h: 812, mobile: true }]) {
        const page = await browser.newPage();
        await page.setViewport(vp.w, vp.h, vp.mobile);
        // AQ_NATIONAL_FILE：moenv-data 分支尚未發布時，以本機抓到的 moenv-stations.json 代替，其他請求照常走真實網路
        if (process.env.AQ_NATIONAL_FILE) {
            const body = await readFile(process.env.AQ_NATIONAL_FILE);
            await page.setRouter(url => new URL(url).pathname.endsWith('/moenv-data/moenv-stations.json')
                ? { body, headers: { 'Content-Type': 'application/json' } } : null);
        }
        const t0 = Date.now();
        await page.goto(server.url);
        await page.evaluate(`document.querySelector('.close-btn').click(); true`);
        await page.waitFor(`syncPromise === null && /全台同步完成|同步中斷/.test(document.getElementById('station-status-summary').textContent)`, { timeout: 240000, interval: 250 });
        const loadMs = Date.now() - t0;
        await new Promise(r => setTimeout(r, 3000));   // 等圖磚與重繪
        const info = await page.evaluate(`(() => {
            const counts = {}; for (const r of stations.values()) counts[r.level] = (counts[r.level] || 0) + 1;
            return { status: document.getElementById('station-status-summary').textContent,
                     freshness: document.getElementById('data-freshness').textContent,
                     banner: getComputedStyle(document.getElementById('stale-banner')).display === 'none' ? '(隱藏)' : document.getElementById('stale-banner').textContent,
                     stations: stations.size, counts, title: document.title,
                     national: document.getElementById('national-info').textContent, nationalMarkers: nationalLayer.getLayers().length,
                     nationalLevels: national.recs.reduce((a, r) => (a[r.level] = (a[r.level] || 0) + 1, a), {}),
                     leaflet: L.version, chart: Chart.version }; })()`);
        const file = `screenshot_${vp.name}_${stamp}.png`;
        await writeFile(path.join(OUT, file), await page.screenshot());
        const r = { viewport: `${vp.w}x${vp.h}`, loadMs, ...info, screenshot: `02_data/${file}`, errors: page.errors };
        summary.push(r);
        console.log(JSON.stringify(r, null, 1));
        await page.close();
    }
} finally {
    await browser.close();
    await server.close();
}
process.exit(summary.every(s => s.errors.length === 0 && /全台同步完成/.test(s.status)) ? 0 : 1);
