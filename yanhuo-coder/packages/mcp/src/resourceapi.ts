import { McpError } from "./errors";
import type { McpRequestFn } from "./toolapi";
import type {
  McpPrompt,
  McpPromptArgument,
  McpPromptGetResult,
  McpPromptMessage,
  McpPromptsListPage,
  McpRequestOptions,
  McpResource,
  McpResourceContents,
  McpResourceReadResult,
  McpResourcesListPage,
} from "./types";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeResource(raw: unknown): McpResource | null {
  if (!isRecord(raw) || typeof raw.uri !== "string" || !raw.uri.trim()) return null;
  if (typeof raw.name !== "string" || !raw.name.trim()) return null;
  return {
    ...raw,
    uri: raw.uri,
    name: raw.name,
    ...(typeof raw.title === "string" ? { title: raw.title } : {}),
    ...(typeof raw.description === "string" ? { description: raw.description } : {}),
    ...(typeof raw.mimeType === "string" ? { mimeType: raw.mimeType } : {}),
    ...(typeof raw.size === "number" && Number.isFinite(raw.size) ? { size: raw.size } : {}),
    ...(isRecord(raw.annotations) ? { annotations: raw.annotations } : {}),
  } as McpResource;
}

function normalizePromptArgument(raw: unknown): McpPromptArgument | null {
  if (!isRecord(raw) || typeof raw.name !== "string" || !raw.name.trim()) return null;
  return {
    ...raw,
    name: raw.name,
    ...(typeof raw.description === "string" ? { description: raw.description } : {}),
    ...(typeof raw.required === "boolean" ? { required: raw.required } : {}),
  } as McpPromptArgument;
}

function normalizePrompt(raw: unknown): McpPrompt | null {
  if (!isRecord(raw) || typeof raw.name !== "string" || !raw.name.trim()) return null;
  let args: McpPromptArgument[] | undefined;
  if (Array.isArray(raw.arguments)) {
    args = [];
    for (const item of raw.arguments) {
      const normalized = normalizePromptArgument(item);
      if (!normalized) return null;
      args.push(normalized);
    }
  }
  return {
    ...raw,
    name: raw.name,
    ...(typeof raw.title === "string" ? { title: raw.title } : {}),
    ...(typeof raw.description === "string" ? { description: raw.description } : {}),
    ...(args ? { arguments: args } : {}),
  } as McpPrompt;
}

function normalizeResourceContents(raw: unknown): McpResourceContents | null {
  if (!isRecord(raw) || typeof raw.uri !== "string" || !raw.uri) return null;
  if (raw.text !== undefined && typeof raw.text !== "string") return null;
  if (raw.blob !== undefined && typeof raw.blob !== "string") return null;
  if (raw.text === undefined && raw.blob === undefined) return null;
  return {
    ...raw,
    uri: raw.uri,
    ...(typeof raw.mimeType === "string" ? { mimeType: raw.mimeType } : {}),
    ...(typeof raw.text === "string" ? { text: raw.text } : {}),
    ...(typeof raw.blob === "string" ? { blob: raw.blob } : {}),
  } as McpResourceContents;
}

function normalizePromptMessage(raw: unknown): McpPromptMessage | null {
  if (!isRecord(raw) || (raw.role !== "user" && raw.role !== "assistant")) return null;
  if (!isRecord(raw.content) || typeof raw.content.type !== "string" || !raw.content.type) return null;
  return { ...raw, role: raw.role, content: raw.content } as McpPromptMessage;
}

async function listPagedCollection<TItem, TPage extends { nextCursor?: string }>(
  serverName: string,
  label: string,
  fetchPage: (cursor: string | undefined) => Promise<TPage>,
  itemsOf: (page: TPage) => TItem[],
  options: McpRequestOptions & { maxPages?: number },
): Promise<TItem[]> {
  const maxPages = Math.max(1, Math.min(1000, Math.floor(options.maxPages ?? 100)));
  const items: TItem[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const result = await fetchPage(cursor);
    items.push(...itemsOf(result));
    if (!result.nextCursor) return items;
    if (seenCursors.has(result.nextCursor)) {
      throw new McpError("protocol_error", `MCP server ${serverName} repeated a ${label} pagination cursor`);
    }
    seenCursors.add(result.nextCursor);
    cursor = result.nextCursor;
  }
  throw new McpError("protocol_error", `MCP server ${serverName} exceeded the ${label} pagination limit`);
}

