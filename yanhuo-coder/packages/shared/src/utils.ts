import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const nowIso = () => new Date().toISOString();
export const randomId = (prefix: string, bytes = 8) => `${prefix}-${crypto.randomBytes(bytes).toString("hex")}`;
export const uuid = () => crypto.randomUUID();

export function truncate(text: string, max = 64 * 1024): string {
  return text.length <= max ? text : `${text.slice(0, max)}… [truncated ${text.length - max} chars]`;
}

function isCjkOrWideTokenCodePoint(code: number): boolean {
  return (
    (code >= 0x2e80 && code <= 0x2eff) || // CJK radicals
    (code >= 0x2f00 && code <= 0x2fdf) || // Kangxi radicals
    (code >= 0x3000 && code <= 0x303f) || // CJK punctuation
    (code >= 0x3040 && code <= 0x30ff) || // Hiragana & Katakana
    (code >= 0x3100 && code <= 0x31ff) || // Bopomofo & Katakana ext
    (code >= 0x3200 && code <= 0x4dbf) || // CJK compat & Ext A
    (code >= 0x4e00 && code <= 0x9fff) || // CJK Unified Ideographs
    (code >= 0xac00 && code <= 0xd7af) || // Hangul Syllables
    (code >= 0xf900 && code <= 0xfaff) || // CJK Compatibility Ideographs
    (code >= 0xfe10 && code <= 0xfe6f) || // Vertical & small forms
    (code >= 0xff00 && code <= 0xffef) || // Fullwidth & Halfwidth forms
    (code >= 0x1f000 && code <= 0x1faff) || // Emoji & pictographs
    (code >= 0x20000 && code <= 0x3ffff) // CJK Ext B+
  );
}

export function estimateTokens(value: unknown): number {
  if (value === undefined) return 0;
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  if (!serialized) return 0;
  let tokens = 0;
  for (const char of serialized) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x7f) tokens += 0.25;
    else if (isCjkOrWideTokenCodePoint(code)) tokens += 1.5;
    else tokens += 0.6;
  }
  return Math.ceil(tokens);
}

export function safeJsonParse<T>(text: string, fallback: T): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export function readJsonFile<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

/**
 * Strict JSON loading for authoritative configuration. Only a genuinely missing
 * file produces the `null` default signal; malformed JSON and all other I/O
 * failures remain visible to the caller instead of being mistaken for absence.
 * The lenient readJsonFile API above is intentionally unchanged for journals,
 * legacy imports, locks, and other best-effort readers.
 */
export function readJsonFileStrict<T>(file: string): T | null {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`could not read JSON file ${file}: ${errorMessage(error)}`, { cause: error });
  }
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    throw new Error(`invalid JSON in ${file}: ${errorMessage(error)}`, { cause: error });
  }
}

let cachedWindowsUserSid: string | null = null;
let aclFallbackWarned = false;

function lockConfigFile(file: string): void {
  try {
    const system = path.join(process.env.SystemRoot || "C:/Windows", "System32");
    if (!cachedWindowsUserSid) {
      const user = execFileSync(
        path.join(system, "whoami.exe"),
        ["/user", "/fo", "csv", "/nh"],
        { windowsHide: true, encoding: "utf8" },
      );
      const sid = user.match(/S-1-(?:\d+-)+\d+/)?.[0];
      if (!sid) {
        throw new Error(
          "Cannot determine the current user for private configuration",
        );
      }
      cachedWindowsUserSid = sid;
    }
    execFileSync(
      path.join(system, "icacls.exe"),
      [file, "/inheritance:r", "/grant:r", `*${cachedWindowsUserSid}:F`],
      { windowsHide: true, stdio: "pipe" },
    );
  } catch (error) {
    if (!aclFallbackWarned) {
      aclFallbackWarned = true;
      process.stderr.write(`[yanhuo] warning: could not tighten Windows ACL for private config (${errorMessage(error)}); continuing with inherited permissions\n`);
    }
  }
}

