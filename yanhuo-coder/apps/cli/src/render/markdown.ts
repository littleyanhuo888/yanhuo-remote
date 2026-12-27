/**
 * Dependency-free Markdown rendering for terminal output.
 *
 * Supported: ATX headings, bullet/numbered lists (with hanging indents),
 * fenced code blocks (optional rounded borders + zero-dependency syntax
 * highlighting), pipe tables (CJK-width aligned), blockquotes, horizontal
 * rules, paragraphs with width wrapping, and the inline spans `code`,
 * **bold**, *italic* / _italic_, ~~strike~~ and [links](url).
 */

import type { GlyphSet, Style } from "./terminal";
import { padEndToWidth, stringWidth, truncateToWidth, wrapText } from "./terminal";

export interface MarkdownRenderOptions {
  width: number;
  style: Style;
  glyphs: GlyphSet;
  /** Draw rounded/ASCII box borders around fenced code blocks (defaults to style.enabled). */
  boxedCode?: boolean;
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
// Lightweight zero-dependency syntax highlighting
// ---------------------------------------------------------------------------

type CodeLanguage = "ts" | "js" | "json" | "bash" | "powershell" | "python" | "diff" | "plain";

export function normalizeCodeLanguage(raw: string): CodeLanguage {
  const token = raw.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  switch (token) {
    case "ts":
    case "tsx":
    case "mts":
    case "cts":
    case "typescript":
      return "ts";
    case "js":
    case "jsx":
    case "mjs":
    case "cjs":
    case "javascript":
      return "js";
    case "json":
    case "jsonc":
    case "json5":
      return "json";
    case "sh":
    case "bash":
    case "shell":
    case "zsh":
    case "console":
      return "bash";
    case "ps":
    case "ps1":
    case "pwsh":
    case "powershell":
      return "powershell";
    case "py":
    case "python":
    case "python3":
      return "python";
    case "diff":
    case "patch":
      return "diff";
    default:
      return "plain";
  }
}

const JS_TS_KEYWORDS = new Set([
  "as", "async", "await", "break", "case", "catch", "class", "const", "continue",
  "debugger", "declare", "default", "delete", "do", "else", "enum", "export",
  "extends", "false", "finally", "for", "from", "function", "get", "if",
  "implements", "import", "in", "instanceof", "interface", "let", "new", "null",
  "of", "package", "private", "protected", "public", "readonly", "return", "set",
  "static", "super", "switch", "this", "throw", "true", "try", "type", "typeof",
  "undefined", "var", "void", "while", "with", "yield", "boolean", "number",
  "string", "unknown", "never", "any",
]);

const PYTHON_KEYWORDS = new Set([
  "and", "as", "assert", "async", "await", "break", "class", "continue", "def",
  "del", "elif", "else", "except", "False", "finally", "for", "from", "global",
  "if", "import", "in", "is", "lambda", "None", "nonlocal", "not", "or", "pass",
  "raise", "return", "True", "try", "while", "with", "yield",
]);

const BASH_KEYWORDS = new Set([
  "if", "then", "elif", "else", "fi", "for", "while", "until", "do", "done",
  "case", "esac", "in", "function", "return", "export", "local", "readonly",
  "unset", "source", "echo", "exit", "true", "false", "set", "cd", "sudo",
]);

const PS_KEYWORDS = new Set([
  "if", "elseif", "else", "switch", "for", "foreach", "while", "do", "until",
  "function", "param", "return", "try", "catch", "finally", "throw", "break",
  "continue", "class", "using", "begin", "process", "end",
]);

function isWordStart(ch: string): boolean {
  return /[A-Za-z_$]/.test(ch);
}

function isWordChar(ch: string): boolean {
  return /[A-Za-z0-9_$-]/.test(ch);
}

function isIdentChar(ch: string): boolean {
  return /[A-Za-z0-9_]/.test(ch);
}

export interface HighlightState {
  inBlockComment: boolean;
}

/**
 * Highlight a single code line with zero external dependencies. Preserves all
 * source characters verbatim when `style.enabled` is false.
 */
export function highlightCodeLine(
  line: string,
  rawLang: string,
  style: Style,
  state?: HighlightState,
): string {
  if (!style.enabled || !line) return line;
  const lang = normalizeCodeLanguage(rawLang);
  if (lang === "plain") return line;

  if (lang === "diff") {
    if (line.startsWith("+++ ") || line.startsWith("--- ")) return style.bold(style.brand(line));
    if (line.startsWith("@@")) return style.cyan(line);
    if (line.startsWith("+")) return style.diffAdd(line);
    if (line.startsWith("-")) return style.diffDel(line);
    return line;
  }

  const hashComments = lang === "bash" || lang === "powershell" || lang === "python";
  const slashComments = lang === "ts" || lang === "js" || lang === "json";
  const keywords =
    lang === "ts" || lang === "js"
      ? JS_TS_KEYWORDS
      : lang === "python"
        ? PYTHON_KEYWORDS
        : lang === "bash"
          ? BASH_KEYWORDS
          : lang === "powershell"
            ? PS_KEYWORDS
            : null;

  let out = "";
  let i = 0;

  while (i < line.length) {
    if (state?.inBlockComment) {
      const end = line.indexOf("*/", i);
      if (end < 0) {
        out += style.muted(line.slice(i));
        return out;
      }
      out += style.muted(line.slice(i, end + 2));
      i = end + 2;
      state.inBlockComment = false;
      continue;
    }

    const ch = line[i]!;
    const next = line[i + 1] ?? "";

    // Line comments
    if (slashComments && ch === "/" && next === "/") {
      out += style.muted(line.slice(i));
      break;
    }
    if (slashComments && ch === "/" && next === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end < 0) {
        if (state) state.inBlockComment = true;
        out += style.muted(line.slice(i));
        break;
      }
      out += style.muted(line.slice(i, end + 2));
      i = end + 2;
      continue;
    }
    if (hashComments && ch === "#" && (i === 0 || /\s|[;(|&]/.test(line[i - 1]!))) {
      out += style.muted(line.slice(i));
      break;
    }

    // String literals ("...", '...', `...`)
    if (ch === '"' || ch === "'" || (ch === "`" && lang !== "json")) {
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === "\\" && j + 1 < line.length) {
          j += 2;
          continue;
        }
        if (line[j] === ch) {
          j += 1;
          break;
        }
        j += 1;
      }
      const literal = line.slice(i, j);
      if (lang === "json" && ch === '"') {
        const rest = line.slice(j).trimStart();
        out += rest.startsWith(":") ? style.cyan(literal) : style.green(literal);
      } else {
        out += style.green(literal);
      }
      i = j;
      continue;
    }

