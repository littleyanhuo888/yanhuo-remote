import path from "node:path";
import { pathWithin, truncate, type AgentEvent, type TokenUsage } from "../../../packages/shared/src/index";
import { parseDiffSummary, renderUnifiedDiff, type DiffSummary } from "./render/diff";
import { renderMarkdown } from "./render/markdown";
import { TerminalSpinner } from "./render/spinner";
import { StreamMarkdownRenderer } from "./render/stream-markdown";
import {
  createStyle,
  detectTerminalCapabilities,
  formatDurationMs,
  formatTokenCount,
  glyphsFor,
  parseIsoMs,
  resolveTheme,
  sanitizeTerminalOutput,
  stringWidth,
  truncateToWidth,
  wrapText,
  type GlyphSet,
  type Style,
  type TerminalCapabilities,
  type ThemePreference,
} from "./render/terminal";

export { condenseDiffLines, formatDiffFileStat, formatDiffTotals, parseDiffSummary, parseHunkHeader, renderUnifiedDiff } from "./render/diff";
export type { DiffDisplayLine, DiffFileStat, DiffLineKind, DiffSummary, RenderedUnifiedDiff, RenderUnifiedDiffOptions } from "./render/diff";
export {
  highlightCodeLine,
  isTableSeparatorRow,
  normalizeCodeLanguage,
  renderCodeBoxBottom,
  renderCodeBoxLine,
  renderCodeBoxTop,
  renderInline,
  renderMarkdown,
  renderPipeTable,
} from "./render/markdown";
export { TerminalSpinner } from "./render/spinner";
export type { SpinnerOptions } from "./render/spinner";
export { StreamMarkdownRenderer } from "./render/stream-markdown";
export type { StreamMarkdownOptions } from "./render/stream-markdown";
export {
  createStyle,
  detectTerminalCapabilities,
  formatDurationMs,
  formatTokenCount,
  formatWindowTitle,
  glyphsFor,
  padEndToWidth,
  resolveTheme,
  sanitizeTerminalOutput,
  stringWidth,
  stripAnsi,
  TerminalTitleController,
  truncateToWidth,
  wrapText,
} from "./render/terminal";
export type { BadgeTone, ColorLevel, GlyphSet, ResolvedTheme, Style, TerminalCapabilities, ThemePreference } from "./render/terminal";

const READ_ONLY_TOOL_NAMES = new Set([
  "read_file",
  "grep",
  "glob",
  "list_files",
  "list_directory",
  "list_dir",
]);

export interface HumanEventRendererOptions {
  verbose?: boolean;
  showTurnSummary?: boolean;
  /** Show a folded single-line gray preview of reasoning deltas while thinking. */
  showReasoning?: boolean;
  /** Theme preference ("system" | "dark" | "light"). */
  theme?: ThemePreference;
  /** Force-enable or disable the live in-place spinner (defaults to auto for real TTYs). */
  spinner?: boolean;
  /** Enable incremental streaming Markdown in rich mode (defaults to true in rich mode). */
  streamMarkdown?: boolean;
  /** Group consecutive read-only tool calls in non-verbose spinner mode (defaults to true). */
  groupReadTools?: boolean;
  output?: NodeJS.WritableStream;
  errorOutput?: NodeJS.WritableStream;
  /** Optional workspace root used to display tool paths relative to the workspace. */
  cwd?: string;
  /** Optional environment map for capability detection (defaults to process.env). */
  env?: NodeJS.ProcessEnv;
  /**
   * Override individual terminal capabilities (color, width, unicode, isTTY, theme).
   * Intended for tests and for future embedding; normally capabilities are
   * detected from the output stream and the process environment.
   */
  terminal?: Partial<TerminalCapabilities>;
}

export interface StatusBarState {
  model: string;
  effort: string;
  mode: string;
  contextTokens?: number | null;
  contextWindow?: number | null;
  workspaceName: string;
  gitBranch?: string | null;
  activeTasks?: number;
  turnTokens?: number;
}

/**
 * Format a compact single-line adaptive status bar. Lower-priority segments
 * are dropped cleanly on narrow terminals so the bar never wraps or breaks.
 */
