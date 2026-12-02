// Update test: an open app picks up a new version by itself and reloads once.
// Also checks that APP_VERSION in app.js matches VERSION in sw.js.
// Usage: node test/update-test.mjs <app-dir>   (needs puppeteer-core)
import puppeteer from 'puppeteer-core';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(process.argv[2]);
const swVersion = /const VERSION = 'ps-v(\d+)'/.exec(fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8'))[1];
const appVersion = /const APP_VERSION = (\d+);/.exec(fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8'))[1];
if (swVersion !== appVersion) { console.log(`FAIL: sw.js is ps-v${swVersion} but app.js says ${appVersion}`); process.exit(1); }
console.log('versions match:', appVersion);

let bump = ''; // appended to sw.js to make the "server" publish a new version
const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.wasm': 'application/wasm' };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p.endsWith('/')) p += 'index.html';
  const f = path.join(ROOT, p);
  if (!f.startsWith(ROOT) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream', 'cache-control': 'max-age=0' });
  if (p === '/sw.js') return res.end(fs.readFileSync(f, 'utf8').replace(/ps-v\d+/, (m) => m + bump));
  fs.createReadStream(f).pipe(res);
}).listen(0);
const url = `http://localhost:${server.address().port}/index.html`;
const browser = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
const page = await browser.newPage();
await page.goto(url, { waitUntil: 'load' });
await page.waitForFunction(() => navigator.serviceWorker.controller !== null || navigator.serviceWorker.ready.then(() => true), { timeout: 30000 });
await page.reload({ waitUntil: 'load' }); // now the page is controlled, like an installed app
await page.waitForFunction(() => !!navigator.serviceWorker.controller, { timeout: 30000 });
await page.evaluate(() => { window.__marker = 'old page'; });
console.log('settings shows:', await page.$eval('#set-version', (e) => e.textContent));
bump = '-next'; // the server now has a new version
let reloaded = false;
page.on('framenavigated', () => { reloaded = true; });
// the app comes back to the front
await page.evaluate(() => { Object.defineProperty(document, 'hidden', { value: false, configurable: true }); document.dispatchEvent(new Event('visibilitychange')); });
await page.waitForFunction(() => window.__marker !== 'old page', { timeout: 30000 }).catch(() => {});
const caches = await page.evaluate(async () => (await self.caches.keys()).filter((k) => k.startsWith('ps-v')));
console.log(reloaded ? 'PASS: the app reloaded itself with the new version' : 'FAIL: no reload', '| caches now:', caches.join(', '));
await browser.close(); server.close();
process.exit(reloaded ? 0 : 1);
