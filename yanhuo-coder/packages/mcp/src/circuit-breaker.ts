import { isMcpError, McpError, mcpErrorMessage } from "./errors";
import type {
  McpCircuitBreakerOptions,
  McpCircuitBreakerState,
  McpClientEventHandlers,
  McpClientInterface,
  McpCloseOptions,
  McpHealthCheckResult,
  McpInitializeResult,
  McpPrompt,
  McpPromptGetResult,
  McpPromptsListPage,
  McpRequestOptions,
  McpResource,
  McpResourceReadResult,
  McpResourcesListPage,
  McpResourcesPromptsClientInterface,
  McpTool,
  McpToolCallResult,
  McpToolsListPage,
} from "./types";

const DEFAULT_FAILURE_THRESHOLD = 3;
const DEFAULT_OPEN_DURATION_MS = 15_000;
const MAX_OPEN_DURATION_MS = 10 * 60_000;

function positiveInt(value: number | undefined, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(max, Math.floor(value ?? fallback)));
}

/**
 * Errors that say the transport/server endpoint is unhealthy. A JSON-RPC
 * server_error is deliberately absent: receiving a well-formed application
 * error proves the server is reachable and must not trip the breaker.
 */
function isConnectivityFailure(error: unknown): boolean {
  if (!isMcpError(error)) return true;
  return (
    error.kind === "spawn_failed" ||
    error.kind === "transport_closed" ||
    error.kind === "protocol_error" ||
    error.kind === "request_timeout" ||
    error.kind === "not_connected" ||
    error.kind === "http_error" ||
    error.kind === "session_expired" ||
    error.kind === "circuit_open"
  );
}

function isNeutralOutcome(error: unknown): boolean {
  return isMcpError(error) && (error.kind === "request_cancelled" || error.kind === "config_error");
}

export class McpCircuitBreaker {
  private failureCount = 0;
  private stateValue: McpCircuitBreakerState = "closed";
  private openUntilMs = 0;
  private halfOpenProbeInFlight = false;
  private readonly failureThreshold: number;
  private readonly openDurationMs: number;

  constructor(readonly serverName: string, options: McpCircuitBreakerOptions = {}) {
    this.failureThreshold = positiveInt(options.failureThreshold, DEFAULT_FAILURE_THRESHOLD, 1000);
    this.openDurationMs = positiveInt(options.openDurationMs, DEFAULT_OPEN_DURATION_MS, MAX_OPEN_DURATION_MS);
  }

  get state(): McpCircuitBreakerState {
    if (this.stateValue === "open" && Date.now() >= this.openUntilMs && !this.halfOpenProbeInFlight) {
      return "half_open";
    }
    return this.stateValue;
  }

  get consecutiveFailures(): number {
    return this.failureCount;
  }

  get retryAfterMs(): number {
    return this.stateValue === "open" ? Math.max(0, this.openUntilMs - Date.now()) : 0;
  }

  private openError(): McpError {
    return new McpError(
      "circuit_open",
      `MCP server ${this.serverName} circuit breaker is open after ${this.failureCount} consecutive failures; retry in ${Math.ceil(this.retryAfterMs / 1000)}s`,
      { data: { circuitState: "open", retryAfterMs: this.retryAfterMs, consecutiveFailures: this.failureCount } },
    );
  }

  private halfOpenBusyError(): McpError {
    return new McpError(
      "circuit_open",
      `MCP server ${this.serverName} circuit breaker is half-open and its single probe is already in flight`,
      { data: { circuitState: "half_open", consecutiveFailures: this.failureCount } },
    );
  }

  private close(): void {
    this.failureCount = 0;
    this.stateValue = "closed";
    this.openUntilMs = 0;
    this.halfOpenProbeInFlight = false;
  }

  private open(): void {
    this.stateValue = "open";
    this.openUntilMs = Date.now() + this.openDurationMs;
    this.halfOpenProbeInFlight = false;
  }

