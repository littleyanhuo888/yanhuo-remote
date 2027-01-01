import { YANHUO_VERSION } from "../../shared/src/version";
import { isMcpError, McpError, mcpErrorMessage, normalizeMcpRpcError, redactMcpDiagnosticSecrets } from "./errors";
import { resolveMcpTransport, validateMcpServerConfig } from "./config";
import { SseParser, SseParserError } from "./sse";
import {
  getMcpPrompt,
  listAllMcpPrompts,
  listAllMcpResources,
  listMcpPromptsPage,
  listMcpResourcesPage,
  readMcpResource,
} from "./resourceapi";
import { callMcpTool, listAllMcpTools, listMcpToolsPage, parseMcpInitializeResult } from "./toolapi";
import type {
  JsonRpcId,
  McpClientEventHandlers,
  McpClientInterface,
  McpClientState,
  McpCloseOptions,
  McpInitializeResult,
  McpNotification,
  McpPrompt,
  McpPromptGetResult,
  McpPromptsListPage,
  McpRequestOptions,
  McpResource,
  McpResourceReadResult,
  McpResourcesListPage,
  McpServerConfig,
  McpTool,
  McpToolCallResult,
  McpToolsListPage,
} from "./types";

const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 10 * 60_000;
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
const ERROR_BODY_READ_BYTES = 4096;
const ERROR_BODY_SNIPPET_CHARS = 160;
const ONE_WAY_TIMEOUT_MS = 5000;
const DELETE_TIMEOUT_MS = 5000;
const MAX_REDIRECTS = 5;

/**
 * Headers the client always enforces for protocol correctness. User-configured
 * headers with these names (any casing) are dropped so they cannot corrupt the
 * protocol; everything else (e.g. Authorization) is sent as configured.
 */
