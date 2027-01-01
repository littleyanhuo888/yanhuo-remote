import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * In-process mock MCP server speaking the Streamable HTTP transport.
 * Used by tests/unit/mcp-http.test.ts — never binds anything but 127.0.0.1
 * and never talks to the network itself.
 */

export type MockResponseMode = "json" | "sse";

export interface MockHttpMcpServerOptions {
	responseMode?: MockResponseMode;
	/** Whether initialize responses carry an Mcp-Session-Id header (default true). */
	useSessions?: boolean;
	/** Whether non-initialize requests without/unknown session ids are rejected 400/404 (default: same as useSessions). */
	requireSession?: boolean;
	/** DELETE behavior: 200 accept or 405 reject (default accept). */
	deleteBehavior?: "accept" | "reject";
}

export interface RecordedRequest {
	method: string;
	url: string;
	headers: http.IncomingHttpHeaders;
	bodyText: string;
	rpcMethod?: string;
	rpcId?: string | number;
	isNotification: boolean;
	isResponse: boolean;
	params?: unknown;
}

export interface OverrideResponse {
	status: number;
	contentType: string;
	body: string;
}

interface SessionState {
	id: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function wait(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export class MockHttpMcpServer {
	/** Mutable behavior knobs — tests flip these between requests. */
	responseMode: MockResponseMode;
	useSessions: boolean;
	requireSession: boolean;
	deleteBehavior: "accept" | "reject";
	/** When set, every POST gets this raw response instead of normal handling. */
	overrideResponse: OverrideResponse | null = null;
	/** SSE extras: send a server notification before the final response. */
	sseSendNotification = false;
	/** SSE extras: send a server ping request before the final response. */
	sseSendPing = false;
	/** SSE extras: split writes mid-event and include keepalive comments. */
	sseChunked = true;
	/** Delay of the "slow" tool in ms. */
	slowToolMs = 3000;

	readonly requests: RecordedRequest[] = [];
	readonly cancellations: Array<{ requestId: unknown; reason?: unknown }> = [];
	readonly clientResponses: Array<Record<string, unknown>> = [];
	initializeCount = 0;
	deleteCount = 0;
	lastDeleteSessionId: string | null = null;

	private readonly server: http.Server;
	private readonly sessions = new Map<string, SessionState>();
	private sessionCounter = 0;
	private serverPingCounter = 0;
	private readonly sockets = new Set<import("node:net").Socket>();

	private constructor(server: http.Server) {
		this.server = server;
		this.responseMode = "json";
		this.useSessions = true;
		this.requireSession = true;
		this.deleteBehavior = "accept";
	}

	static async start(options: MockHttpMcpServerOptions = {}): Promise<MockHttpMcpServer> {
		const server = http.createServer();
		const mock = new MockHttpMcpServer(server);
		mock.responseMode = options.responseMode ?? "json";
		mock.useSessions = options.useSessions ?? true;
		mock.requireSession = options.requireSession ?? mock.useSessions;
		mock.deleteBehavior = options.deleteBehavior ?? "accept";
		server.on("connection", (socket) => {
			mock.sockets.add(socket);
			socket.on("close", () => mock.sockets.delete(socket));
		});
		server.on("request", (req, res) => {
			// Clients aborting in-flight requests (timeout/cancel tests) must not
			// crash the fixture with unhandled response errors.
			res.on("error", () => undefined);
			void mock.handleRequest(req, res).catch(() => {
				try {
					if (!res.headersSent) res.writeHead(500);
					res.end();
				} catch {}
			});
		});
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => resolve());
		});
		return mock;
	}

	get url(): string {
		const address = this.server.address() as AddressInfo;
		return `http://127.0.0.1:${address.port}/mcp`;
	}

	/** Drop all sessions: subsequent requests carrying them get HTTP 404. */
	expireSessions(): void {
		this.sessions.clear();
	}

	requestsWithMethod(rpcMethod: string): RecordedRequest[] {
		return this.requests.filter((entry) => entry.rpcMethod === rpcMethod);
	}

	async close(): Promise<void> {
		for (const socket of [...this.sockets]) {
			try {
				socket.destroy();
			} catch {}
		}
		await new Promise<void>((resolve) => {
			this.server.close(() => resolve());
			setTimeout(() => resolve(), 500).unref();
		});
	}

	private readBody(req: http.IncomingMessage): Promise<string> {
		return new Promise((resolve, reject) => {
			const chunks: Buffer[] = [];
			req.on("data", (chunk: Buffer) => chunks.push(chunk));
			req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
			req.on("error", reject);
		});
	}

	private sessionIdFrom(req: http.IncomingMessage): string {
		const header = req.headers["mcp-session-id"];
		return typeof header === "string" ? header : "";
	}

	private writeJson(res: http.ServerResponse, status: number, payload: unknown, extraHeaders: Record<string, string> = {}): void {
		res.writeHead(status, { "content-type": "application/json", ...extraHeaders });
		res.end(JSON.stringify(payload));
	}

	private writeEmpty(res: http.ServerResponse, status: number, extraHeaders: Record<string, string> = {}): void {
		res.writeHead(status, extraHeaders);
		res.end();
	}

	private sseEvent(message: unknown): string {
		return `event: message\ndata: ${JSON.stringify(message)}\n\n`;
	}

	/** Write an SSE response, optionally chunk-split with keepalive comments. */
	private async writeSse(res: http.ServerResponse, events: string[], headers: Record<string, string>): Promise<void> {
		res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", ...headers });
		if (this.sseChunked) {
			// Comment lines must start at a line boundary — write it before the
			// first event, never in the middle of one.
			res.write(": keepalive\n\n");
		}
		for (let index = 0; index < events.length; index++) {
			const event = events[index]!;
			if (this.sseChunked) {
				// Split each event mid-line at an arbitrary byte point; the
				// incremental parser must reassemble it across chunks.
				const cut = Math.max(1, Math.floor(event.length / 2));
				res.write(event.slice(0, cut));
				await wait(2);
				res.write(event.slice(cut));
				await wait(2);
			} else {
				res.write(event);
			}
		}
		res.end();
	}

	private toolPages(cursor: string | undefined): { tools: unknown[]; nextCursor?: string } | { error: string } {
		const alpha = { name: "alpha", description: "Alpha tool", inputSchema: { type: "object", properties: {} } };
		const beta = { name: "beta", description: "Beta tool", inputSchema: { type: "object", properties: {} } };
		const gamma = { name: "gamma", description: "Gamma tool", inputSchema: { type: "object", properties: {} } };
		const echo = {
			name: "echo",
			description: "Echo text",
			inputSchema: { type: "object", properties: { text: { type: "string" } } },
		};
		const fail = { name: "fail", description: "Always returns an error result", inputSchema: { type: "object", properties: {} } };
		const slow = { name: "slow", description: "Responds slowly", inputSchema: { type: "object", properties: { ms: { type: "number" } } } };
		if (!cursor) return { tools: [alpha, beta], nextCursor: "p2" };
		if (cursor === "p2") return { tools: [gamma, echo], nextCursor: "p3" };
		if (cursor === "p3") return { tools: [fail, slow] };
		return { error: `unknown cursor ${cursor}` };
	}

	private rpcResult(id: string | number, result: unknown): Record<string, unknown> {
		return { jsonrpc: "2.0", id, result };
	}

	private rpcError(id: string | number, code: number, message: string): Record<string, unknown> {
		return { jsonrpc: "2.0", id, error: { code, message } };
	}

	/** Produce the JSON-RPC response message for a request, or null if it must be delayed. */
	private async respondToRpc(method: string, params: unknown, id: string | number): Promise<Record<string, unknown>> {
		if (method === "initialize") {
			this.initializeCount += 1;
			return this.rpcResult(id, {
				protocolVersion: "2025-06-18",
				capabilities: { tools: {}, resources: {}, prompts: {} },
				serverInfo: { name: "mock-http-mcp", version: "1.0.0" },
			});
		}
		if (method === "ping") return this.rpcResult(id, {});
		if (method === "tools/list") {
			const cursor = isRecord(params) && typeof params.cursor === "string" ? params.cursor : undefined;
			const page = this.toolPages(cursor);
			if ("error" in page) return this.rpcError(id, -32602, page.error);
			const result: Record<string, unknown> = { tools: page.tools };
			if (page.nextCursor) result.nextCursor = page.nextCursor;
			return this.rpcResult(id, result);
		}
		if (method === "tools/call") {
			const name = isRecord(params) ? params.name : undefined;
			const args = isRecord(params) && isRecord(params.arguments) ? params.arguments : {};
			if (name === "echo") {
				return this.rpcResult(id, {
					content: [{ type: "text", text: `echo:${String(args.text ?? "")}` }],
					structuredContent: { echoed: args.text ?? "" },
				});
			}
			if (name === "fail") {
				return this.rpcResult(id, {
					content: [{ type: "text", text: "intentional tool failure" }],
					isError: true,
				});
			}
			if (name === "slow") {
				const ms = typeof args.ms === "number" ? args.ms : this.slowToolMs;
				await wait(ms);
				return this.rpcResult(id, { content: [{ type: "text", text: "slow-done" }] });
			}
			return this.rpcError(id, -32602, `unknown tool ${String(name)}`);
		}
		if (method === "resources/list") {
			const cursor = isRecord(params) && typeof params.cursor === "string" ? params.cursor : undefined;
			if (!cursor) {
				return this.rpcResult(id, {
					resources: [
						{ uri: "test://readme", name: "readme", description: "Readme resource", mimeType: "text/plain" },
						{ uri: "test://config", name: "config", description: "JSON config", mimeType: "application/json" },
					],
					nextCursor: "r2",
				});
			}
			if (cursor === "r2") {
				return this.rpcResult(id, {
					resources: [{ uri: "test://binary", name: "binary", mimeType: "application/octet-stream" }],
				});
			}
			return this.rpcError(id, -32602, `unknown resource cursor ${cursor}`);
		}
		if (method === "resources/read") {
			const uri = isRecord(params) ? params.uri : undefined;
			if (uri === "test://readme") {
				return this.rpcResult(id, { contents: [{ uri, mimeType: "text/plain", text: "hello from resource" }] });
			}
			if (uri === "test://config") {
				return this.rpcResult(id, { contents: [{ uri, mimeType: "application/json", text: "{\"enabled\":true}" }] });
			}
			if (uri === "test://binary") {
				return this.rpcResult(id, { contents: [{ uri, mimeType: "application/octet-stream", blob: "AAEC" }] });
			}
			return this.rpcError(id, -32602, `unknown resource ${String(uri)}`);
		}
		if (method === "prompts/list") {
			return this.rpcResult(id, {
				prompts: [{
					name: "review",
					description: "Review a file",
					arguments: [{ name: "path", description: "File path", required: true }],
				}],
			});
		}
		if (method === "prompts/get") {
			const name = isRecord(params) ? params.name : undefined;
			const args = isRecord(params) && isRecord(params.arguments) ? params.arguments : {};
			if (name !== "review") return this.rpcError(id, -32602, `unknown prompt ${String(name)}`);
			return this.rpcResult(id, {
				description: "Review prompt",
				messages: [{
					role: "user",
					content: { type: "text", text: `Please review ${String(args.path ?? "<missing>")}` },
				}],
			});
		}
		return this.rpcError(id, -32601, `method not found: ${method}`);
	}

	private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const recorded: RecordedRequest = {
			method: req.method ?? "",
			url: req.url ?? "",
			headers: { ...req.headers },
			bodyText: "",
			isNotification: false,
			isResponse: false,
		};

		if (req.method === "DELETE") {
			this.deleteCount += 1;
			this.lastDeleteSessionId = this.sessionIdFrom(req) || null;
			const sessionId = this.sessionIdFrom(req);
			if (sessionId) this.sessions.delete(sessionId);
			this.requests.push(recorded);
			if (this.deleteBehavior === "reject") this.writeEmpty(res, 405);
			else this.writeEmpty(res, 200);
			return;
		}

		if (req.method !== "POST") {
			this.requests.push(recorded);
			this.writeEmpty(res, 405);
			return;
		}

		const bodyText = await this.readBody(req);
		recorded.bodyText = bodyText;

		if (this.overrideResponse) {
			this.requests.push(recorded);
			res.writeHead(this.overrideResponse.status, { "content-type": this.overrideResponse.contentType });
			res.end(this.overrideResponse.body);
			return;
		}

		let frame: unknown;
		try {
			frame = JSON.parse(bodyText);
		} catch {
			this.requests.push(recorded);
			this.writeJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
			return;
		}

		if (!isRecord(frame)) {
			this.requests.push(recorded);
			this.writeJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } });
			return;
		}

		const id = typeof frame.id === "string" || typeof frame.id === "number" ? frame.id : undefined;
		const method = typeof frame.method === "string" ? frame.method : undefined;
		if (method) recorded.rpcMethod = method;
		if (id !== undefined) recorded.rpcId = id;
		if (frame.params !== undefined) recorded.params = frame.params;
		recorded.isNotification = id === undefined && Boolean(method);
		recorded.isResponse = id !== undefined && !method && (Object.hasOwn(frame, "result") || Object.hasOwn(frame, "error"));
		this.requests.push(recorded);

		// Session enforcement (initialize is exempt per spec).
		const sessionId = this.sessionIdFrom(req);
		if (this.requireSession && method !== "initialize") {
			if (!sessionId) {
				this.writeEmpty(res, 400);
				return;
			}
			if (!this.sessions.has(sessionId)) {
				this.writeEmpty(res, 404);
				return;
			}
		}

		// Notifications: accept, track cancellations, no body.
		if (recorded.isNotification) {
			if (method === "notifications/cancelled" && isRecord(frame.params)) {
				this.cancellations.push({ requestId: frame.params.requestId, reason: frame.params.reason });
			}
			this.writeEmpty(res, 202);
			return;
		}

		// Responses to server-initiated requests: accept, record, no body.
		if (recorded.isResponse) {
			this.clientResponses.push(frame);
			this.writeEmpty(res, 202);
			return;
		}

		if (id === undefined || !method) {
			this.writeJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } });
			return;
		}

		// Assign a session on initialize.
		const extraHeaders: Record<string, string> = {};
		let sessionForResponse: SessionState | null = null;
		if (method === "initialize" && this.useSessions) {
			this.sessionCounter += 1;
			sessionForResponse = { id: `sess-${this.sessionCounter}` };
			this.sessions.set(sessionForResponse.id, sessionForResponse);
			extraHeaders["mcp-session-id"] = sessionForResponse.id;
		}

		if (this.responseMode === "json") {
			const reply = await this.respondToRpc(method, frame.params, id);
			this.writeJson(res, 200, reply, extraHeaders);
			return;
		}

		// SSE mode: optional leading notification/ping, then the response.
		const events: string[] = [];
		if (this.sseSendNotification) {
			events.push(this.sseEvent({
				jsonrpc: "2.0",
				method: "notifications/message",
				params: { level: "info", data: "working on it" },
			}));
		}
		if (this.sseSendPing) {
			this.serverPingCounter += 1;
			events.push(this.sseEvent({
				jsonrpc: "2.0",
				id: `srv-ping-${this.serverPingCounter}`,
				method: "ping",
			}));
		}
		// In SSE mode the delay happens inside the stream for the slow tool.
		const replyPromise = this.respondToRpc(method, frame.params, id);
		if (method === "tools/call" && isRecord(frame.params) && frame.params.name === "slow") {
			// Flush the leading events first so the stream is visibly open.
			res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", ...extraHeaders });
			for (const event of events) res.write(event);
			const reply = await replyPromise;
			res.write(this.sseEvent(reply));
			res.end();
			return;
		}
		const reply = await replyPromise;
		events.push(this.sseEvent(reply));
		await this.writeSse(res, events, extraHeaders);
	}
}

