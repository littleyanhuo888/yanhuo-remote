import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  ensureSecureDirectory,
  errorMessage,
  normalizeSlashes,
  nowIso,
  pathWithin,
  realpathSafe,
  resolveHomeDir,
  writeFileAtomic,
  writeJsonAtomic,
} from "../../shared/src/index";

export const WORKSPACE_CHECKPOINT_FORMAT = "yanhuo-coder-workspace-checkpoint-v1";
export const TURN_DIFF_FORMAT = "yanhuo-coder-turn-diff-v1";
export const DEFAULT_MAX_FILE_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MAX_TOTAL_BYTES = 256 * 1024 * 1024;
export const DEFAULT_MAX_FILES = 20_000;

export type CheckpointEntryType = "file" | "directory" | "symlink" | "other";
export type CheckpointUnrestorableReason =
  | "too_large"
  | "total_cap_exceeded"
  | "file_count_cap_exceeded"
  | "special_file"
  | "read_error"
  | "path_unsafe"
  | "missing_object";

export interface CheckpointManifestEntry {
  /** Workspace-relative path using forward slashes. Never absolute and never contains a parent traversal segment. */
  path: string;
  type: CheckpointEntryType;
  size: number;
  mtimeMs: number;
  /** File content sha256 when captured; for symlinks the deterministic hash of their target; directories use a stable type hash. */
  sha256?: string;
  mode?: number;
  /** Whether any executable bit was present for a regular file or directory, where the host filesystem represents one. */
  executable?: boolean;
  symlinkTarget?: string;
  symlinkType?: string;
  /** Checkpoint-relative content-addressed object path for restorable regular files. */
  object?: string;
  unrestorable?: CheckpointUnrestorableReason;
  error?: string;
}

export interface CheckpointManifest {
  format: typeof WORKSPACE_CHECKPOINT_FORMAT;
  phase: "baseline" | "final";
  sessionId: string;
  turnId: string;
  workspaceRoot: string;
  workspaceHash: string;
  createdAt: string;
  caps: {
    maxFileBytes: number;
    maxTotalBytes: number;
    maxFiles: number;
    capturedBytes: number;
  };
  entries: CheckpointManifestEntry[];
  summary: {
    files: number;
    directories: number;
    symlinks: number;
    others: number;
    unrestorable: number;
    capturedBytes: number;
    capturedFiles: number;
    skippedDirectories: number;
  };
}

export interface TurnDiffChange {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed";
  type?: CheckpointEntryType;
  baselineSha256?: string;
  finalSha256?: string;
  renamedFrom?: string;
  renamedTo?: string;
}

export interface TurnDiff {
  format: typeof TURN_DIFF_FORMAT;
  sessionId: string;
  turnId: string;
  workspaceRoot: string;
  workspaceHash: string;
  createdAt: string;
  added: string[];
  modified: string[];
  deleted: string[];
  /**
   * Snapshot checkpoints intentionally do not use the git index. New regular
   * files are therefore reported both as added (turn semantics) and untracked
   * (git-compatible informational semantics). Rename-paired files are excluded.
   */
  untracked: string[];
  renamed: Array<{ from: string; to: string; similarity: "exact-content"; sha256?: string }>;
  changes: TurnDiffChange[];
  summary: {
    added: number;
    modified: number;
    deleted: number;
    untracked: number;
    renamed: number;
    totalChanges: number;
    addedBytes: number;
    deletedBytes: number;
    unrestorable: number;
  };
}

export interface CheckpointSummary {
  format: "yanhuo-coder-turn-checkpoint-summary-v1";
  sessionId: string;
  turnId: string;
  workspaceRoot: string;
  workspaceHash: string;
  createdAt: string;
  completedAt?: string;
  status: "in_progress" | "completed" | "failed";
  checkpointDir: string;
  diffSummary?: TurnDiff["summary"];
  baselineSummary?: CheckpointManifest["summary"];
  finalSummary?: CheckpointManifest["summary"];
  error?: string;
}

export interface CheckpointConflict {
  path: string;
  reason: "externally_modified" | "external_nested_change" | "cannot_verify_final_state" | "path_unsafe";
  detail: string;
}

export interface CheckpointUnrestorableFile {
  path: string;
  phase: "baseline" | "final";
  reason: CheckpointUnrestorableReason;
  detail: string;
}

export interface RewindOperation {
  type: "remove" | "create_directory" | "write_file" | "create_symlink";
  path: string;
  object?: string;
  symlinkTarget?: string;
  detail?: string;
}

export interface CheckpointMessageTruncationResult {
  applied: boolean;
  status: "applied" | "unsupported" | "failed" | "not_requested";
  messageCount?: number;
  beforeSeq?: number;
  error?: string;
}

export type CheckpointMessageTruncator = (
  sessionId: string,
  turnId: string,
  dryRun: boolean,
) => Promise<CheckpointMessageTruncationResult> | CheckpointMessageTruncationResult;

export interface RewindOptions {
  dryRun?: boolean;
  restoreFiles?: boolean;
  truncateMessages?: boolean;
  force?: boolean;
  /** Integration seam used by AgentCore. Standalone checkpoint use reports truncation as unsupported. */
  messageTruncator?: CheckpointMessageTruncator;
}

export interface RewindResult {
  sessionId: string;
  turnId: string;
  dryRun: boolean;
  restoreFiles: boolean;
  truncateMessages: boolean;
  force: boolean;
  ok: boolean;
  status: "planned" | "restored" | "conflict" | "failed";
  operations: RewindOperation[];
  completedOperations: RewindOperation[];
  conflicts: CheckpointConflict[];
  unrestorable: CheckpointUnrestorableFile[];
  warnings: string[];
  truncatedMessages: boolean;
  truncateMessagesStatus: CheckpointMessageTruncationResult["status"];
  messageCount?: number;
  beforeSeq?: number;
  error?: string;
}

export interface WorkspaceCheckpointManagerOptions {
  homeDir?: string;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxFiles?: number;
  /** Currently metadata-only at this layer; AgentCore interprets and enforces it. */
  failurePolicy?: "best_effort" | "fail_turn";
}

export interface CheckpointTurn {
  sessionId: string;
  turnId: string;
  workspaceRoot: string;
  workspaceHash: string;
  checkpointDir: string;
  baseline: CheckpointManifest;
}

interface CurrentFingerprint {
  exists: boolean;
  type?: CheckpointEntryType;
  size?: number;
  sha256?: string;
  mtimeMs?: number;
  mode?: number;
  executable?: boolean;
  symlinkTarget?: string;
  error?: string;
}

const DIRECTORY_SHA256 = sha256Hex("directory:");
const OTHER_SHA256 = sha256Hex("special:");
const SKIP_DIRECTORY_NAMES = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".turbo",
  ".cache",
  ".nyc_output",
  ".output",
  ".vercel",
  "coverage",
  "bin",
  "obj",
]);
const MAX_SCAN_DEPTH = 256;
const MAX_NESTED_CONFLICT_SCAN = 10_000;

