import { afterEach, describe, expect, test } from "bun:test";
import http from "node:http";
import type { Socket } from "node:net";
import type { AddressInfo } from "node:net";
import {
	createMcpClient,
	isMcpError,
	McpClientManager,
	McpLegacySseClient,
} from "../../packages/mcp/src/index";
import { MockHttpMcpServer, MockLegacySseMcpServer } from "../helpers/mockHttpMcpServer";

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
	while (cleanup.length) await cleanup.pop()!();
});

async function startLegacyServer(): Promise<MockLegacySseMcpServer> {
	const server = await MockLegacySseMcpServer.start();
	cleanup.push(() => server.close());
	return server;
}

function track<T extends { close: () => Promise<void> }>(value: T): T {
	cleanup.push(async () => {
		try {
			await value.close();
		} catch {}
	});
	return value;
}

async function until(condition: () => boolean, timeoutMs = 3000, stepMs = 15): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (condition()) return true;
		await new Promise((resolve) => setTimeout(resolve, stepMs));
	}
	return condition();
}

function legacyClient(url: string): McpLegacySseClient {
	return track(new McpLegacySseClient({
		name: "legacy",
		type: "sse",
		url,
		connectTimeoutMs: 1000,
		requestTimeoutMs: 1000,
		reconnectBaseDelayMs: 30,
		reconnectMaxDelayMs: 100,
	}));
}

