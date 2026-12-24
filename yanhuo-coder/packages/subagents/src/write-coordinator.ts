import fs from "node:fs";
import path from "node:path";
import { inspectUnifiedPatch, nowIso, pathWithin, realpathSafe } from "../../shared/src/index";

export interface NormalizedWritePath {
  workspaceRoot: string;
  workspaceKey: string;
  absolutePath: string;
  relativePath: string;
  key: string;
  insideWorkspace: boolean;
}

export interface FileWriteLock {
  workspaceKey: string;
  key: string;
  path: string;
  absolutePath: string;
  ownerSessionId: string;
  ownerTitle?: string;
  toolName?: string;
  acquiredAt: string;
}

export interface FileWriteConflict {
  path: string;
  absolutePath: string;
  ownerSessionId: string;
  requesterSessionId: string;
  toolName?: string;
  at: string;
}

export interface WriteAcquisition {
  paths: NormalizedWritePath[];
  acquired: FileWriteLock[];
  conflicts: FileWriteConflict[];
}

const WRITE_TOOLS_WITH_PATH = new Set(["write_file", "edit_file"]);
const WRITE_PATCH_TOOLS = new Set(["apply_patch"]);
const MAX_CONFLICT_LOG = 200;
const MAX_WRITE_PATHS_PER_TOOL = 100;

/**
 * Best-effort marker injected into a conflicting mutable tool-input object by
 * SubagentManager. Current built-in write schemas reject unknown properties,
 * so this blocks the write before validation. Explicit core/tool lock wiring
 * is still the correct long-term enforcement point.
 */
export const SUBAGENT_WRITE_CONFLICT_INPUT_MARKER = "__subagent_write_conflict";

