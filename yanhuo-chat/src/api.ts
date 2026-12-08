// 后端 API 客户端。
// 经 relay 访问时页面在 /hosts/<hostId>/ 下,所有请求要带上这个前缀;
// 直连本机时前缀为空。鉴权靠服务端下发的 HttpOnly cookie。
export const PREFIX = (() => {
	const match = /^(\/hosts\/[^/]+)/.exec(location.pathname);
	return match ? match[1] : "";
})();

const API = `${PREFIX}/api`;

export const ICON = `${PREFIX}/icons/icon-192.png`;

export interface SessionRow {
	id: string;
	title: string;
	model: string | null;
	updated_at: number;
}

export interface MessageRow {
	role: "user" | "assistant";
	content: string;
}

export interface ModelRow {
	/** 命名空间 id(provider::model),发给后端 */
	id: string;
	/** 展示名 */
	model: string;
	provider: string;
	providerLabel: string;
	context: number | null;
}

export interface ProviderGroup {
	id: string;
	label: string;
	models: ModelRow[];
}

export interface ProviderRow {
	id: string;
	label: string;
	defaultModel: string;
	hasKey: boolean;
}

export interface UsageBucket {
	prompt: number;
	completion: number;
	total: number;
	requests: number;
}

export interface UsageDay extends UsageBucket {
	date: string;
}

export interface UsageModel extends UsageBucket {
	model: string;
}

export interface UsageSummary {
	today: UsageBucket;
	month: UsageBucket;
	days: UsageDay[];
	models: UsageModel[];
	sessions: number;
}

export interface Health {
	ok: boolean;
	version: string;
	host: { name: string; platform: string; online: boolean };
	providers: number;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
	const response = await fetch(`${API}${path}`, init);
	const body = (await response.json().catch(() => ({}))) as {
		error?: string;
	};
	if (!response.ok) {
		throw new Error(body.error ?? `请求失败 (${response.status})`);
	}
	return body as T;
}

export const api = {
	health: () => request<Health>("/health"),
	config: () =>
		request<{ providers: ProviderRow[]; defaultProvider: string | null }>(
			"/config",
		),
	models: () =>
		request<{ providers: ProviderGroup[]; models: ModelRow[] }>("/models"),
	sessions: () => request<{ sessions: SessionRow[] }>("/sessions"),
	createSession: (model: string) =>
		request<{ id: string; title: string }>("/sessions", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ model }),
		}),
	deleteSession: (id: string) =>
		fetch(`${API}/sessions/${id}`, { method: "DELETE" }),
	messages: (id: string) =>
		request<{ messages: MessageRow[] }>(`/sessions/${id}/messages`),
	usage: () => request<UsageSummary>("/usage"),
	chatUrl: `${API}/chat`,
};
