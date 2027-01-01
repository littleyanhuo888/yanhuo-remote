import fs from "node:fs";
import { decodeGitQuotedPath, writeFileAtomic } from "../../shared/src/index";
import { createUnifiedDiff, normalizeNewlines, readTextFileSnapshot, serializeTextFile, type DominantLineEnding } from "./text";
import type { Workspace } from "./workspace";

export type PatchOperationKind = "add" | "delete" | "update";
export type PatchLineKind = "context" | "delete" | "insert";

export interface PatchHunkLine {
  kind: PatchLineKind;
  text: string;
  eol: boolean;
}

export interface PatchHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  section?: string;
  lines: PatchHunkLine[];
}

export interface PatchFileOperation {
  kind: PatchOperationKind;
  oldPath: string | null;
  newPath: string | null;
  hunks: PatchHunk[];
}

interface LogicalLine {
  text: string;
  eol: boolean;
}

function splitLogicalLines(text: string): LogicalLine[] {
  const normalized = normalizeNewlines(text);
  if (normalized.length === 0) return [];
  const parts = normalized.split("\n");
  const endsWithNewline = normalized.endsWith("\n");
  const count = endsWithNewline ? parts.length - 1 : parts.length;
  const lines: LogicalLine[] = [];
  for (let index = 0; index < count; index++) {
    lines.push({ text: parts[index] ?? "", eol: index < count - 1 || endsWithNewline });
  }
  return lines;
}

function serializeLogicalLines(lines: LogicalLine[]): string {
  return lines.map((line) => `${line.text}${line.eol ? "\n" : ""}`).join("");
}

function splitHeaderPath(raw: string): string {
  const withoutTimestamp = raw.includes("\t") ? raw.slice(0, raw.indexOf("\t")) : raw;
  return decodeGitQuotedPath(withoutTimestamp);
}

function normalizePatchPath(rawValue: string, side: "old" | "new"): string | null {
  const raw = splitHeaderPath(rawValue);
  if (raw === "/dev/null") return null;
  let value = raw;
  const prefix = side === "old" ? "a/" : "b/";
  if (value.startsWith(prefix)) value = value.slice(2);
  else if (value.startsWith("a/") || value.startsWith("b/")) value = value.slice(2);
  if (!value || value.includes("\0")) throw new Error(`invalid patch path: ${raw}`);
  if (value.startsWith("/") || value.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(value) || /^[A-Za-z]:$/.test(value) || /^[A-Za-z]:[^\\/]/.test(value)) {
    throw new Error(`absolute or drive-relative patch paths are not allowed: ${raw}`);
  }
  const segments = value.replace(/\\/g, "/").split("/").filter((segment) => segment.length > 0 && segment !== ".");
  if (segments.length === 0 || segments.some((segment) => segment === "..")) {
    throw new Error(`patch path escapes workspace: ${raw}`);
  }
  if (segments.some((segment) => /[\r\n]/.test(segment))) throw new Error(`invalid newline in patch path: ${raw}`);
  const windowsReserved = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
  for (const segment of segments) {
    if (segment.includes(":")) {
      throw new Error(`alternate data stream syntax is not allowed in patch path: ${raw}`);
    }
    if (windowsReserved.test(segment)) {
      throw new Error(`reserved Windows device name is not allowed in patch path: ${raw}`);
    }
    if (segment.endsWith(".") || segment.endsWith(" ")) {
      throw new Error(`trailing dot or space is not allowed in patch path: ${raw}`);
    }
  }
  return segments.join("/");
}

function parseCount(value: string | undefined): number | undefined {
  return value === undefined ? undefined : Number.parseInt(value, 10);
}

function parseHunk(lines: string[], startIndex: number): { hunk: PatchHunk; nextIndex: number } {
  const header = lines[startIndex]!;
  const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:\s?(.*))?$/.exec(header);
  if (!match) throw new Error(`invalid unified diff hunk header at line ${startIndex + 1}: ${header}`);
  const oldStart = Number.parseInt(match[1]!, 10);
  const oldCount = parseCount(match[2]) ?? 1;
  const newStart = Number.parseInt(match[3]!, 10);
  const newCount = parseCount(match[4]) ?? 1;
  const section = match[5]?.trim() || undefined;
  const hunkLines: PatchHunkLine[] = [];
  let seenOld = 0;
  let seenNew = 0;
  let index = startIndex + 1;

  while (seenOld < oldCount || seenNew < newCount) {
    if (index >= lines.length) throw new Error(`truncated unified diff hunk at line ${startIndex + 1}`);
    const line = lines[index]!;
    if (line.startsWith("\\ No newline at end of file")) {
      const previous = hunkLines[hunkLines.length - 1];
      if (!previous) throw new Error(`newline marker without a preceding diff line at line ${index + 1}`);
      previous.eol = false;
      index++;
      continue;
    }
    const prefix = line.charAt(0);
    const text = line.slice(1);
    if (prefix === " ") {
      seenOld++;
      seenNew++;
      hunkLines.push({ kind: "context", text, eol: true });
    } else if (prefix === "-") {
      seenOld++;
      hunkLines.push({ kind: "delete", text, eol: true });
    } else if (prefix === "+") {
      seenNew++;
      hunkLines.push({ kind: "insert", text, eol: true });
    } else {
      throw new Error(`invalid unified diff line ${index + 1}; expected leading space, +, or -`);
    }
    if (seenOld > oldCount || seenNew > newCount) {
      throw new Error(`hunk at line ${startIndex + 1} contains more lines than its header declares`);
    }
    index++;
  }

  while (index < lines.length && lines[index]!.startsWith("\\ No newline at end of file")) {
    const previous = hunkLines[hunkLines.length - 1];
    if (!previous) throw new Error(`newline marker without a preceding diff line at line ${index + 1}`);
    previous.eol = false;
    index++;
  }

  return {
    hunk: {
      oldStart,
      oldCount,
      newStart,
      newCount,
      ...(section ? { section } : {}),
      lines: hunkLines,
    },
    nextIndex: index,
  };
}

