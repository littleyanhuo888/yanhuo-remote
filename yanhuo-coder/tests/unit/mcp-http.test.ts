import { afterEach, describe, expect, test } from "bun:test";
import {
	createMcpClient,
	isMcpError,
	McpCircuitBreaker,
	McpClient,
	McpClientManager,
	McpError,
	McpHttpClient,
	McpLegacySseClient,
	SseParser,
} from "../../packages/mcp/src/index";
import { MockHttpMcpServer } from "../helpers/mockHttpMcpServer";

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
	while (cleanup.length) await cleanup.pop()!();
});

async function startServer(options: Parameters<typeof MockHttpMcpServer.start>[0] = {}) {
	const server = await MockHttpMcpServer.start(options);
	cleanup.push(() => server.close());
	return server;
}

function trackClient<T extends { close: (options?: never) => Promise<void> }>(client: T): T {
	cleanup.push(async () => {
		try {
			await client.close();
		} catch {}
	});
	return client;
}

async function until(condition: () => boolean, timeoutMs = 2000, stepMs = 15): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (condition()) return true;
		await new Promise((resolve) => setTimeout(resolve, stepMs));
	}
	return condition();
}

function expectMcpError(error: unknown): asserts error is { kind: string; message: string } {
	expect(isMcpError(error)).toBe(true);
}

describe("SseParser", () => {
	test("parses a simple event", () => {
		const parser = new SseParser();
		const events = parser.feed("event: message\ndata: {\"a\":1}\n\n");
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({ type: "message", data: "{\"a\":1}" });
	});

	test("defaults the event type to message and joins multi-line data", () => {
		const parser = new SseParser();
		const events = parser.feed("data: first\ndata: second\n\n");
		expect(events).toHaveLength(1);
		expect(events[0]?.type).toBe("message");
		expect(events[0]?.data).toBe("first\nsecond");
	});

	test("handles lines split across chunks including CRLF pairs", () => {
		const parser = new SseParser();
		expect(parser.feed("data: hel")).toEqual([]);
		expect(parser.feed("lo\r")).toEqual([]); // trailing CR may be half of a CRLF
		expect(parser.feed("\n\n")).toHaveLength(1);
		expect(parser.end()).toEqual([]);
		const parser2 = new SseParser();
		expect(parser2.feed("data: x\r\n\r\n")).toHaveLength(1);
	});

	test("ignores comments and events without data", () => {
		const parser = new SseParser();
		const events = parser.feed(": keepalive\n\nevent: message\n\n");
		expect(events).toEqual([]);
	});

	test("tracks event ids and flushes pending events at end of stream", () => {
		const parser = new SseParser();
		expect(parser.feed("id: 42\ndata: abc\n\n")).toHaveLength(1);
		const events = parser.feed("data: tail");
		expect(events).toEqual([]);
		const flushed = parser.end();
		expect(flushed).toHaveLength(1);
		expect(flushed[0]?.data).toBe("tail");
		expect(flushed[0]?.id).toBe("42");
	});

	test("enforces the data size cap", () => {
		const parser = new SseParser({ maxDataChars: 1024 });
		expect(() => parser.feed(`data: ${"x".repeat(2000)}\n\n`)).toThrow();
	});

	test("reassembles long lines delivered in many small fragments", () => {
		const parser = new SseParser({ maxLineChars: 8192, maxDataChars: 8192 });
		expect(parser.feed("data: ")).toEqual([]);
		for (let index = 0; index < 2000; index++) {
			expect(parser.feed("x")).toEqual([]);
		}
		const events = parser.feed("\n\n");
		expect(events).toHaveLength(1);
		expect(events[0]?.data).toBe("x".repeat(2000));
	});
});

