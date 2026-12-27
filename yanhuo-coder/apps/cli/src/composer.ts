/**
 * Modern zero-dependency multi-line terminal Composer for TTY interactive mode.
 *
 * Features:
 *  - Bracketed Paste (`\x1b[?2004h` / `\x1b[?2004l`) so pasting multi-line code
 *    or logs never accidentally submits line-by-line; pastes over 6 lines
 *    collapse to a compact `[已粘贴 N 行]` placeholder until submission.
 *  - Enter submits (trailing `\` inserts a newline for legacy compatibility),
 *    Ctrl+J and Alt+Enter insert newlines.
 *  - Full-width CJK-aware cursor tracking, wrapping, Backspace/Delete,
 *    Arrow keys, Home/End, Ctrl+A/E/U/W/K, and input history navigation.
 *  - Inline candidate filtering for `/` commands and `@` workspace files
 *    (Tab inserts candidate at cursor; bare `/` or `@` + Enter opens full Picker).
 *  - Guaranteed restoration of Bracketed Paste (`\x1b[?2004l`), cursor
 *    visibility (`\x1b[?25h`), and raw mode on exit, Ctrl+C, Ctrl+D, EOF, or error.
 */

import { StringDecoder } from "node:string_decoder";
import type { ConsolePrompter, ConsoleQuestionResult } from "./io";
import {
  createStyle,
  detectTerminalCapabilities,
  glyphsFor,
  sanitizeTerminalOutput,
  stringWidth,
  truncateToWidth,
  type TerminalCapabilities,
} from "./render/terminal";
import { charWidth } from "./render/terminal";

const BRACKETED_PASTE_ENABLE = "\x1b[?2004h";
const BRACKETED_PASTE_DISABLE = "\x1b[?2004l";
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const PASTE_COLLAPSE_THRESHOLD = 6;
const MAX_PASTE_BYTES = 2 * 1024 * 1024;
const MAX_CANDIDATES = 6;

export interface InlineCandidate {
  /** Text to replace `[trigger.start, trigger.end)` in the input buffer. */
  insertText: string;
  label: string;
  detail?: string;
}

export interface InlineTrigger {
  kind: "slash" | "file";
  query: string;
  start: number;
  end: number;
}

export interface ComposerOptions {
  /** Optional status bar line displayed directly above the composer top rule. */
  statusBar?: string;
  /** Optional short prompt prefix on line 1 (defaults to `❯ ` or `> `). */
  promptPrefix?: string;
  /** Input history ordered newest-first (index 0 is most recent). */
  history?: readonly string[];
  /** Provide inline completion candidates for `/` or `@` triggers. */
  completeTrigger?: (trigger: InlineTrigger) => InlineCandidate[];
  /** Terminal capabilities override (used by tests and theme switching). */
  capabilities?: TerminalCapabilities;
  /** Escape disambiguation timeout in ms (default 35). */
  escapeTimeoutMs?: number;
  /** Optional line threshold for collapsing pasted blocks (default 6). */
  pasteCollapseThreshold?: number;
}

interface PasteBlock {
  placeholder: string;
  content: string;
  lineCount: number;
}

interface WritableLike {
  write(text: string): unknown;
}

type ComposerKey =
  | { type: "char"; text: string }
  | { type: "paste"; text: string }
  | { type: "enter" }
  | { type: "newline" }
  | { type: "tab" }
  | { type: "up" }
  | { type: "down" }
  | { type: "left" }
  | { type: "right" }
  | { type: "home" }
  | { type: "end" }
  | { type: "backspace" }
  | { type: "delete" }
  | { type: "kill_to_start" }
  | { type: "kill_to_end" }
  | { type: "kill_word" }
  | { type: "escape" }
  | { type: "ctrl_c" }
  | { type: "ctrl_d" };

interface VisualLine {
  text: string;
  startIdx: number;
  endIdx: number;
  isFirstOfLogical: boolean;
}

function prevCodePointIndex(text: string, index: number): number {
  if (index <= 0) return 0;
  const i = Math.min(index, text.length);
  if (i >= 2) {
    const low = text.charCodeAt(i - 1);
    const high = text.charCodeAt(i - 2);
    if (low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff) {
      return i - 2;
    }
  }
  return i - 1;
}

function nextCodePointIndex(text: string, index: number): number {
  if (index >= text.length) return text.length;
  const cp = text.codePointAt(index)!;
  return index + (cp > 0xffff ? 2 : 1);
}

