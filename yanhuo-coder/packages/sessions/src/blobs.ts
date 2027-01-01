import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ensureSecureDirectory, pathWithin } from "../../shared/src/index";

export const SESSION_BLOBS_DIR = "blobs";

export interface SessionBlobWriteResult {
  sha256: string;
  byteLength: number;
  blobRef: string;
}

function blobExtension(mimeType: string): string {
  switch (mimeType) {
    case "image/png": return "png";
    case "image/jpeg":
    case "image/jpg": return "jpg";
    case "image/webp": return "webp";
    case "image/gif": return "gif";
    default: return "bin";
  }
}

export function sessionBlobsDir(sessionDir: string): string {
  return path.join(sessionDir, SESSION_BLOBS_DIR);
}

export function resolveSessionBlobPath(sessionDir: string, blobRef: string): string {
  const normalized = blobRef.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized.includes("..") || path.isAbsolute(blobRef)) {
    throw new Error(`invalid session blob ref: ${blobRef}`);
  }
  const resolved = path.resolve(sessionDir, normalized);
  if (!pathWithin(sessionDir, resolved)) throw new Error(`session blob ref escapes session directory: ${blobRef}`);
  return resolved;
}

export function writeSessionBlob(sessionDir: string, bytes: Buffer, mimeType: string): SessionBlobWriteResult {
  const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
  const blobRef = `${SESSION_BLOBS_DIR}/${sha256}.${blobExtension(mimeType)}`;
  const blobsDir = sessionBlobsDir(sessionDir);
  ensureSecureDirectory(sessionDir);
  ensureSecureDirectory(blobsDir);
  const target = resolveSessionBlobPath(sessionDir, blobRef);
  if (!fs.existsSync(target)) fs.writeFileSync(target, bytes);
  return { sha256, byteLength: bytes.length, blobRef };
}

export function readSessionBlob(sessionDir: string, blobRef: string): Buffer {
  const target = resolveSessionBlobPath(sessionDir, blobRef);
  return fs.readFileSync(target);
}

export function copySessionBlobs(sourceDir: string, targetDir: string): void {
  const sourceBlobs = sessionBlobsDir(sourceDir);
  if (!fs.existsSync(sourceBlobs) || !fs.statSync(sourceBlobs).isDirectory()) return;
  const targetBlobs = sessionBlobsDir(targetDir);
  ensureSecureDirectory(targetDir);
  ensureSecureDirectory(targetBlobs);
  for (const entry of fs.readdirSync(sourceBlobs, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const from = path.join(sourceBlobs, entry.name);
    const to = path.join(targetBlobs, entry.name);
    if (!fs.existsSync(to)) fs.copyFileSync(from, to);
  }
}