  private recordConnectivitySuccess(): void {
    this.close();
  }

  private recordConnectivityFailure(): void {
    const wasHalfOpen = this.stateValue === "half_open" || this.halfOpenProbeInFlight;
    this.failureCount += 1;
    if (wasHalfOpen || this.failureCount >= this.failureThreshold) this.open();
  }

  private admit(): "closed" | "probe" {
    if (this.stateValue === "open") {
      if (Date.now() < this.openUntilMs) throw this.openError();
      this.stateValue = "half_open";
    }
    if (this.stateValue === "half_open") {
      if (this.halfOpenProbeInFlight) throw this.halfOpenBusyError();
      this.halfOpenProbeInFlight = true;
      return "probe";
    }
    return "closed";
  }

  /**
   * Execute one connectivity-sensitive operation. Application-level JSON-RPC
   * errors reset the breaker because they prove round-trip connectivity;
   * caller cancellation/config errors neither count as failures nor reset an
   * otherwise meaningful failure streak.
   */
  async execute<T>(operation: () => Promise<T>): Promise<T> {
    const mode = this.admit();
    try {
      const result = await operation();
      this.recordConnectivitySuccess();
      return result;
    } catch (error) {
      if (isNeutralOutcome(error)) {
        if (mode === "probe") {
          // A caller-cancelled probe proves nothing. Release the probe slot and
          // remain half-open so the next caller may perform the real probe;
          // cancellation neither closes nor re-trips the breaker.
          this.halfOpenProbeInFlight = false;
          this.stateValue = "half_open";
        }
      } else if (isMcpError(error) && error.kind === "server_error") {
        this.recordConnectivitySuccess();
      } else if (isConnectivityFailure(error)) {
        this.recordConnectivityFailure();
      } else if (mode === "probe") {
        this.halfOpenProbeInFlight = false;
      }
      throw error;
    } finally {
      if (mode === "probe" && this.stateValue !== "open") this.halfOpenProbeInFlight = false;
    }
  }
}

function hasResourcesPromptsSurface(client: McpClientInterface): client is McpResourcesPromptsClientInterface {
  const candidate = client as Partial<McpResourcesPromptsClientInterface>;
  return (
    typeof candidate.listResourcesPage === "function" &&
    typeof candidate.listResources === "function" &&
    typeof candidate.readResource === "function" &&
    typeof candidate.listPromptsPage === "function" &&
    typeof candidate.listPrompts === "function" &&
    typeof candidate.getPrompt === "function"
  );
}

/**
 * Per-server resilient client decorator. It intentionally does not retry
 * application-level operations by itself: JSON-RPC requests can have side
 * effects, so retry ownership belongs to the transport/session layer. The
 * breaker only decides whether a server is worth contacting at all.
 */
export class ResilientMcpClient implements McpResourcesPromptsClientInterface {
  readonly serverName: string;
  readonly breaker: McpCircuitBreaker;

  constructor(
    private readonly inner: McpClientInterface,
    options: McpCircuitBreakerOptions = {},
  ) {
    this.serverName = inner.serverName;
    this.breaker = new McpCircuitBreaker(inner.serverName, options);
  }

  get wrappedClient(): McpClientInterface {
    return this.inner;
  }

  get state() {
    return this.inner.state;
  }

  get initializeResult(): McpInitializeResult | null {
    return this.inner.initializeResult;
  }

  get serverCapabilities(): Record<string, unknown> {
    return this.inner.serverCapabilities;
  }

  get lastError(): string | null {
    return this.inner.lastError;
  }

  get circuitState(): McpCircuitBreakerState {
    return this.breaker.state;
  }

  getStderrTail(): string {
    return this.inner.getStderrTail();
  }

  getStdoutNoiseTail(): string {
    return this.inner.getStdoutNoiseTail();
  }