export function formatStatusBar(state: StatusBarState, capabilities: TerminalCapabilities): string {
  const width = Math.max(8, capabilities.width);
  const style = createStyle(capabilities.color, capabilities.theme ?? "dark");
  const glyphs = glyphsFor(capabilities.unicode);
  const sep = style.dim(` ${glyphs.dot} `);

  const modeStyled =
    state.mode === "bypassPermissions"
      ? style.yellow(state.mode)
      : state.mode === "plan"
        ? style.cyan(state.mode)
        : style.dim(state.mode);

  let ctxText = "ctx --";
  let ctxStyled = style.dim(ctxText);
  let ctxBarStyled: string | null = null;
  if (typeof state.contextTokens === "number" && Number.isFinite(state.contextTokens)) {
    if (typeof state.contextWindow === "number" && state.contextWindow > 0) {
      const pct = Math.min(999, Math.round((state.contextTokens / state.contextWindow) * 100));
      const clamped = Math.max(0, Math.min(100, pct));
      const barLen = 10;
      const filled = Math.round((clamped / 100) * barLen);
      const fillStr = glyphs.barFilled.repeat(filled);
      const emptyStr = glyphs.barEmpty.repeat(barLen - filled);
      ctxText = `ctx ${pct}%`;
      const colorize = pct >= 85 ? style.red : pct >= 70 ? style.yellow : style.dim;
      ctxStyled = colorize(ctxText);
      const coloredBar = `${pct >= 85 ? style.red(fillStr) : pct >= 70 ? style.yellow(fillStr) : style.brand(fillStr)}${style.dim(emptyStr)}`;
      ctxBarStyled = `${ctxStyled} ${coloredBar}`;
    } else {
      ctxText = `ctx ${formatTokenCount(state.contextTokens)}`;
      ctxStyled = style.dim(ctxText);
    }
  }

  const activeTasks = Math.max(0, Math.floor(state.activeTasks ?? 0));
  const turnTokens = Math.max(0, Math.floor(state.turnTokens ?? 0));
  const branch = state.gitBranch && state.gitBranch !== "—" && state.gitBranch !== "-" ? state.gitBranch : "";
  const workspace = state.workspaceName.trim();

  interface Segment {
    key: string;
    text: string;
    priority: number;
  }

  const segments: Segment[] = [
    { key: "model", text: style.brand(sanitizeTerminalOutput(state.model || "no-model")), priority: 10 },
    { key: "effort", text: style.dim(sanitizeTerminalOutput(state.effort || "off")), priority: 6 },
    { key: "mode", text: modeStyled, priority: 9 },
    { key: "ctx", text: ctxBarStyled ?? ctxStyled, priority: 8 },
  ];
  if (workspace) {
    segments.push({ key: "workspace", text: style.dim(sanitizeTerminalOutput(workspace)), priority: 3 });
  }
  if (branch) {
    segments.push({ key: "branch", text: style.cyan(sanitizeTerminalOutput(branch)), priority: 4 });
  }
  segments.push({
    key: "tasks",
    text: activeTasks > 0 ? style.yellow(`tasks ${activeTasks}`) : style.dim("tasks 0"),
    priority: activeTasks > 0 ? 7 : 2,
  });
  segments.push({
    key: "turn",
    text: turnTokens > 0 ? style.dim(`turn ${formatTokenCount(turnTokens)}`) : style.dim("turn 0"),
    priority: turnTokens > 0 ? 5 : 1,
  });

  const active = [...segments];
  const join = () => active.map((segment) => segment.text).join(sep);

  // First degrade the context progress bar back to plain percentage before
  // dropping other useful status segments on narrower terminals.
  if (ctxBarStyled && stringWidth(join()) > width) {
    const ctxSeg = active.find((segment) => segment.key === "ctx");
    if (ctxSeg) ctxSeg.text = ctxStyled;
  }

  while (active.length > 1 && stringWidth(join()) > width) {
    let lowestIndex = 0;
    for (let index = 1; index < active.length; index++) {
      if (active[index]!.priority < active[lowestIndex]!.priority) lowestIndex = index;
    }
    active.splice(lowestIndex, 1);
  }

  const line = join();
  return stringWidth(line) <= width ? line : truncateToWidth(line, width, glyphs.ellipsis);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function oneLine(value: string, max = 180): string {
  return truncate(value.replace(/\s+/g, " ").trim(), max);
}

function formatWorkspacePath(rawPath: string, cwd?: string): string {
  if (!cwd) return rawPath;
  const trimmed = rawPath.trim();
  if (!trimmed || !path.isAbsolute(trimmed)) return trimmed;
  const root = path.resolve(cwd);
  const resolved = path.resolve(trimmed);
  if (!pathWithin(root, resolved)) return trimmed;
  const relative = path.relative(root, resolved).replace(/\\/g, "/");
  return relative || ".";
}

/**
 * Extract a short, human-legible summary of a tool call's input: the target
 * path for file tools (workspace-relative when cwd is known), the command line
 * for shell tools, a pattern/query for search-like tools, or a compact JSON
 * preview as a last resort.
 */
export function summarizeToolInput(input: unknown, cwd?: string): string {
  if (!isRecord(input)) return "";
  const keys = Object.keys(input);
  if (!keys.length) return "";
  const stringField = (...names: string[]): string => {
    for (const name of names) {
      const value = input[name];
      if (typeof value === "string" && value.trim()) return value;
    }
    return "";
  };
  const rawPath = stringField("path", "file_path", "filePath", "notebook_path", "target_file");
  const displayPath = rawPath ? formatWorkspacePath(rawPath, cwd) : "";
  const command = stringField("command", "cmd", "command_line");
  const pattern = stringField("pattern", "query", "url", "regex", "question");
  // The most action-relevant field wins: shell commands first, then search
  // patterns (the path of a grep is context, not content), then bare paths.
  if (command) return oneLine(command, 180);
  if (pattern && displayPath && displayPath !== ".") return `${oneLine(pattern, 110)} in ${oneLine(displayPath, 60)}`;
  if (pattern) return oneLine(pattern, 160);
  if (displayPath) return oneLine(displayPath, 160);
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (["content", "patch", "old_text", "new_text", "edits", "input"].includes(key)) {
      copy[key] = `[${typeof value === "string" ? value.length : 0} chars]`;
    } else copy[key] = value;
  }
  try {
    return oneLine(JSON.stringify(copy), 180);
  } catch {
    return "";
  }
}

export function formatUsage(usage: TokenUsage): string {
  const input = usage.inputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  const total = usage.totalTokens ?? input + output;
  const cached: string[] = [];
  if (usage.cachedReadTokens) cached.push(`cached read ${usage.cachedReadTokens}`);
  if (usage.cachedWriteTokens) cached.push(`cached write ${usage.cachedWriteTokens}`);
  return `input ${input}, output ${output}, total ${total}${cached.length ? ` (${cached.join(", ")})` : ""}`;
}

function diffStatSentence(summary: DiffSummary): string {
  const files = summary.files.length;
  if (!files) return `+${summary.added} -${summary.removed}`;
  const noun = files === 1 ? "file" : "files";
  return `+${summary.added} -${summary.removed} in ${files} ${noun}`;
}

function diffTotalsStyled(summary: DiffSummary, style: Style, glyphs: GlyphSet): string {
  const parts: string[] = [];
  if (summary.added > 0) parts.push(style.diffAdd(`+${summary.added}`));
  if (summary.removed > 0) parts.push(style.diffDel(`-${summary.removed}`));
  const base = parts.join(" ");
  if (summary.files.length > 1) return `${base}${style.dim(` ${glyphs.dot} ${summary.files.length} files`)}`;
  return base;
}

function conciseErrorSummary(output: string): string {
  const first = output
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => sanitizeTerminalOutput(line).trim())
    .find((line) => line.length > 0);
  return first ? oneLine(first, 80) : "";
}

/**
 * Human-readable renderer for agent events.
 *
 * Two presentation modes exist:
 *  - rich: the output stream is a TTY, or color was explicitly forced with
 *    FORCE_COLOR (a terminal-like consumer such as a CI log viewer). Branded,
 *    width-aware, condensed output with ANSI color when supported; NO_COLOR
 *    and TERM=dumb disable all escape sequences but keep the layout.
 *  - plain: the output stream is piped/redirected. Stable, grep-friendly lines
 *    in the long-standing `[tool] …` / `[usage] …` format with no ANSI escapes
 *    and no markdown reinterpretation, safe for logs and scripts.
 *
 * Streaming contract: `message.delta` text passes through exactly once. When
 * `message.completed` arrives, only the not-yet-visible suffix of the final
 * text is appended, so text is never duplicated; completions that arrived
 * without any streaming print in full (markdown-rendered in rich mode).
 * `turn.completed` prints its text only when the turn produced no visible
 * message text at all.
 */
