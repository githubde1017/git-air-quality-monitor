// 比較兩批玫瑰圖，列出每張圖的時數和結論差在哪裡。結論用網頁同一份程式 (rose.js) 算，和畫面上看到的字一致。
// 用法：node tools/compare-roses.mjs --old 舊資料夾 --new 新資料夾 [--stations moenv-stations.json] [--out 對照表.csv]
//       加 --same 時只檢查兩批的數值完全相同（只看兩邊都有的欄位），不同就以代碼 1 結束
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const Rose = createRequire(import.meta.url)(path.join(ROOT, 'rose.js'));
const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
const read = async f => JSON.parse(await readFile(f, 'utf8'));
const oldDir = arg('--old'), newDir = arg('--new');
if (!oldDir || !newDir) { console.error('需要 --old 和 --new'); process.exit(2); }

const load = async dir => new Map(await Promise.all((await read(path.join(dir, 'index.json'))).station_ids.map(async id => [id, await read(path.join(dir, `${id}.json`))])));
const names = arg('--stations') ? new Map((await read(arg('--stations'))).stations.map(s => [String(s.id), s.name])) : null;
const [a, b] = await Promise.all([load(oldDir), load(newDir)]);
// 有給測站清單時只比地圖上現有的站
const ids = [...new Set([...a.keys(), ...b.keys()])].filter(id => !names || names.has(id)).sort((x, y) => x - y);
const key = r => `${r.pollutant}/${r.season}`;
const core = r => r && JSON.stringify([r.period_start, r.period_end, r.threshold, r.sectors.map(s => [s.sector, s.n, s.cpf, s.ci_low, s.ci_high])]);
const hours = r => r ? r.sectors.reduce((t, s) => t + s.n, 0) : 0;
const dirs = r => { if (!r) return '沒有圖'; const x = Rose.analyze(r); return x.n === 0 ? '樣本不足' : x.flagged.map(i => Rose.NAMES[i]).join('、') || '沒有明顯偏向'; };

const rows = [], changed = new Set(), turned = new Set();
let same = 0, total = 0;
for (const id of ids) {
    const x = new Map((a.get(id)?.roses ?? []).map(r => [key(r), r])), y = new Map((b.get(id)?.roses ?? []).map(r => [key(r), r]));
    for (const k of new Set([...x.keys(), ...y.keys()])) {
        const p = x.get(k), q = y.get(k), equal = core(p) === core(q);
        total++;
        if (equal) { same++; continue; }
        changed.add(id);
        const [pol, season] = k.split('/'), d0 = dirs(p), d1 = dirs(q);
        if (d0 !== d1) turned.add(id);
        rows.push([id, names?.get(id) ?? '', Rose.POLLUTANTS[pol], Rose.SEASONS[season], hours(p), hours(q), q?.n_excluded ?? '', b.get(id)?.site_since ?? '', d0, d1, d0 === d1 ? '' : '有變']);
    }
}
console.log(`${ids.length} 站、${total} 張圖：相同 ${same} 張，數值不同 ${rows.length} 張（${changed.size} 站），其中結論不同 ${rows.filter(r => r.at(-1)).length} 張（${turned.size} 站）`);
if (process.argv.includes('--same')) process.exit(rows.length || ids.some(id => !a.has(id) || !b.has(id)) ? 1 : 0);
if (arg('--out')) {
    const q = v => /[",\n]/.test(String(v)) ? `"${String(v).replaceAll('"', '""')}"` : v;
    const head = ['測站編號', '測站', '污染物', '季節', '採用時數_舊', '採用時數_新', '因風向異常排除的時數', '搬到現在位置的日期', '偏高風向_舊', '偏高風向_新', '結論'];
    await writeFile(arg('--out'), '\ufeff' + [head, ...rows].map(r => r.map(q).join(',')).join('\r\n') + '\r\n');
}
