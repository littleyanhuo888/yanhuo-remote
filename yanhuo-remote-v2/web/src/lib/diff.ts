/**
 * Line-based text diff for the mobile workbench.
 *
 * The implementation uses the LCS/Hirschberg divide-and-conquer algorithm.
 * It was chosen over the textbook Myers trace because memory stays O(line
 * count) while the output remains a real minimal LCS alignment. Unicode text
 * is compared by string equality (code-unit exact), so emoji and combining
 * sequences are never split by the differ itself.
 *
 * Safety caps are deliberate: by default the two inputs together may contain
 * at most 6,000 lines or 512 KiB of UTF-8. Inputs beyond either cap degrade
 * to a complete whole-file replace alignment (`algorithm: 'whole-file'`,
 * `degraded: true`) instead of attempting quadratic work on a phone. The
 * fallback is not silently lossy: it represents every input line as a delete
 * or add, and callers must surface `degradedReason`.
 *
 * Line terminators are not part of `content`. LF, CRLF and a missing final
 * newline are still part of line equality, so newline-only changes produce
 * honest delete/add rows. Lines that touch a final unterminated line carry
 * `eofMarker`; renderers can show the conventional "\\ No newline" notice
 * without guessing from the raw text.
 */

export const DIFF_DEFAULT_CONTEXT_LINES = 3;
export const DIFF_MAX_TOTAL_LINES = 6_000;
export const DIFF_MAX_TOTAL_BYTES = 512 * 1024;

export type DiffLineType = 'context' | 'add' | 'del';
export type DiffLineEnding = 'lf' | 'crlf' | 'none';
export type DiffEofMarker = 'old' | 'new' | 'both';

export interface DiffLine {
  type: DiffLineType;
  content: string;
  /** 1-based line number in the old file; absent for inserted lines. */
  oldLine?: number;
  /** 1-based line number in the new file; absent for deleted lines. */
  newLine?: number;
  /** Set when this row is the final unterminated line of one or both files. */
  eofMarker?: DiffEofMarker;
  oldEnding?: DiffLineEnding;
  newEnding?: DiffLineEnding;
}

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export interface LineDiffResult {
  hunks: DiffHunk[];
  algorithm: 'lcs' | 'whole-file' | 'identical';
  degraded: boolean;
  degradedReason?: 'line-cap' | 'byte-cap';
  oldLineCount: number;
  newLineCount: number;
  oldEndsWithNewline: boolean;
  newEndsWithNewline: boolean;
  contextLines: number;
}

export interface LineDiffOptions {
  /** Context rows around each change. Clamped to 0..20; default 3. */
  contextLines?: number;
  /** Combined old+new line cap before whole-file fallback. */
  maxTotalLines?: number;
  /** Combined old+new UTF-8 byte cap before whole-file fallback. */
  maxTotalBytes?: number;
}

type SourceLine = {
  content: string;
  ending: DiffLineEnding;
};

type AlignmentOp = {
  type: DiffLineType;
  line: SourceLine;
};

type SplitLines = {
  lines: SourceLine[];
  endsWithNewline: boolean;
};

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        // Lone surrogate: TextEncoder replacement behavior is three bytes.
        bytes += 3;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 3;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function splitSourceLines(text: string): SplitLines {
  if (text.length === 0) {
    return { lines: [], endsWithNewline: false };
  }
  const lines: SourceLine[] = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) !== 10) {
      continue;
    }
    const crlf = index > start && text.charCodeAt(index - 1) === 13;
    const end = crlf ? index - 1 : index;
    lines.push({
      content: text.slice(start, end),
      ending: crlf ? 'crlf' : 'lf',
    });
    start = index + 1;
  }
  if (start < text.length) {
    lines.push({ content: text.slice(start), ending: 'none' });
  }
  return { lines, endsWithNewline: text.endsWith('\n') };
}

function sameSourceLine(left: SourceLine, right: SourceLine): boolean {
  return left.content === right.content && left.ending === right.ending;
}

