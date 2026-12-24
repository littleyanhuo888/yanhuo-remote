/**
 * Limited, dependency-free Markdown rendering for terminal output.
 *
 * Supported: ATX headings, bullet/numbered lists (with hanging indents),
 * fenced code blocks, blockquotes, horizontal rules, paragraphs with width
 * wrapping, and the inline spans `code`, **bold**, *italic* / _italic_ and
 * [links](url). Anything else passes through as plain text. This is
 * intentionally a subset — enough for typical assistant output, small enough
 * to audit in one read.
 */

import type { GlyphSet, Style } from "./terminal";
import { stringWidth, truncateToWidth, wrapText } from "./terminal";

export interface MarkdownRenderOptions {
  width: number;
  style: Style;
  glyphs: GlyphSet;
}

// ---------------------------------------------------------------------------
// Inline spans
// ---------------------------------------------------------------------------

function renderInlineSegment(segment: string, style: Style): string {
  // Order matters: links first (their text may contain emphasis markers),
  // then bold, then italic. ANSI sequences inserted by earlier passes contain
  // none of the characters later passes look for, so single-pass regex
  // replacement is safe here.
  let out = segment;
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_match, text: string, url: string) => {
    return `${style.underline(text)}${style.dim(` (${url})`)}`;
  });
  out = out.replace(/\*\*([^*]+)\*\*/g, (_match, inner: string) => style.bold(inner));
  out = out.replace(/__([^_]+)__/g, (_match, inner: string) => style.bold(inner));
  out = out.replace(/\*([^*\n]+)\*/g, (_match, inner: string) => style.italic(inner));
  out = out.replace(/(^|[^A-Za-z0-9_])_([^_\n]+)_(?![A-Za-z0-9_])/g, (_match, prefix: string, inner: string) => {
    return `${prefix}${style.italic(inner)}`;
  });
  out = out.replace(/~~([^~]+)~~/g, (_match, inner: string) => style.dim(inner));
  return out;
}

/** Render inline markdown spans: `code`, **bold**, *italic*, links. */
export function renderInline(text: string, style: Style): string {
  // Extract inline code spans first so their contents are never reinterpreted.
  const parts = text.split(/`([^`]+)`/);
  let out = "";
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index] ?? "";
    if (index % 2 === 1) {
      out += style.inlineCode(part);
    } else {
      out += renderInlineSegment(part, style);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Block structures
// ---------------------------------------------------------------------------

const FENCE_OPEN = /^\s*(`{3,}|~{3,})\s*([^`]*)$/;
const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const HR = /^\s{0,3}(?:-\s*){3,}$|^\s{0,3}(?:_\s*){3,}$|^\s{0,3}(?:\*\s*){3,}$/;
const LIST_ITEM = /^(\s{0,12})([-*+]|\d{1,4}[.)])\s+(.*)$/;
const BLOCKQUOTE = /^\s{0,3}>\s?(.*)$/;

interface ListParts {
  indent: string;
  marker: string;
  content: string;
}

function parseListItem(line: string, glyphs: GlyphSet): ListParts | null {
  const match = LIST_ITEM.exec(line);
  if (!match) return null;
  const indent = match[1] ?? "";
  const rawMarker = match[2] ?? "-";
  const content = match[3] ?? "";
  const unordered = rawMarker === "-" || rawMarker === "*" || rawMarker === "+";
  const marker = unordered ? glyphs.bulletList : rawMarker;
  return { indent, marker, content };
}

function wrapWithPrefix(content: string, firstPrefix: string, restPrefix: string, width: number): string[] {
  const contentWidth = Math.max(1, width - stringWidth(restPrefix));
  const wrapped = wrapText(content, contentWidth);
  return wrapped.map((line, index) => `${index === 0 ? firstPrefix : restPrefix}${line}`);
}

/**
 * Render a markdown document into terminal-styled text. The result never ends
 * with a trailing newline; callers own line termination.
 */
export function renderMarkdown(text: string, options: MarkdownRenderOptions): string {
  const width = Math.max(8, options.width);
  const style = options.style;
  const glyphs = options.glyphs;
  const inputLines = text.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inFence = false;
  let fenceMarker = "";
  let paragraph: string[] = [];

  const blank = () => {
    if (out.length === 0) return;
    if (out[out.length - 1] !== "") out.push("");
  };

  const flushParagraph = () => {
    if (!paragraph.length) return;
    const joined = renderInline(paragraph.join(" "), style);
    for (const line of wrapText(joined, width)) out.push(line);
    paragraph = [];
  };

  for (const rawLine of inputLines) {
    const line = rawLine.replace(/\s+$/, "");

    if (inFence) {
      if (line.trim().startsWith(fenceMarker)) {
        inFence = false;
        continue;
      }
      // Code lines never wrap; they truncate with an ellipsis instead.
      out.push(`  ${truncateToWidth(line, Math.max(1, width - 2), glyphs.ellipsis)}`);
      continue;
    }

    const fence = FENCE_OPEN.exec(line);
    if (fence) {
      flushParagraph();
      const markerRun = fence[1] ?? "```";
      fenceMarker = markerRun[0] === "~" ? "~~~" : "```";
      inFence = true;
      const lang = (fence[2] ?? "").trim();
      if (lang) out.push(style.dim(`  ${lang}`));
      continue;
    }

    if (!line.trim()) {
      flushParagraph();
      blank();
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      flushParagraph();
      const text = (heading[2] ?? "").trim();
      out.push(style.bold(style.brand(renderInline(text, style))));
      continue;
    }

    if (HR.test(line)) {
      flushParagraph();
      out.push(style.dim(glyphs.hline.repeat(Math.min(width, 80))));
      continue;
    }

    const quote = BLOCKQUOTE.exec(line);
    if (quote) {
      flushParagraph();
      const content = renderInline(quote[1] ?? "", style);
      const gutter = style.dim(`${glyphs.vline} `);
      for (const rendered of wrapWithPrefix(content, gutter, gutter, width)) out.push(rendered);
      continue;
    }

    const item = parseListItem(line, glyphs);
    if (item) {
      flushParagraph();
      const content = renderInline(item.content, style);
      const baseIndent = item.indent.replace(/\t/g, "  ");
      const markerWidth = stringWidth(item.marker) + 1;
      const firstPrefix = `${baseIndent}${item.marker} `;
      const restPrefix = `${baseIndent}${" ".repeat(markerWidth)}`;
      for (const rendered of wrapWithPrefix(content, firstPrefix, restPrefix, width)) out.push(rendered);
      continue;
    }

    paragraph.push(line.trim());
  }

  flushParagraph();
  while (out.length && out[out.length - 1] === "") out.pop();
  while (out.length && out[0] === "") out.shift();
  return out.join("\n");
}