export async function listMcpResourcesPage(
  requestFn: McpRequestFn,
  serverName: string,
  cursor: string | undefined,
  options: McpRequestOptions = {},
): Promise<McpResourcesListPage> {
  const raw = await requestFn<unknown>("resources/list", cursor ? { cursor } : {}, options);
  if (!isRecord(raw)) throw new McpError("protocol_error", `MCP server ${serverName} returned malformed resources/list result`);
  if (!Array.isArray(raw.resources)) {
    throw new McpError("protocol_error", `MCP server ${serverName} resources/list result did not contain a resources array`);
  }
  const resources = raw.resources.map(normalizeResource).filter((item): item is McpResource => Boolean(item));
  if (resources.length !== raw.resources.length) {
    throw new McpError("protocol_error", `MCP server ${serverName} returned malformed resource entries`);
  }
  return {
    resources,
    ...(typeof raw.nextCursor === "string" && raw.nextCursor ? { nextCursor: raw.nextCursor } : {}),
    raw,
  };
}

export async function listAllMcpResources(
  requestFn: McpRequestFn,
  serverName: string,
  options: McpRequestOptions & { maxPages?: number } = {},
): Promise<McpResource[]> {
  return listPagedCollection(
    serverName,
    "resources/list",
    (cursor) => listMcpResourcesPage(requestFn, serverName, cursor, options),
    (page) => page.resources,
    options,
  );
}

export async function readMcpResource(
  requestFn: McpRequestFn,
  serverName: string,
  uri: string,
  options: McpRequestOptions = {},
): Promise<McpResourceReadResult> {
  if (typeof uri !== "string" || !uri.trim()) {
    throw new McpError("config_error", `MCP resource uri for server ${serverName} must be a non-empty string`);
  }
  const raw = await requestFn<unknown>("resources/read", { uri }, options);
  if (!isRecord(raw)) throw new McpError("protocol_error", `MCP server ${serverName} returned malformed resources/read result`);
  if (!Array.isArray(raw.contents)) {
    throw new McpError("protocol_error", `MCP server ${serverName} resources/read result did not contain a contents array`);
  }
  const contents = raw.contents.map(normalizeResourceContents).filter((item): item is McpResourceContents => Boolean(item));
  if (contents.length !== raw.contents.length) {
    throw new McpError("protocol_error", `MCP server ${serverName} returned malformed resource contents`);
  }
  return { contents, raw };
}

export async function listMcpPromptsPage(
  requestFn: McpRequestFn,
  serverName: string,
  cursor: string | undefined,
  options: McpRequestOptions = {},
): Promise<McpPromptsListPage> {
  const raw = await requestFn<unknown>("prompts/list", cursor ? { cursor } : {}, options);
  if (!isRecord(raw)) throw new McpError("protocol_error", `MCP server ${serverName} returned malformed prompts/list result`);
  if (!Array.isArray(raw.prompts)) {
    throw new McpError("protocol_error", `MCP server ${serverName} prompts/list result did not contain a prompts array`);
  }
  const prompts = raw.prompts.map(normalizePrompt).filter((item): item is McpPrompt => Boolean(item));
  if (prompts.length !== raw.prompts.length) {
    throw new McpError("protocol_error", `MCP server ${serverName} returned malformed prompt entries`);
  }
  return {
    prompts,
    ...(typeof raw.nextCursor === "string" && raw.nextCursor ? { nextCursor: raw.nextCursor } : {}),
    raw,
  };
}

export async function listAllMcpPrompts(
  requestFn: McpRequestFn,
  serverName: string,
  options: McpRequestOptions & { maxPages?: number } = {},
): Promise<McpPrompt[]> {
  return listPagedCollection(
    serverName,
    "prompts/list",
    (cursor) => listMcpPromptsPage(requestFn, serverName, cursor, options),
    (page) => page.prompts,
    options,
  );
}

export async function getMcpPrompt(
  requestFn: McpRequestFn,
  serverName: string,
  name: string,
  args: Record<string, unknown> = {},
  options: McpRequestOptions = {},
): Promise<McpPromptGetResult> {
  if (typeof name !== "string" || !name.trim()) {
    throw new McpError("config_error", `MCP prompt name for server ${serverName} must be a non-empty string`);
  }
  const raw = await requestFn<unknown>("prompts/get", { name, arguments: args }, options);
  if (!isRecord(raw)) throw new McpError("protocol_error", `MCP server ${serverName} returned malformed prompts/get result`);
  if (!Array.isArray(raw.messages)) {
    throw new McpError("protocol_error", `MCP server ${serverName} prompts/get result did not contain a messages array`);
  }
  const messages = raw.messages.map(normalizePromptMessage).filter((item): item is McpPromptMessage => Boolean(item));
  if (messages.length !== raw.messages.length) {
    throw new McpError("protocol_error", `MCP server ${serverName} returned malformed prompt messages`);
  }
  return {
    ...(typeof raw.description === "string" ? { description: raw.description } : {}),
    messages,
    raw,
  };
}
