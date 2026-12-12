// 效能量測：以錄製好的真實 API 分頁重播（固定每頁延遲），量全部載入時間、長任務總時間、輪播切換耗時。
// 用法：node tests/perf.mjs --root <網站資料夾> --api <錄製資料夾> [--runs 3] [--delay 500] [--label after]
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { launchBrowser } from './lib/cdp.mjs';
import { startServer } from './lib/server.mjs';
import { ensureCdnCache, makeRouter, pagedApi } from './lib/routes.mjs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, v, i, a) => (v.startsWith('--') ? [...acc, [v.slice(2), a[i + 1]]] : acc), []));
const root = args.root, apiDir = args.api;
const runs = Number(args.runs || 3), delay = Number(args.delay || 500), label = args.label || path.basename(root);
if (!root || !apiDir) { console.error('需要 --root 與 --api'); process.exit(1); }

await ensureCdnCache();
const pages = [];
for (const f of (await readdir(apiDir)).filter(f => /^page-\d+\.json$/.test(f))) {
    pages.push({ skip: Number(f.match(/\d+/)[0]), json: JSON.parse(await readFile(path.join(apiDir, f), 'utf8')) });
}
pages.sort((a, b) => a.skip - b.skip);
// 錄製資料的觀測時間已過期；量測時改成「現在」，讓等級分布與舊版 (不看時間) 一致，前後比較的工作量相同
const nowIso = new Date().toISOString();
for (const p of pages) for (const it of p.json.value) for (const o of it.Observations || []) o.phenomenonTime = nowIso;

const INIT = `
window.__perf = { longTasks: [], doneAt: null };
try { new PerformanceObserver(l => { for (const e of l.getEntries()) __perf.longTasks.push([e.startTime, e.duration]); })
      .observe({ type: 'longtask', buffered: true }); } catch (e) {}
document.addEventListener('DOMContentLoaded', () => {
  const el = document.getElementById('station-status-summary');
  new MutationObserver(() => { if (!__perf.doneAt && /全台同步完成/.test(el.textContent)) __perf.doneAt = performance.now(); })
      .observe(el, { childList: true, characterData: true, subtree: true });
  // 量測時關閉自動輪播與開場視窗，避免計時器干擾載入量測
  document.getElementById('auto-play-check').checked = false;
  document.getElementById('modal').style.display = 'none';
});`;

const SWITCH = `(async () => {
  const sel = document.getElementById('quality-select');
  const out = [];
  let lt = 0;
  for (const lv of ['良好', '普通', '不良', '危害', '異常']) {
    await new Promise(r => setTimeout(r, 2000));   // 等上一次運鏡動畫結束
    const t0 = performance.now();
    sel.value = lv; sel.dispatchEvent(new Event('change'));
    await new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
    out.push(performance.now() - t0);
    await new Promise(r => setTimeout(r, 1800));   // 含運鏡動畫期間的長任務
    lt += __perf.longTasks.filter(t => t[0] >= t0 && t[0] < t0 + 1800).reduce((s, t) => s + t[1], 0);
  }
  return { out, lt };
})()`;

const server = await startServer(root);
const results = [];
for (let i = 1; i <= runs; i++) {
    const browser = await launchBrowser();
    try {
        const page = await browser.newPage();
        await page.setViewport(1366, 768);
        await page.setRouter(makeRouter(pagedApi(pages, { delay })));
        await page.addInitScript(INIT);
        await page.goto(server.url);
        await page.waitFor('window.__perf && window.__perf.doneAt', { timeout: 180000, interval: 50 });
        await new Promise(r => setTimeout(r, 1500));
        const load = await page.evaluate(`(() => { const d = __perf.doneAt; const lt = __perf.longTasks.filter(t => t[0] < d);
            return { loadMs: d, longTaskMs: lt.reduce((s, t) => s + t[1], 0), longTaskCount: lt.length,
                     maxLongTaskMs: lt.reduce((m, t) => Math.max(m, t[1]), 0) }; })()`);
        const { out: switches, lt } = await page.evaluate(SWITCH);
        const r = { label, run: i, ...load, switchMeanMs: switches.reduce((a, b) => a + b, 0) / switches.length,
                    switchMaxMs: Math.max(...switches), switchLongTaskMsPerSwitch: lt / switches.length,
                    switches, errors: page.errors.filter(e => !/favicon\.ico/.test(e)).length };
        results.push(r);
        console.log(JSON.stringify(r));
        if (page.errors.length) console.log('errors:', page.errors.slice(0, 5));
    } finally {
        await browser.close();
    }
}
await server.close();
const avg = k => results.reduce((s, r) => s + r[k], 0) / results.length;
console.log(JSON.stringify({ label, runs, delayPerPageMs: delay, pages: pages.length,
    avgLoadMs: avg('loadMs'), avgLongTaskMs: avg('longTaskMs'), avgSwitchMeanMs: avg('switchMeanMs'),
    avgSwitchLongTaskMs: avg('switchLongTaskMsPerSwitch') }));
