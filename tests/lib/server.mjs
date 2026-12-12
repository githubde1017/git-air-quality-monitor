// 本機靜態檔案伺服器（只綁 127.0.0.1，隨機埠）
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const MIME = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.md': 'text/plain; charset=utf-8'
};

export async function startServer(root) {
    const absRoot = path.resolve(root);
    const server = http.createServer(async (req, res) => {
        try {
            const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
            const file = path.resolve(absRoot, '.' + (urlPath === '/' ? '/index.html' : urlPath));
            if (!file.startsWith(absRoot)) { res.writeHead(403); return res.end(); }
            const data = await readFile(file);
            res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
            res.end(data);
        } catch {
            res.writeHead(404); res.end('not found');
        }
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    return { url: `http://127.0.0.1:${port}/`, close: () => new Promise(r => server.close(r)) };
}
