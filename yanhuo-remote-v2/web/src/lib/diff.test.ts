import { describe, expect, it } from 'vitest';
import {
  DIFF_MAX_TOTAL_BYTES,
  DIFF_MAX_TOTAL_LINES,
  computeLineDiff,
  formatHunkHeader,
} from './diff';

function flatten(result: ReturnType<typeof computeLineDiff>) {
  return result.hunks.flatMap((hunk) => hunk.lines);
}

function rowSummary(result: ReturnType<typeof computeLineDiff>) {
  return flatten(result).map((line) => `${line.type}:${line.content}:${line.oldLine ?? ''}:${line.newLine ?? ''}`);
}

function bruteLcsLength(left: string[], right: string[]): number {
  let previous = new Array<number>(right.length + 1).fill(0);
  let current = new Array<number>(right.length + 1).fill(0);
  for (let leftIndex = 0; leftIndex < left.length; leftIndex += 1) {
    current[0] = 0;
    for (let rightIndex = 0; rightIndex < right.length; rightIndex += 1) {
      current[rightIndex + 1] = left[leftIndex] === right[rightIndex]
        ? previous[rightIndex]! + 1
        : Math.max(previous[rightIndex + 1]!, current[rightIndex]!);
    }
    [previous, current] = [current, previous];
  }
  return previous[right.length]!;
}

function splitPlain(text: string): string[] {
  if (!text) return [];
  const rows = text.split('\n');
  if (rows.at(-1) === '') rows.pop();
  return rows;
}

