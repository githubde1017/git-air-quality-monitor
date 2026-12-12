// 國定假日年度更新工具：從行政院人事行政總處「政府行政機關辦公日曆表」CSV 產生指定年份的假日表，
// 印出與 holidays.js 現有資料的差異，並更新 holidays.js。
//
// 用法：
//   node tools/update-holidays.mjs <西元年>                 從 data.gov.tw 資料集 14718 自動下載該年 CSV
//   node tools/update-holidays.mjs <西元年> --csv <檔案>     改讀本機已下載的 CSV（官網連線不穩時用）
//   選項：--dry-run 只印差異不寫檔；--check 有差異時以結束碼 1 結束（不寫檔，供測試用）
//
// CSV 欄位：西元日期,星期,是否放假,備註（是否放假 2＝放假）。UTF-8（含 BOM）或 Big5 皆可。
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_FILE = path.join(ROOT, 'holidays.js');
const DATASET_API = 'https://data.gov.tw/api/v2/rest/dataset/14718';

// 官方名稱 → 網頁顯示名稱
const DISPLAY = {
    '開國紀念日': '元旦（開國紀念日）',
    '小年夜': '小年夜（除夕前一日）',
    '清明節': '清明節（民族掃墓節）',
    '孔子誕辰紀念日/教師節': '教師節',
    '臺灣光復暨金門古寧頭大捷紀念日': '臺灣光復節',
    '行憲紀念日': '行憲紀念日（聖誕節）'
};
// 補假時使用的簡稱
const SHORT = {
    '開國紀念日': '元旦',
    '孔子誕辰紀念日/教師節': '教師節',
    '臺灣光復暨金門古寧頭大捷紀念日': '臺灣光復節'
};
const LUNAR_NEW_YEAR = new Set(['小年夜', '農曆除夕', '春節']);
const LUNAR_DAY = ['', '初一', '初二', '初三', '初四', '初五', '初六', '初七', '初八', '初九', '初十'];

function parseArgs(argv) {
    const args = { year: null, csv: null, dryRun: false, check: false };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--csv') {
            args.csv = argv[++i];
            if (!args.csv || args.csv.startsWith('--')) throw new Error('--csv 後面要接 CSV 檔案路徑');
        }
        else if (a === '--dry-run') args.dryRun = true;
        else if (a === '--check') args.check = true;
        else if (/^\d{4}$/.test(a)) args.year = Number(a);
        else throw new Error(`無法辨識的參數：${a}`);
    }
    if (!args.year) throw new Error('請指定西元年，例如：node tools/update-holidays.mjs 2028');
    return args;
}

function decodeCsv(buf) {
    if (buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) return new TextDecoder('utf-8').decode(buf.subarray(3));
    try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); }
    catch { return new TextDecoder('big5').decode(buf); }
}

async function downloadCsv(year) {
    const roc = year - 1911;
    const metaRes = await fetch(DATASET_API, { signal: AbortSignal.timeout(30000) });
    if (!metaRes.ok) throw new Error(`data.gov.tw 資料集資訊 HTTP ${metaRes.status}；可手動下載後改用 --csv`);
    const meta = await metaRes.json();
    const dist = (meta?.result?.distribution || []).filter(d => {
        const desc = String(d?.resourceDescription || '');
        return d?.resourceFormat === 'CSV' && d?.resourceDownloadUrl && desc.startsWith(`${roc}年中華民國政府行政機關辦公日曆表`) && !desc.includes('Google');
    });
    if (dist.length === 0) throw new Error(`data.gov.tw 找不到 ${roc} 年（${year}）的辦公日曆表 CSV；人事總處通常於每年 6～7 月公布次年日曆，或改用 --csv 讀本機檔案`);
    // 同年有多筆 (更新版) 時取修改時間最新者；無時間欄位則取最後一筆
    const time = d => Date.parse(d.resourceModifiedDate || d.resourceCreatedDate || '') || 0;
    const pick = dist.reduce((a, b) => (time(b) >= time(a) ? b : a));
    if (dist.length > 1) console.log(`同年有 ${dist.length} 筆 CSV，取最新一筆`);
    console.log(`下載：${pick.resourceDescription}\n  ${pick.resourceDownloadUrl}`);
    const res = await fetch(pick.resourceDownloadUrl, { signal: AbortSignal.timeout(60000) });
    if (!res.ok) throw new Error(`下載失敗 HTTP ${res.status}；可手動下載後改用 --csv`);
    return Buffer.from(await res.arrayBuffer());
}

function parseCsv(text, year) {
    const rows = [];
    for (const line of text.split(/\r?\n/)) {
        const cols = line.split(',').map(s => s.trim());
        if (!/^\d{8}$/.test(cols[0])) continue;
        const y = Number(cols[0].slice(0, 4)), m = Number(cols[0].slice(4, 6)), d = Number(cols[0].slice(6, 8));
        if (y !== year) continue;
        rows.push({ y, m, d, ms: Date.UTC(y, m - 1, d), weekday: new Date(Date.UTC(y, m - 1, d)).getUTCDay(), off: cols[2] === '2', note: cols.slice(3).join(',') });
    }
    if (rows.length < 365) throw new Error(`CSV 只有 ${rows.length} 天 ${year} 年資料，檔案可能不完整`);
    return rows;
}