/**
 * One dynamic-programming row: for every prefix length of `right`, the LCS
 * length between all of `left` and that prefix. Hirschberg calls this on
 * halves, so memory never materializes the full matrix.
 */
function lcsPrefixLengths(left: readonly SourceLine[], right: readonly SourceLine[]): Uint32Array {
  let previous = new Uint32Array(right.length + 1);
  let current = new Uint32Array(right.length + 1);
  for (let leftIndex = 0; leftIndex < left.length; leftIndex += 1) {
    current[0] = 0;
    for (let rightIndex = 0; rightIndex < right.length; rightIndex += 1) {
      if (sameSourceLine(left[leftIndex]!, right[rightIndex]!)) {
        current[rightIndex + 1] = previous[rightIndex]! + 1;
      } else {
        current[rightIndex + 1] = Math.max(previous[rightIndex + 1]!, current[rightIndex]!);
      }
    }
    const swap = previous;
    previous = current;
    current = swap;
  }
  return previous;
}

function reversed(lines: readonly SourceLine[]): SourceLine[] {
  return [...lines].reverse();
}

function appendAlignment(left: readonly SourceLine[], right: readonly SourceLine[], output: AlignmentOp[]): void {
  if (left.length === 0) {
    for (const line of right) output.push({ type: 'add', line });
    return;
  }
  if (right.length === 0) {
    for (const line of left) output.push({ type: 'del', line });
    return;
  }
  if (left.length === 1) {
    const needle = left[0]!;
    const matchIndex = right.findIndex((line) => sameSourceLine(line, needle));
    if (matchIndex < 0) {
      output.push({ type: 'del', line: needle });
      for (const line of right) output.push({ type: 'add', line });
      return;
    }
    for (let index = 0; index < matchIndex; index += 1) {
      output.push({ type: 'add', line: right[index]! });
    }
    output.push({ type: 'context', line: needle });
    for (let index = matchIndex + 1; index < right.length; index += 1) {
      output.push({ type: 'add', line: right[index]! });
    }
    return;
  }

  const middle = Math.floor(left.length / 2);
  const leftHead = left.slice(0, middle);
  const leftTail = left.slice(middle);
  const leftScores = lcsPrefixLengths(leftHead, right);
  const rightScores = lcsPrefixLengths(reversed(leftTail), reversed(right));

  let split = 0;
  let best = -1;
  for (let index = 0; index <= right.length; index += 1) {
    const score = leftScores[index]! + rightScores[right.length - index]!;
    if (score > best) {
      best = score;
      split = index;
    }
  }

  appendAlignment(leftHead, right.slice(0, split), output);
  appendAlignment(leftTail, right.slice(split), output);
}

/**
 * Hirschberg can legally interleave neighboring inserts and deletes. Unified
 * diffs conventionally show the deletion block first, so normalize every
 * uninterrupted non-context block. This consumes the same old/new sequences;
 * only the presentation order inside a replacement block changes.
 */
function normalizeReplacementBlocks(ops: readonly AlignmentOp[]): AlignmentOp[] {
  const normalized: AlignmentOp[] = [];
  let index = 0;
  while (index < ops.length) {
    const op = ops[index]!;
    if (op.type === 'context') {
      normalized.push(op);
      index += 1;
      continue;
    }
    const deletions: AlignmentOp[] = [];
    const additions: AlignmentOp[] = [];
    while (index < ops.length && ops[index]!.type !== 'context') {
      const current = ops[index]!;
      if (current.type === 'del') deletions.push(current);
      else additions.push(current);
      index += 1;
    }
    normalized.push(...deletions, ...additions);
  }
  return normalized;
}

type NumberedDiffLine = DiffLine & { type: DiffLineType };

