// Studio Brenno Mancini - app shell service worker.
// Safety rules: never cache /api/, private pages (/aluno, /admin) or auth flows.
// Only immutable build assets, icons and fonts are cached; navigations go to the
// network and fall back to a static offline page when there is no connection.
const VERSION = 'studio-v1';
const STATIC_CACHE = `${VERSION}-static`;
const OFFLINE_URL = '/offline.html';
const PRECACHE = [OFFLINE_URL, '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png', '/icon.svg'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(STATIC_CACHE).then(cache => cache.addAll(PRECACHE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(key => !key.startsWith(VERSION)).map(key => caches.delete(key))))
    .then(() => self.registration.navigationPreload?.enable())
    .then(() => self.clients.claim()));
});

const isStaticAsset = url => url.pathname.startsWith('/_next/static/') || /\.(?:png|svg|ico|woff2?)$/.test(url.pathname);

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;

  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      try { return (await event.preloadResponse) || await fetch(request); }
      catch { return (await caches.match(OFFLINE_URL)) || Response.error(); }
    })());
    return;
  }

  if (isStaticAsset(url)) {
    event.respondWith(caches.match(request).then(cached => cached || fetch(request).then(response => {
      if (response.ok && response.type === 'basic') { const copy = response.clone(); caches.open(STATIC_CACHE).then(cache => cache.put(request, copy)); }
      return response;
    })));
  }
});
