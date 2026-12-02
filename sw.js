/* Pocket Scanner – offline support. Bump VERSION on every release. */
const VERSION = 'ps-v4';
const FILES = [
  './', 'index.html', 'styles.css', 'app.js', 'store.js', 'pdf-build.js', 'scan-core.js', 'scan-worker.js',
  'ml-worker.js', 'marks.js',
  'manifest.webmanifest', 'vendor/opencv.js', 'vendor/pdf-lib.min.js',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png',
];
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return; // e.g. the Claude API: never cache
  if (url.pathname.includes('/models/')) return; // the AI worker keeps the model in its own cache
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then((hit) => hit || fetch(e.request).then((res) => {
    // Files used later (AI runtime, Claude toolkit) are kept after first use, so they work offline.
    if (res.ok && /\/vendor\//.test(url.pathname)) {
      const copy = res.clone();
      caches.open(VERSION).then((c) => c.put(e.request, copy));
    }
    return res;
  })));
});