export function buildHolidays(rows, year) {
    const out = {};
    const key = r => `${r.m}-${r.d}`;
    // 農曆正月日期以官方「農曆除夕」為準推算 (除夕隔天＝初一)，不依賴瀏覽器／ICU 的農曆
    // (ICU 76 把 2027 年初一算成 2/7，與中央氣象署 2/6 不同)
    const eve = rows.find(r => r.note === '農曆除夕');
    if (!eve) throw new Error('CSV 找不到「農曆除夕」，無法推算春節與元宵日期');
    const lunarOf = ms => {
        const n = Math.round((ms - eve.ms) / 86400000);
        return n >= 1 && n <= 29 ? [1, n] : [0, 0];
    };
    const named = rows.filter(r => r.off && r.note && r.note !== '補假');
    // 補假候選：落在週末的具名假日；12/31 補假可能是隔年元旦 (週六)
    const weekendNamed = named.filter(r => r.weekday === 0 || r.weekday === 6);
    const nextNewYear = Date.UTC(year + 1, 0, 1);
    if (new Date(nextNewYear).getUTCDay() === 6) weekendNamed.push({ ms: nextNewYear, note: '開國紀念日' });

    for (const r of rows) {
        if (!r.off) continue;
        if (r.note && r.note !== '補假') {
            let name = DISPLAY[r.note] || r.note;
            if (r.note === '春節') name = `春節${LUNAR_DAY[lunarOf(r.ms)[1]]}`;
            out[key(r)] = name;
        } else if (r.note === '補假') {
            // 補假歸屬：±7 天內最近的週末具名假日 (同距離取較早者)
            let best = null;
            for (const h of weekendNamed) {
                const dist = Math.abs(h.ms - r.ms) / 86400000;
                if (dist > 7) continue;
                if (!best || dist < best.dist || (dist === best.dist && h.ms < best.h.ms)) best = { h, dist };
            }
            if (!best) { out[key(r)] = '補假'; continue; }
            if (LUNAR_NEW_YEAR.has(best.h.note)) {
                const [lm, ld] = lunarOf(r.ms);
                out[key(r)] = lm === 1 && ld <= 10 ? `春節${LUNAR_DAY[ld]}（補假）` : '春節補假';
            } else {
                out[key(r)] = `${SHORT[best.h.note] || best.h.note}補假`;
            }
        } else {
            // 春節連假中未具名的週末 (正月初一～初五) 也標示春節初X
            const [lm, ld] = lunarOf(r.ms);
            if (lm === 1 && ld >= 1 && ld <= 5) out[key(r)] = `春節${LUNAR_DAY[ld]}`;
        }
    }
    // 元宵節 (農曆正月十五，非放假日)
    for (const r of rows) {
        const [lm, ld] = lunarOf(r.ms);
        if (lm === 1 && ld === 15 && !out[key(r)]) out[key(r)] = '元宵節';
    }
    // 依日期排序
    const sorted = {};
    for (const r of rows) if (out[key(r)]) sorted[key(r)] = out[key(r)];
    return sorted;
}

async function readDataFile() {
    const text = await readFile(DATA_FILE, 'utf8');
    const m = text.match(/\/\* BEGIN DATA \*\/([\s\S]*?)\/\* END DATA \*\//);
    if (!m) throw new Error('holidays.js 找不到 BEGIN DATA／END DATA 標記');
    return { text, data: JSON.parse(m[1]) };
}

function diff(oldMap = {}, newMap) {
    const lines = [];
    const keys = [...new Set([...Object.keys(oldMap), ...Object.keys(newMap)])]
        .sort((a, b) => { const [am, ad] = a.split('-').map(Number), [bm, bd] = b.split('-').map(Number); return am - bm || ad - bd; });
    for (const k of keys) {
        if (!(k in newMap)) lines.push(`- ${k} ${oldMap[k]}`);
        else if (!(k in oldMap)) lines.push(`+ ${k} ${newMap[k]}`);
        else if (oldMap[k] !== newMap[k]) lines.push(`~ ${k} ${oldMap[k]} → ${newMap[k]}`);
    }
    return lines;
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const buf = args.csv ? await readFile(args.csv) : await downloadCsv(args.year);
    const rows = parseCsv(decodeCsv(buf), args.year);
    const generated = buildHolidays(rows, args.year);
    const { text, data } = await readDataFile();
    const changes = diff(data[args.year], generated);
    const offDays = rows.filter(r => r.off).length;
    console.log(`${args.year} 年：放假日 ${offDays} 天（含週末），假日表 ${Object.keys(generated).length} 筆`);
    console.log(changes.length ? `與 holidays.js 的差異（${changes.length} 筆）：\n${changes.join('\n')}` : '與 holidays.js 完全一致');
    if (args.check) process.exit(changes.length ? 1 : 0);
    if (args.dryRun || changes.length === 0) return;
    data[args.year] = generated;
    const ordered = Object.fromEntries(Object.keys(data).sort().map(y => [y, data[y]]));
    const json = JSON.stringify(ordered, null, 2);
    await writeFile(DATA_FILE, text.replace(/\/\* BEGIN DATA \*\/[\s\S]*?\/\* END DATA \*\//, `/* BEGIN DATA */${json}/* END DATA */`));
    console.log('已更新 holidays.js');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch(e => {
        const net = e.name === 'TimeoutError' || e.name === 'AbortError' || /fetch failed/i.test(e.message);
        console.error(`錯誤：${e.message}${net ? '（連線逾時或失敗；可手動下載 CSV 後改用 --csv）' : ''}`);
        process.exit(2);
    });
}
