// Browser test for stage 2: clean-up (with a fake Claude answer), flatten, book split, PDF.
// Usage: node test/e2e-stage2.mjs <app-dir-or-url> <photos-dir> <out-dir>   (needs puppeteer-core)
import puppeteer from 'puppeteer-core';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const LIVE = process.argv[2].startsWith('http') ? process.argv[2] : null;
const ROOT = LIVE ? '' : path.resolve(process.argv[2]);
const PHOTOS = path.resolve(process.argv[3]);
const OUT = path.resolve(process.argv[4]);
fs.mkdirSync(OUT, { recursive: true });
const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.wasm': 'application/wasm', '.webmanifest': 'application/manifest+json' };
const server = LIVE ? null : http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p.endsWith('/')) p += 'index.html';
  const f = path.join(ROOT, p);
  if (!f.startsWith(ROOT) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream', 'content-length': fs.statSync(f).size });
  fs.createReadStream(f).pipe(res);
}).listen(0);
const url = LIVE || `http://localhost:${server.address().port}/`;

const browser = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
const page = await browser.newPage();
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true });
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
const dialogs = [];
page.on('dialog', (d) => { dialogs.push(d.message().split('\n')[0]); d.accept(); });

// Fake Claude API: answer "Find marks" with one handwriting box and one signature box.
let claudeRequest = null;
const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, OPTIONS' };
await page.setRequestInterception(true);
page.on('request', (req) => {
  if (!req.url().startsWith('https://api.anthropic.com/')) return req.continue();
  if (req.method() === 'OPTIONS') return req.respond({ status: 204, headers: cors });
  claudeRequest = { url: req.url(), headers: req.headers(), body: JSON.parse(req.postData()) };
  const marks = { marks: [
    { kind: 'handwriting', label: 'call Jan', box: { x1: 865, y1: 1395, x2: 1090, y2: 1462 } },
    { kind: 'signature', label: 'signature', box: { x1: 120, y1: 1480, x2: 400, y2: 1540 } },
  ] };
  req.respond({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify({
    id: 'msg_test', type: 'message', role: 'assistant', model: 'claude-haiku-5-5',
    content: [{ type: 'text', text: JSON.stringify(marks) }],
    stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 2100, output_tokens: 90 },
  }) });
});

const shot = (n) => page.screenshot({ path: path.join(OUT, n + '.png') });
const idle = () => page.waitForFunction(() => document.getElementById('busy').hidden, { timeout: 120000 });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const log = (m) => console.log(((Date.now() - t0) / 1000).toFixed(1) + 's', m);
const text = (sel) => page.$eval(sel, (e) => e.textContent.trim());

await page.goto(url, { waitUntil: 'load' });
// start clean: no saved pages from an earlier run
await page.evaluate(() => new Promise((r) => { const q = indexedDB.deleteDatabase('pocket-scanner'); q.onsuccess = q.onerror = q.onblocked = () => r(); }));
await page.reload({ waitUntil: 'load' });

// 1. Claude key in Settings
await page.click('#btn-settings');
await page.waitForSelector('#settings.active');
await page.type('#set-key', 'sk-ant-test-key-123');
await page.click('#set-save');
await page.waitForSelector('#home.active');
log('settings: key saved');

// 2. page with marks -> crop -> edit
await (await page.$('#in-camera')).uploadFile(path.join(PHOTOS, 'clean-photo.jpg'));
await page.waitForSelector('#crop.active', { timeout: 60000 }); await idle();
await page.click('#crop-next');
await page.waitForSelector('#edit.active', { timeout: 60000 }); await idle(); await wait(1500);
await shot('s2-1-edit');
log('edit screen');

// 3. clean-up with the free tools
await page.click('#edit-clean');
await page.waitForSelector('#clean.active', { timeout: 60000 }); await idle();
await page.waitForFunction(() => !/Cleaning/.test(document.getElementById('clean-status').textContent), { timeout: 60000 });
await shot('s2-2-clean-auto');
log('free clean-up: ' + await text('#clean-status'));