function numberAlignment(
  ops: readonly AlignmentOp[],
  oldLineCount: number,
  newLineCount: number,
  oldLines: readonly SourceLine[],
  newLines: readonly SourceLine[],
): NumberedDiffLine[] {
  const numbered: NumberedDiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  const oldFinalIsOpen = oldLineCount > 0 && oldLines[oldLineCount - 1]?.ending === 'none';
  const newFinalIsOpen = newLineCount > 0 && newLines[newLineCount - 1]?.ending === 'none';

  for (const op of ops) {
    let row: NumberedDiffLine;
    if (op.type === 'context') {
      oldLine += 1;
      newLine += 1;
      row = {
        type: 'context',
        content: op.line.content,
        oldLine,
        newLine,
        oldEnding: op.line.ending,
        newEnding: op.line.ending,
      };
    } else if (op.type === 'del') {
      oldLine += 1;
      row = {
        type: 'del',
        content: op.line.content,
        oldLine,
        oldEnding: op.line.ending,
      };
    } else {
      newLine += 1;
      row = {
        type: 'add',
        content: op.line.content,
        newLine,
        newEnding: op.line.ending,
      };
    }

    const touchesOldOpenFinal = oldFinalIsOpen && row.oldLine === oldLineCount;
    const touchesNewOpenFinal = newFinalIsOpen && row.newLine === newLineCount;
    if (touchesOldOpenFinal && touchesNewOpenFinal) {
      row.eofMarker = 'both';
    } else if (touchesOldOpenFinal) {
      row.eofMarker = 'old';
    } else if (touchesNewOpenFinal) {
      row.eofMarker = 'new';
    }
    numbered.push(row);
  }
  return numbered;
}

function countLinesBefore(rows: readonly NumberedDiffLine[], endExclusive: number, side: 'old' | 'new'): number {
  let count = 0;
  for (let index = 0; index < endExclusive; index += 1) {
    const row = rows[index]!;
    if (side === 'old' ? row.oldLine !== undefined : row.newLine !== undefined) {
      count += 1;
    }
  }
  return count;
}

function firstLineInHunk(rows: readonly NumberedDiffLine[], side: 'old' | 'new'): number | undefined {
  for (const row of rows) {
    const value = side === 'old' ? row.oldLine : row.newLine;
    if (value !== undefined) return value;
  }
  return undefined;
}

function hunkStart(
  allRows: readonly NumberedDiffLine[],
  startIndex: number,
  rows: readonly NumberedDiffLine[],
  side: 'old' | 'new',
): number {
  const first = firstLineInHunk(rows, side);
  if (first !== undefined) return first;
  // Unified-diff convention for a pure insertion/deletion with no lines from
  // this side in the hunk: the start is the number of lines already consumed.
  return countLinesBefore(allRows, startIndex, side);
}

function buildHunks(rows: readonly NumberedDiffLine[], contextLines: number): DiffHunk[] {
  const changeIndexes: number[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    if (rows[index]!.type !== 'context') changeIndexes.push(index);
  }
  if (changeIndexes.length === 0) return [];

  const groups: Array<{ firstChange: number; lastChange: number }> = [];
  let firstChange = changeIndexes[0]!;
  let lastChange = firstChange;
  for (let index = 1; index < changeIndexes.length; index += 1) {
    const changeIndex = changeIndexes[index]!;
    const contextGap = changeIndex - lastChange - 1;
    if (contextGap <= contextLines * 2) {
      lastChange = changeIndex;
    } else {
      groups.push({ firstChange, lastChange });
      firstChange = changeIndex;
      lastChange = changeIndex;
    }
  }
  groups.push({ firstChange, lastChange });

  return groups.map((group) => {
    const startIndex = Math.max(0, group.firstChange - contextLines);
    const endIndex = Math.min(rows.length - 1, group.lastChange + contextLines);
    const hunkRows = rows.slice(startIndex, endIndex + 1).map((row) => ({ ...row }));
    const oldCount = hunkRows.filter((row) => row.oldLine !== undefined).length;
    const newCount = hunkRows.filter((row) => row.newLine !== undefined).length;
    return {
      oldStart: hunkStart(rows, startIndex, hunkRows, 'old'),
      oldLines: oldCount,
      newStart: hunkStart(rows, startIndex, hunkRows, 'new'),
      newLines: newCount,
      lines: hunkRows,
    };
  });
}

