import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, WebSocket } from "ws";
import {
	RELAY_CLOSE,
	SWEEP_INTERVAL_MS,
	HOST_STALE_MS,
	type HostToRelayMessage,
	type RelayToHostMessage,
} from "../../../packages/protocol/index";
import { q, type HostRow } from "./db";
import { sha256Hex } from "./auth";

// 每个 hostId 至多一条控制通道。socket 集即在线权威:
// 4409 顶替旧连接、4408 踢无心跳连接 —— 关闭码语义见 packages/protocol。

interface HostConn {
	ws: WebSocket;
	hostId: string;
	name: string;
	lastSeen: number;
	status: "idle" | "busy";
}

const hostConns = new Map<string, HostConn>();
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

function isHostMessage(value: unknown): value is HostToRelayMessage {
	if (!value || typeof value !== "object" || !("type" in value)) return false;
	switch (value.type) {
		case "ping":
			return true;
		case "host.status":
			return "status" in value && (value.status === "busy" || value.status === "idle") &&
				(!("detail" in value) || typeof value.detail === "string");
		case "hello":
			return "name" in value && typeof value.name === "string" && "version" in value &&
				typeof value.version === "string" && "agents" in value && Array.isArray(value.agents) &&
				value.agents.every((agent: unknown) => Boolean(agent && typeof agent === "object" &&
					"id" in agent && typeof agent.id === "string" && "name" in agent && typeof agent.name === "string" &&
					(!("description" in agent) || typeof agent.description === "string")));
		default:
			return false;
	}
}

function send(ws: WebSocket, message: RelayToHostMessage): void {
	if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
}

function registerHost(ws: WebSocket, host: HostRow): void {
	const old = hostConns.get(host.id);
	if (old) {
		hostConns.delete(host.id);
		old.ws.close(RELAY_CLOSE.replaced, "Replaced by new connection");
	}
	const conn: HostConn = {
		ws,
		hostId: host.id,
		name: host.name,
		lastSeen: Date.now(),
		status: "idle",
	};
	hostConns.set(host.id, conn);

	ws.on("message", (data) => {
		if (hostConns.get(host.id) !== conn) return;
		let message: unknown;
		try {
			message = JSON.parse(String(data));
		} catch {
			ws.close(RELAY_CLOSE.badRequest, "Invalid host message");
			return;
		}
		if (!isHostMessage(message)) {
			ws.close(RELAY_CLOSE.badRequest, "Invalid host message");
			return;
		}
		conn.lastSeen = Date.now();
		try {
			if (message.type === "hello") {
				conn.name = message.name || conn.name;
				q.updateHostMeta.run(conn.name, JSON.stringify(message.agents), host.id);
				send(ws, { type: "welcome", hostId: host.id });
			} else if (message.type === "ping") {
				q.touchHost.run(conn.lastSeen, conn.status, host.id);
				send(ws, { type: "pong" });
			} else {
				conn.status = message.status;
				q.touchHost.run(conn.lastSeen, conn.status, host.id);
			}
		} catch (error) {
			console.error("[relay] could not update host state", error);
			ws.close(1011, "Could not update host state");
		}
	});

	const onGone = () => {
		const current = hostConns.get(host.id);
		if (current?.ws === ws) {
			hostConns.delete(host.id);
			console.log(`[relay] host offline: ${conn.name} (${host.id})`);
		}
	};
	ws.on("close", onGone);
	ws.on("error", onGone);

	console.log(`[relay] host online: ${conn.name} (${host.id})`);
}

export function handleHostUpgrade(
	req: IncomingMessage,
	socket: Duplex,
	head: Buffer,
): void {
	const url = new URL(req.url ?? "/", "http://localhost");
	const header = req.headers.authorization;
	const token = header?.startsWith("Bearer ")
		? header.slice(7)
		: url.searchParams.get("token");
	const host = token ? (q.getHostByTokenHash.get(sha256Hex(token)) as HostRow | undefined) : undefined;
	if (!host) {
		socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
		socket.destroy();
		return;
	}
	wss.handleUpgrade(req, socket, head, (ws) => registerHost(ws, host));
}

// 保活扫描:90s 无心跳踢线。断线 socket 不会总派发 close 事件,
// 扫描让在线状态保持真实。
setInterval(() => {
	const now = Date.now();
	for (const conn of hostConns.values()) {
		if (now - conn.lastSeen > HOST_STALE_MS) {
			console.log(`[relay] host stale: ${conn.name} (${conn.hostId})`);
			hostConns.delete(conn.hostId);
			conn.ws.close(RELAY_CLOSE.staleHost, "No keepalive from host");
		}
	}
}, SWEEP_INTERVAL_MS);

export function hostOnline(hostId: string): boolean {
	return hostConns.has(hostId);
}

export function hostStatus(hostId: string): "idle" | "busy" {
	return hostConns.get(hostId)?.status ?? "idle";
}
