// 暫時：查預報資料的真實格式。只印結構與大小，不印授權碼
import { writeFile, mkdir } from 'node:fs/promises';
const key = process.env.CWA_API_KEY; const red = s => String(s).split(key).join('***');
await mkdir('out', { recursive: true });
const B = 'https://opendata.cwa.gov.tw';
async function get(name, url, headers) {
    const t = Date.now();
    try {
        const r = await fetch(url, { headers, signal: AbortSignal.timeout(90000) });
        const buf = Buffer.from(await r.arrayBuffer());
        console.log(`## ${name} HTTP ${r.status} ${buf.length} bytes ${Date.now() - t}ms type=${r.headers.get('content-type')} etag=${r.headers.get('etag')} redirected=${r.redirected} host=${new URL(r.url).host}`);
        const text = red(buf.toString('utf8'));
        console.log(text.slice(0, 80));
        if (r.ok) await writeFile(`out/${name}`, text);
        return text;
    } catch (e) { console.log(`## ${name} ERR ${red(e.message)} ${red(e.cause?.message ?? '')}`); }
}
const H = { Authorization: key };
await get('obs.json', `${B}/api/v1/rest/datastore/O-A0002-001?format=JSON`, H);
await get('qpf.json', `${B}/fileapi/v1/opendataapi/F-B0046-001?format=JSON`, H);
const ids = Array.from({ length: 22 }, (_, i) => `F-D0047-${String(1 + 4 * i).padStart(3, '0')}`);
for (let i = 0; i < 22; i += 5) await get(`pop-${i / 5}.json`, `${B}/api/v1/rest/datastore/F-D0047-093?format=JSON&locationId=${ids.slice(i, i + 5).join(',')}&ElementName=${encodeURIComponent('3小時降雨機率')}`, H);
await get('pop-22.json', `${B}/api/v1/rest/datastore/F-D0047-093?format=JSON&locationId=${ids.join(',')}&ElementName=${encodeURIComponent('3小時降雨機率')}`, H);
