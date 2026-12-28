import { writeFile, mkdir } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { key, redact } from '../lib/cwa.mjs';
await mkdir('out', { recursive: true });
const H = 'https://opendata.cwa.gov.tw';
async function get(name, url, save = true) {
    try {
        const r = await fetch(url, { headers: { Authorization: key }, signal: AbortSignal.timeout(90000) });
        const b = Buffer.from(await r.arrayBuffer());
        console.log(name, r.status, r.headers.get('content-type'), b.length, r.headers.get('last-modified') ?? '', redact(r.url.replace(/[?].*/, '')));
        const isText = /json|text|xml/.test(r.headers.get('content-type') ?? '');
        if (!r.ok || b.length < 3000) console.log('  ', redact(b.toString('utf8').slice(0, 600)));
        if (save && r.ok) await writeFile(`out/${name}.gz`, gzipSync(isText ? redact(b.toString('utf8')) : b));
        return b;
    } catch (e) { console.log(name, 'ERR', redact(e.message)); }
}
for (const d of ['O-A0001-001', 'O-A0003-001']) {
    await get(`rest-${d}`, `${H}/api/v1/rest/datastore/${d}?format=JSON`);
    await get(`file-${d}`, `${H}/fileapi/v1/opendataapi/${d}?format=JSON`);
    await get(`doc-${d}`, `${H}/opendatadoc/Observation/${d}.pdf`);
    await get(`doc2-${d}`, `${H}/opendatadoc/DIV2/${d.slice(2)}.pdf`);
    await get(`page-${d}`, `${H}/dataset/observation/${d}`);
}
for (const d of ['O-A0001-001', 'O-A0003-001', 'O-A0002-001']) await get(`hist-${d}`, `${H}/historyapi/v1/getMetadata/${d}?format=JSON`);
for (const d of ['C-B0024-001', 'C-B0024-002', 'C-B0074-001', 'C-B0074-002']) {
    await get(`file-${d}`, `${H}/fileapi/v1/opendataapi/${d}?format=JSON`);
    await get(`rest-${d}`, `${H}/api/v1/rest/datastore/${d}?format=JSON&limit=5`);
}
