import type { ToolDefinition } from "../../shared/src/index";
import { ResilientMcpClient, wrapMcpClientWithResilience } from "./circuit-breaker";
import { validateMcpServerConfig } from "./config";
import { McpError, mcpErrorMessage } from "./errors";
import { createMcpClient } from "./factory";
import { makeMcpToolName } from "./naming";
import { normalizeMcpToolCallResult } from "./result";
import type {
  McpCircuitBreakerOptions,
  McpCircuitBreakerState,
  McpClientInterface,
  McpClientState,
  McpHealthCheckResult,
  McpPrompt,
  McpPromptGetResult,
  McpRequestOptions,
  McpResource,
  McpResourceReadResult,
  McpResourcesPromptsClientInterface,
  McpServerConfig,
  McpTool,
  NormalizedMcpToolCallResult,
} from "./types";

export interface McpToolBinding {
  serverName: string;
  toolName: string;
  exposedName: string;
  definition: ToolDefinition;
  tool: McpTool;
}

export interface McpDiscoveryError {
  serverName: string;
  error: string;
}

export interface McpDiscoveryResult {
  tools: McpToolBinding[];
  errors: McpDiscoveryError[];
}

export interface McpServerStatus {
  name: string;
  state: McpClientState | "not_started";
  connected: boolean;
  toolCount: number;
  circuitState?: McpCircuitBreakerState;
  consecutiveFailures?: number;
  capabilities?: Record<string, unknown>;
  lastError?: string;
  stderrTail?: string;
}

export interface McpClientManagerOptions {
  clientFactory?: (config: McpServerConfig) => McpClientInterface;
  maxResultTextChars?: number;
  /** Per-server breaker tuning; defaults are 3 consecutive failures then 15s open. */
  circuitBreaker?: McpCircuitBreakerOptions;
  /** Escape hatch for tests/legacy embeddings that intentionally want unfused direct access. */
  disableCircuitBreaker?: boolean;
}