describe("McpHttpClient over application/json", () => {
	test("connects, initializes with a session, and sends protocol headers", async () => {
		const server = await startServer({ responseMode: "json" });
		const client = trackClient(new McpHttpClient({
			name: "mock",
			type: "http",
			url: server.url,
			headers: { "x-test-header": "yes" },
			connectTimeoutMs: 5000,
			requestTimeoutMs: 5000,
		}));
		const initialize = await client.connect();
		expect(initialize.serverInfo?.name).toBe("mock-http-mcp");
		expect(client.state).toBe("ready");
		expect(client.sessionId).toBe("sess-1");

		const initializePost = server.requestsWithMethod("initialize")[0];
		expect(initializePost).toBeDefined();
		expect(initializePost?.headers["accept"]).toContain("application/json");
		expect(initializePost?.headers["accept"]).toContain("text/event-stream");
		expect(initializePost?.headers["content-type"]).toContain("application/json");
		expect(initializePost?.headers["x-test-header"]).toBe("yes");

		// notifications/initialized accepted with 202 and carrying the session.
		const initializedPosts = server.requestsWithMethod("notifications/initialized");
		expect(initializedPosts).toHaveLength(1);
		expect(initializedPosts[0]?.headers["mcp-session-id"]).toBe("sess-1");
		expect(initializedPosts[0]?.headers["mcp-protocol-version"]).toBe("2025-06-18");
		expect(initializedPosts[0]?.isNotification).toBe(true);
	});

	test("lists tools across three paginated pages and calls a tool", async () => {
		const server = await startServer({ responseMode: "json" });
		const client = trackClient(new McpHttpClient({ name: "mock", type: "http", url: server.url, requestTimeoutMs: 5000 }));
		await client.connect();

		const firstPage = await client.listToolsPage();
		expect(firstPage.tools.map((tool) => tool.name)).toEqual(["alpha", "beta"]);
		expect(firstPage.nextCursor).toBe("p2");

		const tools = await client.listTools();
		expect(tools.map((tool) => tool.name)).toEqual(["alpha", "beta", "gamma", "echo", "fail", "slow"]);

		// cursors were actually transmitted (1 direct listToolsPage + 3 pages from listTools)
		const listRequests = server.requestsWithMethod("tools/list");
		expect(listRequests).toHaveLength(4);
		expect((listRequests[2]?.params as { cursor?: string })?.cursor).toBe("p2");
		expect((listRequests[3]?.params as { cursor?: string })?.cursor).toBe("p3");
		// every paginated request carried the session id
		for (const entry of listRequests) expect(entry.headers["mcp-session-id"]).toBe("sess-1");

		const result = await client.callTool("echo", { text: "hello" });
		expect(result.isError).not.toBe(true);
		expect(JSON.stringify(result.content)).toContain("echo:hello");
		expect(result.structuredContent).toEqual({ echoed: "hello" });
	});

	test("surfaces JSON-RPC errors as server_error with the rpc code", async () => {
		const server = await startServer({ responseMode: "json" });
		const client = trackClient(new McpHttpClient({ name: "mock", type: "http", url: server.url, requestTimeoutMs: 5000 }));
		await client.connect();
		const error = await client.callTool("does-not-exist").catch((caught) => caught);
		expectMcpError(error);
		expect(error.kind).toBe("server_error");
		expect((error as { rpcCode?: number }).rpcCode).toBe(-32602);
		expect(error.message).toContain("unknown tool");
	});

	test("tool error results pass through as results, not exceptions", async () => {
		const server = await startServer({ responseMode: "json" });
		const client = trackClient(new McpHttpClient({ name: "mock", type: "http", url: server.url, requestTimeoutMs: 5000 }));
		await client.connect();
		const result = await client.callTool("fail");
		expect(result.isError).toBe(true);
	});

	test("ping round-trips", async () => {
		const server = await startServer({ responseMode: "json" });
		const client = trackClient(new McpHttpClient({ name: "mock", type: "http", url: server.url, requestTimeoutMs: 5000 }));
		await client.connect();
		await expect(client.ping()).resolves.toBeUndefined();
	});

	test("close sends a DELETE with the session id and blocks further requests", async () => {
		const server = await startServer({ responseMode: "json" });
		const client = trackClient(new McpHttpClient({ name: "mock", type: "http", url: server.url, requestTimeoutMs: 5000 }));
		await client.connect();
		await client.close();
		expect(client.state).toBe("closed");
		expect(server.deleteCount).toBe(1);
		expect(server.lastDeleteSessionId).toBe("sess-1");
		const error = await client.callTool("echo", {}).catch((caught) => caught);
		expectMcpError(error);
		expect(error.kind).toBe("not_connected");
	});

	test("works against servers that do not use sessions", async () => {
		const server = await startServer({ responseMode: "json", useSessions: false, requireSession: false });
		const client = trackClient(new McpHttpClient({ name: "mock", type: "http", url: server.url, requestTimeoutMs: 5000 }));
		await client.connect();
		expect(client.sessionId).toBeNull();
		const tools = await client.listTools();
		expect(tools.length).toBeGreaterThan(0);
		const listRequest = server.requestsWithMethod("tools/list")[0];
		expect(listRequest?.headers["mcp-session-id"]).toBeUndefined();
	});

	test("resources and prompts use real JSON-RPC methods and normalize pages", async () => {
		const server = await startServer({ responseMode: "json" });
		const client = trackClient(new McpHttpClient({ name: "mock", type: "http", url: server.url, requestTimeoutMs: 5000 }));
		await client.connect();
		const resources = await client.listResources();
		expect(resources.map((resource) => resource.uri)).toEqual(["test://readme", "test://config", "test://binary"]);
		expect(server.requestsWithMethod("resources/list")).toHaveLength(2);
		const read = await client.readResource("test://readme");
		expect(read.contents[0]?.text).toBe("hello from resource");
		const prompts = await client.listPrompts();
		expect(prompts[0]?.name).toBe("review");
		const prompt = await client.getPrompt("review", { path: "src/index.ts" });
		expect(JSON.stringify(prompt.messages)).toContain("src/index.ts");
	});
});