function logicalLineBounds(text: string, cursor: number): { start: number; end: number } {
  const safeCursor = Math.max(0, Math.min(cursor, text.length));
  const prevNl = text.lastIndexOf("\n", Math.max(0, safeCursor - 1));
  const start = safeCursor > 0 && prevNl >= 0 ? prevNl + 1 : 0;
  const nextNl = text.indexOf("\n", safeCursor);
  const end = nextNl >= 0 ? nextNl : text.length;
  return { start, end };
}

/**
 * Wrap a single logical line into visual rows for exact cursor placement,
 * respecting CJK double-width characters and never splitting surrogate pairs.
 */
export function wrapLogicalLineForComposer(
  line: string,
  logicalStart: number,
  maxWidth: number,
): VisualLine[] {
  const width = Math.max(4, maxWidth);
  if (!line.length) {
    return [{ text: "", startIdx: logicalStart, endIdx: logicalStart, isFirstOfLogical: true }];
  }
  const rows: VisualLine[] = [];
  let rowStart = 0;
  let rowWidth = 0;
  let i = 0;
  while (i < line.length) {
    const cp = line.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const chWidth = charWidth(cp);
    if (rowWidth > 0 && rowWidth + chWidth > width) {
      rows.push({
        text: line.slice(rowStart, i),
        startIdx: logicalStart + rowStart,
        endIdx: logicalStart + i,
        isFirstOfLogical: rows.length === 0,
      });
      rowStart = i;
      rowWidth = 0;
    }
    rowWidth += chWidth;
    i += step;
  }
  rows.push({
    text: line.slice(rowStart),
    startIdx: logicalStart + rowStart,
    endIdx: logicalStart + line.length,
    isFirstOfLogical: rows.length === 0,
  });
  return rows;
}

function buildVisualLayout(
  buffer: string,
  cursor: number,
  firstContentWidth: number,
  restContentWidth: number,
): { rows: VisualLine[]; cursorRow: number; cursorColInText: number } {
  const rows: VisualLine[] = [];
  const logicalLines = buffer.split("\n");
  let offset = 0;
  for (let l = 0; l < logicalLines.length; l++) {
    const line = logicalLines[l]!;
    const maxW = l === 0 ? firstContentWidth : restContentWidth;
    const wrapped = wrapLogicalLineForComposer(line, offset, maxW);
    for (const row of wrapped) rows.push(row);
    offset += line.length + 1; // +1 for "\n"
  }
  if (!rows.length) {
    rows.push({ text: "", startIdx: 0, endIdx: 0, isFirstOfLogical: true });
  }
  const safeCursor = Math.max(0, Math.min(cursor, buffer.length));
  let cursorRow = rows.length - 1;
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r]!;
    if (safeCursor >= row.startIdx && safeCursor <= row.endIdx) {
      // If cursor sits right at a soft wrap boundary, prefer the start of the next visual row
      // when that next row is a continuation of the same logical line.
      const next = rows[r + 1];
      if (safeCursor === row.endIdx && next && next.startIdx === safeCursor) {
        cursorRow = r + 1;
      } else {
        cursorRow = r;
      }
      break;
    }
  }
  const activeRow = rows[cursorRow]!;
  const beforeCursor = buffer.slice(activeRow.startIdx, safeCursor);
  return {
    rows,
    cursorRow,
    cursorColInText: stringWidth(beforeCursor),
  };
}

/**
 * Detect whether the cursor is currently inside a `/` command or `@` file trigger.
 */