export interface McpCapabilitiesDiscoveryResult {
  capabilities: Record<string, Record<string, unknown>>;
  errors: McpDiscoveryError[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function pairKey(serverName: string, toolName: string): string {
  return `${serverName}\0${toolName}`;
}

function cloneBinding(binding: McpToolBinding): McpToolBinding {
  return {
    ...binding,
    definition: { ...binding.definition, inputSchema: binding.definition.inputSchema },
    tool: { ...binding.tool },
  };
}

function allocateToolName(base: string, used: Set<string>, maxLength = 64): string {
  if (!used.has(base)) return base;
  for (let index = 2; index < 1000; index++) {
    const suffix = `_${index}`;
    const candidate = base.length + suffix.length <= maxLength
      ? `${base}${suffix}`
      : `${base.slice(0, Math.max(1, maxLength - suffix.length))}${suffix}`;
    if (!used.has(candidate)) return candidate;
  }
  throw new McpError("config_error", `could not allocate a unique MCP tool name for ${base}`);
}

function defaultObjectSchema(): Record<string, unknown> {
  return { type: "object", properties: {} };
}

function definitionFor(serverName: string, tool: McpTool, exposedName: string): ToolDefinition {
  const description = tool.description?.trim() || tool.title?.trim() || `MCP tool ${tool.name} from server ${serverName}`;
  return {
    name: exposedName,
    description: `[MCP ${serverName}] ${description}`,
    inputSchema: isRecord(tool.inputSchema) ? tool.inputSchema : defaultObjectSchema(),
  };
}

function validateServerConfig(config: McpServerConfig): void {
  validateMcpServerConfig(config);
}

export class McpClientManager {
  private readonly configs = new Map<string, McpServerConfig>();
  private readonly clients = new Map<string, McpClientInterface>();
  private readonly bindings = new Map<string, McpToolBinding>();
  private readonly exposedNameByPair = new Map<string, string>();
  private readonly lastErrors = new Map<string, string>();
  private readonly clientFactory?: (config: McpServerConfig) => McpClientInterface;
  private readonly maxResultTextChars?: number;
  private readonly circuitBreakerOptions?: McpCircuitBreakerOptions;
  private readonly disableCircuitBreaker: boolean;

  constructor(configs: McpServerConfig[] = [], options: McpClientManagerOptions = {}) {
    if (options.clientFactory) this.clientFactory = options.clientFactory;
    if (options.maxResultTextChars !== undefined) this.maxResultTextChars = options.maxResultTextChars;
    if (options.circuitBreaker) this.circuitBreakerOptions = { ...options.circuitBreaker };
    this.disableCircuitBreaker = options.disableCircuitBreaker === true;
    for (const config of configs) this.addServer(config);
  }

  addServer(config: McpServerConfig): void {
    validateServerConfig(config);
    if (this.configs.has(config.name)) throw new McpError("config_error", `duplicate MCP server name: ${config.name}`);
    this.configs.set(config.name, {
      ...config,
      args: [...(config.args ?? [])],
      ...(config.env ? { env: { ...config.env } } : {}),
      ...(config.headers ? { headers: { ...config.headers } } : {}),
    });
  }

  async removeServer(name: string): Promise<boolean> {
    const existed = this.configs.delete(name);
    const client = this.clients.get(name);
    this.clients.delete(name);
    if (client) await client.close().catch(() => undefined);
    for (const [exposedName, binding] of [...this.bindings]) {
      if (binding.serverName === name) this.bindings.delete(exposedName);
    }
    for (const key of [...this.exposedNameByPair.keys()]) {
      if (key.startsWith(`${name}\0`)) this.exposedNameByPair.delete(key);
    }
    this.lastErrors.delete(name);
    return existed;
  }

  listServerNames(): string[] {
    return [...this.configs.keys()].sort((a, b) => a.localeCompare(b));
  }

  private clientFor(name: string): McpClientInterface {
    const config = this.configs.get(name);
    if (!config) throw new McpError("config_error", `unknown MCP server: ${name}`);
    let client = this.clients.get(name);
    if (!client) {
      const copy: McpServerConfig = { ...config, args: [...(config.args ?? [])] };
      const rawClient = this.clientFactory ? this.clientFactory(copy) : createMcpClient(copy);
      client = this.disableCircuitBreaker
        ? rawClient
        : wrapMcpClientWithResilience(rawClient, this.circuitBreakerOptions ?? {});
      this.clients.set(name, client);
    }
    return client;
  }

  private async ensureClient(name: string): Promise<McpClientInterface> {
    const client = this.clientFor(name);
    await client.connect();
    return client;
  }

  private usedNamesOutsideServer(serverName: string): Set<string> {
    const used = new Set<string>();
    for (const [exposedName, binding] of this.bindings) {
      if (binding.serverName !== serverName) used.add(exposedName);
    }
    return used;
  }

  async refreshServerTools(serverName: string, options: McpRequestOptions = {}): Promise<McpToolBinding[]> {
    const client = await this.ensureClient(serverName);
    try {
      const tools = await client.listTools(options);
      const used = this.usedNamesOutsideServer(serverName);
      const nextBindings = new Map<string, McpToolBinding>();
      const livePairs = new Set<string>();

      for (const tool of tools) {
        const key = pairKey(serverName, tool.name);
        livePairs.add(key);
        let exposedName = this.exposedNameByPair.get(key);
        if (!exposedName || used.has(exposedName)) {
          exposedName = allocateToolName(makeMcpToolName(serverName, tool.name), used);
          this.exposedNameByPair.set(key, exposedName);
        }
        used.add(exposedName);
        const binding: McpToolBinding = {
          serverName,
          toolName: tool.name,
          exposedName,
          definition: definitionFor(serverName, tool, exposedName),
          tool: { ...tool },
        };
        nextBindings.set(exposedName, binding);
      }

      for (const [exposedName, binding] of [...this.bindings]) {
        if (binding.serverName === serverName) this.bindings.delete(exposedName);
      }
      for (const key of [...this.exposedNameByPair.keys()]) {
        if (key.startsWith(`${serverName}\0`) && !livePairs.has(key)) this.exposedNameByPair.delete(key);
      }
      for (const [exposedName, binding] of nextBindings) this.bindings.set(exposedName, binding);
      this.lastErrors.delete(serverName);
      return [...nextBindings.values()].map(cloneBinding);
    } catch (error) {
      const message = mcpErrorMessage(error);
      this.lastErrors.set(serverName, message);
      throw error;
    }
  }

  async discoverTools(serverNames?: string[], options: McpRequestOptions = {}): Promise<McpDiscoveryResult> {
    const names = serverNames ?? this.listServerNames();
    const discovered: McpToolBinding[] = [];
    const errors: McpDiscoveryError[] = [];
    await Promise.all(names.map(async (name) => {
      try {
        discovered.push(...await this.refreshServerTools(name, options));
      } catch (error) {
        errors.push({ serverName: name, error: mcpErrorMessage(error) });
      }
    }));
    discovered.sort((a, b) => a.exposedName.localeCompare(b.exposedName));
    errors.sort((a, b) => a.serverName.localeCompare(b.serverName));
    return { tools: discovered, errors };
  }

  async listToolDefinitions(options: { refresh?: boolean; throwOnError?: boolean; request?: McpRequestOptions } = {}): Promise<McpToolBinding[]> {
    if (options.refresh || this.bindings.size === 0) {
      const discovery = await this.discoverTools(undefined, options.request ?? {});
      if (options.throwOnError && discovery.errors.length) {
        const first = discovery.errors[0];
        throw new McpError("transport_closed", `failed to discover MCP tools from ${first?.serverName ?? "server"}: ${first?.error ?? "unknown error"}`);
      }
    }
    return [...this.bindings.values()].map(cloneBinding).sort((a, b) => a.exposedName.localeCompare(b.exposedName));
  }

  getToolBinding(exposedName: string): McpToolBinding | undefined {
    const binding = this.bindings.get(exposedName);
    return binding ? cloneBinding(binding) : undefined;
  }

  async callServerTool(serverName: string, toolName: string, args: Record<string, unknown> = {}, options: McpRequestOptions = {}): Promise<NormalizedMcpToolCallResult> {
    const client = await this.ensureClient(serverName);
    const raw = await client.callTool(toolName, args, options);
    return normalizeMcpToolCallResult(raw, {
      ...(this.maxResultTextChars !== undefined ? { maxTextChars: this.maxResultTextChars } : {}),
    });
  }

  async callTool(exposedName: string, args: Record<string, unknown> = {}, options: McpRequestOptions = {}): Promise<NormalizedMcpToolCallResult> {
    let binding = this.bindings.get(exposedName);
    if (!binding) {
      await this.discoverTools();
      binding = this.bindings.get(exposedName);
    }
    if (!binding) throw new McpError("config_error", `unknown MCP tool: ${exposedName}`);
    return this.callServerTool(binding.serverName, binding.toolName, args, options);
  }

  private resourcesPromptsClient(client: McpClientInterface): McpResourcesPromptsClientInterface {
    const candidate = client as Partial<McpResourcesPromptsClientInterface>;
    if (
      typeof candidate.listResourcesPage !== "function" ||
      typeof candidate.listResources !== "function" ||
      typeof candidate.readResource !== "function" ||
      typeof candidate.listPromptsPage !== "function" ||
      typeof candidate.listPrompts !== "function" ||
      typeof candidate.getPrompt !== "function"
    ) {
      throw new McpError("config_error", `MCP client for server ${client.serverName} does not implement resources/prompts APIs`);
    }
    return candidate as McpResourcesPromptsClientInterface;
  }

  /** Truthful server capability object exactly as returned by initialize; null before connect. */
  serverCapabilities(name: string): Record<string, unknown> | null {
    const client = this.clients.get(name);
    if (!client || !this.configs.has(name)) return null;
    return { ...client.serverCapabilities };
  }

  getServerCapabilities(name: string): Record<string, unknown> | null {
    return this.serverCapabilities(name);
  }

  /** Connect servers concurrently and collect their untouched initialize capabilities. */
  async discoverCapabilities(serverNames?: string[], options: McpRequestOptions = {}): Promise<McpCapabilitiesDiscoveryResult> {
    const names = serverNames ?? this.listServerNames();
    const capabilities: Record<string, Record<string, unknown>> = {};
    const errors: McpDiscoveryError[] = [];
    await Promise.all(names.map(async (name) => {
      try {
        const client = await this.ensureClient(name);
        if (options.timeoutMs !== undefined || options.signal) {
          // Some callers use the request timeout as a discovery deadline. A ping
          // is both a real health probe and a way to honor that deadline after connect.
          await client.ping(options);
        }
        capabilities[name] = { ...client.serverCapabilities };
        this.lastErrors.delete(name);
      } catch (error) {
        const message = mcpErrorMessage(error);
        this.lastErrors.set(name, message);
        errors.push({ serverName: name, error: message });
      }
    }));
    errors.sort((a, b) => a.serverName.localeCompare(b.serverName));
    return { capabilities, errors };
  }

  async listServerResources(serverName: string, options: McpRequestOptions & { maxPages?: number } = {}): Promise<McpResource[]> {
    const client = await this.ensureClient(serverName);
    return this.resourcesPromptsClient(client).listResources(options);
  }

  async listResources(serverName: string, options: McpRequestOptions & { maxPages?: number } = {}): Promise<McpResource[]> {
    return this.listServerResources(serverName, options);
  }

  async readServerResource(serverName: string, uri: string, options: McpRequestOptions = {}): Promise<McpResourceReadResult> {
    const client = await this.ensureClient(serverName);
    return this.resourcesPromptsClient(client).readResource(uri, options);
  }

  async readResource(serverName: string, uri: string, options: McpRequestOptions = {}): Promise<McpResourceReadResult> {
    return this.readServerResource(serverName, uri, options);
  }

  async listServerPrompts(serverName: string, options: McpRequestOptions & { maxPages?: number } = {}): Promise<McpPrompt[]> {
    const client = await this.ensureClient(serverName);
    return this.resourcesPromptsClient(client).listPrompts(options);
  }

  async listPrompts(serverName: string, options: McpRequestOptions & { maxPages?: number } = {}): Promise<McpPrompt[]> {
    return this.listServerPrompts(serverName, options);
  }

  async getServerPrompt(serverName: string, name: string, args: Record<string, unknown> = {}, options: McpRequestOptions = {}): Promise<McpPromptGetResult> {
    const client = await this.ensureClient(serverName);
    return this.resourcesPromptsClient(client).getPrompt(name, args, options);
  }

  async getPrompt(serverName: string, name: string, args: Record<string, unknown> = {}, options: McpRequestOptions = {}): Promise<McpPromptGetResult> {
    return this.getServerPrompt(serverName, name, args, options);
  }

  /** Active ping health check for one server; never throws for server failure. */
  async checkServerHealth(name: string, options: McpRequestOptions = {}): Promise<McpHealthCheckResult> {
    const started = Date.now();
    try {
      const client = await this.ensureClient(name);
      if (client instanceof ResilientMcpClient) return await client.checkHealth(options);
      await client.ping({ timeoutMs: options.timeoutMs ?? 5000, ...(options.signal ? { signal: options.signal } : {}) });
      return { ok: true, latencyMs: Date.now() - started, circuitState: "closed" };
    } catch (error) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        circuitState: this.circuitStateFor(name),
        error: mcpErrorMessage(error),
      };
    }
  }

