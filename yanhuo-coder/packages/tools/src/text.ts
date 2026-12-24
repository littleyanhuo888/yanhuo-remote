import crypto from "node:crypto";
import fs from "node:fs";
import { isProbablyBinary, lineEndingOf, stripBom } from "../../shared/src/index";

export type DominantLineEnding = "\r\n" | "\n";

export interface TextFileSnapshot {
  text: string;
  hadBom: boolean;
  lineEnding: DominantLineEnding;
  sha256: string;
  sizeBytes: number;
  mtimeMs: number;
  binary: boolean;
}

export function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function sha256Hex(data: string | Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export function decodeUtf8Buffer(buffer: Buffer, mtimeMs = 0): TextFileSnapshot {
  const decodedRaw = buffer.toString("utf8");
  const stripped = stripBom(decodedRaw);
  const hadBom = stripped.hadBom || (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf);
  return {
    text: stripped.text,
    hadBom,
    lineEnding: lineEndingOf(stripped.text),
    sha256: sha256Hex(buffer),
    sizeBytes: buffer.length,
    mtimeMs,
    binary: isProbablyBinary(buffer),
  };
}

export function readTextFileSnapshot(filePath: string): TextFileSnapshot {
  const stat = fs.statSync(filePath);
  const buffer = fs.readFileSync(filePath);
  return decodeUtf8Buffer(buffer, stat.mtimeMs);
}

export function serializeTextFile(text: string, hadBom: boolean, lineEnding: DominantLineEnding): string {
  const normalized = normalizeNewlines(text);
  const styled = lineEnding === "\r\n" ? normalized.replace(/\n/g, "\r\n") : normalized;
  return `${hadBom ? "\ufeff" : ""}${styled}`;
}

interface DiffLine {
  text: string;
  eol: boolean;
  key: string;
}

function splitDiffLines(text: string): DiffLine[] {
  const normalized = normalizeNewlines(text);
  if (normalized.length === 0) return [];
  const parts = normalized.split("\n");
  const endsWithNewline = normalized.endsWith("\n");
  const count = endsWithNewline ? parts.length - 1 : parts.length;
  const lines: DiffLine[] = [];
  for (let index = 0; index < count; index++) {
    const content = parts[index] ?? "";
    const eol = index < count - 1 || endsWithNewline;
    lines.push({ text: content, eol, key: `${content.length}:${content}\u0000${eol ? "1" : "0"}` });
  }
  return lines;
}

type RawDiffOp =
  | { type: "equal"; line: DiffLine }
  | { type: "delete"; line: DiffLine }
  | { type: "insert"; line: DiffLine };

type DiffPositions = {
  oldBefore: number;
  newBefore: number;
};

type PositionedDiffOp =
  | ({ type: "equal"; line: DiffLine } & DiffPositions)
  | ({ type: "delete"; line: DiffLine } & DiffPositions)
  | ({ type: "insert"; line: DiffLine } & DiffPositions);

const LCS_CELL_LIMIT = 4_000_000;

function pushMiddleOperations(a: DiffLine[], b: DiffLine[], output: RawDiffOp[]): void {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return;
  if (n === 0) {
    for (const line of b) output.push({ type: "insert", line });
    return;
  }
  if (m === 0) {
    for (const line of a) output.push({ type: "delete", line });
    return;
  }
  if ((n + 1) * (m + 1) > LCS_CELL_LIMIT) {
    for (const line of a) output.push({ type: "delete", line });
    for (const line of b) output.push({ type: "insert", line });
    return;
  }

  const width = m + 1;
  const dp = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const ai = a[i]!;
      const bj = b[j]!;
      if (ai.key === bj.key) dp[i * width + j] = dp[(i + 1) * width + j + 1]! + 1;
      else dp[i * width + j] = Math.max(dp[(i + 1) * width + j]!, dp[i * width + j + 1]!);
    }
  }

  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    const ai = a[i]!;
    const bj = b[j]!;
    if (ai.key === bj.key) {
      output.push({ type: "equal", line: ai });
      i++;
      j++;
    } else if (dp[(i + 1) * width + j]! >= dp[i * width + j + 1]!) {
      output.push({ type: "delete", line: ai });
      i++;
    } else {
      output.push({ type: "insert", line: bj });
      j++;
    }
  }
  while (i < n) output.push({ type: "delete", line: a[i++]! });
  while (j < m) output.push({ type: "insert", line: b[j++]! });
}

