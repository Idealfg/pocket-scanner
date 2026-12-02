/* Pocket Scanner – offline support. Bump VERSION on every release. */
const VERSION = 'ps-v2';
const FILES = [
  './', 'index.html', 'styles.css', 'app.js', 'store.js', 'pdf-build.js', 'scan-core.js', 'scan-worker.js',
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
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then((hit) => hit || fetch(e.request)));
});
