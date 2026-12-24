#!/usr/bin/env node
// YanhuoRemote host —— 反向隧道客户端。
// 主动连 relay 的 /v2/control,收到 stream:dial 就回拨 /v2/dial,
// 把本机 yanhuo-chat(默认 127.0.0.1:3101)的 HTTP/SSE 原样转发给手机。
//
// 配置:~/.yanhuo/remote.json
//   { "relayUrl": "https://relay.example.com", "hostId": "local:pc",
//     "secret": "<与 controld 的 YH_CHAT_RELAY_SECRET 相同>", "localPort": 3101 }
// 运行:node host.mjs        (--no-spawn 可禁止自动拉起本地服务)

import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH =
	process.env.YANHUO_REMOTE_CONFIG ?? path.join(os.homedir(), ".yanhuo", "remote.json");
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
const DEBUG = Boolean(process.env.YANHUO_DEBUG) || process.argv.includes("--verbose");
const PING_MS = 25_000;
const RECONNECT_MS = 3_000;
const STALE_HOST_RETRY_MS = 60_000;

function loadConfig() {
	const file = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
	const relayUrl = (file.relayUrl ?? "").replace(/\/$/, "");
	const hostId = file.hostId ?? "";
	const secret = process.env.YH_CHAT_RELAY_SECRET ?? process.env.RELAY_SECRET ?? file.secret ?? "";
	const localPort = Number(file.localPort ?? 3101);
	if (!relayUrl || !hostId || !secret) {
		throw new Error(
			`配置不完整:${CONFIG_PATH}\n需要 relayUrl / hostId / secret(或环境变量 YH_CHAT_RELAY_SECRET)`,
		);
	}
	if (!hostId.startsWith("local:") || hostId.length <= "local:".length || Buffer.byteLength(secret) < 32) {
		throw new Error("controld 需要 local:<主机名> 格式的 hostId 和至少 32 字节的密钥");
	}
	const wsBase = relayUrl.replace(/^http/, "ws");
	return {
		relayUrl,
		wsBase,
		hostId,
		secret,
		localPort,
		clientToken: mint(secret, hostId, "client"),
	};
}