interface ReadToolGroupEntry {
  name: string;
  summary: string;
  durationMs: number | null;
  output: string;
}

export class HumanEventRenderer {
  private readonly output: NodeJS.WritableStream;
  private readonly errorOutput: NodeJS.WritableStream;
  private readonly verbose: boolean;
  private readonly showTurnSummary: boolean;
  private readonly showReasoning: boolean;
  private readonly cwd: string | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly capabilities: TerminalCapabilities;
  private readonly widthOverride: number | undefined;
  private readonly spinnerOption: boolean | undefined;
  private readonly useStreamMarkdown: boolean;
  private readonly groupReadTools: boolean;
  private style: Style;
  private readonly glyphs: GlyphSet;
  private readonly rich: boolean;
  private spinner: TerminalSpinner;
  private streamMd: StreamMarkdownRenderer;
  private assistantLineOpen = false;
  private readonly streams = new Map<string, { text: string }>();
  private readonly turnsWithPrintedText = new Set<string>();
  private readonly toolStarts = new Map<string, number>();
  private readonly activeTools = new Map<string, { name: string; summary: string; startedAt: number }>();
  private readonly turnStarts = new Map<string, number>();
  private readonly turnsWithTextStarted = new Set<string>();
  private readToolGroup: ReadToolGroupEntry[] = [];
  private compacting = false;
  private spinnerHasReasoning = false;
  private spinnerStartedAt: number | null = null;
  private contextTokens: number | null = null;
  private contextWindow: number | null = null;

  constructor(options: HumanEventRendererOptions = {}) {
    this.output = options.output ?? process.stdout;
    this.errorOutput = options.errorOutput ?? process.stderr;
    this.verbose = options.verbose === true;
    this.showTurnSummary = options.showTurnSummary !== false;
    this.showReasoning = options.showReasoning === true;
    this.cwd = options.cwd;
    this.env = options.env ?? process.env;
    const baseCaps = detectTerminalCapabilities(this.output, this.env, options.terminal ?? {});
    const resolvedTheme = options.terminal?.theme ?? resolveTheme(options.theme ?? "system", this.env);
    this.capabilities = { ...baseCaps, theme: resolvedTheme };
    this.widthOverride = options.terminal?.width;
    this.style = createStyle(this.capabilities.color, resolvedTheme, this.env);
    this.glyphs = glyphsFor(this.capabilities.unicode);
    // Rich presentation is for terminals — real ones, or piped output where
    // color was explicitly forced (FORCE_COLOR), which signals a terminal-like
    // consumer such as a CI log viewer. Plain piped output stays in the
    // stable, grep-friendly plain format.
    this.rich = this.capabilities.isTTY || this.capabilities.color !== "none";
    this.spinnerOption = options.spinner;
    this.useStreamMarkdown = options.streamMarkdown ?? this.rich;
    this.groupReadTools = options.groupReadTools ?? (this.rich && !this.verbose);
    const hasLiveTtyControl = typeof (this.output as { clearLine?: unknown }).clearLine === "function";
    const term = (this.env.TERM ?? "").toLowerCase();
    const autoSpinner = this.rich && this.capabilities.isTTY && this.capabilities.color !== "none" && term !== "dumb" && hasLiveTtyControl;
    this.spinner = new TerminalSpinner({
      output: this.output,
      capabilities: this.capabilities,
      style: this.style,
      getWidth: () => this.width(),
      env: this.env,
      enabled: this.spinnerOption !== undefined ? this.spinnerOption : autoSpinner,
    });
    this.streamMd = new StreamMarkdownRenderer({
      style: this.style,
      glyphs: this.glyphs,
      getWidth: () => this.width(),
      boxedCode: this.rich && (this.style.enabled || !this.capabilities.unicode || this.spinner.enabled),
    });
  }

  /** Whether rich terminal presentation is active (vs plain piped output). */
  isRichMode(): boolean {
    return this.rich;
  }

  /** Whether the animated in-place spinner is enabled for this renderer. */
  isSpinnerEnabled(): boolean {
    return this.spinner.enabled;
  }

  /** Update active color theme live (used by /theme command). */
  setTheme(theme: ThemePreference): void {
    const resolved = resolveTheme(theme, this.env);
    this.capabilities.theme = resolved;
    this.style = createStyle(this.capabilities.color, resolved, this.env);
    const wasEnabled = this.spinner.enabled;
    this.spinner.dispose();
    this.spinnerHasReasoning = false;
    this.spinnerStartedAt = null;
    this.spinner = new TerminalSpinner({
      output: this.output,
      capabilities: this.capabilities,
      style: this.style,
      getWidth: () => this.width(),
      env: this.env,
      enabled: this.spinnerOption !== undefined ? this.spinnerOption : wasEnabled,
    });
    this.streamMd = new StreamMarkdownRenderer({
      style: this.style,
      glyphs: this.glyphs,
      getWidth: () => this.width(),
      boxedCode: this.rich && (this.style.enabled || !this.capabilities.unicode || this.spinner.enabled),
    });
  }

  /** Clear any active spinner frame cleanly before external prompts or signals. */
  clearSpinner(): void {
    this.spinner.clear();
  }

  /** Detected terminal capabilities (a copy; mutating it has no effect). */
  terminalCapabilities(): TerminalCapabilities {
    return { ...this.capabilities };
  }

  /**
   * Current usable width. An explicit width override wins; otherwise TTY
   * streams are re-read so resizes are picked up between events.
   */
  private width(): number {
    if (typeof this.widthOverride === "number" && Number.isFinite(this.widthOverride)) {
      return Math.max(8, Math.floor(this.widthOverride));
    }
    const columns = (this.output as { columns?: number }).columns;
    if (this.capabilities.isTTY && typeof columns === "number" && Number.isFinite(columns) && columns >= 8) {
      return Math.floor(columns);
    }
    return this.capabilities.width;
  }

