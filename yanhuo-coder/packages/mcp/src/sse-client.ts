import { YANHUO_VERSION } from "../../shared/src/version";
import { resolveMcpTransport, validateMcpServerConfig } from "./config";
import { isMcpError, McpError, mcpErrorMessage, normalizeMcpRpcError, redactMcpDiagnosticSecrets } from "./errors";
import {
  getMcpPrompt,
  listAllMcpPrompts,
  listAllMcpResources,
  listMcpPromptsPage,
  listMcpResourcesPage,
  readMcpResource,
} from "./resourceapi";
import { SseParser, SseParserError, type SseEvent } from "./sse";
import { callMcpTool, listAllMcpTools, listMcpToolsPage, parseMcpInitializeResult } from "./toolapi";
import type {
  JsonRpcId,
  McpClientEventHandlers,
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
  McpResourcesPromptsClientInterface,
  McpServerConfig,
  McpTool,
  McpToolCallResult,
  McpToolsListPage,
} from "./types";

const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_RECONNECT_BASE_DELAY_MS = 100;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 2_000;
const MAX_TIMEOUT_MS = 10 * 60_000;
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
const ERROR_BODY_READ_BYTES = 4096;
const ERROR_BODY_SNIPPET_CHARS = 160;
const MAX_REDIRECTS = 5;
const TAIL_CHARS = 16 * 1024;

