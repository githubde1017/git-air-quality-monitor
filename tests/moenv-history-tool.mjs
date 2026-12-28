// 國家測站新欄位與 24 小時趨勢工具的測試 (不需要瀏覽器)。由 run-tests.mjs 呼叫，也可單獨執行：
//   node tests/moenv-history-tool.mjs
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { normalize } from '../tools/fetch-moenv.mjs';
import { buildHistory, historyRows, prevRows } from '../tools/fetch-moenv-history.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOUR = 3600 * 1000;
export const realFixture = async name => JSON.parse(gunzipSync(await readFile(path.join(ROOT, 'tests', 'fixtures', name))).toString('utf8'));

export async function moenvHistoryChecks(check) {
    // ---- 即時資料的新欄位 ----
    const rec = extra => ({ sitename: '測', siteid: '1', publishtime: '2026/12/28 21:00:00', latitude: '25', longitude: '121', 'pm2.5': '8', ...extra });
    const one = extra => normalize([rec(extra)]).stations[0];
    const bad = [['', null], ['-', null], [null, null], [undefined, null], ['abc', null], ['-1', null], ['0', 0], ['12.5', 12.5]]
        .filter(([raw, want]) => { const s = one({ pm10: raw, o3: raw, o3_8hr: raw, no2: raw, so2: raw, co: raw, wind_speed: raw, wind_direc: raw }); return ['pm10', 'o3', 'o3_8', 'no2', 'so2', 'co', 'ws', 'wd'].some(k => s[k] !== want); });
    check('fetch-moenv：污染物與風的缺值 (空字串、"-"、負值) 都是 null，不會變成 0；真的 0 保留', bad.length === 0, JSON.stringify(bad));
    check('fetch-moenv：風向超出 0–360 當缺值，0 與 360 保留', one({ wind_direc: '361' }).wd === null && one({ wind_direc: '360' }).wd === 360 && one({ wind_direc: '0' }).wd === 0);
    const raw432 = await realFixture('moenv-aqx_p_432-real-20261228.json.gz');
    const live = normalize(raw432).stations;
    const src = Object.fromEntries(raw432.map(r => [r.siteid, r]));
    const map = { pm10: 'pm10', o3: 'o3', o3_8: 'o3_8hr', no2: 'no2', so2: 'so2', co: 'co', ws: 'wind_speed', wd: 'wind_direc' };
    const diff = live.flatMap(s => Object.entries(map).filter(([k, f]) => { const v = src[s.id][f]; return s[k] !== (/^\d/.test(v) ? Number(v) : null); }).map(([k]) => `${s.id}.${k}`));
    check('fetch-moenv：真實回應 (2026-12-28) 84 站，8 個新欄位逐一與原始資料相同', live.length === 84 && diff.length === 0, diff.slice(0, 5).join(','));
    check('fetch-moenv：原有欄位都還在，舊版網頁讀新資料檔不受影響', ['id', 'name', 'county', 'pm25', 'aqi', 'status', 'pollutant', 'time', 'lat', 'lng'].every(k => k in live[0]));

    // ---- 趨勢合併 ----
    const end = Date.parse('2026-12-28T13:00:00Z');
    const row = (h, aqi, pm25 = null, id = '1') => ({ id, time: end - h * HOUR, aqi, pm25 });
    const h1 = buildHistory([[row(0, 10), row(2, 0, 5), row(23, 7), row(24, 99), row(-1, 99)]], end);
    const a1 = h1.stations['1'].aqi;
    check('趨勢：24 格，超出範圍的不收，缺的小時是 null，真的 0 保留',
        h1.start === '2026-12-27T14:00:00.000Z' && a1.length === 24 && a1[23] === 10 && a1[22] === null && a1[21] === 0 && a1[0] === 7 && a1.filter(v => v !== null).length === 3 && h1.stations['1'].pm25[21] === 5, JSON.stringify(h1));
    const h2 = buildHistory([prevRows(h1), [row(-1, 20)]], end + HOUR);
    check('趨勢：下一個小時接在上一版後面，整體往前移一格', h2.stations['1'].aqi[23] === 20 && h2.stations['1'].aqi[22] === 10 && h2.stations['1'].aqi[20] === 0 && h2.start === '2026-12-27T15:00:00.000Z', JSON.stringify(h2.stations));
    const h3 = buildHistory([[row(0, 10, 3)], [row(0, null, 4)]], end);
    check('趨勢：後來的缺值不會蓋掉先前的數值', h3.stations['1'].aqi[23] === 10 && h3.stations['1'].pm25[23] === 4);
    check('趨勢：上一版格式不對時當作沒有，不會出錯', [null, {}, { start: 'x', stations: {} }, { start: h1.start, stations: null }].every(d => prevRows(d).length === 0));
    check('趨勢：歷史資料不是陣列時報錯', (() => { try { historyRows({ message: 'x' }); return false; } catch { return true; } })());

    // ---- 命令列：真實資料、失敗時的退路、key 不外洩 ----
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'aq-hist-'));
    const run = (args, env = {}) => new Promise(resolve => {
        execFile(process.execPath, ['tools/fetch-moenv-history.mjs', ...args], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, MOENV_API_KEY: '', ...env } },
            (err, stdout, stderr) => resolve({ code: err ? err.code : 0, out: String(stdout) + String(stderr) }));
    });
    const file = n => path.join(tmp, n);
    const read = async n => JSON.parse(await readFile(file(n), 'utf8'));
    try {
        const raw488 = await realFixture('moenv-aqx_p_488-real-20261228.json.gz');
        await writeFile(file('live.json'), JSON.stringify({ latest: live[0].time, stations: live }));
        await writeFile(file('488.json'), JSON.stringify(raw488));
        const r = await run(['--stations', file('live.json'), '--input', file('488.json'), '--prev', file('none.json'), '--out', file('h.json')]);
        const doc = r.code === 0 ? await read('h.json') : null;
        const start = Date.parse(doc?.start);
        const wrong = raw488.filter(x => {
            const i = (Date.parse(x.datacreationdate.replace(' ', 'T') + ':00+08:00') - start) / HOUR;
            const n = v => (v === '' ? null : Number(v));
            return i >= 0 && i < 23 && (doc.stations[x.siteid].aqi[i] !== n(x.aqi) || doc.stations[x.siteid].pm25[i] !== n(x['pm2.5']));
        });
        const size = r.code === 0 ? (await readFile(file('h.json'))).length : 0;
        check('趨勢：真實歷史資料 (2026-12-28) 84 站 24 小時逐筆與原始資料相同，檔案小於 20 KB', r.code === 0 && Object.keys(doc.stations).length === 84 && wrong.length === 0 && size < 20000, `${size} bytes, 不同 ${wrong.length} 筆 / ${r.out.trim()}`);

        // 歷史 API 分頁：假伺服器依 limit／offset 回資料
        const KEY = 'FAKE-KEY-hist-51';
        let mode = 'ok'; const seen = [];
        const srv = http.createServer((req, res) => {
            const u = new URL(req.url, 'http://x');
            seen.push(u.searchParams.get('offset'));
            if (mode === 'fail') { res.writeHead(500); return res.end(`error for ${req.url}`); }
            const o = Number(u.searchParams.get('offset'));
            res.end(JSON.stringify(raw488.slice(o, o + Number(u.searchParams.get('limit')))));
        });
        await new Promise(x => srv.listen(0, '127.0.0.1', x));
        const env = { MOENV_API_KEY: KEY, MOENV_API_BASE: `http://127.0.0.1:${srv.address().port}/api/v2` };
        const rp = await run(['--stations', file('live.json'), '--out', file('p.json')], env);
        check('趨勢：分頁抓到涵蓋 24 小時為止，結果與整份輸入相同', rp.code === 0 && seen.join(',') === '0,1000,2000' && JSON.stringify((await read('p.json')).stations) === JSON.stringify(doc?.stations), `${seen.join(',')} ${rp.out.trim()}`);

        mode = 'fail';
        const later = { latest: '2026-12-28T14:00:00.000Z', stations: live.map(s => ({ ...s, time: '2026-12-28T14:00:00.000Z', aqi: 77 })) };
        await writeFile(file('later.json'), JSON.stringify(later));
        const rf = await run(['--stations', file('later.json'), '--prev', file('h.json'), '--out', file('f.json')], env);
        srv.close();
        const f = rf.code === 0 ? await read('f.json') : null;
        check('趨勢：歷史 API 抓不到時，用上一版加上這一小時繼續累積，並發警告',
            rf.code === 0 && /::warning::/.test(rf.out) && f.stations['1'].aqi[23] === 77 && JSON.stringify(f.stations['1'].aqi.slice(0, 23)) === JSON.stringify(doc.stations['1'].aqi.slice(1)), rf.out.trim().split('\n').slice(-2).join(' / '));
        check('趨勢：錯誤訊息裡的 key 一律遮蔽', !rf.out.includes(KEY) && rf.out.includes('***'));
        const rn = await run(['--stations', file('none.json'), '--out', file('n.json')]);
        check('趨勢：讀不到即時資料時 exit 1 且不寫檔', rn.code === 1 && !existsSync(file('n.json')), rn.out.trim());
    } finally {
        await rm(tmp, { recursive: true, force: true });
    }
    const wf = await readFile(path.join(ROOT, '.github', 'workflows', 'moenv-data.yml'), 'utf8');
    const step = wf.slice(wf.indexOf('- name: 整理最近 24 小時趨勢'), wf.indexOf('- name: 發布到 moenv-data 分支'));
    check('moenv-data workflow：趨勢步驟失敗或逾時不影響即時資料，並沿用上一版',
        step.includes('continue-on-error: true') && step.includes('timeout-minutes: 4') && step.includes("if: hashFiles('out/moenv-stations.json') != ''") && wf.includes('[ -f moenv-history.json ] || cp ../work/prev-history.json moenv-history.json'));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    let fail = 0;
    await moenvHistoryChecks((name, ok, detail = '') => { if (!ok) fail++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); });
    process.exit(fail ? 1 : 0);
}