function sha256Hex(data: string | Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function sha256FileSync(absolute: string): string {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(absolute, "r");
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function windowsFilesystemCase(resolved: string): string {
  // Node's realpath on Windows preserves the caller's spelling for otherwise
  // case-insensitive path components. The checkpoint workspace hash must be
  // stable for the same physical worktree, so recover the directory-entry
  // casing component by component. This deliberately does not use or depend on
  // DOS 8.3 aliases; unreadable/new components retain their existing spelling.
  if (process.platform !== "win32" || resolved.startsWith("\\\\")) return resolved;
  const normalized = resolved.replace(/^\\\\\?\\/, "");
  const parsed = path.parse(normalized);
  if (!/^[A-Za-z]:[\\/]$/.test(parsed.root)) return normalized;
  let current = `${parsed.root.slice(0, 1).toUpperCase()}:\\`;
  const components = normalized.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
  for (const component of components) {
    let actual = component;
    try {
      const entries = fs.readdirSync(current, { withFileTypes: true });
      const lower = component.toLowerCase();
      actual = entries.find((entry) => entry.name.toLowerCase() === lower)?.name ?? component;
    } catch {
      // Keep the best available spelling; scanning/opening will surface any real error.
    }
    current = path.join(current, actual);
  }
  return current;
}

function canonicalPath(value: string): string {
  const resolved = path.resolve(value);
  const real = realpathSafe(resolved) ?? resolved;
  return process.platform === "win32" ? windowsFilesystemCase(real) : real;
}

function hashWorkspaceRoot(workspaceRoot: string): string {
  return sha256Hex(canonicalPath(workspaceRoot));
}

function positiveCap(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < 1) return fallback;
  return Math.floor(value);
}

function safeNameComponent(value: string, label: string): void {
  if (!value || value.includes("/") || value.includes("\\") || value === "." || value === ".." || value.includes("\0")) {
    throw new Error(`invalid checkpoint ${label}: ${value}`);
  }
}

function validManifestPath(relative: string): boolean {
  if (!relative || relative.length > 4096 || relative.includes("\0") || relative.includes("\\")) return false;
  if (path.posix.isAbsolute(relative) || path.win32.isAbsolute(relative) || /^[A-Za-z]:/.test(relative)) return false;
  const parts = relative.split(/[\\/]+/);
  if (!parts.length) return false;
  return parts.every((part) => {
    if (!part || part === "." || part === ".." || /[<>:"|?*\x00-\x1f]/.test(part) || /[. ]$/.test(part)) return false;
    const deviceStem = part.split(".", 1)[0]!.toUpperCase();
    return !/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(deviceStem);
  });
}

function absoluteForManifest(workspaceRoot: string, relative: string): string {
  if (!validManifestPath(relative)) throw new Error(`unsafe checkpoint manifest path: ${relative}`);
  const absolute = path.resolve(workspaceRoot, ...relative.split("/"));
  if (!pathWithin(workspaceRoot, absolute)) throw new Error(`checkpoint path escapes workspace: ${relative}`);
  return absolute;
}

function relativeObjectPath(hash: string): string {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error(`invalid checkpoint object hash: ${hash}`);
  return `objects/sha256/${hash.slice(0, 2)}/${hash}`;
}

function objectAbsolutePath(checkpointDir: string, object: string): string {
  if (!validManifestPath(object) || !object.startsWith("objects/sha256/")) {
    throw new Error(`unsafe checkpoint object path: ${object}`);
  }
  const absolute = path.resolve(checkpointDir, ...object.split("/"));
  if (!pathWithin(checkpointDir, absolute)) throw new Error(`checkpoint object escapes checkpoint: ${object}`);
  return absolute;
}

function writeObject(checkpointDir: string, hash: string, contents: Buffer): string {
  const relative = relativeObjectPath(hash);
  const absolute = objectAbsolutePath(checkpointDir, relative);
  try {
    const existing = fs.statSync(absolute);
    if (existing.isFile() && existing.size === contents.length && sha256Hex(fs.readFileSync(absolute)) === hash) return relative;
  } catch {
    // Missing or unreadable objects are written below.
  }
  writeFileAtomic(absolute, contents, { mode: 0o600 });
  return relative;
}

function entryBase(relative: string, type: CheckpointEntryType, stat: fs.Stats): CheckpointManifestEntry {
  const entry: CheckpointManifestEntry = {
    path: relative,
    type,
    size: type === "file" ? stat.size : 0,
    mtimeMs: stat.mtimeMs,
  };
  const mode = stat.mode & 0o777;
  // Preserve zero modes too: omitting the field would make an exact POSIX
  // mode-000 restore indistinguishable from an unknown/default mode.
  entry.mode = mode;
  if (type === "file" || type === "directory") entry.executable = (mode & 0o111) !== 0;
  return entry;
}

function isSkippedDirectoryName(name: string): boolean {
  return SKIP_DIRECTORY_NAMES.has(name);
}

function withinOrEqual(root: string, target: string): boolean {
  return pathWithin(root, target);
}

interface ScanOptions {
  sessionId: string;
  turnId: string;
  phase: "baseline" | "final";
  workspaceRoot: string;
  workspaceHash: string;
  checkpointDir: string;
  homeDir: string;
  maxFileBytes: number;
  maxTotalBytes: number;
  maxFiles: number;
}

function scanWorkspace(options: ScanOptions): CheckpointManifest {
  const workspaceRoot = canonicalPath(options.workspaceRoot);
  const rootStat = fs.statSync(workspaceRoot);
  if (!rootStat.isDirectory()) throw new Error(`workspace is not a directory: ${workspaceRoot}`);
  const checkpointRoot = canonicalPath(options.checkpointDir);
  const homeRoot = canonicalPath(options.homeDir);
  const entries: CheckpointManifestEntry[] = [];
  const objectBytes = new Map<string, number>();
  let capturedBytes = 0;
  let capturedFiles = 0;
  let scannedFiles = 0;
  let skippedDirectories = 0;

  const scanDirectory = (directory: string, depth: number): string | null => {
    if (depth > MAX_SCAN_DEPTH) return `maximum checkpoint scan depth (${MAX_SCAN_DEPTH}) exceeded`;
    let children: fs.Dirent[];
    try {
      children = fs.readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      return errorMessage(error);
    }
    children.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const child of children) {
      const absolute = path.join(directory, child.name);
      const relativeNative = path.relative(workspaceRoot, absolute);
      if (!relativeNative || relativeNative.startsWith("..") || path.isAbsolute(relativeNative)) continue;
      const relative = normalizeSlashes(relativeNative);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(absolute);
      } catch {
        // The file disappeared between readdir and lstat. This is a concurrent-use
        // workspace, not corruption; there is no durable state to snapshot for it.
        continue;
      }

      // Scanning never descends through symlink entries, so the lexical path is
      // sufficient for checkpoint/home exclusion here: even if a symlink points at
      // the checkpoint home it is captured as a symlink entry, not traversed.
      // Avoiding a realpath/case canonicalization for every file keeps large
      // workspace scans linear instead of repeatedly statting every ancestor.
      const insideCheckpoint = withinOrEqual(checkpointRoot, absolute);
      const insideHome = withinOrEqual(homeRoot, absolute);
      if (insideCheckpoint || (insideHome && withinOrEqual(workspaceRoot, homeRoot))) {
        if (stat.isDirectory()) skippedDirectories++;
        continue;
      }

      if (child.name === ".git") {
        if (stat.isDirectory()) skippedDirectories++;
        continue;
      }
      if (stat.isDirectory() && isSkippedDirectoryName(child.name)) {
        skippedDirectories++;
        continue;
      }
      if (!validManifestPath(relative)) {
        const row = entryBase(relative, "other", stat);
        row.sha256 = OTHER_SHA256;
        row.unrestorable = "path_unsafe";
        row.error = "path is not representable as a safe portable checkpoint path";
        entries.push(row);
        continue;
      }

      if (stat.isSymbolicLink()) {
        const row = entryBase(relative, "symlink", stat);
        try {
          const target = fs.readlinkSync(absolute);
          row.symlinkTarget = target;
          row.sha256 = sha256Hex(`symlink:${target}`);
          row.size = stat.size;
          if (process.platform === "win32") {
            // lstat() on a Windows junction does not report isDirectory(); a
            // target-type stat is metadata-only and never causes target content
            // to be copied into the checkpoint.
            let targetIsDirectory = false;
            try { targetIsDirectory = fs.statSync(absolute).isDirectory(); } catch {}
            row.symlinkType = targetIsDirectory ? "junction" : "file";
          }
        } catch (error) {
          row.sha256 = OTHER_SHA256;
          row.unrestorable = "read_error";
          row.error = errorMessage(error);
        }
        entries.push(row);
        continue;
      }

      if (stat.isDirectory()) {
        const row = entryBase(relative, "directory", stat);
        row.sha256 = DIRECTORY_SHA256;
        entries.push(row);
        const scanError = scanDirectory(absolute, depth + 1);
        if (scanError) {
          row.unrestorable = "read_error";
          row.error = scanError;
        }
        continue;
      }

      if (stat.isFile()) {
        const row = entryBase(relative, "file", stat);
        scannedFiles++;
        if (scannedFiles > options.maxFiles) {
          row.sha256 = OTHER_SHA256;
          row.unrestorable = "file_count_cap_exceeded";
          row.error = `file is beyond the deterministic ${options.maxFiles} file checkpoint scan cap`;
          entries.push(row);
          continue;
        }
        if (stat.size > options.maxFileBytes) {
          try {
            row.sha256 = sha256FileSync(absolute);
          } catch (error) {
            row.sha256 = OTHER_SHA256;
            row.error = errorMessage(error);
          }
          row.unrestorable = "too_large";
          row.error = `${row.error ? `${row.error}; ` : ""}file is ${stat.size} bytes, above the ${options.maxFileBytes} byte per-file checkpoint cap`;
          entries.push(row);
          continue;
        }
        try {
          const contents = fs.readFileSync(absolute);
          const hash = sha256Hex(contents);
          row.sha256 = hash;
          row.size = contents.length;
          const priorSize = objectBytes.get(hash);
          if (priorSize === undefined) {
            if (capturedBytes + contents.length > options.maxTotalBytes) {
              row.unrestorable = "total_cap_exceeded";
              row.error = `capturing this file would exceed the ${options.maxTotalBytes} byte aggregate checkpoint cap`;
            } else {
              objectBytes.set(hash, contents.length);
              capturedBytes += contents.length;
              row.object = writeObject(options.checkpointDir, hash, contents);
              capturedFiles++;
            }
          } else {
            // The first same-content file in this scan already wrote and verified
            // this object. Reusing its deterministic relative path avoids rereading
            // the object once per duplicate file in large workspaces.
            row.object = relativeObjectPath(hash);
            capturedFiles++;
          }
        } catch (error) {
          row.unrestorable = "read_error";
          row.error = errorMessage(error);
        }
        entries.push(row);
        continue;
      }

      // FIFOs, sockets, devices, and other special filesystem entries are named in
      // the manifest but deliberately never opened, followed, or restored.
      const row = entryBase(relative, "other", stat);
      row.sha256 = OTHER_SHA256;
      row.unrestorable = "special_file";
      row.error = "special filesystem entries are not restorable";
      entries.push(row);
    }
    return null;
  };

  const rootScanError = scanDirectory(workspaceRoot, 0);
  if (rootScanError) throw new Error(`workspace is not readable: ${rootScanError}`);
  entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const files = entries.filter((entry) => entry.type === "file").length;
  const directories = entries.filter((entry) => entry.type === "directory").length;
  const symlinks = entries.filter((entry) => entry.type === "symlink").length;
  const others = entries.filter((entry) => entry.type === "other").length;
  const unrestorable = entries.filter((entry) => entry.unrestorable).length;
  return {
    format: WORKSPACE_CHECKPOINT_FORMAT,
    phase: options.phase,
    sessionId: options.sessionId,
    turnId: options.turnId,
    workspaceRoot,
    workspaceHash: options.workspaceHash,
    createdAt: nowIso(),
    caps: {
      maxFileBytes: options.maxFileBytes,
      maxTotalBytes: options.maxTotalBytes,
      maxFiles: options.maxFiles,
      capturedBytes,
    },
    entries,
    summary: {
      files,
      directories,
      symlinks,
      others,
      unrestorable,
      capturedBytes,
      capturedFiles,
      skippedDirectories,
    },
  };
}

function manifestMap(manifest: CheckpointManifest): Map<string, CheckpointManifestEntry> {
  const out = new Map<string, CheckpointManifestEntry>();
  for (const entry of manifest.entries) out.set(entry.path, entry);
  return out;
}

function sameFileContent(a: CheckpointManifestEntry | undefined, b: CheckpointManifestEntry | undefined): boolean {
  return Boolean(a && b && a.type === "file" && b.type === "file" && a.sha256 && a.sha256 === b.sha256 && a.size === b.size);
}

function mtimesEquivalent(a: number | undefined, b: number | undefined): boolean {
  if (a === undefined || b === undefined || !Number.isFinite(a) || !Number.isFinite(b)) return false;
  // Windows filesystems and Node's utimes path can truncate sub-millisecond
  // precision even when a restore succeeded exactly at the representable tick.
  // Treat timestamps within a small resolution window as equivalent while still
  // detecting deliberate touch-only modifications.
  return Math.abs(a - b) <= 10;
}

function entriesEquivalent(a: CheckpointManifestEntry | undefined, b: CheckpointManifestEntry | undefined): boolean {
  if (!a || !b) return false;
  if (a.type !== b.type) return false;
  if (a.type === "file") return sameFileContent(a, b) && (a.mode ?? 0) === (b.mode ?? 0) && mtimesEquivalent(a.mtimeMs, b.mtimeMs);
  if (a.type === "symlink") return a.symlinkTarget === b.symlinkTarget;
  if (a.type === "directory") return (a.mode ?? 0) === (b.mode ?? 0);
  return true;
}

export function diffManifests(
  baseline: CheckpointManifest,
  final: CheckpointManifest,
): TurnDiff {
  const before = manifestMap(baseline);
  const after = manifestMap(final);
  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];
  const changes: TurnDiffChange[] = [];

  for (const [relative, finalEntry] of after) {
    const baselineEntry = before.get(relative);
    if (!baselineEntry) {
      added.push(relative);
      const change: TurnDiffChange = { path: relative, status: "added", type: finalEntry.type };
      if (finalEntry.sha256) change.finalSha256 = finalEntry.sha256;
      changes.push(change);
    } else if (!entriesEquivalent(baselineEntry, finalEntry)) {
      modified.push(relative);
      const change: TurnDiffChange = { path: relative, status: "modified", type: finalEntry.type };
      if (baselineEntry.sha256) change.baselineSha256 = baselineEntry.sha256;
      if (finalEntry.sha256) change.finalSha256 = finalEntry.sha256;
      changes.push(change);
    }
  }
  for (const [relative, baselineEntry] of before) {
    if (!after.has(relative)) {
      deleted.push(relative);
      const change: TurnDiffChange = { path: relative, status: "deleted", type: baselineEntry.type };
      if (baselineEntry.sha256) change.baselineSha256 = baselineEntry.sha256;
      changes.push(change);
    }
  }

  // Best-effort rename detection: pair one deleted regular file and one added
  // regular file only when their captured content hash and size are identical.
  const renamed: Array<{ from: string; to: string; similarity: "exact-content"; sha256?: string }> = [];
  const usedAdded = new Set<string>();
  const usedDeleted = new Set<string>();
  const addedFiles = added.filter((relative) => after.get(relative)?.type === "file" && after.get(relative)?.sha256);
  for (const from of deleted.filter((relative) => before.get(relative)?.type === "file" && before.get(relative)?.sha256)) {
    const baselineEntry = before.get(from)!;
    const to = addedFiles.find((candidate) => !usedAdded.has(candidate) && sameFileContent(baselineEntry, after.get(candidate)));
    if (!to) continue;
    usedAdded.add(to);
    usedDeleted.add(from);
    const row: { from: string; to: string; similarity: "exact-content"; sha256?: string } = { from, to, similarity: "exact-content" };
    if (baselineEntry.sha256) row.sha256 = baselineEntry.sha256;
    renamed.push(row);
    changes.push({ path: from, status: "renamed", type: "file", ...(baselineEntry.sha256 ? { baselineSha256: baselineEntry.sha256 } : {}), renamedFrom: from, renamedTo: to });
  }
  const addedFinal = added.filter((relative) => !usedAdded.has(relative));
  const deletedFinal = deleted.filter((relative) => !usedDeleted.has(relative));
  const consolidatedChanges = changes.filter((change) => {
    if (change.status === "added" && usedAdded.has(change.path)) return false;
    if (change.status === "deleted" && usedDeleted.has(change.path)) return false;
    return true;
  });
  const untracked = addedFinal.filter((relative) => after.get(relative)?.type === "file");
  const addedBytes = addedFinal.reduce((sum, relative) => sum + (after.get(relative)?.size ?? 0), 0);
  const deletedBytes = deletedFinal.reduce((sum, relative) => sum + (before.get(relative)?.size ?? 0), 0);
  const summary = {
    added: addedFinal.length,
    modified: modified.length,
    deleted: deletedFinal.length,
    untracked: untracked.length,
    renamed: renamed.length,
    totalChanges: addedFinal.length + modified.length + deletedFinal.length + renamed.length,
    addedBytes,
    deletedBytes,
    unrestorable: final.entries.filter((entry) => entry.unrestorable).length,
  };
  return {
    format: TURN_DIFF_FORMAT,
    sessionId: final.sessionId,
    turnId: final.turnId,
    workspaceRoot: final.workspaceRoot,
    workspaceHash: final.workspaceHash,
    createdAt: nowIso(),
    added: addedFinal,
    modified,
    deleted: deletedFinal,
    untracked,
    renamed,
    changes: consolidatedChanges,
    summary,
  };
}