    // Shell / PowerShell variables
    if ((lang === "bash" || lang === "powershell") && ch === "$") {
      if (next === "{") {
        const close = line.indexOf("}", i + 2);
        const end = close >= 0 ? close + 1 : line.length;
        out += style.cyan(line.slice(i, end));
        i = end;
        continue;
      }
      if (next && /[A-Za-z_?@*#0-9:]/.test(next)) {
        let j = i + 1;
        while (j < line.length && /[A-Za-z0-9_:]/.test(line[j]!)) j += 1;
        out += style.cyan(line.slice(i, j));
        i = j;
        continue;
      }
    }

    // Numbers
    if (/[0-9]/.test(ch) && (i === 0 || !isIdentChar(line[i - 1]!))) {
      let j = i + 1;
      if (ch === "0" && (line[j] === "x" || line[j] === "X" || line[j] === "b" || line[j] === "o")) {
        j += 1;
        while (j < line.length && /[0-9A-Fa-f_]/.test(line[j]!)) j += 1;
      } else {
        while (j < line.length && /[0-9._]/.test(line[j]!)) j += 1;
      }
      out += style.yellow(line.slice(i, j));
      i = j;
      continue;
    }

    // Words & keywords
    if (isWordStart(ch)) {
      let j = i + 1;
      while (j < line.length && (lang === "powershell" ? isWordChar(line[j]!) : isIdentChar(line[j]!))) j += 1;
      const word = line.slice(i, j);
      if (lang === "json" && (word === "true" || word === "false" || word === "null")) {
        out += style.magenta(word);
      } else if (keywords && keywords.has(lang === "powershell" ? word.toLowerCase() : word)) {
        out += style.magenta(word);
      } else if (lang === "ts" || lang === "js") {
        // Light accent for PascalCase identifiers or function call names
        out += word;
      } else {
        out += word;
      }
      i = j;
      continue;
    }

    out += ch;
    i += 1;
  }
  return out;
}

