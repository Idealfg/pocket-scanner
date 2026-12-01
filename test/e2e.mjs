// End-to-end test of Pocket Scanner in headless Chrome at iPhone size.
// Usage: node e2e.mjs <app-dir> <photo.jpg> <out-dir>
import puppeteer from 'puppeteer-core';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const LIVE = process.argv[2].startsWith('http') ? process.argv[2] : null;
const ROOT = LIVE ? '' : path.resolve(process.argv[2]);
const PHOTO = path.resolve(process.argv[3]);
const OUT = path.resolve(process.argv[4]);
fs.mkdirSync(OUT, { recursive: true });
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p.endsWith('/')) p += 'index.html';
  const f = path.join(ROOT, p);
  if (!f.startsWith(ROOT) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
}).listen(0);
const url = LIVE || `http://localhost:${server.address().port}/`;

const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true,
  args: ['--no-first-run'],
});
const page = await browser.newPage();
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: false });
const errors = [];
page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warn') errors.push(m.type() + ': ' + m.text()); });
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
const shot = (n) => page.screenshot({ path: path.join(OUT, n + '.png') });
const idle = () => page.waitForFunction(() => document.getElementById('busy').hidden, { timeout: 60000 });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const log = (m) => console.log(((Date.now() - t0) / 1000).toFixed(1) + 's', m);

process.on('unhandledRejection', async (e) => { console.log('FAILED:', e.message); console.log('busy:', await page.$eval('#busy-msg', (x) => x.textContent).catch(() => '?'), 'toast:', await page.$eval('#toast', (x) => x.textContent).catch(() => '?')); console.log('errors:', errors); await shot('fail'); process.exit(1); });
await page.goto(url, { waitUntil: 'load' });
await shot('1-home');
log('home loaded');

// 1. camera photo -> crop screen
const cam = await page.$('#in-camera');
await cam.uploadFile(PHOTO);
await page.waitForSelector('#crop.active', { timeout: 60000 });
await idle();
await wait(300);
await shot('2-crop');
log('crop screen: ' + await page.$eval('#crop-msg', (e) => e.textContent));

// Drag near the expected top-left corner to show the magnifier.
const r = await page.evaluate(() => {
  const b = document.getElementById('crop-canvas').getBoundingClientRect();
  return { x: b.left, y: b.top, w: b.width, h: b.height };
});
const s = Math.min((r.w - 44) / 2250, (r.h - 44) / 3000);
const ox = r.x + (r.w - 2250 * s) / 2, oy = r.y + (r.h - 3000 * s) / 2;
const tl = { x: ox + 380 * s, y: oy + 420 * s };
await page.mouse.move(tl.x, tl.y); await page.mouse.down();
await page.mouse.move(tl.x + 12, tl.y + 10, { steps: 4 });
await shot('3-crop-drag');
await page.mouse.move(tl.x, tl.y, { steps: 4 }); await page.mouse.up();

await page.click('#crop-next');
await page.waitForSelector('#edit.active', { timeout: 60000 });
await idle();
await wait(2500); // filter previews
await shot('4-edit-magic');
log('edit screen');

// 2. B&W filter
const tiles = await page.$$('.filter');
await tiles[5].click();
await idle();
await wait(300);
await shot('5-edit-bw');
log('bw filter: ' + await page.$eval('.filter.on span', (e) => e.textContent));

// 3. rotate once (screenshot), then three more times to come back
await page.click('#edit-rotate'); await idle(); await wait(300);
await shot('6-rotated');
for (let i = 0; i < 3; i++) { await page.click('#edit-rotate'); await idle(); }
log('rotate ok');
await page.click('#edit-done');
await page.waitForSelector('#home.active');

// 4. import two pictures from the photo library
const lib = await page.$('#in-photos');
await lib.uploadFile(PHOTO, PHOTO);
await page.waitForFunction(() => document.querySelectorAll('.page-tile').length === 3, { timeout: 90000 });
await idle();
await shot('7-home-3pages');
log('3 pages on home');

// 5. reload: pages must still be there (saved on the phone)
await wait(800);
await page.reload({ waitUntil: 'load' });
await page.waitForFunction(() => document.querySelectorAll('.page-tile').length === 3, { timeout: 20000 });
log('pages survive reload; title = ' + await page.$eval('#doc-title', (e) => e.value));

// 6. make the PDF and pull its bytes
await page.click('#btn-pdf');
await page.waitForFunction(() => !document.getElementById('sheet').hidden, { timeout: 60000 });
await shot('8-pdf-sheet');
log('pdf sheet: ' + await page.$eval('#sheet-info', (e) => e.textContent));
const b64 = await page.evaluate(async () => {
  const buf = await (await fetch(document.getElementById('sheet-download').href)).arrayBuffer();
  let str = ''; const u = new Uint8Array(buf); for (let i = 0; i < u.length; i++) str += String.fromCharCode(u[i]);
  return btoa(str);
});
fs.writeFileSync(path.join(OUT, 'scan.pdf'), Buffer.from(b64, 'base64'));

// 7. service worker registered (offline use)
const sw = await page.evaluate(async () => {
  const reg = await navigator.serviceWorker.getRegistration();
  return !!(reg && (reg.active || reg.installing || reg.waiting));
});
log('service worker: ' + sw);
console.log('console errors/warnings:', errors.length ? errors : 'none');
await browser.close(); server.close();