function buildRawOperations(a: DiffLine[], b: DiffLine[]): RawDiffOp[] {
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix]!.key === b[prefix]!.key) prefix++;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix]!.key === b[b.length - 1 - suffix]!.key
  ) {
    suffix++;
  }

  const output: RawDiffOp[] = [];
  for (let index = 0; index < prefix; index++) output.push({ type: "equal", line: a[index]! });
  pushMiddleOperations(
    a.slice(prefix, a.length - suffix),
    b.slice(prefix, b.length - suffix),
    output,
  );
  for (let index = a.length - suffix; index < a.length; index++) output.push({ type: "equal", line: a[index]! });
  return output;
}

function positionOperations(raw: RawDiffOp[]): PositionedDiffOp[] {
  const output: PositionedDiffOp[] = [];
  let oldPosition = 1;
  let newPosition = 1;
  for (const op of raw) {
    const positioned: PositionedDiffOp = { ...op, oldBefore: oldPosition, newBefore: newPosition };
    output.push(positioned);
    if (op.type !== "insert") oldPosition++;
    if (op.type !== "delete") newPosition++;
  }
  return output;
}

function diffLineContent(op: PositionedDiffOp): string {
  return op.line.text;
}

function emitDiffLine(prefix: " " | "-" | "+", op: PositionedDiffOp, lines: string[]): void {
  lines.push(`${prefix}${diffLineContent(op)}`);
  if (!op.line.eol) lines.push("\\ No newline at end of file");
}

export function createUnifiedDiff(
  beforeText: string,
  afterText: string,
  beforeLabel = "a/file",
  afterLabel = "b/file",
  contextLines = 3,
): string {
  if (beforeText === afterText) return "";
  const before = splitDiffLines(beforeText);
  const after = splitDiffLines(afterText);
  const operations = positionOperations(buildRawOperations(before, after));
  const changedIndexes: number[] = [];
  operations.forEach((op, index) => {
    if (op.type !== "equal") changedIndexes.push(index);
  });
  if (changedIndexes.length === 0) return "";

  const groups: Array<{ start: number; end: number }> = [];
  for (const index of changedIndexes) {
    const start = Math.max(0, index - contextLines);
    const end = Math.min(operations.length - 1, index + contextLines);
    const last = groups[groups.length - 1];
    if (last && start <= last.end + 1) last.end = Math.max(last.end, end);
    else groups.push({ start, end });
  }

  const cleanBeforeLabel = beforeLabel.replace(/[\r\n]/g, "_");
  const cleanAfterLabel = afterLabel.replace(/[\r\n]/g, "_");
  const lines = [`--- ${cleanBeforeLabel}`, `+++ ${cleanAfterLabel}`];
  for (const group of groups) {
    const slice = operations.slice(group.start, group.end + 1);
    const first = slice[0]!;
    const oldCount = slice.filter((op) => op.type !== "insert").length;
    const newCount = slice.filter((op) => op.type !== "delete").length;
    const oldStart = oldCount === 0 ? first.oldBefore - 1 : first.oldBefore;
    const newStart = newCount === 0 ? first.newBefore - 1 : first.newBefore;
    lines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) {
      if (op.type === "equal") emitDiffLine(" ", op, lines);
      else if (op.type === "delete") emitDiffLine("-", op, lines);
      else emitDiffLine("+", op, lines);
    }
  }
  return `${lines.join("\n")}\n`;
}