describe("McpHttpClient over text/event-stream", () => {
	test("connects, lists tools, and calls a tool over SSE responses", async () => {
		const server = await startServer({ responseMode: "sse" });
		const client = trackClient(new McpHttpClient({ name: "mock", type: "http", url: server.url, requestTimeoutMs: 5000 }));
		const initialize = await client.connect();
		expect(initialize.serverInfo?.name).toBe("mock-http-mcp");
		expect(client.state).toBe("ready");

		const tools = await client.listTools();
		expect(tools.map((tool) => tool.name)).toEqual(["alpha", "beta", "gamma", "echo", "fail", "slow"]);

		const result = await client.callTool("echo", { text: "sse" });
		expect(JSON.stringify(result.content)).toContain("echo:sse");
	});

	test("dispatches server notifications arriving on the response stream", async () => {
		const server = await startServer({ responseMode: "sse" });
		server.sseSendNotification = true;
		const notifications: Array<{ method: string; params?: unknown }> = [];
		const client = trackClient(new McpHttpClient(
			{ name: "mock", type: "http", url: server.url, requestTimeoutMs: 5000 },
			{ onNotification: (notification) => notifications.push(notification) },
		));
		await client.connect();
		notifications.length = 0;
		await client.callTool("echo", { text: "notify" });
		expect(notifications).toHaveLength(1);
		expect(notifications[0]?.method).toBe("notifications/message");
	});

	test("answers server-initiated ping requests arriving on the response stream", async () => {
		const server = await startServer({ responseMode: "sse" });
		const client = trackClient(new McpHttpClient({ name: "mock", type: "http", url: server.url, requestTimeoutMs: 5000 }));
		await client.connect();
		// Enable ping injection only now so initialize carries no ping and the
		// only outstanding server request is the one inside the tools/call stream.
		server.sseSendPing = true;
		server.clientResponses.length = 0;
		const result = await client.callTool("echo", { text: "ping-test" });
		expect(JSON.stringify(result.content)).toContain("echo:ping-test");
		expect(await until(() => server.clientResponses.length > 0)).toBe(true);
		expect(server.clientResponses).toHaveLength(1);
		const reply = server.clientResponses[0];
		expect(reply?.id).toBe("srv-ping-1");
		expect(reply?.result).toEqual({});
		// the reply went out as a separate POST carrying the session, per spec
		const replyPost = server.requests.find((entry) => entry.isResponse);
		expect(replyPost).toBeDefined();
		expect(replyPost?.headers["mcp-session-id"]).toBe("sess-1");
	});

	test("fails cleanly when the SSE stream ends without a response", async () => {
		const server = await startServer({ responseMode: "json" });
		const client = trackClient(new McpHttpClient({ name: "mock", type: "http", url: server.url, requestTimeoutMs: 5000 }));
		await client.connect();
		server.overrideResponse = {
			status: 200,
			contentType: "text/event-stream",
			body: ": only keepalives, never a response\n\n",
		};
		const error = await client.callTool("echo", {}).catch((caught) => caught);
		expectMcpError(error);
		expect(error.kind).toBe("protocol_error");
		expect(error.message).toContain("without sending a response");
	});

	test("fails cleanly when SSE event data is not valid JSON", async () => {
		const server = await startServer({ responseMode: "json" });
		const client = trackClient(new McpHttpClient({ name: "mock", type: "http", url: server.url, requestTimeoutMs: 5000 }));
		await client.connect();
		server.overrideResponse = {
			status: 200,
			contentType: "text/event-stream",
			body: "event: message\ndata: {not valid json\n\n",
		};
		const error = await client.callTool("echo", {}).catch((caught) => caught);
		expectMcpError(error);
		expect(error.kind).toBe("protocol_error");
		expect(error.message).toContain("not valid JSON");
	});
});

