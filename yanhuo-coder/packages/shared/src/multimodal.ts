import type { UserContentPart, UserMessageContent } from "./types";

export const ALLOWED_IMAGE_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
] as const;

export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_IMAGES_PER_PROMPT = 8;
export const MAX_PROMPT_IMAGE_BYTES = 12 * 1024 * 1024;
export const DEFAULT_IMAGE_TOKEN_ESTIMATE = 1024;

export function normalizeImageMimeType(mimeType: string): string {
  const normalized = mimeType.trim().toLowerCase();
  if (normalized === "image/jpg") return "image/jpeg";
  return normalized;
}

export function isAllowedImageMimeType(mimeType: string): boolean {
  const normalized = mimeType.trim().toLowerCase();
  return (ALLOWED_IMAGE_MIME_TYPES as readonly string[]).includes(normalized);
}

export function isUserContentParts(content: UserMessageContent): content is UserContentPart[] {
  return Array.isArray(content);
}

export function userContentText(content: UserMessageContent | undefined | null): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is Extract<UserContentPart, { type: "text" }> => part?.type === "text")
    .map((part) => part.text)
    .join("\n");
}

export function userContentHasImages(content: UserMessageContent | undefined | null): boolean {
  return Array.isArray(content) && content.some((part) => part?.type === "image");
}

export function userContentImageParts(content: UserMessageContent | undefined | null): Array<Extract<UserContentPart, { type: "image" }>> {
  if (!Array.isArray(content)) return [];
  return content.filter((part): part is Extract<UserContentPart, { type: "image" }> => part?.type === "image");
}

export function userContentCharLength(content: UserMessageContent | undefined | null): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  return content.reduce((total, part) => {
    if (part?.type === "text") return total + part.text.length;
    if (part?.type === "image") return total + 32;
    return total;
  }, 0);
}

export function estimateImageTokens(part: { width?: number; height?: number }): number {
  const width = typeof part.width === "number" && Number.isFinite(part.width) && part.width > 0 ? part.width : 0;
  const height = typeof part.height === "number" && Number.isFinite(part.height) && part.height > 0 ? part.height : 0;
  if (!width || !height) return DEFAULT_IMAGE_TOKEN_ESTIMATE;
  return 85 + 170 * Math.ceil(width / 512) * Math.ceil(height / 512);
}

export function estimateUserContentTokens(
  content: UserMessageContent,
  estimateText: (text: string) => number,
): number {
  if (typeof content === "string") return estimateText(content);
  let tokens = 0;
  for (const part of content) {
    if (part?.type === "text") tokens += estimateText(part.text);
    else if (part?.type === "image") tokens += estimateImageTokens(part);
  }
  return tokens;
}

export function appendTextToUserContent(content: UserMessageContent, extra: string): UserMessageContent {
  if (!extra) return content;
  if (typeof content === "string") return content ? `${content}\n\n${extra}` : extra;
  return [...content, { type: "text", text: extra }];
}

export function describeUserContentForLog(content: UserMessageContent): string {
  if (typeof content === "string") return content;
  return content.map((part) => {
    if (part.type === "text") return part.text;
    return `[image mime=${part.mimeType} sha256=${part.sha256} bytes=${part.byteLength}]`;
  }).join("\n");
}

export function probeImageDimensions(bytes: Buffer, mimeType: string): { width?: number; height?: number } {
  const mime = normalizeImageMimeType(mimeType);
  try {
    if (mime === "image/png" && bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50) {
      return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
    }
    if (mime === "image/gif" && bytes.length >= 10 && bytes[0] === 0x47 && bytes[1] === 0x49) {
      return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
    }
    if (mime === "image/jpeg") return probeJpegDimensions(bytes);
    if (mime === "image/webp") return probeWebpDimensions(bytes);
  } catch {
    return {};
  }
  return {};
}

function probeJpegDimensions(bytes: Buffer): { width?: number; height?: number } {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return {};
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1] ?? 0;
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const size = bytes.readUInt16BE(offset + 2);
    if (size < 2) return {};
    const isSof = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf);
    if (isSof && offset + 8 < bytes.length) {
      return { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) };
    }
    offset += 2 + size;
  }
  return {};
}

function probeWebpDimensions(bytes: Buffer): { width?: number; height?: number } {
  if (bytes.length < 30) return {};
  if (bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WEBP") return {};
  const chunk = bytes.toString("ascii", 12, 16);
  if (chunk === "VP8X" && bytes.length >= 30) {
    const width = 1 + bytes[24]! + (bytes[25]! << 8) + (bytes[26]! << 16);
    const height = 1 + bytes[27]! + (bytes[28]! << 8) + (bytes[29]! << 16);
    return { width, height };
  }
  if (chunk === "VP8 " && bytes.length >= 30) {
    return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === "VP8L" && bytes.length >= 25) {
    const bits = bytes.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  return {};
}

export function sniffImageMimeType(bytes: Buffer): string | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return "image/gif";
  if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return null;
}
