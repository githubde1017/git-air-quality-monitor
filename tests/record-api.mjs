// 錄製真實 API 全部分頁到指定資料夾，供效能比較以相同資料重播。
// 用法：node tests/record-api.mjs <輸出資料夾>
import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const out = process.argv[2];
if (!out) { console.error('用法：node tests/record-api.mjs <輸出資料夾>'); process.exit(1); }
await mkdir(out, { recursive: true });

let url = 'https://sta.colife.org.tw/STA_AirQuality_EPAIoT/v1.0/Datastreams?$top=1000&$expand=Thing($select=name,properties),Thing/Locations($select=location/coordinates),Observations($orderby=phenomenonTime%20desc;$top=1;$select=result,phenomenonTime)&$filter=name%20eq%20%27PM2.5%27';
const meta = { recordedAt: new Date().toISOString(), pages: [] };
let total = 0;
while (url) {
    const t0 = Date.now();
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    const json = JSON.parse(text);
    const skip = Number(new URL(url).searchParams.get('$skip') || 0);
    await writeFile(path.join(out, `page-${skip}.json`), text);
    total += json.value.length;
    meta.pages.push({ skip, count: json.value.length, ms: Date.now() - t0, bytes: text.length });
    console.log(`skip=${skip} count=${json.value.length} ${Date.now() - t0}ms`);
    url = json['@iot.nextLink'] || null;
}
meta.total = total;
await writeFile(path.join(out, 'meta.json'), JSON.stringify(meta, null, 2));
console.log(`total=${total}`);
