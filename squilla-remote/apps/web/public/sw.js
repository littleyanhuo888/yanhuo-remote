// Service Worker:API/鉴权/WS 与 OAuth 回调永远不拦截;HTML network-first,
// 带 hash 的 assets cache-first,activate 清理旧缓存。
const CACHE = "sq-shell-v2";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) =>
	event.waitUntil((async () => {
		for (const key of await caches.keys()) {
			if (key !== CACHE) await caches.delete(key);
		}
		await self.clients.claim();
	})()),
);

function bypass(url) {
	return url.pathname.startsWith("/auth/") ||
		url.pathname.startsWith("/api/") ||
		url.pathname.startsWith("/ws/") ||
		url.searchParams.has("oauth_ticket") ||
		url.searchParams.has("oauth_error");
}

self.addEventListener("fetch", (event) => {
	const url = new URL(event.request.url);
	if (event.request.method !== "GET" || url.origin !== location.origin || bypass(url)) return;

	if (event.request.mode === "navigate" || url.pathname === "/index.html") {
		event.respondWith((async () => {
			const cache = await caches.open(CACHE);
			try {
				const response = await fetch(event.request);
				if (response.ok) cache.put("/index.html", response.clone());
				return response;
			} catch {
				return (await cache.match("/index.html")) || Response.error();
			}
		})());
		return;
	}

	if (url.pathname.startsWith("/assets/")) {
		event.respondWith((async () => {
			const cached = await caches.match(event.request);
			if (cached) return cached;
			const response = await fetch(event.request);
			if (response.ok) (await caches.open(CACHE)).put(event.request, response.clone());
			return response;
		})());
	}
});