  handle(event: AgentEvent): void {
    switch (event.type) {
      case "session.created":
        // Context tracking is per-session; a new session starts empty rather
        // than inheriting the previous session's window usage.
        this.contextTokens = null;
        this.contextWindow = null;
        this.debug(`${event.type}: ${event.sessionId}`);
        break;
      case "session.updated":
        this.debug(`${event.type}: ${event.sessionId}`);
        break;
      case "state.changed":
        this.debug(`state ${event.state}${event.turnId ? ` (${event.turnId})` : ""}`);
        break;
      case "turn.started": {
        const at = parseIsoMs(event.at);
        if (at !== null) this.turnStarts.set(event.turnId, at);
        this.turnsWithTextStarted.delete(event.turnId);
        this.activeTools.clear();
        this.compacting = false;
        if (this.spinner.enabled) {
          this.spinnerStartedAt = Date.now();
          this.spinnerHasReasoning = false;
          this.spinner.start("思考中", { hint: "Ctrl+C 取消", resetTimer: true, startedAt: this.spinnerStartedAt });
        }
        this.debug(`turn started: ${event.turnId}`);
        break;
      }
      case "message.delta":
        if (event.kind === "text") {
          this.writeAssistantDelta(event.turnId, event.messageId, event.delta);
        } else if (this.verbose) {
          this.spinner.clear();
          const reasoning = sanitizeTerminalOutput(event.delta);
          this.errorOutput.write(this.rich ? this.style.dim(reasoning) : reasoning);
        } else if (this.showReasoning && this.spinner.enabled && !this.turnsWithTextStarted.has(event.turnId)) {
          this.spinner.setReasoning(event.delta);
          this.spinnerHasReasoning = true;
        }
        break;
      case "message.completed":
        this.completeAssistantMessage(event.turnId, event.messageId, event.text);
        break;
      case "tool.started": {
        const at = parseIsoMs(event.at);
        if (at !== null) this.toolStarts.set(event.toolCallId, at);
        this.toolStarted(event);
        break;
      }
      case "tool.progress":
        if (this.verbose) {
          this.spinner.clear();
          this.errorOutput.write(`[tool-progress] ${event.name}: ${oneLine(event.output, 500)}\n`);
        }
        break;
      case "tool.completed":
        this.toolCompleted(event);
        break;
      case "permission.requested":
        this.prepareForInterrupt();
        this.debug(`permission requested for ${event.name}`);
        break;
      case "permission.resolved":
        this.permissionResolved(event);
        break;
      case "user_input.requested":
        this.prepareForInterrupt();
        this.debug(`user input requested: ${oneLine(event.question)}`);
        break;
      case "user_input.resolved":
        if (event.cancelled) this.inputCancelled();
        else this.debug("user input answered");
        break;
      case "context.compacted":
        this.contextCompacted(event);
        break;
      case "usage.updated":
        this.usageUpdated(event);
        break;
      case "plan.updated":
        this.planUpdated(event.entries);
        break;
      case "subagent.updated":
        this.subagentUpdated(event);
        break;
      case "turn.completed":
        this.turnCompleted(event);
        break;
      case "turn.failed":
        this.turnFailed(event);
        break;
      case "turn.cancelled":
        this.turnCancelled(event);
        break;
    }
  }

  finish(): void {
    this.spinner.stop();
    this.spinnerHasReasoning = false;
    this.flushReadToolGroup();
    this.ensureAssistantLineEnd();
  }

  dispose(): void {
    this.spinner.dispose();
    this.spinnerHasReasoning = false;
    this.spinnerStartedAt = null;
    this.activeTools.clear();
    this.readToolGroup = [];
  }

  // -------------------------------------------------------------------------
  // low-level output helpers
  // -------------------------------------------------------------------------

  private debug(text: string): void {
    if (this.verbose) {
      this.spinner.clear();
      this.errorOutput.write(`[debug] ${text}\n`);
    }
  }

  private prepareForInterrupt(): void {
    this.spinner.clear();
    this.flushReadToolGroup();
    this.ensureAssistantLineEnd();
  }

  private resumeSpinnerIfNeeded(): void {
    if (!this.spinner.enabled) return;
    if (this.compacting) {
      this.spinnerHasReasoning = false;
      this.spinner.start(`压缩上下文中${this.glyphs.ellipsis}`, { resetTimer: false });
      return;
    }
    const entries = [...this.activeTools.values()];
    const last = entries[entries.length - 1];
    if (last) {
      this.spinnerHasReasoning = false;
      this.spinner.start(last.name, {
        ...(last.summary ? { detail: last.summary } : {}),
        startedAt: last.startedAt,
        resetTimer: false,
      });
    }
  }

  private writeAssistantDelta(turnId: string, messageId: string, delta: string): void {
    if (!delta) return;
    if (!this.turnsWithTextStarted.has(turnId)) {
      this.turnsWithTextStarted.add(turnId);
    }
    // Dedup bookkeeping uses the raw text; output streams (including piped
    // stdout) only ever see the sanitized form so injected control sequences
    // cannot corrupt terminals or logs.
    const sanitized = sanitizeTerminalOutput(delta);
    if (this.useStreamMarkdown && this.rich) {
      this.flushReadToolGroup();
      const rendered = this.streamMd.write(sanitized);
      if (rendered) {
        this.spinner.stop();
        this.spinnerHasReasoning = false;
        this.output.write(rendered);
        this.assistantLineOpen = !rendered.endsWith("\n");
      } else if (this.spinner.enabled) {
        if (this.spinner.running) {
          if (this.spinnerHasReasoning) {
            this.spinner.start("生成中", {
              hint: "Ctrl+C 取消",
              resetTimer: true,
              ...(this.spinnerStartedAt !== null ? { startedAt: this.spinnerStartedAt } : {}),
            });
            this.spinnerHasReasoning = false;
          } else {
            this.spinner.update({ label: "生成中", detail: "", hint: "Ctrl+C 取消" });
          }
        } else {
          this.spinnerStartedAt = Date.now();
          this.spinnerHasReasoning = false;
          this.spinner.start("生成中", { hint: "Ctrl+C 取消", resetTimer: false });
        }
      }
    } else {
      this.spinner.stop();
      this.spinnerHasReasoning = false;
      this.flushReadToolGroup();
      this.output.write(sanitized);
      this.assistantLineOpen = !sanitized.endsWith("\n");
    }
    const stream = this.streams.get(messageId) ?? { text: "" };
    stream.text += delta;
    this.streams.set(messageId, stream);
    this.turnsWithPrintedText.add(turnId);
  }

