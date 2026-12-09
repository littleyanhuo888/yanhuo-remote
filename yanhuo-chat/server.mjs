// 烟火Remote 对话端 —— 单进程后端。
//   GET  /api/config          当前 provider/模型信息
//   GET  /api/models          provider 的模型列表
//   GET  /api/sessions        会话列表
//   POST /api/sessions        新建会话 {title?}
//   DELETE /api/sessions/:id  删除会话
//   GET  /api/sessions/:id/messages
//   POST /api/chat            SSE 流式对话 {sessionId, model, messages}
//   静态托管 dist/
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 3101);
const BIND = process.env.BIND ?? "127.0.0.1";
const STATIC_DIR = path.join(__dirname, "dist");
const DATA_DIR = process.env.DATA_DIR ?? path.join(__dirname, "data");
fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------- provider 注册表 ----------
// 优先级:~/.yanhuo/providers.json(多 provider)> ~/.yanhuo/llm.json(单 provider,兼容旧配置)
// 模型 id 用 "<providerId>::<model>" 命名空间,后面接别家只加一条配置。
function homeDir() {
	const home = process.env.USERPROFILE ?? process.env.HOME ?? "";
	return path.join(home, ".yanhuo");
}

function readJsonFile(file) {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return null;
	}
}

function loadProviders() {
	const dir = homeDir();
	let registry = null;
	if (process.env.YANHUO_PROVIDERS) {
		try {
			registry = JSON.parse(process.env.YANHUO_PROVIDERS);
		} catch {}
	}
	registry ??= readJsonFile(path.join(dir, "providers.json"));
	const list = [];
	for (const item of registry?.providers ?? []) {
		if (!item?.id || !item?.baseUrl) continue;
		list.push({
			id: String(item.id),
			label: item.label ?? String(item.id),
			type: item.type ?? "openai",
			baseUrl: String(item.baseUrl).replace(/\/$/, ""),
			apiKey: item.apiKey ?? "",
			defaultModel: item.defaultModel ?? item.models?.[0] ?? "",
			models: Array.isArray(item.models) ? item.models : null,
		});
	}
	if (list.length === 0) {
		const legacy = readJsonFile(path.join(dir, "llm.json")) ?? {};
		list.push({
			id: "jiyuan",
			label: legacy.label ?? "基元律动",
			type: "openai",
			baseUrl: (
				process.env.LLM_BASE_URL ??
				legacy.baseUrl ??
				"https://tokenrhythm.studio/v1"
			).replace(/\/$/, ""),
			apiKey: process.env.LLM_API_KEY ?? legacy.apiKey ?? "",
			defaultModel:
				process.env.LLM_MODEL ?? legacy.model ?? "deepseek-v4-flash-0731",
			models: null,
		});
	}
	return list;
}

const PROVIDERS = loadProviders();
const PROVIDER_BY_ID = new Map(PROVIDERS.map((p) => [p.id, p]));
const DEFAULT_PROVIDER = PROVIDERS[0];

/** "jiyuan::glm-5.1" → {provider, model};不带前缀则走默认 provider。 */
function resolveModel(id) {
	if (typeof id === "string" && id.includes("::")) {
		const idx = id.indexOf("::");
		const provider = PROVIDER_BY_ID.get(id.slice(0, idx));
		if (provider) return { provider, model: id.slice(idx + 2) };
	}
	return {
		provider: DEFAULT_PROVIDER,
		model: typeof id === "string" && id ? id : (DEFAULT_PROVIDER?.defaultModel ?? ""),
	};
}

/** 旧数据/旧客户端可能只存裸模型名,补上默认 provider 前缀。 */
function normalizeModelId(id) {
	if (!id || typeof id !== "string") return id ?? null;
	return id.includes("::") ? id : `${DEFAULT_PROVIDER.id}::${id}`;
}

// 模型列表缓存(5 分钟),provider 挂掉时退回配置里的静态列表
const MODEL_CACHE_TTL = 5 * 60_000;
const modelCache = new Map();