describe('computeLineDiff', () => {
  it('returns no hunks for identical input, including empty files', () => {
    const empty = computeLineDiff('', '');
    expect(empty.algorithm).toBe('identical');
    expect(empty.hunks).toEqual([]);
    expect(empty.oldLineCount).toBe(0);
    expect(empty.newLineCount).toBe(0);

    const same = computeLineDiff('a\nb\n', 'a\nb\n');
    expect(same.algorithm).toBe('identical');
    expect(same.hunks).toEqual([]);
  });

  it('diffs an insertion with correct 1-based line numbers and context', () => {
    const result = computeLineDiff('one\nthree\n', 'one\ntwo\nthree\n');
    expect(result.algorithm).toBe('lcs');
    expect(result.hunks).toHaveLength(1);
    expect(result.hunks[0]).toMatchObject({ oldStart: 1, oldLines: 2, newStart: 1, newLines: 3 });
    expect(rowSummary(result)).toEqual([
      'context:one:1:1',
      'add:two::2',
      'context:three:2:3',
    ]);
  });

  it('diffs a deletion and uses unified pure-deletion hunk coordinates', () => {
    const result = computeLineDiff('one\ntwo\nthree\n', 'one\nthree\n', { contextLines: 0 });
    expect(result.hunks).toHaveLength(1);
    expect(result.hunks[0]).toMatchObject({ oldStart: 2, oldLines: 1, newStart: 1, newLines: 0 });
    expect(rowSummary(result)).toEqual(['del:two:2:']);
  });

  it('uses pure-insertion coordinates at the start and end of a file', () => {
    const start = computeLineDiff('b\n', 'a\nb\n', { contextLines: 0 });
    expect(start.hunks[0]).toMatchObject({ oldStart: 0, oldLines: 0, newStart: 1, newLines: 1 });
    expect(rowSummary(start)).toEqual(['add:a::1']);

    const end = computeLineDiff('a\n', 'a\nb\n', { contextLines: 0 });
    expect(end.hunks[0]).toMatchObject({ oldStart: 1, oldLines: 0, newStart: 2, newLines: 1 });
    expect(rowSummary(end)).toEqual(['add:b::2']);
  });

  it('orders replacements as deletions followed by additions', () => {
    const result = computeLineDiff('before\nold value\nafter\n', 'before\nnew value\nafter\n');
    expect(rowSummary(result)).toEqual([
      'context:before:1:1',
      'del:old value:2:',
      'add:new value::2',
      'context:after:3:3',
    ]);
  });

  it('splits distant changes into separate stable hunks', () => {
    const oldText = Array.from({ length: 20 }, (_, index) => `line-${index + 1}`).join('\n') + '\n';
    const newText = oldText.replace('line-2', 'changed-2').replace('line-19', 'changed-19');
    const result = computeLineDiff(oldText, newText);
    expect(result.hunks).toHaveLength(2);
    expect(result.hunks[0]?.lines.some((line) => line.content === 'changed-2')).toBe(true);
    expect(result.hunks[1]?.lines.some((line) => line.content === 'changed-19')).toBe(true);
    expect(result.hunks[0]?.lines.some((line) => line.content === 'line-10')).toBe(false);
  });

  it('merges nearby changes when the unchanged gap fits the context window', () => {
    const result = computeLineDiff('a\nb\nc\nd\ne\n', 'A\nb\nc\nd\nE\n', { contextLines: 3 });
    expect(result.hunks).toHaveLength(1);
    expect(rowSummary(result)).toEqual([
      'del:a:1:',
      'add:A::1',
      'context:b:2:2',
      'context:c:3:3',
      'context:d:4:4',
      'del:e:5:',
      'add:E::5',
    ]);
  });

  it('handles whole-file addition and deletion honestly', () => {
    const added = computeLineDiff('', 'alpha\nbeta\n');
    expect(added.hunks).toHaveLength(1);
    expect(rowSummary(added)).toEqual(['add:alpha::1', 'add:beta::2']);
    expect(added.hunks[0]).toMatchObject({ oldStart: 0, oldLines: 0, newStart: 1, newLines: 2 });

    const deleted = computeLineDiff('alpha\nbeta\n', '');
    expect(deleted.hunks).toHaveLength(1);
    expect(rowSummary(deleted)).toEqual(['del:alpha:1:', 'del:beta:2:']);
    expect(deleted.hunks[0]).toMatchObject({ oldStart: 1, oldLines: 2, newStart: 0, newLines: 0 });
  });

  it('treats a missing final newline as a real change and marks the affected rows', () => {
    const result = computeLineDiff('same', 'same\n');
    expect(result.hunks).toHaveLength(1);
    expect(rowSummary(result)).toEqual(['del:same:1:', 'add:same::1']);
    const rows = flatten(result);
    expect(rows[0]?.eofMarker).toBe('old');
    expect(rows[0]?.oldEnding).toBe('none');
    expect(rows[1]?.newEnding).toBe('lf');
    expect(rows[1]?.eofMarker).toBeUndefined();
    expect(result.oldEndsWithNewline).toBe(false);
    expect(result.newEndsWithNewline).toBe(true);
  });

  it('marks both sides when neighboring changes include an unterminated final line', () => {
    const result = computeLineDiff('head\nold-tail', 'head\nnew-tail');
    const rows = flatten(result);
    expect(rows.find((line) => line.type === 'del' && line.content === 'old-tail')?.eofMarker).toBe('old');
    expect(rows.find((line) => line.type === 'add' && line.content === 'new-tail')?.eofMarker).toBe('new');
  });

  it('distinguishes LF and CRLF line endings instead of hiding the change', () => {
    const result = computeLineDiff('a\nb\n', 'a\r\nb\r\n');
    expect(result.hunks.length).toBeGreaterThan(0);
    const rows = flatten(result);
    expect(rows.some((line) => line.oldEnding === 'lf')).toBe(true);
    expect(rows.some((line) => line.newEnding === 'crlf')).toBe(true);
  });

  it('handles unicode, emoji, zero-width joiners and combining sequences as line text', () => {
    const result = computeLineDiff('你好\n👨‍👩‍👧‍👦\ne\u0301\n', '你好\n🙂\ne\u0301\n');
    expect(rowSummary(result)).toEqual([
      'context:你好:1:1',
      'del:👨‍👩‍👧‍👦:2:',
      'add:🙂::2',
      'context:e\u0301:3:3',
    ]);
  });

  it('respects zero context lines', () => {
    const result = computeLineDiff('a\nb\nc\n', 'a\nB\nc\n', { contextLines: 0 });
    expect(rowSummary(result)).toEqual(['del:b:2:', 'add:B::2']);
  });

  it('degrades past the line cap to a complete whole-file replace alignment', () => {
    const oldText = Array.from({ length: 8 }, (_, index) => `same-${index}`).join('\n');
    const newText = `${oldText}\nextra`;
    const result = computeLineDiff(oldText, newText, { maxTotalLines: 8 });
    expect(result.algorithm).toBe('whole-file');
    expect(result.degraded).toBe(true);
    expect(result.degradedReason).toBe('line-cap');
    const rows = flatten(result);
    expect(rows.filter((line) => line.type === 'del')).toHaveLength(8);
    expect(rows.filter((line) => line.type === 'add')).toHaveLength(9);
    expect(rows.some((line) => line.type === 'context')).toBe(false);
  });

  it('degrades past the UTF-8 byte cap using actual unicode byte length', () => {
    const result = computeLineDiff('你好', '你好x', { maxTotalBytes: 8 });
    expect(result.algorithm).toBe('whole-file');
    expect(result.degradedReason).toBe('byte-cap');
  });

  it('exposes honest default caps', () => {
    expect(DIFF_MAX_TOTAL_LINES).toBeGreaterThan(0);
    expect(DIFF_MAX_TOTAL_BYTES).toBeGreaterThan(0);
  });

  it('formats unified-style hunk headers', () => {
    const result = computeLineDiff('a\n', 'a\nb\n');
    expect(formatHunkHeader(result.hunks[0]!)).toMatch(/^@@ -\d+,\d+ \+\d+,\d+ @@$/);
  });

  it('matches brute-force LCS lengths on randomized small inputs', () => {
    let seed = 123456789;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const alphabet = ['a', 'b', 'c', '汉', '🙂'];

    for (let round = 0; round < 120; round += 1) {
      const left = Array.from({ length: Math.floor(random() * 9) }, () => alphabet[Math.floor(random() * alphabet.length)]!);
      const right = Array.from({ length: Math.floor(random() * 9) }, () => alphabet[Math.floor(random() * alphabet.length)]!);
      const oldText = left.length ? `${left.join('\n')}\n` : '';
      const newText = right.length ? `${right.join('\n')}\n` : '';
      const result = computeLineDiff(oldText, newText, { contextLines: 0 });
      const rows = flatten(result);
      const deletions = rows.filter((line) => line.type === 'del').length;
      const additions = rows.filter((line) => line.type === 'add').length;
      const lcsFromLeft = left.length - deletions;
      const lcsFromRight = right.length - additions;
      expect(lcsFromLeft).toBe(lcsFromRight);
      expect(lcsFromLeft).toBe(bruteLcsLength(left, right));
      expect(splitPlain(oldText).length).toBe(left.length);
      expect(splitPlain(newText).length).toBe(right.length);
    }
  });

  it('keeps hunk row numbers monotonic within each side', () => {
    const oldText = Array.from({ length: 30 }, (_, index) => `o${index}`).join('\n');
    const newText = oldText.replace('o3', 'n3').replace('o10', 'n10').replace('o28', 'n28');
    const result = computeLineDiff(oldText, newText);
    for (const hunk of result.hunks) {
      let oldPrevious = 0;
      let newPrevious = 0;
      for (const line of hunk.lines) {
        if (line.oldLine !== undefined) {
          expect(line.oldLine).toBeGreaterThan(oldPrevious);
          oldPrevious = line.oldLine;
        }
        if (line.newLine !== undefined) {
          expect(line.newLine).toBeGreaterThan(newPrevious);
          newPrevious = line.newLine;
        }
      }
    }
  });
});
