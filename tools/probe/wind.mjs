// 用正式工具抓一次真實資料，印出來核對，不發布；另印環境部同一時間的風
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dump } from './lib.mjs';
console.log(new Date().toISOString(), execFileSync('node', ['tools/fetch-wind.mjs', '--out', 'out/cwa-wind.json'], { encoding: 'utf8' }).trim());
dump('cwa-wind.json', readFileSync('out/cwa-wind.json', 'utf8'));
console.log(execFileSync('node', ['tools/fetch-moenv.mjs', '--out', 'out/moenv.json'], { encoding: 'utf8' }).trim());
dump('moenv.json', readFileSync('out/moenv.json', 'utf8'));
