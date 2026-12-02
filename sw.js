/* Pocket Scanner – offline support. Bump VERSION on every release.
 * Works in any folder (/pocket-scanner/ on GitHub Pages, /scanner/ on review.examplr.co.za).
 * Only files inside this folder are cached; nothing else on the site is touched. */
const VERSION = 'ps-v7';
const FILES = [
  'index.html', 'styles.css', 'app.js', 'store.js', 'pdf-build.js', 'scan-core.js', 'scan-worker.js',
  'ml-worker.js', 'marks.js',
  'manifest.webmanifest', 'vendor/opencv.js', 'vendor/pdf-lib.min.js',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png',
];
const SCOPE = new URL('./', self.location.href).pathname; // e.g. /scanner/
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('ps-v') && k !== VERSION).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.origin !== location.origin || !url.pathname.startsWith(SCOPE)) return; // other sites and pages: never cached
  if (url.pathname.includes('/models/')) return; // the AI worker keeps the model in its own cache
  // Opening the folder itself (/scanner/) shows the cached app page.
  const req = e.request.mode === 'navigate' && url.pathname.endsWith('/') ? new URL('index.html', url).href : e.request;
  e.respondWith(caches.match(req, { ignoreSearch: true }).then((hit) => hit || fetch(e.request).then((res) => {
    // Files used later (the AI runtime) are kept after first use, so they work offline.
    if (res.ok && /\/vendor\//.test(url.pathname)) {
      const copy = res.clone();
      caches.open(VERSION).then((c) => c.put(e.request, copy));
    }
    return res;
  })));
});