function normalizedContextLines(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DIFF_DEFAULT_CONTEXT_LINES;
  return Math.max(0, Math.min(20, Math.floor(value)));
}

function wholeFileRows(oldLines: readonly SourceLine[], newLines: readonly SourceLine[]): AlignmentOp[] {
  return [
    ...oldLines.map((line): AlignmentOp => ({ type: 'del', line })),
    ...newLines.map((line): AlignmentOp => ({ type: 'add', line })),
  ];
}

function resultMetadata(
  oldSplit: SplitLines,
  newSplit: SplitLines,
  hunks: DiffHunk[],
  algorithm: LineDiffResult['algorithm'],
  degraded: boolean,
  contextLines: number,
  degradedReason?: LineDiffResult['degradedReason'],
): LineDiffResult {
  return {
    hunks,
    algorithm,
    degraded,
    ...(degradedReason ? { degradedReason } : {}),
    oldLineCount: oldSplit.lines.length,
    newLineCount: newSplit.lines.length,
    oldEndsWithNewline: oldSplit.endsWithNewline,
    newEndsWithNewline: newSplit.endsWithNewline,
    contextLines,
  };
}

/** Compute a line diff. The result is stable and JSON-serializable. */
export function computeLineDiff(oldText: string, newText: string, options: LineDiffOptions = {}): LineDiffResult {
  const contextLines = normalizedContextLines(options.contextLines);
  const maxTotalLines = options.maxTotalLines ?? DIFF_MAX_TOTAL_LINES;
  const maxTotalBytes = options.maxTotalBytes ?? DIFF_MAX_TOTAL_BYTES;
  const oldSplit = splitSourceLines(oldText);
  const newSplit = splitSourceLines(newText);

  if (oldText === newText) {
    return resultMetadata(oldSplit, newSplit, [], 'identical', false, contextLines);
  }

  const totalLines = oldSplit.lines.length + newSplit.lines.length;
  if (totalLines > maxTotalLines) {
    const rows = numberAlignment(
      wholeFileRows(oldSplit.lines, newSplit.lines),
      oldSplit.lines.length,
      newSplit.lines.length,
      oldSplit.lines,
      newSplit.lines,
    );
    return resultMetadata(
      oldSplit,
      newSplit,
      buildHunks(rows, 0),
      'whole-file',
      true,
      contextLines,
      'line-cap',
    );
  }

  const totalBytes = utf8ByteLength(oldText) + utf8ByteLength(newText);
  if (totalBytes > maxTotalBytes) {
    const rows = numberAlignment(
      wholeFileRows(oldSplit.lines, newSplit.lines),
      oldSplit.lines.length,
      newSplit.lines.length,
      oldSplit.lines,
      newSplit.lines,
    );
    return resultMetadata(
      oldSplit,
      newSplit,
      buildHunks(rows, 0),
      'whole-file',
      true,
      contextLines,
      'byte-cap',
    );
  }

  const alignment = normalizeReplacementBlocks((() => {
    const output: AlignmentOp[] = [];
    appendAlignment(oldSplit.lines, newSplit.lines, output);
    return output;
  })());
  const rows = numberAlignment(
    alignment,
    oldSplit.lines.length,
    newSplit.lines.length,
    oldSplit.lines,
    newSplit.lines,
  );
  const hunks = buildHunks(rows, contextLines);
  return resultMetadata(
    oldSplit,
    newSplit,
    hunks,
    hunks.length === 0 ? 'identical' : 'lcs',
    false,
    contextLines,
  );
}

/** Convenience helper for renderers: unified-style hunk header text. */
export function formatHunkHeader(hunk: DiffHunk): string {
  return `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`;
}
