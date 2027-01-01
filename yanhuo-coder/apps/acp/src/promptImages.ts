import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_IMAGE_BYTES,
  MAX_IMAGES_PER_PROMPT,
  MAX_PROMPT_IMAGE_BYTES,
  isAllowedImageMimeType,
  normalizeImageMimeType,
  pathWithin,
  probeImageDimensions,
  realpathSafe,
  sniffImageMimeType,
  type UserContentPart,
} from "../../../packages/shared/src/index";
import { writeSessionBlob } from "../../../packages/sessions/src/blobs";

export interface ParsedPromptContent {
  text: string;
  parts: UserContentPart[];
  hasImages: boolean;
  echoContent: Array<Record<string, unknown>>;
}

export class PromptImageError extends Error {
  readonly code = -32602;
  constructor(message: string) {
    super(message);
    this.name = "PromptImageError";
  }
}

function invalid(message: string): never {
  throw new PromptImageError(message);
}

function stripDataUrl(data: string): { mimeType?: string; payload: string } {
  const match = data.match(/^data:([^;,]+);base64,([\s\S]+)$/i);
  if (!match) return { payload: data };
  return { ...(match[1] ? { mimeType: match[1] } : {}), payload: match[2] ?? "" };
}

export function estimateDecodedBase64Bytes(compact: string): number {
  if (!compact) return 0;
  const padding = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0;
  return Math.floor(compact.length / 4) * 3 - padding;
}

function decodeBase64(data: string): Buffer {
  const compact = data.replace(/\s+/g, "");
  if (!compact) invalid("image data is empty");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact) || compact.length % 4 !== 0) {
    invalid("image data must be standard base64");
  }
  const estimated = estimateDecodedBase64Bytes(compact);
  if (estimated > MAX_IMAGE_BYTES) {
    invalid(`image exceeds the ${MAX_IMAGE_BYTES} byte decoded size limit`);
  }
  const bytes = Buffer.from(compact, "base64");
  if (!bytes.length) invalid("image data decoded to an empty payload");
  if (bytes.length > MAX_IMAGE_BYTES) {
    invalid(`image exceeds the ${MAX_IMAGE_BYTES} byte decoded size limit`);
  }
  return bytes;
}

function mimeFromBlock(row: Record<string, unknown>): string {
  const raw = row.mimeType ?? row.mime_type ?? row.mediaType ?? row.media_type;
  return typeof raw === "string" ? raw.trim() : "";
}

function resolveFileUri(uri: string, roots: string[]): string {
  let filePath: string;
  try {
    filePath = fileURLToPath(uri);
  } catch {
    invalid(`image uri is not a valid file URL: ${uri}`);
  }
  const resolved = realpathSafe(path.resolve(filePath)) ?? path.resolve(filePath);
  const allowed = roots
    .map((root) => realpathSafe(path.resolve(root)) ?? path.resolve(root))
    .some((root) => pathWithin(root, resolved));
  if (!allowed) invalid("image uri must be a file: path inside the session cwd or imported attachment root");
  if (!fs.existsSync(resolved)) invalid(`image file does not exist: ${resolved}`);
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) invalid(`image file does not exist: ${resolved}`);
  if (stat.size > MAX_IMAGE_BYTES) {
    invalid(`image exceeds the ${MAX_IMAGE_BYTES} byte decoded size limit`);
  }
  return resolved;
}

function readImageBytes(row: Record<string, unknown>, roots: string[], remainingTotalBytes: number): { bytes: Buffer; mimeType: string } {
  const declaredMime = mimeFromBlock(row);
  const uri = typeof row.uri === "string" ? row.uri.trim() : "";
  if (uri) {
    if (/^https?:/i.test(uri)) invalid("remote http(s) image URIs are not allowed");
    if (!/^file:/i.test(uri)) invalid("image uri must use the file: scheme");
    const filePath = resolveFileUri(uri, roots);
    const stat = fs.statSync(filePath);
    if (stat.size > remainingTotalBytes) {
      invalid(`prompt images exceed the ${MAX_PROMPT_IMAGE_BYTES} byte combined decoded size limit`);
    }
    const bytes = fs.readFileSync(filePath);
    if (bytes.length > MAX_IMAGE_BYTES) {
      invalid(`image exceeds the ${MAX_IMAGE_BYTES} byte decoded size limit`);
    }
    const sniffed = sniffImageMimeType(bytes);
    const mimeType = declaredMime || sniffed || "";
    return { bytes, mimeType };
  }
  if (typeof row.data !== "string" || !row.data) invalid("image block requires base64 data or a file: uri");
  const stripped = stripDataUrl(row.data);
  const compact = stripped.payload.replace(/\s+/g, "");
  if (compact && /^[A-Za-z0-9+/]+={0,2}$/.test(compact) && compact.length % 4 === 0) {
    const estimated = estimateDecodedBase64Bytes(compact);
    if (estimated > remainingTotalBytes) {
      invalid(`prompt images exceed the ${MAX_PROMPT_IMAGE_BYTES} byte combined decoded size limit`);
    }
  }
  const bytes = decodeBase64(stripped.payload);
  const mimeType = declaredMime || stripped.mimeType || sniffImageMimeType(bytes) || "";
  return { bytes, mimeType };
}

