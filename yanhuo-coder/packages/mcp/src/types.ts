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
 * The deprecated 2024-11-05 "HTTP+SSE" transport ("sse") is intentionally not supported.
 */
export type McpTransportType = "stdio" | "http" | "streamable-http";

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
  | "session_expired";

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

export interface NormalizedMcpToolCallResult {
  text: string;
  isError: boolean;
  content: unknown[];
  structuredContent?: unknown;
  raw: McpToolCallResult;
}