describe("legacy MCP HTTP+SSE transport", () => {
	test("initializes, then performs tools, resources and prompts JSON-RPC over POST/SSE", async () => {
		const server = await startLegacyServer();
		const client = legacyClient(server.url);
		const initialize = await client.connect();
		expect(client.state).toBe("ready");
		expect(initialize.protocolVersion).toBe("2024-11-05");
		expect(initialize.capabilities).toMatchObject({ tools: {}, resources: {}, prompts: {} });

		expect(server.postsWithMethod("initialize")).toHaveLength(1);
		expect(server.notifications.some((notification) => notification.method === "notifications/initialized")).toBe(true);
		const initializePost = server.postsWithMethod("initialize")[0];
		expect(initializePost?.sessionId).toMatch(/^legacy-\d+$/);
		expect(initializePost?.headers["content-type"]).toContain("application/json");

		const tools = await client.listTools();
		expect(tools.map((tool) => tool.name)).toEqual(["echo"]);
		const call = await client.callTool("echo", { text: "hello legacy" });
		expect(JSON.stringify(call.content)).toContain("legacy-echo:hello legacy");
		expect(call.structuredContent).toEqual({ echoed: "hello legacy" });

		const resources = await client.listResources();
		expect(resources.map((resource) => resource.uri)).toEqual(["legacy://readme", "legacy://config", "legacy://binary"]);
		expect(server.postsWithMethod("resources/list")).toHaveLength(2);
		const read = await client.readResource("legacy://readme");
		expect(read.contents[0]?.text).toBe("legacy resource text");
		const binary = await client.readResource("legacy://binary");
		expect(binary.contents[0]?.blob).toBe("AAEC");

		const prompts = await client.listPrompts();
		expect(prompts[0]?.name).toBe("review");
		const prompt = await client.getPrompt("review", { path: "packages/mcp/src/sse-client.ts" });
		expect(JSON.stringify(prompt.messages)).toContain("packages/mcp/src/sse-client.ts");
	});

	test("reconnects with Last-Event-ID after EOF and resumes the same logical server session", async () => {
		const server = await startLegacyServer();
		const client = legacyClient(server.url);
		await client.connect();
		const initializeCountBefore = server.initializeCount;
		const initialSessionIds = server.sessionIds();
		expect(initialSessionIds).toHaveLength(1);

		server.closeEventStreams();
		expect(await until(() => client.state === "ready" && server.connectionCount === 1)).toBe(true);
		expect(server.lastEventIdHeaders.length).toBeGreaterThan(1);
		expect(server.lastEventIdHeaders.at(-1)).toMatch(/^legacy-\d+:/);
		expect(server.sessionIds()).toEqual(initialSessionIds);
		expect(server.initializeCount).toBe(initializeCountBefore);

		const result = await client.callTool("echo", { text: "after reconnect" });
		expect(JSON.stringify(result.content)).toContain("legacy-echo:after reconnect");
	});

	test("replays initialization when reconnect reaches a fresh logical session after server restart", async () => {
		const server = await startLegacyServer();
		const client = legacyClient(server.url);
		await client.connect();
		const initializeCountBefore = server.initializeCount;
		const originalSessionId = server.sessionIds()[0]!;
		const reconnectCountBeforeExpiry = server.lastEventIdHeaders.length;

		server.expireSessionsAndCloseStreams();
		expect(await until(() => client.state === "ready" && server.initializeCount === initializeCountBefore + 1)).toBe(true);
		const freshSessionId = server.sessionIds()[0]!;
		expect(freshSessionId).not.toBe(originalSessionId);
		expect(server.lastEventIdHeaders.length).toBeGreaterThan(reconnectCountBeforeExpiry);
		expect(server.postsWithMethod("initialize").at(-1)?.sessionId).toBe(freshSessionId);

		// The next reconnect cursor belongs to the fresh logical session, not to
		// the pre-restart session whose event ids are no longer meaningful.
		const reconnectCountAfterExpiry = server.lastEventIdHeaders.length;
		server.closeEventStreams();
		expect(await until(() => server.lastEventIdHeaders.length > reconnectCountAfterExpiry && client.state === "ready")).toBe(true);
		expect(server.lastEventIdHeaders.at(-1)).toMatch(new RegExp(`^${freshSessionId}:`));
		expect(server.initializeCount).toBe(initializeCountBefore + 1);
		const result = await client.callTool("echo", { text: "fresh session" });
		expect(JSON.stringify(result.content)).toContain("legacy-echo:fresh session");
	});

	test("an interrupted in-flight POST is rejected once and never replayed automatically", async () => {
		const server = await startLegacyServer();
		const client = legacyClient(server.url);
		await client.connect();
		server.rpcDelayMs = 450;
		const inFlight = client.callTool("echo", { text: "side-effecting" });
		inFlight.catch(() => undefined);
		expect(await until(() => server.postsWithMethod("tools/call").length === 1)).toBe(true);

		server.closeEventStreams();
		const error = await inFlight.catch((caught: unknown) => caught);
		expect(String(error instanceof Error ? error.message : error)).toContain("closed");
		expect(await until(() => client.state === "ready")).toBe(true);
		// Automatic reconnect must rebuild the transport only. Replaying a tool
		// POST could duplicate side effects, so the count remains one until the
		// caller makes an explicit retry decision.
		await new Promise((resolve) => setTimeout(resolve, 120));
		expect(server.postsWithMethod("tools/call")).toHaveLength(1);

		server.rpcDelayMs = 0;
		const explicitRetry = await client.callTool("echo", { text: "explicit retry" });
		expect(JSON.stringify(explicitRetry.content)).toContain("legacy-echo:explicit retry");
		expect(server.postsWithMethod("tools/call")).toHaveLength(2);
	});

	test("decodes an SSE frame split bytewise inside a multibyte UTF-8 codepoint", async () => {
		const sockets = new Set<Socket>();
		const unicodeName = "byte-split-🪿-中文-server";
		let eventResponse: http.ServerResponse | null = null;
		const server = http.createServer((req, res) => {
			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			if (req.method === "GET" && url.pathname === "/sse") {
				eventResponse = res;
				res.writeHead(200, {
					"content-type": "text/event-stream",
					"cache-control": "no-cache",
					connection: "keep-alive",
				});
				res.write("event: endpoint\ndata: /messages?sessionId=utf8-split\n\n");
				return;
			}
			if (req.method === "POST" && url.pathname === "/messages") {
				const chunks: Buffer[] = [];
				req.on("data", (chunk: Buffer) => chunks.push(chunk));
				req.on("end", () => {
					let frame: Record<string, unknown> | null = null;
					try {
						const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
						if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) frame = parsed as Record<string, unknown>;
					} catch {}
					if (frame?.method === "initialize" && eventResponse) {
						const payload = {
							jsonrpc: "2.0",
							id: frame.id,
							result: {
								protocolVersion: "2024-11-05",
								capabilities: {},
								serverInfo: { name: unicodeName, version: "1.0.0" },
							},
						};
						const eventBytes = Buffer.from(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, "utf8");
						const emojiIndex = eventBytes.indexOf(Buffer.from("🪿", "utf8"));
						expect(emojiIndex).toBeGreaterThan(0);
						// +1 is inside the emoji's four-byte UTF-8 sequence, not at a
						// JavaScript string/character boundary. The client must use a
						// streaming TextDecoder rather than decoding each write independently.
						const cut = emojiIndex + 1;
						eventResponse.write(eventBytes.subarray(0, cut));
						setTimeout(() => {
							eventResponse?.write(eventBytes.subarray(cut));
							res.writeHead(202);
							res.end();
						}, 5);
						return;
					}
					res.writeHead(202);
					res.end();
				});
				return;
			}
			res.writeHead(405);
			res.end();
		});
		server.on("connection", (socket) => {
			sockets.add(socket);
			socket.on("close", () => sockets.delete(socket));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
		cleanup.push(async () => {
			for (const socket of [...sockets]) socket.destroy();
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
				setTimeout(() => resolve(), 300).unref();
			});
		});
		const address = server.address() as AddressInfo;
		const client = legacyClient(`http://127.0.0.1:${address.port}/sse`);
		const initialize = await client.connect();
		expect(initialize.serverInfo?.name).toBe(unicodeName);
	});

	test("malformed SSE messages are ignored and half-frame EOF triggers clean recovery", async () => {
		const server = await startLegacyServer();
		const client = legacyClient(server.url);
		await client.connect();

		server.injectMalformedAndClose("invalid-json");
		expect(await until(() => client.state === "ready" && server.connectionCount === 1)).toBe(true);
		let result = await client.callTool("echo", { text: "after malformed" });
		expect(JSON.stringify(result.content)).toContain("legacy-echo:after malformed");

		server.injectMalformedAndClose("half-frame");
		expect(await until(() => client.state === "ready" && server.connectionCount === 1)).toBe(true);
		result = await client.callTool("echo", { text: "after half frame" });
		expect(JSON.stringify(result.content)).toContain("legacy-echo:after half frame");
	});

	test("close intentionally stops reconnects and posts no further traffic", async () => {
		const server = await startLegacyServer();
		const client = legacyClient(server.url);
		await client.connect();
		await client.close();
		const posts = server.posts.length;
		server.closeEventStreams();
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(client.state).toBe("closed");
		expect(server.posts.length).toBe(posts);
	});

	test("cross-origin endpoint discovery is rejected as a protocol error", async () => {
		const sockets = new Set<Socket>();
		const server = http.createServer((req, res) => {
			if (req.method !== "GET") {
				res.writeHead(405);
				res.end();
				return;
			}
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write("event: endpoint\ndata: http://127.0.0.1:1/messages\n\n");
		});
		server.on("connection", (socket) => {
			sockets.add(socket);
			socket.on("close", () => sockets.delete(socket));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
		cleanup.push(async () => {
			for (const socket of [...sockets]) socket.destroy();
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
				setTimeout(() => resolve(), 300).unref();
			});
		});
		const address = server.address() as AddressInfo;
		const client = legacyClient(`http://127.0.0.1:${address.port}/sse`);
		const error = await client.connect().catch((caught: unknown) => caught);
		expect(isMcpError(error)).toBe(true);
		if (isMcpError(error)) {
			expect(error.kind).toBe("protocol_error");
			expect(error.message).toContain("cross-origin");
		}
	});

	test("factory keeps bare url on Streamable HTTP while explicit sse selects the legacy client", async () => {
		const server = await startLegacyServer();
		const legacy = createMcpClient({ name: "legacy", type: "sse", url: server.url });
		expect(legacy).toBeInstanceOf(McpLegacySseClient);
		await legacy.close();
		const bare = createMcpClient({ name: "bare", url: server.url });
		expect(bare).not.toBeInstanceOf(McpLegacySseClient);
		await bare.close();
	});

	test("manager exposes resources, prompts, truthful capabilities and health status", async () => {
		const server = await startLegacyServer();
		const manager = new McpClientManager([{
			name: "legacy",
			type: "sse",
			url: server.url,
			connectTimeoutMs: 1000,
			requestTimeoutMs: 1000,
			reconnectBaseDelayMs: 30,
			reconnectMaxDelayMs: 100,
		}], {
			circuitBreaker: { failureThreshold: 2, openDurationMs: 100 },
		});
		cleanup.push(() => manager.closeAll());

		const capabilities = await manager.discoverCapabilities();
		expect(capabilities.errors).toEqual([]);
		expect(capabilities.capabilities.legacy).toMatchObject({ tools: {}, resources: {}, prompts: {} });
		expect(manager.serverCapabilities("legacy")).toMatchObject({ resources: {}, prompts: {} });

		const resources = await manager.listServerResources("legacy");
		expect(resources).toHaveLength(3);
		const read = await manager.readServerResource("legacy", "legacy://config");
		expect(read.contents[0]?.text).toContain("legacy");
		const prompts = await manager.listServerPrompts("legacy");
		expect(prompts[0]?.name).toBe("review");
		const prompt = await manager.getServerPrompt("legacy", "review", { path: "README.md" });
		expect(JSON.stringify(prompt.messages)).toContain("README.md");

		const health = await manager.checkServerHealth("legacy");
		expect(health.ok).toBe(true);
		expect(health.circuitState).toBe("closed");
		const status = manager.serverStatuses().find((item) => item.name === "legacy");
		expect(status?.connected).toBe(true);
		expect(status?.capabilities).toMatchObject({ tools: {}, resources: {}, prompts: {} });
		expect(status?.circuitState).toBe("closed");
	});
});