  private writeRawAssistant(text: string): void {
    if (!text) return;
    this.spinner.stop();
    this.spinnerHasReasoning = false;
    const sanitized = sanitizeTerminalOutput(text);
    if (this.useStreamMarkdown && this.rich) {
      const rendered = this.streamMd.write(sanitized);
      if (rendered) {
        this.output.write(rendered);
        this.assistantLineOpen = !rendered.endsWith("\n");
      }
      return;
    }
    this.output.write(sanitized);
    this.assistantLineOpen = !sanitized.endsWith("\n");
  }

  /** Print a complete, previously unstreamed assistant message. */
  private writeCompletedAssistantText(text: string): void {
    if (!text) return;
    this.prepareForInterrupt();
    if (this.rich) {
      const rendered = renderMarkdown(sanitizeTerminalOutput(text), {
        width: this.width(),
        style: this.style,
        glyphs: this.glyphs,
      });
      if (rendered.trim()) {
        this.output.write(`${rendered}\n`);
        this.assistantLineOpen = false;
        return;
      }
    }
    this.output.write(sanitizeTerminalOutput(text));
    this.assistantLineOpen = !text.endsWith("\n");
    this.ensureAssistantLineEnd();
  }

  private completeAssistantMessage(turnId: string, messageId: string, text: string): void {
    const stream = this.streams.get(messageId);
    this.streams.delete(messageId);
    const streamed = stream?.text ?? "";
    if (!streamed) {
      if (text) {
        this.writeCompletedAssistantText(text);
        this.turnsWithPrintedText.add(turnId);
      }
      return;
    }
    // Some text was already streamed: never reprint it. Only the suffix of the
    // authoritative text that is not visible yet gets appended.
    if (text.startsWith(streamed)) {
      this.writeRawAssistant(text.slice(streamed.length));
    } else if (text && text !== streamed) {
      this.debug(`streamed text diverged from final message (${streamed.length} vs ${text.length} chars); keeping streamed output`);
    }
    this.turnsWithPrintedText.add(turnId);
    this.ensureAssistantLineEnd();
  }

  private ensureAssistantLineEnd(): void {
    if (this.useStreamMarkdown && this.rich && this.streamMd.hasPending()) {
      this.spinner.stop();
      this.spinnerHasReasoning = false;
      const flushed = this.streamMd.flush();
      if (flushed) {
        this.output.write(flushed);
        this.assistantLineOpen = !flushed.endsWith("\n");
      }
    }
    if (!this.assistantLineOpen) return;
    this.spinner.clear();
    this.output.write("\n");
    this.assistantLineOpen = false;
  }

  /** Write one status line, first closing any open streamed assistant line. */
  private line(text: string): void {
    this.spinner.clear();
    this.ensureAssistantLineEnd();
    this.output.write(`${text}\n`);
  }

  private writeLines(lines: string[]): void {
    if (!lines.length) return;
    this.spinner.clear();
    this.ensureAssistantLineEnd();
    for (const line of lines) this.output.write(`${line}\n`);
  }

  /** Width-aware truncation for chrome lines in rich mode. */
  private fit(text: string): string {
    if (!this.rich) return text;
    return truncateToWidth(text, this.width(), this.glyphs.ellipsis);
  }

  // -------------------------------------------------------------------------
  // shared formatting pieces
  // -------------------------------------------------------------------------

  private toolDurationMs(toolCallId: string, completedAt: string | undefined): number | null {
    const started = this.toolStarts.get(toolCallId);
    this.toolStarts.delete(toolCallId);
    const end = parseIsoMs(completedAt);
    if (started === undefined || end === null || end < started) return null;
    return end - started;
  }

  private turnDurationMs(turnId: string, completedAt: string | undefined): number | null {
    const started = this.turnStarts.get(turnId);
    this.turnStarts.delete(turnId);
    const end = parseIsoMs(completedAt);
    if (started === undefined || end === null || end < started) return null;
    return end - started;
  }

  private usageUpdated(event: Extract<AgentEvent, { type: "usage.updated" }>): void {
    if (typeof event.contextTokens === "number" && Number.isFinite(event.contextTokens)) {
      this.contextTokens = event.contextTokens;
    }
    if (typeof event.contextWindow === "number" && Number.isFinite(event.contextWindow)) {
      this.contextWindow = event.contextWindow;
    }
    this.debug(`usage updated: ${formatUsage(event.usage)}`);
  }

  /**
   * Rich one-line turn summary: stop reason, elapsed time, tokens, context.
   * Optional segments (cache detail, context use) are dropped in priority
   * order when the terminal is too narrow, before falling back to truncation.
   */
  private richTurnSummary(stopReason: string | null, usage: TokenUsage, durationMs: number | null): string {
    const essential: string[] = stopReason ? [stopReason] : [];
    if (durationMs !== null) essential.push(formatDurationMs(durationMs));
    essential.push(`in ${formatTokenCount(usage.inputTokens ?? 0)}`);
    essential.push(`out ${formatTokenCount(usage.outputTokens ?? 0)}`);
    const cachedTotal = (usage.cachedReadTokens ?? 0) + (usage.cachedWriteTokens ?? 0);
    const cached = cachedTotal > 0 ? `cached ${formatTokenCount(cachedTotal)}` : null;
    let context: string | null = null;
    if (this.contextTokens !== null) {
      context = this.contextWindow
        ? `ctx ${formatTokenCount(this.contextTokens)}/${formatTokenCount(this.contextWindow)} (${Math.round((this.contextTokens / this.contextWindow) * 100)}%)`
        : `ctx ${formatTokenCount(this.contextTokens)}`;
    }
    const width = this.width();
    const join = (parts: Array<string | null>) =>
      parts.filter((part): part is string => part !== null).join(` ${this.glyphs.dot} `);
    const full = join([...essential, cached, context]);
    if (stringWidth(full) <= width) return full;
    const noCached = join([...essential, context]);
    if (stringWidth(noCached) <= width) return noCached;
    return join(essential);
  }

  // -------------------------------------------------------------------------
  // tools
  // -------------------------------------------------------------------------