async function listProviderModels(provider) {
	const cached = modelCache.get(provider.id);
	if (cached && Date.now() - cached.at < MODEL_CACHE_TTL) return cached.models;
	let models = null;
	try {
		const res = await fetch(`${provider.baseUrl}/models`, {
			headers: provider.apiKey
				? { authorization: `Bearer ${provider.apiKey}` }
				: {},
			signal: AbortSignal.timeout(12_000),
		});
		if (res.ok) {
			const body = await res.json();
			if (Array.isArray(body.data)) {
				models = body.data.map((m) => ({
					id: m.id,
					context: m.context_length ?? null,
				}));
			}
		}
	} catch {}
	if (!models) {
		models = (provider.models ?? (provider.defaultModel ? [provider.defaultModel] : []))
			.map((m) => (typeof m === "string" ? { id: m, context: null } : m));
	}
	modelCache.set(provider.id, { at: Date.now(), models });
	return models;
}

// ---------- SQLite ----------
const db = new DatabaseSync(path.join(DATA_DIR, "chat.db"));
db.exec(`
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  model TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT,
  model TEXT,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  model TEXT,
  created_at INTEGER NOT NULL
);
`);

const json = (res, status, body) => {
	res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
	res.end(JSON.stringify(body));
};
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const readBody = (req) =>
	new Promise((resolve, reject) => {
		let data = "";
		let size = 0;
		let tooLarge = false;
		req.on("data", (c) => {
			size += c.length;
			if (size > MAX_BODY_BYTES) {
				tooLarge = true;
				data = "";
				// Drain the rest of the upload without retaining it, so the
				// socket stays alive long enough to return a real 413 response.
				req.resume();
				reject(Object.assign(new Error("Payload Too Large"), { statusCode: 413 }));
				return;
			}
			data += c;
		});
		req.on("end", () => {
			if (tooLarge) return;
			try {
				resolve(data ? JSON.parse(data) : {});
			} catch (e) {
				reject(e);
			}
		});
		req.on("error", reject);
	});

// ---------- 可选访问鉴权 ----------
// 本机直接运行时默认兼容无 token;host.mjs 拉起或设置 YANHUO_CHAT_TOKEN 后,
// 除 /api/health 外的 API 都必须带合法 Bearer/cookie token。host.mjs 每次
// 启动都会重新 mint 带 exp 的 clientToken,因此 server 优先按 secret+hostId
// 验签,而不是把 token 字符串固定全等比较;手动配置的固定 token 仍兼容。
const ACCESS_TOKEN = process.env.YANHUO_CHAT_TOKEN ?? "";
const TOKEN_SECRET = process.env.YANHUO_CHAT_SECRET ?? "";
const TOKEN_HOST_ID = process.env.YANHUO_CHAT_HOST_ID ?? "";
const HMAC_AUTH_ENABLED = Boolean(TOKEN_SECRET && TOKEN_HOST_ID);

function readCookie(req, name) {
	for (const part of String(req.headers.cookie ?? "").split(/;\s*/)) {
		const idx = part.indexOf("=");
		if (part.slice(0, idx) === name) return decodeURIComponent(part.slice(idx + 1));
	}
	return "";
}