function readManifest(file: string): CheckpointManifest {
  const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as CheckpointManifest;
  if (parsed.format !== WORKSPACE_CHECKPOINT_FORMAT || !Array.isArray(parsed.entries)) {
    throw new Error(`invalid workspace checkpoint manifest: ${file}`);
  }
  return parsed;
}

function readDiff(file: string): TurnDiff {
  const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as TurnDiff;
  if (parsed.format !== TURN_DIFF_FORMAT) throw new Error(`invalid turn diff: ${file}`);
  return parsed;
}

function writeSummary(checkpointDir: string, summary: CheckpointSummary): void {
  writeJsonAtomic(path.join(checkpointDir, "checkpoint.json"), summary, { mode: 0o600 });
}

function readSummary(checkpointDir: string): CheckpointSummary | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(checkpointDir, "checkpoint.json"), "utf8")) as CheckpointSummary;
    if (parsed.format !== "yanhuo-coder-turn-checkpoint-summary-v1") return null;
    return parsed;
  } catch {
    return null;
  }
}

function pathDepth(relative: string): number {
  return relative.split("/").length;
}

function compareFingerprintWithEntry(current: CurrentFingerprint, entry: CheckpointManifestEntry | undefined): boolean | "unknown" {
  if (!entry) return !current.exists;
  if (!current.exists || current.type !== entry.type) return false;
  if (entry.type === "directory") return (current.mode ?? 0) === (entry.mode ?? 0);
  if (entry.type === "other") return true;
  if (entry.type === "symlink") {
    if (!entry.sha256) return "unknown";
    if (current.sha256) return current.sha256 === entry.sha256;
    return "unknown";
  }
  if (!entry.sha256) return "unknown";
  if (current.sha256) return current.sha256 === entry.sha256 && current.size === entry.size && (current.mode ?? 0) === (entry.mode ?? 0) && mtimesEquivalent(current.mtimeMs, entry.mtimeMs);
  return "unknown";
}

