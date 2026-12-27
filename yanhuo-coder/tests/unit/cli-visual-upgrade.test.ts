import { describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { openAiChatTextSse, openAiChatToolCallSse, startMockModelServer } from "../helpers/mockModelServer";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";
import { ConfigManager } from "../../packages/config/src/index";
import { AgentRuntime } from "../../packages/runtime/src/index";
import type { AgentEvent } from "../../packages/shared/src/index";
import {
  ComposerKeyParser,
  detectInlineTrigger,
  formatSubmittedPrompt,
  runComposerSession,
  wrapLogicalLineForComposer,
} from "../../apps/cli/src/composer";
import { ConsolePrompter } from "../../apps/cli/src/io";
import { formatStartupBanner, handleSlashCommand } from "../../apps/cli/src/interactive";
import { runTaskCommand } from "../../apps/cli/src/run";
import { formatPermissionCard } from "../../apps/cli/src/runtime";
import {
  createStyle,
  detectTerminalCapabilities,
  formatStatusBar,
  glyphsFor,
  highlightCodeLine,
  HumanEventRenderer,
  parseHunkHeader,
  renderPipeTable,
  renderUnifiedDiff,
  resolveTheme,
  StreamMarkdownRenderer,
  stringWidth,
  stripAnsi,
  TerminalSpinner,
  TerminalTitleController,
  type TerminalCapabilities,
} from "../../apps/cli/src/render";

registerTempDirCleanup();

interface Capture {
  stream: NodeJS.WritableStream & { isTTY: boolean; columns: number };
  text(): string;
  clear(): void;
}

function makeCapture(isTTY = true, columns = 80): Capture {
  const chunks: string[] = [];
  const backing = {
    isTTY,
    columns,
    write(chunk: string) {
      chunks.push(String(chunk));
      return true;
    },
  };
  return {
    stream: backing as unknown as NodeJS.WritableStream & { isTTY: boolean; columns: number },
    text: () => chunks.join(""),
    clear: () => {
      chunks.length = 0;
    },
  };
}

class FakeTTYInput extends PassThrough {
  isTTY = true;
  rawMode = false;
  rawHistory: boolean[] = [];

  setRawMode(flag: boolean): this {
    this.rawMode = flag;
    this.rawHistory.push(flag);
    return this;
  }
}

class FakeTTYOutput extends PassThrough {
  isTTY = true;
  columns: number;
  text = "";

  constructor(columns = 80) {
    super();
    this.columns = columns;
    this.on("data", (chunk: Buffer | string) => {
      this.text += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    });
  }
}

const iso = (ms: number) => new Date(ms).toISOString();
const BASE = 1_700_000_000_000;

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let idx = 0;
  while ((idx = haystack.indexOf(needle, idx)) !== -1) {
    count += 1;
    idx += needle.length;
  }
  return count;
}

// ---------------------------------------------------------------------------
// 1. StreamMarkdownRenderer
// ---------------------------------------------------------------------------

