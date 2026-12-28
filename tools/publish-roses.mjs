// 把 source-analysis/out/roses 的玫瑰圖發布到 rose-data 分支 (每次只留一個 commit，不影響其他分支)。
// 預設只檢查、不推送：  node tools/publish-roses.mjs
// 確定要發布才加：      node tools/publish-roses.mjs --push
// 只發布地圖上現有的國家測站：歷史資料裡有已停用的站，發布了也點不到。
// 用這台電腦 git 原本的登入，不需要另外的 token。
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, def) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : def; };
const dir = path.resolve(arg('--dir', path.join(ROOT, 'source-analysis', 'out', 'roses')));
const MAX_BYTES = 30 * 1024;
// 只准這些欄位公開；多出任何欄位 (例如工廠名稱) 就擋下來
const TOP = ['schema_version', 'station_id', 'period_start', 'period_end', 'source', 'disclaimer', 'roses'];
const ROSE = ['pollutant', 'season', 'period_start', 'period_end', 'threshold', 'sectors'];
const SECTOR = ['sector', 'n', 'cpf', 'ci_low', 'ci_high'];
const git = (args, opts = {}) => execFileSync('git', args, { encoding: 'utf8', ...opts }).trim();
const need = (cond, msg) => { if (!cond) throw new Error(msg); };
const exact = (o, keys, where) => need(JSON.stringify(Object.keys(o).sort()) === JSON.stringify([...keys].sort()), `${where} 的欄位不對：${Object.keys(o).join(', ')}`);

// 地圖上現有的國家測站 id；--stations 可改讀本機的 moenv-stations.json
async function liveStations() {
    const file = arg('--stations', null);
    let doc;
    if (file) doc = JSON.parse(await readFile(file, 'utf8'));
    else {
        const repo = git(['remote', 'get-url', 'origin'], { cwd: ROOT }).match(/github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?$/)?.[1];
        need(repo, '看不出 GitHub repo，請用 --stations 指定 moenv-stations.json');
        const r = await fetch(`https://raw.githubusercontent.com/${repo}/moenv-data/moenv-stations.json`, { signal: AbortSignal.timeout(20000) });
        need(r.ok, `讀不到目前的測站清單 (HTTP ${r.status})`);
        doc = await r.json();
    }
    const ids = new Set(doc.stations.map(s => String(s.id)));
    need(ids.size >= 50, `目前的測站清單只有 ${ids.size} 站，看起來不完整`);
    return ids;
}

async function validate() {
    const files = (await readdir(dir)).sort();
    const index = JSON.parse(await readFile(path.join(dir, 'index.json'), 'utf8'));
    exact(index, ['schema_version', 'station_ids'], 'index.json');
    need(index.schema_version === 1 && index.station_ids.length > 0 && index.station_ids.every(id => /^\d+$/.test(id)), 'index.json 內容不對');
    const want = ['index.json', ...index.station_ids.map(id => `${id}.json`)].sort();
    need(JSON.stringify(files) === JSON.stringify(want), `檔案和目錄對不上：${files.filter(f => !want.includes(f)).concat(want.filter(f => !files.includes(f))).join(', ')}`);
    const live = await liveStations(), ids = index.station_ids.filter(id => live.has(id)), retired = index.station_ids.filter(id => !live.has(id));
    need(ids.length > 0, '沒有任何一站在目前的測站清單裡');
    let bytes = 0;
    for (const id of ids) {
        const text = await readFile(path.join(dir, `${id}.json`), 'utf8'), j = JSON.parse(text), size = Buffer.byteLength(text);
        exact(j, TOP, `${id}.json`);
        need(size <= MAX_BYTES, `${id}.json 有 ${size} bytes，超過 30 KB`);
        need(j.schema_version === 1 && j.station_id === `moenv:${id}` && j.disclaimer === '方向提示，不是污染源判定', `${id}.json 內容不對`);
        for (const r of j.roses) {
            exact(r, ROSE, `${id}.json 的玫瑰圖`);
            need(r.sectors.length === 16, `${id}.json 不是 16 方位`);
            r.sectors.forEach(s => exact(s, SECTOR, `${id}.json 的風向`));
        }
        bytes += size;
    }
    return { ids, retired, bytes };
}

let work = null;
try {
    const { ids, retired, bytes } = await validate();
    console.log(`檢查通過：${ids.length} 站，共 ${(bytes / 1024).toFixed(0)} KB${retired.length ? `；不發布已停用的站：${retired.join('、')}` : ''}`);
    if (!process.argv.includes('--push')) {
        console.log('沒有推送。確定要發布請加 --push');
    } else {
        const remote = arg('--remote', null) ?? git(['remote', 'get-url', 'origin'], { cwd: ROOT });
        work = await mkdtemp(path.join(tmpdir(), 'rose-data-'));
        await mkdir(path.join(work, 'roses'));
        for (const id of ids) await cp(path.join(dir, `${id}.json`), path.join(work, 'roses', `${id}.json`));
        await writeFile(path.join(work, 'roses', 'index.json'), JSON.stringify({ schema_version: 1, station_ids: ids }));
        const g = args => git(args, { cwd: work, stdio: ['ignore', 'pipe', 'inherit'] });
        const who = k => { try { return git(['config', k], { cwd: ROOT }); } catch { return ''; } };
        g(['init', '-q', '-b', 'rose-data']);
        g(['add', '-A']);
        g(['-c', `user.name=${who('user.name') || 'rose-data'}`, '-c', `user.email=${who('user.email') || 'rose-data@localhost'}`, 'commit', '-q', '-m', `歷史污染玫瑰圖 ${ids.length} 站`]);
        g(['push', '-q', '--force', remote, 'HEAD:refs/heads/rose-data']);   // 只覆蓋 rose-data 這一個分支
        console.log('已發布到 rose-data 分支，網頁最慢約 5 分鐘後讀到新版');
    }
} catch (e) {
    console.error(`停止：${e.message}`);
    process.exitCode = 1;
} finally {
    if (work) await rm(work, { recursive: true, force: true });
}