export interface AtomicWriteOptions {
  privateConfig?: boolean;
  /** Required final POSIX mode. Existing ordinary files retain their mode when omitted. */
  mode?: number;
}

function atomicTargetMode(filePath: string, options: AtomicWriteOptions): number {
  // Sensitive callers require the final mode even when replacing an existing,
  // previously over-permissive file. Ordinary project edits omit `mode` and
  // retain the target's executable/read bits instead.
  if (options.mode !== undefined) return options.mode;
  try {
    return fs.statSync(filePath).mode & 0o777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  // Match ordinary fs.writeFileSync creation semantics rather than stripping
  // read bits from every new project file.
  return 0o666 & ~process.umask();
}

/**
 * Same-directory atomic replacement with a securely-created temporary file.
 * Existing files retain their POSIX mode (including executable bits); new
 * ordinary files use the process umask, while sensitive callers can require
 * 0600. Windows keeps its native ACL/rename behaviour and is not chmod'ed.
 */
export function writeFileAtomic(
  filePath: string,
  data: string | Buffer,
  options: AtomicWriteOptions = {},
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const mode = atomicTargetMode(filePath, options);
  const temp = path.join(path.dirname(filePath), `.yanhuo-${crypto.randomUUID()}.tmp`);
  try {
    const fd = fs.openSync(temp, "wx", 0o600);
    try {
      if (process.platform === "win32" && options.privateConfig) {
        lockConfigFile(temp);
      }
      const buffer = typeof data === "string" ? Buffer.from(data, "utf8") : data;
      let written = 0;
      while (written < buffer.length) {
        const chunk = fs.writeSync(fd, buffer, written, buffer.length - written, null);
        if (chunk <= 0) throw new Error(`short write replacing ${filePath}`);
        written += chunk;
      }
      if (process.platform !== "win32") fs.fchmodSync(fd, mode);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, filePath);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function writeJsonAtomic(
  filePath: string,
  value: unknown,
  options: AtomicWriteOptions = {},
): void {
  writeFileAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`, options);
}

export function ensureSecureDirectory(directory: string): void {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") fs.chmodSync(directory, 0o700);
}

export function ensureSecureFilePermissions(filePath: string, mode = 0o600): void {
  if (process.platform === "win32") return;
  try {
    fs.chmodSync(filePath, mode);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function appendLineDurable(filePath: string, line: string, options: AtomicWriteOptions = {}): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const fd = fs.openSync(filePath, "a", options.mode ?? 0o666);
  try {
    if (process.platform !== "win32" && options.mode !== undefined) fs.fchmodSync(fd, options.mode);
    const buffer = Buffer.from(line.endsWith("\n") ? line : `${line}\n`, "utf8");
    let written = 0;
    while (written < buffer.length) {
      const chunk = fs.writeSync(fd, buffer, written, buffer.length - written, null);
      if (chunk <= 0) throw new Error(`short write appending to ${filePath}`);
      written += chunk;
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function realpathSafe(value: string): string | null {
  try {
    const native = fs.realpathSync.native as ((p: string) => string) | undefined;
    return native ? native(value) : fs.realpathSync(value);
  } catch {
    try {
      return fs.realpathSync(value);
    } catch {
      return null;
    }
  }
}

export interface FileTransactionLockOptions {
  /** Maximum time to wait for another live writer. Default 30 seconds. */
  timeoutMs?: number;
  /** Age before an unreadable lock can be considered crash residue. Default 5 seconds. */
  corruptGraceMs?: number;
  retryDelayMs?: number;
}

interface FileLockContents {
  token?: string;
  pid?: number;
  at?: string;
}

const lockWaitArray = new Int32Array(new SharedArrayBuffer(4));

function pauseForLock(ms: number): void {
  Atomics.wait(lockWaitArray, 0, 0, ms);
}

function lockProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function sameFileVersion(a: fs.Stats, b: fs.Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function reclaimStaleTransactionLock(lockFile: string, corruptGraceMs: number): boolean {
  let before: fs.Stats;
  try {
    before = fs.statSync(lockFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
  const contents = readJsonFile<FileLockContents>(lockFile);
  const stale = contents && typeof contents.pid === "number"
    ? !lockProcessAlive(contents.pid)
    : Date.now() - before.mtimeMs >= corruptGraceMs;
  if (!stale) return false;

  // Never unlink a replacement lock created between inspection and reclaim.
  const after = fs.statSync(lockFile);
  if (!sameFileVersion(before, after)) return false;
  fs.rmSync(lockFile, { force: true });
  return true;
}

function transactionLockFile(filePath: string): string {
  const absolute = path.resolve(filePath);
  const parent = realpathSafe(path.dirname(absolute)) ?? path.dirname(absolute);
  return path.join(parent, `.${path.basename(absolute)}.transaction.lock`);
}

function acquireTransactionLock(
  filePath: string,
  options: FileTransactionLockOptions,
): () => void {
  const lockFile = transactionLockFile(filePath);
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const timeoutMs = options.timeoutMs ?? 30_000;
  const corruptGraceMs = options.corruptGraceMs ?? 5_000;
  const retryDelayMs = Math.max(1, options.retryDelayMs ?? 10);
  const started = Date.now();
  const token = `${process.pid}:${randomId("transaction", 8)}`;

  while (true) {
    let fd: number;
    try {
      fd = fs.openSync(lockFile, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (reclaimStaleTransactionLock(lockFile, corruptGraceMs)) continue;
      if (Date.now() - started >= timeoutMs) {
        throw new Error(`timed out waiting for file transaction lock: ${lockFile}`);
      }
      pauseForLock(retryDelayMs);
      continue;
    }

    let completed = false;
    let failure: unknown;
    try {
      fs.writeFileSync(fd, JSON.stringify({ token, pid: process.pid, at: nowIso() } satisfies FileLockContents));
      if (process.platform !== "win32") fs.fchmodSync(fd, 0o600);
      fs.fsyncSync(fd);
      completed = true;
    } catch (error) {
      failure = error;
    }
    try {
      fs.closeSync(fd);
    } catch (error) {
      if (completed) failure = error;
      completed = false;
    }
    if (!completed) {
      fs.rmSync(lockFile, { force: true });
      throw failure;
    }

    return () => {
      const current = readJsonFile<FileLockContents>(lockFile);
      if (current?.token === token) fs.rmSync(lockFile, { force: true });
    };
  }
}

/** Serialize a synchronous cross-process read-modify-write transaction. */
export function withFileTransactionLock<T>(
  filePath: string,
  operation: () => T,
  options: FileTransactionLockOptions = {},
): T {
  const release = acquireTransactionLock(filePath, options);
  try {
    return operation();
  } finally {
    release();
  }
}

const isWin = process.platform === "win32";
const normCase = (value: string) => (isWin ? value.toLowerCase() : value);
export const pathsEqual = (a: string, b: string) => normCase(path.resolve(a)) === normCase(path.resolve(b));

export function pathWithin(root: string, target: string): boolean {
  const r = normCase(path.resolve(root));
  const t = normCase(path.resolve(target));
  if (r === t) return true;
  const prefix = r.endsWith(path.sep) ? r : `${r}${path.sep}`;
  return t.startsWith(prefix);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || /abort|cancel/i.test(error.message));
}

export function redactSecrets(value: unknown): unknown {
  if (typeof value === "string") {
    if (value.length <= 8) return value.startsWith("sk-") ? "[redacted]" : value;
    return value.replace(/(sk-[A-Za-z0-9_\-]{8})[A-Za-z0-9_\-]+/g, "$1…[redacted]");
  }
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = /key|token|secret|password|authorization/i.test(key) ? "[redacted]" : redactSecrets(item);
    }
    return out;
  }
  return value;
}

export function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

export function parseRetryAfterMs(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return null;
}

export function resolveOsHomeDir(): string {
  const envHome = process.env.USERPROFILE?.trim() || process.env.HOME?.trim();
  if (envHome) return envHome;
  try {
    const systemHome = os.homedir()?.trim();
    if (systemHome) return systemHome;
  } catch {}
  return ".";
}

export function resolveHomeDir(): string {
  return process.env.YANHUO_CODER_HOME?.trim() || path.join(resolveOsHomeDir(), ".yanhuo-coder");
}

export function resolveLegacyHomeDir(): string {
  return path.join(resolveOsHomeDir(), ".yanhuo");
}

export function normalizeSlashes(value: string): string {
  return value.replace(/\\/g, "/");
}

export function lineEndingOf(text: string): "\r\n" | "\n" {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/(?<!\r)\n/g) ?? []).length;
  return crlf > lf ? "\r\n" : "\n";
}

export function stripBom(text: string): { text: string; hadBom: boolean } {
  return text.charCodeAt(0) === 0xfeff ? { text: text.slice(1), hadBom: true } : { text, hadBom: false };
}

export function isProbablyBinary(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, Math.min(buffer.length, 8192));
  if (sample.includes(0)) return true;
  let control = 0;
  for (const byte of sample) {
    if (byte < 8 || (byte > 13 && byte < 32)) control++;
  }
  return sample.length > 0 && control / sample.length > 0.08;
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(",")}}`;
}

export function decodeGitQuotedPath(raw: string): string {
  if (!raw.startsWith('"')) return raw;
  const bytes: number[] = [];
  let closed = false;
  let index = 1;
  const pushStringByte = (value: string) => {
    for (const byte of Buffer.from(value, "utf8")) bytes.push(byte);
  };
  while (index < raw.length) {
    const char = raw[index]!;
    if (char === '"') {
      closed = true;
      index++;
      break;
    }
    if (char !== "\\") {
      pushStringByte(char);
      index++;
      continue;
    }
    index++;
    if (index >= raw.length) break;
    const escaped = raw[index]!;
    const simple: Record<string, string> = {
      a: "\x07",
      b: "\b",
      f: "\f",
      n: "\n",
      r: "\r",
      t: "\t",
      v: "\v",
      "\\": "\\",
      '"': '"',
    };
    if (simple[escaped] !== undefined) {
      pushStringByte(simple[escaped]!);
      index++;
      continue;
    }
    if (/[0-7]/.test(escaped)) {
      let octal = escaped;
      index++;
      while (index < raw.length && octal.length < 3 && /[0-7]/.test(raw[index]!)) {
        octal += raw[index]!;
        index++;
      }
      bytes.push(Number.parseInt(octal, 8) & 0xff);
      continue;
    }
    pushStringByte(escaped);
    index++;
  }
  if (!closed) throw new Error("unterminated quoted patch path");
  return Buffer.from(bytes).toString("utf8");
}

export interface UnifiedPatchInspection {
  paths: string[];
  hasDelete: boolean;
  invalid: boolean;
}

function parsePatchHeaderPath(rawRest: string): { path: string | null; isDevNull: boolean; invalid: boolean } {
  const withoutTimestamp = rawRest.includes("\t") ? rawRest.slice(0, rawRest.indexOf("\t")) : rawRest.trimEnd();
  let decoded: string;
  try {
    decoded = decodeGitQuotedPath(withoutTimestamp);
  } catch {
    return { path: null, isDevNull: false, invalid: true };
  }
  if (decoded.trim() === "/dev/null") return { path: null, isDevNull: true, invalid: false };
  let value = decoded;
  if (value.startsWith("a/") || value.startsWith("b/")) value = value.slice(2);
  if (!value || value.includes("\0") || /[\r\n]/.test(value)) {
    return { path: null, isDevNull: false, invalid: true };
  }
  return { path: value, isDevNull: false, invalid: false };
}

function isIgnorableUnifiedPatchLine(line: string): boolean {
  return (
    line === "" ||
    line.startsWith("diff --git ") ||
    line.startsWith("index ") ||
    line.startsWith("new file mode ") ||
    line.startsWith("deleted file mode ") ||
    line.startsWith("old mode ") ||
    line.startsWith("new mode ") ||
    line.startsWith("similarity index ") ||
    line.startsWith("dissimilarity index ")
  );
}

function inspectStrictUnifiedPatch(lines: string[]): UnifiedPatchInspection | null {
  const paths: string[] = [];
  let hasDelete = false;
  let operations = 0;
  let index = 0;

  while (index < lines.length) {
    const line = lines[index]!;
    if (isIgnorableUnifiedPatchLine(line)) {
      index++;
      continue;
    }
    if (!line.startsWith("--- ")) return null;
    const oldHeader = parsePatchHeaderPath(line.slice(4));
    index++;
    if (index >= lines.length || !lines[index]!.startsWith("+++ ")) return null;
    const newHeader = parsePatchHeaderPath(lines[index]!.slice(4));
    index++;
    if (oldHeader.invalid || newHeader.invalid) return null;
    if (newHeader.isDevNull) hasDelete = true;
    if (oldHeader.path && !paths.includes(oldHeader.path)) paths.push(oldHeader.path);
    if (newHeader.path && !paths.includes(newHeader.path)) paths.push(newHeader.path);

    let hunks = 0;
    while (index < lines.length && lines[index]!.startsWith("@@ ")) {
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:\s?.*)?$/.exec(lines[index]!);
      if (!match) return null;
      const oldCount = match[2] === undefined ? 1 : Number.parseInt(match[2], 10);
      const newCount = match[4] === undefined ? 1 : Number.parseInt(match[4], 10);
      let seenOld = 0;
      let seenNew = 0;
      index++;
      while (seenOld < oldCount || seenNew < newCount) {
        if (index >= lines.length) return null;
        const hunkLine = lines[index]!;
        if (hunkLine.startsWith("--- ") && (lines[index + 1]?.startsWith("+++ ") ?? false)) return null;
        if (hunkLine.startsWith("\\ No newline at end of file")) {
          index++;
          continue;
        }
        const prefix = hunkLine.charAt(0);
        if (prefix === " ") {
          seenOld++;
          seenNew++;
        } else if (prefix === "-") {
          seenOld++;
        } else if (prefix === "+") {
          seenNew++;
        } else {
          return null;
        }
        if (seenOld > oldCount || seenNew > newCount) return null;
        index++;
      }
      while (index < lines.length && lines[index]!.startsWith("\\ No newline at end of file")) index++;
      hunks++;
    }
    if (hunks === 0) return null;
    operations++;
  }

  return operations > 0 ? { paths, hasDelete, invalid: false } : null;
}

export function inspectUnifiedPatch(patch: string): UnifiedPatchInspection {
  const lines = patch.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const strict = inspectStrictUnifiedPatch(lines);
  if (strict) return strict;

  const paths: string[] = [];
  let hasDelete = false;
  let invalid = false;
  const record = (rawRest: string, isNewHeader: boolean) => {
    const parsed = parsePatchHeaderPath(rawRest);
    if (parsed.invalid) {
      invalid = true;
      return;
    }
    if (isNewHeader && parsed.isDevNull) hasDelete = true;
    if (parsed.path && !paths.includes(parsed.path)) paths.push(parsed.path);
  };

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const next = lines[index + 1] ?? "";
    if (line.startsWith("--- ") && next.startsWith("+++ ")) {
      record(line.slice(4), false);
      record(next.slice(4), true);
      index++;
      continue;
    }
    if (line.startsWith("--- ")) record(line.slice(4), false);
    else if (line.startsWith("+++ ")) record(line.slice(4), true);
  }
  return { paths, hasDelete, invalid };
}