describe("MCP resilience", () => {
	test("per-server circuit opens without extra requests and recovers through a single half-open probe", async () => {
		const server = await MockHttpMcpServer.start({ responseMode: "json" });
		cleanup.push(() => server.close());
		server.overrideResponse = { status: 500, body: JSON.stringify({ error: "forced outage" }), contentType: "application/json" };
		const manager = new McpClientManager([{ name: "flaky", type: "http", url: server.url, connectTimeoutMs: 400, requestTimeoutMs: 400 }], {
			circuitBreaker: { failureThreshold: 3, openDurationMs: 100 },
		});
		cleanup.push(() => manager.closeAll());

		for (let attempt = 0; attempt < 3; attempt++) {
			const health = await manager.checkServerHealth("flaky");
			expect(health.ok).toBe(false);
		}
		expect(manager.serverStatuses()[0]?.circuitState).toBe("open");
		const requestsBeforeFastFail = server.requests.length;
		const fastFail = await manager.checkServerHealth("flaky");
		expect(fastFail.ok).toBe(false);
		expect(fastFail.circuitState).toBe("open");
		expect(fastFail.error).toContain("circuit");
		expect(server.requests.length).toBe(requestsBeforeFastFail);

		server.overrideResponse = null;
		await new Promise((resolve) => setTimeout(resolve, 130));
		const recovered = await manager.checkServerHealth("flaky");
		expect(recovered.ok).toBe(true);
		expect(recovered.circuitState).toBe("closed");
		expect(manager.serverStatuses()[0]?.circuitState).toBe("closed");
		const result = await manager.callServerTool("flaky", "echo", { text: "recovered" });
		expect(result.text).toBe("echo:recovered");
	});

	test("one bad server cannot block or drag down discovery of a healthy server", async () => {
		const good = await MockHttpMcpServer.start({ responseMode: "json" });
		cleanup.push(() => good.close());

		const sockets = new Set<Socket>();
		const blackHole = http.createServer((req, res) => {
			req.on("data", () => undefined);
			req.on("end", () => {
				// Deliberately never write a response: this simulates a hung MCP server.
				void res;
			});
		});
		blackHole.on("connection", (socket) => {
			sockets.add(socket);
			socket.on("close", () => sockets.delete(socket));
		});
		await new Promise<void>((resolve) => blackHole.listen(0, "127.0.0.1", () => resolve()));
		cleanup.push(async () => {
			for (const socket of [...sockets]) socket.destroy();
			await new Promise<void>((resolve) => {
				blackHole.close(() => resolve());
				setTimeout(() => resolve(), 300).unref();
			});
		});
		const blackHoleAddress = blackHole.address() as AddressInfo;
		const blackHoleUrl = `http://127.0.0.1:${blackHoleAddress.port}/mcp`;

		const manager = new McpClientManager([
			{ name: "bad", type: "http", url: blackHoleUrl, connectTimeoutMs: 300, requestTimeoutMs: 300 },
			{ name: "good", type: "http", url: good.url, connectTimeoutMs: 1000, requestTimeoutMs: 1000 },
		], {
			circuitBreaker: { failureThreshold: 10, openDurationMs: 1000 },
		});
		cleanup.push(() => manager.closeAll());

		const started = Date.now();
		const discovery = await manager.discoverTools();
		const elapsed = Date.now() - started;
		expect(discovery.errors.map((error) => error.serverName)).toEqual(["bad"]);
		expect(discovery.tools.every((binding) => binding.serverName === "good")).toBe(true);
		expect(discovery.tools.map((binding) => binding.toolName)).toContain("echo");
		expect(elapsed).toBeLessThan(900);
		const statuses = manager.serverStatuses();
		expect(statuses.find((status) => status.name === "good")?.connected).toBe(true);
		expect(statuses.find((status) => status.name === "bad")?.connected).toBe(false);
	});
});
