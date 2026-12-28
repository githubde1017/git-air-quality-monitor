// 雨量抓取工具與 workflow 的測試 (不需要瀏覽器)。由 run-tests.mjs 呼叫，也可單獨執行：
//   node tests/rain-tool.mjs
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalize, readRain } from '../tools/fetch-rain.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = 'tests/fixtures/cwa-O-A0002-001.json';

export async function rainToolChecks(check) {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'aq-rain-'));
    const run = (args, env = {}) => new Promise(resolve => {
        execFile(process.execPath, ['tools/fetch-rain.mjs', ...args], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, CWA_API_KEY: '', CWA_RETRY_BASE_MS: '10', ...env } },
            (err, stdout, stderr) => resolve({ code: err ? err.code : 0, out: String(stdout) + String(stderr) }));
    });
    try {
        // 代碼對照：[原始值, 時段小時, 預期 mm, 預期旗標]
        const codes = [[0, 1, 0, ''], ['12.5', 1, 12.5, ''], [-99, 1, null, 'missing'], ['-99.0', 24, null, 'missing'], ['', 1, null, 'missing'], [null, 1, null, 'missing'], [undefined, 1, null, 'missing'],
            ['X', 1, null, 'fault'], ['T', 1, 0, 'trace'], [-98, 6, 0, 'dry6h'], [-98, 12, null, 'dry6h'], [-98, 24, null, 'dry6h'], [-998, 1, null, 'unknown'], ['abc', 1, null, 'unknown']];
        const badCodes = codes.filter(([raw, h, mm, flag]) => { const v = readRain(raw, h); return v.mm !== mm || v.flag !== flag; });
        check(`fetch-rain：特殊代碼 ${codes.length} 種情況都正確，缺值不會變成 0`, badCodes.length === 0, JSON.stringify(badCodes));

        const raw = JSON.parse(await readFile(path.join(ROOT, FIXTURE), 'utf8'));
        const outFile = path.join(tmp, 'a.json');
        const r1 = await run(['--input', FIXTURE, '--out', outFile, '--min', '5']);
        const doc = r1.code === 0 ? JSON.parse(await readFile(outFile, 'utf8')) : null;
        const by = Object.fromEntries((doc?.stations || []).map(s => [s.id, s]));
        check('fetch-rain：13 筆整理成 11 站 (無 WGS84 略過、重複站留最新)', doc?.count === 11 && doc.stations.length === 11 && !by.TEST08 && by.TEST01?.h1 === 41, r1.out.trim());
        const fields = { today: 'Now', m10: 'Past10Min', h1: 'Past1hr', h3: 'Past3hr', h6: 'Past6Hr', h12: 'Past12hr', h24: 'Past24hr' };
        const mismatch = [];
        for (const id of ['466940', '466900', 'C1I230', 'TEST01', 'TEST02']) {
            const src = raw.records.Station.find(s => s.StationId === id);
            for (const [k, f] of Object.entries(fields)) if (by[id]?.[k] !== Number(src.RainfallElement[f].Precipitation)) mismatch.push(`${id}.${k}`);
        }
        check('fetch-rain：抽 5 站，7 個時段逐欄與原始資料相同', mismatch.length === 0, mismatch.join(','));
        check('fetch-rain：使用 WGS84 座標、時間轉 UTC、latest 為最新觀測',
            by['466940']?.lat === 25.13331 && by['466940']?.lng === 121.74048 && by['466940']?.time === '2026-12-12T07:50:00.000Z' && doc.latest === '2026-12-12T07:50:00.000Z', JSON.stringify(by['466940']));
        check('fetch-rain：雨跡與儀器故障另外註記，供網頁顯示', by.TEST04?.notes?.h1 === 'trace' && by.TEST04?.notes?.m10 === 'fault' && by.TEST04?.h1 === 0 && by.TEST04?.m10 === null, JSON.stringify(by.TEST04));
        check('fetch-rain：出現未定義的值時發警告', /::warning::雨量資料出現 2 個/.test(r1.out), r1.out.trim());
        check('fetch-rain：檔案下載格式 (cwaopendata.dataset.Station) 也能解析', normalize({ cwaopendata: { dataset: { Station: raw.records.Station } } }).stations.length === 11);

        const future = normalize(raw, Date.parse('2026-12-12T12:30:00+08:00'));
        check('fetch-rain：觀測時間比現在晚超過 1 小時的紀錄會略過', future.stations.length === 1 && future.stations[0].id === 'TEST07', `${future.stations.length} 站`);

        // 2026-12-28 上線後發現：6 小時欄位大小寫與其他時段不同，全部測站變成無資料
        const upper = normalize({ records: { Station: raw.records.Station.map(s => ({ ...s, RainfallElement: Object.fromEntries(Object.entries(s.RainfallElement).map(([k, v]) => [k.toUpperCase(), v])) })) } });
        check('fetch-rain：雨量欄位名稱不分大小寫', JSON.stringify(upper.stations) === JSON.stringify(doc?.stations));
        const renamed = path.join(tmp, 'renamed.json'), outR = path.join(tmp, 'r.json');
        await writeFile(renamed, JSON.stringify(raw).replaceAll('"Past6Hr"', '"Past360Min"'));
        const rn = await run(['--input', renamed, '--out', outR, '--min', '5']);
        check('fetch-rain：某時段全部測站沒有數值時發警告並列出目前欄位，其他時段照常輸出', rn.code === 0 && existsSync(outR) && /::warning::Past6hr 全部測站都沒有數值.*Past360Min/.test(rn.out), rn.out.trim());

        const outB = path.join(tmp, 'b.json');
        const few = await run(['--input', FIXTURE, '--out', outB]);
        check('fetch-rain：測站數少於下限時不寫檔、exit 1', few.code === 1 && !existsSync(outB) && few.out.includes('有效測站只有 11 站'), few.out.trim());
        const novals = await run(['--input', FIXTURE, '--out', outB, '--min', '5', '--min-values', '11']);
        check('fetch-rain：有數值的測站太少時不寫檔、exit 1 (欄位或代碼改變)', novals.code === 1 && !existsSync(outB) && novals.out.includes('特殊值次數'), novals.out.trim());
        const skip = await run(['--out', outB, '--skip-if-no-key']);
        check('fetch-rain：沒有授權碼且 --skip-if-no-key：exit 0、不寫檔', skip.code === 0 && !existsSync(outB) && skip.out.includes('CWA_API_KEY'), skip.out.trim());
        const nokey = await run(['--out', outB]);
        check('fetch-rain：沒有授權碼：exit 1', nokey.code === 1 && !existsSync(outB), nokey.out.trim());

        // 假的氣象署伺服器：驗證授權碼走 header、錯誤時重試、授權碼不外洩
        const KEY = 'CWA-TEST-SECRET-0001';
        let mode = 'ok', hits = 0;
        const seen = [];
        const srv = http.createServer((req, res) => {
            hits++;
            seen.push({ url: req.url, auth: req.headers.authorization });
            if (mode === 'flaky' && hits <= 2) { res.writeHead(503); return res.end('busy'); }
            if (mode === 'denied') { res.writeHead(401); return res.end(`{"message":"bad key ${KEY}"}`); }
            if (mode === 'html') { res.writeHead(200); return res.end(`<html>${KEY}</html>`); }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ...raw, echo: KEY }));
        });
        await new Promise(r => srv.listen(0, '127.0.0.1', r));
        const env = { CWA_API_KEY: KEY, CWA_API_BASE: `http://127.0.0.1:${srv.address().port}/ds` };
        try {
            const outC = path.join(tmp, 'c.json'), rawC = path.join(tmp, 'c-raw.json');
            const live = await run(['--out', outC, '--min', '5', '--save-raw', rawC], env);
            check('fetch-rain：授權碼只放 HTTP header，不出現在網址', live.code === 0 && seen[0]?.auth === KEY && !seen[0].url.includes(KEY) && seen[0].url.startsWith('/ds/O-A0002-001'), JSON.stringify(seen[0]?.url));
            const written = await readFile(outC, 'utf8') + await readFile(rawC, 'utf8');
            check('fetch-rain：輸出檔、原始檔與執行記錄都不含授權碼', !written.includes(KEY) && !live.out.includes(KEY));
            mode = 'flaky'; hits = 0;
            const flaky = await run(['--out', outC, '--min', '5'], env);
            check('fetch-rain：暫時失敗 (503 兩次) 會重試後成功', flaky.code === 0 && hits === 3, `requests=${hits}`);
            mode = 'denied'; hits = 0;
            const outD = path.join(tmp, 'd.json');
            const denied = await run(['--out', outD, '--min', '5'], env);
            check('fetch-rain：授權碼錯誤 (401) 不重試、不寫檔，錯誤訊息遮蔽授權碼', denied.code === 1 && hits === 1 && !existsSync(outD) && !denied.out.includes(KEY) && denied.out.includes('***'), denied.out.trim());
            mode = 'html'; hits = 0;
            const html = await run(['--out', outD, '--min', '5'], env);
            check('fetch-rain：回應不是 JSON：exit 1、不寫檔、遮蔽授權碼', html.code === 1 && !existsSync(outD) && !html.out.includes(KEY), html.out.trim());
        } finally {
            await new Promise(r => srv.close(r));
        }

        const wf = await readFile(path.join(ROOT, '.github', 'workflows', 'rain-data.yml'), 'utf8');
        const wfCode = wf.replace(/#.*$/gm, '');
        check('rain-data workflow：授權碼從 secrets.CWA_API_KEY 取得，只推 rain-data 分支',
            wf.includes('${{ secrets.CWA_API_KEY }}') && (wfCode.match(/git push/g) || []).length === 1 && /git push -q -f \S+ "\$TARGET"\s*$/m.test(wf) && /TARGET: .*'rain-data' \|\| 'rain-data-preview'/.test(wf) && !/\b(gh-pages|master|moenv-data)\b/.test(wfCode));
        check('rain-data workflow：權限只給 job、checkout 不保留 token、沒有授權碼時略過發布',
            /^permissions: \{\}/m.test(wf) && wf.includes('persist-credentials: false') && wf.includes('--skip-if-no-key') && wf.includes("if: hashFiles('out/rain-stations.json') != ''"));
        const moenvWf = await readFile(path.join(ROOT, '.github', 'workflows', 'moenv-data.yml'), 'utf8');
        const upstream = moenvWf.match(/^name:\s*(.+?)\s*$/m)?.[1];
        check('rain-data workflow：接在國家測站流程後觸發，名稱一致', !!upstream && wf.includes(`workflows: [${upstream}]`), upstream);
        const ci = await readFile(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
        const html = await readFile(path.join(ROOT, 'index.html'), 'utf8');
        const copied = ci.match(/cp (.+) _site\//)?.[1].split(/\s+/) || [];
        const used = [...html.matchAll(/(?:src|href)="([\w-]+\.(?:js|css))"/g)].map(m => m[1]);
        check('ci.yml：index.html 用到的本機檔案全部列入部署', used.length >= 5 && used.every(f => copied.includes(f)), JSON.stringify({ used, copied }));
        check('ci.yml：rain-data 分支不觸發測試與部署', /branches-ignore: \[[^\]]*\brain-data\b/.test(ci));
        const js = await readFile(path.join(ROOT, 'rain.js'), 'utf8');
        check('rain.js：不含授權碼字樣，也不直接呼叫氣象署 API', !/CWA_API_KEY|Authorization|opendata\.cwa/i.test(js) && js.includes('/rain-data/rain-stations.json'));
    } finally {
        await rm(tmp, { recursive: true, force: true });
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    let failed = 0, total = 0;
    await rainToolChecks((name, cond, detail = '') => {
        total++;
        if (!cond) failed++;
        console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
    });
    console.log(`\n總計 ${total} 項，通過 ${total - failed}，失敗 ${failed}`);
    process.exit(failed ? 1 : 0);
}
