/**
 * Unified-diff understanding for the CLI renderer.
 *
 * The workspace tools emit standard unified diffs (`---`/`+++` headers, `@@`
 * hunks). This module parses them tolerantly into per-file add/remove counts
 * and produces condensed, classified line lists for terminal display. It never
 * throws: malformed input degrades to best-effort counting.
 */

import type { GlyphSet, Style } from "./terminal";
import { padEndToWidth, sanitizeTerminalOutput, truncateToWidth } from "./terminal";

export interface DiffFileStat {
  /** Display path (new path for additions, old path for deletions). */
  path: string;
  added: number;
  removed: number;
  isNew: boolean;
  isDeleted: boolean;
}

export interface DiffSummary {
  files: DiffFileStat[];
  added: number;
  removed: number;
}

export type DiffLineKind = "file" | "hunk" | "add" | "del" | "context" | "meta";

export interface DiffDisplayLine {
  kind: DiffLineKind;
  /** Line text without the leading diff marker for add/del/context lines. */
  text: string;
  /** 1-based line number in the old file (del/context lines). */
  oldLine?: number;
  /** 1-based line number in the new file (add/context lines). */
  newLine?: number;
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/;

/** Parse `@@ -oldStart,oldCount +newStart,newCount @@` into starting line numbers. */
export function parseHunkHeader(line: string): { oldStart: number; newStart: number } | null {
  const match = HUNK_HEADER_RE.exec(line);
  if (!match) return null;
  const oldStart = Number(match[1]);
  const newStart = Number(match[2]);
  if (!Number.isFinite(oldStart) || !Number.isFinite(newStart)) return null;
  return { oldStart, newStart };
}

function stripDiffPath(raw: string): string {
  // Strip quoting, trailing timestamps (separated by a tab) and a//b/ prefixes.
  let path = raw.replace(/\t.*$/, "").trim();
  if (path.startsWith('"') && path.endsWith('"') && path.length >= 2) path = path.slice(1, -1);
  if (path.startsWith("a/") || path.startsWith("b/")) path = path.slice(2);
  return path;
}

function isNoiseMetaLine(line: string): boolean {
  return (
    line.startsWith("diff --git ") ||
    line.startsWith("index ") ||
    line.startsWith("new file mode ") ||
    line.startsWith("deleted file mode ") ||
    line.startsWith("old mode ") ||
    line.startsWith("new mode ") ||
    line.startsWith("similarity index ") ||
    line.startsWith("dissimilarity index ") ||
    line.startsWith("rename from ") ||
    line.startsWith("rename to ")
  );
}

/**
 * Parse a unified diff into per-file statistics. Lines that look like content
 * but appear before any file header are counted into aggregate totals only.
 */
export function parseDiffSummary(diffText: string): DiffSummary {
  const files: DiffFileStat[] = [];
  let current: DiffFileStat | null = null;
  let orphanAdded = 0;
  let orphanRemoved = 0;
  let pendingOldPath: string | null = null;

  const finishCurrent = () => {
    if (current) files.push(current);
    current = null;
  };

  for (const line of diffText.replace(/\r\n/g, "\n").split("\n")) {
    if (line.startsWith("--- ")) {
      // A new file section starts; close any unfinished previous one.
      finishCurrent();
      const oldPath = stripDiffPath(line.slice(4));
      pendingOldPath = oldPath === "/dev/null" ? null : oldPath;
      continue;
    }
    if (line.startsWith("+++ ")) {
      const rawNew = stripDiffPath(line.slice(4));
      const isNew = pendingOldPath === null;
      const isDeleted = rawNew === "/dev/null";
      current = {
        path: isDeleted ? pendingOldPath ?? "unknown" : rawNew,
        added: 0,
        removed: 0,
        isNew,
        isDeleted,
      };
      pendingOldPath = null;
      continue;
    }
    if (isNoiseMetaLine(line)) continue;
    if (line.startsWith("@@")) continue;
    if (line.startsWith("+")) {
      if (current) current.added += 1;
      else orphanAdded += 1;
      continue;
    }
    if (line.startsWith("-")) {
      if (current) current.removed += 1;
      else orphanRemoved += 1;
      continue;
    }
  }
  finishCurrent();

  const added = files.reduce((total, file) => total + file.added, orphanAdded);
  const removed = files.reduce((total, file) => total + file.removed, orphanRemoved);
  return { files, added, removed };
}

/** Inline totals like `+12 -3` or `+12 -3 · 2 files` for multi-file diffs. */
export function formatDiffTotals(summary: DiffSummary, filesFirst = false): string {
  const base = `+${summary.added} -${summary.removed}`;
  if (summary.files.length > 1) {
    return filesFirst ? `${summary.files.length} files · ${base}` : `${base} · ${summary.files.length} files`;
  }
  return base;
}

/** One-line per-file stat: `path +5 -2`, with `(new)`/`(deleted)` markers. */
export function formatDiffFileStat(file: DiffFileStat): string {
  const marker = file.isNew ? " (new)" : file.isDeleted ? " (deleted)" : "";
  const parts: string[] = [];
  if (file.added > 0) parts.push(`+${file.added}`);
  if (file.removed > 0) parts.push(`-${file.removed}`);
  return `${file.path}${marker}${parts.length ? ` ${parts.join(" ")}` : ""}`;
}

/**
 * Convert a unified diff into condensed display lines: noise metadata is
 * dropped, `+++`/`---` header pairs become single file lines (with `(new)` /
 * `(deleted)` markers where applicable), and the remaining lines are
 * classified for coloring. Content is otherwise untouched.
 */
export function condenseDiffLines(diffText: string): DiffDisplayLine[] {
  const out: DiffDisplayLine[] = [];
  let pendingOldPath: string | null = null;
  let oldCursor: number | null = null;
  let newCursor: number | null = null;
  for (const line of diffText.replace(/\r\n/g, "\n").split("\n")) {
    if (line === "" && out.length === 0) continue;
    if (isNoiseMetaLine(line)) continue;
    if (line.startsWith("--- ")) {
      const oldPath = stripDiffPath(line.slice(4));
      pendingOldPath = oldPath === "/dev/null" ? null : oldPath;
      oldCursor = null;
      newCursor = null;
      continue;
    }
    if (line.startsWith("+++ ")) {
      const newPath = stripDiffPath(line.slice(4));
      if (newPath === "/dev/null") {
        out.push({ kind: "file", text: `${pendingOldPath ?? "unknown"} (deleted)` });
      } else if (pendingOldPath === null) {
        out.push({ kind: "file", text: `${newPath} (new)` });
      } else {
        out.push({ kind: "file", text: newPath });
      }
      pendingOldPath = null;
      oldCursor = null;
      newCursor = null;
      continue;
    }
    if (line.startsWith("@@")) {
      const parsed = parseHunkHeader(line);
      if (parsed) {
        oldCursor = parsed.oldStart;
        newCursor = parsed.newStart;
      } else {
        oldCursor = null;
        newCursor = null;
      }
      out.push({ kind: "hunk", text: line });
      continue;
    }
    if (line.startsWith("+")) {
      const entry: DiffDisplayLine = { kind: "add", text: line.slice(1) };
      if (newCursor !== null) entry.newLine = newCursor++;
      out.push(entry);
      continue;
    }
    if (line.startsWith("-")) {
      const entry: DiffDisplayLine = { kind: "del", text: line.slice(1) };
      if (oldCursor !== null) entry.oldLine = oldCursor++;
      out.push(entry);
      continue;
    }
    if (line.startsWith("\\")) {
      out.push({ kind: "meta", text: line });
      continue;
    }
    if (line.startsWith(" ")) {
      const entry: DiffDisplayLine = { kind: "context", text: line.slice(1) };
      if (oldCursor !== null) entry.oldLine = oldCursor++;
      if (newCursor !== null) entry.newLine = newCursor++;
      out.push(entry);
      continue;
    }
    if (line === "") {
      // A trailing empty line is an artifact of split(); interior empty lines
      // within hunks carry a leading space and never reach this branch.
      continue;
    }
    out.push({ kind: "meta", text: line });
  }
  // Drop trailing lines that carry no information.
  while (out.length && out[out.length - 1]!.kind === "meta" && !out[out.length - 1]!.text.trim()) out.pop();
  return out;
}

export interface RenderUnifiedDiffOptions {
  width: number;
  style: Style;
  glyphs: GlyphSet;
  maxLines?: number;
  indent?: string;
  /** Display aligned old/new line number columns when hunk headers are present (default true). */
  showLineNumbers?: boolean;
}

export interface RenderedUnifiedDiff {
  lines: string[];
  summary: DiffSummary;
  totalLines: number;
  hiddenLines: number;
  truncated: boolean;
}

/**
 * Render a unified diff into width-fitted, optionally ANSI-styled lines with
 * aligned old/new line numbers and soft background tints in 256/truecolor mode.
 */
export function renderUnifiedDiff(diffText: string, options: RenderUnifiedDiffOptions): RenderedUnifiedDiff {
  const indent = options.indent ?? "";
  const maxLines = Math.max(1, options.maxLines ?? 160);
  const usable = Math.max(1, options.width - indent.length);
  const summary = parseDiffSummary(diffText);
  const condensed = condenseDiffLines(diffText);
  const shown = condensed.slice(0, maxLines);
  const lines: string[] = [];

  let maxLineNum = 0;
  for (const entry of shown) {
    if (entry.oldLine !== undefined && entry.oldLine > maxLineNum) maxLineNum = entry.oldLine;
    if (entry.newLine !== undefined && entry.newLine > maxLineNum) maxLineNum = entry.newLine;
  }
  const numWidth = maxLineNum > 0 ? Math.min(6, Math.max(2, String(maxLineNum).length)) : 0;
  const showNums = options.showLineNumbers !== false && numWidth > 0 && usable >= numWidth * 2 + 10;
  const useBgTint = options.style.level === "256" || options.style.level === "truecolor";

  const formatGutter = (oldLine?: number, newLine?: number): string => {
    if (!showNums) return "";
    const oldStr = oldLine !== undefined ? String(oldLine).padStart(numWidth) : " ".repeat(numWidth);
    const newStr = newLine !== undefined ? String(newLine).padStart(numWidth) : " ".repeat(numWidth);
    return options.style.dim(`${oldStr} ${newStr} `);
  };

  for (const entry of shown) {
    const text = sanitizeTerminalOutput(entry.text);
    const gutter = formatGutter(entry.oldLine, entry.newLine);
    let rendered: string;
    switch (entry.kind) {
      case "file":
        rendered = options.style.bold(options.style.brand(text));
        break;
      case "hunk":
        rendered = options.style.dim(text);
        break;
      case "add": {
        const inner = truncateToWidth(`${gutter}${options.style.diffAdd(`+${text}`)}`, usable, options.glyphs.ellipsis);
        rendered = useBgTint ? options.style.bgDiffAdd(padEndToWidth(inner, usable)) : inner;
        break;
      }
      case "del": {
        const inner = truncateToWidth(`${gutter}${options.style.diffDel(`-${text}`)}`, usable, options.glyphs.ellipsis);
        rendered = useBgTint ? options.style.bgDiffDel(padEndToWidth(inner, usable)) : inner;
        break;
      }
      case "context":
        rendered = `${gutter} ${text}`;
        break;
      default:
        rendered = options.style.dim(text);
        break;
    }
    if (entry.kind === "add" || entry.kind === "del") {
      lines.push(`${indent}${rendered}`);
    } else {
      lines.push(`${indent}${truncateToWidth(rendered, usable, options.glyphs.ellipsis)}`);
    }
  }
  const hiddenLines = Math.max(0, condensed.length - shown.length);
  return {
    lines,
    summary,
    totalLines: condensed.length,
    hiddenLines,
    truncated: hiddenLines > 0,
  };
}