// 4. Find marks (fake Claude)
await page.click('#clean-claude');
await idle();
await page.waitForFunction(() => /marked area/.test(document.getElementById('clean-status').textContent), { timeout: 60000 });
await wait(300);
await shot('s2-3-clean-claude');
const b = claudeRequest && claudeRequest.body;
log('Claude request: model=' + (b && b.model) + ' effort=' + (b && b.output_config && b.output_config.effort) +
  ' format=' + (b && b.output_config && b.output_config.format && b.output_config.format.type) +
  ' image=' + (b && b.messages[0].content[0].type) + ' headers=' + Object.keys(claudeRequest.headers).filter((h) => /anthropic|api-key|authorization/.test(h)).map((h) => h + (h === 'x-api-key' ? '=' + claudeRequest.headers[h].slice(0, 10) + '…' : '=' + claudeRequest.headers[h])).join(', '));
log('after Claude: ' + await text('#clean-status'));

// 5. eraser stroke
await page.click('#clean-eraser');
const r = await page.evaluate(() => { const b = document.getElementById('clean-canvas').getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width, h: b.height }; });
await page.mouse.move(r.x + r.w * 0.30, r.y + r.h * 0.95); await page.mouse.down();
await page.mouse.move(r.x + r.w * 0.60, r.y + r.h * 0.95, { steps: 6 }); await page.mouse.up();
await page.waitForFunction(() => /eraser/.test(document.getElementById('clean-status').textContent), { timeout: 60000 });
log('eraser: ' + await text('#clean-status'));

// 6. keep
await page.click('#clean-keep');
await page.waitForSelector('#edit.active', { timeout: 60000 }); await idle(); await wait(800);
await shot('s2-4-cleaned');
log('clean kept; button on=' + await page.$eval('#edit-clean', (e) => e.classList.contains('on')));

// 7. flatten (downloads the model once)
await page.click('#edit-flatten');
await page.waitForFunction(() => document.getElementById('edit').classList.contains('reviewing'), { timeout: 180000 });
await wait(300);
await shot('s2-5-flatten-review');
log('flatten review: ' + await text('#review-title') + ' | dialogs: ' + dialogs.join(' / '));
await page.click('#review-keep');
await page.waitForFunction(() => !document.getElementById('edit').classList.contains('reviewing'));
await idle();
log('flatten kept; button on=' + await page.$eval('#edit-flatten', (e) => e.classList.contains('on')));
await page.click('#edit-done');
await page.waitForSelector('#home.active');

// 8. book: two facing pages in one photo
await (await page.$('#in-camera')).uploadFile(path.join(PHOTOS, 'book-photo.jpg'));
await page.waitForSelector('#crop.active', { timeout: 60000 }); await idle();
await page.click('#crop-book');
await wait(200);
await shot('s2-6-crop-book');
await page.click('#crop-next');
await page.waitForSelector('#edit.active', { timeout: 60000 }); await idle(); await wait(800);
await shot('s2-7-book-left');
await page.click('#edit-done');
await page.waitForSelector('#home.active');
const tiles = await page.$$eval('.page-tile span', (s) => s.map((x) => x.textContent));
await shot('s2-8-home');
log('home pages: ' + tiles.join(' | '));

// 9. reload: everything still there
await wait(800);
await page.reload({ waitUntil: 'load' });
await page.waitForFunction(() => document.querySelectorAll('.page-tile').length === 3, { timeout: 20000 });
log('after reload: ' + (await page.$$eval('.page-tile span', (s) => s.map((x) => x.textContent))).join(' | '));

// 10. PDF
await page.click('#btn-pdf');
await page.waitForFunction(() => !document.getElementById('sheet').hidden, { timeout: 60000 });
log('pdf: ' + await text('#sheet-info'));
const b64 = await page.evaluate(async () => {
  const buf = await (await fetch(document.getElementById('sheet-download').href)).arrayBuffer();
  let s = ''; const u = new Uint8Array(buf); for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
  return btoa(s);
});
fs.writeFileSync(path.join(OUT, 'stage2.pdf'), Buffer.from(b64, 'base64'));
console.log('console errors:', errors.length ? errors : 'none');
await browser.close(); if (server) server.close();