describe("McpHttpClient cancellation and timeouts", () => {
	test("request timeout rejects with request_timeout and notifies cancellation", async () => {
		const server = await startServer({ responseMode: "json" });
		server.slowToolMs = 2000;
		const client = trackClient(new McpHttpClient({ name: "mock", type: "http", url: server.url, requestTimeoutMs: 5000 }));
		await client.connect();
		server.cancellations.length = 0;
		const error = await client.callTool("slow", {}, { timeoutMs: 250 }).catch((caught) => caught);
		expectMcpError(error);
		expect(error.kind).toBe("request_timeout");
		expect(error.message).toContain("timed out");
		expect(await until(() => server.cancellations.length > 0)).toBe(true);
		expect(server.cancellations[0]?.reason).toBe("timeout");
	});

	test("caller abort rejects with request_cancelled and notifies cancellation", async () => {
		const server = await startServer({ responseMode: "json" });
		server.slowToolMs = 2000;
		const client = trackClient(new McpHttpClient({ name: "mock", type: "http", url: server.url, requestTimeoutMs: 5000 }));
		await client.connect();
		server.cancellations.length = 0;
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 100);
		const error = await client.callTool("slow", {}, { signal: controller.signal }).catch((caught) => caught);
		expectMcpError(error);
		expect(error.kind).toBe("request_cancelled");
		expect(await until(() => server.cancellations.length > 0)).toBe(true);
		expect(server.cancellations[0]?.reason).toBe("cancelled by caller");
	});

	test("pre-aborted signals reject before any bytes are sent", async () => {
		const server = await startServer({ responseMode: "json" });
		const client = trackClient(new McpHttpClient({ name: "mock", type: "http", url: server.url, requestTimeoutMs: 5000 }));
		await client.connect();
		const before = server.requestsWithMethod("tools/call").length;
		const controller = new AbortController();
		controller.abort();
		const error = await client.callTool("echo", {}, { signal: controller.signal }).catch((caught) => caught);
		expectMcpError(error);
		expect(error.kind).toBe("request_cancelled");
		expect(server.requestsWithMethod("tools/call")).toHaveLength(before);
	});

	test("cancellation also works in SSE mode mid-stream", async () => {
		const server = await startServer({ responseMode: "sse" });
		server.slowToolMs = 2000;
		const client = trackClient(new McpHttpClient({ name: "mock", type: "http", url: server.url, requestTimeoutMs: 5000 }));
		await client.connect();
		const error = await client.callTool("slow", {}, { timeoutMs: 250 }).catch((caught) => caught);
		expectMcpError(error);
		expect(error.kind).toBe("request_timeout");
	});
});

describe("McpHttpClient session expiry", () => {
	test("transparently re-initializes and retries once when the session expires", async () => {
		const server = await startServer({ responseMode: "json" });
		const client = trackClient(new McpHttpClient({ name: "mock", type: "http", url: server.url, requestTimeoutMs: 5000 }));
		await client.connect();
		expect(server.initializeCount).toBe(1);
		expect(client.sessionId).toBe("sess-1");

		server.expireSessions();
		const result = await client.callTool("echo", { text: "after-expiry" });
		expect(JSON.stringify(result.content)).toContain("echo:after-expiry");

		// a full second handshake happened and the client uses the new session
		expect(server.initializeCount).toBe(2);
		expect(client.sessionId).toBe("sess-2");
		expect(server.requestsWithMethod("notifications/initialized")).toHaveLength(2);
		const callPosts = server.requestsWithMethod("tools/call");
		const lastCall = callPosts[callPosts.length - 1];
		expect(lastCall?.headers["mcp-session-id"]).toBe("sess-2");
	});

	test("concurrent requests share a single re-initialization", async () => {
		const server = await startServer({ responseMode: "json" });
		const client = trackClient(new McpHttpClient({ name: "mock", type: "http", url: server.url, requestTimeoutMs: 5000 }));
		await client.connect();
		server.expireSessions();
		const results = await Promise.all([
			client.callTool("echo", { text: "a" }),
			client.callTool("echo", { text: "b" }),
			client.listToolsPage(),
		]);
		expect(JSON.stringify(results[0].content)).toContain("echo:a");
		expect(JSON.stringify(results[1].content)).toContain("echo:b");
		expect(results[2].tools.length).toBeGreaterThan(0);
		expect(server.initializeCount).toBe(2);
	});
});

