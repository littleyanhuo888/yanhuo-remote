import type { ToolDefinition } from "../../shared/src/index";
import { validateMcpServerConfig } from "./config";
import { McpError, mcpErrorMessage } from "./errors";
import { createMcpClient } from "./factory";
import { makeMcpToolName } from "./naming";
import { normalizeMcpToolCallResult } from "./result";
import type {
  McpClientInterface,
  McpClientState,
  McpRequestOptions,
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
  lastError?: string;
  stderrTail?: string;
}

export interface McpClientManagerOptions {
  clientFactory?: (config: McpServerConfig) => McpClientInterface;
  maxResultTextChars?: number;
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

  constructor(configs: McpServerConfig[] = [], options: McpClientManagerOptions = {}) {
    if (options.clientFactory) this.clientFactory = options.clientFactory;
    if (options.maxResultTextChars !== undefined) this.maxResultTextChars = options.maxResultTextChars;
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
      client = this.clientFactory ? this.clientFactory(copy) : createMcpClient(copy);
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

  serverStatuses(): McpServerStatus[] {
    return this.listServerNames().map((name) => {
      const client = this.clients.get(name);
      const state = client?.state ?? "not_started";
      const lastError = this.lastErrors.get(name) ?? client?.lastError ?? undefined;
      const stderrTail = client?.getStderrTail() || undefined;
      return {
        name,
        state,
        connected: state === "ready",
        toolCount: [...this.bindings.values()].filter((binding) => binding.serverName === name).length,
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