function base64urlDecode(input) {
	return Buffer.from(String(input).replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

function constantTimeEqualString(a, b) {
	const left = Buffer.from(String(a));
	const right = Buffer.from(String(b));
	// Hash both sides so even the length comparison does not become a cheap oracle.
	const leftHash = crypto.createHash("sha256").update(left).digest();
	const rightHash = crypto.createHash("sha256").update(right).digest();
	const sameLength = left.length === right.length;
	const sameBytes = crypto.timingSafeEqual(leftHash, rightHash);
	return sameLength && sameBytes;
}

function validSignedClientToken(token) {
	if (!HMAC_AUTH_ENABLED) return false;
	const parts = String(token).split(".");
	if (parts.length !== 3 || parts[0] !== "v1") return false;
	const [version, payload, signature] = parts;
	void version;
	const expected = crypto.createHmac("sha256", TOKEN_SECRET).update(payload).digest();
	const actual = base64urlDecode(signature);
	if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return false;
	try {
		const body = JSON.parse(base64urlDecode(payload).toString("utf8"));
		return body.role === "client" && body.host === TOKEN_HOST_ID && Number(body.exp) * 1000 > Date.now();
	} catch {
		return false;
	}
}

function tokenValueAllowed(token) {
	if (!token) return false;
	if (validSignedClientToken(token)) return true;
	// In host-managed mode a v1 token must stand or fall by its signature,
	// role, host binding and expiry. In particular, the exact token copied into
	// ACCESS_TOKEN at spawn time must not become a permanent expiry bypass.
	if (HMAC_AUTH_ENABLED && String(token).startsWith("v1.")) return false;
	return Boolean(ACCESS_TOKEN) && constantTimeEqualString(token, ACCESS_TOKEN);
}

function tokenAllowed(req) {
	if (!ACCESS_TOKEN && !HMAC_AUTH_ENABLED) return true;
	const bearer = String(req.headers.authorization ?? "");
	const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : readCookie(req, "yh_token");
	return tokenValueAllowed(token);
}

// ---------- API ----------
async function handleApi(req, res, url) {
	const p = url.pathname;

	// host.mjs uses this lightweight endpoint to avoid spawning a duplicate
	// server while an old local instance is busy; keep it available for probing.
	if (p === "/api/health") {
		return json(res, 200, {
			ok: true,
			version: "0.2.0",
			host: { name: os.hostname(), platform: process.platform, online: true },
			providers: PROVIDERS.length,
		});
	}

	if (!tokenAllowed(req)) {
		return json(res, 401, { error: "missing or invalid access token" });
	}

	if (p === "/api/config") {
		return json(res, 200, {
			providers: PROVIDERS.map((item) => ({
				id: item.id,
				label: item.label,
				defaultModel: item.defaultModel,
				hasKey: Boolean(item.apiKey),
			})),
			defaultProvider: DEFAULT_PROVIDER?.id ?? null,
		});
	}

	if (p === "/api/models") {
		try {
			const groups = await Promise.all(
				PROVIDERS.map(async (provider) => {
					const models = await listProviderModels(provider);
					return {
						id: provider.id,
						label: provider.label,
						models: models.map((m) => ({
							// 对外统一用命名空间 id,UI 只展示 raw 名
							id: `${provider.id}::${m.id}`,
							model: m.id,
							provider: provider.id,
							providerLabel: provider.label,
							context: m.context ?? null,
						})),
					};
				}),
			);
			return json(res, 200, {
				providers: groups,
				models: groups.flatMap((g) => g.models),
			});
		} catch (e) {
			return json(res, 502, { error: String(e.message ?? e) });
		}
	}

	if (p === "/api/usage" && req.method === "GET") {
		const rows = db
			.prepare(
				"select model, prompt_tokens, completion_tokens, total_tokens, created_at from usage order by id desc limit 5000",
			)
			.all();
		const dayKey = (ms) => {
			const d = new Date(ms);
			const pad = (n) => String(n).padStart(2, "0");
			return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
		};
		const empty = () => ({ prompt: 0, completion: 0, total: 0, requests: 0 });
		const add = (acc, row) => {
			acc.prompt += row.prompt_tokens;
			acc.completion += row.completion_tokens;
			acc.total += row.total_tokens;
			acc.requests += 1;
		};
		const todayKey = dayKey(Date.now());
		const monthKey = todayKey.slice(0, 7);
		const today = empty();
		const month = empty();
		const byDay = new Map();
		const byModel = new Map();
		for (let i = 13; i >= 0; i--) {
			const key = dayKey(Date.now() - i * 86_400_000);
			byDay.set(key, { date: key, ...empty() });
		}
		for (const row of rows) {
			const key = dayKey(row.created_at);
			if (key === todayKey) add(today, row);
			if (key.startsWith(monthKey)) add(month, row);
			const day = byDay.get(key);
			if (day) add(day, row);
			const modelKey = row.model ?? "未知";
			const m = byModel.get(modelKey) ?? { model: modelKey, ...empty() };
			add(m, row);
			byModel.set(modelKey, m);
		}
		const sessionCount =
			db.prepare("select count(*) as n from sessions").get()?.n ?? 0;
		return json(res, 200, {
			today,
			month,
			days: [...byDay.values()],
			models: [...byModel.values()].sort((a, b) => b.total - a.total),
			sessions: sessionCount,
		});
	}

	if (p === "/api/sessions" && req.method === "GET") {
		const rows = db
			.prepare(
				"select id, title, model, updated_at from sessions order by updated_at desc",
			)
			.all()
			.map((row) => ({ ...row, model: normalizeModelId(row.model) }));
		return json(res, 200, { sessions: rows });
	}

	if (p === "/api/sessions" && req.method === "POST") {
		const body = await readBody(req);
		const id = crypto.randomUUID();
		const now = Date.now();
		const title = (body.title || "新对话").slice(0, 80);
		db.prepare(
			"insert into sessions (id, title, model, created_at, updated_at) values (?,?,?,?,?)",
		).run(id, title, body.model ?? DEFAULT_PROVIDER?.defaultModel ?? null, now, now);
		return json(res, 200, { id, title, model: body.model ?? DEFAULT_PROVIDER?.defaultModel ?? null });
	}

	if (p.startsWith("/api/sessions/") && req.method === "DELETE") {
		const id = p.split("/")[3];
		db.prepare("delete from sessions where id = ?").run(id);
		db.prepare("delete from messages where session_id = ?").run(id);
		return json(res, 200, { ok: true });
	}

	if (p.startsWith("/api/sessions/") && p.endsWith("/messages") && req.method === "GET") {
		const id = p.split("/")[3];
		const rows = db
			.prepare(
				"select role, content, model, created_at from messages where session_id = ? order by id",
			)
			.all(id);
		return json(res, 200, { messages: rows });
	}

	if (p === "/api/chat" && req.method === "POST") {
		return handleChat(req, res);
	}

	return json(res, 404, { error: "not found" });
}

// ---------- SSE 流式对话 ----------
async function handleChat(req, res) {
	const body = await readBody(req);
	const { sessionId, model, messages } = body;
	if (!Array.isArray(messages) || messages.length === 0) {
		return json(res, 400, { error: "messages required" });
	}
	res.writeHead(200, {
		"content-type": "text/event-stream; charset=utf-8",
		"cache-control": "no-cache",
		connection: "keep-alive",
		"x-accel-buffering": "no",
	});
	const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

	// 保存用户最后一条消息
	const lastUser = [...messages].reverse().find((m) => m.role === "user");
	if (sessionId && lastUser) {
		db.prepare(
			"insert into messages (session_id, role, content, model, created_at) values (?,?,?,?,?)",
		).run(sessionId, "user", lastUser.content, model ?? null, Date.now());
		db.prepare("update sessions set updated_at = ?, model = coalesce(?, model), title = case when title = '新对话' then substr(?, 1, 40) else title end where id = ?").run(
			Date.now(),
			model ?? null,
			lastUser.content.replace(/\s+/g, " "),
			sessionId,
		);
	}

	let assistantText = "";
	try {
		const target = resolveModel(model);
		const abort = new AbortController();
		const timeout = setTimeout(() => abort.abort(), 300000);
		req.socket.on("close", () => abort.abort());
		res.on("close", () => abort.abort());
		const payloadFor = (includeUsage) => JSON.stringify({
			model: target.model,
			messages,
			stream: true,
			...(includeUsage ? { stream_options: { include_usage: true } } : {}),
		});
		const requestUpstream = (includeUsage) => fetch(`${target.provider.baseUrl}/chat/completions`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${target.provider.apiKey}`,
				"content-type": "application/json",
				accept: "text/event-stream",
			},
			body: payloadFor(includeUsage),
			signal: abort.signal,
		});
		let upstream = await requestUpstream(true);
		if (upstream.status === 400) {
			// Some compatible-but-nonstandard upstreams reject stream_options.
			await upstream.text().catch(() => "");
			upstream = await requestUpstream(false);
		}
		res.on("close", () => clearTimeout(timeout));
		if (!upstream.ok || !upstream.body) {
			const detail = await upstream.text().catch(() => "");
			send("error", { message: `LLM ${upstream.status}: ${detail.slice(0, 500)}` });
			return res.end();
		}
		const reader = upstream.body.getReader();
		const decoder = new TextDecoder();
		let buffer = "";
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const raw of lines) {
				const line = raw.trim();
				if (!line.startsWith("data:")) continue;
				const data = line.slice(5).trim();
				if (data === "[DONE]") continue;
				let chunk;
				try {
					chunk = JSON.parse(data);
				} catch {
					continue;
				}
				const delta = chunk?.choices?.[0]?.delta;
				if (typeof delta?.content === "string" && delta.content) {
					assistantText += delta.content;
					send("delta", { text: delta.content });
				}
				if (typeof delta?.reasoning_content === "string" && delta.reasoning_content) {
					send("reasoning", { text: delta.reasoning_content });
				}
				if (chunk?.usage) {
					send("usage", chunk.usage);
					try {
						db.prepare(
							"insert into usage (session_id, model, prompt_tokens, completion_tokens, total_tokens, created_at) values (?,?,?,?,?,?)",
						).run(
							sessionId ?? null,
							model ?? null,
							chunk.usage.prompt_tokens ?? 0,
							chunk.usage.completion_tokens ?? 0,
							chunk.usage.total_tokens ?? 0,
							Date.now(),
						);
					} catch {}
				}
			}
		}
		if (sessionId && assistantText) {
			db.prepare(
				"insert into messages (session_id, role, content, model, created_at) values (?,?,?,?,?)",
			).run(sessionId, "assistant", assistantText, model ?? null, Date.now());
		}
		send("done", { text: assistantText });
	} catch (e) {
		send("error", { message: String(e?.message ?? e) });
	}
	res.end();
}

// ---------- 静态文件 ----------
function serveStatic(req, res, url) {
	let file = path.join(STATIC_DIR, decodeURIComponent(url.pathname));
	if (!file.startsWith(STATIC_DIR)) {
		res.writeHead(403);
		return res.end();
	}
	try {
		if (!fs.statSync(file).isFile()) throw new Error("not a file");
	} catch {
		file = path.join(STATIC_DIR, "index.html");
	}
	if (!fs.existsSync(file)) {
		res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
		return res.end("前端未构建: 先运行 npm run build");
	}
	const ext = path.extname(file);
	const mime =
		{
			".html": "text/html; charset=utf-8",
			".js": "text/javascript",
			".css": "text/css",
			".png": "image/png",
			".svg": "image/svg+xml",
			".webmanifest": "application/manifest+json",
			".json": "application/json",
			".woff2": "font/woff2",
			".ico": "image/x-icon",
		}[ext] ?? "application/octet-stream";
	res.writeHead(200, {
		"content-type": mime,
		"cache-control": ext === ".html" ? "no-cache" : "public, max-age=604800",
	});
	fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
	const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
	try {
		// 手机首次带 ?token 进入:落成 HttpOnly cookie,后续静态资源/接口自动带上
		const queryToken = url.searchParams.get("token");
		if (queryToken && ((!ACCESS_TOKEN && !HMAC_AUTH_ENABLED) || tokenValueAllowed(queryToken))) {
			res.setHeader(
				"set-cookie",
				`yh_token=${encodeURIComponent(queryToken)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${req.headers["x-forwarded-proto"] === "https" ? "; Secure" : ""}`,
			);
		}
		if (url.pathname.startsWith("/api/")) return await handleApi(req, res, url);
		return serveStatic(req, res, url);
	} catch (e) {
		json(res, e?.statusCode ?? 500, { error: String(e?.message ?? e) });
	}
});

server.listen(PORT, BIND, () => {
	console.log(
		`[yanhuo-chat] http://${BIND}:${PORT} (providers=${PROVIDERS.map((p) => `${p.id}${p.apiKey ? "" : "(no-key)"}`).join(",")})`,
	);
});
