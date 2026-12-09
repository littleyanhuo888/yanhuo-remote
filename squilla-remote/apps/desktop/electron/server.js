// 嵌入式 HTTP 服务器:解决两个问题。
//
// 1. apps/web 前端的 fetch 用的是相对路径(`${BASE}api/...`,BASE = "/"),
//    在 Electron 的 file:// 协议下会指向 file:///api/... 直接失败;
//    vite 构建出的 index.html 也引用绝对路径 /assets/...。
//    → 所以桌面壳在 127.0.0.1 上起一个小型静态服务器来喂 web/dist。
// 2. 桌面端要直连中继(默认 http://45.32.49.78,可配置),浏览器页面又受
//    同源策略限制 → 顺手把 /api/* 和 /ws/* 反向代理到配置的中继地址。
//
// 只用 Node 内置模块,零额外依赖。仅绑定 127.0.0.1,不对外网暴露。
"use strict";

const http = require("node:http");
const https = require("node:https");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { URL } = require("node:url");

const MIME = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".webmanifest": "application/manifest+json; charset=utf-8",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".svg": "image/svg+xml",
	".ico": "image/x-icon",
	".txt": "text/plain; charset=utf-8",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".map": "application/json; charset=utf-8",
};

// 逐跳头,不往代理请求里传。
const HOP_BY_HOP = new Set([
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
]);

function pickModule(target) {
	return target.protocol === "https:" ? https : http;
}

function relayRequest(target, req, res) {
	const headers = { ...req.headers, host: target.host };
	for (const name of Object.keys(headers)) {
		if (HOP_BY_HOP.has(name.toLowerCase())) delete headers[name];
	}
	const proxyReq = pickModule(target).request(
		target,
		{ method: req.method, headers },
		(proxyRes) => {
			res.writeHead(proxyRes.statusCode, proxyRes.headers);
			proxyRes.pipe(res);
		},
	);
	proxyReq.on("error", (err) => {
		if (res.headersSent) return res.destroy();
		res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
		res.end(
			JSON.stringify({ error: `无法连接中继 ${target.host}: ${err.message}` }),
		);
	});
	req.pipe(proxyReq);
}

// WebSocket 升级代理(/ws/*):不引 ws 依赖,裸 socket 双向 pipe。
function relayUpgrade(target, req, socket, head, log) {
	const headers = { ...req.headers, host: target.host };
	for (const name of Object.keys(headers)) {
		if (HOP_BY_HOP.has(name.toLowerCase())) delete headers[name];
	}
	headers.connection = "Upgrade";
	headers.upgrade = req.headers.upgrade || "websocket";
	for (const name of Object.keys(req.headers)) {
		if (name.toLowerCase().startsWith("sec-websocket-")) headers[name] = req.headers[name];
	}
	const proxyReq = pickModule(target).request(target, {
		method: req.method,
		headers,
	});
	proxyReq.on("upgrade", (proxyRes, proxySocket, proxyHead) => {
		let out = `HTTP/1.1 ${proxyRes.statusCode} ${proxyRes.statusMessage}\r\n`;
		for (const [name, value] of Object.entries(proxyRes.headers)) {
			out += `${name}: ${value}\r\n`;
		}
		socket.write(`${out}\r\n`);
		proxySocket.write(head);
		proxySocket.pipe(socket);
		socket.pipe(proxySocket);
		const drop = () => {
			socket.destroy();
			proxySocket.destroy();
		};
		socket.on("error", drop);
		proxySocket.on("error", drop);
	});
	proxyReq.on("response", (proxyRes) => {
		// A non-101 upstream response means no upgrade happened; drain and close
		// both sides instead of leaking a half-open socket pair.
		proxyRes.resume();
		socket.destroy();
	});
	proxyReq.on("error", (err) => {
		log(`ws proxy error: ${err.message}`);
		socket.destroy();
	});
	proxyReq.end();
}

function notFound(res) {
	res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
	res.end("Not Found");
}

// web/dist 缺失时展示的兜底页面。
function missingDistPage(res) {
	res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
	res.end(
		`<!doctype html><meta charset="utf-8"><title>SquillaRemote</title>
<body style="background:#0b0d10;color:#e6edf3;font:14px/1.8 system-ui,sans-serif;
display:flex;align-items:center;justify-content:center;height:100vh;margin:0">
<div style="max-width:560px;padding:32px;border:1px solid #21262d;border-radius:12px">
<h1 style="font-size:18px;margin:0 0 8px">未找到前端构建产物</h1>
<p style="color:#9aa4b2;margin:0 0 12px">桌面壳需要 apps/web/dist,请先执行:</p>
<pre style="background:#161b22;padding:12px;border-radius:8px;overflow:auto">npm --prefix apps/web run build</pre>
<p style="color:#9aa4b2;margin:0">构建完成后重启桌面端即可。</p>
</div></body>`,
	);
}

function createServer({ staticRoot, relayUrl, log }) {
	const relayOrigin = new URL(relayUrl);
	let haveIndex = false;
	try {
		haveIndex = fs.existsSync(path.join(staticRoot, "index.html"));
	} catch {}

	const server = http.createServer(async (req, res) => {
		try {
			const pathname = decodeURIComponent(
				new URL(req.url, "http://127.0.0.1").pathname,
			);
			if (pathname === "/api" || pathname.startsWith("/api/")) {
				return relayRequest(new URL(req.url, relayOrigin), req, res);
			}
			if (!haveIndex) return missingDistPage(res);

			let filePath = path.join(staticRoot, pathname);
			filePath = path.normalize(filePath);
			if (!filePath.startsWith(staticRoot)) return notFound(res);

			let stat = await fsp
				.stat(filePath)
				.then((s) => (s.isFile() ? s : null))
				.catch(() => null);

			// SPA 兜底:无扩展名的路径回退到 index.html。
			if (!stat && !path.extname(pathname)) {
				filePath = path.join(staticRoot, "index.html");
				stat = await fsp.stat(filePath).catch(() => null);
			}
			if (!stat) return notFound(res);

			res.writeHead(200, {
				"content-type":
					MIME[path.extname(filePath).toLowerCase()] ??
					"application/octet-stream",
				"content-length": stat.size,
				"cache-control": "no-cache",
			});
			fs.createReadStream(filePath).pipe(res);
		} catch (err) {
			log(`server error: ${err.stack}`);
			if (!res.headersSent) res.destroy();
		}
	});

	server.on("upgrade", (req, socket, head) => {
		const pathname = new URL(req.url, "http://127.0.0.1").pathname;
		if (pathname === "/ws" || pathname.startsWith("/ws/")) {
			relayUpgrade(new URL(req.url, relayOrigin), req, socket, head, log);
		} else {
			socket.destroy();
		}
	});

	return server;
}

// 监听 127.0.0.1 随机端口,返回 { server, port, origin }。
function startEmbeddedServer({ staticRoot, relayUrl, log }) {
	return new Promise((resolve, reject) => {
		const server = createServer({ staticRoot, relayUrl, log });
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const port = server.address().port;
			log(`embedded server on http://127.0.0.1:${port} (relay → ${relayUrl})`);
			resolve({ server, port, origin: `http://127.0.0.1:${port}` });
		});
	});
}

module.exports = { startEmbeddedServer };