const PROTECTED_HEADERS = new Set([
  "accept",
  "content-type",
  "last-event-id",
  "mcp-session-id",
  "mcp-protocol-version",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function clampTimeout(value: number | undefined, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(100, Math.min(MAX_TIMEOUT_MS, Math.floor(value ?? fallback)));
}

function clampDelay(value: number | undefined, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(60_000, Math.floor(value ?? fallback)));
}

function appendTail(current: string, chunk: string, maxChars = TAIL_CHARS): string {
  const combined = current + chunk;
  return combined.length <= maxChars ? combined : combined.slice(combined.length - maxChars);
}

/** origin + path only: never userinfo, query string, fragment, or session identifiers. */
function redactUrl(url: URL): string {
  return `${url.origin}${url.pathname}`;
}

function baseContentType(contentType: string | null): string {
  return (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
}

function sanitizeErrorBodySnippet(text: string, contentType: string | null): string | undefined {
  const type = baseContentType(contentType);
  if (type.includes("html") || type.includes("xml")) return undefined;
  if (type.startsWith("image/") || type.startsWith("audio/") || type.startsWith("video/")) return undefined;
  if (type === "application/octet-stream" || type === "application/x-binary") return undefined;
  const cleaned = redactMcpDiagnosticSecrets(text).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "").trim();
  if (!cleaned || cleaned.startsWith("<")) return undefined;
  const snippet = cleaned.slice(0, ERROR_BODY_SNIPPET_CHARS);
  return snippet + (cleaned.length > ERROR_BODY_SNIPPET_CHARS ? "…" : "");
}

async function readCappedText(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<string> {
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        const keep = value.byteLength - (total - maxBytes);
        if (keep > 0) chunks.push(value.subarray(0, keep));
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
  return new TextDecoder("utf-8").decode(merged);
}

interface PendingRequest {
  id: JsonRpcId;
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  control: RequestControl;
  abortListener?: () => void;
  signal?: AbortSignal;
}

interface RequestControl {
  controller: AbortController;
  state: { outcome: "timeout" | "cancelled" | "closed" | null };
  dispose: () => void;
}

interface EndpointWaiter {
  generation: number;
  resolve: () => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface McpLegacySseClientOptions {
  /** Injectable fetch implementation for deterministic local tests. */
  fetchImpl?: typeof fetch;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Legacy MCP HTTP+SSE client (protocol revision 2024-11-05).
 *
 * The transport is intentionally independent from the Streamable HTTP client:
 * endpoint discovery happens on a long-lived GET event stream, JSON-RPC
 * messages are POSTed to the discovered same-origin endpoint, and responses
 * come back as `event: message` SSE frames. After a previously established
 * stream interrupts, the client reconnects with exponential backoff and sends
 * Last-Event-ID when the server assigned event ids. POSTed requests are never
 * replayed automatically across a broken stream because MCP tool calls may be
 * side-effecting; callers receive transport_closed for the interrupted attempt
 * and can explicitly retry once the client is ready again.
 */
export class McpLegacySseClient implements McpResourcesPromptsClientInterface {
  readonly serverName: string;
  private readonly config: McpServerConfig;
  private readonly handlers: McpClientEventHandlers;
  private readonly fetchImpl: typeof fetch;
  private readonly endpoint: URL;
  private readonly fetchUrl: string;
  private readonly redactedEndpoint: string;
  private readonly userinfoAuth: string | null;
  private stateValue: McpClientState = "disconnected";
  private initializeResultValue: McpInitializeResult | null = null;
  private lastErrorValue: string | null = null;
  private connectPromise: Promise<McpInitializeResult> | null = null;
  private closePromise: Promise<void> | null = null;
  private postEndpoint: URL | null = null;
  private postEndpointRedacted = "";
  private readonly pending = new Map<JsonRpcId, PendingRequest>();
  private nextRequestId = 1;
  private intentionallyClosed = false;
  private everConnected = false;
  private streamGeneration = 0;
  private streamAbort: AbortController | null = null;
  private streamTask: Promise<void> | null = null;
  private endpointWaiter: EndpointWaiter | null = null;
  private lastEventIdValue: string | null = null;
  private currentEndpointEventId: string | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectPromise: Promise<void> | null = null;
  private reconnectAttempt = 0;
  private readonly activeControls = new Set<RequestControl>();
  private protocolNoiseTail = "";

  constructor(config: McpServerConfig, handlers: McpClientEventHandlers = {}, options: McpLegacySseClientOptions = {}) {
    validateMcpServerConfig(config);
    if (resolveMcpTransport(config) !== "sse") {
      throw new McpError(
        "config_error",
        `MCP server ${config.name} is not configured for the legacy SSE transport; use createMcpClient to pick the right client implementation`,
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
          return value;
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

  getStderrTail(): string {
    return "";
  }

  getStdoutNoiseTail(): string {
    return this.protocolNoiseTail;
  }

  /** Diagnostic only: the redacted POST endpoint path, never its query/session parameters. */
  get discoveredEndpoint(): string | null {
    return this.postEndpointRedacted || null;
  }

  /** Diagnostic only: last SSE event id used for resumable reconnects. */
  get lastEventId(): string | null {
    return this.lastEventIdValue;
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

  private scrubUrls(text: string): string {
    let output = text;
    for (const [raw, redacted] of [
      [this.fetchUrl, this.redactedEndpoint],
      [this.endpoint.href, this.redactedEndpoint],
      ...(this.postEndpoint ? [[this.postEndpoint.href, this.postEndpointRedacted] as const] : []),
    ] as Array<readonly [string, string]>) {
      if (!raw) continue;
      while (output.includes(raw)) output = output.split(raw).join(redacted);
    }
    return output;
  }

  private sanitizedErrorText(error: unknown): string {
    const raw = error instanceof Error ? error.message : String(error);
    return this.scrubUrls(raw).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "").slice(0, 240);
  }

  private networkError(error: unknown, context: string): McpError {
    return new McpError("http_error", `MCP server ${this.serverName} ${context}: ${this.sanitizedErrorText(error) || "network request failed"}`, {
      cause: error,
    });
  }

  private userHeaders(): Record<string, string> {
    const headers: Record<string, string> = {};
    let hasAuthorization = false;
    for (const [key, value] of Object.entries(this.config.headers ?? {})) {
      if (PROTECTED_HEADERS.has(key.toLowerCase())) continue;
      if (key.toLowerCase() === "authorization") hasAuthorization = true;
      headers[key] = value;
    }
    if (this.userinfoAuth && !hasAuthorization) headers["Authorization"] = this.userinfoAuth;
    return headers;
  }

  private buildGetHeaders(): Record<string, string> {
    const headers = this.userHeaders();
    headers["Accept"] = "text/event-stream";
    if (this.lastEventIdValue) headers["Last-Event-ID"] = this.lastEventIdValue;
    return headers;
  }

  private buildPostHeaders(): Record<string, string> {
    const headers = this.userHeaders();
    headers["Accept"] = "application/json";
    headers["Content-Type"] = "application/json";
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

  private async fetchGet(url: string, headers: Record<string, string>, signal: AbortSignal): Promise<Response> {
    let current = url;
    for (let redirectCount = 0; ; redirectCount++) {
      const response = await this.fetchImpl(current, {
        method: "GET",
        headers,
        signal,
        redirect: "manual",
      });
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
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

  private async httpStatusError(response: Response, context: string): Promise<McpError> {
    const contentType = response.headers.get("content-type");
    let snippet: string | undefined;
    try {
      snippet = sanitizeErrorBodySnippet(await readCappedText(response.body ?? null, ERROR_BODY_READ_BYTES), contentType);
    } catch {}
    const statusText = response.statusText ? ` ${response.statusText.replace(/[\x00-\x1F\x7F]/g, "").slice(0, 60)}` : "";
    const target = context.includes("POST") && this.postEndpointRedacted ? this.postEndpointRedacted : this.redactedEndpoint;
    return new McpError(
      response.status === 404 && context.includes("POST") ? "session_expired" : "http_error",
      `MCP server ${this.serverName} responded with HTTP ${response.status}${statusText} for ${target} (${context})`,
      {
        httpStatus: response.status,
        data: {
          status: response.status,
          ...(baseContentType(contentType) ? { contentType: baseContentType(contentType) } : {}),
          ...(snippet ? { bodySnippet: snippet } : {}),
        },
      },
    );
  }

  private resolvePostEndpoint(value: string): URL {
    const trimmed = value.trim();
    if (!trimmed) throw new McpError("protocol_error", `MCP server ${this.serverName} sent an empty SSE endpoint event`);
    let resolved: URL;
    try {
      resolved = new URL(trimmed, this.endpoint.href);
    } catch {
      throw new McpError("protocol_error", `MCP server ${this.serverName} sent an invalid SSE endpoint URI`);
    }
    if (resolved.origin !== this.endpoint.origin) {
      throw new McpError("protocol_error", `MCP server ${this.serverName} sent a cross-origin SSE POST endpoint, which is not allowed`);
    }
    if (resolved.username || resolved.password) {
      throw new McpError("protocol_error", `MCP server ${this.serverName} sent an SSE POST endpoint containing userinfo`);
    }
    return resolved;
  }

  private resolveEndpointWaiter(error?: unknown): void {
    const waiter = this.endpointWaiter;
    if (!waiter) return;
    clearTimeout(waiter.timer);
    this.endpointWaiter = null;
    if (error) waiter.reject(error);
    else waiter.resolve();
  }

  private handleEndpointEvent(event: SseEvent): void {
    const resolved = this.resolvePostEndpoint(event.data);
    this.currentEndpointEventId = event.id ?? null;
    this.postEndpoint = resolved;
    this.postEndpointRedacted = redactUrl(resolved);
    this.resolveEndpointWaiter();
  }

  private handleProtocolMessage(message: Record<string, unknown>): void {
    const id = message.id;
    const hasId = typeof id === "string" || typeof id === "number";
    const method = message.method;
    if (hasId && typeof method !== "string" && (Object.hasOwn(message, "result") || Object.hasOwn(message, "error"))) {
      const entry = this.pending.get(id as JsonRpcId);
      if (!entry) return;
      this.pending.delete(id as JsonRpcId);
      clearTimeout(entry.timer);
      if (entry.signal && entry.abortListener) entry.signal.removeEventListener("abort", entry.abortListener);
      this.releaseControl(entry.control);
      if (Object.hasOwn(message, "error")) entry.reject(normalizeMcpRpcError(message.error));
      else entry.resolve(message.result);
      return;
    }
    if (hasId && typeof method === "string") {
      const response = method === "ping"
        ? { jsonrpc: "2.0", id, result: {} }
        : {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `method not supported by this MCP client: ${method}` },
        };
      void this.postOneWay(response, 5000).catch(() => undefined);
      return;
    }
    if (!hasId && typeof method === "string") {
      const notification: McpNotification = {
        method,
        ...(message.params !== undefined ? { params: message.params } : {}),
        raw: message,
      };
      try {
        this.handlers.onNotification?.(notification);
      } catch {}
    }
  }

  private handleSseEvent(event: SseEvent): void {
    if (event.id !== undefined) this.lastEventIdValue = event.id;
    if (event.type === "endpoint") {
      this.handleEndpointEvent(event);
      return;
    }
    if (event.type !== "message") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(event.data);
    } catch {
      this.protocolNoiseTail = appendTail(this.protocolNoiseTail, `ignored malformed JSON-RPC SSE message (${event.data.length} chars)\n`);
      return;
    }
    if (!isRecord(parsed)) {
      this.protocolNoiseTail = appendTail(this.protocolNoiseTail, "ignored non-object JSON-RPC SSE message\n");
      return;
    }
    this.handleProtocolMessage(parsed);
  }

  private rejectPending(entry: PendingRequest, error: unknown, notifyCancelled: boolean, reason = "cancelled"): void {
    if (!this.pending.delete(entry.id)) return;
    clearTimeout(entry.timer);
    if (entry.signal && entry.abortListener) entry.signal.removeEventListener("abort", entry.abortListener);
    if (!entry.control.state.outcome) entry.control.state.outcome = error instanceof McpError && error.kind === "request_cancelled" ? "cancelled" : "closed";
    entry.control.controller.abort();
    this.releaseControl(entry.control);
    if (notifyCancelled) this.sendCancellation(entry.id, reason);
    entry.reject(error);
  }

  private rejectAllPending(error: unknown): void {
    for (const entry of [...this.pending.values()]) this.rejectPending(entry, error, false);
  }

  private handleStreamTerminated(generation: number, error?: unknown): void {
    if (generation !== this.streamGeneration) return;
    if (this.endpointWaiter?.generation === generation) {
      this.resolveEndpointWaiter(error ?? new McpError("transport_closed", `MCP server ${this.serverName} closed the SSE stream before endpoint discovery`));
    }
    if (this.intentionallyClosed || this.stateValue === "closing" || this.stateValue === "closed") return;
    const detail = error
      ? this.sanitizedErrorText(error)
      : `MCP server ${this.serverName} closed the legacy SSE event stream`;
    const transportError = error instanceof McpError
      ? error
      : new McpError("transport_closed", detail || `MCP server ${this.serverName} SSE stream failed`);
    this.lastErrorValue = transportError.message;
    this.rejectAllPending(new McpError("transport_closed", transportError.message));
    if (!this.everConnected) {
      this.setState("failed");
      return;
    }
    // Stay in starting while the exponential-backoff reconnect loop rebuilds
    // the event stream. Interrupted in-flight calls were failed above rather
    // than replayed, preserving side-effect safety.
    this.setState("starting");
    this.scheduleReconnect();
  }

  private async consumeStream(response: Response, generation: number, controller: AbortController): Promise<void> {
    const body = response.body;
    if (!body) {
      this.handleStreamTerminated(generation, new McpError("protocol_error", `MCP server ${this.serverName} opened an SSE stream with no readable body`));
      return;
    }
    const parser = new SseParser({ maxDataChars: MAX_MESSAGE_BYTES, maxLineChars: MAX_MESSAGE_BYTES });
    const decoder = new TextDecoder("utf-8");
    const reader = body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const events = parser.feed(decoder.decode(value, { stream: true }));
        for (const event of events) this.handleSseEvent(event);
      }
      const tail = decoder.decode();
      const events = [...(tail ? parser.feed(tail) : []), ...parser.end()];
      for (const event of events) this.handleSseEvent(event);
      if (!controller.signal.aborted) this.handleStreamTerminated(generation);
    } catch (error) {
      if (controller.signal.aborted || this.intentionallyClosed) return;
      const wrapped = error instanceof SseParserError
        ? new McpError("protocol_error", `MCP server ${this.serverName} sent a malformed or oversized SSE stream: ${error.message}`)
        : isMcpError(error)
          ? error
          : this.networkError(error, "network error reading the SSE stream");
      this.handleStreamTerminated(generation, wrapped);
    } finally {
      try {
        reader.releaseLock();
      } catch {}
    }
  }

  private async openEventStream(): Promise<void> {
    const generation = this.streamGeneration + 1;
    this.streamGeneration = generation;
    const controller = new AbortController();
    this.streamAbort = controller;
    const timeoutMs = clampTimeout(this.config.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await this.fetchGet(this.fetchUrl, this.buildGetHeaders(), controller.signal);
    } catch (error) {
      throw this.networkError(error, "network error opening the SSE stream");
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) throw await this.httpStatusError(response, "GET event stream");
    const contentType = baseContentType(response.headers.get("content-type"));
    if (contentType !== "text/event-stream") {
      try {
        await response.body?.cancel();
      } catch {}
      throw new McpError(
        "protocol_error",
        `MCP server ${this.serverName} returned unexpected content-type ${JSON.stringify(response.headers.get("content-type") ?? "")} for the legacy SSE stream`,
      );
    }

    const waitForEndpoint = new Promise<void>((resolve, reject) => {
      const waiterTimer = setTimeout(() => {
        if (this.endpointWaiter?.generation === generation) {
          this.endpointWaiter = null;
          reject(new McpError("request_timeout", `MCP server ${this.serverName} did not send an SSE endpoint event within ${timeoutMs}ms`));
        }
      }, timeoutMs);
      this.endpointWaiter = { generation, resolve, reject, timer: waiterTimer };
    });
    waitForEndpoint.catch(() => undefined);
    this.streamTask = this.consumeStream(response, generation, controller);
    this.streamTask.catch(() => undefined);
    await waitForEndpoint;
  }

  private reconnectBaseDelayMs(): number {
    return clampDelay(this.config.reconnectBaseDelayMs, DEFAULT_RECONNECT_BASE_DELAY_MS);
  }

  private reconnectMaxDelayMs(): number {
    return clampDelay(this.config.reconnectMaxDelayMs, DEFAULT_RECONNECT_MAX_DELAY_MS);
  }

  private scheduleReconnect(): void {
    if (this.intentionallyClosed || this.reconnectTimer || this.stateValue === "closing" || this.stateValue === "closed") return;
    this.reconnectAttempt += 1;
    const exponential = this.reconnectBaseDelayMs() * (2 ** Math.max(0, this.reconnectAttempt - 1));
    const delay = Math.min(this.reconnectMaxDelayMs(), exponential);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      const promise = this.performReconnect();
      this.reconnectPromise = promise;
      void promise.finally(() => {
        if (this.reconnectPromise === promise) this.reconnectPromise = null;
      });
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private async performHandshake(): Promise<McpInitializeResult> {
    const requestedVersion = this.config.protocolVersion ?? DEFAULT_PROTOCOL_VERSION;
    const raw = await this.sendRequestNow<unknown>("initialize", {
      protocolVersion: requestedVersion,
      capabilities: this.config.capabilities ?? {},
      clientInfo: this.config.clientInfo ?? { name: "yanhuo-coder", version: YANHUO_VERSION },
    }, {
      timeoutMs: clampTimeout(this.config.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS),
    });
    const initializeResult = parseMcpInitializeResult(raw, this.serverName, requestedVersion);
    await this.postOneWay({ jsonrpc: "2.0", method: "notifications/initialized" }, clampTimeout(this.config.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS));
    return initializeResult;
  }

  private async performReconnect(): Promise<void> {
    if (this.intentionallyClosed) return;
    try {
      // Legacy SSE servers normally encode their logical session in the POST
      // endpoint they emit. Last-Event-ID lets a resumable server emit the same
      // endpoint after reconnect; a different endpoint means this is a new
      // logical session even if a ping happens to be accepted, so initialization
      // must be replayed before any further request.
      const previousPostEndpoint = this.postEndpoint?.href ?? null;
      await this.openEventStream();
      let requiresHandshake = !this.postEndpoint || this.postEndpoint.href !== previousPostEndpoint;
      if (!requiresHandshake) {
        try {
          await this.sendRequestNow("ping", {}, { timeoutMs: clampTimeout(this.config.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS) });
        } catch (error) {
          // A well-formed JSON-RPC error proves the stream/session is alive. HTTP
          // 400/404 or transport errors usually mean the server discarded the old
          // legacy session, so perform a fresh MCP initialization once.
          requiresHandshake = !(isMcpError(error) && error.kind === "server_error");
        }
      }
      if (requiresHandshake) {
        // Event ids from the old logical session must not be reused as the
        // resume cursor for this new session. The endpoint event on the current
        // stream is the first cursor that is definitely in scope; later RPC
        // response events will advance it normally.
        this.lastEventIdValue = this.currentEndpointEventId;
        const initialized = await this.performHandshake();
        this.initializeResultValue = initialized;
      }
      this.reconnectAttempt = 0;
      this.lastErrorValue = null;
      this.setState("ready");
    } catch (error) {
      this.lastErrorValue = mcpErrorMessage(error);
      // A failed probe/handshake must not leave the half-open discovery socket
      // running while backoff waits; otherwise repeated failures leak one SSE
      // connection per attempt. Generation checking makes this abort harmless
      // if the stream had already been replaced.
      this.streamAbort?.abort();
      const task = this.streamTask;
      if (task) await Promise.race([task.catch(() => undefined), sleep(250)]);
      if (!this.intentionallyClosed) this.scheduleReconnect();
    }
  }

  private async performConnect(): Promise<McpInitializeResult> {
    try {
      await this.openEventStream();
      const initializeResult = await this.performHandshake();
      this.initializeResultValue = initializeResult;
      this.everConnected = true;
      this.reconnectAttempt = 0;
      this.setState("ready");
      return initializeResult;
    } catch (error) {
      this.lastErrorValue = mcpErrorMessage(error);
      // A failed initialize must not leave the long-lived discovery socket
      // around: otherwise a bad server would leak one connection per attempt.
      this.streamAbort?.abort();
      this.rejectAllPending(error);
      this.setState("failed");
      throw error;
    }
  }

  connect(): Promise<McpInitializeResult> {
    if (this.stateValue === "ready" && this.initializeResultValue) return Promise.resolve(this.initializeResultValue);
    if (this.connectPromise) return this.connectPromise;
    if (this.closePromise) return this.closePromise.then(() => this.connect());
    this.intentionallyClosed = false;
    this.lastErrorValue = null;
    this.initializeResultValue = null;
    this.everConnected = false;
    this.postEndpoint = null;
    this.postEndpointRedacted = "";
    this.lastEventIdValue = null;
    this.reconnectAttempt = 0;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.setState("starting");
    this.connectPromise = this.performConnect().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  private async waitForReconnectReady(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.stateValue === "starting" && this.everConnected && !this.intentionallyClosed) {
      if (signal?.aborted) throw new McpError("request_cancelled", "MCP request was cancelled while waiting for SSE reconnect");
      if (!this.reconnectTimer && !this.reconnectPromise) this.scheduleReconnect();
      if (Date.now() >= deadline) {
        throw new McpError("request_timeout", `MCP request timed out waiting for server ${this.serverName} to reconnect its SSE stream`);
      }
      await sleep(Math.min(25, Math.max(1, deadline - Date.now())));
    }
    if (this.stateValue !== "ready") throw new McpError("not_connected", `MCP server ${this.serverName} is not ready`);
  }

  private sendCancellation(id: JsonRpcId, reason: string): void {
    if (this.stateValue !== "starting" && this.stateValue !== "ready") return;
    void this.postOneWay({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: id, reason },
    }, 5000).catch(() => undefined);
  }

  private async postOneWay(message: Record<string, unknown>, timeoutMs: number): Promise<void> {
    if (!this.postEndpoint) throw new McpError("transport_closed", `MCP server ${this.serverName} has not discovered its SSE POST endpoint`);
    const control = this.createRequestControl(Math.max(100, timeoutMs));
    try {
      let response: Response;
      try {
        response = await this.fetchPost(this.postEndpoint.href, JSON.stringify(message), this.buildPostHeaders(), control.controller.signal);
      } catch (error) {
        if (control.state.outcome === "timeout") throw new McpError("request_timeout", `MCP one-way message timed out after ${timeoutMs}ms`);
        if (control.state.outcome === "closed") throw new McpError("transport_closed", `MCP server ${this.serverName} is closing`);
        throw this.networkError(error, `network error sending ${String(message.method ?? "response")}`);
      }
      if (!response.ok) throw await this.httpStatusError(response, `POST ${String(message.method ?? "response")}`);
      try {
        await response.body?.cancel();
      } catch {}
    } finally {
      this.releaseControl(control);
    }
  }

  private sendRequestNow<T>(method: string, params: unknown, options: McpRequestOptions = {}): Promise<T> {
    if (this.stateValue !== "starting" && this.stateValue !== "ready") {
      return Promise.reject(new McpError("not_connected", `MCP server ${this.serverName} is not connected`));
    }
    if (!this.postEndpoint) {
      return Promise.reject(new McpError("transport_closed", `MCP server ${this.serverName} has not discovered its SSE POST endpoint`));
    }
    if (options.signal?.aborted) {
      return Promise.reject(new McpError("request_cancelled", `MCP request ${method} was cancelled before it was sent`));
    }
    return new Promise<T>((resolve, reject) => {
      const id = this.allocateRequestId();
      const timeoutMs = clampTimeout(options.timeoutMs, this.config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
      const control = this.createRequestControl(timeoutMs, options.signal);
      let entry: PendingRequest;
      const fail = (error: unknown, reason: string) => {
        this.rejectPending(entry, error, true, reason);
      };
      entry = {
        id,
        method,
        resolve: (value) => resolve(value as T),
        reject,
        timer: setTimeout(() => {
          fail(new McpError("request_timeout", `MCP request ${method} timed out after ${timeoutMs}ms`), "timeout");
        }, timeoutMs),
        control,
        ...(options.signal ? { signal: options.signal } : {}),
      };
      this.pending.set(id, entry);
      if (options.signal) {
        entry.abortListener = () => {
          fail(new McpError("request_cancelled", `MCP request ${method} was cancelled`), "cancelled by caller");
        };
        options.signal.addEventListener("abort", entry.abortListener, { once: true });
        if (options.signal.aborted) {
          entry.abortListener();
          return;
        }
      }
      const message = {
        jsonrpc: "2.0",
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      };
      void (async () => {
        try {
          const response = await this.fetchPost(this.postEndpoint!.href, JSON.stringify(message), this.buildPostHeaders(), control.controller.signal);
          if (!response.ok) throw await this.httpStatusError(response, `POST ${method}`);
          try {
            await response.body?.cancel();
          } catch {}
        } catch (error) {
          if (!this.pending.has(id)) return;
          let finalError: unknown = error;
          if (!isMcpError(error)) {
            if (control.state.outcome === "timeout") finalError = new McpError("request_timeout", `MCP request ${method} timed out after ${timeoutMs}ms`);
            else if (control.state.outcome === "cancelled") finalError = new McpError("request_cancelled", `MCP request ${method} was cancelled`);
            else if (control.state.outcome === "closed") finalError = new McpError("transport_closed", `MCP server ${this.serverName} is closing`);
            else finalError = this.networkError(error, `network error during ${method}`);
          }
          this.rejectPending(entry, finalError, false);
        }
      })();
    });
  }

  async request<T = unknown>(method: string, params?: unknown, options: McpRequestOptions = {}): Promise<T> {
    if (this.stateValue === "starting" && this.everConnected) {
      await this.waitForReconnectReady(clampTimeout(options.timeoutMs, this.config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS), options.signal);
    }
    if (this.stateValue !== "ready") throw new McpError("not_connected", `MCP server ${this.serverName} is not ready`);
    return this.sendRequestNow<T>(method, params, options);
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
    this.intentionallyClosed = true;
    if (this.stateValue !== "closed" && this.stateValue !== "disconnected") this.setState("closing");
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const control of [...this.activeControls]) {
      if (!control.state.outcome) control.state.outcome = "closed";
      control.controller.abort();
    }
    this.rejectAllPending(new McpError("transport_closed", `MCP server ${this.serverName} is closing`));
    const waiter = this.endpointWaiter;
    if (waiter) {
      clearTimeout(waiter.timer);
      this.endpointWaiter = null;
      waiter.reject(new McpError("transport_closed", `MCP server ${this.serverName} is closing`));
    }
    const generation = this.streamGeneration;
    this.streamGeneration += 1;
    void generation;
    this.streamAbort?.abort();
    const task = this.streamTask;
    if (task) await Promise.race([task.catch(() => undefined), sleep(500)]);
    this.streamAbort = null;
    this.streamTask = null;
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
