import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ensureSecureDirectory, ensureSecureFilePermissions, realpathSafe } from "../../shared/src/index";

export function canonicalizeDaemonHome(homeDir: string): string {
  const resolved = path.resolve(homeDir);
  const real = realpathSafe(resolved) ?? resolved;
  const normalized = path.normalize(real);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/** Endpoint required by the v0.3 daemon contract for a canonical daemon home. */
export function daemonEndpointForHome(homeDir: string, platform: NodeJS.Platform = process.platform): string {
  const canonical = canonicalizeDaemonHome(homeDir);
  const suffix = crypto.createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 16);
  if (platform === "win32") {
    const backslash = "\\";
    return `${backslash}${backslash}.${backslash}pipe${backslash}yanhuo-coder-daemon-${suffix}`;
  }
  return path.join(path.resolve(homeDir), "daemon.sock");
}

export function daemonTokenFile(homeDir: string): string {
  return path.join(path.resolve(homeDir), "daemon.token");
}

export function daemonLockFile(homeDir: string): string {
  return path.join(path.resolve(homeDir), "daemon.lock");
}

function validDaemonToken(token: string): boolean {
  return token.length >= 32 && token.length <= 512 && !/\s/.test(token);
}

function writeAllAndSync(fd: number, buffer: Buffer): void {
  let written = 0;
  while (written < buffer.length) {
    const chunk = fs.writeSync(fd, buffer, written, buffer.length - written, null);
    if (chunk <= 0) throw new Error("short write creating daemon token");
    written += chunk;
  }
  fs.fsyncSync(fd);
}

/**
 * Create the token without a time-of-check/time-of-use race. A temporary file is
 * fully written and fsynced, then hard-linked into place; link(2) fails rather
 * than replacing another winner's token. The wx fallback covers filesystems
 * without hard-link support.
 */
function createTokenNoReplace(file: string, token: string): void {
  const temp = `${file}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  try {
    const fd = fs.openSync(temp, "wx", 0o600);
    try {
      writeAllAndSync(fd, Buffer.from(token, "utf8"));
      if (process.platform !== "win32") fs.fchmodSync(fd, 0o600);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.linkSync(temp, file);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") throw error;
      // Rare filesystems may not support hard links. Fall back to atomic-exclusive
      // creation; this is still race-safe, just slightly less crash-atomic.
      const fd = fs.openSync(file, "wx", 0o600);
      try {
        writeAllAndSync(fd, Buffer.from(token, "utf8"));
        if (process.platform !== "win32") fs.fchmodSync(fd, 0o600);
      } finally {
        fs.closeSync(fd);
      }
    }
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

/** Read or create the daemon token, enforcing 0600 on POSIX. */
export function ensureDaemonToken(homeDir: string): string {
  const resolved = path.resolve(homeDir);
  ensureSecureDirectory(resolved);
  const file = daemonTokenFile(resolved);
  for (let attempt = 0; attempt < 4; attempt++) {
    let existing = "";
    try {
      existing = fs.readFileSync(file, "utf8");
    } catch {
      // missing or unreadable: creation below handles missing; unreadable surfaces
      // as an error when creation fails, which is preferable to silently replacing it
    }
    if (validDaemonToken(existing)) {
      ensureSecureFilePermissions(file, 0o600);
      return existing;
    }
    if (fs.existsSync(file)) {
      // A corrupt or crash-truncated token (including the zero-byte wx stub) is
      // never overwritten in place while another process may be inspecting it.
      // Quarantine it first, then race safely to create.
      try {
        fs.renameSync(file, `${file}.corrupt-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`);
      } catch {
        // Another starter may have won the quarantine race; re-read.
        continue;
      }
    }
    const token = crypto.randomBytes(32).toString("hex");
    try {
      createTokenNoReplace(file, token);
      ensureSecureFilePermissions(file, 0o600);
      return token;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
  }
  // Another concurrent creator won; the token must now be readable and valid.
  const token = fs.readFileSync(file, "utf8");
  if (!validDaemonToken(token)) throw new Error(`invalid daemon token file: ${file}`);
  ensureSecureFilePermissions(file, 0o600);
  return token;
}

/**
 * Constant-time token comparison. Both sides are hashed first so the compare
 * neither depends on input length nor requires timingSafeEqual's equal-length
 * precondition.
 */
export function constantTimeTokenEqual(presented: unknown, expected: string): boolean {
  if (typeof presented !== "string" || presented.length === 0 || expected.length === 0) return false;
  const left = crypto.createHash("sha256").update(presented, "utf8").digest();
  const right = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(left, right);
}
