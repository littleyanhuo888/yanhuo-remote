/**
 * Terminal capability detection and low-level rendering helpers.
 *
 * No third-party dependencies: ANSI styling, East-Asian width calculation,
 * width-aware truncation/padding/wrapping and compact number formatting are
 * implemented here so the event renderer can stay auditable.
 */

export type ColorLevel = "none" | "basic" | "256" | "truecolor";
export type ThemePreference = "system" | "dark" | "light";
export type ResolvedTheme = "dark" | "light";
export type BadgeTone = "brand" | "info" | "success" | "warn" | "danger" | "muted";

export interface TerminalCapabilities {
  /** True when the output stream is an interactive terminal. */
  isTTY: boolean;
  /** Color depth the renderer may use; "none" means emit no escape sequences at all. */
  color: ColorLevel;
  /** Visible columns; always >= 8. */
  width: number;
  /** True when unicode glyphs (bullets, arrows, box drawing) are safe to use. */
  unicode: boolean;
  /** Resolved terminal background theme (dark or light). */
  theme?: ResolvedTheme;
}

interface StreamShape {
  isTTY?: boolean;
  columns?: number;
  write(text: string): unknown;
}

const DEFAULT_WIDTH = 80;
const MIN_WIDTH = 8;

function envHas(env: NodeJS.ProcessEnv, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(env, key);
}

function truthyEnv(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  return normalized !== "" && normalized !== "0" && normalized !== "false" && normalized !== "no" && normalized !== "off";
}

/**
 * Resolve a theme preference ("system" | "dark" | "light") to a concrete palette.
 * When "system", inspects COLORFGBG (xterm convention: "fg;bg" where 7 and 9-15
 * denote light backgrounds) and falls back to "dark".
 */