function fingerprintCurrent(workspaceRoot: string, relative: string): CurrentFingerprint {
  let absolute: string;
  try {
    absolute = absoluteForManifest(workspaceRoot, relative);
  } catch (error) {
    return { exists: false, error: errorMessage(error) };
  }
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { exists: false };
    return { exists: false, error: errorMessage(error) };
  }
  if (stat.isSymbolicLink()) {
    try {
      const target = fs.readlinkSync(absolute);
      return { exists: true, type: "symlink", size: stat.size, symlinkTarget: target, sha256: sha256Hex(`symlink:${target}`) };
    } catch (error) {
      return { exists: true, type: "symlink", error: errorMessage(error) };
    }
  }
  if (stat.isDirectory()) {
    const mode = stat.mode & 0o777;
    return { exists: true, type: "directory", size: 0, mode, executable: (mode & 0o111) !== 0 };
  }
  if (stat.isFile()) {
    const mode = stat.mode & 0o777;
    const out: CurrentFingerprint = { exists: true, type: "file", size: stat.size, mtimeMs: stat.mtimeMs, mode, executable: (mode & 0o111) !== 0 };
    try {
      out.sha256 = sha256FileSync(absolute);
    } catch (error) {
      out.error = errorMessage(error);
    }
    return out;
  }
  return { exists: true, type: "other", size: 0 };
}

