// 氣象署風資料抓取工具的測試 (不需要瀏覽器)。由 run-tests.mjs 呼叫，也可單獨執行：node tests/wind-tool.mjs
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalize, readDir, readSpeed } from '../tools/fetch-wind.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url)), TOOL = path.join(HERE, '..', 'tools', 'fetch-wind.mjs');
// 2026-12-29 00:00 的真實回應，只留用到的欄位
export const realWind = async () => JSON.parse(gunzipSync(await readFile(path.join(HERE, 'fixtures', 'cwa-O-A0001-001-real-20261229.json.gz'))));
const REAL_NOW = Date.parse('2026-12-28T16:30:00Z');

export async function windToolChecks(check) {
    const st = (id, ws, wd, over = {}) => ({ StationId: id, StationName: id, ObsTime: { DateTime: '2026-12-29T00:00:00+08:00' }, GeoInfo: { StationAltitude: '12.0', Coordinates: [{ CoordinateName: 'TWD67', StationLatitude: '1', StationLongitude: '1' }, { CoordinateName: 'WGS84', StationLatitude: '24.123456', StationLongitude: '121.2' }] }, WeatherElement: { WindSpeed: ws, WindDirection: wd }, ...over });
    const wrap = list => ({ records: { Station: list } });
    check('fetch-wind：缺值 -99 不變成 0，風向不定 990 沒有方向，靜風的 0 度不當成北風，360 度是北風',
        readSpeed('-99') === null && readSpeed('') === null && readSpeed('0.0') === 0 && readDir('-99', 3) === null && readDir('990', 3) === null && readDir('0.0', 0.2) === null && readDir('0.0', 0) === null && readDir('360.0', 3) === 0 && readDir('305.0', 1) === 305 && readDir('90', null) === null);
    const n = normalize(wrap([st('C0A001', '2.0', '90'), st('467001', '1.5', '360.0'), st('C2A001', '2', '90'), st('CAE001', '2', '90'), st('C0A002', '-99', '-99'),
        st('C0A003', '3', '45', { ObsTime: { DateTime: '2026-12-28T20:00:00+08:00' } }), st('C0A004', '3', '45', { ObsTime: { DateTime: '2026-12-29T09:00:00+08:00' } }), st('C0A005', '3', '45', { GeoInfo: { StationAltitude: '5', Coordinates: [] } })]), REAL_NOW);
    check('fetch-wind：只留署屬站與自動站、同一個觀測時間、用 WGS84 座標；缺風速、停更、未來時間、沒座標的站不輸出',
        JSON.stringify(n.stations) === JSON.stringify([['C0A001', 24.1235, 121.2, 12, 2, 90], ['467001', 24.1235, 121.2, 12, 1.5, 0]]) && n.time === REAL_NOW - 30 * 60000, JSON.stringify(n));
    const real = normalize(await realWind(), REAL_NOW);
    check('fetch-wind：真實回應 873 站，留下 515 個有風速的署屬測站', real.total === 873 && real.stations.length === 515 && real.stations.every(s => s[4] >= 0 && (s[5] === null || (s[5] >= 0 && s[5] < 360)) && s[1] > 10 && s[1] < 27), `${real.total}/${real.stations.length}`);

    const tmp = await mkdtemp(path.join(os.tmpdir(), 'wind-'));
    const run = (args, env = {}) => new Promise(res => execFile(process.execPath, [TOOL, ...args], { env: { ...process.env, CWA_API_KEY: '', ...env } }, (e, so, se) => res({ code: e ? e.code : 0, out: so + se })));
    try {
        const input = path.join(tmp, 'in.json'), out = path.join(tmp, 'out.json');
        await writeFile(input, JSON.stringify(await realWind()));
        const ok = await run(['--input', input, '--out', out]), text = existsSync(out) ? await readFile(out, 'utf8') : '{}', doc = JSON.parse(text);
        check('fetch-wind：輸出含版本、出處、觀測時間，檔案小於 30 KB', ok.code === 0 && doc.schema_version === 1 && doc.source.includes('中央氣象署') && doc.time === '2026-12-28T16:00:00.000Z' && doc.stations.length === 515 && text.length < 30000, ok.out.trim());
        const few = path.join(tmp, 'few.json');
        const r = await run(['--input', input, '--out', few, '--min', '600']), k = await run(['--out', few, '--skip-if-no-key']), no = await run(['--out', few]);
        check('fetch-wind：站數太少或沒有授權碼時不寫檔', r.code === 1 && k.code === 0 && no.code === 1 && !existsSync(few), [r, k, no].map(x => x.out.trim()).join(' | '));
    } finally { await rm(tmp, { recursive: true, force: true }); }

    const wf = await readFile(path.join(HERE, '..', '.github', 'workflows', 'rain-data.yml'), 'utf8'), step = wf.split('- name: 抓取氣象署測站的風')[1]?.split('- name:')[0] ?? '';
    check('rain-data workflow：風的步驟失敗不影響雨量，抓不到時沿用上一版', step.includes('continue-on-error: true') && step.includes('node tools/fetch-wind.mjs --out out/cwa-wind.json') && wf.includes('cp ../work/prev-wind.json cwa-wind.json'));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    let bad = 0;
    await windToolChecks((name, ok, detail = '') => { if (!ok) bad++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); });
    process.exit(bad ? 1 : 0);
}
