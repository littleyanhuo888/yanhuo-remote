import crypto from "node:crypto";
import { Hono } from "hono";
import { signUserJwt } from "./auth";
import { q } from "./db";
import { PUBLIC_BASE_URL, YH_OAUTH, YH_OAUTH_CONFIGURED } from "./env";

// 烟火社区 OAuth 2.0 授权码 + PKCE(机密客户端)。
// 流程:GET /auth/yanhuo/start → 302 IdP 授权页 → GET /auth/yanhuo/callback
// → 换 token + userinfo → 本地建/找用户 → 一次性 ticket → 前端 exchange 换 JWT。
// 授权码与 PKCE 状态放内存(单进程中继,重启只会中断进行中的登录,重试即可)。

const PENDING_TTL_MS = 10 * 60_000;
const TICKET_TTL_MS = 60_000;

interface PendingLogin {
	verifier: string;
	nonce: string;
	redirect: string;
	/** 桌面端:授权完成后把 ticket 重定向到 127.0.0.1:<port>/oauth/callback。 */
	loopbackPort?: number;
	createdAt: number;
}
interface LoginTicket {
	userId: string;
	name: string;
	createdAt: number;
}

const pending = new Map<string, PendingLogin>();
const tickets = new Map<string, LoginTicket>();

setInterval(() => {
	const now = Date.now();
	for (const [key, value] of pending) {
		if (now - value.createdAt > PENDING_TTL_MS) pending.delete(key);
	}
	for (const [key, value] of tickets) {
		if (now - value.createdAt > TICKET_TTL_MS) tickets.delete(key);
	}
}, 60_000).unref?.();

// 只允许站内相对路径,防开放重定向
function safeRedirect(value: string | undefined): string {
	if (!value || !value.startsWith("/") || value.startsWith("//")) return "/";
	return value;
}

function appendQuery(base: string, key: string, value: string): string {
	const url = new URL(base, PUBLIC_BASE_URL);
	url.searchParams.set(key, value);
	return url.pathname + url.search + url.hash;
}

function fail(error: string): string {
	return `${appendQuery("/", "oauth_error", error)}`;
}

const TOKEN_ENDPOINT = `${YH_OAUTH.issuer}/api/oauth/token`;
const USERINFO_ENDPOINT = `${YH_OAUTH.issuer}/api/oauth/userinfo`;
const CALLBACK_PATH = "/auth/yanhuo/callback";

export const oauth = new Hono();

// 前端用来决定是否展示「烟火社区登录」按钮
oauth.get("/api/auth-config", (c) =>
	c.json({ yanhuoOAuth: YH_OAUTH_CONFIGURED }),
);

oauth.get("/auth/yanhuo/start", (c) => {
	if (!YH_OAUTH_CONFIGURED) return c.redirect(fail("oauth_not_configured"));
	const redirect = safeRedirect(c.req.query("redirect"));
	// 桌面端 loopback 回调(仅接受高位端口)
	let loopbackPort: number | undefined;
	const loopbackRaw = c.req.query("loopback");
	if (loopbackRaw) {
		const port = Number(loopbackRaw);
		if (!Number.isInteger(port) || port < 1024 || port > 65535) {
			return c.redirect(fail("invalid_loopback"));
		}
		loopbackPort = port;
	}
	const verifier = crypto.randomBytes(48).toString("base64url");
	const challenge = crypto
		.createHash("sha256")
		.update(verifier)
		.digest("base64url");
	const state = crypto.randomBytes(16).toString("hex");
	const nonce = crypto.randomBytes(16).toString("hex");
	pending.set(state, {
		verifier,
		nonce,
		redirect,
		loopbackPort,
		createdAt: Date.now(),
	});

	const url = new URL("/oauth/authorize", YH_OAUTH.issuer);
	url.searchParams.set("client_id", YH_OAUTH.clientId);
	url.searchParams.set("redirect_uri", `${PUBLIC_BASE_URL}${CALLBACK_PATH}`);
	url.searchParams.set("response_type", "code");
	url.searchParams.set("scope", "openid profile email");
	url.searchParams.set("state", state);
	url.searchParams.set("nonce", nonce);
	url.searchParams.set("code_challenge", challenge);
	url.searchParams.set("code_challenge_method", "S256");
	return c.redirect(url.toString());
});