function b64url(input) {
	return Buffer.from(input)
		.toString("base64")
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

function mint(secret, hostId, role) {
	const exp = Math.floor(Date.now() / 1000) + 30 * 24 * 3600;
	const payload = b64url(JSON.stringify({ host: hostId, role, exp }));
	const sig = b64url(
		crypto.createHmac("sha256", secret).update(payload).digest(),
	);
	return `v1.${payload}.${sig}`;
}

function initConfig() {
	const arg = (name) => {
		const i = process.argv.indexOf(name);
		return i >= 0 ? process.argv[i + 1] : undefined;
	};
	const relayUrl = (arg("--relay") ?? "http://127.0.0.1:4881").replace(/\/+$/, "");
	const hostId =
		arg("--host") ??
		`local:${os.hostname().toLowerCase().replace(/[^a-z0-9-]/g, "")}`;
	if (!hostId.startsWith("local:") || hostId.length <= "local:".length) throw new Error("--host 需要 local:<主机名> 格式");
	const secret = crypto.randomBytes(32).toString("base64url");
	const body = { relayUrl, hostId, secret, localPort: 3101 };
	fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
	fs.writeFileSync(CONFIG_PATH, JSON.stringify(body, null, 2));
	console.log(`已写入 ${CONFIG_PATH}`);
	console.log(`controld 需要 YH_CHAT_RELAY_HOST_ID=${hostId}，将配置文件中的 secret 设为 YH_CHAT_RELAY_SECRET。`);
	console.log(`手机访问: ${relayUrl}/hosts/${encodeURIComponent(hostId)}/?token=${mint(secret, hostId, "client")}`);
}

if (process.argv.includes("--init")) {
	initConfig();
	process.exit(0);
}

const config = loadConfig();

// ---------- 本地服务存活检查 ----------
async function probeLocal() {
	try {
		const res = await fetch(`http://127.0.0.1:${config.localPort}/api/health`, {
			headers: { authorization: `Bearer ${config.clientToken}` },
			signal: AbortSignal.timeout(2500),
		});
		return res.ok;
	} catch {
		return false;
	}
}

let child = null;
async function ensureLocalServer() {
	if (await probeLocal()) return;
	if (process.argv.includes("--no-spawn")) {
		console.warn(`[host] 本地服务未运行(端口 ${config.localPort}),仍继续连 relay`);
		return;
	}
	console.log(`[host] 本地服务未运行,启动 server.mjs`);
	if (child && child.exitCode === null && !child.killed) return;
	child = spawn(process.execPath, [path.join(__dirname, "server.mjs")], {
		cwd: __dirname,
		stdio: "inherit",
		env: {
			...process.env,
			PORT: String(config.localPort),
			YANHUO_CHAT_TOKEN: config.clientToken,
			YANHUO_CHAT_SECRET: config.secret,
			YANHUO_CHAT_HOST_ID: config.hostId,
		},
	});
	child.on("exit", (code) => {
		console.log(`[host] server.mjs 退出(${code}),3s 后重连时再拉起`);
		child = null;
	});
	for (let i = 0; i < 20; i++) {
		await new Promise((r) => setTimeout(r, 250));
		if (await probeLocal()) return;
	}
}

// ---------- 单次 HTTP 代理 ----------
function handleHttp(dial, frame) {
	dial.__body = [];
	const upstream = http.request(
		{
			host: "127.0.0.1",
			port: config.localPort,
			method: frame.method,
			path: frame.path,
			headers: localHeaders(frame.headers, frame.method),
		},
		(res) => {
			const headers = {};
			for (const [key, value] of Object.entries(res.headers)) {
				if (value === undefined || HOP_BY_HOP.has(key.toLowerCase())) continue;
				if (key.toLowerCase() === "content-length") continue; // relay 侧按流重算
				headers[key] = Array.isArray(value) ? value.join(", ") : String(value);
			}
			dial.send(
				JSON.stringify({
					type: "http:response",
					status: res.statusCode ?? 502,
					headers,
				}),
			);
			res.on("data", (chunk) => {
				if (dial.readyState === 1) dial.send(chunk);
			});
			if (DEBUG) console.log("[host] response", res.statusCode);
			res.on("end", () => {
				if (dial.readyState === 1) dial.send('{"type":"http:end"}');
			});
			res.on("error", () => {
				try {
					dial.close(1011, "Upstream response error");
				} catch {}
			});
		},
	);
	upstream.setTimeout(10 * 60_000, () => upstream.destroy(new Error("upstream timeout")));
	upstream.on("error", (error) => {
		console.log("[host] upstream error", error.message);
		if (dial.__tooLarge || dial.readyState !== 1) return;
		const body = Buffer.from(JSON.stringify({ error: `host: ${error.message}` }));
		dial.send(
			JSON.stringify({
				type: "http:response",
				status: 502,
				headers: { "content-type": "application/json; charset=utf-8" },
			}),
		);
		dial.send(body);
		dial.send('{"type":"http:end"}');
	});
	dial.__upstream = upstream;
}

function localHeaders(input, method) {
	const headers = {};
	for (const [key, value] of Object.entries(input ?? {})) {
		const lower = key.toLowerCase();
		if (HOP_BY_HOP.has(lower) || lower === "host" || lower === "content-length") {
			continue;
		}
		headers[key] = value;
	}
	headers.host = `127.0.0.1:${config.localPort}`;
	if (method === "GET" || method === "HEAD") delete headers["content-type"];
	return headers;
}

function finishBody(dial) {
	const upstream = dial.__upstream;
	if (dial.__tooLarge) {
		upstream?.destroy();
		if (dial.readyState === 1) {
			dial.send(JSON.stringify({ type: "http:response", status: 413, headers: { "content-type": "application/json; charset=utf-8" } }));
			dial.send(Buffer.from(JSON.stringify({ error: "Payload Too Large" })));
			dial.send('{"type":"http:end"}');
		}
		dial.__upstream = null;
		dial.__body = null;
		return;
	}
	if (!upstream) return;
	const body = Buffer.concat(dial.__body ?? []);
	upstream.end(body);
	dial.__upstream = null;
	dial.__body = null;
}

// ---------- relay 连接 ----------
let stopping = false;

function connect() {
	ensureLocalServer().then(() => {
		const url =
			`${config.wsBase}/v2/control?hostId=${encodeURIComponent(config.hostId)}` +
			`&token=${encodeURIComponent(mint(config.secret, config.hostId, "host"))}`;
		const ws = new WebSocket(url);
		ws.binaryType = "arraybuffer";
		let pingTimer = null;

		ws.addEventListener("open", () => {
			console.log(`[host] 已连上 relay ${config.relayUrl}(${config.hostId})`);
			pingTimer = setInterval(() => {
				if (ws.readyState === WebSocket.OPEN) {
					ws.send(JSON.stringify({ type: "ping" }));
				}
			}, PING_MS);
		});

		ws.addEventListener("message", (event) => {
			const data = event.data;
			if (typeof data !== "string") return;
			let message;
			try {
				message = JSON.parse(data);
			} catch {
				return;
			}
			if (message.type === "stream:dial") {
				openDial(message);
			}
		});

		const retry = (event) => {
			if (pingTimer) clearInterval(pingTimer);
			if (stopping) return;
			if (event.code === 4409) {
				stopping = true;
				console.log("[host] 控制连接已被新实例接管,停止重连");
				return;
			}
			const reconnectMs = event.code === 4408 ? STALE_HOST_RETRY_MS : RECONNECT_MS;
			console.log(`[host] 连接断开(${event.code} ${event.reason}),${reconnectMs / 1000}s 后重连`);
			setTimeout(connect, reconnectMs);
		};
		ws.addEventListener("close", retry);
		ws.addEventListener("error", () => {
			/* close 会跟着来 */
		});
	});
}

function openDial(message) {
	const dial = new WebSocket(
		`${config.wsBase}/v2/dial?ticket=${encodeURIComponent(message.ticket)}`,
	);
	dial.binaryType = "arraybuffer";
	let request = null;

	dial.addEventListener("message", (event) => {
		const data = event.data;
		if (typeof data === "string") {
			let frame;
			try {
				frame = JSON.parse(data);
			} catch {
				return;
			}
			if (frame.type === "http:request") {
				if (DEBUG) console.log("[host] request", frame.method, frame.path);
				request = frame;
				handleHttp(dial, frame);
			} else if (frame.type === "http:end") {
				finishBody(dial);
			}
			return;
		}
		if (!request) return;
		// 二进制帧 = 请求体;请求体通常很小,先攒着,end 时一次写入
		const chunk = Buffer.from(data);
		dial.__bodySize = (dial.__bodySize ?? 0) + chunk.length;
		if (dial.__bodySize > 4 * 1024 * 1024) {
			dial.__tooLarge = true;
			dial.__upstream?.destroy();
			return;
		}
		dial.__body?.push(chunk);
	});

	dial.addEventListener("close", () => {
		dial.__upstream?.destroy();
		dial.__upstream = null;
	});
	dial.addEventListener("error", () => {
		dial.__upstream?.destroy();
		dial.__upstream = null;
	});
}

process.on("SIGINT", () => {
	stopping = true;
	child?.kill();
	process.exit(0);
});

console.log(`[host] 配置:${CONFIG_PATH}`);
if (process.stdout.isTTY || process.argv.includes("--show-token")) {
	console.log(`[host] 手机访问:${config.relayUrl}/hosts/${encodeURIComponent(config.hostId)}/?token=${config.clientToken}`);
} else {
	console.log("[host] 手机访问 URL 已生成;为避免日志泄露完整 token,请用 --show-token 打印或重新执行 --init 查看获取方式");
}
connect();
