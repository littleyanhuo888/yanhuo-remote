// ═══════════════════════════════════════════════════════════════════════
// 焰火远程 V2 — Service Worker 构建模板
//
// 版本策略:
// - BUILD_HASH 与 BUILD_ASSET_URLS 由 scripts/gen-sw-version.mjs 在
//   vite build 后根据 dist 内容自动注入;发版不再需要手工修改版本号。
// - CACHE_NAME 随应用内容变化;activate 时回收本项目全部旧版本/旧命名缓存。
// - index.html 始终 network-first,只在网络失败时使用当前版本的离线副本;
//   sw.js 自身完全不进入 SW 拦截与 Cache API,配合 relay 的 no-cache 头,
//   避免外壳或 worker 被长期缓存语义困住。
// ═══════════════════════════════════════════════════════════════════════
const BUILD_HASH = '__YH_SW_BUILD_HASH__';
const CACHE_NAME = `yanhuo-remote-v2-${BUILD_HASH}`;
// 覆盖历史上的 yanhuo-remote-m0-* 与 yanhuo-remote-v2-* 命名系列,
// 同时不误删同一 origin 下其他应用/工具可能拥有的 Cache Storage。
const OWN_CACHE_PREFIX = 'yanhuo-remote-';
const SHELL_URL = '/index.html';

// vite 输出的 /assets/ 文件名均带内容 hash,可安全 immutable/cache-first。
// 构建脚本会把本次 dist 中的实际清单注入到这里,保证首次安装后即可离线启动。
const BUILD_ASSET_URLS = __YH_SW_PRECACHE_ASSETS__;

// precache 清单:应用外壳 + manifest + 全部图标 + 本次构建的静态 assets。
// 安装策略:逐项独立下载,单项失败只跳过该项、不阻断 install,
// 避免 cache.addAll 的原子性导致一个图标 404 就让整个 SW 装不上。
const PRECACHE_URLS = [
  SHELL_URL,
  '/manifest.webmanifest',
  '/icons/icon.svg',
  '/icons/icon-180.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-192.png',
  '/icons/icon-maskable-512.png',
  ...BUILD_ASSET_URLS,
];

// API、鉴权与 worker 自身永不拦截、永不缓存。精确匹配 /api 与 /auth
// 是为了连裸路径也不误入缓存;带尾斜杠前缀覆盖全部子路径。
const NEVER_INTERCEPT_PREFIXES = ['/api/', '/auth/', '/hosts/', '/v2/', '/download/'];
const NEVER_INTERCEPT_EXACT_PATHS = ['/api', '/auth', '/sw.js', '/hosts', '/v2', '/download', '/presence'];
// OAuth ticket/error 是明确的鉴权跳转参数:即使落在应用路径上,
// 也完全不经过 SW,避免敏感跳转被缓存逻辑或离线回退语义污染。
const NEVER_INTERCEPT_QUERY_PARAMS = ['oauth_ticket', 'oauth_error'];

function shouldNeverIntercept(url) {
  return (
    NEVER_INTERCEPT_EXACT_PATHS.includes(url.pathname) ||
    NEVER_INTERCEPT_PREFIXES.some((prefix) => url.pathname.startsWith(prefix)) ||
    NEVER_INTERCEPT_QUERY_PARAMS.some((param) => url.searchParams.has(param))
  );
}

function isImmutableAsset(url) {
  return url.pathname.startsWith('/assets/');
}

// 带 query 的同源请求不写 Cache API:一方面避免把 token/code/state 等敏感
// 参数物化进缓存键,另一方面避免多份仅 query 不同的重复外壳。导航离线时
// 仍可使用预先缓存的 /index.html 回退。
function cacheKeyForRequest(request, url) {
  if (url.search) {
    return null;
  }
  if (request.mode === 'navigate' || url.pathname === '/' || url.pathname === SHELL_URL) {
    return SHELL_URL;
  }
  return request;
}

function responseAllowsCache(response) {
  if (!response || !response.ok || response.status === 206 || response.redirected) {
    return false;
  }
  const cacheControl = response.headers.get('Cache-Control') || '';
  if (/\bno-store\b/i.test(cacheControl)) {
    return false;
  }
  const vary = response.headers.get('Vary') || '';
  return !vary.split(',').some((token) => token.trim() === '*');
}

