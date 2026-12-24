import { describe, expect, test } from "bun:test";
import type { AgentEvent, TokenUsage } from "../../packages/shared/src/index";
import {
  HumanEventRenderer,
  JsonEventRenderer,
  condenseDiffLines,
  detectTerminalCapabilities,
  formatDiffTotals,
  formatDurationMs,
  formatStatusBar,
  formatTokenCount,
  parseDiffSummary,
  renderMarkdown,
  renderUnifiedDiff,
  sanitizeTerminalOutput,
  stringWidth,
  stripAnsi,
  summarizeToolInput,
  truncateToWidth,
  wrapText,
  createStyle,
  glyphsFor,
  type TerminalCapabilities,
} from "../../apps/cli/src/render";

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

interface Capture {
  stream: NodeJS.WritableStream;
  text(): string;
  lines(): string[];
  setTTY(columns: number): void;
}

function makeCapture(): Capture {
  const chunks: string[] = [];
  const backing = {
    isTTY: false as boolean,
    columns: undefined as number | undefined,
    write(text: string) {
      chunks.push(String(text));
      return true;
    },
  };
  return {
    stream: backing as unknown as NodeJS.WritableStream,
    text: () => chunks.join(""),
    lines: () => chunks.join("").replace(/\r\n/g, "\n").split("\n").filter((line) => line.length > 0),
    setTTY(columns: number) {
      backing.isTTY = true;
      backing.columns = columns;
    },
  };
}

function richCapture(columns = 80): Capture {
  const capture = makeCapture();
  capture.setTTY(columns);
  return capture;
}

function richUnicodeTerminal(overrides: Partial<TerminalCapabilities> = {}): Partial<TerminalCapabilities> {
  return { isTTY: true, color: "none", unicode: true, ...overrides };
}

function richAsciiTerminal(overrides: Partial<TerminalCapabilities> = {}): Partial<TerminalCapabilities> {
  return { isTTY: true, color: "none", unicode: false, ...overrides };
}

const iso = (ms: number) => new Date(ms).toISOString();
const BASE = 1_700_000_000_000;

function delta(turnId: string, messageId: string, text: string, atMs = BASE): AgentEvent {
  return { type: "message.delta", sessionId: "s", turnId, messageId, delta: text, kind: "text", at: iso(atMs) };
}

function messageCompleted(turnId: string, messageId: string, text: string, atMs = BASE): AgentEvent {
  return { type: "message.completed", sessionId: "s", turnId, messageId, text, at: iso(atMs) };
}

function turnStarted(turnId: string, atMs = BASE): AgentEvent {
  return { type: "turn.started", sessionId: "s", turnId, at: iso(atMs) };
}

function turnCompleted(turnId: string, usage: TokenUsage, text = "", atMs = BASE): AgentEvent {
  return { type: "turn.completed", sessionId: "s", turnId, stopReason: "end_turn", text, usage, at: iso(atMs) };
}

function toolStarted(name: string, input: unknown, atMs = BASE, toolCallId = "call-1"): AgentEvent {
  return { type: "tool.started", sessionId: "s", turnId: "t", toolCallId, name, input, at: iso(atMs) };
}

function toolCompletedEvent(
  name: string,
  input: unknown,
  output: string,
  extra: { diff?: string; isError?: boolean; atMs?: number; toolCallId?: string } = {},
): AgentEvent {
  return {
    type: "tool.completed",
    sessionId: "s",
    turnId: "t",
    toolCallId: extra.toolCallId ?? "call-1",
    name,
    input,
    output,
    ...(extra.diff !== undefined ? { diff: extra.diff } : {}),
    ...(extra.isError !== undefined ? { isError: extra.isError } : {}),
    at: iso(extra.atMs ?? BASE),
  };
}

const SAMPLE_DIFF = `--- a/hello.txt
+++ b/hello.txt
@@ -1,3 +1,4 @@
 line one
-old line
+new line
+extra line
 line three
`;

const MULTI_FILE_DIFF = `--- a/one.txt
+++ b/one.txt
@@ -1,1 +1,1 @@
-a
+b
--- /dev/null
+++ b/new.txt
@@ -0,0 +1,2 @@
+first
+second
--- a/gone.txt
+++ /dev/null
@@ -1,1 +0,0 @@
-bye
`;

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let index = 0;
  while ((index = haystack.indexOf(needle, index)) !== -1) {
    count += 1;
    index += needle.length;
  }
  return count;
}

// ---------------------------------------------------------------------------
// terminal detection
// ---------------------------------------------------------------------------

describe("terminal capability detection", () => {
  const ttyStream = { isTTY: true, columns: 100, write: () => true };
  const pipeStream = { isTTY: false, write: () => true };

  test("NO_COLOR disables color even when empty, and wins over FORCE_COLOR", () => {
    expect(detectTerminalCapabilities(ttyStream, { NO_COLOR: "1", TERM: "xterm-256color" }).color).toBe("none");
    expect(detectTerminalCapabilities(ttyStream, { NO_COLOR: "", TERM: "xterm-256color" }).color).toBe("none");
    expect(detectTerminalCapabilities(ttyStream, { NO_COLOR: "1", FORCE_COLOR: "3", TERM: "xterm-256color" }).color).toBe("none");
  });

  test("color depth follows COLORTERM and TERM", () => {
    expect(detectTerminalCapabilities(ttyStream, { COLORTERM: "truecolor" }).color).toBe("truecolor");
    expect(detectTerminalCapabilities(ttyStream, { TERM: "xterm-256color" }).color).toBe("256");
    expect(detectTerminalCapabilities(ttyStream, { TERM: "xterm" }).color).toBe("basic");
    expect(detectTerminalCapabilities(ttyStream, { WT_SESSION: "abc" }).color).toBe("truecolor");
  });

  test("TERM=dumb and non-TTY streams get no color, and TERM=dumb disables unicode", () => {
    const dumb = detectTerminalCapabilities(ttyStream, { TERM: "dumb" });
    expect(dumb.color).toBe("none");
    expect(dumb.unicode).toBe(false);
    expect(dumb.isTTY).toBe(true);

    const pipe = detectTerminalCapabilities(pipeStream, { TERM: "xterm-256color" });
    expect(pipe.color).toBe("none");
    expect(pipe.isTTY).toBe(false);
    expect(pipe.unicode).toBe(true);
  });

  test("FORCE_COLOR re-enables color for pipes with level digits", () => {
    expect(detectTerminalCapabilities(pipeStream, { FORCE_COLOR: "1" }).color).toBe("basic");
    expect(detectTerminalCapabilities(pipeStream, { FORCE_COLOR: "2" }).color).toBe("256");
    expect(detectTerminalCapabilities(pipeStream, { FORCE_COLOR: "3" }).color).toBe("truecolor");
    expect(detectTerminalCapabilities(pipeStream, { FORCE_COLOR: "true" }).color).toBe("truecolor");
    expect(detectTerminalCapabilities(pipeStream, { FORCE_COLOR: "0" }).color).toBe("none");
  });

  test("width comes from columns with a floor of 8 and default 80", () => {
    expect(detectTerminalCapabilities(ttyStream, {}).width).toBe(100);
    expect(detectTerminalCapabilities(pipeStream, {}).width).toBe(80);
    expect(detectTerminalCapabilities({ isTTY: true, columns: 4, write: () => true }, {}).width).toBe(8);
  });
});

