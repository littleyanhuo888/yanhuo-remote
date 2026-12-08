import fs from "node:fs";
import path from "node:path";
import type { Context } from "hono";
import { STATIC_DIR } from "./env";

const MIME: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript",
	".css": "text/css",
	".png": "image/png",
	".svg": "image/svg+xml",
	".webmanifest": "application/manifest+json",
	".json": "application/json",
	".ico": "image/x-icon",
	".woff2": "font/woff2",
	".txt": "text/plain; charset=utf-8",
};

// 静态托管 + SPA 回退:命中不了文件一律给 index.html。
// 带 hash 的资产名永不失效,给长缓存;html 不缓存。
export async function staticHandler(c: Context): Promise<Response> {
	if (!STATIC_DIR) return c.notFound();
	const url = new URL(c.req.url);
	let file = path.normalize(
		path.join(STATIC_DIR, decodeURIComponent(url.pathname)),
	);
	if (!file.startsWith(STATIC_DIR)) return c.notFound();
	let isFallback = false;
	try {
		if (!fs.statSync(file).isFile()) throw new Error("not a file");
	} catch {
		file = path.join(STATIC_DIR, "index.html");
		isFallback = true;
	}
	const body = fs.readFileSync(file);
	const ext = path.extname(file);
	return new Response(body, {
		headers: {
			"content-type": MIME[ext] ?? "application/octet-stream",
			"cache-control": isFallback
				? "no-cache"
				: "public, max-age=604800",
		},
	});
}
