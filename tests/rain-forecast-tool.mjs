// 降雨預報抓取與對位的測試 (不需要瀏覽器)。由 run-tests.mjs 呼叫，也可單獨執行：
//   node tests/rain-forecast-tool.mjs
// 三份 *-real-20261228.json.gz 是 2026-12-28 19:16 用授權碼取得的真實回應 (同一次抓取)
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { normalize, stationIndex } from '../tools/fetch-rain.mjs';
import { buildDoc, gridValue, parseGrid, parsePop } from '../tools/fetch-rain-forecast.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOW = Date.parse('2026-12-28T19:16:00+08:00');
const HOUR = 3600 * 1000;
export const realFixture = async name => JSON.parse(gunzipSync(await readFile(path.join(ROOT, 'tests/fixtures', `cwa-${name}-real-20261228.json.gz`))).toString('utf8'));

export async function rainForecastChecks(check) {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'aq-rainfc-'));
    try {
        const [obs, qpf, pops] = await Promise.all(['O-A0002-001', 'F-B0046-001', 'F-D0047-093'].map(realFixture));
        const { stations, flags } = normalize(obs, NOW);
        const windows = ['today', 'm10', 'h1', 'h3', 'h6', 'h12', 'h24'];
        check('雨量真實回應 (2026-12-28)：1,332 站 7 個時段全部有數值', stations.length === 1332 && stations.every(s => windows.every(w => s[w] !== null)), JSON.stringify(flags));

        const grid = parseGrid(qpf), pop = parsePop(pops), index = stationIndex(obs, stations);
        check('未來 1 小時真實回應：441×561 格、發布時間正確', grid.values.length === 441 * 561 && grid.issued === Date.parse('2026-12-28T19:00:00+08:00'), `${grid.nx}×${grid.ny}`);
        check('降雨機率真實回應：22 縣市 368 個鄉鎮、32 個 3 小時時段', pop.towns.length === 368 && new Set(pop.towns.map(t => t.name.slice(0, 3))).size === 22 && pop.towns.every(t => t.pop.length === 32 && t.pop.every(v => v !== null)));
        const doc = buildDoc({ index, grid, pop, now: NOW });
        // 預期值由另一支 Python 程式直接從原始回應算出，不經過這裡的程式
        const expected = { C0A970: [0.2, '新北市貢寮區', 80], C0S730: [0.8, '臺東縣綠島鄉', 70], C0U750: [0.7, '宜蘭縣頭城鎮', 60], C0T9I0: [1.3, '花蓮縣豐濱鄉', 20], C0H9C0: [null, '南投縣仁愛鄉', 20], 466920: [null, '臺北市中正區', 60] };
        const got = Object.fromEntries(Object.keys(expected).map(id => { const s = doc.stations[id]; return [id, [s.r, doc.towns[s.t].name, doc.towns[s.t].pop[3]]]; }));
        check('對位：抽 6 站，格點雨量與所在鄉鎮機率和獨立計算相同', JSON.stringify(got) === JSON.stringify(expected), JSON.stringify(got));
        const noTown = Object.keys(index).filter(id => !('t' in (doc.stations[id] ?? {}))).sort();
        const noGrid = Object.keys(index).filter(id => !('r' in (doc.stations[id] ?? {}))).sort();
        check('對位：只有彭佳嶼、東沙島、南沙島不套用鄉鎮預報 (離預報點太遠)；東沙島、南沙島在格網外',
            JSON.stringify(noTown) === '["466950","468100","469020"]' && JSON.stringify(noGrid) === '["468100","469020"]', JSON.stringify({ noTown, noGrid }));

        const g = { lng0: 118, lat0: 20, res: 0.0125, nx: 3, ny: 2, values: [1, 2, 3, 4, -99, 0] };
        const cells = [gridValue(g, 20, 118), gridValue(g, 20, 118.025), gridValue(g, 20.0125, 118), gridValue(g, 20.0125, 118.0125), gridValue(g, 20.0125, 118.025), gridValue(g, 19.9, 118), gridValue(g, 20, 118.04), gridValue(g, null, null)];
        check('格點：左下角起先往東再往北；-99 為 null 不是 0；範圍外為 undefined', JSON.stringify(cells.map(v => (v === undefined ? 'out' : v))) === '[1,3,4,null,0,"out","out","out"]', JSON.stringify(cells));
        const bad = [() => parseGrid({}), () => parseGrid({ cwaopendata: { dataset: { ...qpf.cwaopendata.dataset, contents: { content: '1,2,3' } } } }), () => parsePop(pops.slice(0, 2)), () => parsePop([{ records: {} }])];
        check('格式不符 (缺參數、格點數不對、鄉鎮太少) 會丟出錯誤，不產生錯的預報', bad.every(f => { try { f(); return false; } catch { return true; } }));

        const old = buildDoc({ index, grid: null, pop, now: NOW });
        const reuse = buildDoc({ index, grid, pop: null, prev: old, now: NOW + 5 * HOUR });
        check('降雨機率這次失敗：沿用上一版並保留原取得時間；上一版過期則不用',
            reuse.towns.length === 368 && reuse.pop.fetchedAt === old.pop.fetchedAt && reuse.stations.C0S730.r === 0.8
            && buildDoc({ index, grid, pop: null, prev: old, now: NOW + 100 * HOUR }).pop === null && buildDoc({ index, prev: old, now: NOW + 100 * HOUR }) === null);

        // 假伺服器：部分失敗、每次最多 5 個縣市、授權碼不外洩
        const KEY = 'CWA-TEST-SECRET-0002';
        const indexFile = path.join(tmp, 'index.json'), prevFile = path.join(tmp, 'prev.json');
        await writeFile(indexFile, JSON.stringify(index));
        await writeFile(prevFile, JSON.stringify(old));
        let down = '';
        const asked = [], seen = [];
        const srv = http.createServer((req, res) => {
            const u = new URL(req.url, 'http://x');
            seen.push({ url: req.url, auth: req.headers.authorization });
            const isPop = u.pathname.includes('F-D0047-093');
            if (down === 'both' || down === (isPop ? 'pop' : 'nowcast')) { res.writeHead(500); return res.end(`error ${KEY}`); }
            if (!isPop) return res.end(JSON.stringify(qpf));
            const ids = u.searchParams.get('locationId').split(',').slice(0, 5);   // 真實 API 超過 5 個時只回前 5 個
            asked.push(...ids);
            const wanted = new Set(ids.map(x => x.replace(/^F-/, '')));
            res.end(JSON.stringify({ records: { Locations: pops.flatMap(p => p.records.Locations).filter(l => wanted.has(l.Dataid)) } }));
        });
        await new Promise(r => srv.listen(0, '127.0.0.1', r));
        const base = `http://127.0.0.1:${srv.address().port}`;
        const run = (name, args = [], now = NOW) => new Promise(resolve => {
            const out = path.join(tmp, `${name}.json`);
            execFile(process.execPath, ['tools/fetch-rain-forecast.mjs', '--index', indexFile, '--out', out, '--now', new Date(now).toISOString(), ...args],
                { cwd: ROOT, encoding: 'utf8', env: { ...process.env, CWA_API_KEY: KEY, CWA_API_BASE: `${base}/rest`, CWA_FILE_BASE: `${base}/file`, CWA_RETRY_BASE_MS: '5' } },
                async (err, stdout, stderr) => resolve({ code: err ? err.code : 0, log: String(stdout) + String(stderr), text: existsSync(out) ? await readFile(out, 'utf8') : '' }));
        });
        try {
            const ok = await run('ok');
            const d = ok.code === 0 ? JSON.parse(ok.text) : null;
            check('預報抓取：22 縣市分批查完，輸出與直接計算相同', d?.towns.length === 368 && asked.length === 22 && JSON.stringify(d.stations) === JSON.stringify(buildDoc({ index, grid, pop: { ...pop, towns: d.towns }, now: NOW }).stations), ok.log.trim());
            check('預報輸出小於 150 KB (手機不下載原始格點)', ok.text.length > 0 && Buffer.byteLength(ok.text) < 150 * 1024, `${Buffer.byteLength(ok.text)} bytes`);
            check('預報：授權碼只在 header，不在網址、輸出與執行記錄', seen.every(s => s.auth === KEY && !s.url.includes(KEY)) && !ok.text.includes(KEY) && !ok.log.includes(KEY));
            down = 'nowcast';
            const a = await run('a');
            check('雷達估計失敗：降雨機率照常輸出，發警告並遮蔽授權碼', a.code === 0 && JSON.parse(a.text).nowcast === null && JSON.parse(a.text).towns.length === 368 && a.log.includes('::warning::') && !a.log.includes(KEY));
            down = 'pop';
            const b = await run('b', ['--prev', prevFile]);
            check('降雨機率失敗：雷達估計照常輸出，機率沿用上一版', b.code === 0 && JSON.parse(b.text).nowcast !== null && JSON.parse(b.text).pop.fetchedAt === old.pop.fetchedAt, b.log.trim().split('\n').pop());
            down = 'both';
            const c = await run('c');
            check('兩種都失敗且沒有上一版：exit 1、不寫檔', c.code === 1 && c.text === '' && !c.log.includes(KEY));
            down = '';
            const late = await run('late', [], NOW + HOUR);
            check('過期的雷達估計不採用', late.code === 0 && JSON.parse(late.text).nowcast === null && late.log.includes('已過期'));
        } finally {
            await new Promise(r => { srv.close(r); srv.closeAllConnections(); });
        }

        const wf = await readFile(path.join(ROOT, '.github', 'workflows', 'rain-data.yml'), 'utf8');
        const step = wf.slice(wf.indexOf('- name: 抓取降雨預報'), wf.indexOf('- name: 發布'));
        check('workflow：預報步驟失敗或逾時不影響觀測資料發布', step.includes('continue-on-error: true') && /timeout-minutes: \d/.test(step) && step.includes("if: hashFiles('out/rain-stations.json') != ''"));
        check('workflow：只有 main 發布到 rain-data，其他分支發布到 rain-data-preview', wf.includes("TARGET: ${{ github.ref == 'refs/heads/main' && 'rain-data' || 'rain-data-preview' }}"));
    } finally {
        await rm(tmp, { recursive: true, force: true });
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    let failed = 0, total = 0;
    await rainForecastChecks((name, cond, detail = '') => {
        total++;
        if (!cond) failed++;
        console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
    });
    console.log(`\n總計 ${total} 項，通過 ${total - failed}，失敗 ${failed}`);
    process.exit(failed ? 1 : 0);
}