export function resolveTheme(
  preference?: ThemePreference | string,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedTheme {
  if (preference === "light") return "light";
  if (preference === "dark") return "dark";
  const colorFgBg = env.COLORFGBG?.trim();
  if (colorFgBg) {
    const parts = colorFgBg.split(";");
    const bgRaw = parts[parts.length - 1]?.trim();
    if (bgRaw && /^\d+$/.test(bgRaw)) {
      const bg = Number(bgRaw);
      if (bg === 7 || (bg >= 9 && bg <= 15)) return "light";
      return "dark";
    }
  }
  return "dark";
}

/**
 * Detect terminal capabilities from a stream and environment.
 *
 * Precedence rules:
 *  - NO_COLOR (present, even empty) always wins and disables every escape sequence.
 *  - FORCE_COLOR re-enables color for non-TTY output; values "1"/"2"/"3" select
 *    basic/256/truecolor following the widely used supports-color convention.
 *  - TERM=dumb and non-TTY streams never get color unless FORCE_COLOR is set.
 */
export function detectTerminalCapabilities(
  output: StreamShape,
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<TerminalCapabilities> = {},
): TerminalCapabilities {
  const isTTY = Boolean(output.isTTY);
  const term = (env.TERM ?? "").toLowerCase();
  const colorTerm = (env.COLORTERM ?? "").toLowerCase();

  let color: ColorLevel = "none";
  if (!envHas(env, "NO_COLOR")) {
    const force = truthyEnv(env.FORCE_COLOR);
    if (force) {
      const raw = (env.FORCE_COLOR ?? "").trim();
      color = raw === "3" ? "truecolor" : raw === "2" ? "256" : raw === "1" ? "basic" : "truecolor";
    } else if (isTTY && term !== "dumb") {
      if (colorTerm === "truecolor" || colorTerm === "24bit" || envHas(env, "WT_SESSION")) color = "truecolor";
      else if (term.includes("256color")) color = "256";
      else color = "basic";
    }
  }

  const columns = typeof output.columns === "number" && Number.isFinite(output.columns) ? Math.floor(output.columns) : 0;
  const width = Math.max(MIN_WIDTH, columns > 0 ? columns : DEFAULT_WIDTH);
  const unicode = term !== "dumb";
  const theme = overrides.theme ?? resolveTheme("system", env);

  const capabilities: TerminalCapabilities = { isTTY, color, width, unicode, theme };
  return { ...capabilities, ...overrides };
}

// ---------------------------------------------------------------------------
// ANSI styling
// ---------------------------------------------------------------------------

export interface Style {
  readonly level: ColorLevel;
  readonly theme: ResolvedTheme;
  /** True when any escape sequences will be emitted. */
  readonly enabled: boolean;
  bold(text: string): string;
  dim(text: string): string;
  italic(text: string): string;
  underline(text: string): string;
  red(text: string): string;
  green(text: string): string;
  yellow(text: string): string;
  cyan(text: string): string;
  blue(text: string): string;
  magenta(text: string): string;
  muted(text: string): string;
  border(text: string): string;
  /** Warm low-saturation brand orange used for tool names, headings and accents. */
  brand(text: string): string;
  /** Muted tone reserved for inline code. */
  inlineCode(text: string): string;
  /** Muted green/red used for diff additions/deletions. */
  diffAdd(text: string): string;
  diffDel(text: string): string;
  /** Low-saturation background tints (active in 256/truecolor only). */
  bgDiffAdd(text: string): string;
  bgDiffDel(text: string): string;
  bgSurface(text: string): string;
  bgSelection(text: string): string;
  /** Compact tonal badge helper for status/risk tags. */
  badge(text: string, tone?: BadgeTone): string;
}

function rgb(text: string, r: number, g: number, b: number): string {
  return `\x1b[38;2;${r};${g};${b}m${text}\x1b[39m`;
}

function bgRgb(text: string, r: number, g: number, b: number): string {
  return `\x1b[48;2;${r};${g};${b}m${text}\x1b[49m`;
}

function indexed(text: string, code: number): string {
  return `\x1b[38;5;${code}m${text}\x1b[39m`;
}

function bgIndexed(text: string, code: number): string {
  return `\x1b[48;5;${code}m${text}\x1b[49m`;
}

function basic(code: number): (text: string) => string {
  return (text) => `\x1b[${code}m${text}\x1b[39m`;
}

function attribute(open: number, close: number): (text: string) => string {
  return (text) => `\x1b[${open}m${text}\x1b[${close}m`;
}

function colored(level: ColorLevel, trueColor: [number, number, number], index256: number, basicCode: number): (text: string) => string {
  if (level === "truecolor") return (text) => rgb(text, trueColor[0], trueColor[1], trueColor[2]);
  if (level === "256") return (text) => indexed(text, index256);
  return basic(basicCode);
}

function bgColored(level: ColorLevel, trueColor: [number, number, number], index256: number): (text: string) => string {
  if (level === "truecolor") return (text) => bgRgb(text, trueColor[0], trueColor[1], trueColor[2]);
  if (level === "256") return (text) => bgIndexed(text, index256);
  return passthrough;
}

const passthrough = (text: string): string => text;

/**
 * Create a style object for the given color level and theme. When the level is
 * "none" every function is a pass-through, so callers never need to branch on
 * color support before styling a piece of text.
 */
export function createStyle(level: ColorLevel, theme: ThemePreference = "dark", env: NodeJS.ProcessEnv = process.env): Style {
  const resolved: ResolvedTheme = theme === "system" ? resolveTheme(theme, env) : theme === "light" ? "light" : "dark";
  if (level === "none") {
    return {
      level,
      theme: resolved,
      enabled: false,
      bold: passthrough,
      dim: passthrough,
      italic: passthrough,
      underline: passthrough,
      red: passthrough,
      green: passthrough,
      yellow: passthrough,
      cyan: passthrough,
      blue: passthrough,
      magenta: passthrough,
      muted: passthrough,
      border: passthrough,
      brand: passthrough,
      inlineCode: passthrough,
      diffAdd: passthrough,
      diffDel: passthrough,
      bgDiffAdd: passthrough,
      bgDiffDel: passthrough,
      bgSurface: passthrough,
      bgSelection: passthrough,
      badge: passthrough,
    };
  }

  const bold = attribute(1, 22);
  const dim = attribute(2, 22);
  const italic = attribute(3, 23);
  const underline = attribute(4, 24);

  const isLight = resolved === "light";

  const red = isLight
    ? colored(level, [180, 45, 45], 124, 31)
    : colored(level, [205, 120, 110], 167, 31);
  const green = isLight
    ? colored(level, [35, 118, 52], 28, 32)
    : colored(level, [140, 175, 120], 107, 32);
  const yellow = isLight
    ? colored(level, [148, 98, 12], 130, 33)
    : colored(level, [190, 165, 110], 179, 33);
  const cyan = isLight
    ? colored(level, [20, 112, 120], 30, 36)
    : colored(level, [130, 170, 165], 109, 36);
  const blue = isLight
    ? colored(level, [32, 88, 165], 25, 34)
    : colored(level, [120, 162, 212], 110, 34);
  const magenta = isLight
    ? colored(level, [128, 48, 148], 90, 35)
    : colored(level, [186, 140, 206], 140, 35);
  const muted = level === "basic"
    ? dim
    : isLight
      ? colored(level, [98, 106, 116], 242, 37)
      : colored(level, [142, 148, 158], 245, 37);
  const border = level === "basic"
    ? dim
    : isLight
      ? colored(level, [176, 184, 194], 250, 37)
      : colored(level, [84, 92, 102], 240, 37);
  // Warm low-saturation orange: dark #c98a5e / xterm-173 / yellow;
  // light uses a deeper burnt sienna for crisp contrast on white backgrounds.
  const brand = isLight
    ? colored(level, [168, 78, 22], 130, 33)
    : colored(level, [201, 138, 94], 173, 33);
  const inlineCode = isLight
    ? colored(level, [24, 108, 96], 29, 36)
    : colored(level, [158, 174, 150], 151, 36);
  const diffAdd = isLight
    ? colored(level, [24, 105, 44], 28, 32)
    : colored(level, [140, 175, 120], 107, 32);
  const diffDel = isLight
    ? colored(level, [168, 36, 36], 124, 31)
    : colored(level, [205, 120, 110], 167, 31);

  const bgDiffAdd = isLight
    ? bgColored(level, [226, 244, 228], 194)
    : bgColored(level, [28, 52, 34], 22);
  const bgDiffDel = isLight
    ? bgColored(level, [252, 232, 232], 224)
    : bgColored(level, [62, 30, 32], 52);
  const bgSurface = isLight
    ? bgColored(level, [242, 244, 247], 254)
    : bgColored(level, [36, 40, 46], 236);
  const bgSelection = isLight
    ? bgColored(level, [224, 235, 248], 189)
    : bgColored(level, [48, 60, 76], 238);

  const badge = (text: string, tone: BadgeTone = "brand"): string => {
    switch (tone) {
      case "danger":
        return isLight
          ? bold(level === "basic" ? red(text) : bgColored(level, [252, 226, 226], 224)(red(text)))
          : bold(level === "basic" ? red(text) : bgColored(level, [72, 34, 36], 52)(red(text)));
      case "warn":
        return isLight
          ? bold(level === "basic" ? yellow(text) : bgColored(level, [254, 242, 214], 230)(yellow(text)))
          : bold(level === "basic" ? yellow(text) : bgColored(level, [68, 56, 28], 58)(yellow(text)));
      case "success":
        return isLight
          ? bold(level === "basic" ? green(text) : bgColored(level, [224, 244, 228], 194)(green(text)))
          : bold(level === "basic" ? green(text) : bgColored(level, [30, 56, 36], 22)(green(text)));
      case "info":
        return isLight
          ? bold(level === "basic" ? cyan(text) : bgColored(level, [224, 242, 246], 195)(cyan(text)))
          : bold(level === "basic" ? cyan(text) : bgColored(level, [30, 52, 58], 23)(cyan(text)));
      case "muted":
        return muted(text);
      default:
        return isLight
          ? bold(level === "basic" ? brand(text) : bgColored(level, [250, 234, 222], 223)(brand(text)))
          : bold(level === "basic" ? brand(text) : bgColored(level, [64, 44, 30], 52)(brand(text)));
    }
  };

  return {
    level,
    theme: resolved,
    enabled: true,
    bold,
    dim,
    italic,
    underline,
    red,
    green,
    yellow,
    cyan,
    blue,
    magenta,
    muted,
    border,
    brand,
    inlineCode,
    diffAdd,
    diffDel,
    bgDiffAdd,
    bgDiffDel,
    bgSurface,
    bgSelection,
    badge,
  };
}

// ---------------------------------------------------------------------------
// ANSI-aware string measurement
// ---------------------------------------------------------------------------

// Covers CSI sequences (incl. private markers) and OSC sequences terminated by
// BEL or ST. Sufficient for the sequences emitted here plus common passthrough.
const ANSI_PATTERN = /[\u001B\u009B](?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\))/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

