export interface ParsedMarkdownFrontmatter {
  attributes: Record<string, string>;
  body: string;
  bodyStart: number;
  hasFrontmatter: boolean;
}

interface SourceLine {
  raw: string;
  start: number;
  next: number;
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function scanLines(text: string): SourceLine[] {
  const lines: SourceLine[] = [];
  let position = 0;
  while (position < text.length) {
    const newline = text.indexOf("\n", position);
    const end = newline === -1 ? text.length : newline;
    let raw = text.slice(position, end);
    if (raw.endsWith("\r")) raw = raw.slice(0, -1);
    const next = newline === -1 ? text.length : newline + 1;
    lines.push({ raw, start: position, next });
    position = next;
  }
  if (text.length === 0) lines.push({ raw: "", start: 0, next: 0 });
  return lines;
}

function stripYamlComment(value: string): string {
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    if (quote === '"') {
      if (char === "\\") index++;
      else if (char === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (char === "'" && value[index + 1] === "'") index++;
      else if (char === "'") quote = null;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === "#" && (index === 0 || /\s/.test(value[index - 1] ?? ""))) {
      return value.slice(0, index).trimEnd();
    }
  }
  return value.trimEnd();
}

function parseScalar(rawValue: string): string {
  const value = stripYamlComment(rawValue).trim();
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed = JSON.parse(value) as unknown;
      return typeof parsed === "string" ? parsed : value.slice(1, -1);
    } catch {
      return value.slice(1, -1).replace(/\\(["\\])/g, "$1");
    }
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return value;
}

function indentationWidth(line: string): number {
  const match = /^\s*/.exec(line);
  return match?.[0].length ?? 0;
}

function foldBlockLines(lines: string[]): string {
  let output = "";
  for (const line of lines) {
    if (!line.trim()) {
      output = output.replace(/[ ]+$/g, "");
      if (!output.endsWith("\n")) output += "\n";
      continue;
    }
    if (!output || output.endsWith("\n")) output += line;
    else output += ` ${line}`;
  }
  return output;
}

function parseBlockScalar(lines: SourceLine[], startIndex: number, parentIndent: number, folded: boolean): { value: string; nextIndex: number } {
  const collected: string[] = [];
  let index = startIndex;
  while (index < lines.length) {
    const raw = lines[index]?.raw ?? "";
    if (raw.trim() && indentationWidth(raw) <= parentIndent) break;
    collected.push(raw);
    index++;
  }
  const nonBlankIndents = collected.filter((line) => line.trim()).map(indentationWidth);
  const strip = nonBlankIndents.length ? Math.min(...nonBlankIndents) : parentIndent + 1;
  const normalized = collected.map((line) => {
    if (!line.trim()) return "";
    return line.slice(Math.min(strip, line.length));
  });
  while (normalized.length > 0 && !normalized[normalized.length - 1]?.trim()) normalized.pop();
  return {
    value: folded ? foldBlockLines(normalized).trim() : normalized.join("\n").trim(),
    nextIndex: index,
  };
}

function parseAttributes(lines: SourceLine[]): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index]?.raw ?? "";
    if (!raw.trim() || raw.trimStart().startsWith("#")) continue;
    const match = /^(\s*)([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(raw);
    if (!match) continue;
    const parentIndent = match[1]?.length ?? 0;
    const key = (match[2] ?? "").toLowerCase();
    const rawValue = match[3] ?? "";
    const blockMatch = /^([|>])(?:[+-]?)\s*$/.exec(rawValue);
    if (blockMatch) {
      const parsed = parseBlockScalar(lines, index + 1, parentIndent, blockMatch[1] === ">");
      attributes[key] = parsed.value;
      index = Math.max(index, parsed.nextIndex - 1);
    } else {
      attributes[key] = parseScalar(rawValue);
    }
  }
  return attributes;
}

export function parseMarkdownFrontmatter(input: string): ParsedMarkdownFrontmatter {
  const text = stripBom(input);
  const lines = scanLines(text);
  if ((lines[0]?.raw.trim() ?? "") !== "---") {
    return { attributes: {}, body: text, bodyStart: 0, hasFrontmatter: false };
  }

  let closingIndex = -1;
  const searchLimit = Math.min(lines.length, 1000);
  for (let index = 1; index < searchLimit; index++) {
    const marker = lines[index]?.raw.trim();
    if (marker === "---" || marker === "...") {
      closingIndex = index;
      break;
    }
  }
  if (closingIndex === -1) {
    return { attributes: {}, body: text, bodyStart: 0, hasFrontmatter: false };
  }

  const bodyStart = lines[closingIndex]?.next ?? text.length;
  return {
    attributes: parseAttributes(lines.slice(1, closingIndex)),
    body: text.slice(bodyStart),
    bodyStart,
    hasFrontmatter: true,
  };
}

export interface SkillMarkdownMetadata {
  attributes: Record<string, string>;
  name?: string;
  description?: string;
  bodyStart: number;
  hasFrontmatter: boolean;
}

export function firstBodyLine(body: string, maxChars = 180): string {
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine
      .replace(/^\s{0,3}#{1,6}\s+/, "")
      .replace(/^\s*[-*+]\s+/, "")
      .replace(/^\s*\d+[.)]\s+/, "")
      .trim();
    if (!line || line.startsWith("<!--")) continue;
    return line.length <= maxChars ? line : `${line.slice(0, maxChars)}…`;
  }
  return "";
}

export function parseSkillMarkdownMetadata(input: string): SkillMarkdownMetadata {
  const parsed = parseMarkdownFrontmatter(input);
  const name = parsed.attributes.name?.trim();
  const description = parsed.attributes.description?.trim();
  return {
    attributes: parsed.attributes,
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    bodyStart: parsed.bodyStart,
    hasFrontmatter: parsed.hasFrontmatter,
  };
}
