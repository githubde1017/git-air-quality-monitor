// 氣象署開放資料共用函式：下載 (授權碼放 HTTP header、重試、錯誤訊息遮蔽授權碼) 與欄位取值
const REST_BASE = process.env.CWA_API_BASE || 'https://opendata.cwa.gov.tw/api/v1/rest/datastore';
const FILE_BASE = process.env.CWA_FILE_BASE || 'https://opendata.cwa.gov.tw/fileapi/v1/opendataapi';
const TIMEOUT_MS = 60000;
const RETRIES = 3;
const RETRY_BASE_MS = Number(process.env.CWA_RETRY_BASE_MS || 2000);

export const key = process.env.CWA_API_KEY || '';
export const redact = s => (key ? String(s).split(key).join('***') : String(s));

export function arg(name, def) {
    const i = process.argv.indexOf(name);
    return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : def;
}

export function fail(msg) {
    console.error(`❌ ${redact(msg)}`);
    process.exit(1);
}

export const restUrl = (dataset, query = '') => `${REST_BASE}/${dataset}?format=JSON${query}`;
export const fileUrl = dataset => `${FILE_BASE}/${dataset}?format=JSON`;

// 不分大小寫取欄位：實際回應的欄位大小寫不一 (例如 Past3hr 與 Past6Hr)
export function field(obj, name) {
    if (obj === null || typeof obj !== 'object') return undefined;
    if (name in obj) return obj[name];
    const k = Object.keys(obj).find(x => x.toLowerCase() === name.toLowerCase());
    return k === undefined ? undefined : obj[k];
}

// 授權碼放 HTTP header，不放網址，避免出現在錯誤訊息或中途的存取記錄
export async function downloadJson(url) {
    let lastErr;
    for (let i = 0; i < RETRIES; i++) {
        let retryable = true;
        try {
            const res = await fetch(url, { headers: { Authorization: key }, signal: AbortSignal.timeout(TIMEOUT_MS) });
            const text = await res.text();
            if (!res.ok) {
                // 401／403 為授權碼錯誤，重試無益
                retryable = res.status !== 401 && res.status !== 403;
                throw new Error(`HTTP ${res.status}：${text.slice(0, 200)}`);
            }
            try { return JSON.parse(text); }
            catch { throw new Error(`回應不是 JSON：${text.slice(0, 200)}`); }
        } catch (e) {
            lastErr = e;
            console.warn(`⚠️ 第 ${i + 1} 次下載失敗：${redact(e.message)}`);
            if (!retryable) break;
            if (i < RETRIES - 1) await new Promise(r => setTimeout(r, RETRY_BASE_MS * 2 ** i));
        }
    }
    throw lastErr;
}
