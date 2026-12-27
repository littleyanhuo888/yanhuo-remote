/**
 * Incremental line/block streaming Markdown renderer for rich terminal output.
 *
 * Accepts arbitrary streaming `message.delta` chunks (including split CJK
 * runs, split inline markup, fenced code blocks, and pipe tables). Complete
 * lines are committed immediately when `\n` arrives; the tail buffer is
 * emitted on `flush()` when the message completes or before intervening output
 * (tool status, prompts, turn summaries).
 */

import {
  BLOCKQUOTE,
  FENCE_OPEN,
  HEADING,
  HR,
  isTableCandidateLine,
  isTableSeparatorRow,
  parseListItem,
  renderCodeBoxBottom,
  renderCodeBoxLine,
  renderCodeBoxTop,
  renderInline,
  renderPipeTable,
  wrapWithPrefix,
  type HighlightState,
} from "./markdown";
import { stringWidth, wrapText, type GlyphSet, type Style } from "./terminal";

export interface StreamMarkdownOptions {
  style: Style;
  glyphs: GlyphSet;
  getWidth: () => number;
  /** Draw box borders around fenced code blocks (defaults to style.enabled). */
  boxedCode?: boolean;
}

export class StreamMarkdownRenderer {
  private readonly style: Style;
  private readonly glyphs: GlyphSet;
  private readonly getWidth: () => number;
  private readonly boxedCode: boolean;

  private pending = "";
  private pendingCR = false;
  private inFence = false;
  private fenceMarker = "";
  private fenceLang = "";
  private highlightState: HighlightState = { inBlockComment: false };
  private tableBuffer: string[] = [];
  private lastWasBlank = false;
  private emittedAny = false;

  constructor(options: StreamMarkdownOptions) {
    this.style = options.style;
    this.glyphs = options.glyphs;
    this.getWidth = options.getWidth;
    this.boxedCode = options.boxedCode ?? options.style.enabled;
  }

  hasPending(): boolean {
    return this.pending.length > 0 || this.tableBuffer.length > 0 || this.inFence;
  }

  reset(): void {
    this.pending = "";
    this.pendingCR = false;
    this.inFence = false;
    this.fenceMarker = "";
    this.fenceLang = "";
    this.highlightState = { inBlockComment: false };
    this.tableBuffer = [];
    this.lastWasBlank = false;
    this.emittedAny = false;
  }

  /** Consume a chunk of text and return newly committed rendered output. */
  write(chunk: string): string {
    if (!chunk) return "";
    let input = chunk;
    if (this.pendingCR) {
      this.pendingCR = false;
      if (input.startsWith("\n")) input = input.slice(1);
    }
    if (input.endsWith("\r")) {
      this.pendingCR = true;
      input = input.slice(0, -1);
    }
    const normalized = input.replace(/\r\n/g, "\n").replace(/\r/g, "");
    this.pending += normalized;

    const out: string[] = [];
    let nl = this.pending.indexOf("\n");
    while (nl !== -1) {
      const line = this.pending.slice(0, nl);
      this.pending = this.pending.slice(nl + 1);
      this.processLine(line, out);
      nl = this.pending.indexOf("\n");
    }
    return out.length ? `${out.join("\n")}\n` : "";
  }

  /** Flush any uncommitted trailing line, buffered table, or open code fence. */
  flush(): string {
    this.pendingCR = false;
    const out: string[] = [];
    if (this.pending.length > 0) {
      const tail = this.pending;
      this.pending = "";
      this.processLine(tail, out);
    }
    this.flushTable(out);
    if (this.inFence) {
      if (this.boxedCode) {
        out.push(renderCodeBoxBottom(this.width(), this.style, this.glyphs));
      }
      this.inFence = false;
      this.fenceMarker = "";
      this.fenceLang = "";
      this.highlightState = { inBlockComment: false };
    }
    return out.length ? `${out.join("\n")}\n` : "";
  }

  private width(): number {
    return Math.max(8, this.getWidth());
  }

  private pushLine(out: string[], line: string): void {
    out.push(line);
    this.lastWasBlank = false;
    this.emittedAny = true;
  }