describe("McpHttpClient error handling and redaction", () => {
	test("connecting to an unreachable server fails with http_error and failed state", async () => {
		const client = trackClient(new McpHttpClient({
			name: "dead",
			type: "http",
			url: "http://127.0.0.1:1/unreachable",
			connectTimeoutMs: 1500,
		}));
		const error = await client.connect().catch((caught) => caught);
		expectMcpError(error);
		expect(error.kind).toBe("http_error");
		expect(client.state).toBe("failed");
		expect(client.lastError).toBeTruthy();
	});

	test("HTTP 500 with a large HTML body never leaks markup into the error", async () => {
		const server = await startServer({ responseMode: "json" });
		const client = trackClient(new McpHttpClient({ name: "mock", type: "http", url: server.url, requestTimeoutMs: 5000 }));
		await client.connect();
		const bigHtml = `<html><head><title>502 Bad Gateway</title></head><body>${"<p>nginx error page</p>".repeat(2000)}</body></html>`;
		server.overrideResponse = { status: 500, contentType: "text/html; charset=utf-8", body: bigHtml };
		const error = await client.callTool("echo", {}).catch((caught) => caught);
		expectMcpError(error);
		expect(error.kind).toBe("http_error");
		expect((error as { httpStatus?: number }).httpStatus).toBe(500);
		expect(error.message).not.toContain("<");
		expect(error.message).not.toContain("nginx");
		expect(error.message).toContain("HTTP 500");
		// the sanitized data payload never carries an HTML snippet either
		const data = (error as { data?: { bodySnippet?: string } }).data;
		expect(data?.bodySnippet).toBeUndefined();
	});

	test("HTTP error with a plain-text body keeps only a small sanitized snippet in data", async () => {
		const server = await startServer({ responseMode: "json" });
		const client = trackClient(new McpHttpClient({ name: "mock", type: "http", url: server.url, requestTimeoutMs: 5000 }));
		await client.connect();
		server.overrideResponse = { status: 429, contentType: "text/plain", body: `rate limited authorization: Bearer abcdef_secret_token api_key=sk-test1234567890 ${"x".repeat(5000)}` };
		const error = await client.callTool("echo", {}).catch((caught) => caught);
		expectMcpError(error);
		expect(error.kind).toBe("http_error");
		expect(error.message).not.toContain("rate limited");
		const data = (error as { data?: { bodySnippet?: string } }).data;
		expect(data?.bodySnippet).toBeDefined();
		expect(data?.bodySnippet?.length).toBeLessThanOrEqual(170);
		expect(data?.bodySnippet).not.toContain("abcdef_secret_token");
		expect(data?.bodySnippet).not.toContain("sk-test1234567890");
		expect(data?.bodySnippet).toContain("[redacted]");
	});

	test("invalid JSON in an application/json response is a protocol_error without body content", async () => {
		const server = await startServer({ responseMode: "json" });
		const client = trackClient(new McpHttpClient({ name: "mock", type: "http", url: server.url, requestTimeoutMs: 5000 }));
		await client.connect();
		server.overrideResponse = { status: 200, contentType: "application/json", body: "{not json!!" };
		const error = await client.callTool("echo", {}).catch((caught) => caught);
		expectMcpError(error);
		expect(error.kind).toBe("protocol_error");
		expect(error.message).not.toContain("{not json");
	});

	test("unexpected content-type is a protocol_error", async () => {
		const server = await startServer({ responseMode: "json" });
		const client = trackClient(new McpHttpClient({ name: "mock", type: "http", url: server.url, requestTimeoutMs: 5000 }));
		await client.connect();
		server.overrideResponse = { status: 200, contentType: "text/plain", body: "hello" };
		const error = await client.callTool("echo", {}).catch((caught) => caught);
		expectMcpError(error);
		expect(error.kind).toBe("protocol_error");
		expect(error.message).toContain("content-type");
	});

	test("URL credentials and query tokens never appear in error messages", async () => {
		const server = await startServer({ responseMode: "json" });
		const url = new URL(server.url);
		url.username = "testuser";
		url.password = "supersecretpw";
		url.search = "?token=verysecrettoken";
		const client = trackClient(new McpHttpClient({
			name: "mock",
			type: "http",
			url: url.href,
			requestTimeoutMs: 5000,
		}));
		// userinfo is converted to a Basic authorization header and reaches the server
		await client.connect();
		const initializePost = server.requestsWithMethod("initialize")[0];
		expect(initializePost?.headers.authorization).toBe(`Basic ${Buffer.from("testuser:supersecretpw").toString("base64")}`);

		server.overrideResponse = { status: 500, contentType: "text/plain", body: "boom" };
		const error = await client.callTool("echo", {}).catch((caught) => caught);
		expectMcpError(error);
		expect(error.message).not.toContain("supersecretpw");
		expect(error.message).not.toContain("verysecrettoken");
		expect(error.message).not.toContain("testuser");
	});

	test("network error messages are scrubbed of URL credentials", async () => {
		// nothing listens here; undici includes the URL in construction errors
		// for credentialed URLs, so this exercises the scrubbing path directly.
		const client = trackClient(new McpHttpClient({
			name: "dead",
			type: "http",
			url: "http://user:pw12345@127.0.0.1:1/mcp?token=abc12345",
			connectTimeoutMs: 1500,
		}));
		const error = await client.connect().catch((caught) => caught);
		expectMcpError(error);
		expect(error.message).not.toContain("pw12345");
		expect(error.message).not.toContain("abc12345");
	});

	test("custom headers arrive but cannot override protocol-critical headers", async () => {
		const server = await startServer({ responseMode: "json" });
		const client = trackClient(new McpHttpClient({
			name: "mock",
			type: "http",
			url: server.url,
			headers: {
				authorization: "Bearer test-token",
				"x-custom": "custom-value",
				accept: "text/html",
				"content-type": "text/plain",
				"mcp-session-id": "forged",
			},
			requestTimeoutMs: 5000,
		}));
		await client.connect();
		const post = server.requestsWithMethod("initialize")[0];
		expect(post?.headers.authorization).toBe("Bearer test-token");
		expect(post?.headers["x-custom"]).toBe("custom-value");
		// protected headers are enforced by the client
		expect(post?.headers.accept).toContain("text/event-stream");
		expect(post?.headers.accept).not.toContain("text/html");
		expect(post?.headers["content-type"]).toContain("application/json");
		expect(post?.headers["mcp-session-id"]).toBeUndefined();
		// and the real session id wins on subsequent requests
		const initialized = server.requestsWithMethod("notifications/initialized")[0];
		expect(initialized?.headers["mcp-session-id"]).toBe("sess-1");
	});
});