function nearestExistingAncestor(candidate: string): string | null {
  let current = candidate;
  for (;;) {
    try {
      fs.lstatSync(current);
      return current;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
}

function assertSafeMutationTarget(workspaceRoot: string, absolute: string): void {
  const canonicalRoot = canonicalPath(workspaceRoot);
  if (!pathWithin(canonicalRoot, absolute) && !pathWithin(workspaceRoot, absolute)) {
    throw new Error(`refusing to mutate path outside workspace: ${absolute}`);
  }
  const parent = path.dirname(absolute);
  const ancestor = nearestExistingAncestor(parent);
  if (!ancestor) throw new Error(`no existing ancestor for workspace mutation: ${absolute}`);
  const canonicalAncestor = realpathSafe(ancestor);
  if (!canonicalAncestor || (!pathWithin(canonicalRoot, canonicalAncestor) && !pathWithin(workspaceRoot, canonicalAncestor))) {
    throw new Error(`refusing to mutate through a symlink or junction that escapes the workspace: ${absolute}`);
  }
}

function makeWritableForRemoval(absolute: string): void {
  if (process.platform !== "win32") return;
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(absolute);
  } catch {
    return;
  }
  if (!stat.isSymbolicLink()) {
    try { fs.chmodSync(absolute, stat.isDirectory() ? 0o777 : 0o666); } catch {}
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return;
  let children: fs.Dirent[] = [];
  try {
    children = fs.readdirSync(absolute, { withFileTypes: true });
  } catch {
    return;
  }
  for (const child of children) makeWritableForRemoval(path.join(absolute, child.name));
}

function removeExisting(workspaceRoot: string, absolute: string, force: boolean): void {
  assertSafeMutationTarget(workspaceRoot, absolute);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(absolute);
  } catch {
    return;
  }
  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    makeWritableForRemoval(absolute);
    if (force) fs.rmSync(absolute, { recursive: true, force: true });
    else fs.rmdirSync(absolute);
    return;
  }
  makeWritableForRemoval(absolute);
  fs.rmSync(absolute, { force: true });
}

function collectUnexpectedNestedConflicts(
  workspaceRoot: string,
  relative: string,
  affectedPaths: Set<string>,
  conflicts: CheckpointConflict[],
): void {
  const root = absoluteForManifest(workspaceRoot, relative);
  let scanned = 0;
  const walk = (directory: string, rel: string): void => {
    if (scanned > MAX_NESTED_CONFLICT_SCAN) return;
    let children: fs.Dirent[];
    try {
      children = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const child of children) {
      scanned++;
      const absolute = path.join(directory, child.name);
      const childRel = normalizeSlashes(path.relative(workspaceRoot, absolute));
      if (!affectedPaths.has(childRel)) {
        conflicts.push({
          path: childRel,
          reason: "external_nested_change",
          detail: `path inside ${rel} is not part of the turn checkpoint diff; refusing recursive deletion without force`,
        });
        // One conflict per external subtree root is enough for a readable result.
        continue;
      }
      try {
        if (child.isDirectory() && !child.isSymbolicLink()) walk(absolute, childRel);
      } catch {
        // Best-effort conflict scan only; the later lstat-based mutation remains authoritative.
      }
    }
  };
  try {
    const stat = fs.lstatSync(root);
    if (stat.isDirectory() && !stat.isSymbolicLink()) walk(root, relative);
  } catch {
    // Missing paths do not have nested external changes.
  }
}

function cloneOperation(operation: RewindOperation): RewindOperation {
  return { ...operation };
}

export class WorkspaceCheckpointManager {
  readonly homeDir: string;
  readonly checkpointsRoot: string;
  readonly maxFileBytes: number;
  readonly maxTotalBytes: number;
  readonly maxFiles: number;
  readonly failurePolicy: "best_effort" | "fail_turn";

  constructor(options: WorkspaceCheckpointManagerOptions = {}) {
    this.homeDir = canonicalPath(options.homeDir?.trim() || resolveHomeDir());
    this.checkpointsRoot = path.join(this.homeDir, "checkpoints");
    this.maxFileBytes = positiveCap(options.maxFileBytes, DEFAULT_MAX_FILE_BYTES);
    this.maxTotalBytes = positiveCap(options.maxTotalBytes, DEFAULT_MAX_TOTAL_BYTES);
    this.maxFiles = positiveCap(options.maxFiles, DEFAULT_MAX_FILES);
    this.failurePolicy = options.failurePolicy ?? "best_effort";
  }

  private turnDir(workspaceHash: string, sessionId: string, turnId: string): string {
    safeNameComponent(workspaceHash, "workspace hash");
    safeNameComponent(sessionId, "session id");
    safeNameComponent(turnId, "turn id");
    return path.join(this.checkpointsRoot, workspaceHash, sessionId, turnId);
  }

  beginTurn(session: { id: string; cwd: string }, turnId: string): CheckpointTurn {
    const workspaceRoot = canonicalPath(session.cwd);
    const workspaceHash = hashWorkspaceRoot(workspaceRoot);
    const checkpointDir = this.turnDir(workspaceHash, session.id, turnId);
    if (fs.existsSync(checkpointDir)) throw new Error(`checkpoint already exists for turn ${turnId}`);
    ensureSecureDirectory(checkpointDir);
    let baseline: CheckpointManifest;
    try {
      baseline = scanWorkspace({
        sessionId: session.id,
        turnId,
        phase: "baseline",
        workspaceRoot,
        workspaceHash,
        checkpointDir,
        homeDir: this.homeDir,
        maxFileBytes: this.maxFileBytes,
        maxTotalBytes: this.maxTotalBytes,
        maxFiles: this.maxFiles,
      });
    } catch (error) {
      try {
        writeSummary(checkpointDir, {
          format: "yanhuo-coder-turn-checkpoint-summary-v1",
          sessionId: session.id,
          turnId,
          workspaceRoot,
          workspaceHash,
          createdAt: nowIso(),
          completedAt: nowIso(),
          status: "failed",
          checkpointDir,
          error: errorMessage(error),
        });
      } catch {
        // The scan error is authoritative when even failure metadata cannot be written.
      }
      throw error;
    }
    writeJsonAtomic(path.join(checkpointDir, "baseline-manifest.json"), baseline, { mode: 0o600 });
    writeSummary(checkpointDir, {
      format: "yanhuo-coder-turn-checkpoint-summary-v1",
      sessionId: session.id,
      turnId,
      workspaceRoot,
      workspaceHash,
      createdAt: baseline.createdAt,
      status: "in_progress",
      checkpointDir,
      baselineSummary: baseline.summary,
    });
    return { sessionId: session.id, turnId, workspaceRoot, workspaceHash, checkpointDir, baseline };
  }

