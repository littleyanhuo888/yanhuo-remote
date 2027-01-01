export type JsonRpcId = string | number;

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

/**
 * Transport selector for an MCP server.
 * - "stdio": spawn `command` and newline-delimited JSON-RPC over stdio (default when `command` is set).
 * - "http" / "streamable-http": Streamable HTTP transport (spec 2025-03-26 and later),
 *   a single HTTP endpoint accepting POSTed JSON-RPC messages.
 * - "sse": legacy 2024-11-05 HTTP+SSE transport. The client performs endpoint
 *   discovery on a GET event stream and POSTs JSON-RPC messages to the discovered endpoint.
 */
export type McpTransportType = "stdio" | "http" | "streamable-http" | "sse";

export interface McpServerConfig {
  name: string;
  /**
   * Explicit transport selection. When omitted, stdio is used if `command` is set,
   * otherwise the Streamable HTTP transport is used if `url` is set.
   */
  type?: McpTransportType;
  /** Required for stdio servers. */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** Required for HTTP servers: the MCP endpoint URL (http or https). */
  url?: string;
  /**
   * Extra HTTP headers sent with every request of the Streamable HTTP transport
   * (e.g. Authorization). Protocol-critical headers (Accept, Content-Type,
   * Mcp-Session-Id, MCP-Protocol-Version) are always enforced by the client and
   * cannot be overridden here. Header values are never included in error messages.
   */
  headers?: Record<string, string>;
  protocolVersion?: string;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  /**
   * Legacy SSE reconnect tuning. Reconnects are automatic after a previously
   * established stream is interrupted; initial connection failures are still
   * surfaced immediately so the per-server circuit breaker can classify them.
   */
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  capabilities?: Record<string, unknown>;
  clientInfo?: {
    name: string;
    version: string;
  };
}

export type McpClientState = "disconnected" | "starting" | "ready" | "closing" | "closed" | "failed";

export interface McpRequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface McpInitializeResult {
  protocolVersion: string;
  capabilities: Record<string, unknown>;
  serverInfo?: {
    name: string;
    version?: string;
  };
  instructions?: string;
  raw: Record<string, unknown>;
}

export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  title?: string;
  [key: string]: unknown;
}

export interface McpToolsListPage {
  tools: McpTool[];
  nextCursor?: string;
  raw: Record<string, unknown>;
}

export interface McpToolCallResult {
  content?: unknown;
  structuredContent?: unknown;
  isError?: boolean;
  [key: string]: unknown;
}

export interface McpResource {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
  size?: number;
  annotations?: Record<string, unknown>;
  title?: string;
  [key: string]: unknown;
}

export interface McpResourcesListPage {
  resources: McpResource[];
  nextCursor?: string;
  raw: Record<string, unknown>;
}

export interface McpResourceContents {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
  [key: string]: unknown;
}

export interface McpResourceReadResult {
  contents: McpResourceContents[];
  raw: Record<string, unknown>;
}

export interface McpPromptArgument {
  name: string;
  description?: string;
  required?: boolean;
  [key: string]: unknown;
}

export interface McpPrompt {
  name: string;
  description?: string;
  arguments?: McpPromptArgument[];
  title?: string;
  [key: string]: unknown;
}

export interface McpPromptsListPage {
  prompts: McpPrompt[];
  nextCursor?: string;
  raw: Record<string, unknown>;
}

export interface McpPromptMessage {
  role: string;
  content: unknown;
  [key: string]: unknown;
}

export interface McpPromptGetResult {
  description?: string;
  messages: McpPromptMessage[];
  raw: Record<string, unknown>;
}

export interface McpNotification {
  method: string;
  params?: unknown;
  raw: Record<string, unknown>;
}

export interface McpClientEventHandlers {
  onStateChange?: (state: McpClientState) => void;
  onNotification?: (notification: McpNotification) => void;
  onStderr?: (text: string) => void;
  onStdoutNoise?: (line: string) => void;
}

export interface McpCloseOptions {
  stdinGraceMs?: number;
  termGraceMs?: number;
  killGraceMs?: number;
}

export type McpErrorKind =
  | "config_error"
  | "spawn_failed"
  | "transport_closed"
  | "protocol_error"
  | "request_timeout"
  | "request_cancelled"
  | "server_error"
  | "not_connected"
  | "http_error"
  | "session_expired"
  | "circuit_open";

/**
 * Transport-agnostic MCP client surface shared by the stdio client
 * (`McpClient`) and the Streamable HTTP client (`McpHttpClient`).
 */
export interface McpClientInterface {
  readonly serverName: string;
  readonly state: McpClientState;
  readonly initializeResult: McpInitializeResult | null;
  readonly serverCapabilities: Record<string, unknown>;
  readonly lastError: string | null;
  getStderrTail(): string;
  getStdoutNoiseTail(): string;
  connect(): Promise<McpInitializeResult>;
  close(options?: McpCloseOptions): Promise<void>;
  request<T = unknown>(method: string, params?: unknown, options?: McpRequestOptions): Promise<T>;
  ping(options?: McpRequestOptions): Promise<void>;
  listToolsPage(cursor?: string, options?: McpRequestOptions): Promise<McpToolsListPage>;
  listTools(options?: McpRequestOptions & { maxPages?: number }): Promise<McpTool[]>;
  callTool(name: string, args?: Record<string, unknown>, options?: McpRequestOptions): Promise<McpToolCallResult>;
}

/**
 * Resources/prompts surface implemented by all first-party transports. It is
 * deliberately a separate interface so existing third-party test doubles and
 * downstream clients implementing the original smaller MCP client surface stay
 * source-compatible.
 */
export interface McpResourcesPromptsClientInterface extends McpClientInterface {
  listResourcesPage(cursor?: string, options?: McpRequestOptions): Promise<McpResourcesListPage>;
  listResources(options?: McpRequestOptions & { maxPages?: number }): Promise<McpResource[]>;
  readResource(uri: string, options?: McpRequestOptions): Promise<McpResourceReadResult>;
  listPromptsPage(cursor?: string, options?: McpRequestOptions): Promise<McpPromptsListPage>;
  listPrompts(options?: McpRequestOptions & { maxPages?: number }): Promise<McpPrompt[]>;
  getPrompt(name: string, args?: Record<string, unknown>, options?: McpRequestOptions): Promise<McpPromptGetResult>;
}

export type McpCircuitBreakerState = "closed" | "open" | "half_open";

export interface McpCircuitBreakerOptions {
  /** Consecutive transport-level failures before opening; default 3. */
  failureThreshold?: number;
  /** How long the breaker remains open before one half-open probe; default 15000ms. */
  openDurationMs?: number;
}

export interface McpHealthCheckResult {
  ok: boolean;
  latencyMs: number;
  circuitState: McpCircuitBreakerState;
  error?: string;
}

export interface NormalizedMcpToolCallResult {
  text: string;
  isError: boolean;
  content: unknown[];
  structuredContent?: unknown;
  raw: McpToolCallResult;
}