function storeResponse(event, cache, key, response) {
  if (!key || !responseAllowsCache(response)) {
    return;
  }

  let copy;
  try {
    copy = response.clone();
  } catch {
    return;
  }

  // 缓存失败(配额、偶发 Cache API 错误)不影响网络响应本身;不打印 URL,
  // 避免把路径或 query 中的敏感信息写入控制台。
  event.waitUntil(cache.put(key, copy).catch(() => undefined));
}

function offlineResponse() {
  return new Response('offline: 无缓存可用', {
    status: 503,
    statusText: 'Service Unavailable',
    headers: { 'Cache-Control': 'no-store' },
  });
}

async function precacheOne(cache, url) {
  try {
    // reload 绕过浏览器 HTTP 短期缓存,确保新 SW 拿到的是本次部署的
    // 图标/manifest/assets,而不是上一轮 max-age 内残留的副本。
    const request = new Request(url, {
      cache: 'reload',
      credentials: 'same-origin',
    });
    const response = await fetch(request);
    if (responseAllowsCache(response)) {
      await cache.put(url, response);
    }
  } catch {
    // 单项失败不阻断 install;这里故意不输出 URL/错误对象,避免泄露敏感信息。
  }
}

async function cacheFirst(event, request, url) {
  const cache = await caches.open(CACHE_NAME);
  const key = cacheKeyForRequest(request, url);

  if (key) {
    const cached = await cache.match(key);
    if (cached) {
      return cached;
    }
  }

  try {
    const response = await fetch(request);
    storeResponse(event, cache, key, response);
    return response;
  } catch {
    return offlineResponse();
  }
}

async function networkFirst(event, request, url) {
  const cache = await caches.open(CACHE_NAME);
  const key = cacheKeyForRequest(request, url);

  try {
    const response = await fetch(request);
    storeResponse(event, cache, key, response);
    return response;
  } catch {
    if (key) {
      const cached = await cache.match(key);
      if (cached) {
        return cached;
      }
    }

    // 同源 SPA 导航离线回退。普通 query 导航即使不参与运行时缓存,
    // 也仍然可以回到当前版本的应用外壳;明确鉴权参数已在入口层 bypass。
    if (request.mode === 'navigate') {
      const shell = await cache.match(SHELL_URL);
      if (shell) {
        return shell;
      }
    }

    return offlineResponse();
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      await Promise.all(PRECACHE_URLS.map((url) => precacheOne(cache, url)));
      // 不自动 skipWaiting:页面当前运行的代码必须与控制它的 SW 同代,
      // 否则新版 SW 一旦 claim,前端就再也拿不回"我正在运行旧版"的准确事实。
      // UpdateBanner 用户确认后发送 SKIP_WAITING,controllerchange 再刷新。
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME && key.startsWith(OWN_CACHE_PREFIX))
          .map(async (key) => {
            try {
              await caches.delete(key);
            } catch {
              // 单个旧缓存删除失败不阻断 activate;下一轮版本激活仍会重试。
            }
          }),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') {
    return;
  }
  if (data.type === 'SKIP_WAITING') {
    event.waitUntil(self.skipWaiting());
    return;
  }
  if (data.type === 'GET_BUILD_HASH' && event.source && typeof event.source.postMessage === 'function') {
    event.source.postMessage({ type: 'BUILD_HASH', buildHash: BUILD_HASH });
  }
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  // 只处理同源 GET。/api/、/auth/、/sw.js、非 GET 与跨域请求全部直接
  // 走浏览器默认网络链路,不调用 respondWith,也就绝不可能进入 Cache API。
  if (
    request.method !== 'GET' ||
    url.origin !== self.location.origin ||
    shouldNeverIntercept(url)
  ) {
    return;
  }

  // vite 指纹 assets:cache-first,网络缺失时填充缓存。
  if (isImmutableAsset(url)) {
    event.respondWith(cacheFirst(event, request, url));
    return;
  }

  // HTML/manifest/icons 与其他同源静态文件:network-first,网络失败时回退
  // 当前版本缓存;同源导航最终回退 /index.html,保证离线 SPA 可打开。
  event.respondWith(networkFirst(event, request, url));
});