  completeTurn(turn: CheckpointTurn): TurnDiff {
    try {
      const final = scanWorkspace({
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        phase: "final",
        workspaceRoot: turn.workspaceRoot,
        workspaceHash: turn.workspaceHash,
        checkpointDir: turn.checkpointDir,
        homeDir: this.homeDir,
        maxFileBytes: this.maxFileBytes,
        maxTotalBytes: this.maxTotalBytes,
        maxFiles: this.maxFiles,
      });
      writeJsonAtomic(path.join(turn.checkpointDir, "final-manifest.json"), final, { mode: 0o600 });
      const diff = diffManifests(turn.baseline, final);
      writeJsonAtomic(path.join(turn.checkpointDir, "diff.json"), diff, { mode: 0o600 });
      const existing = readSummary(turn.checkpointDir);
      writeSummary(turn.checkpointDir, {
        format: "yanhuo-coder-turn-checkpoint-summary-v1",
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        workspaceRoot: turn.workspaceRoot,
        workspaceHash: turn.workspaceHash,
        createdAt: existing?.createdAt ?? turn.baseline.createdAt,
        completedAt: nowIso(),
        status: "completed",
        checkpointDir: turn.checkpointDir,
        diffSummary: diff.summary,
        baselineSummary: turn.baseline.summary,
        finalSummary: final.summary,
      });
      return diff;
    } catch (error) {
      const existing = readSummary(turn.checkpointDir);
      try {
        writeSummary(turn.checkpointDir, {
          format: "yanhuo-coder-turn-checkpoint-summary-v1",
          sessionId: turn.sessionId,
          turnId: turn.turnId,
          workspaceRoot: turn.workspaceRoot,
          workspaceHash: turn.workspaceHash,
          createdAt: existing?.createdAt ?? turn.baseline.createdAt,
          completedAt: nowIso(),
          status: "failed",
          checkpointDir: turn.checkpointDir,
          baselineSummary: turn.baseline.summary,
          error: errorMessage(error),
        });
      } catch {
        // The original failure is authoritative when even failure metadata cannot be written.
      }
      throw error;
    }
  }

  private findTurnDir(sessionId: string, turnId: string): string | null {
    safeNameComponent(sessionId, "session id");
    safeNameComponent(turnId, "turn id");
    let workspaceHashes: fs.Dirent[] = [];
    try {
      workspaceHashes = fs.readdirSync(this.checkpointsRoot, { withFileTypes: true });
    } catch {
      return null;
    }
    const matches: string[] = [];
    for (const workspace of workspaceHashes) {
      if (!workspace.isDirectory() || !/^[a-f0-9]{64}$/.test(workspace.name)) continue;
      const candidate = path.join(this.checkpointsRoot, workspace.name, sessionId, turnId);
      try {
        if (fs.statSync(candidate).isDirectory()) matches.push(candidate);
      } catch {
        // no checkpoint at this workspace hash
      }
    }
    if (matches.length > 1) throw new Error(`ambiguous checkpoint location for ${sessionId}/${turnId}`);
    return matches[0] ?? null;
  }

  listCheckpoints(sessionId: string): CheckpointSummary[] {
    safeNameComponent(sessionId, "session id");
    const out: CheckpointSummary[] = [];
    let workspaceHashes: fs.Dirent[] = [];
    try {
      workspaceHashes = fs.readdirSync(this.checkpointsRoot, { withFileTypes: true });
    } catch {
      return [];
    }
    for (const workspace of workspaceHashes) {
      if (!workspace.isDirectory() || !/^[a-f0-9]{64}$/.test(workspace.name)) continue;
      const sessionDir = path.join(this.checkpointsRoot, workspace.name, sessionId);
      let turns: fs.Dirent[] = [];
      try {
        turns = fs.readdirSync(sessionDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const turn of turns) {
        if (!turn.isDirectory()) continue;
        const checkpointDir = path.join(sessionDir, turn.name);
        const summary = readSummary(checkpointDir);
        if (summary) {
          out.push(summary);
          continue;
        }
        try {
          const baseline = readManifest(path.join(checkpointDir, "baseline-manifest.json"));
          out.push({
            format: "yanhuo-coder-turn-checkpoint-summary-v1",
            sessionId,
            turnId: turn.name,
            workspaceRoot: baseline.workspaceRoot,
            workspaceHash: baseline.workspaceHash,
            createdAt: baseline.createdAt,
            status: "in_progress",
            checkpointDir,
            baselineSummary: baseline.summary,
          });
        } catch {
          // Foreign/corrupt directories are not valid checkpoints and are not listed.
        }
      }
    }
    out.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.turnId.localeCompare(b.turnId));
    return out;
  }

  private loadTurn(sessionId: string, turnId: string): {
    checkpointDir: string;
    baseline: CheckpointManifest;
    final: CheckpointManifest;
    diff: TurnDiff;
  } {
    const checkpointDir = this.findTurnDir(sessionId, turnId);
    if (!checkpointDir) throw new Error(`checkpoint not found for ${sessionId}/${turnId}`);
    const baseline = readManifest(path.join(checkpointDir, "baseline-manifest.json"));
    const finalFile = path.join(checkpointDir, "final-manifest.json");
    if (!fs.existsSync(finalFile)) throw new Error(`checkpoint ${sessionId}/${turnId} is incomplete: final manifest is missing`);
    const final = readManifest(finalFile);
    // Rewind/diff semantics are recomputed from the two validated manifests
    // rather than trusting diff.json as authority: a tampered diff must not be
    // able to widen the affected-path set and turn rewind into a delete primitive.
    // diff.json remains a durable informational artifact; when its identity is
    // consistent we preserve its original createdAt for API stability.
    const diff = diffManifests(baseline, final);
    const diffFile = path.join(checkpointDir, "diff.json");
    if (fs.existsSync(diffFile)) {
      try {
        const stored = readDiff(diffFile);
        if (stored.sessionId === sessionId && stored.turnId === turnId) diff.createdAt = stored.createdAt;
      } catch {
        // A corrupt informational diff does not invalidate cryptographically
        // verifiable manifest contents; the recomputed diff remains authoritative.
      }
    }

    // The storage path is part of the trust boundary. Without these checks a
    // tampered manifest could point workspaceRoot at an arbitrary directory and
    // turn rewind into a path-escape primitive even though every relative entry
    // path is individually safe.
    const storageHash = path.basename(path.dirname(path.dirname(checkpointDir)));
    const validateManifest = (manifest: CheckpointManifest, phase: "baseline" | "final") => {
      if (manifest.format !== WORKSPACE_CHECKPOINT_FORMAT) throw new Error(`invalid ${phase} checkpoint format`);
      if (manifest.phase !== phase || manifest.sessionId !== sessionId || manifest.turnId !== turnId) {
        throw new Error(`checkpoint ${phase} manifest identity mismatch for ${sessionId}/${turnId}`);
      }
      if (manifest.workspaceHash !== storageHash || hashWorkspaceRoot(manifest.workspaceRoot) !== storageHash) {
        throw new Error(`checkpoint ${phase} workspace hash mismatch; refusing rewind outside the original workspace`);
      }
      const seen = new Set<string>();
      for (const entry of manifest.entries) {
        if (!entry || typeof entry.path !== "string" || seen.has(entry.path)) {
          throw new Error(`checkpoint ${phase} manifest contains duplicate or invalid entry paths`);
        }
        seen.add(entry.path);
      }
    };
    validateManifest(baseline, "baseline");
    validateManifest(final, "final");
    if (canonicalPath(baseline.workspaceRoot) !== canonicalPath(final.workspaceRoot)) {
      throw new Error("checkpoint baseline/final workspace roots differ");
    }
    if (diff.format !== TURN_DIFF_FORMAT || diff.sessionId !== sessionId || diff.turnId !== turnId || diff.workspaceHash !== storageHash) {
      throw new Error(`checkpoint diff identity mismatch for ${sessionId}/${turnId}`);
    }
    return { checkpointDir, baseline, final, diff };
  }

