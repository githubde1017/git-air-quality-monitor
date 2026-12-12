// 極簡 Chrome DevTools Protocol 驅動：用本機 Microsoft Edge 無頭模式，不需安裝任何套件。
// 需要 Node 22+（內建 WebSocket）。
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const EDGE_CANDIDATES = [
    process.env.EDGE_PATH,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe'
].filter(Boolean);

export function findEdge() {
    const p = EDGE_CANDIDATES.find(c => existsSync(c));
    if (!p) throw new Error('找不到 msedge.exe，請設定 EDGE_PATH');
    return p;
}

export async function launchBrowser({ headless = true } = {}) {
    const userDataDir = mkdtempSync(path.join(tmpdir(), 'aq-edge-'));
    const args = [
        headless ? '--headless=new' : '',
        '--remote-debugging-port=0',
        `--user-data-dir=${userDataDir}`,
        '--no-first-run', '--no-default-browser-check', '--disable-extensions',
        '--disable-gpu', '--disable-background-networking', '--disable-sync',
        '--disable-features=msEdgeSidebarV2,EdgeCollections',
        '--window-size=1366,768',
        'about:blank'
    ].filter(Boolean);
    const proc = spawn(findEdge(), args, { stdio: ['ignore', 'ignore', 'pipe'] });
    const wsUrl = await new Promise((resolve, reject) => {
        let buf = '';
        const timer = setTimeout(() => reject(new Error('Edge 啟動逾時')), 30000);
        proc.stderr.on('data', d => {
            buf += d.toString();
            const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
            if (m) { clearTimeout(timer); resolve(m[1]); }
        });
        proc.on('exit', code => { clearTimeout(timer); reject(new Error(`Edge 提前結束 code=${code}`)); });
    });
    const conn = new Connection(wsUrl);
    await conn.ready;
    return {
        conn, proc,
        async newPage() { return Page.create(conn); },
        async close() {
            try { await Promise.race([conn.send('Browser.close'), new Promise(r => setTimeout(r, 3000))]); } catch { /* ignore */ }
            conn.close();
            await new Promise(r => { if (proc.exitCode !== null) return r(); proc.once('exit', r); setTimeout(r, 5000); });
            if (proc.exitCode === null) proc.kill();
            try { rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { /* ignore */ }
        }
    };
}

class Connection {
    constructor(url) {
        this.ws = new WebSocket(url);
        this.nextId = 0;
        this.pending = new Map();
        this.listeners = new Set();
        this.ready = new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = rej; });
        this.ws.onmessage = ev => {
            const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString());
            if (msg.id !== undefined) {
                const p = this.pending.get(msg.id);
                if (!p) return;
                this.pending.delete(msg.id);
                if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
                else p.resolve(msg.result);
            } else {
                for (const fn of this.listeners) fn(msg);
            }
        };
    }
    send(method, params = {}, sessionId) {
        const id = ++this.nextId;
        const payload = { id, method, params };
        if (sessionId) payload.sessionId = sessionId;
        this.ws.send(JSON.stringify(payload));
        return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject, method }));
    }
    close() { try { this.ws.close(); } catch { /* ignore */ } }
}

export class Page {
    static async create(conn) {
        const { targetId } = await conn.send('Target.createTarget', { url: 'about:blank' });
        const { sessionId } = await conn.send('Target.attachToTarget', { targetId, flatten: true });
        const page = new Page(conn, sessionId, targetId);
        await page.send('Page.enable');
        await page.send('Runtime.enable');
        await page.send('Log.enable');
        await page.send('Emulation.setTimezoneOverride', { timezoneId: 'Asia/Taipei' });
        return page;
    }
    constructor(conn, sessionId, targetId) {
        this.conn = conn; this.sessionId = sessionId; this.targetId = targetId;
        this.errors = [];      // console.error、未捕捉例外、瀏覽器錯誤日誌
        this.logs = [];
        this.handlers = new Map();
        this.router = null;
        conn.listeners.add(msg => {
            if (msg.sessionId !== this.sessionId) return;
            this._onEvent(msg.method, msg.params);
            const hs = this.handlers.get(msg.method);
            if (hs) for (const h of [...hs]) h(msg.params);
        });
    }
    send(method, params = {}) { return this.conn.send(method, params, this.sessionId); }
    on(method, fn) {
        if (!this.handlers.has(method)) this.handlers.set(method, new Set());
        this.handlers.get(method).add(fn);
        return () => this.handlers.get(method).delete(fn);
    }
    once(method, timeout = 30000) {
        return new Promise((resolve, reject) => {
            const t = setTimeout(() => { off(); reject(new Error(`等待 ${method} 逾時`)); }, timeout);
            const off = this.on(method, p => { clearTimeout(t); off(); resolve(p); });
        });
    }
    _onEvent(method, p) {
        if (method === 'Runtime.consoleAPICalled') {
            const text = p.args.map(a => a.value ?? a.description ?? '').join(' ');
            this.logs.push(`[${p.type}] ${text}`);
            if (p.type === 'error') this.errors.push(`console.error: ${text}`);
        } else if (method === 'Runtime.exceptionThrown') {
            const d = p.exceptionDetails;
            this.errors.push(`exception: ${d.exception?.description || d.text}`);
        } else if (method === 'Log.entryAdded') {
            if (p.entry.level === 'error') this.errors.push(`log(${p.entry.source}): ${p.entry.text} ${p.entry.url || ''}`);
        }
    }
    // route(url, request) => null（放行）或 { status, headers, body: Buffer|string, delay }
    async setRouter(route) {
        this.router = route;
        await this.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
        this.on('Fetch.requestPaused', async p => {
            let r = null;
            try { r = await this.router(p.request.url, p.request); } catch (e) { r = { status: 500, body: String(e) }; }
            try {
                if (!r) return await this.send('Fetch.continueRequest', { requestId: p.requestId });
                if (r.delay) await new Promise(res => setTimeout(res, r.delay));
                const body = Buffer.isBuffer(r.body) ? r.body : Buffer.from(r.body ?? '');
                const headers = Object.entries({ 'Access-Control-Allow-Origin': '*', ...(r.headers || {}) })
                    .map(([name, value]) => ({ name, value: String(value) }));
                await this.send('Fetch.fulfillRequest', {
                    requestId: p.requestId, responseCode: r.status || 200, responseHeaders: headers,
                    body: body.toString('base64')
                });
            } catch { /* 頁面已關閉或請求已取消 */ }
        });
    }
    async addInitScript(source) {
        await this.send('Page.addScriptToEvaluateOnNewDocument', { source });
    }
    async goto(url, { waitLoad = true } = {}) {
        const load = waitLoad ? this.once('Page.loadEventFired', 60000) : null;
        await this.send('Page.navigate', { url });
        if (load) await load;
    }
    async evaluate(expression) {
        const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
        if (r.exceptionDetails) throw new Error(`evaluate 失敗: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
        return r.result.value;
    }
    async waitFor(expression, { timeout = 30000, interval = 100 } = {}) {
        const end = Date.now() + timeout;
        while (Date.now() < end) {
            try { const v = await this.evaluate(expression); if (v) return v; } catch { /* 頁面載入中 */ }
            await new Promise(r => setTimeout(r, interval));
        }
        throw new Error(`waitFor 逾時: ${expression}`);
    }
    async setViewport(width, height, mobile = false) {
        await this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
    }
    async screenshot() {
        const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
        return Buffer.from(data, 'base64');
    }
    async close() { try { await this.conn.send('Target.closeTarget', { targetId: this.targetId }); } catch { /* ignore */ } }
}
