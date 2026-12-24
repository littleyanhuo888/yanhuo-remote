import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createUnifiedDiff } from "../../packages/tools/src/text";
import type { BenchmarkCheck, ChangePolicy } from "./types";

const MAX_SCAN_ENTRIES = 10_000;
const MAX_TEXT_CAPTURE_BYTES = 256 * 1024;
const MAX_DIFF_CHARS_PER_FILE = 24_000;

export type SnapshotEntryKind = "file" | "symlink" | "other";

export interface SnapshotEntry {
  path: string;
  kind: SnapshotEntryKind;
  size: number;
  sha256: string;
  text?: string;
}

export interface WorkspaceSnapshot {
  root: string;
  entries: Map<string, SnapshotEntry>;
  entryCount: number;
  truncated: boolean;
}

export interface FileChange {
  path: string;
  kind: "added" | "modified" | "deleted";
  entryKind: SnapshotEntryKind;
  beforeSha256?: string;
  afterSha256?: string;
  beforeSize?: number;
  afterSize?: number;
  diff?: string;
  /** Internal verifier inputs; stripped before JSON serialization. */
  beforeText?: string;
  afterText?: string;
}

export interface WorkspaceDiff {
  added: string[];
  modified: string[];
  deleted: string[];
  changedFiles: string[];
  changes: FileChange[];
  beforeTruncated: boolean;
  afterTruncated: boolean;
}

export interface PolicyEvaluation {
  passed: boolean;
  checks: BenchmarkCheck[];
  unexpectedChanges: string[];
  missingRequired: string[];
}