function normalizeKey(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function canonicalWorkspaceRoot(cwd: string): string {
  const resolved = path.resolve(cwd);
  return realpathSafe(resolved) ?? resolved;
}

/** Extract best-effort target paths for the built-in workspace write tools. */
export function extractWritePathsFromToolInput(toolName: string, input: Record<string, unknown>): string[] {
  if (WRITE_TOOLS_WITH_PATH.has(toolName)) {
    return typeof input.path === "string" && input.path.trim() ? [input.path] : [];
  }
  if (!WRITE_PATCH_TOOLS.has(toolName) || typeof input.patch !== "string") return [];
  return inspectUnifiedPatch(input.patch).paths;
}

function lexicalExists(value: string): boolean {
  try {
    fs.lstatSync(value);
    return true;
  } catch {
    return false;
  }
}

function nearestExistingAncestor(value: string): { ancestor: string; missing: string[] } {
  let cursor = value;
  const missing: string[] = [];
  while (!lexicalExists(cursor)) {
    missing.push(path.basename(cursor));
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return { ancestor: cursor, missing: missing.reverse() };
}

function canonicalWriteTarget(workspaceRoot: string, candidate: string): { absolutePath: string; insideWorkspace: boolean } {
  const lexicalAbsolute = path.resolve(workspaceRoot, candidate);
  const { ancestor, missing } = nearestExistingAncestor(lexicalAbsolute);
  const realAncestor = realpathSafe(ancestor);
  if (!realAncestor || !pathWithin(workspaceRoot, realAncestor)) {
    return { absolutePath: lexicalAbsolute, insideWorkspace: false };
  }
  const canonicalAbsolute = missing.length ? path.join(realAncestor, ...missing) : realAncestor;
  return { absolutePath: canonicalAbsolute, insideWorkspace: pathWithin(workspaceRoot, canonicalAbsolute) };
}

export function normalizeWorkspaceWritePath(cwd: string, candidate: string): NormalizedWritePath | null {
  if (!candidate.trim() || candidate.includes("\0")) return null;
  const workspaceRoot = canonicalWorkspaceRoot(cwd);
  const { absolutePath, insideWorkspace } = canonicalWriteTarget(workspaceRoot, candidate);
  if (!insideWorkspace) {
    return {
      workspaceRoot,
      workspaceKey: normalizeKey(workspaceRoot),
      absolutePath,
      relativePath: candidate.replace(/\\/g, "/"),
      key: normalizeKey(candidate.replace(/\\/g, "/")),
      insideWorkspace: false,
    };
  }
  const relativePath = path.relative(workspaceRoot, absolutePath).replace(/\\/g, "/") || ".";
  return {
    workspaceRoot,
    workspaceKey: normalizeKey(workspaceRoot),
    absolutePath,
    relativePath,
    key: normalizeKey(relativePath),
    insideWorkspace: true,
  };
}

function lockMapKey(lock: Pick<FileWriteLock, "workspaceKey" | "key">): string {
  return `${lock.workspaceKey}\u0000${lock.key}`;
}

/**
 * In-memory first-writer-wins advisory registry for simultaneous child agents.
 *
 * This is intentionally process-local and advisory. It is useful for detection and
 * cancellation orchestration, but it is not a mandatory write lock until core/tools
 * consult it before executing write_file/edit_file/apply_patch.
 */
export class SubagentFileWriteCoordinator {
  private readonly locks = new Map<string, FileWriteLock>();
  private readonly conflictLog: FileWriteConflict[] = [];

  acquire(input: {
    cwd: string;
    path: string;
    ownerSessionId: string;
    ownerTitle?: string;
    toolName?: string;
  }): { ok: true; lock: FileWriteLock } | { ok: false; conflict: FileWriteConflict } {
    const normalized = normalizeWorkspaceWritePath(input.cwd, input.path);
    if (!normalized || !normalized.insideWorkspace || normalized.relativePath === ".") {
      return {
        ok: false,
        conflict: {
          path: input.path,
          absolutePath: normalized?.absolutePath ?? input.path,
          ownerSessionId: "invalid-or-outside-workspace",
          requesterSessionId: input.ownerSessionId,
          ...(input.toolName ? { toolName: input.toolName } : {}),
          at: nowIso(),
        },
      };
    }
    const key = lockMapKey(normalized);
    const existing = this.locks.get(key);
    if (existing && existing.ownerSessionId !== input.ownerSessionId) {
      const conflict: FileWriteConflict = {
        path: normalized.relativePath,
        absolutePath: normalized.absolutePath,
        ownerSessionId: existing.ownerSessionId,
        requesterSessionId: input.ownerSessionId,
        ...(input.toolName ? { toolName: input.toolName } : {}),
        at: nowIso(),
      };
      this.rememberConflict(conflict);
      return { ok: false, conflict };
    }
    if (existing) return { ok: true, lock: existing };
    const lock: FileWriteLock = {
      workspaceKey: normalized.workspaceKey,
      key: normalized.key,
      path: normalized.relativePath,
      absolutePath: normalized.absolutePath,
      ownerSessionId: input.ownerSessionId,
      ...(input.ownerTitle ? { ownerTitle: input.ownerTitle } : {}),
      ...(input.toolName ? { toolName: input.toolName } : {}),
      acquiredAt: nowIso(),
    };
    this.locks.set(key, lock);
    return { ok: true, lock };
  }

  acquireForTool(input: {
    cwd: string;
    toolName: string;
    toolInput: Record<string, unknown>;
    ownerSessionId: string;
    ownerTitle?: string;
  }): WriteAcquisition {
    const rawPaths = extractWritePathsFromToolInput(input.toolName, input.toolInput);
    const paths = rawPaths
      .map((candidate) => normalizeWorkspaceWritePath(input.cwd, candidate))
      .filter((entry): entry is NormalizedWritePath => Boolean(entry));
    const conflicts: FileWriteConflict[] = [];
    if (paths.length > MAX_WRITE_PATHS_PER_TOOL) {
      conflicts.push({
        path: `(patch touches ${paths.length} files; limit ${MAX_WRITE_PATHS_PER_TOOL})`,
        absolutePath: input.cwd,
        ownerSessionId: "write-path-limit",
        requesterSessionId: input.ownerSessionId,
        toolName: input.toolName,
        at: nowIso(),
      });
    }
    const acquisitions: Array<Parameters<SubagentFileWriteCoordinator["acquire"]>[0]> = [];
    const seen = new Set<string>();
    for (const normalized of paths) {
      if (!normalized.insideWorkspace) {
        conflicts.push({
          path: normalized.relativePath,
          absolutePath: normalized.absolutePath,
          ownerSessionId: "outside-workspace",
          requesterSessionId: input.ownerSessionId,
          toolName: input.toolName,
          at: nowIso(),
        });
        continue;
      }
      const key = lockMapKey(normalized);
      if (seen.has(key)) continue;
      seen.add(key);
      acquisitions.push({
        cwd: input.cwd,
        path: normalized.relativePath,
        ownerSessionId: input.ownerSessionId,
        ...(input.ownerTitle ? { ownerTitle: input.ownerTitle } : {}),
        toolName: input.toolName,
      });
    }

    if (conflicts.length === 0) {
      for (const acquisition of acquisitions) {
        const result = this.acquireDryRun(acquisition);
        if (!result.ok) conflicts.push(result.conflict);
      }
    }
    if (conflicts.length > 0) {
      for (const conflict of conflicts) this.rememberConflict(conflict);
      return { paths, acquired: [], conflicts: dedupeConflicts(conflicts) };
    }

    const acquired: FileWriteLock[] = [];
    for (const acquisition of acquisitions) {
      const result = this.acquire(acquisition);
      if (result.ok) acquired.push(result.lock);
      else conflicts.push(result.conflict);
    }
    return { paths, acquired, conflicts: dedupeConflicts(conflicts) };
  }

  private acquireDryRun(input: {
    cwd: string;
    path: string;
    ownerSessionId: string;
    ownerTitle?: string;
    toolName?: string;
  }): { ok: true; lock: FileWriteLock } | { ok: false; conflict: FileWriteConflict } {
    const normalized = normalizeWorkspaceWritePath(input.cwd, input.path);
    if (!normalized || !normalized.insideWorkspace || normalized.relativePath === ".") {
      return {
        ok: false,
        conflict: {
          path: input.path,
          absolutePath: normalized?.absolutePath ?? input.path,
          ownerSessionId: "invalid-or-outside-workspace",
          requesterSessionId: input.ownerSessionId,
          ...(input.toolName ? { toolName: input.toolName } : {}),
          at: nowIso(),
        },
      };
    }
    const existing = this.locks.get(lockMapKey(normalized));
    if (existing && existing.ownerSessionId !== input.ownerSessionId) {
      return {
        ok: false,
        conflict: {
          path: normalized.relativePath,
          absolutePath: normalized.absolutePath,
          ownerSessionId: existing.ownerSessionId,
          requesterSessionId: input.ownerSessionId,
          ...(input.toolName ? { toolName: input.toolName } : {}),
          at: nowIso(),
        },
      };
    }
    return {
      ok: true,
      lock: existing ?? {
        workspaceKey: normalized.workspaceKey,
        key: normalized.key,
        path: normalized.relativePath,
        absolutePath: normalized.absolutePath,
        ownerSessionId: input.ownerSessionId,
        ...(input.ownerTitle ? { ownerTitle: input.ownerTitle } : {}),
        ...(input.toolName ? { toolName: input.toolName } : {}),
        acquiredAt: nowIso(),
      },
    };
  }

  releaseOwner(ownerSessionId: string): number {
    let released = 0;
    for (const [key, lock] of [...this.locks.entries()]) {
      if (lock.ownerSessionId !== ownerSessionId) continue;
      this.locks.delete(key);
      released += 1;
    }
    return released;
  }

  lockPathsForOwner(ownerSessionId: string): string[] {
    return [...this.locks.values()]
      .filter((lock) => lock.ownerSessionId === ownerSessionId)
      .map((lock) => lock.path)
      .sort();
  }

  locksForOwner(ownerSessionId: string): FileWriteLock[] {
    return [...this.locks.values()]
      .filter((lock) => lock.ownerSessionId === ownerSessionId)
      .map((lock) => ({ ...lock }));
  }

  snapshot(): FileWriteLock[] {
    return [...this.locks.values()].map((lock) => ({ ...lock }));
  }

  conflicts(): FileWriteConflict[] {
    return this.conflictLog.map((conflict) => ({ ...conflict }));
  }

  private rememberConflict(conflict: FileWriteConflict): void {
    const duplicate = this.conflictLog.some((entry) =>
      entry.path === conflict.path
      && entry.ownerSessionId === conflict.ownerSessionId
      && entry.requesterSessionId === conflict.requesterSessionId
      && entry.toolName === conflict.toolName,
    );
    if (duplicate) return;
    this.conflictLog.push(conflict);
    if (this.conflictLog.length > MAX_CONFLICT_LOG) this.conflictLog.splice(0, this.conflictLog.length - MAX_CONFLICT_LOG);
  }
}

function dedupeConflicts(conflicts: FileWriteConflict[]): FileWriteConflict[] {
  const seen = new Set<string>();
  const output: FileWriteConflict[] = [];
  for (const conflict of conflicts) {
    const key = `${conflict.path}\u0000${conflict.ownerSessionId}\u0000${conflict.requesterSessionId}\u0000${conflict.toolName ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    output.push(conflict);
  }
  return output;
}