describe("McpClientManager and factory over HTTP", () => {
	test("createMcpClient picks the right implementation per transport", async () => {
		const server = await startServer();
		const httpClient = createMcpClient({ name: "x", type: "http", url: server.url });
		expect(httpClient).toBeInstanceOf(McpHttpClient);
		const stdioClient = createMcpClient({ name: "y", command: process.execPath });
		expect(stdioClient).toBeInstanceOf(McpClient);
		// url without an explicit type still resolves to the HTTP transport
		expect(createMcpClient({ name: "z", url: server.url })).toBeInstanceOf(McpHttpClient);
		// streamable-http is an alias; explicit sse selects the legacy transport
		expect(createMcpClient({ name: "w", type: "streamable-http", url: server.url })).toBeInstanceOf(McpHttpClient);
		expect(createMcpClient({ name: "legacy", type: "sse", url: server.url })).toBeInstanceOf(McpLegacySseClient);
	});

	test("manager discovers tools and calls them over the HTTP transport", async () => {
		const server = await startServer({ responseMode: "json" });
		const manager = new McpClientManager([{ name: "mock", type: "http", url: server.url, requestTimeoutMs: 5000 }]);
		cleanup.push(() => manager.closeAll());
		const discovery = await manager.discoverTools();
		expect(discovery.errors).toEqual([]);
		expect(discovery.tools.map((binding) => binding.toolName).sort()).toEqual(["alpha", "beta", "echo", "fail", "gamma", "slow"]);
		const echoBinding = discovery.tools.find((binding) => binding.toolName === "echo");
		expect(echoBinding).toBeDefined();
		const result = await manager.callTool(echoBinding!.exposedName, { text: "manager" });
		expect(result.text).toBe("echo:manager");
		expect(result.structuredContent).toEqual({ echoed: "manager" });
		const statuses = manager.serverStatuses();
		expect(statuses[0]?.connected).toBe(true);
		expect(statuses[0]?.toolCount).toBe(6);
	});

	test("manager discovery also works in SSE mode", async () => {
		const server = await startServer({ responseMode: "sse" });
		const manager = new McpClientManager([{ name: "mock", type: "http", url: server.url, requestTimeoutMs: 5000 }]);
		cleanup.push(() => manager.closeAll());
		const discovery = await manager.discoverTools();
		expect(discovery.errors).toEqual([]);
		expect(discovery.tools).toHaveLength(6);
	});

	test("config validation rejects unsupported or incomplete configs", () => {
		expect(() => createMcpClient({ name: "bad", type: "bogus" as never, url: "http://127.0.0.1/x" })).toThrow(/unsupported/);
		expect(() => createMcpClient({ name: "bad2" })).toThrow(/empty command/);
		expect(() => createMcpClient({ name: "bad3", type: "http" })).toThrow(/empty url/);
		expect(() => createMcpClient({ name: "bad4", type: "http", url: "not a url" })).toThrow(/invalid url/);
		expect(() => createMcpClient({ name: "bad5", type: "http", url: "ftp://example.com/x" })).toThrow(/http or https/);
		expect(() => createMcpClient({ name: "bad6", type: "http", url: "http://x/", headers: { a: 1 as never } })).toThrow(/headers values must be strings/);
		expect(() => createMcpClient({ name: "bad7", type: "http", url: "http://x/", headers: { "bad header": "x" } })).toThrow(/invalid HTTP header name/);
		expect(() => createMcpClient({ name: "bad8", type: "http", url: "http://x/", headers: { "x-test": "one\r\nInjected: yes" } })).toThrow(/CR\/LF\/NUL/);
	});

	test("stdio client rejects http configs and vice versa", () => {
		expect(() => new McpClient({ name: "x", type: "http", url: "http://127.0.0.1/x" })).toThrow(/stdio transport/);
		expect(() => new McpHttpClient({ name: "x", command: "echo" })).toThrow(/HTTP transport/);
	});

	test("client can reconnect with a fresh session after close", async () => {
		const server = await startServer({ responseMode: "json" });
		const client = trackClient(new McpHttpClient({ name: "mock", type: "http", url: server.url, requestTimeoutMs: 5000 }));
		await client.connect();
		expect(client.sessionId).toBe("sess-1");
		await client.close();
		expect(client.state).toBe("closed");
		await client.connect();
		expect(client.state).toBe("ready");
		expect(client.sessionId).toBe("sess-2");
		const result = await client.callTool("echo", { text: "reconnected" });
		expect(JSON.stringify(result.content)).toContain("echo:reconnected");
	});
});

