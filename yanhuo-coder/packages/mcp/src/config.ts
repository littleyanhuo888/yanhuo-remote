import { McpError } from "./errors";
import type { McpServerConfig } from "./types";

export type McpResolvedTransport = "stdio" | "http" | "sse";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Resolve which transport a config uses. An explicit `type` always wins;
 * otherwise a non-empty `command` implies stdio (backwards compatible) and a
 * non-empty `url` implies the Streamable HTTP transport. When neither is set
 * the resolution falls back to stdio so validation can report the missing
 * command with a useful message.
 */
export function resolveMcpTransport(config: McpServerConfig): McpResolvedTransport {
  if (config.type === "http" || config.type === "streamable-http") return "http";
  if (config.type === "sse") return "sse";
  if (config.type === "stdio") return "stdio";
  if (typeof config.command === "string" && config.command.trim()) return "stdio";
  if (typeof config.url === "string" && config.url.trim()) return "http";
  return "stdio";
}

const KNOWN_TRANSPORT_TYPES = new Set(["stdio", "http", "streamable-http", "sse"]);

/**
 * Validate an MCP server config for either transport. Throws `config_error`
 * McpErrors with messages that never include header values or URL credentials.
 */
export function validateMcpServerConfig(config: McpServerConfig): void {
  if (!config || typeof config !== "object") throw new McpError("config_error", "MCP server config must be an object");
  if (typeof config.name !== "string" || !config.name.trim()) throw new McpError("config_error", "MCP server name is empty");

  if (config.type !== undefined) {
    if (typeof config.type !== "string" || !KNOWN_TRANSPORT_TYPES.has(config.type)) {
      throw new McpError(
        "config_error",
        `MCP server ${config.name} has unsupported transport type ${JSON.stringify(config.type)}; supported types: stdio, http, streamable-http, sse`,
      );
    }
  }

  if (config.args !== undefined && (!Array.isArray(config.args) || config.args.some((arg) => typeof arg !== "string"))) {
    throw new McpError("config_error", `MCP server ${config.name} args must be a string array`);
  }
  if (config.env !== undefined) {
    if (!isRecord(config.env) || Object.values(config.env).some((value) => typeof value !== "string")) {
      throw new McpError("config_error", `MCP server ${config.name} env values must be strings`);
    }
  }
  if (config.headers !== undefined) {
    if (!isRecord(config.headers) || Object.values(config.headers).some((value) => typeof value !== "string")) {
      throw new McpError("config_error", `MCP server ${config.name} headers values must be strings`);
    }
    for (const [key, value] of Object.entries(config.headers)) {
      if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key)) {
        throw new McpError("config_error", `MCP server ${config.name} has an invalid HTTP header name`);
      }
      if (/[\r\n\0]/.test(value)) {
        throw new McpError("config_error", `MCP server ${config.name} header values must not contain CR/LF/NUL`);
      }
    }
  }
  for (const key of ["connectTimeoutMs", "requestTimeoutMs", "reconnectBaseDelayMs", "reconnectMaxDelayMs"] as const) {
    const value = config[key];
    if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
      throw new McpError("config_error", `MCP server ${config.name} ${key} must be a non-negative finite number`);
    }
  }

  const transport = resolveMcpTransport(config);
  if (transport === "stdio") {
    if (typeof config.command !== "string" || !config.command.trim()) {
      throw new McpError("config_error", `MCP server ${config.name} has an empty command`);
    }
    if (/[\r\n\0]/.test(config.command)) {
      throw new McpError("config_error", `MCP server ${config.name} command must not contain control characters (CR/LF/NUL)`);
    }
    if (config.args?.some((arg) => /[\r\n\0]/.test(arg))) {
      throw new McpError("config_error", `MCP server ${config.name} args must not contain control characters (CR/LF/NUL)`);
    }
    return;
  }

  if (typeof config.url !== "string" || !config.url.trim()) {
    throw new McpError("config_error", `MCP server ${config.name} uses the ${transport === "sse" ? "legacy SSE" : "HTTP"} transport but has an empty url`);
  }
  let parsed: URL;
  try {
    parsed = new URL(config.url);
  } catch {
    throw new McpError("config_error", `MCP server ${config.name} has an invalid url (cannot be parsed)`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new McpError("config_error", `MCP server ${config.name} url must use http or https, got ${JSON.stringify(parsed.protocol)}`);
  }
}