export interface LegacyRecordedPost {
  sessionId: string;
  headers: http.IncomingHttpHeaders;
  bodyText: string;
  rpcMethod?: string;
  rpcId?: string | number;
  isNotification: boolean;
  isResponse: boolean;
  params?: unknown;
}

interface LegacySseSession {
  id: string;
  response: http.ServerResponse | null;
  eventCounter: number;
}

/**
 * Real loopback server for the legacy MCP HTTP+SSE transport (2024-11-05).
 * It intentionally uses actual HTTP, actual SSE framing, POSTed JSON-RPC and
 * resumable event ids; tests must not confuse it with the newer Streamable
 * HTTP fixture above.
 */
export class MockLegacySseMcpServer {
  readonly posts: LegacyRecordedPost[] = [];
  readonly notifications: Array<Record<string, unknown>> = [];
  readonly clientResponses: Array<Record<string, unknown>> = [];
  readonly lastEventIdHeaders: Array<string | null> = [];
  initializeCount = 0;
  /** Optional delay before JSON-RPC responses are written to the SSE stream. */
  rpcDelayMs = 0;

  private readonly server: http.Server;
  private readonly sockets = new Set<import("node:net").Socket>();
  private readonly sessions = new Map<string, LegacySseSession>();
  private readonly sessionIdByEventId = new Map<string, string>();
  private sessionCounter = 0;