const PROTECTED_HEADERS = new Set(["accept", "content-type", "mcp-session-id", "mcp-protocol-version"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function clampTimeout(value: number | undefined, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(100, Math.min(MAX_TIMEOUT_MS, Math.floor(value ?? fallback)));
}

/** origin + path only: never userinfo, query string, or fragment. */
function redactUrl(url: URL): string {
  return `${url.origin}${url.pathname}`;
}

function baseContentType(contentType: string | null): string {
  return (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
}

/**
 * Small, sanitized, printable excerpt of an error response body. HTML and
 * binary-ish payloads are never included; control characters are stripped.
 */
function sanitizeErrorBodySnippet(text: string, contentType: string | null): string | undefined {
  const type = baseContentType(contentType);
  if (type.includes("html") || type.includes("xml")) return undefined;
  if (type.startsWith("image/") || type.startsWith("audio/") || type.startsWith("video/")) return undefined;
  if (type === "application/octet-stream" || type === "application/x-binary") return undefined;
  const cleaned = redactMcpDiagnosticSecrets(text).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "").trim();
  if (!cleaned) return undefined;
  if (cleaned.startsWith("<")) return undefined; // looks like markup even when mislabeled
  const snippet = cleaned.slice(0, ERROR_BODY_SNIPPET_CHARS);
  return snippet + (cleaned.length > ERROR_BODY_SNIPPET_CHARS ? "…" : "");
}

/**
 * Defensively remove anything resembling this endpoint's URL (including the
 * exact href passed to fetch, which undici may embed in error messages) from
 * text that ends up in error messages.
 */
function scrubUrls(text: string, urls: string[], redacted: string): string {
  let output = text;
  for (const url of urls) {
    if (!url) continue;
    while (output.includes(url)) output = output.split(url).join(redacted);
  }
  return output;
}

interface CappedText {
  text: string;
  truncated: boolean;
}

async function readCappedText(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<CappedText> {
  if (!body) return { text: "", truncated: false };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        const overflow = total - maxBytes;
        const keep = value.byteLength - overflow;
        if (keep > 0) chunks.push(value.subarray(0, keep));
        truncated = true;
        try {
          await reader.cancel();
        } catch {}
        break;
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
  const merged = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder("utf-8").decode(merged), truncated };
}

interface MatchedResponse {
  error?: McpError;
  value?: unknown;
}

interface RequestControl {
  controller: AbortController;
  state: { outcome: "timeout" | "cancelled" | "closed" | null };
  dispose: () => void;
}

export interface McpHttpClientOptions {
  /** Injectable fetch implementation for testing or custom networking. */
  fetchImpl?: typeof fetch;
}

export class McpHttpClient implements McpClientInterface {
  readonly serverName: string;
  private readonly config: McpServerConfig;
  private readonly handlers: McpClientEventHandlers;
  private readonly fetchImpl: typeof fetch;
  private readonly endpoint: URL;
  /** URL actually passed to fetch: same as endpoint but with userinfo stripped. */
  private readonly fetchUrl: string;
  private readonly redactedEndpoint: string;
  /** Authorization value derived from URL userinfo, if any (never logged). */
  private readonly userinfoAuth: string | null;
  private stateValue: McpClientState = "disconnected";
  private sessionIdValue: string | null = null;
  private serverUsesSessions = false;
  private negotiatedProtocolVersion: string | null = null;
  private initializeResultValue: McpInitializeResult | null = null;
  private connectPromise: Promise<McpInitializeResult> | null = null;
  private closePromise: Promise<void> | null = null;
  private reinitPromise: Promise<void> | null = null;
  private lastErrorValue: string | null = null;
  private nextRequestId = 1;
  private readonly activeControls = new Set<RequestControl>();

  constructor(config: McpServerConfig, handlers: McpClientEventHandlers = {}, options: McpHttpClientOptions = {}) {
    validateMcpServerConfig(config);
    if (resolveMcpTransport(config) !== "http") {
      throw new McpError(
        "config_error",
        `MCP server ${config.name} is not configured for the HTTP transport; use createMcpClient to pick the right client implementation`,
      );
    }
    this.config = {
      ...config,
      ...(config.headers ? { headers: { ...config.headers } } : {}),
    };
    this.serverName = config.name;
    this.handlers = handlers;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.endpoint = new URL(config.url as string);
    this.redactedEndpoint = redactUrl(this.endpoint);
    if (this.endpoint.username || this.endpoint.password) {
      const safeDecode = (value: string): string => {
        try {
          return decodeURIComponent(value);
        } catch {
          return value; // malformed percent-encoding: use the raw form
        }
      };
      const credentials = `${safeDecode(this.endpoint.username)}:${safeDecode(this.endpoint.password)}`;
      this.userinfoAuth = `Basic ${Buffer.from(credentials, "utf8").toString("base64")}`;
      const stripped = new URL(this.endpoint.href);
      stripped.username = "";
      stripped.password = "";
      this.fetchUrl = stripped.href;
    } else {
      this.userinfoAuth = null;
      this.fetchUrl = this.endpoint.href;
    }
  }

  get state(): McpClientState {
    return this.stateValue;
  }

  get initializeResult(): McpInitializeResult | null {
    return this.initializeResultValue;
  }

  get serverCapabilities(): Record<string, unknown> {
    return this.initializeResultValue?.capabilities ?? {};
  }

  get lastError(): string | null {
    return this.lastErrorValue;
  }

  /** HTTP transport has no stderr; kept for interface parity with the stdio client. */
  getStderrTail(): string {
    return "";
  }

  /** HTTP transport has no stdout noise; kept for interface parity with the stdio client. */
  getStdoutNoiseTail(): string {
    return "";
  }

  /** Current session id, exposed for diagnostics. Never secret-bearing on its own. */
  get sessionId(): string | null {
    return this.sessionIdValue;
  }

  private setState(state: McpClientState): void {
    if (this.stateValue === state) return;
    this.stateValue = state;
    try {
      this.handlers.onStateChange?.(state);
    } catch {}
  }

  private allocateRequestId(): number {
    const id = this.nextRequestId;
    this.nextRequestId += 1;
    if (this.nextRequestId >= Number.MAX_SAFE_INTEGER) this.nextRequestId = 1;
    return id;
  }

  private buildHeaders(kind: "initialize" | "request" | "oneshot" | "delete", explicitSessionId?: string | null): Record<string, string> {
    const headers: Record<string, string> = {};
    let hasAuthorization = false;
    for (const [key, value] of Object.entries(this.config.headers ?? {})) {
      if (PROTECTED_HEADERS.has(key.toLowerCase())) continue;
      if (key.toLowerCase() === "authorization") hasAuthorization = true;
      headers[key] = value;
    }
    if (this.userinfoAuth && !hasAuthorization) headers["Authorization"] = this.userinfoAuth;
    const sessionId = explicitSessionId !== undefined ? explicitSessionId : this.sessionIdValue;
    if (kind !== "delete") {
      headers["Accept"] = "application/json, text/event-stream";
      headers["Content-Type"] = "application/json";
    }
    if (sessionId) headers["Mcp-Session-Id"] = sessionId;
    if (kind !== "initialize" && this.negotiatedProtocolVersion) {
      headers["MCP-Protocol-Version"] = this.negotiatedProtocolVersion;
    }
    return headers;
  }

  private createRequestControl(timeoutMs: number, signal?: AbortSignal): RequestControl {
    const controller = new AbortController();
    const state: RequestControl["state"] = { outcome: null };
    const timer = setTimeout(() => {
      if (!state.outcome) state.outcome = "timeout";
      controller.abort();
    }, timeoutMs);
    const onAbort = () => {
      if (!state.outcome) state.outcome = "cancelled";
      controller.abort();
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    const control: RequestControl = {
      controller,
      state,
      dispose: () => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
      },
    };
    this.activeControls.add(control);
    return control;
  }

  private releaseControl(control: RequestControl): void {
    control.dispose();
    this.activeControls.delete(control);
  }

  /**
   * POST with manual redirect handling. Only same-origin 307/308 redirects
   * are followed: other redirect statuses would either rewrite the POST to a
   * GET (301/302/303) or forward credentials cross-origin, neither of which is
   * acceptable for an MCP endpoint. Unfollowable redirects are returned as-is
   * and surface as http_error with the 3xx status.
   */
  private async fetchPost(url: string, body: string, headers: Record<string, string>, signal: AbortSignal): Promise<Response> {
    let current = url;
    for (let redirectCount = 0; ; redirectCount++) {
      const response = await this.fetchImpl(current, {
        method: "POST",
        headers,
        body,
        signal,
        redirect: "manual",
      });
      if (response.status !== 307 && response.status !== 308) return response;
      const location = response.headers.get("location");
      if (!location || redirectCount + 1 >= MAX_REDIRECTS) return response;
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        return response;
      }
      if (next.origin !== new URL(current).origin) return response;
      try {
        await response.body?.cancel();
      } catch {}
      current = next.href;
    }
  }

  /** Error messages must never embed credentials, query tokens, or large/HTML bodies. */
  private sanitizeMessage(text: string): string {
    return scrubUrls(text, [this.fetchUrl, this.endpoint.href], this.redactedEndpoint);
  }

  private networkError(error: unknown, context: string): McpError {
    const rawMessage = error instanceof Error ? error.message : String(error);
    const cleaned = this.sanitizeMessage(rawMessage).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "").slice(0, 200);
    return new McpError("http_error", `MCP server ${this.serverName} ${context}: ${cleaned || "network request failed"}`, {
      cause: error,
    });
  }

  private async httpStatusError(response: Response, context: string): Promise<McpError> {
    const contentType = response.headers.get("content-type");
    let snippet: string | undefined;
    try {
      const capped = await readCappedText(response.body ?? null, ERROR_BODY_READ_BYTES);
      snippet = sanitizeErrorBodySnippet(capped.text, contentType);
    } catch {}
    const statusText = response.statusText ? ` ${response.statusText.replace(/[\x00-\x1F\x7F]/g, "").slice(0, 60)}` : "";
    const data: Record<string, unknown> = {
      status: response.status,
      ...(baseContentType(contentType) ? { contentType: baseContentType(contentType) } : {}),
      ...(snippet ? { bodySnippet: snippet } : {}),
    };
    return new McpError(
      "http_error",
      `MCP server ${this.serverName} responded with HTTP ${response.status}${statusText} for ${this.redactedEndpoint} (${context})`,
      { httpStatus: response.status, data },
    );
  }

  private sendCancellation(id: JsonRpcId, reason: string): void {
    if (this.stateValue !== "starting" && this.stateValue !== "ready") return;
    const message = {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: id, reason },
    };
    void this.postOneWay(message, ONE_WAY_TIMEOUT_MS).catch(() => undefined);
  }

  /** Classify any failure of an in-flight POST into a sanitized McpError. */
  private classifyFailure(error: unknown, control: RequestControl, method: string, id: JsonRpcId, timeoutMs: number): McpError {
    if (isMcpError(error)) {
      // Aborts that win the race against a server-side error still report the
      // caller-visible outcome (timeout/cancel) rather than the server error.
      if (!control.state.outcome) return error;
    }
    const outcome = control.state.outcome;
    if (outcome === "timeout") {
      this.sendCancellation(id, "timeout");
      return new McpError("request_timeout", `MCP request ${method} timed out after ${timeoutMs}ms`);
    }
    if (outcome === "cancelled") {
      this.sendCancellation(id, "cancelled by caller");
      return new McpError("request_cancelled", `MCP request ${method} was cancelled`);
    }
    if (outcome === "closed") {
      return new McpError("transport_closed", `MCP server ${this.serverName} is closing`);
    }
    if (isMcpError(error)) return error;
    return this.networkError(error, `network error during ${method}`);
  }

  /**
   * Process one decoded JSON-RPC message arriving on a response channel
   * (JSON body or SSE event). Returns the matched response when the message
   * is the reply to `expectedId`; handles notifications and server-initiated
   * requests as side effects and returns null for everything else.
   */
  private processIncomingMessage(message: unknown, expectedId: JsonRpcId): MatchedResponse | null {
    if (!isRecord(message)) return null;
    const id = message.id;
    const hasId = typeof id === "string" || typeof id === "number";
    const hasMethod = typeof message.method === "string";

    if (hasId && !hasMethod && (Object.hasOwn(message, "result") || Object.hasOwn(message, "error"))) {
      if (id !== expectedId) return null; // tolerate unrelated/duplicate responses
      if (Object.hasOwn(message, "error")) return { error: normalizeMcpRpcError(message.error) };
      return { value: message.result };
    }
    if (hasId && hasMethod) {
      this.respondToServerRequest(id as JsonRpcId, message.method as string);
      return null;
    }
    if (!hasId && hasMethod) {
      const notification: McpNotification = {
        method: message.method as string,
        ...(message.params !== undefined ? { params: message.params } : {}),
        raw: message,
      };
      try {
        this.handlers.onNotification?.(notification);
      } catch {}
    }
    return null;
  }

  /** Answer a server-initiated request (ping or unsupported) with a separate POST. */
  private respondToServerRequest(id: JsonRpcId, method: string): void {
    const message = method === "ping"
      ? { jsonrpc: "2.0", id, result: {} }
      : {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `method not supported by this MCP client: ${method}` },
      };
    void this.postOneWay(message, ONE_WAY_TIMEOUT_MS).catch(() => undefined);
  }

  /** Extract the reply to expectedId from a JSON response body. */
  private readJsonResponseBody(text: string, truncated: boolean, expectedId: JsonRpcId): MatchedResponse {
    if (truncated) {
      throw new McpError("protocol_error", `MCP server ${this.serverName} sent a response larger than ${MAX_MESSAGE_BYTES} bytes`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new McpError("protocol_error", `MCP server ${this.serverName} returned invalid JSON in an application/json response`);
    }
    // Be lenient with pre-2025-06-18 servers that may answer with a batch array.
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    let matched: MatchedResponse | null = null;
    for (const message of messages) {
      const found = this.processIncomingMessage(message, expectedId);
      if (found && !matched) matched = found;
    }
    if (!matched) {
      throw new McpError("protocol_error", `MCP server ${this.serverName} JSON response did not include a reply to the request`);
    }
    return matched;
  }

  /** Consume an SSE stream until the reply to expectedId arrives or the stream ends. */
  private async readSseResponseBody(response: Response, expectedId: JsonRpcId): Promise<MatchedResponse> {
    const body = response.body;
    if (!body) {
      throw new McpError("protocol_error", `MCP server ${this.serverName} opened an SSE stream with no readable body`);
    }
    const parser = new SseParser({ maxDataChars: MAX_MESSAGE_BYTES, maxLineChars: MAX_MESSAGE_BYTES });
    const decoder = new TextDecoder("utf-8");
    const reader = body.getReader();

    const handleEvents = (events: Array<{ type: string; data: string }>): MatchedResponse | null => {
      for (const event of events) {
        if (event.type !== "message") continue; // only MCP JSON-RPC messages are meaningful here
        let parsed: unknown;
        try {
          parsed = JSON.parse(event.data);
        } catch {
          throw new McpError("protocol_error", `MCP server ${this.serverName} sent an SSE event whose data is not valid JSON`);
        }
        const found = this.processIncomingMessage(parsed, expectedId);
        if (found) return found;
      }
      return null;
    };

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        let events;
        try {
          events = parser.feed(decoder.decode(value, { stream: true }));
        } catch (error) {
          if (error instanceof SseParserError) {
            throw new McpError("protocol_error", `MCP server ${this.serverName} sent a malformed or oversized SSE stream: ${error.message}`);
          }
          throw error;
        }
        const found = handleEvents(events);
        if (found) {
          // The reply arrived; the server should close the stream, but do not
          // wait for a misbehaving server — drop the remainder.
          try {
            await reader.cancel();
          } catch {}
          return found;
        }
      }
      const tail = decoder.decode();
      let events;
      try {
        events = [...(tail ? parser.feed(tail) : []), ...parser.end()];
      } catch (error) {
        if (error instanceof SseParserError) {
          throw new McpError("protocol_error", `MCP server ${this.serverName} sent a malformed or oversized SSE stream: ${error.message}`);
        }
        throw error;
      }
      const found = handleEvents(events);
      if (found) return found;
    } catch (error) {
      // Do not leave the stream half-open when parsing fails: the server would
      // otherwise keep writing into a socket nobody reads.
      try {
        await reader.cancel();
      } catch {}
      throw error;
    } finally {
      try {
        reader.releaseLock();
      } catch {}
    }
    throw new McpError("protocol_error", `MCP server ${this.serverName} closed the SSE stream without sending a response to the request`);
  }

  /**
   * POST one JSON-RPC request and wait for its response, handling both
   * application/json and text/event-stream response forms, HTTP error
   * statuses, timeouts, and caller cancellation.
   */
  private async postRpcRequest(
    method: string,
    params: unknown,
    options: McpRequestOptions,
    internal: { initialize?: boolean } = {},
  ): Promise<{ result: unknown; headers: Headers }> {
    const id = this.allocateRequestId();
    const timeoutMs = clampTimeout(options.timeoutMs, this.config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    const message: Record<string, unknown> = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };
    const control = this.createRequestControl(timeoutMs, options.signal);
    try {
      if (control.state.outcome === "cancelled") {
        throw new McpError("request_cancelled", `MCP request ${method} was cancelled before it was sent`);
      }
      const headers = this.buildHeaders(internal.initialize ? "initialize" : "request");
      // Whether THIS request carried a session id is a per-request fact. It
      // must not be re-read from shared state later: a concurrent session
      // re-initialization clears sessionIdValue, which would misclassify the
      // 404s of other in-flight requests as plain HTTP errors.
      const sentSessionId = typeof headers["Mcp-Session-Id"] === "string" ? headers["Mcp-Session-Id"] : null;
      // Errors from here on are classified exactly once by the outer catch.
      const response: Response = await this.fetchPost(this.fetchUrl, JSON.stringify(message), headers, control.controller.signal);

      // Capture the session id as soon as headers arrive so that responses to
      // server-initiated requests on the initialize stream can carry it.
      if (internal.initialize) {
        const assigned = response.headers.get("mcp-session-id");
        if (assigned) {
          this.sessionIdValue = assigned;
          this.serverUsesSessions = true;
        }
      }

      if (response.status === 404 && sentSessionId && !internal.initialize) {
        try {
          await response.body?.cancel();
        } catch {}
        throw new McpError(
          "session_expired",
          `MCP server ${this.serverName} no longer recognizes the session (HTTP 404); starting a new session`,
          { httpStatus: 404 },
        );
      }
      if (!response.ok) {
        throw await this.httpStatusError(response, `POST ${method}`);
      }

      const contentType = baseContentType(response.headers.get("content-type"));
      let matched: MatchedResponse;
      if (contentType === "application/json") {
        const capped = await readCappedText(response.body ?? null, MAX_MESSAGE_BYTES);
        matched = this.readJsonResponseBody(capped.text, capped.truncated, id);
      } else if (contentType === "text/event-stream") {
        matched = await this.readSseResponseBody(response, id);
      } else {
        try {
          await response.body?.cancel();
        } catch {}
        throw new McpError(
          "protocol_error",
          `MCP server ${this.serverName} returned unexpected content-type ${JSON.stringify(response.headers.get("content-type") ?? "")} for POST ${method}; expected application/json or text/event-stream`,
        );
      }

      if (matched.error) throw matched.error;
      return { result: matched.value, headers: response.headers };
    } catch (error) {
      // Errors are classified exactly once here; deliberate McpErrors pass
      // through unchanged unless an abort outcome wins the race.
      throw this.classifyFailure(error, control, method, id, timeoutMs);
    } finally {
      this.releaseControl(control);
    }
  }

  /**
   * POST a JSON-RPC notification or response message. Any 2xx is accepted
   * (spec mandates 202 with no body); errors are thrown for the caller to
   * handle or ignore.
   */
  private async postOneWay(message: Record<string, unknown>, timeoutMs: number): Promise<void> {
    const control = this.createRequestControl(Math.max(100, timeoutMs));
    const context = String(message.method ?? "response");
    try {
      let response: Response;
      try {
        response = await this.fetchPost(this.fetchUrl, JSON.stringify(message), this.buildHeaders("oneshot"), control.controller.signal);
      } catch (error) {
        // Deliberately no notifications/cancelled here: one-way posts carry no
        // in-flight request, and cancellation messages are themselves one-way —
        // classifying through classifyFailure would recurse.
        if (control.state.outcome === "timeout") {
          throw new McpError("request_timeout", `MCP ${context} message timed out after ${timeoutMs}ms`);
        }
        if (control.state.outcome === "closed") {
          throw new McpError("transport_closed", `MCP server ${this.serverName} is closing`);
        }
        if (isMcpError(error)) throw error;
        throw this.networkError(error, `network error sending ${context}`);
      }
      try {
        await response.body?.cancel();
      } catch {}
      if (!response.ok) {
        throw new McpError(
          "http_error",
          `MCP server ${this.serverName} responded with HTTP ${response.status} for ${this.redactedEndpoint} (one-way message)`,
          { httpStatus: response.status },
        );
      }
    } finally {
      this.releaseControl(control);
    }
  }

  private async performHandshake(): Promise<McpInitializeResult> {
    const requestedVersion = this.config.protocolVersion ?? DEFAULT_PROTOCOL_VERSION;
    const connectTimeoutMs = clampTimeout(this.config.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS);
    // Reset before initialize: postRpcRequest flips this back on when the
    // server assigns a session id. Without the reset, a re-initialization that
    // yields no session would loop forever.
    this.serverUsesSessions = false;
    const { result } = await this.postRpcRequest("initialize", {
      protocolVersion: requestedVersion,
      capabilities: this.config.capabilities ?? {},
      clientInfo: this.config.clientInfo ?? { name: "yanhuo-coder", version: YANHUO_VERSION },
    }, { timeoutMs: connectTimeoutMs }, { initialize: true });
    const initializeResult = parseMcpInitializeResult(result, this.serverName, requestedVersion);
    this.negotiatedProtocolVersion = initializeResult.protocolVersion;
    await this.postOneWay({ jsonrpc: "2.0", method: "notifications/initialized" }, connectTimeoutMs);
    return initializeResult;
  }

  private async performConnect(): Promise<McpInitializeResult> {
    try {
      const result = await this.performHandshake();
      this.initializeResultValue = result;
      this.setState("ready");
      return result;
    } catch (error) {
      this.lastErrorValue = mcpErrorMessage(error);
      this.sessionIdValue = null;
      this.setState("failed");
      throw error;
    }
  }

  connect(): Promise<McpInitializeResult> {
    if (this.stateValue === "ready" && this.initializeResultValue) return Promise.resolve(this.initializeResultValue);
    if (this.connectPromise) return this.connectPromise;
    if (this.closePromise) {
      return this.closePromise.then(() => this.connect());
    }
    this.lastErrorValue = null;
    this.initializeResultValue = null;
    this.sessionIdValue = null;
    this.serverUsesSessions = false;
    this.setState("starting");
    this.connectPromise = this.performConnect().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  /**
   * Re-run the initialization handshake after the server expired the session
   * (HTTP 404 with Mcp-Session-Id), as required by the spec. Single-flight:
   * concurrent callers share one handshake.
   */
  private reinitializeSession(): Promise<void> {
    if (!this.reinitPromise) {
      this.reinitPromise = (async () => {
        this.sessionIdValue = null;
        try {
          const result = await this.performHandshake();
          this.initializeResultValue = result;
        } catch (error) {
          this.lastErrorValue = mcpErrorMessage(error);
          throw error;
        }
      })().finally(() => {
        this.reinitPromise = null;
      });
    }
    return this.reinitPromise;
  }

  private async requestWithSessionRetry<T>(method: string, params: unknown, options: McpRequestOptions): Promise<T> {
    if (this.reinitPromise) await this.reinitPromise;
    if (this.stateValue === "ready" && this.serverUsesSessions && !this.sessionIdValue) {
      // A previous re-initialization failed or the session was lost; every
      // session-requiring server would reject requests until we re-initialize.
      await this.reinitializeSession();
    }
    try {
      const outcome = await this.postRpcRequest(method, params, options);
      return outcome.result as T;
    } catch (error) {
      if (isMcpError(error) && error.kind === "session_expired" && this.stateValue === "ready") {
        await this.reinitializeSession();
        const retry = await this.postRpcRequest(method, params, options);
        return retry.result as T;
      }
      throw error;
    }
  }

  async request<T = unknown>(method: string, params?: unknown, options: McpRequestOptions = {}): Promise<T> {
    if (this.stateValue !== "ready") throw new McpError("not_connected", `MCP server ${this.serverName} is not ready`);
    if (options.signal?.aborted) {
      throw new McpError("request_cancelled", `MCP request ${method} was cancelled before it was sent`);
    }
    return this.requestWithSessionRetry<T>(method, params, options);
  }

  async ping(options: McpRequestOptions = {}): Promise<void> {
    await this.request("ping", {}, options);
  }

  async listToolsPage(cursor?: string, options: McpRequestOptions = {}): Promise<McpToolsListPage> {
    return listMcpToolsPage((m, p, o) => this.request(m, p, o), this.serverName, cursor, options);
  }

  async listTools(options: McpRequestOptions & { maxPages?: number } = {}): Promise<McpTool[]> {
    return listAllMcpTools((m, p, o) => this.request(m, p, o), this.serverName, options);
  }

  async callTool(name: string, args: Record<string, unknown> = {}, options: McpRequestOptions = {}): Promise<McpToolCallResult> {
    return callMcpTool((m, p, o) => this.request(m, p, o), this.serverName, name, args, options);
  }

  async listResourcesPage(cursor?: string, options: McpRequestOptions = {}): Promise<McpResourcesListPage> {
    return listMcpResourcesPage((m, p, o) => this.request(m, p, o), this.serverName, cursor, options);
  }

  async listResources(options: McpRequestOptions & { maxPages?: number } = {}): Promise<McpResource[]> {
    return listAllMcpResources((m, p, o) => this.request(m, p, o), this.serverName, options);
  }

  async readResource(uri: string, options: McpRequestOptions = {}): Promise<McpResourceReadResult> {
    return readMcpResource((m, p, o) => this.request(m, p, o), this.serverName, uri, options);
  }

  async listPromptsPage(cursor?: string, options: McpRequestOptions = {}): Promise<McpPromptsListPage> {
    return listMcpPromptsPage((m, p, o) => this.request(m, p, o), this.serverName, cursor, options);
  }

  async listPrompts(options: McpRequestOptions & { maxPages?: number } = {}): Promise<McpPrompt[]> {
    return listAllMcpPrompts((m, p, o) => this.request(m, p, o), this.serverName, options);
  }

  async getPrompt(name: string, args: Record<string, unknown> = {}, options: McpRequestOptions = {}): Promise<McpPromptGetResult> {
    return getMcpPrompt((m, p, o) => this.request(m, p, o), this.serverName, name, args, options);
  }

  private async performClose(): Promise<void> {
    if (this.stateValue !== "closed" && this.stateValue !== "disconnected") this.setState("closing");
    for (const control of [...this.activeControls]) {
      if (!control.state.outcome) control.state.outcome = "closed";
      control.controller.abort();
    }
    const sessionId = this.sessionIdValue;
    this.sessionIdValue = null;
    if (sessionId) {
      // Best-effort session termination per spec; servers may answer 405 and
      // network failures are irrelevant while closing.
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), DELETE_TIMEOUT_MS);
      try {
        const response = await this.fetchImpl(this.fetchUrl, {
          method: "DELETE",
          headers: this.buildHeaders("delete", sessionId),
          signal: controller.signal,
          redirect: "manual",
        });
        try {
          await response.body?.cancel();
        } catch {}
      } catch {} finally {
        clearTimeout(timer);
      }
    }
    this.setState("closed");
  }

  close(_options: McpCloseOptions = {}): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = this.performClose().finally(() => {
      this.closePromise = null;
    });
    return this.closePromise;
  }
}