  diffCheckpoint(sessionId: string, turnId: string): TurnDiff {
    return this.loadTurn(sessionId, turnId).diff;
  }

  rewindToCheckpoint(sessionId: string, turnId: string, options: RewindOptions = {}): RewindResult {
    const dryRun = options.dryRun === true;
    const restoreFiles = options.restoreFiles !== false;
    const truncateMessages = options.truncateMessages === true;
    const force = options.force === true;
    const base: RewindResult = {
      sessionId,
      turnId,
      dryRun,
      restoreFiles,
      truncateMessages,
      force,
      ok: false,
      status: "failed",
      operations: [],
      completedOperations: [],
      conflicts: [],
      unrestorable: [],
      warnings: [],
      truncatedMessages: false,
      truncateMessagesStatus: truncateMessages ? "unsupported" : "not_requested",
    };
    let loaded: ReturnType<WorkspaceCheckpointManager["loadTurn"]>;
    try {
      loaded = this.loadTurn(sessionId, turnId);
    } catch (error) {
      base.error = errorMessage(error);
      return this.skipTruncation(base, "checkpoint metadata could not be loaded");
    }

    try {
      const workspaceRoot = canonicalPath(loaded.baseline.workspaceRoot);
      for (const entry of [...loaded.baseline.entries, ...loaded.final.entries]) {
        if (!validManifestPath(entry.path)) {
          base.conflicts.push({ path: entry.path || "<invalid>", reason: "path_unsafe", detail: "manifest contains an unsafe path" });
        }
      }
      const before = manifestMap(loaded.baseline);
      const after = manifestMap(loaded.final);
      const affected = new Set<string>();
      for (const change of loaded.diff.changes) {
        affected.add(change.path);
        if (change.renamedTo) affected.add(change.renamedTo);
      }
      for (const relative of loaded.diff.modified) affected.add(relative);
      for (const relative of loaded.diff.added) affected.add(relative);
      for (const relative of loaded.diff.deleted) affected.add(relative);

      const current = new Map<string, CurrentFingerprint>();
      if (restoreFiles) {
        for (const relative of affected) {
          if (!validManifestPath(relative)) continue;
          current.set(relative, fingerprintCurrent(workspaceRoot, relative));
          const fp = current.get(relative)!;
          if (fp.error) {
            base.conflicts.push({ path: relative, reason: "path_unsafe", detail: fp.error });
            continue;
          }
          const baselineEntry = before.get(relative);
          const finalEntry = after.get(relative);
          const matchesBaseline = compareFingerprintWithEntry(fp, baselineEntry);
          const matchesFinal = compareFingerprintWithEntry(fp, finalEntry);
          if (!force && matchesBaseline !== true && matchesFinal !== true) {
            base.conflicts.push({
              path: relative,
              reason: matchesFinal === "unknown" ? "cannot_verify_final_state" : "externally_modified",
              detail: matchesFinal === "unknown"
                ? "the checkpoint does not have a cryptographic final-state fingerprint for this file"
                : "current content matches neither the turn-end state nor the checkpoint baseline",
            });
          }
          if (baselineEntry && matchesBaseline !== true) {
            if (baselineEntry.type === "file" && (!baselineEntry.object || !baselineEntry.sha256 || baselineEntry.unrestorable)) {
              base.unrestorable.push({
                path: relative,
                phase: "baseline",
                reason: baselineEntry.unrestorable ?? "missing_object",
                detail: baselineEntry.error || "baseline file content was not captured and cannot be restored",
              });
            }
            if (baselineEntry.type === "other") {
              base.unrestorable.push({
                path: relative,
                phase: "baseline",
                reason: baselineEntry.unrestorable ?? "special_file",
                detail: baselineEntry.error || "special filesystem entries cannot be restored",
              });
            }
          }
          if (!force && finalEntry?.type === "file" && !finalEntry.sha256 && matchesFinal !== true) {
            base.unrestorable.push({
              path: relative,
              phase: "final",
              reason: finalEntry.unrestorable ?? "missing_object",
              detail: finalEntry.error || "turn-end file content was not captured, so external modification cannot be ruled out",
            });
          }
        }

        if (!force) {
          for (const relative of affected) {
            const fp = current.get(relative);
            if (fp?.type === "directory") collectUnexpectedNestedConflicts(workspaceRoot, relative, affected, base.conflicts);
          }
        }
      }

      if (base.conflicts.length || base.unrestorable.length) {
        base.status = "conflict";
        base.error = "checkpoint rewind has conflicts or unrestorable entries; no files were changed";
        return this.skipTruncation(base, "file rewind did not complete");
      }

      if (restoreFiles) {
        const operations: RewindOperation[] = [];
        const desired = [...affected]
          .map((relative) => ({ relative, entry: before.get(relative), fp: current.get(relative) }))
          .filter((row) => validManifestPath(row.relative));
        const removals = desired
          .filter(({ entry, fp }) => fp?.exists && (!entry || fp.type !== entry.type || (entry.type === "symlink" && compareFingerprintWithEntry(fp, entry) !== true)))
          .sort((a, b) => pathDepth(b.relative) - pathDepth(a.relative) || a.relative.localeCompare(b.relative));
        for (const row of removals) {
          operations.push({ type: "remove", path: row.relative, detail: row.entry ? "replace checkpoint entry" : "remove turn-created path" });
        }
        const creations = desired
          .filter(({ entry, fp }) => entry && compareFingerprintWithEntry(fp ?? { exists: false }, entry) !== true)
          .sort((a, b) => pathDepth(a.relative) - pathDepth(b.relative) || a.relative.localeCompare(b.relative));
        for (const row of creations) {
          const entry = row.entry!;
          if (entry.type === "directory") operations.push({ type: "create_directory", path: row.relative });
          else if (entry.type === "file") {
            operations.push({ type: "write_file", path: row.relative, ...(entry.object ? { object: entry.object } : {}), detail: "restore baseline file content" });
          } else if (entry.type === "symlink") {
            operations.push({ type: "create_symlink", path: row.relative, ...(entry.symlinkTarget !== undefined ? { symlinkTarget: entry.symlinkTarget } : {}) });
          }
        }
        base.operations = operations;
      }

      if (restoreFiles) {
        // Validate every required content object before the first mutation. This
        // keeps the common corruption/missing-object failure non-destructive even
        // though filesystem restoration as a whole cannot be transactional, and it
        // prevents dry-run from promising a restoration that cannot actually work.
        for (const operation of base.operations) {
          if (operation.type !== "write_file") continue;
          const entry = before.get(operation.path);
          if (!entry?.object || !entry.sha256) throw new Error(`missing baseline object for ${operation.path}`);
          const objectFile = objectAbsolutePath(loaded.checkpointDir, entry.object);
          const contents = fs.readFileSync(objectFile);
          if (sha256Hex(contents) !== entry.sha256) throw new Error(`checkpoint object checksum mismatch for ${operation.path}`);
        }
      }
      if (!dryRun && restoreFiles) {
        for (const operation of base.operations) {
          const absolute = absoluteForManifest(workspaceRoot, operation.path);
          if (operation.type === "remove") {
            removeExisting(workspaceRoot, absolute, force);
          } else if (operation.type === "create_directory") {
            assertSafeMutationTarget(workspaceRoot, absolute);
            fs.mkdirSync(absolute, { recursive: true });
            const entry = before.get(operation.path);
            if (entry?.mode !== undefined) {
              try { fs.chmodSync(absolute, entry.mode); } catch (error) { base.warnings.push(`could not restore directory mode for ${operation.path}: ${errorMessage(error)}`); }
            }
          } else if (operation.type === "write_file") {
            const entry = before.get(operation.path);
            if (!entry?.object || !entry.sha256) throw new Error(`missing baseline object for ${operation.path}`);
            const objectFile = objectAbsolutePath(loaded.checkpointDir, entry.object);
            const contents = fs.readFileSync(objectFile);
            if (sha256Hex(contents) !== entry.sha256) throw new Error(`checkpoint object checksum mismatch for ${operation.path}`);
            assertSafeMutationTarget(workspaceRoot, absolute);
            fs.mkdirSync(path.dirname(absolute), { recursive: true });
            if (process.platform === "win32") {
              // Windows refuses to rename over a read-only existing file. The
              // conflict preflight has already established that replacing this
              // exact path is intended (or force was explicit), so make only the
              // leaf writable and then restore its captured mode afterwards.
              try { fs.chmodSync(absolute, 0o666); } catch {}
            }
            writeFileAtomic(absolute, contents, { mode: entry.mode !== undefined && process.platform !== "win32" ? entry.mode : 0o600 });
            if (entry.mode !== undefined) {
              try { fs.chmodSync(absolute, entry.mode); } catch (error) { base.warnings.push(`could not restore file mode for ${operation.path}: ${errorMessage(error)}`); }
            }
            try {
              fs.utimesSync(absolute, new Date(entry.mtimeMs), new Date(entry.mtimeMs));
            } catch (error) {
              base.warnings.push(`could not restore mtime for ${operation.path}: ${errorMessage(error)}`);
            }
          } else if (operation.type === "create_symlink") {
            const entry = before.get(operation.path);
            if (!entry || entry.symlinkTarget === undefined) throw new Error(`missing baseline symlink target for ${operation.path}`);
            assertSafeMutationTarget(workspaceRoot, absolute);
            removeExisting(workspaceRoot, absolute, true);
            fs.mkdirSync(path.dirname(absolute), { recursive: true });
            fs.symlinkSync(entry.symlinkTarget, absolute, process.platform === "win32" ? (entry.symlinkType === "junction" ? "junction" : undefined) : undefined);
          }
          base.completedOperations.push(cloneOperation(operation));
        }

        // Verify the final cryptographic/type fingerprint after mutation. The
        // object bytes were preflighted and writes are atomic, but the workspace
        // is concurrently accessible; verification prevents a racing external
        // writer from being reported as a successful exact restore.
        const mismatches: string[] = [];
        for (const relative of affected) {
          if (!validManifestPath(relative)) continue;
          const expected = before.get(relative);
          const fp = fingerprintCurrent(workspaceRoot, relative);
          if (compareFingerprintWithEntry(fp, expected) !== true) mismatches.push(relative);
        }
        if (mismatches.length) {
          throw new Error(`post-rewind verification failed for: ${mismatches.join(", ")}`);
        }
      }

      base.status = dryRun ? "planned" : "restored";
      base.ok = true;
      return this.finishTruncation(base, options, dryRun);
    } catch (error) {
      base.status = "failed";
      base.ok = false;
      base.error = errorMessage(error);
      return this.skipTruncation(base, "file rewind failed");
    }
  }