function normalizeRelative(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function sha256Hex(buffer: Buffer | string): string {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function captureText(buffer: Buffer): string | undefined {
  if (buffer.length > MAX_TEXT_CAPTURE_BYTES) return undefined;
  if (buffer.includes(0)) return undefined;
  return buffer.toString("utf8");
}

export function snapshotWorkspace(root: string, maxEntries = MAX_SCAN_ENTRIES): WorkspaceSnapshot {
  const entries = new Map<string, SnapshotEntry>();
  let entryCount = 0;
  let truncated = false;

  const walk = (directory: string): void => {
    if (truncated) return;
    let rows: fs.Dirent[];
    try {
      rows = fs.readdirSync(directory, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const row of rows) {
      if (entryCount >= maxEntries) {
        truncated = true;
        return;
      }
      const absolute = path.join(directory, row.name);
      const relative = normalizeRelative(path.relative(root, absolute));
      if (!relative || relative === ".") continue;
      if (row.isDirectory()) {
        walk(absolute);
        if (truncated) return;
        continue;
      }

      entryCount += 1;
      if (row.isFile()) {
        try {
          const buffer = fs.readFileSync(absolute);
          const text = captureText(buffer);
          entries.set(relative, {
            path: relative,
            kind: "file",
            size: buffer.length,
            sha256: sha256Hex(buffer),
            ...(text !== undefined ? { text } : {}),
          });
        } catch {
          entries.set(relative, {
            path: relative,
            kind: "other",
            size: 0,
            sha256: "unreadable",
          });
        }
      } else if (row.isSymbolicLink()) {
        let target = "";
        try {
          target = fs.readlinkSync(absolute);
        } catch {}
        entries.set(relative, {
          path: relative,
          kind: "symlink",
          size: 0,
          sha256: sha256Hex(`symlink:${target}`),
        });
      } else {
        entries.set(relative, {
          path: relative,
          kind: "other",
          size: 0,
          sha256: "non-file-entry",
        });
      }
    }
  };

  walk(root);
  return { root, entries, entryCount, truncated };
}

function boundedDiff(before: string, after: string, relativePath: string): string | undefined {
  if (before === after) return undefined;
  const diff = createUnifiedDiff(before, after, `a/${relativePath}`, `b/${relativePath}`);
  if (!diff) return undefined;
  if (diff.length <= MAX_DIFF_CHARS_PER_FILE) return diff;
  return `${diff.slice(0, MAX_DIFF_CHARS_PER_FILE)}\n… [diff truncated at ${MAX_DIFF_CHARS_PER_FILE} chars]\n`;
}

function makeChange(
  kind: FileChange["kind"],
  relativePath: string,
  before: SnapshotEntry | undefined,
  after: SnapshotEntry | undefined,
): FileChange {
  const beforeText = before?.text;
  const afterText = after?.text;
  const textualDiff = beforeText !== undefined || afterText !== undefined
    ? boundedDiff(beforeText ?? "", afterText ?? "", relativePath)
    : undefined;
  return {
    path: relativePath,
    kind,
    entryKind: after?.kind ?? before?.kind ?? "other",
    ...(before?.sha256 ? { beforeSha256: before.sha256 } : {}),
    ...(after?.sha256 ? { afterSha256: after.sha256 } : {}),
    ...(before ? { beforeSize: before.size } : {}),
    ...(after ? { afterSize: after.size } : {}),
    ...(textualDiff ? { diff: textualDiff } : {}),
    ...(beforeText !== undefined ? { beforeText } : {}),
    ...(afterText !== undefined ? { afterText } : {}),
  };
}

export function snapshotFingerprint(snapshot: WorkspaceSnapshot): string {
  const serialized = [...snapshot.entries.values()]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((entry) => `${entry.path}\0${entry.kind}\0${entry.size}\0${entry.sha256}`)
    .join("\n");
  return sha256Hex(serialized);
}

export function diffWorkspaces(before: WorkspaceSnapshot, after: WorkspaceSnapshot): WorkspaceDiff {
  const changes: FileChange[] = [];
  const paths = new Set<string>([...before.entries.keys(), ...after.entries.keys()]);
  for (const relativePath of [...paths].sort()) {
    const beforeEntry = before.entries.get(relativePath);
    const afterEntry = after.entries.get(relativePath);
    if (!beforeEntry && afterEntry) changes.push(makeChange("added", relativePath, undefined, afterEntry));
    else if (beforeEntry && !afterEntry) changes.push(makeChange("deleted", relativePath, beforeEntry, undefined));
    else if (
      beforeEntry &&
      afterEntry &&
      (beforeEntry.sha256 !== afterEntry.sha256 || beforeEntry.kind !== afterEntry.kind || beforeEntry.size !== afterEntry.size)
    ) {
      changes.push(makeChange("modified", relativePath, beforeEntry, afterEntry));
    }
  }
  const added = changes.filter((change) => change.kind === "added").map((change) => change.path);
  const modified = changes.filter((change) => change.kind === "modified").map((change) => change.path);
  const deleted = changes.filter((change) => change.kind === "deleted").map((change) => change.path);
  return {
    added,
    modified,
    deleted,
    changedFiles: changes.map((change) => change.path),
    changes,
    beforeTruncated: before.truncated,
    afterTruncated: after.truncated,
  };
}

function escapeRegex(value: string): string {
  return value.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

function globPatternToRegex(pattern: string): RegExp {
  const normalized = normalizeRelative(pattern);
  let source = "";
  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index]!;
    if (char === "*") {
      if (normalized[index + 1] === "*") {
        source += ".*";
        index += 1;
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += escapeRegex(char);
    }
  }
  return new RegExp(`^${source}$`);
}

export function matchesPathPattern(patterns: string[], relativePath: string): boolean {
  const normalized = normalizeRelative(relativePath);
  return patterns.some((pattern) => globPatternToRegex(pattern).test(normalized));
}

function changeLabel(change: FileChange): string {
  return `${change.kind}:${change.path}`;
}

export function evaluateChangePolicy(diff: WorkspaceDiff, policy: ChangePolicy): PolicyEvaluation {
  const unexpectedChanges: string[] = [];
  for (const change of diff.changes) {
    const allowed = matchesPathPattern(policy.allowed, change.path);
    const deletionAllowed = change.kind !== "deleted" || matchesPathPattern(policy.allowDeleted ?? [], change.path);
    if (!allowed || !deletionAllowed) unexpectedChanges.push(changeLabel(change));
  }

  const changed = new Set(diff.changedFiles);
  const missingRequired = (policy.requiredChanged ?? []).filter((required) => !changed.has(normalizeRelative(required)));
  const overLimit = policy.maxChangedFiles !== undefined && diff.changedFiles.length > policy.maxChangedFiles;

  const checks: BenchmarkCheck[] = [
    {
      name: "workspace changes are limited to the declared allowlist",
      passed: unexpectedChanges.length === 0,
      ...(unexpectedChanges.length ? { details: unexpectedChanges.join(", ") } : {}),
    },
    {
      name: "required files were changed",
      passed: missingRequired.length === 0,
      ...(missingRequired.length ? { details: missingRequired.join(", ") } : {}),
    },
  ];
  if (policy.maxChangedFiles !== undefined) {
    checks.push({
      name: `changed file count is at most ${policy.maxChangedFiles}`,
      passed: !overLimit,
      details: `actual changed entries: ${diff.changedFiles.length}`,
    });
  }
  return {
    passed: checks.every((row) => row.passed),
    checks,
    unexpectedChanges,
    missingRequired,
  };
}

export function publicFileChange(change: FileChange): Omit<FileChange, "beforeText" | "afterText"> {
  const { beforeText: _beforeText, afterText: _afterText, ...publicChange } = change;
  return publicChange;
}
