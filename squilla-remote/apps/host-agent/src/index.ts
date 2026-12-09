import os from "node:os";
import WebSocket from "ws";
import {
	HOST_PING_INTERVAL_MS,
	INBOUND_SILENCE_TIMEOUT_MS,
	describeRelayClose,
	type HostToRelayMessage,
	type RelayToHostMessage,
} from "../../../packages/protocol/index";
import { loadConfig, saveConfig, type AgentConfig } from "./config";

const VERSION = "0.1.0";

function parseArgs(argv: string[]): {
	overrides: Partial<AgentConfig>;
	save: boolean;
} {
	const overrides: Partial<AgentConfig> = {};
	let save = false;
	for (let i = 2; i < argv.length; i++) {
		if (argv[i] === "--relay") overrides.relayUrl = argv[++i];
		else if (argv[i] === "--token") overrides.token = argv[++i];
		else if (argv[i] === "--name") overrides.name = argv[++i];
		else if (argv[i] === "--save") save = true;
	}
	return { overrides, save };
}

const { overrides, save } = parseArgs(process.argv);
const config: AgentConfig = { ...loadConfig(), ...overrides };
if (save) saveConfig(config);
if (!config.relayUrl || !config.token) {
	console.error(
		"缺少 relay 地址或 token。用法:\n" +
			"  tsx src/index.ts --relay https://<中继地址> --token <relayctl pair 生成的 token> [--name 主机名] [--save]",
	);
	process.exit(1);
}

function toWs(url: string): string {
	return url.replace(/^https:/, "wss:").replace(/^http:/, "ws:");
}
const controlUrl = `${toWs(config.relayUrl).replace(/\/$/, "")}/ws/host`;

let backoffMs = 1_000;
let lastInboundAt = 0;
let stopped = false;

// 一次连接生命周期:开 → 心跳 → 断。重连节流(1s→30s 指数退避 + 抖动)由外层负责。
function connectOnce(): Promise<void> {
	return new Promise((resolve) => {
		const ws = new WebSocket(controlUrl, {
			headers: { Authorization: `Bearer ${config.token}` },
			handshakeTimeout: 30_000,
		});
		let pingTimer: ReturnType<typeof setInterval> | null = null;
		let watchdog: ReturnType<typeof setInterval> | null = null;
		const cleanup = () => {
			if (pingTimer) clearInterval(pingTimer);
			if (watchdog) clearInterval(watchdog);
		};

		ws.on("open", () => {
			backoffMs = 1_000;
			lastInboundAt = Date.now();
			const hello: HostToRelayMessage = {
				type: "hello",
				name: config.name ?? os.hostname(),
				version: VERSION,
				agents: [],
			};
			ws.send(JSON.stringify(hello));
			ws.send(JSON.stringify({ type: "host.status", status: "idle" }));
			pingTimer = setInterval(() => {
				if (ws.readyState === WebSocket.OPEN) {
					ws.send(JSON.stringify({ type: "ping" }));
				}
			}, HOST_PING_INTERVAL_MS);
			watchdog = setInterval(() => {
				if (Date.now() - lastInboundAt > INBOUND_SILENCE_TIMEOUT_MS) {
					console.warn(
						`[host-agent] 入站静默超过 ${INBOUND_SILENCE_TIMEOUT_MS / 1000}s,强制重连`,
					);
					ws.terminate();
				}
			}, 10_000);
			console.log(`[host-agent] 已连接中继: ${controlUrl}`);
		});

		ws.on("message", (data) => {
			lastInboundAt = Date.now();
			let message: RelayToHostMessage;
			try {
				message = JSON.parse(String(data)) as RelayToHostMessage;
			} catch {
				return;
			}
			if (message.type === "welcome") {
				console.log(`[host-agent] 中继已确认,hostId: ${message.hostId}`);
			}
		});

		ws.on("close", (code, reason) => {
			cleanup();
			if (code === 4409) {
				stopped = true;
				console.error("[host-agent] 另一使用相同 token 的实例已上线,本实例停止重连以避免互踢。请停止重复实例或重新配对 token。");
			}
			const hint = describeRelayClose(code);
			console.warn(
				`[host-agent] 控制通道断开 code=${code}${hint ? ` (${hint})` : ""}${reason ? ` reason=${reason}` : ""}`,
			);
			resolve();
		});
		ws.on("error", (error) => {
			console.warn(`[host-agent] 连接错误: ${(error as Error).message}`);
		});
	});
}

process.on("SIGINT", () => {
	stopped = true;
	console.log("\n[host-agent] 退出");
	process.exit(0);
});

(async () => {
	console.log(
		`[host-agent] SquillaRemote host-agent v${VERSION},目标: ${controlUrl}`,
	);
	while (!stopped) {
		await connectOnce();
		if (stopped) break;
		const wait = Math.min(backoffMs, 30_000) * (0.75 + Math.random() * 0.5);
		backoffMs = Math.min(backoffMs * 2, 30_000);
		console.log(`[host-agent] ${Math.round(wait / 1000)}s 后重连`);
		await new Promise((r) => setTimeout(r, wait));
	}
})();
