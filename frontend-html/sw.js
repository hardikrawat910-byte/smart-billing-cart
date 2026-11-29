// CartLess Checkout service worker: lets the phone install CartLess Checkout as an app.
// - Pages and /api/ data always come from the server (prices, stock and money must be live).
// - Versioned files (style.css?v=<content hash>, ui.js?v=<content hash> ...) are kept, so the app opens fast.
// - With no connection, pages show offline.html instead of the browser's error.
const CACHE = 'smartcart-2.9.1';
const OFFLINE = 'offline.html';

// The server stamps every page's css/js/image links with the file's content hash (style.css?v=<hash>),
// so the offline page is cached together with exactly the files it links to.
async function cacheOfflinePage() {
  const c = await caches.open(CACHE);
  const res = await fetch(OFFLINE, { cache: 'reload' });
  const html = await res.clone().text();
  await c.put(OFFLINE, res);
  const links = [...html.matchAll(/(?:href|src)="([^"]+\?v=[^"]+)"/g)].map((m) => m[1]);
  await c.addAll([...new Set([...links, 'icons/icon-192.png'])]);
}

self.addEventListener('install', (event) => {
  event.waitUntil(cacheOfflinePage().then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  if (req.mode === 'navigate') {
    event.respondWith(fetch(req).catch(() => caches.match(OFFLINE)));
    return;
  }
  if (url.searchParams.has('v')) {
    event.respondWith(caches.match(req).then((hit) => hit || fetch(req).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
      return res;
    })));
  }
});
