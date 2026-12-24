import type { McpToolCallResult, NormalizedMcpToolCallResult } from "./types";

const DEFAULT_MAX_TEXT_CHARS = 64 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = `\n… [MCP tool output truncated ${text.length - maxChars} chars]`;
  return `${text.slice(0, Math.max(0, maxChars - marker.length))}${marker}`;
}

function jsonPreview(value: unknown, maxChars = 2000): string {
  try {
    const text = JSON.stringify(value, null, 2) ?? String(value);
    return truncateText(text, maxChars);
  } catch {
    return String(value);
  }
}

function byteCount(base64: string): number {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

function resourceText(resource: Record<string, unknown>): string {
  const uri = typeof resource.uri === "string" ? resource.uri : "unknown-uri";
  const mimeType = typeof resource.mimeType === "string" ? resource.mimeType : "unknown MIME type";
  if (typeof resource.text === "string") {
    return `[resource ${uri} (${mimeType})]\n${resource.text}`;
  }
  if (typeof resource.blob === "string") {
    return `[binary resource ${uri} (${mimeType}), ${byteCount(resource.blob)} bytes]`;
  }
  return `[resource ${uri} (${mimeType})]`;
}

function contentBlockToText(block: unknown): string {
  if (typeof block === "string") return block;
  if (!isRecord(block)) return jsonPreview(block);
  const type = typeof block.type === "string" ? block.type : "unknown";

  if (type === "text") {
    return typeof block.text === "string" ? block.text : jsonPreview(block);
  }
  if (type === "image") {
    const mimeType = typeof block.mimeType === "string" ? block.mimeType : "unknown MIME type";
    const bytes = typeof block.data === "string" ? `, ${byteCount(block.data)} bytes` : "";
    return `[image content (${mimeType}${bytes})]`;
  }
  if (type === "audio") {
    const mimeType = typeof block.mimeType === "string" ? block.mimeType : "unknown MIME type";
    const bytes = typeof block.data === "string" ? `, ${byteCount(block.data)} bytes` : "";
    return `[audio content (${mimeType}${bytes})]`;
  }
  if (type === "resource") {
    return isRecord(block.resource) ? resourceText(block.resource) : "[resource content with malformed resource object]";
  }
  if (type === "resource_link") {
    const uri = typeof block.uri === "string" ? block.uri : "unknown-uri";
    const name = typeof block.name === "string" ? block.name : uri;
    return `[resource link ${name}: ${uri}]`;
  }
  return `[unsupported MCP content type ${type}] ${jsonPreview(block)}`;
}

export function normalizeMcpToolCallResult(result: McpToolCallResult, options: { maxTextChars?: number } = {}): NormalizedMcpToolCallResult {
  const maxTextChars = Math.max(1024, Math.floor(options.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS));
  const content = Array.isArray(result.content) ? [...result.content] : [];
  const parts = content.map(contentBlockToText).filter((part) => part.trim().length > 0);
  let text = parts.join("\n\n");
  if (!text && result.structuredContent !== undefined) text = jsonPreview(result.structuredContent, maxTextChars);
  if (!text && Object.keys(result).length > 0) text = jsonPreview(result, maxTextChars);
  return {
    text: truncateText(text, maxTextChars),
    isError: result.isError === true,
    content,
    ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
    raw: result,
  };
}