export function renderCodeBoxTop(lang: string, width: number, style: Style, glyphs: GlyphSet): string {
  const boxWidth = Math.max(8, Math.min(width, 96));
  const label = lang.trim();
  if (!label) {
    return style.border(`${glyphs.boxTopLeft}${glyphs.hline.repeat(Math.max(2, boxWidth - 2))}${glyphs.boxTopRight}`);
  }
  const head = `${glyphs.boxTopLeft}${glyphs.hline} `;
  const tail = ` `;
  const maxLabelWidth = Math.max(1, boxWidth - stringWidth(head) - stringWidth(tail) - 2);
  const fittedLabel = truncateToWidth(label, maxLabelWidth, glyphs.ellipsis);
  const used = stringWidth(head) + stringWidth(fittedLabel) + stringWidth(tail) + 1;
  const fillCount = Math.max(1, boxWidth - used);
  return `${style.border(head)}${style.dim(fittedLabel)}${style.border(`${tail}${glyphs.hline.repeat(fillCount)}${glyphs.boxTopRight}`)}`;
}

export function renderCodeBoxLine(
  line: string,
  lang: string,
  width: number,
  style: Style,
  glyphs: GlyphSet,
  state?: HighlightState,
): string {
  const prefix = `${style.border(glyphs.vline)} `;
  const maxCodeWidth = Math.max(1, width - 2);
  const truncated = truncateToWidth(line, maxCodeWidth, glyphs.ellipsis);
  const highlighted = highlightCodeLine(truncated, lang, style, state);
  return `${prefix}${highlighted}`;
}

export function renderCodeBoxBottom(width: number, style: Style, glyphs: GlyphSet): string {
  const boxWidth = Math.max(8, Math.min(width, 96));
  return style.border(`${glyphs.boxBottomLeft}${glyphs.hline.repeat(Math.max(2, boxWidth - 2))}${glyphs.boxBottomRight}`);
}

// ---------------------------------------------------------------------------
// Pipe table formatting (CJK-width aware)
// ---------------------------------------------------------------------------

const TABLE_SEP_CELL = /^:?-{2,}:?$/;

export function isTableCandidateLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.length > 0 && trimmed.includes("|");
}

export function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i += 1;
      continue;
    }
    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

export function isTableSeparatorRow(line: string): boolean {
  if (!isTableCandidateLine(line)) return false;
  const cells = splitTableRow(line);
  if (!cells.length) return false;
  return cells.every((cell) => TABLE_SEP_CELL.test(cell.replace(/\s+/g, "")));
}

function parseAlignments(sepCells: string[]): Array<"left" | "center" | "right"> {
  return sepCells.map((raw) => {
    const cell = raw.replace(/\s+/g, "");
    if (cell.startsWith(":") && cell.endsWith(":")) return "center";
    if (cell.endsWith(":")) return "right";
    return "left";
  });
}

function padAligned(text: string, width: number, align: "left" | "center" | "right"): string {
  const current = stringWidth(text);
  const missing = Math.max(0, width - current);
  if (missing === 0) return text;
  if (align === "right") return `${" ".repeat(missing)}${text}`;
  if (align === "center") {
    const left = Math.floor(missing / 2);
    return `${" ".repeat(left)}${text}${" ".repeat(missing - left)}`;
  }
  return padEndToWidth(text, width);
}

/**
 * Render a validated Markdown pipe table (header, separator, body rows) into
 * CJK-aligned terminal box rows.
 */
