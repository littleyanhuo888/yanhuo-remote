// SquillaRemote 控制通道协议:host-agent 与 relay 之间的 WebSocket 消息。
// M0:hello / welcome / ping / pong / host.status;M1 追加 chat.* 与 cost.report。

export interface AgentProfile {
	id: string;
	name: string;
	description?: string;
}

/** host → relay,连接建立后的第一条消息。 */
export interface HostHello {
	type: "hello";
	name: string;
	version: string;
	agents: AgentProfile[];
}

/** relay → host,对 hello 的确认(告知服务端分配的 hostId)。 */
export interface RelayWelcome {
	type: "welcome";
	hostId: string;
}

export interface ControlPing {
	type: "ping";
}

export interface ControlPong {
	type: "pong";
}

export interface HostStatusReport {
	type: "host.status";
	status: "idle" | "busy";
	detail?: string;
}

export type HostToRelayMessage =
	| HostHello
	| ControlPing
	| HostStatusReport;
export type RelayToHostMessage = RelayWelcome | ControlPong;

// ── 心跳与保活参数(沿用 Paradev 的节奏) ─────────────────────────────
export const HOST_PING_INTERVAL_MS = 30_000;
export const INBOUND_SILENCE_TIMEOUT_MS = 75_000;
export const HOST_STALE_MS = 90_000;
export const SWEEP_INTERVAL_MS = 45_000;

// ── 应用层关闭码(4400-4499,语义照抄 Paradev tunnel-protocol) ───────
export const RELAY_CLOSE = {
	/** 非法升级请求:修正调用方。 */
	badRequest: 4400,
	/** 令牌缺失、无效或过期:换新令牌后重连。 */
	authExpired: 4401,
	/** 访问被拒:大概率是配置问题,慢速重试。 */
	forbidden: 4403,
	/** 心跳超时:立即重连。 */
	staleHost: 4408,
	/** 同 host 的新连接顶替:让位,不要顶回去。 */
	replaced: 4409,
	/** 中继侧连接关闭:稍后重连。 */
	tunnelGone: 4410,
} as const;

const RELAY_CLOSE_DESCRIPTIONS: Record<number, string> = {
	[RELAY_CLOSE.badRequest]: "bad-request: 非法升级请求",
	[RELAY_CLOSE.authExpired]: "auth-expired: 令牌无效,换新后重连",
	[RELAY_CLOSE.forbidden]: "forbidden: 访问被拒",
	[RELAY_CLOSE.staleHost]: "stale-host: 心跳超时,立即重连",
	[RELAY_CLOSE.replaced]: "replaced: 被更新的连接顶替",
	[RELAY_CLOSE.tunnelGone]: "tunnel-gone: 中继断开,稍后重连",
};

export function describeRelayClose(code: number): string | null {
	return RELAY_CLOSE_DESCRIPTIONS[code] ?? null;
}