  private skipTruncation(result: RewindResult, reason: string): RewindResult {
    if (!result.truncateMessages) return result;
    result.truncateMessagesStatus = "failed";
    result.truncatedMessages = false;
    result.warnings.push(`message truncation was not applied: ${reason}`);
    return result;
  }

  private finishTruncation(result: RewindResult, options: RewindOptions, dryRun: boolean): RewindResult {
    if (!result.truncateMessages) return result;
    const truncator = options.messageTruncator;
    if (!truncator) {
      result.truncateMessagesStatus = "unsupported";
      result.warnings.push("message truncation was requested but no session-store integration is attached");
      return result;
    }
    try {
      const truncation = truncator(result.sessionId, result.turnId, dryRun);
      const apply = (value: CheckpointMessageTruncationResult): void => {
        result.truncateMessagesStatus = value.status;
        result.truncatedMessages = value.applied;
        if (value.messageCount !== undefined) result.messageCount = value.messageCount;
        if (value.beforeSeq !== undefined) result.beforeSeq = value.beforeSeq;
        if (value.error) result.warnings.push(value.error);
      };
      if (truncation instanceof Promise) {
        // The rewind API is intentionally synchronous for filesystem safety and
        // test determinism. AgentCore's truncator is synchronous; an asynchronous
        // custom truncator is explicit unsupported rather than being fire-and-forget.
        result.truncateMessagesStatus = "unsupported";
        result.warnings.push("asynchronous message truncators are not supported by rewindToCheckpoint");
      } else {
        apply(truncation);
      }
    } catch (error) {
      result.truncateMessagesStatus = "failed";
      result.warnings.push(errorMessage(error));
    }
    return result;
  }
}

export function createWorkspaceCheckpointManager(options: WorkspaceCheckpointManagerOptions = {}): WorkspaceCheckpointManager {
  return new WorkspaceCheckpointManager(options);
}

function defaultManager(homeDir?: string): WorkspaceCheckpointManager {
  return new WorkspaceCheckpointManager({ ...(homeDir ? { homeDir } : {}) });
}

export function listCheckpoints(sessionId: string, options: { homeDir?: string } = {}): CheckpointSummary[] {
  return defaultManager(options.homeDir).listCheckpoints(sessionId);
}

export function diffCheckpoint(sessionId: string, turnId: string, options: { homeDir?: string } = {}): TurnDiff {
  return defaultManager(options.homeDir).diffCheckpoint(sessionId, turnId);
}

export function rewindToCheckpoint(sessionId: string, turnId: string, options: RewindOptions & { homeDir?: string } = {}): RewindResult {
  const { homeDir, ...rewind } = options;
  return defaultManager(homeDir).rewindToCheckpoint(sessionId, turnId, rewind);
}

export const __checkpointInternals = {
  canonicalPath,
  diffManifests,
  hashWorkspaceRoot,
  scanWorkspace,
  validManifestPath,
};