export function renderPipeTable(
  rawLines: string[],
  options: Pick<MarkdownRenderOptions, "width" | "style" | "glyphs">,
): string[] {
  const { style, glyphs } = options;
  const width = Math.max(8, Math.floor(options.width));
  const headerCells = splitTableRow(rawLines[0] ?? "");
  const sepCells = splitTableRow(rawLines[1] ?? "");
  const colCount = Math.max(headerCells.length, sepCells.length);
  if (colCount === 0) return rawLines.map((line) => truncateToWidth(line, width, glyphs.ellipsis));

  const alignments = parseAlignments(sepCells);
  const bodyRows = rawLines.slice(2).map((row) => splitTableRow(row));
  const allRows = [headerCells, ...bodyRows].map((row) => {
    const normalized = row.map((cell) => renderInline(cell, style));
    while (normalized.length < colCount) normalized.push("");
    return normalized.slice(0, colCount);
  });

  // Border overhead: left vline + per-col (" " + col + " ") + internal vlines + right vline
  const overhead = 1 + colCount * 2 + (colCount - 1) + 1;
  const maxAvailable = width - overhead;

  if (maxAvailable < colCount) {
    const sep = style.border(` ${glyphs.vline} `);
    const headerLine = truncateToWidth(
      allRows[0]!.map((cell) => style.bold(style.brand(cell))).join(sep),
      width,
      glyphs.ellipsis,
    );
    const bodyLines = allRows.slice(1).map((row) => truncateToWidth(row.join(sep), width, glyphs.ellipsis));
    let maxRowWidth = stringWidth(headerLine);
    for (const line of bodyLines) {
      const w = stringWidth(line);
      if (w > maxRowWidth) maxRowWidth = w;
    }
    const ruleLine = style.border(glyphs.hline.repeat(Math.max(1, Math.min(width, maxRowWidth))));
    return [headerLine, ruleLine, ...bodyLines];
  }

  const minColWidth = maxAvailable >= colCount * 3 ? 3 : 1;
  const colWidths = new Array<number>(colCount).fill(minColWidth);
  for (const row of allRows) {
    for (let c = 0; c < colCount; c++) {
      colWidths[c] = Math.max(colWidths[c]!, stringWidth(row[c]!));
    }
  }

  let total = colWidths.reduce((sum, w) => sum + w, 0);
  while (total > maxAvailable) {
    let widest = 0;
    for (let c = 1; c < colCount; c++) {
      if (colWidths[c]! > colWidths[widest]!) widest = c;
    }
    if (colWidths[widest]! <= minColWidth) break;
    colWidths[widest]! -= 1;
    total -= 1;
  }

  const hline = glyphs.hline;
  const vline = glyphs.vline;
  const topJoin = glyphs.boxTopLeft === "╭" ? "┬" : "+";
  const midJoin = glyphs.boxTopLeft === "╭" ? "┼" : "+";
  const botJoin = glyphs.boxTopLeft === "╭" ? "┴" : "+";

  const makeRule = (left: string, join: string, right: string) =>
    style.border(`${left}${colWidths.map((w) => hline.repeat(w + 2)).join(join)}${right}`);

  const formatRow = (row: string[], isHeader: boolean) => {
    const renderedCells = row.map((cell, c) => {
      const colW = colWidths[c]!;
      const fitted = truncateToWidth(cell, colW, glyphs.ellipsis);
      const padded = padAligned(fitted, colW, isHeader ? "left" : (alignments[c] ?? "left"));
      return ` ${isHeader ? style.bold(style.brand(padded)) : padded} `;
    });
    return `${style.border(vline)}${renderedCells.join(style.border(vline))}${style.border(vline)}`;
  };

  const out: string[] = [];
  out.push(makeRule(glyphs.boxTopLeft, topJoin, glyphs.boxTopRight));
  out.push(formatRow(allRows[0]!, true));
  out.push(makeRule(glyphs.boxTeeLeft, midJoin, glyphs.boxTeeRight));
  for (let r = 1; r < allRows.length; r++) {
    out.push(formatRow(allRows[r]!, false));
  }
  out.push(makeRule(glyphs.boxBottomLeft, botJoin, glyphs.boxBottomRight));
  return out;
}