describe("shared pagination guards", () => {
	test("a repeated pagination cursor is a protocol_error", async () => {
		const { listAllMcpTools } = await import("../../packages/mcp/src/index");
		const requestFn = <T,>(method: string, params?: unknown): Promise<T> => {
			void method;
			void params;
			return Promise.resolve({ tools: [{ name: "x" }], nextCursor: "same" } as T);
		};
		const error = await listAllMcpTools(requestFn, "fake").catch((caught: unknown) => caught);
		expectMcpError(error);
		expect(error.kind).toBe("protocol_error");
		expect(error.message).toContain("repeated");
	});

	test("an endless stream of distinct cursors hits the pagination limit", async () => {
		const { listAllMcpTools } = await import("../../packages/mcp/src/index");
		let counter = 0;
		const requestFn = <T,>(method: string, params?: unknown): Promise<T> => {
			void method;
			void params;
			counter += 1;
			return Promise.resolve({ tools: [{ name: "x" }], nextCursor: `c${counter}` } as T);
		};
		const error = await listAllMcpTools(requestFn, "fake", { maxPages: 5 }).catch((caught: unknown) => caught);
		expectMcpError(error);
		expect(error.kind).toBe("protocol_error");
		expect(error.message).toContain("pagination limit");
	});

	test("malformed initialize, tool, resource, and prompt shapes are strict protocol errors", async () => {
		const { listMcpPromptsPage, listMcpResourcesPage } = await import("../../packages/mcp/src/index");
		const missingResources = <T,>(): Promise<T> => Promise.resolve({} as T);
		const missingResourcesError = await listMcpResourcesPage(missingResources, "fake", undefined).catch((caught: unknown) => caught);
		expectMcpError(missingResourcesError);
		expect(missingResourcesError.kind).toBe("protocol_error");
		expect(missingResourcesError.message).toContain("resources array");

		const { listMcpToolsPage, parseMcpInitializeResult } = await import("../../packages/mcp/src/index");
		expect(() => parseMcpInitializeResult({ protocolVersion: "2024-11-05", capabilities: {} }, "fake", "2024-11-05"))
			.toThrow("malformed initialize result");

		const badTools = <T,>(): Promise<T> => Promise.resolve({ tools: [{ description: "missing name" }] } as T);
		const badToolsError = await listMcpToolsPage(badTools, "fake", undefined).catch((caught: unknown) => caught);
		expectMcpError(badToolsError);
		expect(badToolsError.kind).toBe("protocol_error");
		expect(badToolsError.message).toContain("malformed tool entries");

		const badResource = <T,>(): Promise<T> => Promise.resolve({ resources: [{ name: "missing-uri" }] } as T);
		const badResourceError = await listMcpResourcesPage(badResource, "fake", undefined).catch((caught: unknown) => caught);
		expectMcpError(badResourceError);
		expect(badResourceError.kind).toBe("protocol_error");
		expect(badResourceError.message).toContain("malformed resource entries");

		const unnamedResource = <T,>(): Promise<T> => Promise.resolve({ resources: [{ uri: "test://valid-but-unnamed" }] } as T);
		const unnamedResourceError = await listMcpResourcesPage(unnamedResource, "fake", undefined).catch((caught: unknown) => caught);
		expectMcpError(unnamedResourceError);
		expect(unnamedResourceError.kind).toBe("protocol_error");

		const badPrompt = <T,>(): Promise<T> => Promise.resolve({ prompts: [{ name: "bad", arguments: [{ description: "missing name" }] }] } as T);
		const badPromptError = await listMcpPromptsPage(badPrompt, "fake", undefined).catch((caught: unknown) => caught);
		expectMcpError(badPromptError);
		expect(badPromptError.kind).toBe("protocol_error");
		expect(badPromptError.message).toContain("malformed prompt entries");

		const { getMcpPrompt, readMcpResource } = await import("../../packages/mcp/src/index");
		const emptyContents = <T,>(): Promise<T> => Promise.resolve({ contents: [{ uri: "test://empty" }] } as T);
		const emptyContentsError = await readMcpResource(emptyContents, "fake", "test://empty").catch((caught: unknown) => caught);
		expectMcpError(emptyContentsError);
		expect(emptyContentsError.kind).toBe("protocol_error");

		const badMessage = <T,>(): Promise<T> => Promise.resolve({ messages: [{ role: "system", content: { type: "text", text: "wrong role" } }] } as T);
		const badMessageError = await getMcpPrompt(badMessage, "fake", "review").catch((caught: unknown) => caught);
		expectMcpError(badMessageError);
		expect(badMessageError.kind).toBe("protocol_error");
	});
});