export function parseAcpPromptContent(
  prompt: unknown,
  options: { cwd: string; sessionDir: string; attachmentRoots?: string[] },
): ParsedPromptContent {
  if (!Array.isArray(prompt)) return { text: "", parts: [], hasImages: false, echoContent: [] };
  const parts: UserContentPart[] = [];
  const echoContent: Array<Record<string, unknown>> = [];
  const textParts: string[] = [];
  let imageCount = 0;
  let imageBytes = 0;
  const roots = [options.cwd, options.sessionDir, ...(options.attachmentRoots ?? [])];

  for (const block of prompt) {
    if (!block || typeof block !== "object") continue;
    const row = block as Record<string, unknown>;
    if (row.type === "text") {
      const text = String(row.text ?? "");
      parts.push({ type: "text", text });
      textParts.push(text);
      echoContent.push({ type: "text", text });
      continue;
    }
    if (row.type === "resource" && row.resource && typeof row.resource === "object") {
      const resource = row.resource as Record<string, unknown>;
      if (typeof resource.text === "string") {
        parts.push({ type: "text", text: resource.text });
        textParts.push(resource.text);
        echoContent.push({ type: "text", text: resource.text });
      }
      continue;
    }
    if (row.type === "resource_link") {
      const text = `[resource link] ${String(row.uri ?? row.url ?? row.name ?? "")}`;
      parts.push({ type: "text", text });
      textParts.push(text);
      echoContent.push({ type: "text", text });
      continue;
    }
    if (row.type !== "image") continue;

    imageCount += 1;
    if (imageCount > MAX_IMAGES_PER_PROMPT) invalid(`prompt exceeds the maximum of ${MAX_IMAGES_PER_PROMPT} images`);
    const { bytes, mimeType: rawMime } = readImageBytes(row, roots, MAX_PROMPT_IMAGE_BYTES - imageBytes);
    if (!isAllowedImageMimeType(rawMime)) {
      invalid(`unsupported image MIME type: ${rawMime || "(missing)"}; allowed: image/png, image/jpeg, image/jpg, image/webp, image/gif`);
    }
    const sniffed = sniffImageMimeType(bytes);
    const mimeType = normalizeImageMimeType(rawMime);
    if (sniffed && normalizeImageMimeType(sniffed) !== mimeType) {
      invalid(`image MIME type ${rawMime} does not match file contents (${sniffed})`);
    }
    if (bytes.length > MAX_IMAGE_BYTES) invalid(`image exceeds the ${MAX_IMAGE_BYTES} byte decoded size limit`);
    imageBytes += bytes.length;
    if (imageBytes > MAX_PROMPT_IMAGE_BYTES) invalid(`prompt images exceed the ${MAX_PROMPT_IMAGE_BYTES} byte combined decoded size limit`);
    const stored = writeSessionBlob(options.sessionDir, bytes, mimeType);
    const dimensions = probeImageDimensions(bytes, mimeType);
    const imagePart: UserContentPart = {
      type: "image",
      mimeType,
      sha256: stored.sha256,
      byteLength: stored.byteLength,
      blobRef: stored.blobRef,
      ...(dimensions.width ? { width: dimensions.width } : {}),
      ...(dimensions.height ? { height: dimensions.height } : {}),
    };
    parts.push(imagePart);
    echoContent.push({ type: "image", mimeType, sha256: stored.sha256, byteLength: stored.byteLength });
  }

  return {
    text: textParts.join("\n").trim(),
    parts,
    hasImages: imageCount > 0,
    echoContent,
  };
}