oauth.get(CALLBACK_PATH, async (c) => {
	const state = c.req.query("state");
	const code = c.req.query("code");
	const error = c.req.query("error");
	const entry = state ? pending.get(state) : undefined;
	if (state) pending.delete(state);
	if (error) return c.redirect(fail(error));
	if (!entry || !code) return c.redirect(fail("invalid_state"));

	try {
		const body = new URLSearchParams({
			grant_type: "authorization_code",
			code,
			redirect_uri: `${PUBLIC_BASE_URL}${CALLBACK_PATH}`,
			client_id: YH_OAUTH.clientId,
			client_secret: YH_OAUTH.clientSecret,
			code_verifier: entry.verifier,
		});
		const tokenRes = await fetch(TOKEN_ENDPOINT, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body,
			signal: AbortSignal.timeout(15_000),
		});
		if (!tokenRes.ok) return c.redirect(fail("token_failed"));
		const tokens = (await tokenRes.json()) as { access_token?: string };
		if (!tokens.access_token) return c.redirect(fail("token_failed"));

		const userRes = await fetch(USERINFO_ENDPOINT, {
			headers: { authorization: `Bearer ${tokens.access_token}` },
			signal: AbortSignal.timeout(15_000),
		});
		if (!userRes.ok) return c.redirect(fail("userinfo_failed"));
		const profile = (await userRes.json()) as {
			sub?: string;
			preferred_username?: string;
			name?: string;
		};
		if (!profile.sub) return c.redirect(fail("userinfo_failed"));

		const user = ensureOAuthUser(
			profile.sub,
			profile.preferred_username ?? profile.name ?? "user",
		);
		const ticket = crypto.randomBytes(24).toString("hex");
		tickets.set(ticket, { ...user, createdAt: Date.now() });
		if (entry.loopbackPort) {
			return c.redirect(
				`http://127.0.0.1:${entry.loopbackPort}/oauth/callback?oauth_ticket=${encodeURIComponent(ticket)}`,
			);
		}
		return c.redirect(appendQuery(entry.redirect, "oauth_ticket", ticket));
	} catch {
		return c.redirect(fail("oauth_unreachable"));
	}
});

// 一次性 ticket 换本站 JWT
oauth.post("/api/oauth/exchange", async (c) => {
	const body = (await c.req.json().catch(() => null)) as {
		ticket?: string;
	} | null;
	const ticket = body?.ticket;
	if (!ticket) return c.json({ error: "缺少 ticket" }, 400);
	const entry = tickets.get(ticket);
	tickets.delete(ticket);
	if (!entry || Date.now() - entry.createdAt > TICKET_TTL_MS) {
		return c.json({ error: "ticket 无效或已过期,请重新登录" }, 401);
	}
	const token = await signUserJwt({ id: entry.userId, name: entry.name });
	return c.json({ token, name: entry.name });
});

// 以 OAuth sub 为稳定 ID 建/找本地用户;昵称冲突时加后缀。
function ensureOAuthUser(
	sub: string,
	preferredName: string,
): { userId: string; name: string } {
	const userId = `yh:${sub}`;
	const existing = q.getUserById.get(userId) as
		| { id: string; name: string }
		| undefined;
	if (existing) return { userId, name: existing.name };

	const base = preferredName.trim().slice(0, 32) || "user";
	const candidates = [base, `${base}_${sub.slice(0, 4)}`, userId];
	for (const name of candidates) {
		try {
			q.insertUser.run(userId, name, "", Date.now());
			return { userId, name };
		} catch {
			// UNIQUE 冲突,换下一个候选
		}
	}
	// 理论上到不了这里;兜底返回,下次登录重新尝试
	return { userId, name: base };
}