  private constructor(server: http.Server) {
    this.server = server;
  }

  static async start(): Promise<MockLegacySseMcpServer> {
    const server = http.createServer();
    const mock = new MockLegacySseMcpServer(server);
    server.on("connection", (socket) => {
      mock.sockets.add(socket);
      socket.on("close", () => mock.sockets.delete(socket));
    });
    server.on("request", (req, res) => {
      res.on("error", () => undefined);
      void mock.handleRequest(req, res).catch(() => {
        try {
          if (!res.headersSent) res.writeHead(500);
          res.end();
        } catch {}
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    return mock;
  }

  get url(): string {
    const address = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${address.port}/sse`;
  }

  get connectionCount(): number {
    return [...this.sessions.values()].filter((session) => session.response).length;
  }

  sessionIds(): string[] {
    return [...this.sessions.keys()];
  }

  postsWithMethod(method: string): LegacyRecordedPost[] {
    return this.posts.filter((post) => post.rpcMethod === method);
  }

  /** Gracefully EOF every current event stream, as a network/server restart would. */
  closeEventStreams(): void {
    for (const session of this.sessions.values()) {
      const response = session.response;
      if (!response) continue;
      session.response = null;
      try {
        response.end();
      } catch {}
    }
  }

  /** Simulate a server restart that loses every logical legacy session. */
  expireSessionsAndCloseStreams(): void {
    this.closeEventStreams();
    this.sessions.clear();
    this.sessionIdByEventId.clear();
  }

  /** Destroy the underlying sockets without a clean EOF. */
  destroyEventStreams(): void {
    for (const session of this.sessions.values()) {
      const response = session.response;
      if (!response) continue;
      session.response = null;
      try {
        response.socket?.destroy();
      } catch {}
    }
  }

  /** Inject malformed data followed by EOF; clients must ignore/reconnect, never crash. */
  injectMalformedAndClose(kind: "invalid-json" | "half-frame" = "invalid-json"): void {
    for (const session of this.sessions.values()) {
      const response = session.response;
      if (!response) continue;
      try {
        if (kind === "invalid-json") {
          response.write("event: message\ndata: {not-valid-json\n\n");
        } else {
          response.write("event: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notificat");
        }
        session.response = null;
        response.end();
      } catch {}
    }
  }

  async close(): Promise<void> {
    for (const session of this.sessions.values()) {
      try {
        session.response?.socket?.destroy();
      } catch {}
      session.response = null;
    }
    for (const socket of [...this.sockets]) {
      try {
        socket.destroy();
      } catch {}
    }
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      setTimeout(() => resolve(), 500).unref();
    });
  }

  private readBody(req: http.IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });
  }

  private frame(type: string, data: string, id?: string): string {
    return `${id !== undefined ? `id: ${id}\n` : ""}event: ${type}\ndata: ${data}\n\n`;
  }

  private sendMessage(session: LegacySseSession, message: Record<string, unknown>): void {
    const response = session.response;
    if (!response) return;
    session.eventCounter += 1;
    const eventId = `${session.id}:${session.eventCounter}`;
    this.sessionIdByEventId.set(eventId, session.id);
    try {
      response.write(this.frame("message", JSON.stringify(message), eventId));
    } catch {}
  }

  private rpcResult(id: string | number, result: unknown): Record<string, unknown> {
    return { jsonrpc: "2.0", id, result };
  }

  private rpcError(id: string | number, code: number, message: string): Record<string, unknown> {
    return { jsonrpc: "2.0", id, error: { code, message } };
  }

  private respondToRpc(method: string, params: unknown, id: string | number): Record<string, unknown> {
    if (method === "initialize") {
      this.initializeCount += 1;
      return this.rpcResult(id, {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {}, resources: {}, prompts: {} },
        serverInfo: { name: "mock-legacy-sse-mcp", version: "1.0.0" },
      });
    }
    if (method === "ping") return this.rpcResult(id, {});
    if (method === "tools/list") {
      return this.rpcResult(id, {
        tools: [{
          name: "echo",
          description: "Echo text through legacy SSE",
          inputSchema: { type: "object", properties: { text: { type: "string" } } },
        }],
      });
    }
    if (method === "tools/call") {
      const name = isRecord(params) ? params.name : undefined;
      const args = isRecord(params) && isRecord(params.arguments) ? params.arguments : {};
      if (name !== "echo") return this.rpcError(id, -32602, `unknown tool ${String(name)}`);
      return this.rpcResult(id, {
        content: [{ type: "text", text: `legacy-echo:${String(args.text ?? "")}` }],
        structuredContent: { echoed: args.text ?? "" },
      });
    }
    if (method === "resources/list") {
      const cursor = isRecord(params) && typeof params.cursor === "string" ? params.cursor : undefined;
      if (!cursor) {
        return this.rpcResult(id, {
          resources: [
            { uri: "legacy://readme", name: "readme", description: "Readme", mimeType: "text/plain" },
            { uri: "legacy://config", name: "config", mimeType: "application/json" },
          ],
          nextCursor: "legacy-r2",
        });
      }
      if (cursor === "legacy-r2") {
        return this.rpcResult(id, {
          resources: [{ uri: "legacy://binary", name: "binary", mimeType: "application/octet-stream" }],
        });
      }
      return this.rpcError(id, -32602, `unknown resource cursor ${cursor}`);
    }
    if (method === "resources/read") {
      const uri = isRecord(params) ? params.uri : undefined;
      if (uri === "legacy://readme") return this.rpcResult(id, { contents: [{ uri, mimeType: "text/plain", text: "legacy resource text" }] });
      if (uri === "legacy://config") return this.rpcResult(id, { contents: [{ uri, mimeType: "application/json", text: "{\"legacy\":true}" }] });
      if (uri === "legacy://binary") return this.rpcResult(id, { contents: [{ uri, mimeType: "application/octet-stream", blob: "AAEC" }] });
      return this.rpcError(id, -32602, `unknown resource ${String(uri)}`);
    }
    if (method === "prompts/list") {
      return this.rpcResult(id, {
        prompts: [{
          name: "review",
          description: "Review a path",
          arguments: [{ name: "path", description: "Path to review", required: true }],
        }],
      });
    }
    if (method === "prompts/get") {
      const name = isRecord(params) ? params.name : undefined;
      const args = isRecord(params) && isRecord(params.arguments) ? params.arguments : {};
      if (name !== "review") return this.rpcError(id, -32602, `unknown prompt ${String(name)}`);
      return this.rpcResult(id, {
        description: "Legacy review prompt",
        messages: [{
          role: "user",
          content: { type: "text", text: `Review ${String(args.path ?? "<missing>")}` },
        }],
      });
    }
    return this.rpcError(id, -32601, `method not found: ${method}`);
  }

  private openEventStream(req: http.IncomingMessage, res: http.ServerResponse): void {
    const lastEventId = typeof req.headers["last-event-id"] === "string" ? req.headers["last-event-id"] : null;
    this.lastEventIdHeaders.push(lastEventId);
    let session: LegacySseSession | undefined;
    if (lastEventId) {
      const sessionId = this.sessionIdByEventId.get(lastEventId);
      if (sessionId) session = this.sessions.get(sessionId);
    }
    if (!session) {
      this.sessionCounter += 1;
      session = { id: `legacy-${this.sessionCounter}`, response: null, eventCounter: 0 };
      this.sessions.set(session.id, session);
    }
    if (session.response) {
      try {
        session.response.end();
      } catch {}
    }
    session.response = res;
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    res.write(`: legacy keepalive\n\n`);
    const endpointEventId = `${session.id}:endpoint`;
    this.sessionIdByEventId.set(endpointEventId, session.id);
    res.write(this.frame("endpoint", `/messages?sessionId=${encodeURIComponent(session.id)}`, endpointEventId));
    res.socket?.on("close", () => {
      if (session.response === res) session.response = null;
    });
  }

  private async handlePost(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const sessionId = url.searchParams.get("sessionId") ?? "";
    const session = this.sessions.get(sessionId);
    const bodyText = await this.readBody(req);
    const recorded: LegacyRecordedPost = {
      sessionId,
      headers: { ...req.headers },
      bodyText,
      isNotification: false,
      isResponse: false,
    };
    this.posts.push(recorded);
    if (!session) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("unknown legacy MCP session");
      return;
    }
    let frame: unknown;
    try {
      frame = JSON.parse(bodyText);
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }));
      return;
    }
    if (!isRecord(frame)) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } }));
      return;
    }
    const id = typeof frame.id === "string" || typeof frame.id === "number" ? frame.id : undefined;
    const method = typeof frame.method === "string" ? frame.method : undefined;
    if (method) recorded.rpcMethod = method;
    if (id !== undefined) recorded.rpcId = id;
    if (frame.params !== undefined) recorded.params = frame.params;
    recorded.isNotification = id === undefined && Boolean(method);
    recorded.isResponse = id !== undefined && !method && (Object.hasOwn(frame, "result") || Object.hasOwn(frame, "error"));

    if (recorded.isNotification) {
      this.notifications.push(frame);
      res.writeHead(202);
      res.end();
      return;
    }
    if (recorded.isResponse) {
      this.clientResponses.push(frame);
      res.writeHead(202);
      res.end();
      return;
    }
    if (id === undefined || !method) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } }));
      return;
    }

    if (this.rpcDelayMs > 0) await wait(this.rpcDelayMs);
    const reply = this.respondToRpc(method, frame.params, id);
    this.sendMessage(session, reply);
    res.writeHead(202, { "content-type": "application/json" });
    res.end();
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/sse") {
      this.openEventStream(req, res);
      return;
    }
    if (req.method === "POST" && url.pathname === "/messages") {
      await this.handlePost(req, res);
      return;
    }
    res.writeHead(405, { "content-type": "text/plain" });
    res.end("method not allowed");
  }
}