/**
 * Sanitize untrusted text (model output, command output) before printing it
 * to a terminal. Keeps printable characters, newlines and SGR color/style
 * sequences; strips every other ANSI sequence (cursor movement, erase,
 * clipboard, title-setting…) and all C0/C1 control characters. Tabs expand
 * to two spaces so width math stays honest. This is what stops a prompt
 * injection or a misbehaving subprocess from redrawing the user's screen.
 */
export function sanitizeTerminalOutput(text: string): string {
  let out = "";
  const pattern = new RegExp(ANSI_PATTERN.source, "g");
  let match: RegExpExecArray | null;
  let plainStart = 0;
  const pushPlain = (segment: string) => {
    for (const char of segment) {
      const code = char.codePointAt(0) ?? 0;
      if (char === "\n") {
        out += "\n";
      } else if (char === "\t") {
        out += "  ";
      } else if (char === "\r") {
        // dropped: carriage-return repainting has no meaning in printed output
      } else if (code < 32 || (code >= 0x7f && code < 0xa0)) {
        // control characters are dropped entirely
      } else {
        out += char;
      }
    }
  };
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > plainStart) pushPlain(text.slice(plainStart, match.index));
    const sequence = match[0];
    // Only pure SGR sequences survive: digits/semicolons closed by 'm', no
    // private markers (which would allow keyboard-mode or other controls).
    if (/^(?:\x1b\[|\u009b)[0-9;]*m$/.test(sequence)) {
      out += sequence;
    }
    plainStart = match.index + sequence.length;
  }
  if (plainStart < text.length) pushPlain(text.slice(plainStart));
  return out;
}

