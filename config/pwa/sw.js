/* Build script replaces these tokens with a content hash and the exact public asset list. */
const BUILD = '__ARCLET_BUILD__';
const ASSETS = __ARCLET_ASSETS__;
const SCOPE = new URL(self.registration.scope);
const PREFIX = `arclet-shell:${SCOPE.pathname}:`;
const CACHE = `${PREFIX}${BUILD}`;
const urls = ASSETS.map(path => new URL(path, SCOPE).href);

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    try { await cache.addAll(urls.map(url => new Request(url, { cache: 'reload' }))); }
    catch (error) { await caches.delete(CACHE); throw error; }
  })());
  // Updates wait for explicit user consent or until every old client is closed.
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    // Keep the previous cache until old tabs close, so their lazy chunks still load.
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const openInScope = clients.some(client => client.url.startsWith(SCOPE.href));
    if (!openInScope) {
      for (const key of await caches.keys()) {
        if (key.startsWith(PREFIX) && key !== CACHE) await caches.delete(key);
      }
    }
    await self.clients.claim();
  })());
});

self.addEventListener('message', event => {
  if (event.data?.type === 'ACTIVATE_UPDATE') event.waitUntil(self.skipWaiting());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== SCOPE.origin || !url.pathname.startsWith(SCOPE.pathname)) return;
  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      const shell = await (await caches.open(CACHE)).match(new URL('index.html', SCOPE).href, { ignoreVary: true });
      return shell || fetch(request);
    })());
    return;
  }
  // Only cache application assets. User backups, remote sync and credentials never enter this cache.
  if (!urls.includes(url.href) && !url.pathname.startsWith(`${SCOPE.pathname}assets/`)) return;
  event.respondWith((async () => {
    // Static first-party assets are identical with and without a module request's Origin header.
    const current = await (await caches.open(CACHE)).match(request, { ignoreVary: true });
    if (current) return current;
    for (const key of (await caches.keys()).filter(key => key.startsWith(PREFIX) && key !== CACHE)) {
      const previous = await (await caches.open(key)).match(request, { ignoreVary: true });
      if (previous) return previous;
    }
    return fetch(request);
  })());
});