describe("StreamMarkdownRenderer", () => {
  test("renders streamed chunks incrementally, handles CJK, code highlight boxes, and pipe tables", () => {
    const style = createStyle("truecolor", "dark");
    const glyphs = glyphsFor(true);
    const md = new StreamMarkdownRenderer({ style, glyphs, getWidth: () => 80 });

    let output = "";
    output += md.write("### 中文标题与 ");
    expect(output).toBe(""); // still waiting for newline
    output += md.write("**粗体**\n");
    expect(stripAnsi(output)).toBe("中文标题与 粗体\n");
    expect(output).toContain("\x1b[1m");

    const listChunk = md.write("- 第一项 `code` [文档](https://example.com)\n");
    expect(stripAnsi(listChunk)).toContain("• 第一项 code 文档 (https://example.com)");

    const fenceOpen = md.write("```ts\n");
    expect(stripAnsi(fenceOpen)).toContain("╭─ ts");
    const codeLine = md.write('const msg = "你好"; // 注释\n');
    expect(codeLine).toContain("│");
    expect(codeLine).toContain("\x1b["); // syntax highlighted
    expect(stripAnsi(codeLine)).toContain('const msg = "你好"; // 注释');
    const fenceClose = md.write("```\n");
    expect(stripAnsi(fenceClose)).toContain("╰");

    // Pipe table with CJK alignment
    const t1 = md.write("| 名称 | 状态 |\n");
    const t2 = md.write("| --- | :---: |\n");
    const t3 = md.write("| 模块A | 完成 |\n");
    expect(t1 + t2 + t3).toBe(""); // buffered until table ends or flush
    const flushed = md.flush();
    const tableLines = stripAnsi(flushed).trim().split("\n");
    expect(tableLines.length).toBe(5);
    expect(tableLines[0]).toContain("╭");
    expect(tableLines[1]).toContain("名称");
    expect(tableLines[3]).toContain("模块A");
    expect(tableLines[4]).toContain("╰");
    // Every row of the CJK table has identical visual width.
    const widths = tableLines.map((line) => stringWidth(line));
    expect(new Set(widths).size).toBe(1);
  });

  test("degrades cleanly to pure 7-bit ASCII boxes and tables when unicode=false", () => {
    const style = createStyle("none", "dark");
    const glyphs = glyphsFor(false);
    const md = new StreamMarkdownRenderer({ style, glyphs, getWidth: () => 60, boxedCode: true });

    let out = "";
    out += md.write("```bash\necho $HOME # hi\n```\n");
    out += md.write("| col1 | col2 |\n| --- | --- |\n| a | b |\n");
    out += md.flush();

    expect(out).not.toContain("\x1b");
    expect(out).toContain("+- bash");
    expect(out).toContain("| echo $HOME # hi");
    expect(out).toContain("+");
    expect(/^[\x09\x0a\x20-\x7e]*$/.test(out)).toBe(true);
  });

  test("syntax highlighter supports ts, js, json, bash, powershell, python, diff", () => {
    const style = createStyle("truecolor", "dark");
    const samples: Array<[string, string]> = [
      ["ts", 'export const n = 42; // ok'],
      ["js", "function run() { return 'x'; }"],
      ["json", '{"enabled": true, "count": 3}'],
      ["bash", "export PATH=$HOME/bin # add"],
      ["powershell", 'function Test-Ok { return $env:HOME }'],
      ["python", 'def greet(name): # hi\n    return "ok"'],
      ["diff", "+added line"],
    ];
    for (const [lang, line] of samples) {
      const highlighted = highlightCodeLine(line, lang, style);
      expect(highlighted).toContain("\x1b[");
      expect(stripAnsi(highlighted)).toBe(line);
    }
    expect(highlightCodeLine("const x = 1;", "ts", createStyle("none"))).toBe("const x = 1;");
  });

  test("HumanEventRenderer streams markdown with zero duplication on message.completed", () => {
    const out = makeCapture(true, 80);
    const renderer = new HumanEventRenderer({
      output: out.stream,
      terminal: { isTTY: true, color: "truecolor", unicode: true, width: 80 },
      spinner: false,
      env: { TERM: "xterm-256color", COLORTERM: "truecolor" },
    });

    const full = "## 计划\n\n- 完成 `render.ts` 升级\n\n```ts\nconst ok = true;\n```\n末尾不换行";
    renderer.handle({ type: "turn.started", sessionId: "s", turnId: "t1", at: iso(BASE) });
    for (const part of ["## 计", "划\n\n- 完成 `ren", "der.ts` 升级\n\n```ts\nconst ok = true;\n```\n末尾", "不换行"]) {
      renderer.handle({ type: "message.delta", sessionId: "s", turnId: "t1", messageId: "m1", kind: "text", delta: part, at: iso(BASE) });
    }
    renderer.handle({ type: "message.completed", sessionId: "s", turnId: "t1", messageId: "m1", text: full, at: iso(BASE) });
    renderer.finish();

    const plain = stripAnsi(out.text());
    expect(countOccurrences(plain, "计划")).toBe(1);
    expect(countOccurrences(plain, "完成 render.ts 升级")).toBe(1);
    expect(countOccurrences(plain, "const ok = true;")).toBe(1);
    expect(countOccurrences(plain, "末尾不换行")).toBe(1);
    expect(plain).not.toContain("## 计划");
    expect(plain).toContain("╭─ ts");
    expect(plain).toContain("╰");
  });

  test("renderPipeTable with 7+ columns never overflows narrow widths in Unicode or ASCII", () => {
    const sevenColTable = [
      "| 名称 | 类型 | 状态 | 负责人 | 模块 | 优先级 | 备注 |",
      "| --- | :---: | --- | --- | --- | ---: | --- |",
      "| 渲染引擎 | 核心模块 | 进行中 | 张三 | markdown | P0 | 支持宽字符与窄终端自适应 |",
      "| Composer | interactive | done | alice | cli-ui | P1 | bracketed-paste-support |",
    ];
    const eightColTable = [
      "| C1 | C2 | C3 | C4 | C5 | C6 | C7 | C8 |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
      "| alpha-long | beta-long | 中文一 | 中文二 | gamma | delta | epsilon | zeta |",
    ];

    const modes = [
      { name: "unicode", style: createStyle("truecolor", "dark"), glyphs: glyphsFor(true), asciiOnly: false },
      { name: "ascii", style: createStyle("none", "dark"), glyphs: glyphsFor(false), asciiOnly: true },
    ] as const;

    for (const table of [sevenColTable, eightColTable]) {
      for (const width of [24, 30, 40]) {
        for (const mode of modes) {
          const lines = renderPipeTable(table, { width, style: mode.style, glyphs: mode.glyphs });
          expect(lines.length).toBeGreaterThanOrEqual(3);
          for (const line of lines) {
            expect(stringWidth(line)).toBeLessThanOrEqual(width);
            if (mode.asciiOnly) {
              expect(line).not.toContain("\x1b");
              expect(line).not.toMatch(/[╭╮╰╯│─┬┼┴…]/);
            }
          }
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 2. TerminalSpinner
// ---------------------------------------------------------------------------

describe("TerminalSpinner", () => {
  test("stays completely silent on non-TTY, TERM=dumb, and NO_COLOR", () => {
    const pipe = makeCapture(false, 80);
    const pipeSpinner = new TerminalSpinner({
      output: pipe.stream,
      capabilities: { isTTY: false, color: "none", width: 80, unicode: true },
      style: createStyle("none"),
      env: { TERM: "xterm-256color" },
    });
    expect(pipeSpinner.enabled).toBe(false);
    pipeSpinner.start("思考中");
    expect(pipe.text()).toBe("");
    pipeSpinner.stop();

    const dumb = makeCapture(true, 80);
    const dumbSpinner = new TerminalSpinner({
      output: dumb.stream,
      capabilities: { isTTY: true, color: "none", width: 80, unicode: false },
      style: createStyle("none"),
      env: { TERM: "dumb" },
    });
    expect(dumbSpinner.enabled).toBe(false);
    dumbSpinner.start("思考中");
    expect(dumb.text()).toBe("");
    dumbSpinner.stop();
  });

  test("animates, shows reasoning preview, clears before output, and restores cursor", async () => {
    const out = makeCapture(true, 80);
    let clock = 1000;
    const spinner = new TerminalSpinner({
      output: out.stream,
      capabilities: { isTTY: true, color: "truecolor", width: 80, unicode: true },
      style: createStyle("truecolor", "dark"),
      env: { TERM: "xterm-256color" },
      intervalMs: 40,
      now: () => clock,
    });

    try {
      expect(spinner.enabled).toBe(true);
      spinner.start("思考中", { hint: "Ctrl+C 取消" });
      expect(out.text()).toContain("\x1b[?25l");
      expect(stripAnsi(out.text())).toContain("思考中");
      expect(stripAnsi(out.text())).toContain("Ctrl+C 取消");

      clock = 2200;
      spinner.setReasoning("第一行推理\n最新一行推理摘要");
      expect(stripAnsi(out.text())).toContain("最新一行推理摘要");

      await Bun.sleep(95);
      expect(spinner.running).toBe(true);

      out.clear();
      spinner.clear();
      expect(spinner.running).toBe(false);
      // Erases both primary line + reasoning line and restores cursor visibility.
      expect(out.text()).toContain("\x1b[1A");
      expect(out.text()).toContain("\r\x1b[J");
      expect(out.text()).toContain("\x1b[?25h");
    } finally {
      spinner.dispose();
    }
  });

  test("HumanEventRenderer spinner covers turn start, tool lifecycle, compaction, and read-tool grouping", () => {
    const out = makeCapture(true, 100);
    const renderer = new HumanEventRenderer({
      output: out.stream,
      terminal: { isTTY: true, color: "truecolor", unicode: true, width: 100 },
      env: { TERM: "xterm-256color", COLORTERM: "truecolor" },
      spinner: true,
      showReasoning: true,
    });

    try {
      renderer.handle({ type: "turn.started", sessionId: "s", turnId: "t1", at: iso(BASE) });
      expect(stripAnsi(out.text())).toContain("思考中");
      renderer.handle({ type: "message.delta", sessionId: "s", turnId: "t1", messageId: "m1", kind: "reasoning", delta: "正在分析结构", at: iso(BASE + 100) });
      expect(stripAnsi(out.text())).toContain("正在分析结构");

      // Two consecutive read-only tool calls group into one compact summary line.
      renderer.handle({ type: "tool.started", sessionId: "s", turnId: "t1", toolCallId: "r1", name: "read_file", input: { path: "a.ts" }, at: iso(BASE + 200) });
      expect(stripAnsi(out.text())).toContain("read_file");
      renderer.handle({ type: "tool.completed", sessionId: "s", turnId: "t1", toolCallId: "r1", name: "read_file", input: { path: "a.ts" }, output: "ok", at: iso(BASE + 212) });
      renderer.handle({ type: "tool.started", sessionId: "s", turnId: "t1", toolCallId: "r2", name: "grep", input: { pattern: "foo" }, at: iso(BASE + 220) });
      renderer.handle({ type: "tool.completed", sessionId: "s", turnId: "t1", toolCallId: "r2", name: "grep", input: { pattern: "foo" }, output: "hit", at: iso(BASE + 250) });

      // Non-read tool flushes the grouped summary before running.
      renderer.handle({ type: "tool.started", sessionId: "s", turnId: "t1", toolCallId: "w1", name: "run_command", input: { command: "echo hi" }, at: iso(BASE + 300) });
      expect(stripAnsi(out.text())).toContain("已检索 2 次");
      expect(stripAnsi(out.text())).toContain("read_file");
      expect(stripAnsi(out.text())).toContain("grep");

      renderer.handle({ type: "tool.completed", sessionId: "s", turnId: "t1", toolCallId: "w1", name: "run_command", input: { command: "echo hi" }, output: "boom", isError: true, at: iso(BASE + 380) });
      expect(stripAnsi(out.text())).toContain("✖ run_command");
      expect(stripAnsi(out.text())).toContain("80ms");

      // Context compaction in_progress shows spinner.
      renderer.handle({ type: "context.compacted", sessionId: "s", compactionId: "c1", status: "in_progress", at: iso(BASE + 400) });
      expect(stripAnsi(out.text())).toContain("压缩上下文中");
      renderer.handle({ type: "context.compacted", sessionId: "s", compactionId: "c1", status: "completed", beforeTokens: 10000, afterTokens: 3000, at: iso(BASE + 500) });
      expect(stripAnsi(out.text())).toContain("context compacted");

      renderer.handle({ type: "turn.completed", sessionId: "s", turnId: "t1", stopReason: "end_turn", text: "完成", usage: { inputTokens: 10, outputTokens: 5 }, at: iso(BASE + 600) });
      expect(out.text()).toContain("\x1b[?25h");
      expect(stripAnsi(out.text())).toContain("完成");
    } finally {
      renderer.dispose();
    }
  });

  test("HumanEventRenderer keeps spinner alive as 生成中 during buffered streaming deltas and pipe tables", () => {
    const out = makeCapture(true, 100);
    const renderer = new HumanEventRenderer({
      output: out.stream,
      terminal: { isTTY: true, color: "truecolor", unicode: true, width: 100 },
      env: { TERM: "xterm-256color", COLORTERM: "truecolor" },
      spinner: true,
      streamMarkdown: true,
      showReasoning: true,
    });

    try {
      // Turn 1: reasoning -> non-newline deltas -> newline commit -> buffered pipe table -> message.completed
      renderer.handle({ type: "turn.started", sessionId: "s", turnId: "t1", at: iso(BASE) });
      expect(out.text()).toContain("\x1b[?25l");
      expect(stripAnsi(out.text())).toContain("思考中");

      renderer.handle({
        type: "message.delta",
        sessionId: "s",
        turnId: "t1",
        messageId: "m1",
        kind: "reasoning",
        delta: "旧的推理内容",
        at: iso(BASE + 50),
      });
      expect(stripAnsi(out.text())).toContain("旧的推理内容");

      // Non-newline text delta keeps spinner alive as "生成中" and clears stale reasoning.
      out.clear();
      renderer.handle({
        type: "message.delta",
        sessionId: "s",
        turnId: "t1",
        messageId: "m1",
        kind: "text",
        delta: "第一段",
        at: iso(BASE + 100),
      });
      expect(stripAnsi(out.text())).toContain("生成中");
      expect(stripAnsi(out.text())).not.toContain("旧的推理内容");
      expect(out.text()).not.toContain("\x1b[?25h");

      // Subsequent non-newline delta keeps spinner running as "生成中".
      out.clear();
      renderer.handle({
        type: "message.delta",
        sessionId: "s",
        turnId: "t1",
        messageId: "m1",
        kind: "text",
        delta: "未换行内容",
        at: iso(BASE + 120),
      });
      expect(stripAnsi(out.text())).toContain("生成中");
      expect(stripAnsi(out.text())).not.toContain("旧的推理内容");
      expect(out.text()).not.toContain("\x1b[?25h");

      // Newline commits the line, stops spinner cleanly, and restores cursor.
      out.clear();
      renderer.handle({
        type: "message.delta",
        sessionId: "s",
        turnId: "t1",
        messageId: "m1",
        kind: "text",
        delta: "\n",
        at: iso(BASE + 140),
      });
      expect(out.text()).toContain("\x1b[?25h");
      const committedLine = stripAnsi(out.text());
      expect(committedLine).toContain("第一段未换行内容");

      // Buffered pipe table rows re-activate and keep the spinner alive as "生成中".
      out.clear();
      for (const row of ["| 指标 | 数值 |\n", "| --- | --- |\n", "| 延迟 | 12ms |\n"]) {
        renderer.handle({
          type: "message.delta",
          sessionId: "s",
          turnId: "t1",
          messageId: "m1",
          kind: "text",
          delta: row,
          at: iso(BASE + 160),
        });
      }
      expect(out.text()).toContain("\x1b[?25l");
      expect(stripAnsi(out.text())).toContain("生成中");
      expect(out.text()).not.toContain("\x1b[?25h");
      expect(stripAnsi(out.text())).not.toContain("12ms");

      // message.completed flushes the buffered table, stops spinner, restores cursor, with zero duplication.
      out.clear();
      const fullTurn1 = "第一段未换行内容\n| 指标 | 数值 |\n| --- | --- |\n| 延迟 | 12ms |\n";
      renderer.handle({
        type: "message.completed",
        sessionId: "s",
        turnId: "t1",
        messageId: "m1",
        text: fullTurn1,
        at: iso(BASE + 200),
      });
      expect(out.text()).toContain("\x1b[?25h");
      const flushedTable = stripAnsi(out.text());
      const combinedTurn1 = `${committedLine}${flushedTable}`;
      expect(countOccurrences(combinedTurn1, "第一段未换行内容")).toBe(1);
      expect(countOccurrences(combinedTurn1, "指标")).toBe(1);
      expect(countOccurrences(combinedTurn1, "延迟")).toBe(1);
      expect(countOccurrences(combinedTurn1, "12ms")).toBe(1);

      // Turn 2: non-newline deltas only until message.completed (no "\n" ever streamed).
      out.clear();
      renderer.handle({ type: "turn.started", sessionId: "s", turnId: "t2", at: iso(BASE + 300) });
      out.clear();
      renderer.handle({
        type: "message.delta",
        sessionId: "s",
        turnId: "t2",
        messageId: "m2",
        kind: "text",
        delta: "单行",
        at: iso(BASE + 320),
      });
      renderer.handle({
        type: "message.delta",
        sessionId: "s",
        turnId: "t2",
        messageId: "m2",
        kind: "text",
        delta: "收尾",
        at: iso(BASE + 340),
      });
      expect(stripAnsi(out.text())).toContain("生成中");
      expect(out.text()).not.toContain("\x1b[?25h");

      out.clear();
      renderer.handle({
        type: "message.completed",
        sessionId: "s",
        turnId: "t2",
        messageId: "m2",
        text: "单行收尾",
        at: iso(BASE + 360),
      });
      expect(out.text()).toContain("\x1b[?25h");
      expect(countOccurrences(stripAnsi(out.text()), "单行收尾")).toBe(1);
      renderer.finish();
    } finally {
      renderer.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Diff line numbers & soft background tints
// ---------------------------------------------------------------------------

describe("upgraded unified diff renderer", () => {
  const SAMPLE_DIFF = `--- a/src/app.ts
+++ b/src/app.ts
@@ -10,3 +20,4 @@
 const a = 1;
-const b = 2;
+const b = 20;
+const c = 30;
 const d = 4;
`;

  test("parses hunk headers and renders aligned old/new line numbers", () => {
    expect(parseHunkHeader("@@ -10,3 +20,4 @@")).toEqual({ oldStart: 10, newStart: 20 });
    expect(parseHunkHeader("@@ -7 +9 @@ fn")).toEqual({ oldStart: 7, newStart: 9 });
    expect(parseHunkHeader("invalid")).toBeNull();

    const plain = renderUnifiedDiff(SAMPLE_DIFF, {
      width: 80,
      style: createStyle("none"),
      glyphs: glyphsFor(true),
    });
    expect(plain.lines.some((l) => l.includes("10 20  const a = 1;"))).toBe(true);
    expect(plain.lines.some((l) => l.includes("11    -const b = 2;"))).toBe(true);
    expect(plain.lines.some((l) => l.includes("   21 +const b = 20;"))).toBe(true);
    expect(plain.lines.some((l) => l.includes("   22 +const c = 30;"))).toBe(true);
    expect(plain.lines.some((l) => l.includes("12 23  const d = 4;"))).toBe(true);
    for (const line of plain.lines) expect(line).not.toContain("\x1b");
  });

  test("adds soft background tints in 256/truecolor for dark and light themes, degrading in basic/NO_COLOR", () => {
    const darkTrue = renderUnifiedDiff(SAMPLE_DIFF, {
      width: 60,
      style: createStyle("truecolor", "dark"),
      glyphs: glyphsFor(true),
    });
    const lightTrue = renderUnifiedDiff(SAMPLE_DIFF, {
      width: 60,
      style: createStyle("truecolor", "light"),
      glyphs: glyphsFor(true),
    });
    const dark256 = renderUnifiedDiff(SAMPLE_DIFF, {
      width: 60,
      style: createStyle("256", "dark"),
      glyphs: glyphsFor(true),
    });
    const basic = renderUnifiedDiff(SAMPLE_DIFF, {
      width: 60,
      style: createStyle("basic", "dark"),
      glyphs: glyphsFor(true),
    });

    // Dark vs light emit distinct low-saturation backgrounds.
    expect(darkTrue.lines.some((l) => l.includes("\x1b[48;2;28;52;34m"))).toBe(true);
    expect(darkTrue.lines.some((l) => l.includes("\x1b[48;2;62;30;32m"))).toBe(true);
    expect(lightTrue.lines.some((l) => l.includes("\x1b[48;2;226;244;228m"))).toBe(true);
    expect(lightTrue.lines.some((l) => l.includes("\x1b[48;2;252;232;232m"))).toBe(true);
    expect(dark256.lines.some((l) => l.includes("\x1b[48;5;22m"))).toBe(true);
    expect(dark256.lines.some((l) => l.includes("\x1b[48;5;52m"))).toBe(true);
    // Basic color mode omits background tints to stay readable.
    expect(basic.lines.some((l) => l.includes("\x1b[48;"))).toBe(false);
    // Width never overflows.
    for (const line of [...darkTrue.lines, ...lightTrue.lines, ...dark256.lines]) {
      expect(stringWidth(line)).toBeLessThanOrEqual(60);
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Dual theme system, status bar progress bar, banner, plan, permission card
// ---------------------------------------------------------------------------

describe("dual themes, status bar, banner, plan checklist, and permission card", () => {
  test("resolveTheme handles explicit modes and COLORFGBG heuristic", () => {
    expect(resolveTheme("dark", { COLORFGBG: "0;15" })).toBe("dark");
    expect(resolveTheme("light", { COLORFGBG: "15;0" })).toBe("light");
    expect(resolveTheme("system", { COLORFGBG: "0;15" })).toBe("light");
    expect(resolveTheme("system", { COLORFGBG: "0;7" })).toBe("light");
    expect(resolveTheme("system", { COLORFGBG: "15;0" })).toBe("dark");
    expect(resolveTheme("system", { COLORFGBG: "15;8" })).toBe("dark");
    expect(resolveTheme("system", {})).toBe("dark");

    const dark = createStyle("truecolor", "dark");
    const light = createStyle("truecolor", "light");
    expect(dark.brand("x")).not.toBe(light.brand("x"));
    expect(dark.bgSurface("x")).not.toBe(light.bgSurface("x"));
    expect(dark.bgSelection("x")).not.toBe(light.bgSelection("x"));
    expect(dark.badge("[写入]", "warn")).toContain("\x1b[");
    expect(createStyle("none", "light").badge("[写入]", "warn")).toBe("[写入]");
  });

  test("TERM=dumb emits zero escape sequences across style, status bar, and title controller", () => {
    const out = makeCapture(true, 80);
    const caps = detectTerminalCapabilities(out.stream, { TERM: "dumb" });
    expect(caps.color).toBe("none");
    expect(caps.unicode).toBe(false);

    const bar = formatStatusBar(
      {
        model: "m",
        effort: "medium",
        mode: "default",
        contextTokens: 32_000,
        contextWindow: 100_000,
        workspaceName: "repo",
        gitBranch: "main",
      },
      caps,
    );
    expect(bar).not.toContain("\x1b");
    expect(bar).toContain("ctx 32%");
    expect(bar).toContain("###-------");

    const title = new TerminalTitleController(out.stream, caps, { TERM: "dumb" });
    expect(title.enabled).toBe(false);
    title.set("Yanhuo Coder · 执行中…");
    title.restore();
    expect(out.text()).toBe("");
  });

  test("formatStatusBar renders colored context bar with yellow/red thresholds and degrades when narrow", () => {
    const caps: TerminalCapabilities = { isTTY: true, color: "truecolor", width: 120, unicode: true, theme: "dark" };
    const low = formatStatusBar({ model: "m", effort: "low", mode: "default", contextTokens: 32, contextWindow: 100, workspaceName: "w" }, caps);
    expect(stripAnsi(low)).toContain("ctx 32% ███░░░░░░░");
    const warn = formatStatusBar({ model: "m", effort: "low", mode: "default", contextTokens: 75, contextWindow: 100, workspaceName: "w" }, caps);
    expect(stripAnsi(warn)).toContain("ctx 75%");
    expect(warn).toContain("38;2;190;165;110"); // yellow
    const danger = formatStatusBar({ model: "m", effort: "low", mode: "default", contextTokens: 90, contextWindow: 100, workspaceName: "w" }, caps);
    expect(stripAnsi(danger)).toContain("ctx 90%");
    expect(danger).toContain("38;2;205;120;110"); // red

    // When bar doesn't fit, gracefully falls back to percentage only without wrapping.
    const medium = formatStatusBar(
      { model: "provider::long-model-name", effort: "medium", mode: "default", contextTokens: 32, contextWindow: 100, workspaceName: "workspace", gitBranch: "main" },
      { ...caps, width: 52 },
    );
    expect(stripAnsi(medium)).toContain("ctx 32%");
    expect(stripAnsi(medium)).not.toContain("█");
    expect(stringWidth(medium)).toBeLessThanOrEqual(52);
  });

  test("plan.updated renders compact checklist capped at 6 items (all with verbose)", () => {
    const entries = Array.from({ length: 8 }, (_, idx) => ({
      content: `任务项 ${idx + 1}`,
      status: idx < 2 ? "completed" : idx === 2 ? "in_progress" : "pending",
    }));
    const event: AgentEvent = { type: "plan.updated", sessionId: "s", entries, at: iso(BASE) };

    const out = makeCapture(true, 80);
    new HumanEventRenderer({
      output: out.stream,
      terminal: { isTTY: true, color: "none", unicode: true, width: 80 },
      spinner: false,
    }).handle(event);
    const text = out.text();
    expect(text).toContain("✓ 任务项 1");
    expect(text).toContain("▸ 任务项 3");
    expect(text).toContain("○ 任务项 6");
    expect(text).not.toContain("任务项 7");
    expect(text).toContain("还有 2 项");

    const verboseOut = makeCapture(true, 80);
    new HumanEventRenderer({
      output: verboseOut.stream,
      terminal: { isTTY: true, color: "none", unicode: true, width: 80 },
      verbose: true,
      spinner: false,
    }).handle(event);
    expect(verboseOut.text()).toContain("任务项 8");
    expect(verboseOut.text()).not.toContain("还有 2 项");
  });

  test("formatStartupBanner renders box card, badges, and legacy source with ASCII/narrow support", () => {
    const home = makeTempDir("yc-banner-home-");
    const cwd = makeTempDir("yc-banner-cwd-");
    const cfg = new ConfigManager({ homeDir: home });
    cfg.updateConfig((c) => {
      c.providers = [{
        id: "demo",
        name: "Demo",
        protocol: "openai-chat",
        baseUrl: "http://127.0.0.1:1/v1",
        defaultModel: "m1",
        models: [{ id: "m1", contextWindow: 128_000 }],
      }];
      c.active = { providerId: "demo", model: "m1", reasoningEffort: "medium" };
      return c;
    });
    const runtime = new AgentRuntime({ homeDir: home, cwd });
    try {
      const session = runtime.createSession({ cwd, model: "demo::m1", mode: "acceptEdits" });
      const rich = formatStartupBanner(session, runtime, { isTTY: true, color: "truecolor", width: 80, unicode: true }, "dark");
      const richLines = stripAnsi(rich).split("\n").filter(Boolean);
      expect(richLines[0]?.startsWith("╭")).toBe(true);
      expect(richLines.at(-1)?.startsWith("╰")).toBe(true);
      expect(stripAnsi(rich)).toContain("Yanhuo Coder");
      expect(stripAnsi(rich)).toContain("[acceptEdits]");
      for (const line of richLines) expect(stringWidth(line)).toBeLessThanOrEqual(80);

      const ascii = formatStartupBanner(session, runtime, { isTTY: true, color: "none", width: 48, unicode: false }, "light");
      expect(ascii).not.toContain("\x1b");
      expect(ascii).not.toContain("╭");
      expect(ascii).toContain("+");
      for (const line of ascii.split("\n").filter(Boolean)) expect(stringWidth(line)).toBeLessThanOrEqual(48);
    } finally {
      runtime.core.close();
    }
  });

  test("formatStartupBanner stays strictly within width for narrow terminals (< 36) and preserves >= 36 layout", () => {
    const home = makeTempDir("yc-banner-narrow-home-");
    const cwd = makeTempDir("yc-banner-narrow-cwd-");
    const cfg = new ConfigManager({ homeDir: home });
    cfg.updateConfig((c) => {
      c.providers = [{
        id: "demo",
        name: "Demo Provider",
        protocol: "openai-chat",
        baseUrl: "http://127.0.0.1:1/v1",
        defaultModel: "very-long-model-identifier-v1",
        models: [{ id: "very-long-model-identifier-v1", contextWindow: 128_000 }],
      }];
      c.active = { providerId: "demo", model: "very-long-model-identifier-v1", reasoningEffort: "medium" };
      return c;
    });
    const runtime = new AgentRuntime({ homeDir: home, cwd });
    try {
      const session = runtime.createSession({ cwd, model: "demo::very-long-model-identifier-v1", mode: "acceptEdits" });

      for (const width of [20, 24, 30, 35]) {
        const unicodeBanner = formatStartupBanner(
          session,
          runtime,
          { isTTY: true, color: "truecolor", width, unicode: true },
          "dark",
        );
        const unicodeLines = stripAnsi(unicodeBanner).split("\n").filter(Boolean);
        expect(unicodeLines[0]?.startsWith("╭")).toBe(true);
        expect(unicodeLines.at(-1)?.startsWith("╰")).toBe(true);
        for (const line of unicodeLines) {
          expect(stringWidth(line)).toBeLessThanOrEqual(width);
        }

        const asciiBanner = formatStartupBanner(
          session,
          runtime,
          { isTTY: true, color: "none", width, unicode: false },
          "light",
        );
        expect(asciiBanner).not.toContain("\x1b");
        const asciiLines = asciiBanner.split("\n").filter(Boolean);
        expect(asciiLines[0]?.startsWith("+")).toBe(true);
        expect(asciiLines.at(-1)?.startsWith("+")).toBe(true);
        for (const line of asciiLines) {
          expect(stringWidth(line)).toBeLessThanOrEqual(width);
        }
      }

      for (const width of [36, 60, 80]) {
        const normalBanner = formatStartupBanner(
          session,
          runtime,
          { isTTY: true, color: "truecolor", width, unicode: true },
          "dark",
        );
        const plain = stripAnsi(normalBanner);
        const lines = plain.split("\n").filter(Boolean);
        expect(lines[0]?.startsWith("╭")).toBe(true);
        expect(lines.at(-1)?.startsWith("╰")).toBe(true);
        expect(plain).toContain("Yanhuo Coder");
        expect(plain).toContain("[acceptEdits]");
        expect(plain).toContain("模型");
        expect(plain).toContain("权限");
        for (const line of lines) {
          expect(stringWidth(line)).toBeLessThanOrEqual(width);
        }
        if (width >= 60) {
          expect(lines[1]).toMatch(/Yanhuo Coder.*v\d/);
        }
      }
    } finally {
      runtime.core.close();
    }
  });

  test("formatPermissionCard renders colored risk tags, highlighted command, and 10-line edit diff preview", () => {
    const caps: TerminalCapabilities = { isTTY: true, color: "truecolor", width: 80, unicode: true, theme: "dark" };
    const editCard = formatPermissionCard(
      {
        kind: "sensitive",
        action: "edit",
        title: "修改配置文件",
        description: "edit .env",
        toolName: "edit_file",
        path: ".env",
        input: {
          path: ".env",
          old_text: Array.from({ length: 8 }, (_, i) => `old_${i}`).join("\n"),
          new_text: Array.from({ length: 8 }, (_, i) => `new_${i}`).join("\n"),
        },
        timeoutMs: 1000,
      },
      caps,
    );
    const editPlain = stripAnsi(editCard);
    expect(editPlain).toContain("[敏感路径]");
    expect(editPlain).toContain("[写入]");
    expect(editPlain).toContain("变更预览:");
    expect(editPlain).toContain("剩余");
    expect(editPlain).toContain("-old_0");

    const cmdCard = formatPermissionCard(
      {
        kind: "command",
        action: "command",
        title: "执行命令",
        description: "run",
        toolName: "run_command",
        command: "echo $HOME # test",
        input: { command: "echo $HOME # test" },
        timeoutMs: 1000,
      },
      caps,
    );
    expect(stripAnsi(cmdCard)).toContain("[命令]");
    expect(stripAnsi(cmdCard)).toContain("echo $HOME # test");
    expect(cmdCard).toContain("\x1b[");

    const netCard = formatPermissionCard(
      {
        kind: "network",
        action: "network",
        title: "网络请求",
        description: "fetch",
        toolName: "web_fetch",
        input: {},
        timeoutMs: 1000,
      },
      caps,
    );
    expect(stripAnsi(netCard)).toContain("[网络]");
  });

  test("/theme command validates, persists, and triggers live theme callback", async () => {
    const home = makeTempDir("yc-theme-home-");
    const cwd = makeTempDir("yc-theme-cwd-");
    const cfg = new ConfigManager({ homeDir: home });
    cfg.updateConfig((c) => {
      c.providers = [{
        id: "demo",
        name: "Demo",
        protocol: "openai-chat",
        baseUrl: "http://127.0.0.1:1/v1",
        defaultModel: "m1",
        models: [{ id: "m1" }],
      }];
      c.active = { providerId: "demo", model: "m1", reasoningEffort: "off" };
      return c;
    });
    const runtime = new AgentRuntime({ homeDir: home, cwd });
    const prompter = new ConsolePrompter(new PassThrough(), new PassThrough());
    const session = runtime.createSession({ cwd, model: "demo::m1" });
    const printed: string[] = [];
    const seen: string[] = [];
    try {
      await handleSlashCommand("/theme light", session, runtime, cwd, prompter, {
        print: (line = "") => printed.push(line),
        onThemeChange: (t) => seen.push(t),
      });
      expect(seen).toEqual(["light"]);
      expect(cfg.loadConfig().ui.theme).toBe("light");
      expect(printed.join("\n")).toContain("light");

      printed.length = 0;
      await handleSlashCommand("/theme invalid", session, runtime, cwd, prompter, {
        print: (line = "") => printed.push(line),
      });
      expect(printed.join("\n")).toContain("无效主题");
      expect(cfg.loadConfig().ui.theme).toBe("light");
    } finally {
      prompter.close();
      runtime.core.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Composer: Bracketed Paste, CJK cursor/backspace, inline trigger, restoration
// ---------------------------------------------------------------------------

describe("Composer", () => {
  test("Bracketed Paste keeps multi-line content as one submission and collapses >6 lines", async () => {
    const input = new FakeTTYInput();
    const output = new FakeTTYOutput(80);
    const prompter = new ConsolePrompter(input, output);
    const caps: TerminalCapabilities = { isTTY: true, color: "truecolor", width: 80, unicode: true, theme: "dark" };

    try {
      // Short multi-line paste (3 lines) stays inline without accidental submit.
      const shortPromise = prompter.withRawInput((inp, out, sig) =>
        runComposerSession(inp, out, { capabilities: caps, escapeTimeoutMs: 15 }, sig),
      );
      await Bun.sleep(5);
      expect(output.text).toContain("\x1b[?2004h");
      input.write("\x1b[200~line1\nline2\nline3\x1b[201~");
      input.write(" tail");
      input.write("\r");
      const shortRes = await shortPromise;
      expect(shortRes.answer).toBe("line1\nline2\nline3 tail");
      expect(output.text).toContain("\x1b[?2004l");
      expect(input.rawMode).toBe(false);

      // Long paste (>6 lines) collapses to [已粘贴 8 行] preview and expands on submit.
      output.text = "";
      const longLines = Array.from({ length: 8 }, (_, i) => `row-${i + 1}`).join("\n");
      const longPromise = prompter.withRawInput((inp, out, sig) =>
        runComposerSession(inp, out, { capabilities: caps, escapeTimeoutMs: 15 }, sig),
      );
      await Bun.sleep(5);
      // Split paste marker across chunks to verify stream buffering.
      input.write("\x1b[20");
      input.write("0~" + longLines.slice(0, 10));
      input.write(longLines.slice(10) + "\x1b[20");
      input.write("1~ 请解释这段代码");
      await Bun.sleep(5);
      expect(stripAnsi(output.text)).toContain("[已粘贴 8 行]");
      input.write("\r");
      const longRes = await longPromise;
      expect(longRes.answer).toBe(`${longLines} 请解释这段代码`);
      expect(output.text).toContain("\x1b[?2004l");
      expect(output.text).toContain("\x1b[?25h");
      expect(input.rawMode).toBe(false);
    } finally {
      prompter.close();
    }
  });

  test("handles CJK cursor movement, Backspace, Ctrl+J, Alt+Enter, Ctrl+W, Ctrl+U, and history", async () => {
    const input = new FakeTTYInput();
    const output = new FakeTTYOutput(80);
    const prompter = new ConsolePrompter(input, output);
    const caps: TerminalCapabilities = { isTTY: true, color: "none", width: 80, unicode: true };

    try {
      const promise = prompter.withRawInput((inp, out, sig) =>
        runComposerSession(inp, out, { capabilities: caps, history: ["上一条命令"], escapeTimeoutMs: 15 }, sig),
      );
      await Bun.sleep(5);
      input.write("你好世界");
      input.write("\x1b[D\x1b[D"); // left 2 Chinese chars -> cursor between 你好 and 世界
      input.write("\x7f"); // backspace 好 -> 你|世界
      input.write("\x05"); // End -> 你世界|
      input.write("\n"); // Ctrl+J inserts newline
      input.write("第二行");
      input.write("\x1b\r"); // Alt+Enter inserts newline
      input.write("dropword");
      input.write("\x17"); // Ctrl+W removes dropword
      input.write("第三行");
      input.write("\r");
      const res = await promise;
      expect(res.answer).toBe("你世界\n第二行\n第三行");
      expect(output.text).toContain("\x1b[?2004l");

      // History Up + Ctrl+U
      const histPromise = prompter.withRawInput((inp, out, sig) =>
        runComposerSession(inp, out, { capabilities: caps, history: ["历史任务"], escapeTimeoutMs: 15 }, sig),
      );
      await Bun.sleep(5);
      input.write("\x1b[A"); // Up -> 历史任务
      input.write(" 补充");
      input.write("\r");
      expect((await histPromise).answer).toBe("历史任务 补充");

      const clearPromise = prompter.withRawInput((inp, out, sig) =>
        runComposerSession(inp, out, { capabilities: caps, escapeTimeoutMs: 15 }, sig),
      );
      await Bun.sleep(5);
      input.write("要清空的内容");
      input.write("\x15"); // Ctrl+U
      input.write("新内容\r");
      expect((await clearPromise).answer).toBe("新内容");
    } finally {
      prompter.close();
    }
  });

  test("inline / and @ triggers complete at cursor on Tab, and Ctrl+C restores bracketed paste", async () => {
    const input = new FakeTTYInput();
    const output = new FakeTTYOutput(80);
    const prompter = new ConsolePrompter(input, output);
    const caps: TerminalCapabilities = { isTTY: true, color: "truecolor", width: 80, unicode: true, theme: "dark" };

    expect(detectInlineTrigger("/mo", 3)).toEqual({ kind: "slash", query: "mo", start: 0, end: 3 });
    expect(detectInlineTrigger("请看 @app", 7)).toEqual({ kind: "file", query: "app", start: 3, end: 7 });
    expect(detectInlineTrigger("email a@b", 9)).toBeNull();

    try {
      const slashPromise = prompter.withRawInput((inp, out, sig) =>
        runComposerSession(
          inp,
          out,
          {
            capabilities: caps,
            completeTrigger: (t) =>
              t.kind === "slash"
                ? [
                    { insertText: "/model", label: "/model", detail: "切换模型" },
                    { insertText: "/models", label: "/models", detail: "模型列表" },
                  ]
                : [],
            escapeTimeoutMs: 15,
          },
          sig,
        ),
      );
      await Bun.sleep(5);
      input.write("/mo");
      input.write("\x1b[B"); // select second candidate (/models)
      input.write("\t"); // accept
      input.write("\r");
      expect((await slashPromise).answer).toBe("/models");

      // Ctrl+C restores \x1b[?2004l and rawMode=false
      output.text = "";
      const cancelPromise = prompter.withRawInput((inp, out, sig) =>
        runComposerSession(inp, out, { capabilities: caps, escapeTimeoutMs: 15 }, sig),
      );
      await Bun.sleep(5);
      input.write("未发送内容");
      input.write("\x03");
      const cancelled = await cancelPromise;
      expect(cancelled).toMatchObject({ cancelled: true, interrupted: true, hadText: true });
      expect(output.text).toContain("\x1b[?2004l");
      expect(output.text).toContain("\x1b[?25h");
      expect(input.rawMode).toBe(false);
    } finally {
      prompter.close();
    }
  });

  test("wrapLogicalLineForComposer respects CJK double width and formatSubmittedPrompt uses left prompt glyph", () => {
    const rows = wrapLogicalLineForComposer("你好世界abc", 0, 6);
    expect(rows.length).toBe(2);
    expect(stringWidth(rows[0]!.text)).toBeLessThanOrEqual(6);
    expect(rows[0]!.text).toBe("你好世");
    expect(rows[1]!.text).toBe("界abc");

    const submitted = stripAnsi(formatSubmittedPrompt("第一行\n第二行", { isTTY: true, color: "truecolor", width: 80, unicode: true }));
    expect(submitted).toBe("❯ 第一行\n  第二行");

    const keys: string[] = [];
    const parser = new ComposerKeyParser((k) => keys.push(`${k.type}:${"text" in k ? k.text : ""}`), 10);
    parser.feed("\x1b[200~a\nb\x1b[201~\n\r");
    parser.dispose();
    expect(keys).toEqual(["paste:a\nb", "newline:", "enter:"]);
  });

  test("collapsed bracketed paste (>6 lines) with String.replace special tokens submits verbatim", async () => {
    const input = new FakeTTYInput();
    const output = new FakeTTYOutput(80);
    const prompter = new ConsolePrompter(input, output);
    const caps: TerminalCapabilities = { isTTY: true, color: "truecolor", width: 80, unicode: true, theme: "dark" };
    const specialPaste = [
      "const price = '$$100';",
      "const matched = '$&';",
      "const after = \"$'trailing\";",
      "const before = '$`leading';",
      "const group = '$1 and $2';",
      "tokens: $$ $& $' $` $1",
      "line-7: $$&$'`$1",
      "line-8: final",
    ].join("\n");

    try {
      const promise = prompter.withRawInput((inp, out, sig) =>
        runComposerSession(inp, out, { capabilities: caps, escapeTimeoutMs: 15 }, sig),
      );
      await Bun.sleep(5);
      input.write("PREFIX ");
      input.write(`\x1b[200~${specialPaste}\x1b[201~`);
      input.write(" SUFFIX");
      await Bun.sleep(5);

      const preview = stripAnsi(output.text);
      expect(preview).toContain("[已粘贴 8 行]");
      expect(preview).not.toContain("const matched");

      input.write("\r");
      const res = await promise;
      expect(res.cancelled).toBe(false);
      expect(res.answer).toBe(`PREFIX ${specialPaste} SUFFIX`);
      expect(output.text).toContain("\x1b[?2004l");
      expect(output.text).toContain("\x1b[?25h");
      expect(input.rawMode).toBe(false);
    } finally {
      prompter.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 6. runTaskCommand theme & spinner wiring
// ---------------------------------------------------------------------------

describe("runTaskCommand theme and spinner wiring", () => {
  function writeRunConfig(home: string, baseUrl: string, theme: "system" | "dark" | "light"): void {
    const cfg = new ConfigManager({ homeDir: home });
    cfg.updateConfig((c) => {
      c.providers = [{
        id: "demo",
        name: "Demo",
        protocol: "openai-chat",
        baseUrl,
        apiKey: "test-key",
        enabled: true,
        isLocal: true,
        defaultModel: "m1",
        timeoutMs: 5000,
        maxRetries: 0,
        models: [{ id: "m1", contextWindow: 128_000, maxOutputTokens: 4096, supportsTools: true, supportsReasoning: false }],
      }];
      c.active = { providerId: "demo", model: "m1", reasoningEffort: "off" };
      c.mcpServers = {};
      c.hooks = [];
      c.memory = { enabled: false, projectFiles: false };
      c.ui = { theme, showReasoning: false };
      return c;
    });
  }

  test("wires config ui.theme via getTheme and clears spinner via onBeforePrompt before permission picker", async () => {
    const home = makeTempDir("yc-run-theme-home-");
    const cwd = makeTempDir("yc-run-theme-cwd-");
    fs.writeFileSync(path.join(cwd, "note.txt"), "old\n", "utf8");

    const server = await startMockModelServer((req) => {
      if (req.count === 1) {
        return {
          sse: openAiChatToolCallSse([
            { id: "call_1", name: "edit_file", arguments: { path: "note.txt", old_text: "old", new_text: "new" } },
          ]),
        };
      }
      return { sse: openAiChatTextSse("done") };
    });

    const savedEnv = {
      TERM: process.env.TERM,
      FORCE_COLOR: process.env.FORCE_COLOR,
      NO_COLOR: process.env.NO_COLOR,
      COLORFGBG: process.env.COLORFGBG,
    };
    process.env.TERM = "xterm-256color";
    process.env.FORCE_COLOR = "3";
    delete process.env.NO_COLOR;
    delete process.env.COLORFGBG;

    const callOrder: string[] = [];
    let pickerOutput = "";
    let stdoutText = "";
    const stdoutSpy = spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      stdoutText += typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
      return true;
    });
    const origClearSpinner = HumanEventRenderer.prototype.clearSpinner;
    const clearSpinnerSpy = spyOn(HumanEventRenderer.prototype, "clearSpinner").mockImplementation(function (this: HumanEventRenderer) {
      callOrder.push("clearSpinner");
      return origClearSpinner.call(this);
    });
    const origIsTty = Object.getOwnPropertyDescriptor(ConsolePrompter.prototype, "isTTY");
    const origCanRaw = Object.getOwnPropertyDescriptor(ConsolePrompter.prototype, "canUseRawMode");
    Object.defineProperty(ConsolePrompter.prototype, "isTTY", { configurable: true, get: () => true });
    Object.defineProperty(ConsolePrompter.prototype, "canUseRawMode", { configurable: true, get: () => true });
    const withRawSpy = spyOn(ConsolePrompter.prototype, "withRawInput").mockImplementation(async (session) => {
      callOrder.push("picker");
      const fakeInput = new FakeTTYInput();
      const fakeOutput = new FakeTTYOutput(80);
      const closeCtrl = new AbortController();
      try {
        const pending = session(fakeInput, fakeOutput, closeCtrl.signal);
        await Bun.sleep(5);
        fakeInput.write("\r"); // select default "拒绝 (Deny)"
        const result = await pending;
        pickerOutput = fakeOutput.text;
        return result;
      } finally {
        closeCtrl.abort();
        fakeInput.destroy();
      }
    });

    try {
      writeRunConfig(home, server.baseUrl, "light");
      const exitCode = await runTaskCommand({
        command: "run",
        args: ["update note"],
        options: {
          home,
          cwd,
          permissionMode: "default",
          json: false,
          verbose: false,
          help: false,
          version: false,
        },
      });

      expect(exitCode).toBe(0);
      expect(clearSpinnerSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
      expect(callOrder.slice(0, 2)).toEqual(["clearSpinner", "picker"]);
      expect(stripAnsi(pickerOutput)).toContain("权限确认");
      expect(stripAnsi(pickerOutput)).toContain("[写入]");
      // Light-theme truecolor diff background tints prove getTheme() returned "light" (not dark fallback).
      expect(pickerOutput).toContain("\x1b[48;2;226;244;228m");
      expect(pickerOutput).toContain("\x1b[48;2;252;232;232m");
      expect(pickerOutput).not.toContain("\x1b[48;2;28;52;34m");
      // HumanEventRenderer also received ui.theme="light" (light brand color vs dark brand color).
      expect(stdoutText).toContain("\x1b[38;2;168;78;22m");
      expect(stdoutText).not.toContain("\x1b[38;2;201;138;94m");
    } finally {
      stdoutSpy.mockRestore();
      clearSpinnerSpy.mockRestore();
      if (origIsTty) Object.defineProperty(ConsolePrompter.prototype, "isTTY", origIsTty);
      if (origCanRaw) Object.defineProperty(ConsolePrompter.prototype, "canUseRawMode", origCanRaw);
      withRawSpy.mockRestore();
      for (const [key, val] of Object.entries(savedEnv)) {
        if (val === undefined) delete process.env[key];
        else process.env[key] = val;
      }
      await server.close();
    }
  });

  test("clears spinner and exits cleanly on SIGINT and SIGTERM aborts", async () => {
    const home = makeTempDir("yc-run-sig-home-");
    const cwd = makeTempDir("yc-run-sig-cwd-");

    const gate: { notify: (() => void) | null; release: (() => void) | null } = {
      notify: null,
      release: null,
    };
    const waitForRequest = () =>
      new Promise<void>((resolve) => {
        gate.notify = resolve;
      });

    const server = await startMockModelServer(async () => {
      gate.notify?.();
      gate.notify = null;
      await new Promise<void>((resolve) => {
        gate.release = resolve;
      });
      return { sse: openAiChatTextSse("cancelled") };
    });

    const stdoutSpy = spyOn(process.stdout, "write").mockImplementation(() => true);
    const clearSpinnerSpy = spyOn(HumanEventRenderer.prototype, "clearSpinner");
    try {
      writeRunConfig(home, server.baseUrl, "dark");

      for (const [signal, expectedCode] of [
        ["SIGINT", 130],
        ["SIGTERM", 143],
      ] as const) {
        clearSpinnerSpy.mockClear();
        const beforeListeners = new Set(process.listeners(signal));
        const requestSeen = waitForRequest();
        const runPromise = runTaskCommand({
          command: "run",
          args: [`cancel via ${signal}`],
          options: {
            home,
            cwd,
            permissionMode: "default",
            json: false,
            verbose: false,
            help: false,
            version: false,
          },
        });

        await requestSeen;
        const added = process.listeners(signal).filter((fn) => !beforeListeners.has(fn));
        expect(added.length).toBe(1);
        (added[0] as () => void)();
        gate.release?.();
        gate.release = null;

        const exitCode = await runPromise;
        expect(exitCode).toBe(expectedCode);
        expect(clearSpinnerSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
        expect(process.listeners(signal).filter((fn) => !beforeListeners.has(fn)).length).toBe(0);
      }
    } finally {
      gate.release?.();
      stdoutSpy.mockRestore();
      clearSpinnerSpy.mockRestore();
      await server.close();
    }
  });
});