function isCombining(codePoint: number): boolean {
  return (
    (codePoint >= 0x0300 && codePoint <= 0x036f) ||
    (codePoint >= 0x0483 && codePoint <= 0x0489) ||
    (codePoint >= 0x1ab0 && codePoint <= 0x1aff) ||
    (codePoint >= 0x1dc0 && codePoint <= 0x1dff) ||
    (codePoint >= 0x20d0 && codePoint <= 0x20f0) ||
    (codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
    (codePoint >= 0xfe20 && codePoint <= 0xfe2f)
  );
}

function isZeroWidth(codePoint: number): boolean {
  return (
    codePoint === 0x200b || // zero width space
    codePoint === 0x200c || // ZWNJ
    codePoint === 0x200d || // ZWJ
    codePoint === 0xfeff || // BOM / zero width no-break space
    isCombining(codePoint)
  );
}

function isWide(codePoint: number): boolean {
  return (
    (codePoint >= 0x1100 && codePoint <= 0x115f) || // Hangul Jamo
    (codePoint >= 0x231a && codePoint <= 0x231b) ||
    (codePoint >= 0x2329 && codePoint <= 0x232a) ||
    (codePoint >= 0x23e9 && codePoint <= 0x23ec) ||
    codePoint === 0x23f0 ||
    codePoint === 0x23f3 ||
    (codePoint >= 0x25fd && codePoint <= 0x25fe) ||
    (codePoint >= 0x2614 && codePoint <= 0x2615) ||
    (codePoint >= 0x2648 && codePoint <= 0x2653) ||
    codePoint === 0x267f ||
    codePoint === 0x2693 ||
    codePoint === 0x26a1 ||
    (codePoint >= 0x26aa && codePoint <= 0x26ab) ||
    (codePoint >= 0x26bd && codePoint <= 0x26be) ||
    (codePoint >= 0x26c4 && codePoint <= 0x26c5) ||
    codePoint === 0x26ce ||
    codePoint === 0x26d4 ||
    codePoint === 0x26ea ||
    (codePoint >= 0x26f2 && codePoint <= 0x26f3) ||
    codePoint === 0x26f5 ||
    codePoint === 0x26fa ||
    codePoint === 0x26fd ||
    codePoint === 0x2705 ||
    (codePoint >= 0x270a && codePoint <= 0x270b) ||
    codePoint === 0x2728 ||
    codePoint === 0x274c ||
    codePoint === 0x274e ||
    (codePoint >= 0x2753 && codePoint <= 0x2755) ||
    codePoint === 0x2757 ||
    (codePoint >= 0x2795 && codePoint <= 0x2797) ||
    codePoint === 0x27b0 ||
    codePoint === 0x27bf ||
    (codePoint >= 0x2b1b && codePoint <= 0x2b1c) ||
    codePoint === 0x2b50 ||
    codePoint === 0x2b55 ||
    (codePoint >= 0x2e80 && codePoint <= 0x2ef3) || // CJK radicals, Kangxi
    (codePoint >= 0x2f00 && codePoint <= 0x2fd5) ||
    (codePoint >= 0x2ff0 && codePoint <= 0x2ffb) ||
    (codePoint >= 0x3000 && codePoint <= 0x303e) || // CJK symbols and punctuation
    (codePoint >= 0x3041 && codePoint <= 0x33ff) || // Hiragana..CJK compatibility
    (codePoint >= 0x3400 && codePoint <= 0x4dbf) || // CJK ext A
    (codePoint >= 0x4e00 && codePoint <= 0x9fff) || // CJK unified ideographs
    (codePoint >= 0xa000 && codePoint <= 0xa4c6) ||
    (codePoint >= 0xa960 && codePoint <= 0xa97c) || // Hangul Jamo ext A
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) || // Hangul syllables
    (codePoint >= 0xf900 && codePoint <= 0xfaff) || // CJK compatibility ideographs
    (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe6b) || // CJK compatibility forms
    (codePoint >= 0xff00 && codePoint <= 0xff60) || // fullwidth forms
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f000 && codePoint <= 0x1faff) || // emoji and pictographs
    (codePoint >= 0x20000 && codePoint <= 0x2fffd) || // CJK ext B..
    (codePoint >= 0x30000 && codePoint <= 0x3fffd)
  );
}

