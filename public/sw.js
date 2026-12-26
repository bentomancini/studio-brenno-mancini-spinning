// Sprint Club Holambra - app shell service worker.
// Safety rules: never cache /api/, private pages (/aluno, /admin) or auth flows.
// Only immutable build assets, icons and fonts are cached; navigations go to the
// network and fall back to a static offline page when there is no connection.
// It also shows Web Push notices and opens the app on tap (same origin only).
const VERSION = 'studio-v2';
const STATIC_CACHE = `${VERSION}-static`;
const OFFLINE_URL = '/offline.html';
const PRECACHE = [OFFLINE_URL, '/icon-192.png?v=2', '/icon-512.png?v=2', '/apple-touch-icon.png?v=2', '/icon.svg?v=2', '/logo.svg', '/logo-horizontal.svg'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(STATIC_CACHE).then(cache => cache.addAll(PRECACHE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(key => !key.startsWith(VERSION)).map(key => caches.delete(key))))
    .then(() => self.registration.navigationPreload?.enable())
    .then(() => self.clients.claim()));
});

// Web Push from the server: JSON {title, body, url, tag} with a same-origin url.
const sameOriginUrl = value => {
  try { const url = new URL(value || '/aluno', self.location.origin); return url.origin === self.location.origin ? url.href : null; }
  catch { return null; }
};

self.addEventListener('push', event => {
  let data;
  try { data = event.data ? event.data.json() : {}; } catch { data = { body: event.data ? event.data.text() : '' }; }
  if (!data || typeof data !== 'object') data = {};
  const url = sameOriginUrl(data.url) || new URL('/aluno', self.location.origin).href;
  const title = typeof data.title === 'string' && data.title ? data.title : 'Sprint Club Holambra';
  event.waitUntil(self.registration.showNotification(title, {
    body: typeof data.body === 'string' ? data.body : '',
    icon: '/icon-192.png?v=2',
    data: { url },
    // The same notice sent again replaces itself; different notices are kept.
    tag: typeof data.tag === 'string' && data.tag ? data.tag : new URL(url).pathname,
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const url = sameOriginUrl(event.notification.data && event.notification.data.url);
  if (!url) return;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const exact = windows.find(client => client.url === url);
    if (exact) return exact.focus();
    const ours = windows.find(client => new URL(client.url).origin === self.location.origin);
    if (ours && 'navigate' in ours) {
      try { const client = await ours.focus(); const moved = await client.navigate(url); if (moved) return moved; }
      catch { /* Not controlled by this worker: open a new window below. */ }
    }
    return self.clients.openWindow(url);
  })());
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