describe("McpCircuitBreaker", () => {
	test("half-open admits exactly one probe and closes after that probe succeeds", async () => {
		const breaker = new McpCircuitBreaker("unit", { failureThreshold: 1, openDurationMs: 35 });
		await expect(breaker.execute(async () => {
			throw new Error("connectivity failure");
		})).rejects.toThrow("connectivity failure");
		expect(breaker.state).toBe("open");

		let fastFailInvoked = false;
		await expect(breaker.execute(async () => {
			fastFailInvoked = true;
		})).rejects.toThrow(/circuit/);
		expect(fastFailInvoked).toBe(false);

		await new Promise((resolve) => setTimeout(resolve, 50));
		let finishProbe!: () => void;
		const probe = breaker.execute(() => new Promise<void>((resolve) => {
			finishProbe = resolve;
		}));
		expect(breaker.state).toBe("half_open");
		let concurrentInvoked = false;
		await expect(breaker.execute(async () => {
			concurrentInvoked = true;
		})).rejects.toThrow(/single probe/);
		expect(concurrentInvoked).toBe(false);
		finishProbe();
		await probe;
		expect(breaker.state).toBe("closed");
		await breaker.execute(async () => undefined);
	});

	test("well-formed server errors prove connectivity while caller cancellation is neutral", async () => {
		const breaker = new McpCircuitBreaker("unit", { failureThreshold: 2, openDurationMs: 100 });
		await expect(breaker.execute(async () => {
			throw new Error("connectivity failure");
		})).rejects.toThrow("connectivity failure");
		expect(breaker.consecutiveFailures).toBe(1);
		await expect(breaker.execute(async () => {
			throw new McpError("server_error", "application-level failure");
		})).rejects.toThrow("application-level failure");
		expect(breaker.consecutiveFailures).toBe(0);

		await expect(breaker.execute(async () => {
			throw new Error("connectivity failure");
		})).rejects.toThrow("connectivity failure");
		await expect(breaker.execute(async () => {
			throw new McpError("request_cancelled", "caller cancellation");
		})).rejects.toThrow("caller cancellation");
		expect(breaker.consecutiveFailures).toBe(1);
		expect(breaker.state).toBe("closed");
	});

	test("a caller-cancelled half-open probe releases the probe slot without changing breaker state", async () => {
		const breaker = new McpCircuitBreaker("unit", { failureThreshold: 1, openDurationMs: 80 });
		await expect(breaker.execute(async () => {
			throw new Error("connectivity failure");
		})).rejects.toThrow("connectivity failure");
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(breaker.state).toBe("half_open");
		await expect(breaker.execute(async () => {
			throw new McpError("request_cancelled", "caller cancellation");
		})).rejects.toThrow("caller cancellation");
		expect(breaker.state).toBe("half_open");
		expect(breaker.consecutiveFailures).toBe(1);
		await breaker.execute(async () => undefined);
		expect(breaker.state).toBe("closed");
	});

	test("no-op connect() on ready state must not reset the breaker failure count (streamable-HTTP regression)", async () => {
		// 回归背景:streamable HTTP 无持久连接,server 死后客户端永远停在 ready;
		// manager 每次 callServerTool 前 connect() 无操作成功,若经 breaker.execute
		// 则 recordConnectivitySuccess 清零 failureCount——熔断永不打开。
		const { wrapMcpClientWithResilience } = await import("../../packages/mcp/src/index");
		const initResult = { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "fake", version: "0" } };
		const inner = {
			serverName: "fake-http",
			state: "ready" as const,
			initializeResult: initResult,
			serverCapabilities: {},
			lastError: null,
			getStderrTail: () => "",
			getStdoutNoiseTail: () => "",
			async connect() {
				// 模拟 streamable HTTP 的 ready 态无操作成功:零网络往返。
				return initResult;
			},
			async close() {},
			async request() { throw new Error("connectivity failure"); },
			async ping() { throw new Error("connectivity failure"); },
			async listToolsPage() { throw new Error("connectivity failure"); },
			async listTools() { throw new Error("connectivity failure"); },
			async callTool() { throw new Error("connectivity failure"); },
		};
		const resilient = wrapMcpClientWithResilience(inner as never, { failureThreshold: 3, openDurationMs: 5000 });
		// manager 模式:每次调用前 connect()。三次失败必须熔断。
		for (let round = 0; round < 3; round++) {
			await resilient.connect();
			await expect(resilient.callTool("probe", { round })).rejects.toThrow("connectivity failure");
		}
		expect(resilient.circuitState).toBe("open");
		// 熔断后 fast-fail:第四次 probe 在 admit 阶段被拒绝,不触网。
		await expect(resilient.callTool("probe", { round: 3 })).rejects.toThrow(/circuit/);
	});
});
