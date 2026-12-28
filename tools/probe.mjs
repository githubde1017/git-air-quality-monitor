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
        console.log(text.slice(0, 700));
        if (r.ok) await writeFile(`out/${name}`, text);
        return text;
    } catch (e) { console.log(`## ${name} ERR ${red(e.message)} ${red(e.cause?.message ?? '')}`); }
}
const H = { Authorization: key };
await get('qpf-rest.json', `${B}/api/v1/rest/datastore/F-B0046-001?format=JSON`, H);
await get('qpf-file-header.json', `${B}/fileapi/v1/opendataapi/F-B0046-001?format=JSON`, H);
await get('qpf-file.json', `${B}/fileapi/v1/opendataapi/F-B0046-001?Authorization=${encodeURIComponent(key)}&format=JSON`);
const ids = ['F-D0047-061', 'F-D0047-021', 'F-D0047-065', 'F-D0047-001', 'F-D0047-085'];
await get('pop-5.json', `${B}/api/v1/rest/datastore/F-D0047-093?format=JSON&locationId=${ids.join(',')}&ElementName=${encodeURIComponent('3小時降雨機率')}`, H);
await get('pop-1-all.json', `${B}/api/v1/rest/datastore/F-D0047-093?format=JSON&locationId=F-D0047-085`, H);
