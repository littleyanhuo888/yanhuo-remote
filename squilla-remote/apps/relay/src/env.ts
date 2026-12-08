import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const DATA_DIR = path.resolve(process.env.SQ_DATA_DIR ?? "data");
export const STATIC_DIR = process.env.SQ_STATIC_DIR
	? path.resolve(process.env.SQ_STATIC_DIR)
	: null;
export const PORT = Number(process.env.PORT ?? 8787);
export const BIND = process.env.SQ_BIND ?? "127.0.0.1";

// OAuth 回调拼接用的公网地址,如 https://sq.yanhuo888.top
export const PUBLIC_BASE_URL = (
	process.env.SQ_PUBLIC_URL ?? `http://${BIND}:${PORT}`
).replace(/\/$/, "");

// 烟火社区 OAuth 2.0 / OIDC(https://yanhuo888.top)
export const YH_OAUTH = {
	issuer: (process.env.SQ_YH_ISSUER ?? "https://yanhuo888.top").replace(
		/\/$/,
		"",
	),
	clientId: process.env.SQ_YH_CLIENT_ID ?? "",
	clientSecret: process.env.SQ_YH_CLIENT_SECRET ?? "",
};
export const YH_OAUTH_CONFIGURED = Boolean(
	YH_OAUTH.clientId && YH_OAUTH.clientSecret,
);

fs.mkdirSync(DATA_DIR, { recursive: true });

const SECRETS_FILE = path.join(DATA_DIR, "secrets.json");

export interface Secrets {
	jwtSecret: string;
}

// JWT 签名密钥:首启生成一次,之后复用。文件权限 600。
export function loadSecrets(): Secrets {
	try {
		return JSON.parse(fs.readFileSync(SECRETS_FILE, "utf8")) as Secrets;
	} catch {}
	const secrets: Secrets = {
		jwtSecret: crypto.randomBytes(32).toString("hex"),
	};
	fs.writeFileSync(SECRETS_FILE, JSON.stringify(secrets, null, 2), {
		mode: 0o600,
	});
	return secrets;
}
export const secrets = loadSecrets();
