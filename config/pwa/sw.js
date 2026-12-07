/* Build script replaces these tokens with a content hash and the exact public asset list. */
const BUILD = '__ARCLET_BUILD__';
const ASSETS = __ARCLET_ASSETS__;
const SCOPE = new URL(self.registration.scope);
const PREFIX = `arclet-shell:${SCOPE.pathname}:`;
const CACHE = `${PREFIX}${BUILD}`;
const urls = ASSETS.map(/* 将构建资产相对路径解析为当前注册范围内的完整 URL */ path => new URL(path, SCOPE).href);

self.addEventListener('install', /* 安装时等待完整预缓存，保持更新等待原有客户端关闭或用户激活 */ event => {
  event.waitUntil((/* 写入本版本全部资产，任一缓存失败则删除不完整的版本缓存并抛错 */ async () => {
    const cache = await caches.open(CACHE);
    try { await cache.addAll(urls.map(/* 强制重新获取预缓存资产，避免沿用 HTTP 缓存中的旧内容 */ url => new Request(url, { cache: 'reload' }))); }
    catch (error) { await caches.delete(CACHE); throw error; }
  })());
  // Updates wait for explicit user consent or until every old client is closed.
});

self.addEventListener('activate', /* 激活时等待旧缓存清理与客户端接管完成 */ event => {
  event.waitUntil((/* 仍有范围内窗口时保留旧资源缓存，否则删除旧版本，然后接管客户端 */ async () => {
    // Keep the previous cache until old tabs close, so their lazy chunks still load.
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const openInScope = clients.some(/* 判断是否仍有当前应用范围内的窗口需要旧版本懒加载资源 */ client => client.url.startsWith(SCOPE.href));
    if (!openInScope) {
      for (const key of await caches.keys()) {
        if (key.startsWith(PREFIX) && key !== CACHE) await caches.delete(key);
      }
    }
    await self.clients.claim();
  })());
});

self.addEventListener('message', /* 收到明确的更新激活消息后跳过等待阶段 */ event => {
  if (event.data?.type === 'ACTIVATE_UPDATE') event.waitUntil(self.skipWaiting());
});

self.addEventListener('fetch', /* 仅拦截应用范围内的同源 GET，为导航和应用静态资产提供离线响应 */ event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== SCOPE.origin || !url.pathname.startsWith(SCOPE.pathname)) return;
  if (request.mode === 'navigate') {
    event.respondWith((/* 导航优先返回本版本应用外壳，缓存未命中时访问网络 */ async () => {
      const shell = await (await caches.open(CACHE)).match(new URL('index.html', SCOPE).href, { ignoreVary: true });
      return shell || fetch(request);
    })());
    return;
  }
  // Only cache application assets. User backups, remote sync and credentials never enter this cache.
  if (!urls.includes(url.href) && !url.pathname.startsWith(`${SCOPE.pathname}assets/`)) return;
  event.respondWith((/* 按当前版本、旧版本缓存、网络的顺序查找应用资产以兼容仍打开的旧页面 */ async () => {
    // Static first-party assets are identical with and without a module request's Origin header.
    const current = await (await caches.open(CACHE)).match(request, { ignoreVary: true });
    if (current) return current;
    for (const key of (await caches.keys()).filter(/* 只遍历当前注册范围内的其他版本缓存 */ key => key.startsWith(PREFIX) && key !== CACHE)) {
      const previous = await (await caches.open(key)).match(request, { ignoreVary: true });
      if (previous) return previous;
    }
    return fetch(request);
  })());
});