  connect(): Promise<McpInitializeResult> {
    // A connect() that is already satisfied (state === "ready") performs no
    // network I/O for stateless transports (streamable HTTP) — it returns the
    // cached initialize result. Running that no-op through the breaker counts
    // it as connectivity proof and resets the failure count, which pins the
    // breaker closed forever on dead servers (the manager calls connect()
    // before every operation). Only real handshakes may prove connectivity;
    // the operations themselves still go through the breaker either way.
    if (this.inner.state === "ready") return this.inner.connect();
    return this.breaker.execute(() => this.inner.connect());
  }

  close(options: McpCloseOptions = {}): Promise<void> {
    return this.inner.close(options);
  }

  request<T = unknown>(method: string, params?: unknown, options: McpRequestOptions = {}): Promise<T> {
    return this.breaker.execute(() => this.inner.request<T>(method, params, options));
  }

  ping(options: McpRequestOptions = {}): Promise<void> {
    return this.breaker.execute(() => this.inner.ping(options));
  }

  listToolsPage(cursor?: string, options: McpRequestOptions = {}): Promise<McpToolsListPage> {
    return this.breaker.execute(() => this.inner.listToolsPage(cursor, options));
  }

  listTools(options: McpRequestOptions & { maxPages?: number } = {}): Promise<McpTool[]> {
    return this.breaker.execute(() => this.inner.listTools(options));
  }

  callTool(name: string, args: Record<string, unknown> = {}, options: McpRequestOptions = {}): Promise<McpToolCallResult> {
    return this.breaker.execute(() => this.inner.callTool(name, args, options));
  }

  private resourcesPromptsInner(): McpResourcesPromptsClientInterface {
    if (!hasResourcesPromptsSurface(this.inner)) {
      throw new McpError("config_error", `MCP client for server ${this.serverName} does not implement resources/prompts APIs`);
    }
    return this.inner;
  }

  listResourcesPage(cursor?: string, options: McpRequestOptions = {}): Promise<McpResourcesListPage> {
    return this.breaker.execute(() => this.resourcesPromptsInner().listResourcesPage(cursor, options));
  }

  listResources(options: McpRequestOptions & { maxPages?: number } = {}): Promise<McpResource[]> {
    return this.breaker.execute(() => this.resourcesPromptsInner().listResources(options));
  }

  readResource(uri: string, options: McpRequestOptions = {}): Promise<McpResourceReadResult> {
    return this.breaker.execute(() => this.resourcesPromptsInner().readResource(uri, options));
  }

  listPromptsPage(cursor?: string, options: McpRequestOptions = {}): Promise<McpPromptsListPage> {
    return this.breaker.execute(() => this.resourcesPromptsInner().listPromptsPage(cursor, options));
  }

  listPrompts(options: McpRequestOptions & { maxPages?: number } = {}): Promise<McpPrompt[]> {
    return this.breaker.execute(() => this.resourcesPromptsInner().listPrompts(options));
  }

  getPrompt(name: string, args: Record<string, unknown> = {}, options: McpRequestOptions = {}): Promise<McpPromptGetResult> {
    return this.breaker.execute(() => this.resourcesPromptsInner().getPrompt(name, args, options));
  }

  /** Connectivity probe that reports instead of throwing, for status surfaces. */
  async checkHealth(options: McpRequestOptions = {}): Promise<McpHealthCheckResult> {
    const started = Date.now();
    try {
      await this.ping({ timeoutMs: options.timeoutMs ?? 5000, ...(options.signal ? { signal: options.signal } : {}) });
      return { ok: true, latencyMs: Date.now() - started, circuitState: this.circuitState };
    } catch (error) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        circuitState: this.circuitState,
        error: mcpErrorMessage(error),
      };
    }
  }
}

export function wrapMcpClientWithResilience(client: McpClientInterface, options: McpCircuitBreakerOptions = {}): ResilientMcpClient {
  return client instanceof ResilientMcpClient ? client : new ResilientMcpClient(client, options);
}