/** Terminal cell width of a single Unicode code point. */
export function charWidth(codePoint: number): number {
  if (codePoint === 0) return 0;
  if (codePoint < 32 || (codePoint >= 0x7f && codePoint < 0xa0)) return 0;
  if (isZeroWidth(codePoint)) return 0;
  if (isWide(codePoint)) return 2;
  return 1;
}

/** Visible cell width of a string, ignoring ANSI escape sequences. */
export function stringWidth(text: string): number {
  const plain = stripAnsi(text);
  let width = 0;
  for (const char of plain) {
    width += charWidth(char.codePointAt(0) ?? 0);
  }
  return width;
}

interface ParsedToken {
  text: string;
  width: number;
  ansi: boolean;
}

/**
 * Tokenize a string into ANSI escape sequences (zero width) and printable
 * characters, keeping escape sequences attached to the output as-is.
 */
function tokenize(text: string): ParsedToken[] {
  const tokens: ParsedToken[] = [];
  // Fresh regex instance: shared /g regexes carry lastIndex state, which is
  // fragile when tokenize is re-entered through nested rendering paths.
  const pattern = new RegExp(ANSI_PATTERN.source, "g");
  let match: RegExpExecArray | null;
  let plainStart = 0;
  const pushPlain = (segment: string) => {
    for (const char of segment) {
      tokens.push({ text: char, width: charWidth(char.codePointAt(0) ?? 0), ansi: false });
    }
  };
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > plainStart) pushPlain(text.slice(plainStart, match.index));
    tokens.push({ text: match[0], width: 0, ansi: true });
    plainStart = match.index + match[0].length;
  }
  if (plainStart < text.length) pushPlain(text.slice(plainStart));
  return tokens;
}