  private flushReadToolGroup(): void {
    if (!this.readToolGroup.length) return;
    const entries = this.readToolGroup;
    this.readToolGroup = [];
    const sep = ` ${this.glyphs.dot} `;
    if (entries.length === 1) {
      const entry = entries[0]!;
      const parts: string[] = [
        `${this.style.green(this.glyphs.check)} ${this.style.bold(this.style.brand(entry.name))}`,
      ];
      if (entry.summary) parts.push(this.style.dim(entry.summary));
      if (entry.durationMs !== null) parts.push(this.style.dim(formatDurationMs(entry.durationMs)));
      this.line(this.fit(parts.join(sep)));
      if (entry.output.trim() && this.verbose) {
        this.writeLines(this.richOutputExcerpt(entry.output, false));
      }
      return;
    }

    const counts = new Map<string, number>();
    let totalMs = 0;
    let hasDuration = false;
    for (const entry of entries) {
      counts.set(entry.name, (counts.get(entry.name) ?? 0) + 1);
      if (entry.durationMs !== null) {
        totalMs += entry.durationMs;
        hasDuration = true;
      }
    }
    const breakdown = [...counts.entries()]
      .map(([name, count]) => (count > 1 ? `${name} ×${count}` : name))
      .join(", ");
    const parts: string[] = [
      `${this.style.green(this.glyphs.check)} ${this.style.dim(`已检索 ${entries.length} 次`)}`,
      this.style.dim(breakdown),
    ];
    if (hasDuration) parts.push(this.style.dim(formatDurationMs(totalMs)));
    this.line(this.fit(parts.join(sep)));
  }

  private toolStarted(event: Extract<AgentEvent, { type: "tool.started" }>): void {
    const summary = summarizeToolInput(event.input, this.cwd);
    if (!this.rich) {
      this.line(`[tool] ${event.name} started${summary ? ` ${summary}` : ""}`);
      return;
    }
    if (this.spinner.enabled) {
      this.ensureAssistantLineEnd();
      if (!READ_ONLY_TOOL_NAMES.has(event.name)) {
        this.flushReadToolGroup();
      }
      const startedAt = parseIsoMs(event.at) ?? Date.now();
      this.activeTools.set(event.toolCallId, { name: event.name, summary, startedAt });
      this.spinnerHasReasoning = false;
      this.spinner.start(event.name, {
        ...(summary ? { detail: summary } : {}),
        startedAt,
        resetTimer: true,
      });
      return;
    }
    const head = `${this.style.brand(this.glyphs.bullet)} ${this.style.bold(this.style.brand(event.name))}`;
    const tail = summary ? this.style.dim(` ${this.glyphs.dot} ${summary}`) : "";
    this.line(this.fit(`${head}${tail}`));
  }

  /** Legacy plain-mode block: a label line followed by indented raw content. */
  private indentBlock(text: string, label: string, maxChars: number): void {
    if (!text.trim()) return;
    this.output.write(`  ${label}\n`);
    const rendered = truncate(text, maxChars).replace(/\r\n/g, "\n").split("\n");
    while (rendered.length && !rendered[rendered.length - 1]!.trim()) rendered.pop();
    for (const line of rendered) {
      this.output.write(`    ${line}\n`);
    }
  }

  /** Excerpt of tool output for rich mode: a few width-truncated dim lines. */
  private richOutputExcerpt(output: string, isError: boolean): string[] {
    const maxLines = this.verbose ? 30 : isError ? 12 : 4;
    const indent = "    ";
    const usable = Math.max(1, this.width() - indent.length);
    const physical = output.replace(/\r\n/g, "\n").split("\n");
    while (physical.length && !physical[physical.length - 1]!.trim()) physical.pop();
    const shown = physical.slice(0, maxLines);
    const lines: string[] = [];
    let omittedChars = 0;
    for (const raw of shown) {
      const sanitized = sanitizeTerminalOutput(raw);
      const rawWidth = stringWidth(sanitized);
      const truncated = truncateToWidth(sanitized, usable, this.glyphs.ellipsis);
      if (rawWidth > usable) omittedChars += Math.max(0, sanitized.length - truncated.length);
      lines.push(`${indent}${isError ? this.style.red(truncated) : this.style.dim(truncated)}`);
    }
    const hidden = physical.length - shown.length;
    if (hidden > 0) {
      lines.push(`${indent}${this.style.dim(`${this.glyphs.ellipsis} ${hidden} more lines`)}`);
    } else if (omittedChars >= 80 && physical.length === 1) {
      lines.push(`${indent}${this.style.dim(`${this.glyphs.ellipsis} ${omittedChars} more chars`)}`);
    }
    return lines;
  }

  private richDiffLines(diff: string): string[] {
    const maxLines = this.verbose ? 60 : 12;
    const indent = "    ";
    const rendered = renderUnifiedDiff(diff, {
      width: this.width(),
      style: this.style,
      glyphs: this.glyphs,
      maxLines,
      indent,
    });
    const lines = [...rendered.lines];
    if (rendered.hiddenLines > 0) {
      lines.push(`${indent}${this.style.dim(`${this.glyphs.ellipsis} ${rendered.hiddenLines} more diff lines`)}`);
    }
    return lines;
  }

