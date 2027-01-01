import { McpClient } from "./client";
import { resolveMcpTransport } from "./config";
import { McpHttpClient, type McpHttpClientOptions } from "./http-client";
import { McpLegacySseClient } from "./sse-client";
import type { McpClientEventHandlers, McpClientInterface, McpServerConfig } from "./types";

/**
 * Create the right client implementation for a server config:
 * stdio configs spawn a subprocess, HTTP configs use the Streamable HTTP
 * transport, and explicit `type:"sse"` configs use the legacy 2024-11-05
 * HTTP+SSE transport. Transport resolution: explicit `type` wins, then a
 * non-empty `command` implies stdio, then a non-empty `url` implies HTTP.
 */
export function createMcpClient(
  config: McpServerConfig,
  handlers: McpClientEventHandlers = {},
  options: McpHttpClientOptions = {},
): McpClientInterface {
  const transport = resolveMcpTransport(config);
  if (transport === "http") return new McpHttpClient(config, handlers, options);
  if (transport === "sse") return new McpLegacySseClient(config, handlers, options);
  return new McpClient(config, handlers);
}