function isIgnorablePatchLine(line: string): boolean {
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

export function parseUnifiedPatch(patchText: string): PatchFileOperation[] {
  if (typeof patchText !== "string" || patchText.trim().length === 0) throw new Error("patch is empty");
  const normalized = normalizeNewlines(patchText);
  const lines = normalized.split("\n");
  const operations: PatchFileOperation[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index]!;
    if (isIgnorablePatchLine(line)) {
      index++;
      continue;
    }
    if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) {
      throw new Error("binary patches are not supported");
    }
    if (!line.startsWith("--- ")) {
      throw new Error(`unsupported unified patch line ${index + 1}: ${line}`);
    }

    const oldPath = normalizePatchPath(line.slice(4), "old");
    index++;
    if (index >= lines.length || !lines[index]!.startsWith("+++ ")) {
      throw new Error(`missing +++ header after --- at line ${index}`);
    }
    const newPath = normalizePatchPath(lines[index]!.slice(4), "new");
    index++;

    let kind: PatchOperationKind;
    if (oldPath === null && newPath !== null) kind = "add";
    else if (oldPath !== null && newPath === null) kind = "delete";
    else if (oldPath !== null && newPath === oldPath) kind = "update";
    else throw new Error(`renames are not supported by apply_patch: ${oldPath ?? "/dev/null"} -> ${newPath ?? "/dev/null"}`);

    const hunks: PatchHunk[] = [];
    while (index < lines.length && lines[index]!.startsWith("@@ ")) {
      const parsed = parseHunk(lines, index);
      hunks.push(parsed.hunk);
      index = parsed.nextIndex;
    }
    if (hunks.length === 0) throw new Error(`patch for ${newPath ?? oldPath ?? "file"} contains no hunks`);
    operations.push({ kind, oldPath, newPath, hunks });
  }

  if (operations.length === 0) throw new Error("patch contains no file operations");
  const seenPaths = new Set<string>();
  for (const operation of operations) {
    const key = operation.newPath ?? operation.oldPath ?? "";
    if (seenPaths.has(key)) throw new Error(`patch contains duplicate operations for ${key}`);
    seenPaths.add(key);
  }
  return operations;
}

function hunkSegments(hunk: PatchHunk): { oldSegment: LogicalLine[]; newSegment: LogicalLine[] } {
  const oldSegment: LogicalLine[] = [];
  const newSegment: LogicalLine[] = [];
  for (const line of hunk.lines) {
    const logical = { text: line.text, eol: line.eol };
    if (line.kind !== "insert") oldSegment.push(logical);
    if (line.kind !== "delete") newSegment.push(logical);
  }
  return { oldSegment, newSegment };
}

function sameLogicalLine(a: LogicalLine, b: LogicalLine): boolean {
  return a.text === b.text && a.eol === b.eol;
}

export function applyHunksToText(originalText: string, hunks: PatchHunk[], displayPath: string): string {
  const result = splitLogicalLines(originalText);
  let delta = 0;
  let previousOldEnd = 0;
  for (const hunk of hunks) {
    const originalStart = hunk.oldStart === 0 ? 0 : hunk.oldStart - 1;
    const { oldSegment, newSegment } = hunkSegments(hunk);
    const originalEnd = originalStart + oldSegment.length;
    if (originalStart < previousOldEnd) {
      throw new Error(`overlapping or out-of-order hunks for ${displayPath}`);
    }
    previousOldEnd = Math.max(previousOldEnd, originalEnd);
    const targetIndex = originalStart + delta;
    if (targetIndex < 0 || targetIndex + oldSegment.length > result.length) {
      throw new Error(`hunk @@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@ does not fit ${displayPath}`);
    }
    for (let offset = 0; offset < oldSegment.length; offset++) {
      const actual = result[targetIndex + offset]!;
      const expected = oldSegment[offset]!;
      if (!sameLogicalLine(actual, expected)) {
        throw new Error(
          `hunk mismatch in ${displayPath} at line ${targetIndex + offset + 1}: expected ${JSON.stringify(expected.text)}, got ${JSON.stringify(actual.text)}`,
        );
      }
    }
    result.splice(targetIndex, oldSegment.length, ...newSegment);
    delta += newSegment.length - oldSegment.length;
  }
  return serializeLogicalLines(result);
}