  private toolCompleted(event: Extract<AgentEvent, { type: "tool.completed" }>): void {
    const durationMs = this.toolDurationMs(event.toolCallId, event.at);
    const activeInfo = this.activeTools.get(event.toolCallId);
    this.activeTools.delete(event.toolCallId);
    const diffSummary = event.diff ? parseDiffSummary(event.diff) : null;
    if (!this.rich) {
      const duration = durationMs !== null ? ` in ${formatDurationMs(durationMs)}` : "";
      this.line(`[tool] ${event.name} ${event.isError ? "failed" : "completed"}${duration}`);
      if (event.output.trim()) this.indentBlock(event.output, "output:", event.isError ? 2400 : 1400);
      if (event.diff) {
        const stat = diffSummary ? diffStatSentence(diffSummary) : "";
        this.indentBlock(event.diff, `diff:${stat ? ` ${stat}` : ""}`, 4000);
      }
      return;
    }

    if (this.spinner.enabled) {
      this.spinner.clear();
      const summary = activeInfo?.summary ?? summarizeToolInput(event.input, this.cwd);
      const isReadOnlySuccess =
        READ_ONLY_TOOL_NAMES.has(event.name) &&
        !event.isError &&
        !event.diff;
      if (this.groupReadTools && isReadOnlySuccess) {
        this.readToolGroup.push({
          name: event.name,
          summary,
          durationMs,
          output: event.output,
        });
        this.resumeSpinnerIfNeeded();
        return;
      }

      this.flushReadToolGroup();
      const sep = ` ${this.glyphs.dot} `;
      const icon = event.isError ? this.style.red(this.glyphs.cross) : this.style.green(this.glyphs.check);
      const nameStyled = event.isError
        ? this.style.bold(this.style.red(event.name))
        : this.style.bold(this.style.brand(event.name));
      const parts: string[] = [`${icon} ${nameStyled}`];
      if (summary) parts.push(this.style.dim(summary));
      if (durationMs !== null) parts.push(this.style.dim(formatDurationMs(durationMs)));
      if (diffSummary && (diffSummary.added > 0 || diffSummary.removed > 0)) {
        parts.push(diffTotalsStyled(diffSummary, this.style, this.glyphs));
      } else if (diffSummary && diffSummary.files.length) {
        parts.push(this.style.dim(`${diffSummary.files.length} file${diffSummary.files.length === 1 ? "" : "s"}`));
      }
      const trimmedOutput = event.output.trim();
      const errorSummary = event.isError && trimmedOutput ? conciseErrorSummary(trimmedOutput) : "";
      if (errorSummary) parts.push(this.style.red(errorSummary));
      this.line(this.fit(parts.join(sep)));
      const outputHasMultipleLines = trimmedOutput.includes("\n");
      const shouldPrintExcerpt =
        Boolean(trimmedOutput) &&
        (!event.isError || outputHasMultipleLines || trimmedOutput.length > errorSummary.length) &&
        (!READ_ONLY_TOOL_NAMES.has(event.name) || event.isError || this.verbose);
      if (shouldPrintExcerpt) this.writeLines(this.richOutputExcerpt(event.output, event.isError === true));
      if (event.diff) this.writeLines(this.richDiffLines(event.diff));
      this.resumeSpinnerIfNeeded();
      return;
    }

    const status = event.isError ? this.style.red("failed") : "done";
    const facts: string[] = [];
    if (durationMs !== null) facts.push(this.style.dim(formatDurationMs(durationMs)));
    if (diffSummary && (diffSummary.added > 0 || diffSummary.removed > 0)) {
      facts.push(diffTotalsStyled(diffSummary, this.style, this.glyphs));
    } else if (diffSummary && diffSummary.files.length) {
      facts.push(this.style.dim(`${diffSummary.files.length} file${diffSummary.files.length === 1 ? "" : "s"}`));
    }
    const trimmedOutput = event.output.trim();
    const errorSummary = event.isError && trimmedOutput ? conciseErrorSummary(trimmedOutput) : "";
    if (errorSummary) facts.push(this.style.red(errorSummary));
    const sep = ` ${this.glyphs.dot} `;
    const suffix = facts.length ? `${sep}${facts.join(sep)}` : "";
    this.line(this.fit(`  ${this.glyphs.branch} ${status}${suffix}`));
    const outputHasMultipleLines = trimmedOutput.includes("\n");
    const shouldPrintExcerpt =
      Boolean(trimmedOutput) &&
      (!event.isError || outputHasMultipleLines || trimmedOutput.length > errorSummary.length);
    if (shouldPrintExcerpt) this.writeLines(this.richOutputExcerpt(event.output, event.isError === true));
    if (event.diff) this.writeLines(this.richDiffLines(event.diff));
  }

  // -------------------------------------------------------------------------
  // permissions, input, context, plan, subagents
  // -------------------------------------------------------------------------

  private permissionResolved(event: Extract<AgentEvent, { type: "permission.resolved" }>): void {
    this.flushReadToolGroup();
    const verdict = event.allowed ? "allowed" : "denied";
    if (!this.rich) {
      this.line(`[permission] ${verdict} (${event.scope})`);
      return;
    }
    const styledVerdict = event.allowed ? this.style.green(verdict) : this.style.red(verdict);
    this.line(this.fit(`${this.style.dim("permission ")}${styledVerdict}${this.style.dim(` ${this.glyphs.dot} ${event.scope}`)}`));
  }

  private inputCancelled(): void {
    this.flushReadToolGroup();
    if (!this.rich) {
      this.line("[input] user input cancelled");
      return;
    }
    this.line(this.style.dim("user input cancelled"));
  }

  private contextCompacted(event: Extract<AgentEvent, { type: "context.compacted" }>): void {
    this.flushReadToolGroup();
    if (event.status === "in_progress") {
      if (this.spinner.enabled) {
        this.compacting = true;
        this.spinnerHasReasoning = false;
        this.spinner.start(`压缩上下文中${this.glyphs.ellipsis}`, { resetTimer: true });
        return;
      }
      this.line(this.rich ? this.style.dim(`compacting context${this.glyphs.ellipsis}`) : "[context] compacting conversation…");
      return;
    }
    this.compacting = false;
    this.spinner.clear();
    if (event.status === "completed") {
      const before = event.beforeTokens ?? 0;
      const after = event.afterTokens ?? 0;
      if (!this.rich) {
        this.line(`[context] compacted (${before} → ${after} estimated tokens)`);
        return;
      }
      this.contextTokens = after;
      this.line(this.style.dim(`context compacted ${this.glyphs.dot} ${formatTokenCount(before)} ${this.glyphs.arrow} ${formatTokenCount(after)}`));
      this.resumeSpinnerIfNeeded();
      return;
    }
    if (!this.rich) {
      this.line(`[context] compaction failed${event.error ? `: ${event.error}` : ""}`);
      return;
    }
    this.line(`${this.style.red("context compaction failed")}${event.error ? this.style.dim(` ${this.glyphs.dot} ${oneLine(event.error, 120)}`) : ""}`);
    this.resumeSpinnerIfNeeded();
  }