/**
 * Truncate a possibly ANSI-styled string to a visible width, appending an
 * ellipsis when truncation happens. Escape sequences are never split, and a
 * reset sequence is appended when the source contained styling.
 */
export function truncateToWidth(text: string, width: number, ellipsis = "…"): string {
  if (width <= 0) return "";
  if (stringWidth(text) <= width) return text;
  const ellipsisWidth = stringWidth(ellipsis);
  if (ellipsisWidth >= width) {
    let fitted = "";
    let used = 0;
    for (const char of ellipsis) {
      const w = charWidth(char.codePointAt(0) ?? 0);
      if (used + w > width) break;
      fitted += char;
      used += w;
    }
    return fitted;
  }
  const budget = Math.max(0, width - ellipsisWidth);
  const tokens = tokenize(text);
  let used = 0;
  let out = "";
  let clipped = false;
  for (const token of tokens) {
    if (token.ansi) {
      out += token.text;
      continue;
    }
    if (token.width === 0) {
      out += token.text;
      continue;
    }
    if (used + token.width > budget) {
      clipped = true;
      break;
    }
    used += token.width;
    out += token.text;
  }
  if (!clipped) return out + ellipsis;
  const hadAnsi = tokens.some((token) => token.ansi);
  return `${out}${ellipsis}${hadAnsi ? "\x1b[0m" : ""}`;
}

/** Pad a possibly ANSI-styled string on the right up to the given width. */
export function padEndToWidth(text: string, width: number, fill = " "): string {
  const missing = width - stringWidth(text);
  return missing > 0 ? text + fill.repeat(missing) : text;
}

function hardSplitToken(token: string, width: number): string[] {
  const pieces: string[] = [];
  const tokens = tokenize(token);
  let current = "";
  let used = 0;
  let hadAnsi = false;
  for (const piece of tokens) {
    if (piece.ansi) {
      current += piece.text;
      hadAnsi = true;
      continue;
    }
    if (piece.width > 0 && used + piece.width > width) {
      pieces.push(current + (hadAnsi ? "\x1b[0m" : ""));
      current = "";
      used = 0;
    }
    used += piece.width;
    current += piece.text;
  }
  if (current) pieces.push(current);
  return pieces.length ? pieces : [""];
}

/**
 * Greedy word wrapping that ignores ANSI escape sequences when measuring and
 * hard-splits words (including unbroken CJK runs) that exceed the width.
 * Whitespace runs in the input collapse to single separating spaces.
 */
export function wrapText(text: string, width: number): string[] {
  const effective = Math.max(1, width);
  const words = text.split(/\s+/).filter((piece) => piece.length > 0);
  const lines: string[] = [];
  let current = "";
  let currentWidth = 0;

  const flush = () => {
    if (current) lines.push(current);
    current = "";
    currentWidth = 0;
  };

  for (const word of words) {
    const wordWidth = stringWidth(word);
    if (wordWidth > effective) {
      // Unbreakable word (or CJK run): flush, then hard-split at the width.
      flush();
      const pieces = hardSplitToken(word, effective);
      const last = pieces.pop() ?? "";
      for (const piece of pieces) lines.push(piece);
      current = last;
      currentWidth = stringWidth(last);
      continue;
    }
    const separator = currentWidth > 0 ? 1 : 0;
    if (currentWidth + separator + wordWidth <= effective) {
      current += (separator ? " " : "") + word;
      currentWidth += separator + wordWidth;
      continue;
    }
    flush();
    current = word;
    currentWidth = wordWidth;
  }
  flush();
  if (!lines.length) lines.push("");
  return lines;
}

// ---------------------------------------------------------------------------
// Glyph sets
// ---------------------------------------------------------------------------