  private flushTable(out: string[]): void {
    if (!this.tableBuffer.length) return;
    const rows = this.tableBuffer;
    this.tableBuffer = [];
    if (rows.length >= 2 && isTableSeparatorRow(rows[1]!)) {
      for (const line of renderPipeTable(rows, {
        width: this.width(),
        style: this.style,
        glyphs: this.glyphs,
      })) {
        this.pushLine(out, line);
      }
      return;
    }
    for (const row of rows) {
      this.renderNormalLine(row, out);
    }
  }

  private processLine(rawLine: string, out: string[]): void {
    const line = rawLine.replace(/\s+$/, "");

    if (this.inFence) {
      if (line.trim().startsWith(this.fenceMarker)) {
        if (this.boxedCode) {
          this.pushLine(out, renderCodeBoxBottom(this.width(), this.style, this.glyphs));
        }
        this.inFence = false;
        this.fenceMarker = "";
        this.fenceLang = "";
        this.highlightState = { inBlockComment: false };
        return;
      }
      if (this.boxedCode) {
        this.pushLine(out, renderCodeBoxLine(line, this.fenceLang, this.width(), this.style, this.glyphs, this.highlightState));
      } else {
        this.pushLine(out, `  ${line}`);
      }
      return;
    }

    // Defer table lines while collecting header + separator + body rows.
    if (this.tableBuffer.length > 0) {
      if (this.tableBuffer.length === 1) {
        if (isTableSeparatorRow(line)) {
          this.tableBuffer.push(line);
          return;
        }
        // Not actually a table: flush line 1 as ordinary markdown and continue.
        this.flushTable(out);
      } else {
        if (line.trim() && isTableCandidateLine(line) && !FENCE_OPEN.test(line) && !HEADING.test(line)) {
          this.tableBuffer.push(line);
          return;
        }
        this.flushTable(out);
      }
    }

    const fence = FENCE_OPEN.exec(line);
    if (fence) {
      const markerRun = fence[1] ?? "```";
      this.fenceMarker = markerRun[0] === "~" ? "~~~" : "```";
      this.inFence = true;
      this.fenceLang = (fence[2] ?? "").trim();
      this.highlightState = { inBlockComment: false };
      if (this.boxedCode) {
        this.pushLine(out, renderCodeBoxTop(this.fenceLang, this.width(), this.style, this.glyphs));
      } else if (this.fenceLang) {
        this.pushLine(out, this.style.dim(`  ${this.fenceLang}`));
      }
      return;
    }

    if (isTableCandidateLine(line) && !HEADING.test(line) && !BLOCKQUOTE.test(line) && !HR.test(line)) {
      this.tableBuffer.push(line);
      return;
    }

    this.renderNormalLine(line, out);
  }

  private renderNormalLine(line: string, out: string[]): void {
    const width = this.width();

    if (!line.trim()) {
      if (this.emittedAny && !this.lastWasBlank) {
        out.push("");
        this.lastWasBlank = true;
      }
      return;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      const text = (heading[2] ?? "").trim();
      this.pushLine(out, this.style.bold(this.style.brand(renderInline(text, this.style))));
      return;
    }

    if (HR.test(line)) {
      this.pushLine(out, this.style.dim(this.glyphs.hline.repeat(Math.min(width, 80))));
      return;
    }

    const quote = BLOCKQUOTE.exec(line);
    if (quote) {
      const content = renderInline(quote[1] ?? "", this.style);
      const gutter = this.style.dim(`${this.glyphs.vline} `);
      for (const rendered of wrapWithPrefix(content, gutter, gutter, width)) {
        this.pushLine(out, rendered);
      }
      return;
    }

    const item = parseListItem(line, this.glyphs);
    if (item) {
      const content = renderInline(item.content, this.style);
      const baseIndent = item.indent.replace(/\t/g, "  ");
      const markerWidth = stringWidth(item.marker) + 1;
      const firstPrefix = `${baseIndent}${item.marker} `;
      const restPrefix = `${baseIndent}${" ".repeat(markerWidth)}`;
      for (const rendered of wrapWithPrefix(content, firstPrefix, restPrefix, width)) {
        this.pushLine(out, rendered);
      }
      return;
    }

    const rendered = renderInline(line.trim(), this.style);
    for (const wrapped of wrapText(rendered, width)) {
      this.pushLine(out, wrapped);
    }
  }
}
