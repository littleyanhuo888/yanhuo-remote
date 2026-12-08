const BASE = import.meta.env.BASE_URL;
const TOKEN_KEY = "sq_token";

export function getToken(): string | null {
	return localStorage.getItem(TOKEN_KEY);
}
export function storeToken(token: string): void {
	localStorage.setItem(TOKEN_KEY, token);
}
export function clearToken(): void {
	localStorage.removeItem(TOKEN_KEY);
}

async function request(
	path: string,
	token?: string,
	init?: RequestInit,
): Promise<unknown> {
	const response = await fetch(`${BASE}api${path}`, {
		...init,
		headers: {
			"content-type": "application/json",
			...(token ? { authorization: `Bearer ${token}` } : {}),
			...init?.headers,
		},
	});
	const body = (await response.json().catch(() => ({}))) as {
		error?: string;
	};
	if (!response.ok) {
		throw new Error(body.error ?? `请求失败 (${response.status})`);
	}
	return body;
}

export async function login(name: string, password: string): Promise<string> {
	const body = (await request("/login", undefined, {
		method: "POST",
		body: JSON.stringify({ name, password }),
	})) as { token: string };
	localStorage.setItem(TOKEN_KEY, body.token);
	return body.token;
}

export interface AgentProfile {
	id: string;
	name: string;
	description?: string;
}

export interface HostRow {
	id: string;
	name: string;
	online: boolean;
	status: "idle" | "busy" | "offline";
	lastSeenAt: number | null;
	agents: AgentProfile[];
}

export async function fetchHosts(
	token: string,
): Promise<{ hosts: HostRow[] }> {
	return (await request("/hosts", token)) as { hosts: HostRow[] };
}

/** 中继是否配置了烟火社区 OAuth —— 决定登录页是否展示该按钮。 */
export async function fetchAuthConfig(): Promise<{ yanhuoOAuth: boolean }> {
	return (await request("/auth-config")) as { yanhuoOAuth: boolean };
}

/** OAuth 回调带回来的一次性 ticket → 本站 JWT。 */
export async function exchangeOAuthTicket(ticket: string): Promise<string> {
	const body = (await request("/oauth/exchange", undefined, {
		method: "POST",
		body: JSON.stringify({ ticket }),
	})) as { token: string };
	localStorage.setItem(TOKEN_KEY, body.token);
	return body.token;
}

/** 跳转烟火社区授权页(整页导航,不经过 fetch)。 */
export function startYanhuoOAuth(redirect = "/"): void {
	location.assign(
		`${BASE}auth/yanhuo/start?redirect=${encodeURIComponent(redirect)}`,
	);
}
