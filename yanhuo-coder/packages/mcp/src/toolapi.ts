import { McpError } from "./errors";
import type {
  McpInitializeResult,
  McpRequestOptions,
  McpTool,
  McpToolCallResult,
  McpToolsListPage,
} from "./types";

/**
 * Transport-independent MCP method helpers shared by the stdio and the
 * Streamable HTTP clients. Each helper only needs a way to send a JSON-RPC
 * request and wait for its result.
 */
export type McpRequestFn = <T = unknown>(method: string, params?: unknown, options?: McpRequestOptions) => Promise<T>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function normalizeMcpTool(raw: unknown): McpTool | null {
  if (!isRecord(raw) || typeof raw.name !== "string" || !raw.name.trim()) return null;
  return {
    ...raw,
    name: raw.name,
    ...(typeof raw.description === "string" ? { description: raw.description } : {}),
    ...(typeof raw.title === "string" ? { title: raw.title } : {}),
    ...(isRecord(raw.inputSchema) ? { inputSchema: raw.inputSchema } : {}),
    ...(isRecord(raw.outputSchema) ? { outputSchema: raw.outputSchema } : {}),
    ...(isRecord(raw.annotations) ? { annotations: raw.annotations } : {}),
  } as McpTool;
}

export function parseMcpInitializeResult(raw: unknown, serverName: string, _fallbackProtocolVersion: string): McpInitializeResult {
  if (
    !isRecord(raw) ||
    typeof raw.protocolVersion !== "string" ||
    !raw.protocolVersion.trim() ||
    !isRecord(raw.capabilities) ||
    !isRecord(raw.serverInfo) ||
    typeof raw.serverInfo.name !== "string" ||
    !raw.serverInfo.name.trim() ||
    typeof raw.serverInfo.version !== "string" ||
    !raw.serverInfo.version.trim()
  ) {
    throw new McpError("protocol_error", `MCP server ${serverName} returned a malformed initialize result`);
  }
  const serverInfo = raw.serverInfo;
  return {
    protocolVersion: raw.protocolVersion,
    capabilities: raw.capabilities,
    serverInfo: {
      name: serverInfo.name as string,
      version: serverInfo.version as string,
    },
    ...(typeof raw.instructions === "string" ? { instructions: raw.instructions } : {}),
    raw,
  };
}

export async function listMcpToolsPage(
  requestFn: McpRequestFn,
  serverName: string,
  cursor: string | undefined,
  options: McpRequestOptions = {},
): Promise<McpToolsListPage> {
  const raw = await requestFn<unknown>("tools/list", cursor ? { cursor } : {}, options);
  if (!isRecord(raw) || !Array.isArray(raw.tools)) {
    throw new McpError("protocol_error", `MCP server ${serverName} returned malformed tools/list result`);
  }
  const normalizedTools = raw.tools.map((item) => normalizeMcpTool(item));
  if (normalizedTools.some((item) => !item)) {
    throw new McpError("protocol_error", `MCP server ${serverName} returned malformed tool entries`);
  }
  const tools = normalizedTools as McpTool[];
  return {
    tools,
    ...(typeof raw.nextCursor === "string" && raw.nextCursor ? { nextCursor: raw.nextCursor } : {}),
    raw,
  };
}

export async function listAllMcpTools(
  requestFn: McpRequestFn,
  serverName: string,
  options: McpRequestOptions & { maxPages?: number } = {},
): Promise<McpTool[]> {
  const maxPages = Math.max(1, Math.min(1000, Math.floor(options.maxPages ?? 100)));
  const tools: McpTool[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const result = await listMcpToolsPage(requestFn, serverName, cursor, options);
    tools.push(...result.tools);
    if (!result.nextCursor) return tools;
    if (seenCursors.has(result.nextCursor)) {
      throw new McpError("protocol_error", `MCP server ${serverName} repeated a tools/list pagination cursor`);
    }
    seenCursors.add(result.nextCursor);
    cursor = result.nextCursor;
  }
  throw new McpError("protocol_error", `MCP server ${serverName} exceeded the tools/list pagination limit`);
}

export async function callMcpTool(
  requestFn: McpRequestFn,
  serverName: string,
  name: string,
  args: Record<string, unknown> = {},
  options: McpRequestOptions = {},
): Promise<McpToolCallResult> {
  const raw = await requestFn<unknown>("tools/call", { name, arguments: args }, options);
  if (!isRecord(raw)) throw new McpError("protocol_error", `MCP server ${serverName} returned malformed tools/call result`);
  return raw as McpToolCallResult;
}