// ---------------------------------------------------------------------------
// Block structures
// ---------------------------------------------------------------------------

export const FENCE_OPEN = /^\s*(`{3,}|~{3,})\s*([^`]*)$/;
export const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
export const HR = /^\s{0,3}(?:-\s*){3,}$|^\s{0,3}(?:_\s*){3,}$|^\s{0,3}(?:\*\s*){3,}$/;
export const LIST_ITEM = /^(\s{0,12})([-*+]|\d{1,4}[.)])\s+(.*)$/;
export const BLOCKQUOTE = /^\s{0,3}>\s?(.*)$/;

interface ListParts {
  indent: string;
  marker: string;
  content: string;
}

export function parseListItem(line: string, glyphs: GlyphSet): ListParts | null {
  const match = LIST_ITEM.exec(line);
  if (!match) return null;
  const indent = match[1] ?? "";
  const rawMarker = match[2] ?? "-";
  const content = match[3] ?? "";
  const unordered = rawMarker === "-" || rawMarker === "*" || rawMarker === "+";
  const marker = unordered ? glyphs.bulletList : rawMarker;
  return { indent, marker, content };
}

export function wrapWithPrefix(content: string, firstPrefix: string, restPrefix: string, width: number): string[] {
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
  const boxedCode = options.boxedCode ?? style.enabled;
  const inputLines = text.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inFence = false;
  let fenceMarker = "";
  let fenceLang = "";
  const highlightState: HighlightState = { inBlockComment: false };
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

  for (let index = 0; index < inputLines.length; index++) {
    const rawLine = inputLines[index]!;
    const line = rawLine.replace(/\s+$/, "");

    if (inFence) {
      if (line.trim().startsWith(fenceMarker)) {
        if (boxedCode) out.push(renderCodeBoxBottom(width, style, glyphs));
        inFence = false;
        fenceLang = "";
        highlightState.inBlockComment = false;
        continue;
      }
      if (boxedCode) {
        out.push(renderCodeBoxLine(line, fenceLang, width, style, glyphs, highlightState));
      } else {
        // Code lines never wrap; they truncate with an ellipsis instead.
        out.push(`  ${truncateToWidth(line, Math.max(1, width - 2), glyphs.ellipsis)}`);
      }
      continue;
    }

    const fence = FENCE_OPEN.exec(line);
    if (fence) {
      flushParagraph();
      const markerRun = fence[1] ?? "```";
      fenceMarker = markerRun[0] === "~" ? "~~~" : "```";
      inFence = true;
      fenceLang = (fence[2] ?? "").trim();
      highlightState.inBlockComment = false;
      if (boxedCode) {
        out.push(renderCodeBoxTop(fenceLang, width, style, glyphs));
      } else if (fenceLang) {
        out.push(style.dim(`  ${fenceLang}`));
      }
      continue;
    }

    // Detect pipe tables (header line followed immediately by separator line)
    if (
      isTableCandidateLine(line) &&
      index + 1 < inputLines.length &&
      isTableSeparatorRow(inputLines[index + 1]!)
    ) {
      flushParagraph();
      const tableLines = [line, inputLines[index + 1]!.replace(/\s+$/, "")];
      index += 1;
      while (index + 1 < inputLines.length) {
        const nextLine = inputLines[index + 1]!.replace(/\s+$/, "");
        if (!nextLine.trim() || !isTableCandidateLine(nextLine)) break;
        if (FENCE_OPEN.test(nextLine) || HEADING.test(nextLine)) break;
        tableLines.push(nextLine);
        index += 1;
      }
      for (const row of renderPipeTable(tableLines, { width, style, glyphs })) out.push(row);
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
  if (inFence && boxedCode) {
    out.push(renderCodeBoxBottom(width, style, glyphs));
  }
  while (out.length && out[out.length - 1] === "") out.pop();
  while (out.length && out[0] === "") out.shift();
  return out.join("\n");
}
