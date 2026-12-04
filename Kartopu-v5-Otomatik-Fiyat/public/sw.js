const CACHE_NAME = 'kartopu-2026-12-04-annual-goals2';
const CORE = ['./', './index.html', './styles.css', './app.js', './manifest.json', './icons/icon-192.png', './icons/icon-512.png', './icons/apple-touch-icon.png'];
const OPTIONAL = ['./logos/doas.png', './logos/tuprs.png', './logos/aksa.png', './logos/schd.png', './logos/dgro.webp'];
const ASSETS = new Set(CORE.concat(OPTIONAL).map(path => new URL(path, self.registration.scope).href));

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    // Never seed a new version from the browser's old HTTP cache.
    await cache.addAll(CORE.map(path => new Request(path, { cache: 'reload' })));
    await Promise.allSettled(OPTIONAL.map(path => cache.add(new Request(path, { cache: 'reload' }))));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key.startsWith('kartopu-') && key !== CACHE_NAME).map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', event => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  // Prices, POSTs and third-party requests must never use saved market data.
  if (request.method !== 'GET' || url.origin !== self.location.origin ||
      url.pathname.includes('/api/') || url.pathname.includes('/.netlify/')) return;
  if (request.mode !== 'navigate' && !ASSETS.has(url.href)) return;

  // Fetch the current version online; retain the application shell offline.
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    try {
      const response = await fetch(request, { cache: 'no-cache' });
      if (response.ok && response.type === 'basic') await cache.put(request, response.clone());
      if (response.ok) return response;
      const cached = await cache.match(request);
      return cached || response;
    } catch (err) {
      const cached = await cache.match(request) || (request.mode === 'navigate' ? await cache.match('./index.html') : null);
      if (cached) return cached;
      throw err;
    }
  })());
});


self.addEventListener('push', event => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (_) {}
  event.waitUntil(self.registration.showNotification(
    typeof data.title === 'string' ? data.title.slice(0, 120) : 'Kartopu temettü hatırlatması',
    {
      body: typeof data.body === 'string' ? data.body.slice(0, 400) : 'Temettü takvimini kontrol edebilirsin.',
      icon: new URL('icons/icon-192.png', self.registration.scope).href,
      tag: typeof data.tag === 'string' ? data.tag.slice(0, 120) : 'kartopu-reminder',
      data: { url: new URL('index.html?tab=calendar', self.registration.scope).href },
    }
  ));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  // Always navigate within this application, never to a payload-supplied URL.
  const target = new URL('index.html?tab=calendar', self.registration.scope).href;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      if (client.url.startsWith(self.registration.scope) && 'focus' in client) {
        await client.navigate(target);
        return client.focus();
      }
    }
    return self.clients.openWindow(target);
  })());
});