export interface PlannedPatchChange {
  kind: PatchOperationKind;
  path: string;
  absolutePath: string;
  beforeText: string | null;
  afterText: string | null;
  beforeBuffer: Buffer | null;
  outputText: string | null;
  hadBom: boolean;
  lineEnding: DominantLineEnding;
  diff: string;
}

export interface PlannedPatch {
  changes: PlannedPatchChange[];
  combinedDiff: string;
}

function lexicalPathExists(filePath: string): boolean {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch {
    return false;
  }
}

export function planUnifiedPatch(workspace: Workspace, patchText: string): PlannedPatch {
  const operations = parseUnifiedPatch(patchText);
  const changes: PlannedPatchChange[] = [];
  const canonicalTargets = new Set<string>();

  for (const operation of operations) {
    const patchPath = operation.newPath ?? operation.oldPath;
    if (!patchPath) throw new Error("patch operation has no file path");
    const absolutePath = workspace.resolve(patchPath);
    const relativePath = workspace.relative(absolutePath);
    const canonicalTarget = process.platform === "win32" ? absolutePath.toLowerCase() : absolutePath;
    if (canonicalTargets.has(canonicalTarget)) throw new Error(`patch contains duplicate operations for ${relativePath}`);
    canonicalTargets.add(canonicalTarget);
    if (relativePath === "." || relativePath.startsWith("../")) throw new Error(`invalid patch target: ${patchPath}`);

    let beforeText: string | null = null;
    let beforeBuffer: Buffer | null = null;
    let hadBom = false;
    let lineEnding: DominantLineEnding = "\n";
    let originalText = "";

    if (operation.kind === "add") {
      if (lexicalPathExists(absolutePath)) throw new Error(`cannot add existing file: ${relativePath}`);
    } else {
      const stat = fs.statSync(absolutePath);
      if (!stat.isFile()) throw new Error(`patch target is not a file: ${relativePath}`);
      const snapshot = readTextFileSnapshot(absolutePath);
      if (snapshot.binary) throw new Error(`patch target is binary: ${relativePath}`);
      beforeBuffer = fs.readFileSync(absolutePath);
      beforeText = snapshot.text;
      hadBom = snapshot.hadBom;
      lineEnding = snapshot.lineEnding;
      originalText = normalizeNewlines(snapshot.text);
    }

    const patchedNormalized = applyHunksToText(originalText, operation.hunks, relativePath);
    if (operation.kind === "delete" && patchedNormalized.length !== 0) {
      throw new Error(`delete patch does not remove all content from ${relativePath}`);
    }
    const afterText = operation.kind === "delete" ? null : serializeTextFile(patchedNormalized, hadBom, lineEnding);
    const beforeForDiff = beforeText === null ? "" : normalizeNewlines(beforeText);
    const afterForDiff = afterText === null ? "" : normalizeNewlines(afterText);
    const beforeLabel = operation.oldPath === null ? "/dev/null" : `a/${relativePath}`;
    const afterLabel = operation.newPath === null ? "/dev/null" : `b/${relativePath}`;
    const diff = createUnifiedDiff(beforeForDiff, afterForDiff, beforeLabel, afterLabel);

    changes.push({
      kind: operation.kind,
      path: relativePath,
      absolutePath,
      beforeText,
      afterText,
      beforeBuffer,
      outputText: afterText,
      hadBom,
      lineEnding,
      diff,
    });
  }

  return { changes, combinedDiff: changes.map((change) => change.diff).filter(Boolean).join("") };
}

function assertPatchTargetUnchanged(change: PlannedPatchChange): void {
  if (change.kind === "add") {
    if (lexicalPathExists(change.absolutePath)) throw new Error(`patch conflict: file was created after planning: ${change.path}`);
    return;
  }
  let current: Buffer;
  try {
    current = fs.readFileSync(change.absolutePath);
  } catch {
    throw new Error(`patch conflict: file changed or disappeared after planning: ${change.path}`);
  }
  if (!change.beforeBuffer || !current.equals(change.beforeBuffer)) {
    throw new Error(`patch conflict: file changed after planning: ${change.path}`);
  }
}

export function commitPlannedPatch(plan: PlannedPatch): void {
  const touched: PlannedPatchChange[] = [];
  try {
    for (const change of plan.changes) {
      assertPatchTargetUnchanged(change);
      if (change.kind === "delete") {
        fs.rmSync(change.absolutePath, { force: true });
      } else {
        writeFileAtomic(change.absolutePath, change.outputText ?? "");
      }
      touched.push(change);
    }
  } catch (error) {
    for (const change of [...touched].reverse()) {
      try {
        if (change.beforeBuffer === null) fs.rmSync(change.absolutePath, { force: true });
        else writeFileAtomic(change.absolutePath, change.beforeBuffer);
      } catch {
        // Rollback is best effort; the original error is more useful.
      }
    }
    throw error;
  }
}

export function applyUnifiedPatch(workspace: Workspace, patchText: string): PlannedPatch {
  const plan = planUnifiedPatch(workspace, patchText);
  commitPlannedPatch(plan);
  return plan;
}