  /** Run all health probes concurrently so one hanging server cannot delay the rest beyond its own timeout. */
  async checkHealth(serverNames?: string[], options: McpRequestOptions = {}): Promise<Record<string, McpHealthCheckResult>> {
    const names = serverNames ?? this.listServerNames();
    const entries = await Promise.all(names.map(async (name) => [name, await this.checkServerHealth(name, options)] as const));
    return Object.fromEntries(entries);
  }

  private circuitStateFor(name: string): McpCircuitBreakerState {
    const client = this.clients.get(name);
    return client instanceof ResilientMcpClient ? client.circuitState : "closed";
  }

  serverStatuses(): McpServerStatus[] {
    return this.listServerNames().map((name) => {
      const client = this.clients.get(name);
      const state = client?.state ?? "not_started";
      const lastError = this.lastErrors.get(name) ?? client?.lastError ?? undefined;
      const stderrTail = client?.getStderrTail() || undefined;
      const resilient = client instanceof ResilientMcpClient ? client : null;
      return {
        name,
        state,
        connected: state === "ready",
        toolCount: [...this.bindings.values()].filter((binding) => binding.serverName === name).length,
        ...(resilient ? { circuitState: resilient.circuitState, consecutiveFailures: resilient.breaker.consecutiveFailures } : {}),
        ...(client && client.initializeResult ? { capabilities: { ...client.serverCapabilities } } : {}),
        ...(lastError ? { lastError } : {}),
        ...(stderrTail ? { stderrTail } : {}),
      };
    });
  }

  async closeServer(name: string): Promise<void> {
    const client = this.clients.get(name);
    if (client) await client.close();
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.clients.values()].map((client) => client.close().catch(() => undefined)));
  }
}