  private planUpdated(entries: Array<{ content: string; status: string; priority?: string }>): void {
    this.flushReadToolGroup();
    const completed = entries.filter((entry) => entry.status === "completed").length;
    if (!this.rich) {
      this.line(`[plan] ${completed}/${entries.length} completed`);
      if (!this.verbose) return;
      for (const entry of entries) {
        const content = sanitizeTerminalOutput(entry.content);
        this.output.write(`  [${entry.status}] ${content}\n`);
      }
      return;
    }
    this.line(this.fit(`${this.style.brand("plan")} ${this.style.dim(`${this.glyphs.dot} ${completed}/${entries.length} completed`)}`));
    const maxItems = this.verbose ? entries.length : 6;
    const shown = entries.slice(0, maxItems);
    const lines: string[] = [];
    for (const entry of shown) {
      const content = oneLine(sanitizeTerminalOutput(entry.content), Math.max(20, this.width() - 8));
      if (entry.status === "completed") {
        lines.push(this.fit(`  ${this.style.green(this.glyphs.planDone)} ${this.style.dim(content)}`));
      } else if (entry.status === "in_progress") {
        lines.push(this.fit(`  ${this.style.brand(this.glyphs.planActive)} ${this.style.bold(content)}`));
      } else {
        lines.push(this.fit(`  ${this.style.muted(this.glyphs.planPending)} ${this.style.dim(content)}`));
      }
    }
    if (entries.length > shown.length) {
      const remaining = entries.length - shown.length;
      const msg = this.capabilities.unicode
        ? `${this.glyphs.ellipsis} 还有 ${remaining} 项 (--verbose 查看全部)`
        : `${this.glyphs.ellipsis} +${remaining} more (--verbose for all)`;
      lines.push(this.fit(`  ${this.style.dim(msg)}`));
    }
    this.writeLines(lines);
  }

  private subagentUpdated(event: Extract<AgentEvent, { type: "subagent.updated" }>): void {
    this.flushReadToolGroup();
    const title = event.title ?? event.subagentSessionId;
    if (!this.rich) {
      this.line(`[subagent] ${title}: ${event.state}${event.error ? ` — ${oneLine(event.error)}` : ""}`);
      return;
    }
    const state = event.state === "failed" ? this.style.red(event.state) : event.state;
    const error = event.error ? this.style.dim(` ${this.glyphs.dot} ${oneLine(event.error, 120)}`) : "";
    this.line(this.fit(`${this.style.brand("subagent")} ${this.style.dim(`${this.glyphs.dot} ${oneLine(title, 60)} ${this.glyphs.dot} `)}${state}${error}`));
  }

  // -------------------------------------------------------------------------
  // turn lifecycle
  // -------------------------------------------------------------------------

  private turnCompleted(event: Extract<AgentEvent, { type: "turn.completed" }>): void {
    this.compacting = false;
    this.activeTools.clear();
    this.spinner.stop();
    this.spinnerHasReasoning = false;
    this.flushReadToolGroup();
    if (event.text && !this.turnsWithPrintedText.has(event.turnId)) {
      this.writeCompletedAssistantText(event.text);
    }
    this.ensureAssistantLineEnd();
    this.turnsWithPrintedText.delete(event.turnId);
    this.turnsWithTextStarted.delete(event.turnId);
    const durationMs = this.turnDurationMs(event.turnId, event.at);
    if (!this.showTurnSummary) return;
    if (!this.rich) {
      this.output.write(`[turn] ${event.stopReason}\n[usage] ${formatUsage(event.usage)}\n`);
      return;
    }
    this.line(this.fit(this.style.dim(this.richTurnSummary(event.stopReason, event.usage, durationMs))));
  }

  private turnFailed(event: Extract<AgentEvent, { type: "turn.failed" }>): void {
    this.compacting = false;
    this.activeTools.clear();
    this.spinner.stop();
    this.spinnerHasReasoning = false;
    this.flushReadToolGroup();
    this.turnsWithTextStarted.delete(event.turnId);
    const durationMs = this.turnDurationMs(event.turnId, event.at);
    if (!this.rich) {
      this.line(`[turn] failed: ${event.error}\n[usage] ${formatUsage(event.usage)}`);
      return;
    }
    const elapsed = durationMs !== null ? this.style.dim(` after ${formatDurationMs(durationMs)}`) : "";
    this.line(`${this.style.red("turn failed")}${elapsed}`);
    this.writeLines(this.wrappedDetail(event.error));
    this.line(this.fit(this.style.dim(this.richTurnSummary(null, event.usage, null))));
  }

  private turnCancelled(event: Extract<AgentEvent, { type: "turn.cancelled" }>): void {
    this.compacting = false;
    this.activeTools.clear();
    this.spinner.stop();
    this.spinnerHasReasoning = false;
    this.flushReadToolGroup();
    this.turnsWithTextStarted.delete(event.turnId);
    const durationMs = this.turnDurationMs(event.turnId, event.at);
    if (!this.rich) {
      this.line(`[turn] cancelled\n[usage] ${formatUsage(event.usage)}`);
      return;
    }
    const elapsed = durationMs !== null ? this.style.dim(` after ${formatDurationMs(durationMs)}`) : "";
    this.line(`${this.style.brand("turn cancelled")}${elapsed}`);
    this.line(this.fit(this.style.dim(this.richTurnSummary(null, event.usage, null))));
  }

  /** Width-wrapped, line-capped error detail, indented two columns. */
  private wrappedDetail(text: string): string[] {
    const indent = "  ";
    const usable = Math.max(1, this.width() - indent.length);
    const maxLines = this.verbose ? 20 : 4;
    const pieces: string[] = [];
    const physical = sanitizeTerminalOutput(text).replace(/\r\n/g, "\n").split("\n").filter((line) => line.trim());
    for (const rawLine of physical) {
      const flat = rawLine.replace(/\s+/g, " ").trim();
      if (!flat) continue;
      for (const piece of wrapText(flat, usable)) pieces.push(piece);
    }
    const shown = pieces.slice(0, maxLines);
    const rendered = shown.map((piece) => `${indent}${this.style.red(piece)}`);
    if (pieces.length > shown.length) rendered.push(`${indent}${this.style.dim(this.glyphs.ellipsis)}`);
    return rendered;
  }
}

export class JsonEventRenderer {
  constructor(private readonly output: NodeJS.WritableStream = process.stdout) {}

  handle(event: AgentEvent): void {
    this.write(event);
  }

  write(value: unknown): void {
    this.output.write(`${JSON.stringify(value)}\n`);
  }
}