export interface GlyphSet {
  bullet: string;
  bulletList: string;
  branch: string;
  ellipsis: string;
  arrow: string;
  hline: string;
  vline: string;
  dot: string;
  check: string;
  cross: string;
  planDone: string;
  planActive: string;
  planPending: string;
  prompt: string;
  boxTopLeft: string;
  boxTopRight: string;
  boxBottomLeft: string;
  boxBottomRight: string;
  boxTeeLeft: string;
  boxTeeRight: string;
  barFilled: string;
  barEmpty: string;
}

export function glyphsFor(unicode: boolean): GlyphSet {
  if (unicode) {
    return {
      bullet: "●",
      bulletList: "•",
      branch: "└",
      ellipsis: "…",
      arrow: "→",
      hline: "─",
      vline: "│",
      dot: "·",
      check: "✔",
      cross: "✖",
      planDone: "✓",
      planActive: "▸",
      planPending: "○",
      prompt: "❯",
      boxTopLeft: "╭",
      boxTopRight: "╮",
      boxBottomLeft: "╰",
      boxBottomRight: "╯",
      boxTeeLeft: "├",
      boxTeeRight: "┤",
      barFilled: "█",
      barEmpty: "░",
    };
  }
  return {
    bullet: "*",
    bulletList: "-",
    branch: "-",
    ellipsis: "...",
    arrow: "->",
    hline: "-",
    vline: "|",
    dot: "|",
    check: "+",
    cross: "x",
    planDone: "[x]",
    planActive: ">",
    planPending: "[ ]",
    prompt: ">",
    boxTopLeft: "+",
    boxTopRight: "+",
    boxBottomLeft: "+",
    boxBottomRight: "+",
    boxTeeLeft: "+",
    boxTeeRight: "+",
    barFilled: "#",
    barEmpty: "-",
  };
}

// ---------------------------------------------------------------------------
// Terminal window title (OSC 0)
// ---------------------------------------------------------------------------

export function formatWindowTitle(title: string): string {
  const clean = title.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
  return `\x1b]0;${clean}\x07`;
}

export class TerminalTitleController {
  private active = false;
  private pushed = false;

  constructor(
    private readonly output: StreamShape,
    private readonly capabilities: TerminalCapabilities,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  get enabled(): boolean {
    const term = (this.env.TERM ?? "").toLowerCase();
    return this.capabilities.isTTY && term !== "dumb" && this.capabilities.unicode;
  }

  set(title: string): void {
    if (!this.enabled) return;
    try {
      if (!this.pushed) {
        this.output.write("\x1b[22;0t");
        this.pushed = true;
      }
      this.output.write(formatWindowTitle(title));
      this.active = true;
    } catch {
      // Window title updates are purely cosmetic and must never crash the CLI.
    }
  }

  restore(): void {
    if (!this.active && !this.pushed) return;
    this.active = false;
    try {
      if (this.pushed) {
        this.output.write("\x1b[23;0t");
        this.pushed = false;
      }
    } catch {
      // Ignore closed/destroyed streams on teardown.
    }
  }
}

// ---------------------------------------------------------------------------
// Compact number / duration formatting
// ---------------------------------------------------------------------------

/** Format a token count compactly: 999, 1.2k, 12k, 1.5M. */
export function formatTokenCount(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "0";
  if (value < 1000) return String(Math.round(value));
  const trimZeros = (text: string) => text.replace(/\.0+([kM])$/, "$1");
  if (value < 10_000) return trimZeros(`${(value / 1000).toFixed(1)}k`);
  if (value < 1_000_000) return `${Math.round(value / 1000)}k`;
  if (value < 10_000_000) return trimZeros(`${(value / 1_000_000).toFixed(1)}M`);
  return `${Math.round(value / 1_000_000)}M`;
}

/** Format a millisecond duration: 320ms, 1.5s, 3s, 42s, 2m 5s. */
export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 10_000) return `${(ms / 1000).toFixed(1).replace(/\.0$/, "")}s`;
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms - minutes * 60_000) / 1000);
  return `${minutes}m ${seconds}s`;
}

/** Parse an ISO timestamp into epoch milliseconds, or null when invalid. */
export function parseIsoMs(value: string | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}
