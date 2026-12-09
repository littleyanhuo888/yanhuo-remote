// ═══════════════════════════════════════════════════════════════════════
// 焰火远程 V2 — Service Worker
//
// 版本策略(发版必读):
// - CACHE_NAME 携带版本号,当前为 yanhuo-remote-v2-v2;
// - 每次发版手工把末位版本号 +1(v2 → v3 → v4 …),可在下方直接修改;
// - activate 时删除所有"非当前版本"的缓存,旧版本外壳与运行时资产
//   (含项目早期旧命名系列的遗留缓存)会在此统一回收,
//   解决"旧 assets 永不清理"的问题。
// ═══════════════════════════════════════════════════════════════════════
const CACHE_NAME = 'yanhuo-remote-v2-v2';

// precache 清单:应用外壳 + 全部图标。
// 安装策略:逐项 cache.add().catch —— 单项失败只告警、不阻断 install,
// 避免 addall 的原子性导致一个图标 404 就让整个 SW 装不上。
const PRECACHE_URLS = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/icons/icon.svg',
  '/icons/icon-180.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-192.png',
  '/icons/icon-maskable-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      await Promise.all(
        PRECACHE_URLS.map((url) =>
          cache.add(url).catch((error) => {
            console.warn('[sw] precache 单项失败(忽略):', url, error && error.message);
          }),
        ),
      );
      // 立即接管:配合 main.tsx 的 app-update-available 提示条,
      // 用户点击刷新后即可拿到新版本外壳。
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  // 只处理同源 GET;/api/ 一律直连网络、永不缓存。
  if (
    request.method !== 'GET' ||
    url.origin !== self.location.origin ||
    url.pathname.startsWith('/api/')
  ) {
    return;
  }

  // 运行时策略:network-first;失败回退缓存;导航再回退 /index.html。
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)));
        }
        return response;
      })
      .catch(async () => {
        const cached = await caches.match(request);
        if (cached) {
          return cached;
        }
        if (request.mode === 'navigate') {
          const shell = await caches.match('/index.html');
          if (shell) {
            return shell;
          }
        }
        return new Response('offline: 无缓存可用', {
          status: 503,
          statusText: 'Service Unavailable',
          headers: { 'Cache-Control': 'no-store' },
        });
      }),
  );
});
