import { McpClient } from "./client";
import { resolveMcpTransport } from "./config";
import { McpHttpClient, type McpHttpClientOptions } from "./http-client";
import type { McpClientEventHandlers, McpClientInterface, McpServerConfig } from "./types";

/**
 * Create the right client implementation for a server config:
 * stdio configs spawn a subprocess, HTTP configs use the Streamable HTTP
 * transport. Transport resolution: explicit `type` wins, then a non-empty
 * `command` implies stdio, then a non-empty `url` implies HTTP.
 */
export function createMcpClient(
  config: McpServerConfig,
  handlers: McpClientEventHandlers = {},
  options: McpHttpClientOptions = {},
): McpClientInterface {
  if (resolveMcpTransport(config) === "http") return new McpHttpClient(config, handlers, options);
  return new McpClient(config, handlers);
}
