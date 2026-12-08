// 最小 Service Worker:外壳缓存优先(带 hash 的资产天然可长缓存),
// API 一律直连不缓存。
const CACHE = "yh-shell-v2";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) =>
	event.waitUntil(self.clients.claim()),
);

self.addEventListener("fetch", (event) => {
	const url = new URL(event.request.url);
	if (event.request.method !== "GET" || url.origin !== location.origin) return;
	if (url.pathname.includes("/api/")) return;

	// 页面导航走网络优先:避免缓存住旧的 index.html 指向已删除的哈希资源
	if (event.request.mode === "navigate") {
		event.respondWith(
			(async () => {
				try {
					const response = await fetch(event.request);
					const cache = await caches.open(CACHE);
					cache.put(event.request, response.clone());
					return response;
				} catch {
					const cached = await caches.match(event.request);
					return cached ?? Response.error();
				}
			})(),
		);
		return;
	}

	event.respondWith(
		(async () => {
			const cached = await caches.match(event.request);
			if (cached) return cached;
			const response = await fetch(event.request);
			if (response.ok) {
				const cache = await caches.open(CACHE);
				cache.put(event.request, response.clone());
			}
			return response;
		})(),
	);
});
