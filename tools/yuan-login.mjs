// 基元(TokenRhythm) OAuth 登录 + 领取托管模型 key 的最小验证脚本。
// 用法: node yuan-login.mjs
// 然后浏览器打开 http://127.0.0.1:3002/login 用基元账号登录。
// 完成后终端会打印 access_token 和 managed model key。
import crypto from "node:crypto";
import http from "node:http";

const PORT = 3002;
const ORIGIN = "https://tokenrhythm.studio";
const CLIENT = "opensquilla-desktop";
const SCOPES =
	"profile.read wallet.read managed_key.read managed_key.obtain session.revoke offline_access";
const REDIRECT = `http://127.0.0.1:${PORT}/oauth/callback`;

const pending = new Map();

function pkce() {
	const verifier = crypto.randomBytes(48).toString("base64url");
	const challenge = crypto
		.createHash("sha256")
		.update(verifier)
		.digest("base64url");
	return { verifier, challenge };
}

async function exchange(code, verifier) {
	const res = await fetch(`${ORIGIN}/api/oauth/token`, {
		method: "POST",
		headers: {
			"content-type": "application/x-www-form-urlencoded",
			"X-TokenRhythm-Device-Name": "YanhuoRemote",
			"X-TokenRhythm-Device-OS": "Windows",
		},
		body: new URLSearchParams({
			client_id: CLIENT,
			grant_type: "authorization_code",
			code,
			redirect_uri: REDIRECT,
			code_verifier: verifier,
		}).toString(),
	});
	const text = await res.text();
	if (!res.ok) throw new Error(`token exchange ${res.status}: ${text}`);
	return JSON.parse(text);
}

async function getKey(accessToken) {
	const res = await fetch(
		`${ORIGIN}/api/v1/integrations/opensquilla/managed-key/credential`,
		{ method: "POST", headers: { authorization: `Bearer ${accessToken}` } },
	);
	const text = await res.text();
	if (!res.ok) throw new Error(`managed-key ${res.status}: ${text}`);
	return JSON.parse(text);
}

const server = http.createServer(async (req, res) => {
	const url = new URL(req.url, `http://127.0.0.1:${PORT}`);

	if (url.pathname === "/login") {
		const state = crypto.randomBytes(32).toString("base64url");
		const installation = crypto.randomUUID();
		const { verifier, challenge } = pkce();
		pending.set(state, verifier);
		const target = new URL("/api/oauth/authorize", ORIGIN);
		target.search = new URLSearchParams({
			response_type: "code",
			client_id: CLIENT,
			redirect_uri: REDIRECT,
			state,
			code_challenge: challenge,
			code_challenge_method: "S256",
			scope: SCOPES,
			installation_id: installation,
		}).toString();
		res.writeHead(302, { location: target.toString() });
		res.end();
		return;
	}

	if (url.pathname === "/oauth/callback") {
		const code = url.searchParams.get("code");
		const state = url.searchParams.get("state");
		const error = url.searchParams.get("error");
		res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		if (error || !code || !state || !pending.has(state)) {
			res.end(`<h2>登录失败</h2><pre>${error ?? "invalid state/code"}</pre>`);
			return;
		}
		const verifier = pending.get(state);
		pending.delete(state);
		try {
			const tokens = await exchange(code, verifier);
			console.log("\n=== TOKENS ===");
			console.log(JSON.stringify(tokens, null, 2));
			const key = await getKey(tokens.access_token);
			console.log("\n=== MANAGED KEY RESPONSE ===");
			console.log(JSON.stringify(key, null, 2));
			res.end(
				"<h2>登录成功</h2><p>已领取托管 key,请回到终端查看输出,可以关闭此页面。</p>",
			);
			setTimeout(() => server.close(() => process.exit(0)), 1500);
		} catch (e) {
			console.error("\n=== ERROR ===", e.message);
			res.end(`<h2>失败</h2><pre>${e.message}</pre>`);
		}
		return;
	}

	res.writeHead(404);
	res.end("not found");
});

server.listen(PORT, "127.0.0.1", () => {
	console.log(`打开浏览器访问: http://127.0.0.1:${PORT}/login`);
});