// ---------------------------------------------------------------------------
// NO_COLOR end to end
// ---------------------------------------------------------------------------

describe("NO_COLOR end-to-end rendering", () => {
  const ENV_KEYS = ["NO_COLOR", "FORCE_COLOR", "TERM", "COLORTERM", "WT_SESSION"] as const;

  function renderWithEnv(env: Record<string, string>, terminalOverrides?: Partial<TerminalCapabilities>): string {
    // The renderer reads process.env at construction time; overlay the test env.
    const saved: Record<string, string | undefined> = {};
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      if (key in env) process.env[key] = env[key];
      else delete process.env[key];
    }
    const out = richCapture(80);
    try {
      const renderer = new HumanEventRenderer({ output: out.stream, ...(terminalOverrides ? { terminal: terminalOverrides } : {}) });
      renderer.handle(toolStarted("write_file", { path: "hello.txt" }, BASE));
      renderer.handle(toolCompletedEvent("write_file", { path: "hello.txt" }, "wrote 6 bytes", { atMs: BASE + 1500 }));
      return out.text();
    } finally {
      for (const key of ENV_KEYS) {
        const value = saved[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  test("color TTY output contains ANSI brand sequences", () => {
    const text = renderWithEnv({ COLORTERM: "truecolor" });
    expect(text).toContain("\x1b[");
    expect(text).toContain("38;2;201;138;94");
  });

  test("NO_COLOR output contains no ANSI escapes anywhere", () => {
    const text = renderWithEnv({ NO_COLOR: "1", COLORTERM: "truecolor" });
    expect(text).not.toContain("\x1b");
    expect(text).toContain("write_file");
    expect(text).toContain("hello.txt");
  });

  test("explicit terminal override forces plain behavior regardless of env", () => {
    const text = renderWithEnv({ COLORTERM: "truecolor" }, { color: "none" });
    expect(text).not.toContain("\x1b");
  });
});

// ---------------------------------------------------------------------------
// streaming dedup
// ---------------------------------------------------------------------------

describe("streaming text dedup", () => {
  test("streamed text plus completion prints the message exactly once", () => {
    const out = richCapture(80);
    const renderer = new HumanEventRenderer({ output: out.stream, terminal: { color: "none" } });
    renderer.handle(turnStarted("t1"));
    renderer.handle(delta("t1", "m1", "Hello, "));
    renderer.handle(delta("t1", "m1", "world"));
    renderer.handle(messageCompleted("t1", "m1", "Hello, world"));
    renderer.handle(turnCompleted("t1", { inputTokens: 1, outputTokens: 1 }, "Hello, world"));
    renderer.finish();
    expect(countOccurrences(out.text(), "Hello, world")).toBe(1);
    expect(countOccurrences(out.text(), "Hello, Hello")).toBe(0);
    // The plain text appears contiguously because the completion added nothing.
    expect(out.text().startsWith("Hello, world\n")).toBe(true);
  });

  test("unstreamed completion prints once and turn end does not repeat it", () => {
    const out = richCapture(80);
    const renderer = new HumanEventRenderer({ output: out.stream, terminal: { color: "none" } });
    renderer.handle(turnStarted("t1"));
    renderer.handle(messageCompleted("t1", "m1", "a complete answer"));
    renderer.handle(turnCompleted("t1", { inputTokens: 1, outputTokens: 1 }, "a complete answer"));
    expect(countOccurrences(out.text(), "a complete answer")).toBe(1);
  });

  test("only the unstreamed suffix is appended when completion extends the stream", () => {
    const out = makeCapture();
    const renderer = new HumanEventRenderer({ output: out.stream });
    renderer.handle(delta("t1", "m1", "abc"));
    renderer.handle(messageCompleted("t1", "m1", "abcdef"));
    expect(out.text()).toBe("abcdef\n");
    expect(countOccurrences(out.text(), "abc")).toBe(1);
  });

  test("divergent completion never reprints the streamed prefix", () => {
    const out = makeCapture();
    const renderer = new HumanEventRenderer({ output: out.stream });
    renderer.handle(delta("t1", "m1", "streamed-"));
    renderer.handle(delta("t1", "m1", "text"));
    renderer.handle(messageCompleted("t1", "m1", "totally different"));
    expect(out.text()).toBe("streamed-text\n");
  });

  test("turn.completed text prints when the turn produced no message output", () => {
    const out = makeCapture();
    const renderer = new HumanEventRenderer({ output: out.stream });
    renderer.handle(turnCompleted("t1", { inputTokens: 1, outputTokens: 1 }, "fallback text"));
    expect(countOccurrences(out.text(), "fallback text")).toBe(1);
  });

  test("interleaved tool lines close an open assistant line exactly once", () => {
    const out = makeCapture();
    const renderer = new HumanEventRenderer({ output: out.stream });
    renderer.handle(delta("t1", "m1", "partial"));
    renderer.handle(toolStarted("run_command", { command: "ls" }, BASE));
    const lines = out.lines();
    expect(lines[0]).toBe("partial");
    expect(lines[1]).toContain("[tool] run_command started");
    // Exactly one newline was injected between them.
    expect(out.text().startsWith("partial\n[tool]")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// diff parsing and stats
// ---------------------------------------------------------------------------

describe("diff parsing", () => {
  test("per-file add/remove counts, creation and deletion markers", () => {
    const summary = parseDiffSummary(MULTI_FILE_DIFF);
    expect(summary.files.length).toBe(3);
    expect(summary.files[0]).toMatchObject({ path: "one.txt", added: 1, removed: 1, isNew: false, isDeleted: false });
    expect(summary.files[1]).toMatchObject({ path: "new.txt", added: 2, removed: 0, isNew: true });
    expect(summary.files[2]).toMatchObject({ path: "gone.txt", added: 0, removed: 1, isDeleted: true });
    expect(summary.added).toBe(3);
    expect(summary.removed).toBe(2);
    expect(formatDiffTotals(summary)).toBe("+3 -2 · 3 files");
  });

  test("single file totals omit the file count", () => {
    const summary = parseDiffSummary(SAMPLE_DIFF);
    expect(summary.files.length).toBe(1);
    expect(summary.added).toBe(2);
    expect(summary.removed).toBe(1);
    expect(formatDiffTotals(summary)).toBe("+2 -1");
  });

  test("condensed lines drop noise metadata but keep file headers and hunks", () => {
    const condensed = condenseDiffLines(SAMPLE_DIFF);
    expect(condensed.some((line) => line.text.includes("--- a/hello.txt"))).toBe(false);
    expect(condensed[0]).toMatchObject({ kind: "file", text: "hello.txt" });
    expect(condensed.some((line) => line.kind === "hunk")).toBe(true);
    expect(condensed.filter((line) => line.kind === "add").length).toBe(2);
    expect(condensed.filter((line) => line.kind === "del").length).toBe(1);
    expect(condensed.filter((line) => line.kind === "context").length).toBe(2);
  });

  test("condensed lines mark new and deleted files in their headers", () => {
    const condensed = condenseDiffLines(MULTI_FILE_DIFF);
    const files = condensed.filter((line) => line.kind === "file").map((line) => line.text);
    expect(files).toEqual(["one.txt", "new.txt (new)", "gone.txt (deleted)"]);
  });

  test("malformed input degrades to best-effort counting without throwing", () => {
    const summary = parseDiffSummary("garbage\n+loose add\n-loose del\n");
    expect(summary.added).toBe(1);
    expect(summary.removed).toBe(1);
    expect(summary.files.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// tool status rendering
// ---------------------------------------------------------------------------

describe("tool status rendering", () => {
  test("plain mode keeps the stable bracketed format", () => {
    const out = makeCapture();
    const renderer = new HumanEventRenderer({ output: out.stream, showTurnSummary: true });
    renderer.handle(toolStarted("write_file", { path: "hello.txt", content: "hi" }, BASE));
    renderer.handle(toolCompletedEvent("write_file", { path: "hello.txt" }, "wrote 2 bytes", { diff: SAMPLE_DIFF, atMs: BASE + 1500 }));
    const text = out.text();
    expect(text).toContain("[tool] write_file started hello.txt");
    expect(text).toContain("[tool] write_file completed");
    expect(text).toContain("diff:");
    expect(text).toContain("diff: +2 -1 in 1 file");
    expect(text).not.toContain("\x1b");
  });

  test("rich mode renders bullet, name, target, duration and diff stats", () => {
    const out = richCapture(80);
    const renderer = new HumanEventRenderer({ output: out.stream, terminal: richUnicodeTerminal() });
    renderer.handle(toolStarted("write_file", { path: "hello.txt" }, BASE));
    renderer.handle(toolCompletedEvent("write_file", { path: "hello.txt" }, "wrote 2 bytes", { diff: SAMPLE_DIFF, atMs: BASE + 1500 }));
    const lines = out.lines();
    expect(lines[0]).toContain("● write_file");
    expect(lines[0]).toContain("hello.txt");
    expect(lines[1]).toContain("done");
    expect(lines[1]).toContain("1.5s");
    expect(lines[1]).toContain("+2");
    expect(lines[1]).toContain("-1");
    // diff body follows with file header and colored-independent sign column
    expect(lines.some((line) => line.includes("+new line"))).toBe(true);
    expect(lines.some((line) => line.includes("-old line"))).toBe(true);
  });

  test("failed tools are reported as failed in both modes", () => {
    const plain = makeCapture();
    const plainRenderer = new HumanEventRenderer({ output: plain.stream });
    plainRenderer.handle(toolCompletedEvent("run_command", { command: "boom" }, "exploded", { isError: true }));
    expect(plain.text()).toContain("[tool] run_command failed");

    const rich = richCapture(80);
    const richRenderer = new HumanEventRenderer({ output: rich.stream, terminal: richUnicodeTerminal() });
    richRenderer.handle(toolStarted("run_command", { command: "boom" }, BASE));
    richRenderer.handle(toolCompletedEvent("run_command", { command: "boom" }, "exploded", { isError: true, atMs: BASE + 800 }));
    expect(rich.text()).toContain("failed");
    expect(rich.text()).toContain("800ms");
    expect(rich.text()).toContain("exploded");
  });

  test("rich output excerpts are capped with a remainder note", () => {
    const rich = richCapture(80);
    const renderer = new HumanEventRenderer({ output: rich.stream, terminal: richUnicodeTerminal() });
    const longOutput = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n");
    renderer.handle(toolCompletedEvent("run_command", { command: "ls" }, longOutput, {}));
    const lines = rich.lines();
    const outputLines = lines.filter((line) => /^    line \d/.test(line));
    expect(outputLines.length).toBe(4);
    expect(lines.some((line) => line.includes("6 more lines"))).toBe(true);
  });

  test("rich diff bodies are capped with a remainder note", () => {
    const rich = richCapture(80);
    const renderer = new HumanEventRenderer({ output: rich.stream, terminal: richUnicodeTerminal() });
    const adds = Array.from({ length: 30 }, (_, index) => `+added ${index + 1}`).join("\n");
    const diff = `--- a/big.txt\n+++ b/big.txt\n@@ -0,0 +1,30 @@\n${adds}\n`;
    renderer.handle(toolCompletedEvent("write_file", { path: "big.txt" }, "", { diff }));
    const lines = rich.lines();
    expect(lines.filter((line) => line.includes("+added")).length).toBeLessThan(30);
    expect(lines.some((line) => line.includes("more diff lines"))).toBe(true);
  });

  test("command input summarizes the command line, file input the path", () => {
    const rich = richCapture(80);
    const renderer = new HumanEventRenderer({ output: rich.stream, terminal: richUnicodeTerminal() });
    renderer.handle(toolStarted("run_command", { command: "npm test --watch" }, BASE));
    expect(rich.lines()[0]).toContain("npm test --watch");
    const rich2 = richCapture(80);
    const renderer2 = new HumanEventRenderer({ output: rich2.stream, terminal: richUnicodeTerminal() });
    renderer2.handle(toolStarted("edit_file", { path: "src/index.ts", old_text: "a", new_text: "b" }, BASE));
    expect(rich2.lines()[0]).toContain("src/index.ts");
    expect(rich2.lines()[0]).not.toContain("old_text");
  });

  test("parallel tool calls track durations independently by toolCallId", () => {
    const rich = richCapture(80);
    const renderer = new HumanEventRenderer({ output: rich.stream, terminal: richUnicodeTerminal() });
    renderer.handle(toolStarted("run_command", { command: "slow" }, BASE, "call-a"));
    renderer.handle(toolStarted("run_command", { command: "fast" }, BASE + 100, "call-b"));
    // fast finishes first, slow finishes later
    renderer.handle(toolCompletedEvent("run_command", { command: "fast" }, "ok", { atMs: BASE + 600, toolCallId: "call-b" }));
    renderer.handle(toolCompletedEvent("run_command", { command: "slow" }, "ok", { atMs: BASE + 3000, toolCallId: "call-a" }));
    const lines = rich.lines();
    const fastDone = lines.find((line) => line.includes("done") && line.includes("500ms"));
    const slowDone = lines.find((line) => line.includes("done") && line.includes("3s"));
    expect(fastDone).toBeTruthy();
    expect(slowDone).toBeTruthy();
    // completion order follows event order, not start order
    expect(lines.indexOf(fastDone!)).toBeLessThan(lines.indexOf(slowDone!));
  });
});

// ---------------------------------------------------------------------------
// CJK width handling
// ---------------------------------------------------------------------------

describe("East-Asian width handling", () => {
  test("stringWidth counts CJK as two cells and ASCII as one", () => {
    expect(stringWidth("abc")).toBe(3);
    expect(stringWidth("中文")).toBe(4);
    expect(stringWidth("中文测试")).toBe(8);
    expect(stringWidth("ab中文")).toBe(6);
    expect(stringWidth("你好，世界")).toBe(10);
    expect(stringWidth("")).toBe(0);
  });

  test("stringWidth ignores ANSI escapes", () => {
    expect(stringWidth("\x1b[1mabc\x1b[22m")).toBe(3);
    expect(stringWidth("\x1b[38;5;173m中文\x1b[39m")).toBe(4);
  });

  test("truncateToWidth never splits a wide character", () => {
    expect(truncateToWidth("ab中文cd", 5, "…")).toBe("ab中…");
    expect(truncateToWidth("ab中", 3, "…")).toBe("ab…");
    expect(stringWidth(truncateToWidth("x".repeat(30), 10, "…"))).toBeLessThanOrEqual(10);
  });

  test("truncateToWidth passes through strings that fit", () => {
    expect(truncateToWidth("short", 10, "…")).toBe("short");
    expect(truncateToWidth("中文", 4, "…")).toBe("中文");
  });

  test("wrapText hard-splits unbroken CJK runs at the width", () => {
    const wrapped = wrapText("中".repeat(10), 6);
    expect(wrapped.length).toBeGreaterThan(1);
    for (const line of wrapped) expect(stringWidth(line)).toBeLessThanOrEqual(6);
  });

  test("combining marks and zero-width joiners are zero cells", () => {
    expect(stringWidth("é")).toBe(1); // "e" + U+0301 combining acute
    expect(stringWidth("‍")).toBe(0); // U+200D zero width joiner alone
    expect(stringWidth("中文")).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// narrow width adaptation
// ---------------------------------------------------------------------------

describe("narrow terminal widths", () => {
  test("all chrome lines fit within 24 columns", () => {
    const out = richCapture(24);
    const renderer = new HumanEventRenderer({ output: out.stream, terminal: richUnicodeTerminal() });
    renderer.handle(toolStarted("write_file", { path: "some/very/deeply/nested/path/file.txt" }, BASE));
    renderer.handle(
      toolCompletedEvent("write_file", { path: "x" }, "some fairly long output line that will not fit", {
        diff: SAMPLE_DIFF,
        atMs: BASE + 1500,
      }),
    );
    renderer.handle(turnStarted("t1", BASE));
    renderer.handle(turnCompleted("t1", { inputTokens: 123456, outputTokens: 9876 }, "", BASE + 6200));
    renderer.finish();
    for (const line of out.lines()) {
      expect(stringWidth(line)).toBeLessThanOrEqual(24);
    }
  });

  test("truncation ellipsis appears on overlong tool targets", () => {
    const out = richCapture(24);
    const renderer = new HumanEventRenderer({ output: out.stream, terminal: richUnicodeTerminal() });
    renderer.handle(toolStarted("write_file", { path: "some/very/deeply/nested/path/file.txt" }, BASE));
    expect(out.lines()[0]).toContain("…");
  });

  test("markdown rendering wraps within narrow widths including CJK", () => {
    const style = createStyle("none");
    const glyphs = glyphsFor(true);
    const rendered = renderMarkdown("这是一个很长很长的中文段落，需要在终端宽度内正确换行显示，不能超出边界。", {
      width: 20,
      style,
      glyphs,
    });
    for (const line of rendered.split("\n")) {
      expect(stringWidth(line)).toBeLessThanOrEqual(20);
    }
    const english = renderMarkdown("This is a fairly long English paragraph that should wrap cleanly within the terminal width.", {
      width: 20,
      style,
      glyphs,
    });
    expect(english.split("\n").length).toBeGreaterThan(2);
    for (const line of english.split("\n")) expect(stringWidth(line)).toBeLessThanOrEqual(20);
  });
});

// ---------------------------------------------------------------------------
// turn summaries
// ---------------------------------------------------------------------------

describe("turn summary", () => {
  test("rich summary carries duration, tokens and context window usage", () => {
    const out = richCapture(100);
    const renderer = new HumanEventRenderer({ output: out.stream, terminal: { color: "none" }, showTurnSummary: true });
    renderer.handle(turnStarted("t1", BASE));
    renderer.handle({
      type: "usage.updated",
      sessionId: "s",
      turnId: "t1",
      usage: { inputTokens: 4500, outputTokens: 300 },
      contextTokens: 4500,
      contextWindow: 128000,
      at: iso(BASE + 1000),
    });
    renderer.handle(turnCompleted("t1", { inputTokens: 1234, outputTokens: 340 }, "", BASE + 6200));
    const summary = out.lines().at(-1) ?? "";
    expect(summary).toContain("end_turn");
    expect(summary).toContain("6.2s");
    expect(summary).toContain("in 1.2k");
    expect(summary).toContain("out 340");
    expect(summary).toContain("ctx 4.5k/128k (4%)");
  });

  test("plain summary keeps exact legacy usage numbers", () => {
    const out = makeCapture();
    const renderer = new HumanEventRenderer({ output: out.stream, showTurnSummary: true });
    renderer.handle(turnCompleted("t1", { inputTokens: 12, outputTokens: 4, totalTokens: 16 }, ""));
    expect(out.text()).toContain("[turn] end_turn");
    expect(out.text()).toContain("[usage] input 12, output 4, total 16");
  });

  test("showTurnSummary=false suppresses the summary but prints text", () => {
    const out = makeCapture();
    const renderer = new HumanEventRenderer({ output: out.stream, showTurnSummary: false });
    renderer.handle(turnCompleted("t1", { inputTokens: 12, outputTokens: 4 }, "some answer"));
    expect(out.text()).toContain("some answer");
    expect(out.text()).not.toContain("[usage]");
    expect(out.text()).not.toContain("end_turn");
  });

  test("failed turns surface the error and usage", () => {
    const out = makeCapture();
    const renderer = new HumanEventRenderer({ output: out.stream });
    renderer.handle({ type: "turn.failed", sessionId: "s", turnId: "t1", error: "model exploded", usage: { inputTokens: 3, outputTokens: 1 }, at: iso(BASE) });
    expect(out.text()).toContain("[turn] failed: model exploded");
    expect(out.text()).toContain("[usage] input 3, output 1, total 4");
  });

  test("narrow widths drop optional summary segments before truncating", () => {
    const out = richCapture(36);
    const renderer = new HumanEventRenderer({ output: out.stream, terminal: richUnicodeTerminal(), showTurnSummary: true });
    renderer.handle(turnStarted("t1", BASE));
    renderer.handle({
      type: "usage.updated",
      sessionId: "s",
      turnId: "t1",
      usage: { inputTokens: 4500, outputTokens: 300 },
      contextTokens: 4500,
      contextWindow: 128000,
      at: iso(BASE + 1000),
    });
    renderer.handle(turnCompleted("t1", { inputTokens: 1234, outputTokens: 340, cachedReadTokens: 500 }, "", BASE + 6200));
    const summary = out.lines().at(-1) ?? "";
    expect(stringWidth(summary)).toBeLessThanOrEqual(36);
    // optional segments are dropped, keeping essentials intact without truncation
    expect(summary).not.toContain("cached");
    expect(summary).not.toContain("ctx");
    expect(summary).toContain("end_turn");
    expect(summary).toContain("in 1.2k");
    expect(summary).toContain("out 340");
    expect(summary).not.toContain("…");
  });
});

// ---------------------------------------------------------------------------
// markdown rendering
// ---------------------------------------------------------------------------

describe("markdown rendering", () => {
  const plainStyle = createStyle("none");
  const colorStyle = createStyle("256");
  const glyphs = glyphsFor(true);

  test("headings render without hashes, bold and branded when colored", () => {
    const plain = renderMarkdown("# Hello world", { width: 80, style: plainStyle, glyphs });
    expect(plain).toBe("Hello world");
    const colored = renderMarkdown("# Hello world", { width: 80, style: colorStyle, glyphs });
    expect(stripAnsi(colored)).toBe("Hello world");
    expect(colored).toContain("\x1b[");
  });

  test("bullet lists use bullets with aligned hanging indents", () => {
    const rendered = renderMarkdown("- first item\n- second item is quite a bit longer and wraps at narrow widths", {
      width: 30,
      style: plainStyle,
      glyphs,
    });
    const lines = rendered.split("\n");
    expect(lines[0]).toBe("• first item");
    expect(lines.some((line) => line.startsWith("  ") && !line.startsWith("  •"))).toBe(true);
  });

  test("numbered lists keep their numbers", () => {
    const rendered = renderMarkdown("1. alpha\n2. beta", { width: 80, style: plainStyle, glyphs });
    expect(rendered).toContain("1. alpha");
    expect(rendered).toContain("2. beta");
  });

  test("fenced code blocks stay literal and indented", () => {
    const rendered = renderMarkdown("before\n\n```ts\nconst x = `not code`;\n```\n\nafter", { width: 80, style: plainStyle, glyphs });
    const lines = rendered.split("\n");
    expect(lines.some((line) => line === "  const x = `not code`;" )).toBe(true);
    expect(rendered).toContain("before");
    expect(rendered).toContain("after");
  });

  test("inline code, bold and italic markers are consumed and styled", () => {
    const plain = renderMarkdown("use `npm test` with **care** and *attention*", { width: 80, style: plainStyle, glyphs });
    expect(plain).toBe("use npm test with care and attention");
    const colored = renderMarkdown("use `npm test` now", { width: 80, style: colorStyle, glyphs });
    expect(colored).toContain("\x1b[");
    expect(stripAnsi(colored)).toBe("use npm test now");
  });

  test("code span contents are never reinterpreted as markup", () => {
    const plain = renderMarkdown("run `**notbold**` please", { width: 80, style: plainStyle, glyphs });
    expect(plain).toBe("run **notbold** please");
  });

  test("blank lines collapse and output has no leading/trailing blanks", () => {
    const rendered = renderMarkdown("\n\nalpha\n\n\n\nbeta\n\n", { width: 80, style: plainStyle, glyphs });
    expect(rendered).toBe("alpha\n\nbeta");
  });

  test("renderer prints markdown structure for unstreamed rich messages but raw text for pipes", () => {
    const rich = richCapture(80);
    const richRenderer = new HumanEventRenderer({ output: rich.stream, terminal: richUnicodeTerminal() });
    richRenderer.handle(messageCompleted("t1", "m1", "# Summary\n\n- one\n- two"));
    expect(rich.text()).not.toContain("# Summary");
    expect(rich.text()).toContain("Summary");
    expect(rich.text()).toContain("• one");

    const pipe = makeCapture();
    const pipeRenderer = new HumanEventRenderer({ output: pipe.stream });
    pipeRenderer.handle(messageCompleted("t1", "m1", "# Summary\n\n- one"));
    expect(pipe.text()).toContain("# Summary");
    expect(pipe.text()).not.toContain("•");
  });
});

// ---------------------------------------------------------------------------
// JSON renderer
// ---------------------------------------------------------------------------

describe("json renderer", () => {
  test("events pass through as exact JSON lines", () => {
    const out = makeCapture();
    const renderer = new JsonEventRenderer(out.stream);
    const event = toolStarted("write_file", { path: "x.txt" }, BASE);
    renderer.handle(event);
    renderer.write({ type: "result", ok: true });
    const lines = out.lines();
    expect(lines.length).toBe(2);
    expect(JSON.parse(lines[0]!)).toMatchObject({ type: "tool.started", name: "write_file" });
    expect(JSON.parse(lines[1]!)).toMatchObject({ type: "result", ok: true });
    expect(lines[0]).toBe(JSON.stringify(event));
  });
});

// ---------------------------------------------------------------------------
// width-math invariants (seeded pseudo-random)
// ---------------------------------------------------------------------------

describe("width-math invariants", () => {
  // Deterministic xorshift so failures reproduce exactly.
  function rng(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return (state >>> 0) / 0xffffffff;
    };
  }

  const alphabet = ["a", "Z", " ", "中", "文", "，", "é", "é", "\x1b[31m", "\x1b[0m", "•", "=", "本"];

  function randomText(rand: () => number, length: number): string {
    let out = "";
    for (let index = 0; index < length; index++) {
      out += alphabet[Math.floor(rand() * alphabet.length)]!;
    }
    return out;
  }

  test("truncateToWidth never exceeds the budget across mixed input", () => {
    const rand = rng(42);
    for (let iteration = 0; iteration < 300; iteration++) {
      const text = randomText(rand, 1 + Math.floor(rand() * 40));
      const width = 1 + Math.floor(rand() * 30);
      const result = truncateToWidth(text, width, "…");
      expect(stringWidth(result)).toBeLessThanOrEqual(Math.max(width, stringWidth("…")));
    }
  });

  test("wrapText never exceeds the width across mixed input", () => {
    const rand = rng(1337);
    for (let iteration = 0; iteration < 200; iteration++) {
      const text = randomText(rand, 1 + Math.floor(rand() * 60));
      const width = 4 + Math.floor(rand() * 30);
      for (const line of wrapText(text, width)) {
        expect(stringWidth(line)).toBeLessThanOrEqual(width);
      }
    }
  });

  test("ansi escapes are never split by truncation", () => {
    const styled = "\x1b[38;5;173mbrand text\x1b[39m";
    for (let width = 1; width < 20; width++) {
      const result = truncateToWidth(styled, width, "…");
      // every ESC byte must introduce one complete, well-formed CSI sequence
      expect(/^([^\x1b]|\x1b\[[0-9;]*m)*$/.test(result)).toBe(true);
      expect(stringWidth(result)).toBeLessThanOrEqual(Math.max(width, 1));
    }
  });
});

// ---------------------------------------------------------------------------
// resize + input summarization
// ---------------------------------------------------------------------------

describe("live width and input summarization", () => {
  test("TTY column changes are picked up between events", () => {
    const out = richCapture(80);
    const backing = out.stream as unknown as { columns: number };
    const renderer = new HumanEventRenderer({ output: out.stream, terminal: richUnicodeTerminal() });
    renderer.handle(toolStarted("write_file", { path: "a/very/long/path/that/keeps/going/forever.txt" }, BASE));
    const wideLine = out.lines()[0] ?? "";
    expect(stringWidth(wideLine)).toBeLessThanOrEqual(80);
    expect(wideLine).not.toContain("…");

    backing.columns = 30;
    const before = out.text().length;
    renderer.handle(toolStarted("write_file", { path: "a/very/long/path/that/keeps/going/forever.txt" }, BASE, "call-2"));
    const added = out.text().slice(before);
    for (const line of added.split("\n").filter(Boolean)) {
      expect(stringWidth(line)).toBeLessThanOrEqual(30);
    }
  });

  test("summarizeToolInput prefers commands, then patterns, then paths", async () => {
    const { summarizeToolInput } = await import("../../apps/cli/src/render");
    expect(summarizeToolInput({ path: "a.txt", content: "secret content" })).toBe("a.txt");
    expect(summarizeToolInput({ command: "ls -la" })).toBe("ls -la");
    expect(summarizeToolInput({ query: "hello world" })).toBe("hello world");
    // search tools: the pattern is the content, the path is context
    expect(summarizeToolInput({ pattern: "TODO", path: "src" })).toBe("TODO in src");
    expect(summarizeToolInput({ pattern: "TODO" })).toBe("TODO");
    expect(summarizeToolInput({ command: "ls", path: "x" })).toBe("ls");
    expect(summarizeToolInput({ patch: "x".repeat(500) })).toContain("[500 chars]");
    expect(summarizeToolInput({})).toBe("");
    expect(summarizeToolInput(null)).toBe("");
    expect(summarizeToolInput("string")).toBe("");
    // long paths are one-lined and bounded
    const long = summarizeToolInput({ path: `x\ny${"z".repeat(500)}` });
    expect(long).not.toContain("\n");
    expect(long.length).toBeLessThanOrEqual(200);
  });
});

// ---------------------------------------------------------------------------
// secondary event types
// ---------------------------------------------------------------------------

describe("secondary event rendering", () => {
  test("permission resolved in both modes", () => {
    const plain = makeCapture();
    new HumanEventRenderer({ output: plain.stream }).handle({
      type: "permission.resolved", sessionId: "s", turnId: "t", permissionId: "p", toolCallId: "c",
      allowed: true, scope: "once", at: iso(BASE),
    });
    expect(plain.text()).toContain("[permission] allowed (once)");

    const rich = richCapture(80);
    new HumanEventRenderer({ output: rich.stream, terminal: { color: "none" } }).handle({
      type: "permission.resolved", sessionId: "s", turnId: "t", permissionId: "p", toolCallId: "c",
      allowed: false, scope: "rejected", at: iso(BASE),
    });
    expect(rich.text()).toContain("permission");
    expect(rich.text()).toContain("denied");
    expect(rich.text()).not.toContain("[permission]");
  });

  test("context compaction lifecycle in both modes", () => {
    const plain = makeCapture();
    const renderer = new HumanEventRenderer({ output: plain.stream });
    renderer.handle({ type: "context.compacted", sessionId: "s", compactionId: "c1", status: "in_progress", at: iso(BASE) });
    renderer.handle({ type: "context.compacted", sessionId: "s", compactionId: "c1", status: "completed", beforeTokens: 12000, afterTokens: 4000, at: iso(BASE + 100) });
    expect(plain.text()).toContain("[context] compacting conversation…");
    expect(plain.text()).toContain("[context] compacted (12000 → 4000 estimated tokens)");

    const rich = richCapture(80);
    const richRenderer = new HumanEventRenderer({ output: rich.stream, terminal: { color: "none" } });
    richRenderer.handle({ type: "context.compacted", sessionId: "s", compactionId: "c1", status: "completed", beforeTokens: 12000, afterTokens: 4000, at: iso(BASE) });
    expect(rich.text()).toContain("context compacted");
    expect(rich.text()).toContain("12k");
    expect(rich.text()).toContain("4k");
  });

  test("plan updates show compact progress; verbose lists entries", () => {
    const plain = makeCapture();
    const err = makeCapture();
    const entries = [
      { content: "explore the codebase", status: "completed" },
      { content: "implement the feature", status: "in_progress" },
      { content: "write tests", status: "pending" },
    ];
    new HumanEventRenderer({ output: plain.stream }).handle({ type: "plan.updated", sessionId: "s", entries, at: iso(BASE) });
    expect(plain.text()).toContain("[plan] 1/3 completed");
    expect(plain.text()).not.toContain("explore the codebase");

    const verboseOut = makeCapture();
    new HumanEventRenderer({ output: verboseOut.stream, errorOutput: err.stream, verbose: true }).handle({
      type: "plan.updated", sessionId: "s", entries, at: iso(BASE),
    });
    expect(verboseOut.text()).toContain("explore the codebase");

    const rich = richCapture(80);
    new HumanEventRenderer({ output: rich.stream, terminal: { color: "none" } }).handle({ type: "plan.updated", sessionId: "s", entries, at: iso(BASE) });
    expect(rich.text()).toContain("plan");
    expect(rich.text()).toContain("1/3 completed");
  });

  test("subagent updates in both modes", () => {
    const plain = makeCapture();
    new HumanEventRenderer({ output: plain.stream }).handle({
      type: "subagent.updated", sessionId: "s", subagentSessionId: "sub-1", state: "running", title: "explore tests", at: iso(BASE),
    });
    expect(plain.text()).toContain("[subagent] explore tests: running");

    const rich = richCapture(80);
    new HumanEventRenderer({ output: rich.stream, terminal: { color: "none" } }).handle({
      type: "subagent.updated", sessionId: "s", subagentSessionId: "sub-1", state: "failed", title: "explore tests", error: "boom", at: iso(BASE),
    });
    expect(rich.text()).toContain("subagent");
    expect(rich.text()).toContain("failed");
    expect(rich.text()).toContain("boom");
  });

  test("verbose mode routes reasoning and debug output to stderr only", () => {
    const out = makeCapture();
    const err = makeCapture();
    const renderer = new HumanEventRenderer({ output: out.stream, errorOutput: err.stream, verbose: true });
    renderer.handle({ type: "message.delta", sessionId: "s", turnId: "t", messageId: "m1", delta: "thinking aloud", kind: "reasoning", at: iso(BASE) });
    renderer.handle({ type: "turn.started", sessionId: "s", turnId: "t", at: iso(BASE) });
    expect(out.text()).toBe("");
    expect(err.text()).toContain("thinking aloud");
    expect(err.text()).toContain("[debug] turn started: t");
  });

  test("non-verbose mode is silent for reasoning, state and session noise", () => {
    const out = makeCapture();
    const err = makeCapture();
    const renderer = new HumanEventRenderer({ output: out.stream, errorOutput: err.stream });
    renderer.handle({ type: "message.delta", sessionId: "s", turnId: "t", messageId: "m1", delta: "thinking", kind: "reasoning", at: iso(BASE) });
    renderer.handle({ type: "session.created", sessionId: "s", at: iso(BASE) });
    renderer.handle({ type: "state.changed", sessionId: "s", state: "thinking", at: iso(BASE) });
    renderer.handle({ type: "turn.started", sessionId: "s", turnId: "t", at: iso(BASE) });
    renderer.handle({ type: "usage.updated", sessionId: "s", usage: { inputTokens: 1, outputTokens: 1 }, at: iso(BASE) });
    expect(out.text()).toBe("");
    expect(err.text()).toBe("");
  });

  test("turn cancellation in both modes", () => {
    const plain = makeCapture();
    new HumanEventRenderer({ output: plain.stream }).handle({
      type: "turn.cancelled", sessionId: "s", turnId: "t", usage: { inputTokens: 5, outputTokens: 2 }, at: iso(BASE),
    });
    expect(plain.text()).toContain("[turn] cancelled");
    expect(plain.text()).toContain("[usage] input 5, output 2, total 7");

    const rich = richCapture(80);
    const richRenderer = new HumanEventRenderer({ output: rich.stream, terminal: { color: "none" } });
    richRenderer.handle(turnStarted("t", BASE));
    richRenderer.handle({ type: "turn.cancelled", sessionId: "s", turnId: "t", usage: { inputTokens: 5, outputTokens: 2 }, at: iso(BASE + 2300) });
    expect(rich.text()).toContain("turn cancelled");
    expect(rich.text()).toContain("2.3s");
  });

  test("rich turn failure wraps long errors within the width", () => {
    const rich = richCapture(40);
    const renderer = new HumanEventRenderer({ output: rich.stream, terminal: { color: "none" } });
    renderer.handle({
      type: "turn.failed", sessionId: "s", turnId: "t",
      error: "a very long error message that keeps going with lots of detail about what exactly went wrong in the model request",
      usage: { inputTokens: 5, outputTokens: 2 }, at: iso(BASE),
    });
    const lines = rich.lines();
    expect(lines[0]).toContain("turn failed");
    for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(40);
  });
});

// ---------------------------------------------------------------------------
// terminal output sanitization
// ---------------------------------------------------------------------------

describe("terminal output sanitization", () => {
  test("strips cursor movement and control sequences but keeps SGR colors", () => {
    expect(sanitizeTerminalOutput("abc\x1b[2Jdef")).toBe("abcdef");
    expect(sanitizeTerminalOutput("abc\x1b[5Adef")).toBe("abcdef");
    expect(sanitizeTerminalOutput("\x1b]8;;http://evil\x07link\x1b]8;;\x07")).toBe("link");
    expect(sanitizeTerminalOutput("\x1b[31mred\x1b[0m")).toBe("\x1b[31mred\x1b[0m");
  });

  test("strips control characters and carriage returns, expands tabs", () => {
    expect(sanitizeTerminalOutput("a\x00b\x07c")).toBe("abc");
    expect(sanitizeTerminalOutput("a\rb")).toBe("ab");
    expect(sanitizeTerminalOutput("a\tb")).toBe("a  b");
    expect(sanitizeTerminalOutput("line\nnext")).toBe("line\nnext");
  });

  test("keyboard-mode sequences using private markers are stripped despite ending in m", () => {
    expect(sanitizeTerminalOutput("\x1b[>4;2mabc")).toBe("abc");
    expect(sanitizeTerminalOutput("\x1b[?25labc")).toBe("abc");
  });

  test("rich mode sanitizes streamed assistant text, piped output stays raw", () => {
    const rich = richCapture(80);
    const richRenderer = new HumanEventRenderer({ output: rich.stream, terminal: { color: "none" } });
    richRenderer.handle(delta("t1", "m1", "safe\x1b[2J\x07 text"));
    richRenderer.handle(messageCompleted("t1", "m1", "safe\x1b[2J\x07 text"));
    expect(rich.text()).toBe("safe text\n");

    const pipe = makeCapture();
    const pipeRenderer = new HumanEventRenderer({ output: pipe.stream });
    pipeRenderer.handle(delta("t1", "m1", "raw\x1b[2J text"));
    pipeRenderer.handle(messageCompleted("t1", "m1", "raw\x1b[2J text"));
    expect(pipe.text()).toBe("raw\x1b[2J text\n");
  });

  test("rich mode sanitizes tool output excerpts", () => {
    const rich = richCapture(80);
    const renderer = new HumanEventRenderer({ output: rich.stream, terminal: { color: "none" } });
    renderer.handle(toolCompletedEvent("run_command", { command: "x" }, "clean\x1b[1A\x00 output", {}));
    expect(rich.text()).toContain("clean output");
    expect(rich.text()).not.toContain("\x1b[1A");
  });
});

// ---------------------------------------------------------------------------
// format helpers
// ---------------------------------------------------------------------------

describe("compact formatting helpers", () => {
  test("token counts compact to k/M suffixes", () => {
    expect(formatTokenCount(0)).toBe("0");
    expect(formatTokenCount(999)).toBe("999");
    expect(formatTokenCount(1234)).toBe("1.2k");
    expect(formatTokenCount(1000)).toBe("1k");
    expect(formatTokenCount(12345)).toBe("12k");
    expect(formatTokenCount(1500000)).toBe("1.5M");
  });

  test("durations format progressively", () => {
    expect(formatDurationMs(320)).toBe("320ms");
    expect(formatDurationMs(1500)).toBe("1.5s");
    expect(formatDurationMs(6200)).toBe("6.2s");
    expect(formatDurationMs(42000)).toBe("42s");
    expect(formatDurationMs(125000)).toBe("2m 5s");
  });
});

// ---------------------------------------------------------------------------
// TERM=dumb & low-capability ASCII degradation
// ---------------------------------------------------------------------------

describe("TERM=dumb and ASCII fallback degradation", () => {
  test("TERM=dumb TTY renders pure 7-bit ASCII chrome without ANSI escapes", () => {
    const out = richCapture(60);
    const renderer = new HumanEventRenderer({
      output: out.stream,
      env: { TERM: "dumb" },
      showTurnSummary: true,
    });
    expect(renderer.isRichMode()).toBe(true);
    expect(renderer.terminalCapabilities()).toMatchObject({ isTTY: true, color: "none", unicode: false });

    renderer.handle(turnStarted("t1", BASE));
    renderer.handle(toolStarted("write_file", { path: "hello.txt" }, BASE));
    renderer.handle(toolCompletedEvent("write_file", { path: "hello.txt" }, "wrote 6 bytes", { diff: SAMPLE_DIFF, atMs: BASE + 1500 }));
    renderer.handle({ type: "context.compacted", sessionId: "s", compactionId: "c1", status: "completed", beforeTokens: 12000, afterTokens: 4000, at: iso(BASE + 1600) });
    renderer.handle(messageCompleted("t1", "m1", "# Summary\n\n> quote\n\n- one\n- two\n\n---"));
    renderer.handle(turnCompleted("t1", { inputTokens: 1200, outputTokens: 300 }, "", BASE + 2500));
    renderer.finish();

    const text = out.text();
    expect(text).not.toContain("\x1b");
    expect(text).toContain("* write_file");
    expect(text).toContain("- done");
    expect(text).toContain("12k -> 4k");
    expect(text).toContain("| quote");
    expect(text).toContain("- one");
    expect(text).not.toContain("●");
    expect(text).not.toContain("•");
    expect(text).not.toContain("└");
    expect(text).not.toContain("→");
    expect(text).not.toContain("·");
    expect(/^[\x09\x0a\x20-\x7e]*$/.test(text)).toBe(true);
  });

  test("TERM=dumb narrow terminal truncates with ASCII '...' and respects width", () => {
    const out = richCapture(24);
    const renderer = new HumanEventRenderer({
      output: out.stream,
      env: { TERM: "dumb" },
    });
    renderer.handle(toolStarted("write_file", { path: "some/very/deeply/nested/path/file.txt" }, BASE));
    const line = out.lines()[0] ?? "";
    expect(line).toContain("* write_file");
    expect(line).toContain("...");
    expect(line).not.toContain("…");
    expect(stringWidth(line)).toBeLessThanOrEqual(24);
  });

  test("explicit unicode: false forces ASCII fallback regardless of ambient TERM", () => {
    const out = richCapture(40);
    const renderer = new HumanEventRenderer({
      output: out.stream,
      env: { TERM: "xterm-256color", COLORTERM: "truecolor" },
      terminal: richAsciiTerminal(),
    });
    renderer.handle(toolStarted("read_file", { path: "a/very/long/path/inside/repo/file.ts" }, BASE));
    renderer.handle(messageCompleted("t1", "m1", "- bullet\n> note"));
    const text = out.text();
    expect(text).not.toContain("\x1b");
    expect(text).toContain("* read_file");
    expect(text).toContain("...");
    expect(text).toContain("- bullet");
    expect(text).toContain("| note");
  });

  test("ANSI color levels emit matching escape sequences and NO_COLOR strips all", () => {
    for (const [level, expectedSeq] of [
      ["basic", "\x1b[33m"],
      ["256", "\x1b[38;5;173m"],
      ["truecolor", "\x1b[38;2;201;138;94m"],
    ] as const) {
      const out = richCapture(80);
      const renderer = new HumanEventRenderer({
        output: out.stream,
        terminal: { isTTY: true, color: level, unicode: true },
      });
      renderer.handle(toolStarted("write_file", { path: "a.txt" }, BASE));
      expect(out.text()).toContain(expectedSeq);
      expect(stripAnsi(out.text())).toContain("● write_file");
    }

    const noColorOut = richCapture(80);
    const noColorRenderer = new HumanEventRenderer({
      output: noColorOut.stream,
      env: { TERM: "xterm-256color", COLORTERM: "truecolor", NO_COLOR: "1" },
    });
    noColorRenderer.handle(toolStarted("write_file", { path: "a.txt" }, BASE));
    expect(noColorOut.text()).not.toContain("\x1b");
    expect(noColorOut.text()).toContain("● write_file");
  });

  test("piped / redirected stdout uses plain mode regardless of TERM=xterm-256color or TERM=dumb", () => {
    for (const env of [{ TERM: "xterm-256color", COLORTERM: "truecolor" }, { TERM: "dumb" }, { TERM: "xterm-256color", NO_COLOR: "1" }]) {
      const pipe = makeCapture();
      const renderer = new HumanEventRenderer({ output: pipe.stream, env });
      expect(renderer.isRichMode()).toBe(false);
      renderer.handle(toolStarted("edit_file", { path: "src/app.ts" }, BASE));
      renderer.handle(messageCompleted("t1", "m1", "# Title\n\n- item"));
      expect(pipe.text()).not.toContain("\x1b");
      expect(pipe.text()).toContain("[tool] edit_file started src/app.ts");
      expect(pipe.text()).toContain("# Title");
    }
  });
});

// ---------------------------------------------------------------------------
// enhanced tool display, unified diff helper, and adaptive status bar
// ---------------------------------------------------------------------------

describe("tool display enhancements and status bar", () => {
  test("summarizeToolInput normalizes absolute paths inside cwd to workspace-relative paths", () => {
    const root = process.platform === "win32" ? "C:\\repo\\project" : "/repo/project";
    const inside = process.platform === "win32" ? "C:\\repo\\project\\src\\中文\\app.ts" : "/repo/project/src/中文/app.ts";
    const outside = process.platform === "win32" ? "C:\\other\\secret.txt" : "/other/secret.txt";
    expect(summarizeToolInput({ path: inside }, root)).toBe("src/中文/app.ts");
    expect(summarizeToolInput({ path: outside }, root)).toBe(outside);
  });

  test("renderUnifiedDiff caps huge diffs and reports hidden lines", () => {
    const adds = Array.from({ length: 50 }, (_, index) => `+line ${index + 1}`).join("\n");
    const bigDiff = `--- a/src/demo.ts\n+++ b/src/demo.ts\n@@ -0,0 +1,50 @@\n${adds}\n`;
    const rendered = renderUnifiedDiff(bigDiff, {
      width: 60,
      style: createStyle("256"),
      glyphs: glyphsFor(true),
      maxLines: 10,
    });
    expect(rendered.summary.added).toBe(50);
    expect(rendered.lines.length).toBe(10);
    expect(rendered.truncated).toBe(true);
    expect(rendered.hiddenLines).toBeGreaterThan(35);
    for (const line of rendered.lines) expect(stringWidth(line)).toBeLessThanOrEqual(60);
  });

  test("formatStatusBar displays all segments when wide and drops low-priority segments when narrow", () => {
    const state = {
      model: "mock::claude-sonnet",
      effort: "medium",
      mode: "default",
      contextTokens: 32000,
      contextWindow: 128000,
      workspaceName: "yanhuo-coder",
      gitBranch: "main",
      activeTasks: 2,
      turnTokens: 1500,
    };
    const wide = formatStatusBar(state, { isTTY: true, color: "none", width: 120, unicode: true });
    expect(wide).toContain("mock::claude-sonnet");
    expect(wide).toContain("medium");
    expect(wide).toContain("default");
    expect(wide).toContain("ctx 25%");
    expect(wide).toContain("yanhuo-coder");
    expect(wide).toContain("main");
    expect(wide).toContain("tasks 2");
    expect(wide).toContain("turn 1.5k");
    expect(stringWidth(wide)).toBeLessThanOrEqual(120);

    const narrow = formatStatusBar(state, { isTTY: true, color: "none", width: 42, unicode: true });
    expect(stringWidth(narrow)).toBeLessThanOrEqual(42);
    expect(narrow).toContain("mock::claude-sonnet");
    expect(narrow).toContain("default");
    expect(narrow).not.toContain("yanhuo-coder");

    const ascii = formatStatusBar(state, { isTTY: true, color: "none", width: 100, unicode: false });
    expect(ascii).not.toContain("\x1b");
    expect(ascii).not.toContain("·");
    expect(ascii).toContain("|");
  });
});