export function detectInlineTrigger(buffer: string, cursor: number): InlineTrigger | null {
  const safeCursor = Math.max(0, Math.min(cursor, buffer.length));
  const before = buffer.slice(0, safeCursor);

  if (before.startsWith("/") && !/\s/.test(before)) {
    return {
      kind: "slash",
      query: before.slice(1),
      start: 0,
      end: safeCursor,
    };
  }

  // Quoted @ reference: @"partial path
  const quoted = /(?:^|[\s([{"'（【「，、：:])(@"([^"\n]*))$/.exec(before);
  if (quoted && quoted[1] !== undefined) {
    const token = quoted[1];
    return {
      kind: "file",
      query: quoted[2] ?? "",
      start: safeCursor - token.length,
      end: safeCursor,
    };
  }

  // Unquoted @ reference (optionally with backslash-escaped spaces)
  const plain = /(?:^|[\s([{"'（【「，、：:])(@((?:\\ |[^\s@"'`\n])*))$/.exec(before);
  if (plain && plain[1] !== undefined) {
    const token = plain[1];
    const query = (plain[2] ?? "").replace(/\\ /g, " ");
    return {
      kind: "file",
      query,
      start: safeCursor - token.length,
      end: safeCursor,
    };
  }

  return null;
}

/** Format a submitted user prompt as a crisp block with a left prompt indicator. */
export function formatSubmittedPrompt(
  text: string,
  capabilities: TerminalCapabilities,
): string {
  const style = createStyle(capabilities.color, capabilities.theme ?? "dark");
  const glyphs = glyphsFor(capabilities.unicode);
  const promptMark = style.brand(glyphs.prompt);
  const lines = sanitizeTerminalOutput(text).replace(/\r\n/g, "\n").split("\n");
  const width = Math.max(12, capabilities.width);
  const indent = "  ";
  const maxContentWidth = Math.max(4, width - 2);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const prefix = i === 0 ? `${promptMark} ` : indent;
    const raw = lines[i]!;
    const styledLine = i === 0 ? style.bold(raw) : raw;
    if (stringWidth(raw) <= maxContentWidth) {
      out.push(`${prefix}${styledLine}`);
    } else {
      out.push(`${prefix}${truncateToWidth(styledLine, maxContentWidth, glyphs.ellipsis)}`);
    }
  }
  return out.join("\n");
}

function normalizePastedText(raw: string): string {
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  let out = "";
  for (const ch of normalized) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === "\n" || ch === "\t") out += ch;
    else if (code < 0x20 || (code >= 0x7f && code < 0xa0)) continue;
    else out += ch;
  }
  return out.replace(/\t/g, "  ");
}

/**
 * Stateful parser for raw terminal input with Bracketed Paste support, split
 * UTF-8 decoding, and Esc / CSI / Alt+Enter disambiguation.
 */
export class ComposerKeyParser {
  private readonly decoder = new StringDecoder("utf8");
  private pending = "";
  private inPaste = false;
  private pasteBuffer = "";
  private escapeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly onKey: (key: ComposerKey) => void,
    private readonly escapeTimeoutMs = 35,
  ) {}

  feed(chunk: Buffer | string): void {
    this.clearEscapeTimer();
    const text = typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    if (!text) return;
    this.pending += text;
    this.drain(false);
  }

  flush(): void {
    this.clearEscapeTimer();
    const tail = this.decoder.end();
    if (tail) this.pending += tail;
    if (this.inPaste) {
      const content = this.pasteBuffer;
      this.pasteBuffer = "";
      this.inPaste = false;
      if (content) this.onKey({ type: "paste", text: content });
    }
    if (this.pending === "\x1b") {
      this.pending = "";
      this.onKey({ type: "escape" });
      return;
    }
    this.drain(true);
  }

  dispose(): void {
    this.clearEscapeTimer();
    this.pending = "";
    this.pasteBuffer = "";
    this.inPaste = false;
  }

  private clearEscapeTimer(): void {
    if (this.escapeTimer) {
      clearTimeout(this.escapeTimer);
      this.escapeTimer = null;
    }
  }

  private drain(final: boolean): void {
    while (this.pending.length > 0) {
      if (this.inPaste) {
        const endIdx = this.pending.indexOf(PASTE_END);
        if (endIdx >= 0) {
          if (this.pasteBuffer.length < MAX_PASTE_BYTES) {
            this.pasteBuffer += this.pending.slice(0, endIdx).slice(0, MAX_PASTE_BYTES - this.pasteBuffer.length);
          }
          this.pending = this.pending.slice(endIdx + PASTE_END.length);
          const pasted = this.pasteBuffer;
          this.pasteBuffer = "";
          this.inPaste = false;
          this.onKey({ type: "paste", text: pasted });
          continue;
        }
        // Hold back a potential partial PASTE_END prefix at the tail of pending.
        const keepTail = this.partialPrefixLength(this.pending, PASTE_END);
        if (!final && keepTail > 0) {
          const safe = this.pending.slice(0, this.pending.length - keepTail);
          if (this.pasteBuffer.length < MAX_PASTE_BYTES) {
            this.pasteBuffer += safe.slice(0, MAX_PASTE_BYTES - this.pasteBuffer.length);
          }
          this.pending = this.pending.slice(this.pending.length - keepTail);
          return;
        }
        if (this.pasteBuffer.length < MAX_PASTE_BYTES) {
          this.pasteBuffer += this.pending.slice(0, MAX_PASTE_BYTES - this.pasteBuffer.length);
        }
        this.pending = "";
        return;
      }

      const ch = this.pending[0]!;
      const code = ch.charCodeAt(0);

      if (ch === "\x1b") {
        if (this.pending.length === 1) {
          if (final) {
            this.pending = "";
            this.onKey({ type: "escape" });
          } else {
            this.escapeTimer = setTimeout(() => {
              this.escapeTimer = null;
              if (this.pending === "\x1b") {
                this.pending = "";
                this.onKey({ type: "escape" });
              }
            }, this.escapeTimeoutMs);
            this.escapeTimer.unref?.();
          }
          return;
        }

        const next = this.pending[1]!;
        // Alt+Enter inserts a newline
        if (next === "\r" || next === "\n") {
          this.pending = this.pending.startsWith("\x1b\r\n") ? this.pending.slice(3) : this.pending.slice(2);
          this.onKey({ type: "newline" });
          continue;
        }
        // Repeated ESC -> emit single escape and continue
        if (next === "\x1b") {
          this.pending = this.pending.slice(1);
          this.onKey({ type: "escape" });
          continue;
        }
        // Bracketed paste start marker
        if (this.pending.startsWith(PASTE_START)) {
          this.pending = this.pending.slice(PASTE_START.length);
          this.inPaste = true;
          this.pasteBuffer = "";
          continue;
        }
        if (!final && PASTE_START.startsWith(this.pending)) {
          return;
        }
        if (next === "[" || next === "O") {
          const match = /^\x1b(?:\[[0-9;?]*[ -/]*[@-~]|O[A-Za-z])/.exec(this.pending);
          if (!match) {
            if (!final && this.pending.length < 16) return;
            this.pending = this.pending.slice(1);
            continue;
          }
          const seq = match[0];
          this.pending = this.pending.slice(seq.length);
          this.dispatchEscape(seq);
          continue;
        }
        // Unknown Alt+<key> sequence: drop cleanly.
        this.pending = this.pending.slice(2);
        continue;
      }

      if (ch === "\x03") {
        this.pending = this.pending.slice(1);
        this.onKey({ type: "ctrl_c" });
        continue;
      }
      if (ch === "\x04") {
        this.pending = this.pending.slice(1);
        this.onKey({ type: "ctrl_d" });
        continue;
      }
      if (ch === "\r") {
        this.pending = this.pending.startsWith("\r\n") ? this.pending.slice(2) : this.pending.slice(1);
        this.onKey({ type: "enter" });
        continue;
      }
      if (ch === "\n") {
        // Ctrl+J sends LF (0x0a) in raw mode -> insert newline.
        this.pending = this.pending.slice(1);
        this.onKey({ type: "newline" });
        continue;
      }
      if (ch === "\t") {
        this.pending = this.pending.slice(1);
        this.onKey({ type: "tab" });
        continue;
      }
      if (ch === "\x7f" || ch === "\x08") {
        this.pending = this.pending.slice(1);
        this.onKey({ type: "backspace" });
        continue;
      }
      if (ch === "\x01") {
        this.pending = this.pending.slice(1);
        this.onKey({ type: "home" });
        continue;
      }
      if (ch === "\x05") {
        this.pending = this.pending.slice(1);
        this.onKey({ type: "end" });
        continue;
      }
      if (ch === "\x0b") {
        this.pending = this.pending.slice(1);
        this.onKey({ type: "kill_to_end" });
        continue;
      }
      if (ch === "\x15") {
        this.pending = this.pending.slice(1);
        this.onKey({ type: "kill_to_start" });
        continue;
      }
      if (ch === "\x17") {
        this.pending = this.pending.slice(1);
        this.onKey({ type: "kill_word" });
        continue;
      }
      if (ch === "\x10") {
        this.pending = this.pending.slice(1);
        this.onKey({ type: "up" });
        continue;
      }
      if (ch === "\x0e") {
        this.pending = this.pending.slice(1);
        this.onKey({ type: "down" });
        continue;
      }
      if (code < 0x20) {
        this.pending = this.pending.slice(1);
        continue;
      }

      const cp = this.pending.codePointAt(0)!;
      const len = cp > 0xffff ? 2 : 1;
      const glyph = this.pending.slice(0, len);
      this.pending = this.pending.slice(len);
      this.onKey({ type: "char", text: glyph });
    }
  }

  private partialPrefixLength(text: string, marker: string): number {
    const maxCheck = Math.min(text.length, marker.length - 1);
    for (let len = maxCheck; len >= 1; len--) {
      if (text.endsWith(marker.slice(0, len))) return len;
    }
    return 0;
  }

  private dispatchEscape(seq: string): void {
    switch (seq) {
      case "\x1b[A":
      case "\x1bOA":
        this.onKey({ type: "up" });
        break;
      case "\x1b[B":
      case "\x1bOB":
        this.onKey({ type: "down" });
        break;
      case "\x1b[C":
      case "\x1bOC":
        this.onKey({ type: "right" });
        break;
      case "\x1b[D":
      case "\x1bOD":
        this.onKey({ type: "left" });
        break;
      case "\x1b[H":
      case "\x1bOH":
      case "\x1b[1~":
      case "\x1b[7~":
        this.onKey({ type: "home" });
        break;
      case "\x1b[F":
      case "\x1bOF":
      case "\x1b[4~":
      case "\x1b[8~":
        this.onKey({ type: "end" });
        break;
      case "\x1b[3~":
        this.onKey({ type: "delete" });
        break;
      default:
        // Kitty/xterm modified Enter (CSI 13;2u / CSI 13;3u / CSI 27;2;13~) -> newline
        if (/^\x1b\[(?:13;[23]u|27;[23];13~)$/.test(seq)) {
          this.onKey({ type: "newline" });
        }
        break;
    }
  }
}

export function runComposerSession(
  input: NodeJS.ReadableStream,
  output: WritableLike,
  options: ComposerOptions = {},
  closeSignal?: AbortSignal,
): Promise<ConsoleQuestionResult> {
  const getCapabilities = (): TerminalCapabilities => {
    if (options.capabilities) return options.capabilities;
    return detectTerminalCapabilities(
      output as unknown as { isTTY?: boolean; columns?: number; write(text: string): unknown },
      process.env,
    );
  };

  const collapseThreshold = Math.max(2, options.pasteCollapseThreshold ?? PASTE_COLLAPSE_THRESHOLD);
  const history = options.history ? [...options.history] : [];
  let historyIndex = -1;
  let draftBeforeHistory = "";

  let buffer = "";
  let cursor = 0;
  const pastes: PasteBlock[] = [];
  let pasteSeq = 0;

  let trigger: InlineTrigger | null = null;
  let candidates: InlineCandidate[] = [];
  let selectedCandidate = 0;
  let dismissedTriggerKey = "";

  let renderedLines = 0;
  let prevCursorRow = 0;

  const expandPastes = (text: string): string => {
    let out = text;
    for (const block of pastes) {
      if (out.includes(block.placeholder)) {
        out = out.replace(block.placeholder, () => block.content);
      }
    }
    return out;
  };

  const findPasteEndingAt = (pos: number): PasteBlock | null => {
    for (const block of pastes) {
      const idx = buffer.indexOf(block.placeholder);
      if (idx >= 0 && pos > idx && pos <= idx + block.placeholder.length) {
        return block;
      }
    }
    return null;
  };

  const findPasteStartingAt = (pos: number): PasteBlock | null => {
    for (const block of pastes) {
      const idx = buffer.indexOf(block.placeholder);
      if (idx >= 0 && pos >= idx && pos < idx + block.placeholder.length) {
        return block;
      }
    }
    return null;
  };

  const removePasteBlock = (block: PasteBlock): void => {
    const idx = buffer.indexOf(block.placeholder);
    if (idx < 0) return;
    buffer = buffer.slice(0, idx) + buffer.slice(idx + block.placeholder.length);
    cursor = idx;
    const arrIdx = pastes.indexOf(block);
    if (arrIdx >= 0) pastes.splice(arrIdx, 1);
  };

  const refreshTrigger = () => {
    if (!options.completeTrigger) {
      trigger = null;
      candidates = [];
      return;
    }
    const next = detectInlineTrigger(buffer, cursor);
    const key = next ? `${next.kind}:${next.start}:${next.query}` : "";
    if (!next) {
      trigger = null;
      candidates = [];
      selectedCandidate = 0;
      dismissedTriggerKey = "";
      return;
    }
    if (key === dismissedTriggerKey) {
      trigger = null;
      candidates = [];
      return;
    }
    trigger = next;
    const found = options.completeTrigger(next).slice(0, MAX_CANDIDATES);
    candidates = found;
    selectedCandidate = found.length ? Math.min(selectedCandidate, found.length - 1) : 0;
  };

  const insertText = (text: string) => {
    if (!text) return;
    buffer = buffer.slice(0, cursor) + text + buffer.slice(cursor);
    cursor += text.length;
    historyIndex = -1;
    dismissedTriggerKey = "";
    refreshTrigger();
  };

  const applySelectedCandidate = (): boolean => {
    if (!trigger || !candidates.length) return false;
    const chosen = candidates[selectedCandidate];
    if (!chosen) return false;
    buffer = buffer.slice(0, trigger.start) + chosen.insertText + buffer.slice(trigger.end);
    cursor = trigger.start + chosen.insertText.length;
    trigger = null;
    candidates = [];
    selectedCandidate = 0;
    dismissedTriggerKey = "";
    refreshTrigger();
    return true;
  };

  const moveCursorToTop = () => {
    if (renderedLines <= 0) return;
    if (prevCursorRow > 0) output.write(`\x1b[${prevCursorRow}A`);
    output.write("\r\x1b[J");
    renderedLines = 0;
    prevCursorRow = 0;
  };

  const render = () => {
    const caps = getCapabilities();
    const width = Math.max(20, caps.width);
    const style = createStyle(caps.color, caps.theme ?? "dark");
    const glyphs = glyphsFor(caps.unicode);

    const promptMark = options.promptPrefix ?? `${glyphs.prompt} `;
    const promptWidth = Math.max(2, stringWidth(promptMark));
    const restIndent = " ".repeat(promptWidth);
    const contentWidth = Math.max(4, width - promptWidth);

    const lines: string[] = [];
    let inputStartRow = 0;

    if (options.statusBar) {
      lines.push(truncateToWidth(options.statusBar, width, glyphs.ellipsis));
    }
    const rule = style.border(glyphs.hline.repeat(width));
    lines.push(rule);
    inputStartRow = lines.length;

    const layout = buildVisualLayout(buffer, cursor, contentWidth, contentWidth);
    for (let i = 0; i < layout.rows.length; i++) {
      const row = layout.rows[i]!;
      const prefix = i === 0 ? style.brand(promptMark) : restIndent;
      // Highlight paste placeholders softly so collapsed blocks stand out.
      let rowText = row.text;
      if (style.enabled && pastes.length) {
        for (const block of pastes) {
          if (rowText.includes(block.placeholder)) {
            rowText = rowText.replace(block.placeholder, () => style.badge(block.placeholder, "info"));
          }
        }
      }
      lines.push(`${prefix}${rowText}`);
    }

    lines.push(rule);

    const hintText = caps.unicode
      ? "Enter 发送 · Ctrl+J 换行 · / 命令 · @ 文件 · Ctrl+C 中断"
      : "Enter send | Ctrl+J newline | / commands | @ files | Ctrl+C interrupt";
    lines.push(truncateToWidth(style.dim(hintText), width, glyphs.ellipsis));

    if (candidates.length > 0 && trigger) {
      for (let i = 0; i < candidates.length; i++) {
        const cand = candidates[i]!;
        const isSel = i === selectedCandidate;
        const pointer = isSel ? style.brand(glyphs.arrow) : " ";
        const label = isSel ? style.bold(style.brand(sanitizeTerminalOutput(cand.label))) : sanitizeTerminalOutput(cand.label);
        const detail = cand.detail ? style.dim(` ${glyphs.dot} ${sanitizeTerminalOutput(cand.detail)}`) : "";
        const rawRow = truncateToWidth(`  ${pointer} ${label}${detail}`, width, glyphs.ellipsis);
        lines.push(isSel && (style.level === "256" || style.level === "truecolor") ? style.bgSelection(rawRow) : rawRow);
      }
      const acceptHint = caps.unicode ? "  ↑↓ 切换候选 · Tab 补全 · Esc 收起" : "  Up/Down move | Tab complete | Esc close";
      lines.push(truncateToWidth(style.dim(acceptHint), width, glyphs.ellipsis));
    }

    if (renderedLines > 0) {
      if (prevCursorRow > 0) output.write(`\x1b[${prevCursorRow}A`);
      output.write("\r\x1b[J");
    }

    output.write(lines.join("\n"));
    renderedLines = lines.length;

    const targetRow = inputStartRow + layout.cursorRow;
    const targetCol = promptWidth + layout.cursorColInText;
    const rowsUp = Math.max(0, renderedLines - 1 - targetRow);
    if (rowsUp > 0) output.write(`\x1b[${rowsUp}A`);
    output.write("\r");
    if (targetCol > 0) output.write(`\x1b[${targetCol}C`);
    prevCursorRow = targetRow;
  };

  return new Promise<ConsoleQuestionResult>((resolve) => {
    let settled = false;
    let pasteEnabled = false;

    const cleanup = () => {
      parser.dispose();
      input.off("data", onData);
      input.off("end", onEnd);
      input.off("close", onEnd);
      input.off("error", onEnd);
      closeSignal?.removeEventListener("abort", onAbort);
      moveCursorToTop();
      if (pasteEnabled) {
        pasteEnabled = false;
        try {
          output.write(BRACKETED_PASTE_DISABLE);
        } catch {
          // Best-effort restoration on closed streams.
        }
      }
      try {
        output.write("\x1b[?25h");
      } catch {
        // Best-effort cursor restoration.
      }
    };

    const finish = (result: ConsoleQuestionResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const handleKey = (key: ComposerKey) => {
      if (settled) return;
      switch (key.type) {
        case "char":
          insertText(key.text);
          render();
          break;
        case "paste": {
          const normalized = normalizePastedText(key.text);
          if (!normalized) break;
          const lineCount = normalized.split("\n").length;
          if (lineCount > collapseThreshold) {
            pasteSeq += 1;
            const suffix = pastes.some((p) => p.placeholder === `[已粘贴 ${lineCount} 行]`) ? ` #${pasteSeq}` : "";
            const placeholder = `[已粘贴 ${lineCount} 行${suffix}]`;
            pastes.push({ placeholder, content: normalized, lineCount });
            insertText(placeholder);
          } else {
            insertText(normalized);
          }
          render();
          break;
        }
        case "newline":
          insertText("\n");
          render();
          break;
        case "tab":
          if (applySelectedCandidate()) {
            render();
          }
          break;
        case "enter": {
          // Preserve trailing-backslash continuation for compatibility.
          const beforeCursor = buffer.slice(0, cursor);
          if (cursor === buffer.length && /\\$/.test(beforeCursor)) {
            buffer = buffer.slice(0, -1) + "\n";
            cursor = buffer.length;
            refreshTrigger();
            render();
            break;
          }
          const finalText = expandPastes(buffer);
          finish({
            answer: finalText,
            cancelled: false,
            closed: false,
            interrupted: false,
            hadText: finalText.length > 0,
          });
          break;
        }
        case "left":
          if (cursor > 0) {
            const inside = findPasteEndingAt(cursor - 1);
            cursor = inside ? buffer.indexOf(inside.placeholder) : prevCodePointIndex(buffer, cursor);
            refreshTrigger();
            render();
          }
          break;
        case "right":
          if (cursor < buffer.length) {
            const inside = findPasteStartingAt(cursor);
            cursor = inside
              ? buffer.indexOf(inside.placeholder) + inside.placeholder.length
              : nextCodePointIndex(buffer, cursor);
            refreshTrigger();
            render();
          }
          break;
        case "home": {
          const { start } = logicalLineBounds(buffer, cursor);
          cursor = start;
          refreshTrigger();
          render();
          break;
        }
        case "end": {
          const { end } = logicalLineBounds(buffer, cursor);
          cursor = end;
          refreshTrigger();
          render();
          break;
        }
        case "up": {
          if (candidates.length > 0) {
            selectedCandidate = selectedCandidate > 0 ? selectedCandidate - 1 : candidates.length - 1;
            render();
            break;
          }
          const { start } = logicalLineBounds(buffer, cursor);
          if (start > 0) {
            // Move up one logical line, preserving approximate visual column.
            const colW = stringWidth(buffer.slice(start, cursor));
            const prevEnd = start - 1;
            const prevBounds = logicalLineBounds(buffer, prevEnd);
            const prevLine = buffer.slice(prevBounds.start, prevBounds.end);
            let idx = 0;
            let used = 0;
            while (idx < prevLine.length) {
              const cp = prevLine.codePointAt(idx)!;
              const w = charWidth(cp);
              if (used + w > colW) break;
              used += w;
              idx += cp > 0xffff ? 2 : 1;
            }
            cursor = prevBounds.start + idx;
            refreshTrigger();
            render();
          } else if (history.length > 0 && historyIndex + 1 < history.length) {
            if (historyIndex === -1) draftBeforeHistory = buffer;
            historyIndex += 1;
            buffer = history[historyIndex]!;
            cursor = buffer.length;
            pastes.length = 0;
            refreshTrigger();
            render();
          }
          break;
        }
        case "down": {
          if (candidates.length > 0) {
            selectedCandidate = selectedCandidate + 1 < candidates.length ? selectedCandidate + 1 : 0;
            render();
            break;
          }
          const { start, end } = logicalLineBounds(buffer, cursor);
          if (end < buffer.length) {
            const colW = stringWidth(buffer.slice(start, cursor));
            const nextStart = end + 1;
            const nextBounds = logicalLineBounds(buffer, nextStart);
            const nextLine = buffer.slice(nextBounds.start, nextBounds.end);
            let idx = 0;
            let used = 0;
            while (idx < nextLine.length) {
              const cp = nextLine.codePointAt(idx)!;
              const w = charWidth(cp);
              if (used + w > colW) break;
              used += w;
              idx += cp > 0xffff ? 2 : 1;
            }
            cursor = nextBounds.start + idx;
            refreshTrigger();
            render();
          } else if (historyIndex >= 0) {
            historyIndex -= 1;
            buffer = historyIndex === -1 ? draftBeforeHistory : history[historyIndex]!;
            cursor = buffer.length;
            pastes.length = 0;
            refreshTrigger();
            render();
          }
          break;
        }
        case "backspace":
          if (cursor > 0) {
            const block = findPasteEndingAt(cursor);
            if (block) {
              removePasteBlock(block);
            } else {
              const prev = prevCodePointIndex(buffer, cursor);
              buffer = buffer.slice(0, prev) + buffer.slice(cursor);
              cursor = prev;
            }
            refreshTrigger();
            render();
          }
          break;
        case "delete":
          if (cursor < buffer.length) {
            const block = findPasteStartingAt(cursor);
            if (block) {
              removePasteBlock(block);
            } else {
              const next = nextCodePointIndex(buffer, cursor);
              buffer = buffer.slice(0, cursor) + buffer.slice(next);
            }
            refreshTrigger();
            render();
          }
          break;
        case "kill_to_start": {
          const { start } = logicalLineBounds(buffer, cursor);
          const cutFrom = cursor === start && start > 0 ? start - 1 : start;
          buffer = buffer.slice(0, cutFrom) + buffer.slice(cursor);
          cursor = cutFrom;
          refreshTrigger();
          render();
          break;
        }
        case "kill_to_end": {
          const { end } = logicalLineBounds(buffer, cursor);
          const cutTo = cursor === end && end < buffer.length ? end + 1 : end;
          buffer = buffer.slice(0, cursor) + buffer.slice(cutTo);
          refreshTrigger();
          render();
          break;
        }
        case "kill_word": {
          if (cursor === 0) break;
          let pos = cursor;
          while (pos > 0 && /\s/.test(buffer[pos - 1]!)) pos -= 1;
          while (pos > 0 && !/\s/.test(buffer[pos - 1]!)) pos = prevCodePointIndex(buffer, pos);
          buffer = buffer.slice(0, pos) + buffer.slice(cursor);
          cursor = pos;
          refreshTrigger();
          render();
          break;
        }
        case "escape":
          if (candidates.length > 0 && trigger) {
            dismissedTriggerKey = `${trigger.kind}:${trigger.start}:${trigger.query}`;
            candidates = [];
            trigger = null;
            selectedCandidate = 0;
            render();
          }
          break;
        case "ctrl_c":
          finish({
            answer: "",
            cancelled: true,
            closed: false,
            interrupted: true,
            hadText: buffer.length > 0,
          });
          break;
        case "ctrl_d":
          if (buffer.length === 0) {
            finish({
              answer: "",
              cancelled: true,
              closed: true,
              interrupted: false,
              hadText: false,
            });
          } else if (cursor < buffer.length) {
            const next = nextCodePointIndex(buffer, cursor);
            buffer = buffer.slice(0, cursor) + buffer.slice(next);
            refreshTrigger();
            render();
          }
          break;
      }
    };

    const parser = new ComposerKeyParser(handleKey, options.escapeTimeoutMs ?? 35);
    const onData = (chunk: Buffer | string) => parser.feed(chunk);
    const onEnd = () => {
      parser.flush();
      finish({
        answer: "",
        cancelled: true,
        closed: true,
        interrupted: false,
        hadText: buffer.length > 0,
      });
    };
    const onAbort = () =>
      finish({
        answer: "",
        cancelled: true,
        closed: true,
        interrupted: false,
        hadText: buffer.length > 0,
      });

    if (closeSignal?.aborted) {
      finish({
        answer: "",
        cancelled: true,
        closed: true,
        interrupted: false,
        hadText: false,
      });
      return;
    }

    output.write(BRACKETED_PASTE_ENABLE);
    pasteEnabled = true;
    render();

    input.on("data", onData);
    input.on("end", onEnd);
    input.on("close", onEnd);
    input.on("error", onEnd);
    closeSignal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function readWithComposer(
  prompter: ConsolePrompter,
  options: ComposerOptions = {},
): Promise<ConsoleQuestionResult> {
  return prompter.withRawInput((input, output, closeSignal) =>
    runComposerSession(input, output, options, closeSignal),
  );
}
