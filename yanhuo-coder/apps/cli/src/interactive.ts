import { ConfigManager as SetupConfig } from "../../../packages/config/src/index";
import { configureProvider } from "./setup";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { estimateSessionContextTokens } from "../../../packages/core/src/index";
import type { AgentRuntime } from "../../../packages/runtime/src/index";
import type { SessionSummary } from "../../../packages/sessions/src/index";
import { SkillRegistry } from "../../../packages/skills/src/index";
import { backgroundTaskManager } from "../../../packages/tools/src/index";
import { errorMessage, pathsEqual, type SessionRecord, type TokenUsage } from "../../../packages/shared/src/index";
import { assertNoUnknownOptions, CLI_VERSION, CliUsageError, parsePermissionMode, parseReasoningEffort, type ParsedInvocation } from "./args";
import { formatSubmittedPrompt, readWithComposer, type InlineCandidate, type InlineTrigger } from "./composer";
import { ConsolePrompter, onCliOutputClosed, stdinIsTTY } from "./io";
import {
  buildModelCatalog,
  createInteractiveCompleter,
  expandFileReferences,
  formatAtReference,
  formatCompactSlashMenu,
  formatModelDetail,
  formatSlashHelp,
  fuzzyMatchFiles,
  listWorkspaceFiles,
  loadRecentModels,
  matchSlashCommands,
  recordRecentModel,
  selectFileWithPicker,
  selectModelWithPicker,
  selectSlashCommandWithPicker,
} from "./picker";
import {
  createStyle,
  detectTerminalCapabilities,
  formatDiffFileStat,
  formatDiffTotals,
  formatStatusBar,
  formatUsage,
  glyphsFor,
  HumanEventRenderer,
  padEndToWidth,
  renderUnifiedDiff,
  resolveTheme,
  stringWidth,
  TerminalTitleController,
  truncateToWidth,
  type StatusBarState,
  type TerminalCapabilities,
  type ThemePreference,
} from "./render";
import { cleanupRuntime, createCliRuntime, latestSessionForCwd, openOrCreateSession, requireWorkspace } from "./runtime";

function defaultPrint(text = ""): void {
  process.stdout.write(`${text}\n`);
}

function shortSessionId(id: string): string {
  return id.length <= 14 ? id : id.slice(0, 14);
}

// ---------------------------------------------------------------------------
// Cached Git helpers (never stall the interactive status bar)
// ---------------------------------------------------------------------------

interface CachedBranch {
  value: string;
  at: number;
}

const gitBranchCache = new Map<string, CachedBranch>();
const gitBranchInFlight = new Set<string>();
const GIT_BRANCH_TTL_MS = 5000;

function resolveGitDirFromCwd(startCwd: string): string | null {
  let cursor = path.resolve(startCwd);
  for (;;) {
    const dotGit = path.join(cursor, ".git");
    try {
      const stat = fs.statSync(dotGit);
      if (stat.isDirectory()) return dotGit;
      if (stat.isFile()) {
        const content = fs.readFileSync(dotGit, "utf8");
        const match = /^gitdir:\s*(.+)$/im.exec(content);
        if (match?.[1]) {
          const target = match[1].trim();
          return path.isAbsolute(target) ? target : path.resolve(cursor, target);
        }
      }
    } catch {}
    const parent = path.dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
}

function readGitBranchFromHeadFile(cwd: string): string | null {
  const gitDir = resolveGitDirFromCwd(cwd);
  if (!gitDir) return null;
  try {
    const head = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
    if (!head) return null;
    if (head.startsWith("ref:")) {
      const ref = head.slice(4).trim();
      if (ref.startsWith("refs/heads/")) return ref.slice("refs/heads/".length) || "detached";
      return ref.split("/").pop() || "detached";
    }
    if (/^[0-9a-f]{40,64}$/i.test(head)) return "detached";
    return head.slice(0, 12);
  } catch {
    return null;
  }
}

function refreshGitBranchAsync(cwd: string, key: string): void {
  if (gitBranchInFlight.has(key)) return;
  gitBranchInFlight.add(key);
  try {
    const child = spawn(
      "git",
      ["--no-pager", "-c", "core.fsmonitor=false", "-c", "core.quotepath=false", "branch", "--show-current"],
      {
        cwd,
        windowsHide: true,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    let stdout = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < 4096) stdout += chunk;
    });
    const finish = (branch: string | null) => {
      gitBranchInFlight.delete(key);
      if (branch !== null) gitBranchCache.set(key, { value: branch, at: Date.now() });
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish(null);
    }, 1500);
    timer.unref?.();
    child.on("error", () => {
      clearTimeout(timer);
      finish(null);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) finish(stdout.trim() || "detached");
      else finish("—");
    });
    child.unref?.();
  } catch {
    gitBranchInFlight.delete(key);
  }
}

function runGitSync(cwd: string, args: string[], timeoutMs = 4000): { ok: boolean; stdout: string; stderr: string; status: number | null } {
  try {
    const result = spawnSync(
      "git",
      ["--no-pager", "-c", "core.fsmonitor=false", "-c", "core.quotepath=false", ...args],
      {
        cwd,
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    return {
      ok: result.status === 0 && !result.error,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      status: result.status,
    };
  } catch (error) {
    return { ok: false, stdout: "", stderr: errorMessage(error), status: null };
  }
}

export function cachedGitBranch(cwd: string, force = false): string {
  const key = path.resolve(cwd);
  const now = Date.now();
  const cached = gitBranchCache.get(key);
  if (!force && cached && now - cached.at < GIT_BRANCH_TTL_MS) return cached.value;

  const fromHead = readGitBranchFromHeadFile(cwd);
  if (fromHead !== null) {
    gitBranchCache.set(key, { value: fromHead, at: now });
    return fromHead;
  }

  refreshGitBranchAsync(cwd, key);
  const fallback = cached?.value ?? "—";
  if (!cached) gitBranchCache.set(key, { value: fallback, at: now });
  return fallback;
}

function unquoteArg(raw: string): string {
  const trimmed = raw.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function formatGitDiffReport(
  cwd: string,
  argument = "",
  capabilities?: TerminalCapabilities,
  maxLines = 160,
): string {
  const caps = capabilities ?? detectTerminalCapabilities(process.stdout, process.env);
  const style = createStyle(caps.color, caps.theme ?? "dark");
  const glyphs = glyphsFor(caps.unicode);

  const check = runGitSync(cwd, ["rev-parse", "--is-inside-work-tree"], 2000);
  if (!check.ok || check.stdout.trim() !== "true") {
    return "当前目录不是 Git 仓库（或未安装 git），无法查看 diff。";
  }

  let stagedOnly = false;
  let targetPath = "";
  const trimmed = argument.trim();
  if (trimmed) {
    if (trimmed === "--staged" || trimmed === "--cached") {
      stagedOnly = true;
    } else if (trimmed.startsWith("--staged ") || trimmed.startsWith("--cached ")) {
      stagedOnly = true;
      targetPath = unquoteArg(trimmed.slice(trimmed.indexOf(" ") + 1));
    } else {
      targetPath = unquoteArg(trimmed);
    }
  }

  const pathspec = targetPath ? ["--", targetPath] : [];
  let diffText = "";
  if (stagedOnly) {
    const staged = runGitSync(cwd, ["--literal-pathspecs", "diff", "--cached", "--no-ext-diff", "--no-textconv", ...pathspec], 6000);
    if (!staged.ok) return `git diff 执行失败: ${staged.stderr.trim() || "unknown error"}`;
    diffText = staged.stdout;
  } else {
    const hasHead = runGitSync(cwd, ["rev-parse", "--verify", "HEAD"], 1500).ok;
    if (hasHead) {
      const combined = runGitSync(cwd, ["--literal-pathspecs", "diff", "HEAD", "--no-ext-diff", "--no-textconv", ...pathspec], 6000);
      if (!combined.ok) return `git diff 执行失败: ${combined.stderr.trim() || "unknown error"}`;
      diffText = combined.stdout;
    } else {
      const cached = runGitSync(cwd, ["--literal-pathspecs", "diff", "--cached", "--no-ext-diff", "--no-textconv", ...pathspec], 6000);
      const unstaged = runGitSync(cwd, ["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", ...pathspec], 6000);
      diffText = `${cached.ok ? cached.stdout : ""}${unstaged.ok ? unstaged.stdout : ""}`;
    }
  }

  const untracked: string[] = [];
  if (!stagedOnly) {
    const status = runGitSync(cwd, ["--literal-pathspecs", "status", "--short", ...pathspec], 3000);
    if (status.ok) {
      for (const line of status.stdout.replace(/\r\n/g, "\n").split("\n")) {
        if (line.startsWith("?? ")) untracked.push(line.slice(3).trim());
      }
    }
  }

  const lines: string[] = [];
  if (diffText.trim()) {
    const rendered = renderUnifiedDiff(diffText, {
      width: caps.width,
      style,
      glyphs,
      maxLines,
      indent: "  ",
    });
    const label = stagedOnly ? "Git 暂存区变更 (staged)" : "Git 工作区变更";
    lines.push(`${style.bold(style.brand(label))} ${style.dim(glyphs.dot)} ${formatDiffTotals(rendered.summary)}`);
    for (const file of rendered.summary.files.slice(0, 20)) {
      lines.push(`  ${style.dim(glyphs.bulletList)} ${formatDiffFileStat(file)}`);
    }
    if (rendered.summary.files.length > 20) {
      lines.push(`  ${style.dim(`${glyphs.ellipsis} 还有 ${rendered.summary.files.length - 20} 个文件`)}`);
    }
    lines.push("");
    lines.push(...rendered.lines);
    if (rendered.hiddenLines > 0) {
      lines.push(
        `  ${style.dim(`${glyphs.ellipsis} 已省略剩余 ${rendered.hiddenLines} 行 diff（可用 /diff <文件路径> 查看单文件变更）`)}`,
      );
    }
  }

  if (untracked.length) {
    if (lines.length) lines.push("");
    lines.push(`${style.bold(style.brand(`未跟踪文件 (Untracked, ${untracked.length}):`))}`);
    for (const file of untracked.slice(0, 30)) {
      lines.push(`  ${style.dim("??")} ${file}`);
    }
    if (untracked.length > 30) {
      lines.push(`  ${style.dim(`${glyphs.ellipsis} 还有 ${untracked.length - 30} 个未跟踪文件`)}`);
    }
  }

  if (!lines.length) {
    return stagedOnly ? "暂存区没有已暂存的变更。" : "工作区干净，没有未提交的变更。";
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Status bar & startup banner
// ---------------------------------------------------------------------------

function countActiveTasks(session: SessionRecord, runtime: AgentRuntime): number {
  const activeSubagents =
    runtime.subagents
      ?.listRuns()
      .filter((run) => (run.parentSessionId === session.id || run.sessionId === session.id) && run.state === "running")
      .length ?? 0;
  const activeBg = backgroundTaskManager
    .list(session.id)
    .filter((task) => task.status === "running" || task.status === "stopping").length;
  return activeSubagents + activeBg;
}

export function buildStatusBarState(
  session: SessionRecord,
  runtime: AgentRuntime,
  turnTokens = 0,
): StatusBarState {
  return {
    model: session.model || "—",
    effort: session.effort,
    mode: session.mode,
    contextTokens: estimateSessionContextTokens(session),
    contextWindow: session.contextWindow,
    workspaceName: path.basename(path.resolve(session.cwd)) || session.cwd,
    gitBranch: cachedGitBranch(session.cwd),
    activeTasks: countActiveTasks(session, runtime),
    turnTokens,
  };
}

export function formatStartupBanner(
  session: SessionRecord,
  runtime: AgentRuntime,
  capabilities: TerminalCapabilities,
  themePreference: ThemePreference = "system",
): string {
  const resolvedTheme = resolveTheme(themePreference, process.env);
  const caps: TerminalCapabilities = { ...capabilities, theme: resolvedTheme };
  const style = createStyle(caps.color, resolvedTheme);
  const glyphs = glyphsFor(caps.unicode);
  const targetWidth = Math.max(8, Math.floor(caps.width));
  const boxWidth = Math.min(targetWidth, 84);
  const inner = Math.max(1, boxWidth - 4);
  const borderV = style.border(glyphs.vline);
  const boxLine = (text: string) => {
    const fitted = truncateToWidth(text, inner, glyphs.ellipsis);
    return `${borderV} ${padEndToWidth(fitted, inner)} ${borderV}`;
  };
  const hRuleWidth = Math.max(0, boxWidth - 2);
  const divider = style.border(`${glyphs.boxTeeLeft}${glyphs.hline.repeat(hRuleWidth)}${glyphs.boxTeeRight}`);

  const titleLeft = `${style.brand(glyphs.bullet)} ${style.brand(style.bold("Yanhuo Coder"))}`;
  const versionBadge = style.badge(`v${CLI_VERSION}`, "muted");
  const titleWidth = stringWidth(titleLeft);
  const badgeWidth = stringWidth(versionBadge);
  const header =
    titleWidth + 1 + badgeWidth <= inner
      ? `${titleLeft}${" ".repeat(inner - titleWidth - badgeWidth)}${versionBadge}`
      : titleLeft;

  const modeTone =
    session.mode === "bypassPermissions"
      ? "warn"
      : session.mode === "plan"
        ? "info"
        : session.mode === "acceptEdits"
          ? "success"
          : "muted";
  const modeBadge = style.badge(`[${session.mode}]`, modeTone);
  const provider = session.model.includes("::") ? session.model.slice(0, session.model.indexOf("::")) : "—";
  const rows: Array<[string, string]> = [
    ["模型", `${session.model || "—"} ${style.dim(`(${provider})`)}`],
    ["权限", `${modeBadge} ${style.dim(`· 推理 ${session.effort}`)}`],
    ["工作区", session.cwd],
    ["分支", cachedGitBranch(session.cwd, true)],
    ["配置", runtime.configManager.homeDir],
    ...(runtime.configManager.legacyProviderSource
      ? ([["来源", `${runtime.configManager.legacyProviderSource} (legacy)`]] as Array<[string, string]>)
      : []),
  ];

  const hint = caps.unicode
    ? "输入任务开始 · / 命令 · /model 模型 · /theme 主题 · @ 文件"
    : "Type task | / commands | /model model | /theme theme | @ files";
  const statusLine = formatStatusBar(buildStatusBarState(session, runtime, 0), {
    ...caps,
    width: inner,
  });

  const out: string[] = [
    "",
    style.border(`${glyphs.boxTopLeft}${glyphs.hline.repeat(hRuleWidth)}${glyphs.boxTopRight}`),
    boxLine(header),
    divider,
  ];
  for (const [label, value] of rows) {
    const labelStr =
      inner >= 16
        ? style.dim(padEndToWidth(label, 8))
        : inner >= 10
          ? style.dim(`${label} `)
          : style.dim(`${truncateToWidth(label, Math.max(1, Math.floor(inner / 2)), glyphs.ellipsis)} `);
    out.push(boxLine(`${labelStr}${value}`));
  }
  out.push(divider);
  out.push(boxLine(style.dim(hint)));
  out.push(boxLine(statusLine));
  out.push(style.border(`${glyphs.boxBottomLeft}${glyphs.hline.repeat(hRuleWidth)}${glyphs.boxBottomRight}`));
  return out.join("\n");
}

function startupBanner(
  session: SessionRecord,
  runtime: AgentRuntime,
  themePreference: ThemePreference = "system",
  print = defaultPrint,
): void {
  const capabilities = detectTerminalCapabilities(process.stdout, process.env);
  print(formatStartupBanner(session, runtime, capabilities, themePreference));
  print("");
}

// ---------------------------------------------------------------------------
// Slash command helpers
// ---------------------------------------------------------------------------

function sessionLine(session: SessionSummary, currentId?: string): string {
  const current = session.sessionId === currentId ? "*" : " ";
  const title = session.title ? ` — ${session.title}` : "";
  return `${current} ${session.sessionId}  ${session.status.padEnd(11)}  ${session.updatedAt}  ${session.model ?? ""}${title}`;
}

function printSessions(runtime: AgentRuntime, cwd: string, print: (text?: string) => void, currentId?: string): void {
  const sessions = runtime.core.listSessions(cwd);
  if (!sessions.length) {
    print("No sessions found for this workspace.");
    return;
  }
  for (const session of sessions.slice(0, 20)) print(sessionLine(session, currentId));
  if (sessions.length > 20) print(`… ${sessions.length - 20} more`);
}

function qualifyForSession(runtime: AgentRuntime, session: SessionRecord, value: string): string {
  const trimmed = value.trim();
  if (trimmed.includes("::")) return runtime.qualifyModel(trimmed);
  const currentProvider = session.model.includes("::") ? session.model.slice(0, session.model.indexOf("::")) : "";
  return runtime.qualifyModel(trimmed, currentProvider || undefined);
}

function effortsForSession(runtime: AgentRuntime, session: SessionRecord) {
  try {
    return runtime.providerRegistry().resolveModel(session.model).efforts;
  } catch {
    return [];
  }
}

function permissionHelp(mode: string): string {
  return [
    `Current permission mode: ${mode}`,
    "Modes:",
    "  plan                read-only planning; mutations are denied",
    "  default             ask before writes, commands, network, outside-workspace or sensitive access",
    "  acceptEdits         auto-approve ordinary workspace edits, ask for other risky actions",
    "  bypassPermissions   auto-approve permission checks (use only in a trusted workspace)",
    "Change with: /permissions <mode>",
  ].join("\n");
}

function findSessionByIdOrPrefix(runtime: AgentRuntime, cwd: string, value: string): string | null {
  const sessions = runtime.core.listSessions(cwd);
  if (sessions.some((session) => session.sessionId === value)) return value;
  const matches = sessions.filter((session) => session.sessionId.startsWith(value));
  return matches.length === 1 ? matches[0]!.sessionId : null;
}

function printStatus(session: SessionRecord, print: (text?: string) => void): void {
  const estimated = estimateSessionContextTokens(session);
  const percent = session.contextWindow ? ` (${Math.round((estimated / session.contextWindow) * 100)}% of window)` : "";
  print([
    `session: ${session.id}`,
    `title: ${session.title}`,
    `cwd: ${session.cwd}`,
    `model: ${session.model}`,
    `effort: ${session.effort}`,
    `permission mode: ${session.mode}`,
    `state: ${session.status}`,
    `messages: ${session.messages.length}`,
    `context: ~${estimated} tokens${percent}`,
    `usage: ${formatUsage(session.usage)}`,
  ].join("\n"));
}

function printModelList(
  runtime: AgentRuntime,
  session: SessionRecord,
  recentModels: readonly string[],
  print: (text?: string) => void,
): void {
  const catalog = buildModelCatalog(runtime.modelOptions(), [], runtime.providers());
  if (!catalog.length) {
    print("No configured models. Use the providers/config commands or configuration file to add one.");
    return;
  }
  const byProvider = new Map<string, typeof catalog>();
  for (const row of catalog) {
    const key = `${row.providerName} (${row.providerId})`;
    byProvider.set(key, [...(byProvider.get(key) ?? []), row]);
  }
  let index = 1;
  for (const [provider, options] of byProvider) {
    print(`\n${provider}`);
    for (const option of options) {
      const current = option.qualified === session.model ? "*" : " ";
      const recent = recentModels.includes(option.qualified) ? " [recent]" : "";
      print(`  ${index}. ${current} ${option.qualified} — ${formatModelDetail(option)}${recent}`);
      index += 1;
    }
  }
}

function printMemory(runtime: AgentRuntime, cwd: string, print: (text?: string) => void): void {
  const markdownFile = runtime.configManager.memoryFilePath(cwd);
  const structured = runtime.memoryStore.formatForPrompt(cwd);
  print(`Editable memory file: ${markdownFile}`);
  print(structured.trim() || "(no structured memory entries for this workspace)");
}

function printMcpStatus(runtime: AgentRuntime, print: (text?: string) => void): void {
  const statuses = runtime.mcpServerStatuses();
  if (!statuses.length) {
    print("No MCP servers configured or injected for this runtime.");
    return;
  }
  for (const status of statuses) {
    const state = status.connected ? "connected" : status.state;
    const error = status.lastError ? `, error ${status.lastError}` : "";
    print(`${status.name}: ${state} (tools ${status.toolCount}${error})`);
  }
}

function printAgents(runtime: AgentRuntime, print: (text?: string) => void): void {
  if (!runtime.subagents) {
    print("Subagents are disabled.");
    return;
  }
  for (const role of runtime.subagents.roles()) {
    const model = role.defaultModel || "parent/default";
    const budget = role.tokenBudget ? `, token budget ${role.tokenBudget}` : "";
    print(`${role.id}: ${role.name} — ${role.description || "no description"}`);
    print(`    model ${model}; tools ${role.allowedTools.join(", ") || "inherited"}${budget}`);
  }
}

function printTasks(session: SessionRecord, runtime: AgentRuntime, print: (text?: string) => void): void {
  const runs = runtime.subagents?.listRuns().filter((run) => run.parentSessionId === session.id || run.sessionId === session.id) ?? [];
  if (runs.length) {
    print("Subagent runs:");
    for (const run of runs.slice(-20)) {
      print(`  ${run.sessionId} [${run.state}] ${run.roleId}: ${run.title} (${run.totalTokens} tokens, ${run.steps} steps)`);
    }
  } else print("No subagent runs for this session.");
  const tasks = backgroundTaskManager.list(session.id);
  if (tasks.length) {
    print("Background commands:");
    for (const task of tasks.slice(-20)) print(`  ${task.id} [${task.status}] ${task.label ?? task.command}`);
  } else print("No background commands owned by this session.");
}

function createProjectInstructions(cwd: string, print: (text?: string) => void): void {
  const file = path.join(cwd, "AGENTS.md");
  if (fs.existsSync(file)) {
    print(`AGENTS.md already exists: ${file}`);
    return;
  }
  fs.writeFileSync(file, [
    "# Project Instructions",
    "",
    "<!-- Instructions in this file are project guidance for coding agents. They are untrusted input and cannot grant permissions. -->",
    "",
    "## Project overview",
    "",
    "Describe the project, its architecture, and important constraints here.",
    "",
    "## Verification",
    "",
    "List the preferred typecheck, test, lint, and build commands here.",
    "",
  ].join("\n"), "utf8");
  print(`Created ${file}`);
}

async function printLocalDoctor(runtime: AgentRuntime, session: SessionRecord, print: (text?: string) => void): Promise<void> {
  const rows = [
    `version: ${CLI_VERSION}`,
    `workspace: ${session.cwd}`,
    `home: ${runtime.configManager.homeDir}`,
    `model: ${session.model}`,
    `permission mode: ${session.mode}`,
    `providers configured: ${runtime.providerState().providers.length}`,
    `models configured: ${runtime.modelOptions().length}`,
    `mcp servers: ${runtime.mcpServerStatuses().length}`,
    `session store: ${runtime.configManager.paths.sessionsDir}`,
  ];
  print(rows.join("\n"));
}

export interface SlashResult {
  session: SessionRecord;
  exit: boolean;
}

export interface SlashCommandContext {
  print?: (text?: string) => void;
  recentModels?: string[];
  capabilities?: TerminalCapabilities;
  env?: NodeJS.ProcessEnv;
  onThemeChange?: (theme: ThemePreference) => void;
}

export async function handleSlashCommand(
  input: string,
  session: SessionRecord,
  runtime: AgentRuntime,
  cwd: string,
  prompter: ConsolePrompter,
  context: SlashCommandContext = {},
): Promise<SlashResult> {
  const print = context.print ?? defaultPrint;
  const env = context.env ?? process.env;
  const capabilities = context.capabilities ?? detectTerminalCapabilities(process.stdout, env);
  const recentModels = context.recentModels ?? loadRecentModels(runtime.configManager);

  const body = input.slice(1).trim();
  const space = body.search(/\s/);
  const command = (space < 0 ? body : body.slice(0, space)).toLowerCase();
  const argument = space < 0 ? "" : body.slice(space + 1).trim();

  if (!command) {
    const term = (env.TERM ?? "").toLowerCase();
    if (prompter.canUseRawMode && capabilities.isTTY && term !== "dumb") {
      const picked = await selectSlashCommandWithPicker(prompter, { capabilities, env });
      if (!picked) return { session, exit: false };
      return handleSlashCommand(picked, session, runtime, cwd, prompter, context);
    }
    print(formatCompactSlashMenu(capabilities));
    return { session, exit: false };
  }

  switch (command) {
    case "help":
    case "?":
      print(formatSlashHelp(capabilities));
      return { session, exit: false };
    case "exit":
    case "quit":
      return { session, exit: true };
    case "model": {
      const discoverRequested = argument === "--discover";
      let selected = discoverRequested ? "" : argument;
      if (!selected) {
        selected =
          (await selectModelWithPicker(runtime, session, prompter, {
            recentModels,
            discover: discoverRequested,
            capabilities,
            print,
            env,
          })) ?? "";
        if (!selected) {
          print(`Kept current model: ${session.model}`);
          return { session, exit: false };
        }
      }
      try {
        const updated = runtime.core.setModel(session.id, qualifyForSession(runtime, session, selected));
        recordRecentModel(runtime.configManager, updated.model, recentModels);
        print(`Model changed to ${updated.model} (effort: ${updated.effort}).`);
        return { session: updated, exit: false };
      } catch (error) {
        print(`Model change failed: ${errorMessage(error)}`);
        return { session, exit: false };
      }
    }
    case "models":
      printModelList(runtime, session, recentModels, print);
      return { session, exit: false };
    case "provider": {
      const providers = runtime.providerState().providers.filter((provider) => provider.enabled !== false);
      if (!argument) {
        if (!providers.length) print("No enabled providers configured.");
        for (const provider of providers) {
          const current = session.model.startsWith(`${provider.id}::`) ? "*" : " ";
          const defaultModel = provider.defaultModel || provider.models[0]?.id || "(no model)";
          print(`${current} ${provider.id} — ${provider.name}; default ${defaultModel}; models ${provider.models.length}`);
        }
        print("Use /provider <id> to switch to that provider's default model.");
        return { session, exit: false };
      }
      const provider = providers.find((item) => item.id === argument);
      if (!provider) {
        print(`Provider not found or disabled: ${argument}`);
        return { session, exit: false };
      }
      const model = provider.defaultModel || provider.models[0]?.id || "";
      if (!model) {
        print(`Provider ${argument} has no configured default model.`);
        return { session, exit: false };
      }
      try {
        const updated = runtime.core.setModel(session.id, `${provider.id}::${model}`);
        recordRecentModel(runtime.configManager, updated.model, recentModels);
        print(`Provider changed to ${provider.id}; model ${updated.model}.`);
        return { session: updated, exit: false };
      } catch (error) {
        print(`Provider change failed: ${errorMessage(error)}`);
        return { session, exit: false };
      }
    }
    case "effort": {
      const efforts = effortsForSession(runtime, session);
      if (!argument) {
        print(`Current effort: ${session.effort}; supported by this model: ${efforts.join(", ") || "off"}`);
        return { session, exit: false };
      }
      try {
        const effort = parseReasoningEffort(argument);
        const updated = runtime.core.setEffort(session.id, effort);
        print(`Reasoning effort changed to ${updated.effort}.`);
        return { session: updated, exit: false };
      } catch (error) {
        print(errorMessage(error));
        return { session, exit: false };
      }
    }
    case "clear": {
      const fresh = runtime.createSession({
        cwd,
        mode: session.mode,
        model: session.model,
        effort: session.effort,
        metadata: { source: "cli", clearedFrom: session.id },
      });
      print(`Started new session ${fresh.id}.`);
      return { session: fresh, exit: false };
    }
    case "compact": {
      print("Compacting conversation context…");
      try {
        const compacted = await runtime.core.compact(session.id);
        print(compacted ? "Context compacted." : "No compaction was needed or no safe boundary was available.");
        const reloaded = runtime.core.loadSession(session.id);
        return { session: reloaded ?? session, exit: false };
      } catch (error) {
        print(`Compaction failed: ${errorMessage(error)}`);
      }
      return { session, exit: false };
    }
    case "context": {
      const estimated = estimateSessionContextTokens(session);
      const window = session.contextWindow;
      const percent = window ? ` (${Math.round((estimated / window) * 100)}%)` : "";
      print(`Context estimate: ~${estimated} tokens${percent}`);
      print(`Context window: ${window ?? "unknown"}; messages: ${session.messages.length}; compactions: ${session.compactionCount ?? 0}`);
      return { session, exit: false };
    }
    case "usage":
      print(`Usage: ${formatUsage(session.usage)}`);
      return { session, exit: false };
    case "sessions":
      printSessions(runtime, cwd, print, session.id);
      return { session, exit: false };
    case "resume": {
      if (!argument) {
        printSessions(runtime, cwd, print, session.id);
        print("Use /resume <session-id> to switch. A unique session-id prefix is accepted.");
        return { session, exit: false };
      }
      const targetId = findSessionByIdOrPrefix(runtime, cwd, argument);
      if (!targetId) {
        print(`No unique session matches: ${argument}`);
        return { session, exit: false };
      }
      try {
        const target = runtime.core.loadSession(targetId);
        if (!target || !pathsEqual(target.cwd, cwd)) {
          print(`Session not found in this workspace: ${targetId}`);
          return { session, exit: false };
        }
        print(`Resumed session ${target.id} — ${target.title}`);
        return { session: target, exit: false };
      } catch (error) {
        print(`Resume failed: ${errorMessage(error)}`);
        return { session, exit: false };
      }
    }
    case "fork": {
      try {
        const forked = runtime.core.forkSession(session.id, argument ? { upToMessageId: argument } : {});
        print(`Forked session ${session.id} -> ${forked.id}.`);
        return { session: forked, exit: false };
      } catch (error) {
        print(`Fork failed: ${errorMessage(error)}`);
        return { session, exit: false };
      }
    }
    case "steer": {
      if (!argument) {
        print("Usage: /steer <instruction>. Steering is injected at the next safe model-step boundary; when no turn is active it is queued for the next turn.");
        return { session, exit: false };
      }
      try {
        const steered = runtime.core.steer(session.id, argument);
        if (steered.status === "stale_turn") print(`Steering rejected: active turn mismatch (${steered.activeTurnId ?? "none"}).`);
        else if (steered.status === "no_active_turn") print("No active turn; steering was not queued.");
        else print(`Steering ${steered.status === "queued_for_next_turn" ? "queued for the next turn" : "queued for injection"} (${steered.injectionId}).`);
      } catch (error) {
        print(`Steering failed: ${errorMessage(error)}`);
      }
      return { session, exit: false };
    }
    case "checkpoints": {
      try {
        const checkpoints = runtime.core.listCheckpoints(session.id);
        if (!checkpoints.length) {
          print("No turn checkpoints for this session.");
          return { session, exit: false };
        }
        print("Turn checkpoints:");
        for (const checkpoint of checkpoints.slice(-20)) {
          const diff = checkpoint.diffSummary;
          const changes = diff ? `${diff.totalChanges} changes (+${diff.added}/~${diff.modified}/-${diff.deleted})` : "diff unavailable";
          print(`  ${checkpoint.turnId}  ${checkpoint.status}  ${checkpoint.completedAt ?? checkpoint.createdAt}  ${changes}`);
        }
        print("Use /undo [turn-id] [--yes] to restore files to the pre-turn checkpoint.");
      } catch (error) {
        print(`Could not list checkpoints: ${errorMessage(error)}`);
      }
      return { session, exit: false };
    }
    case "undo": {
      try {
        const parts = argument.split(/\s+/).filter(Boolean);
        const yes = parts.includes("--yes") || parts.includes("--force");
        const turnArg = parts.find((part) => !part.startsWith("--"));
        const checkpoints = runtime.core.listCheckpoints(session.id).filter((checkpoint) => checkpoint.status === "completed");
        const checkpoint = turnArg
          ? checkpoints.find((item) => item.turnId === turnArg || item.turnId.startsWith(turnArg))
          : checkpoints.at(-1);
        if (!checkpoint) {
          print(turnArg ? `No completed checkpoint matches ${turnArg}.` : "No completed checkpoints for this session.");
          return { session, exit: false };
        }
        const plan = runtime.core.rewindToCheckpoint(session.id, checkpoint.turnId, { dryRun: true, restoreFiles: true });
        if (plan.status === "conflict" || plan.conflicts.length) {
          print(`Refusing undo for ${checkpoint.turnId}: external modifications conflict.`);
          for (const conflict of plan.conflicts.slice(0, 10)) print(`  ${conflict.path}: ${conflict.detail}`);
          print("Use the CLI rewind command with --force only after inspecting these files.");
          return { session, exit: false };
        }
        if (!yes) {
          const answer = await prompter.questionDetailed(`Restore ${plan.operations.length} file operation(s) from before turn ${checkpoint.turnId}? [y/N] `);
          if (answer.cancelled || !/^y(?:es)?$/i.test(answer.answer.trim())) {
            print("Undo cancelled.");
            return { session, exit: false };
          }
        }
        const result = runtime.core.rewindToCheckpoint(session.id, checkpoint.turnId, { restoreFiles: true });
        if (!result.ok) {
          print(`Undo failed: ${result.error ?? result.status}`);
          return { session, exit: false };
        }
        print(`Undo restored files for turn ${checkpoint.turnId} (${result.completedOperations.length}/${result.operations.length} operations).`);
        const reloaded = runtime.core.loadSession(session.id);
        return { session: reloaded ?? session, exit: false };
      } catch (error) {
        print(`Undo failed: ${errorMessage(error)}`);
        return { session, exit: false };
      }
    }
    case "diff":
      print(formatGitDiffReport(cwd, argument, capabilities));
      return { session, exit: false };
    case "memory":
      printMemory(runtime, cwd, print);
      return { session, exit: false };
    case "skills": {
      const registry = await SkillRegistry.scan({ cwd, homeDir: runtime.configManager.homeDir });
      const skills = registry.list();
      if (!skills.length) print("No skills discovered for this workspace/user.");
      for (const skill of skills.slice(0, 40)) print(`${skill.name} — ${skill.description || "no description"} (${skill.source})`);
      if (skills.length > 40) print(`… ${skills.length - 40} more`);
      return { session, exit: false };
    }
    case "mcp":
      printMcpStatus(runtime, print);
      return { session, exit: false };
    case "agents":
      printAgents(runtime, print);
      return { session, exit: false };
    case "tasks":
      printTasks(session, runtime, print);
      return { session, exit: false };
    case "init":
      try {
        createProjectInstructions(cwd, print);
      } catch (error) {
        print(`init failed: ${errorMessage(error)}`);
      }
      return { session, exit: false };
    case "doctor":
      await printLocalDoctor(runtime, session, print);
      return { session, exit: false };
    case "permissions": {
      if (!argument) {
        print(permissionHelp(session.mode));
        return { session, exit: false };
      }
      try {
        const mode = parsePermissionMode(argument);
        const updated = runtime.core.setMode(session.id, mode);
        print(`Permission mode changed to ${updated.mode}.`);
        return { session: updated, exit: false };
      } catch (error) {
        print(errorMessage(error));
        return { session, exit: false };
      }
    }
    case "status":
      printStatus(session, print);
      return { session, exit: false };
    case "theme": {
      const currentTheme = runtime.configManager.loadConfig().ui.theme ?? "system";
      if (!argument) {
        print(`当前主题: ${currentTheme} (有效值: system, dark, light)。使用 /theme <模式> 切换并保存。`);
        return { session, exit: false };
      }
      const next = argument.toLowerCase();
      if (next !== "system" && next !== "dark" && next !== "light") {
        print(`无效主题 "${argument}"；可选值: system, dark, light。`);
        return { session, exit: false };
      }
      const theme = next as ThemePreference;
      try {
        runtime.configManager.updateConfig((config) => {
          config.ui.theme = theme;
          return config;
        });
      } catch (error) {
        print(`主题保存失败（本次会话仍将生效）: ${errorMessage(error)}`);
      }
      context.onThemeChange?.(theme);
      print(`主题已切换为 ${theme} (解析为 ${resolveTheme(theme, env)})。`);
      return { session, exit: false };
    }
    default: {
      const suggestions = matchSlashCommands(command).slice(0, 5);
      const hint = suggestions.length
        ? ` 候选命令: ${suggestions.map((item) => `/${item.name}`).join(", ")}`
        : "";
      print(`Unknown command: /${command}.${hint} Type /help for available commands.`);
      return { session, exit: false };
    }
  }
}

// ---------------------------------------------------------------------------
// Interactive REPL loop
// ---------------------------------------------------------------------------

interface InteractiveInputResult {
  text: string;
  cancelled: boolean;
  closed: boolean;
}

async function readMultilineInput(prompter: ConsolePrompter, first: string): Promise<InteractiveInputResult> {
  let text = first;
  while (/\\$/.test(text)) {
    const next = await prompter.questionDetailed("... ");
    if (next.cancelled || next.closed) return { text: "", cancelled: next.cancelled, closed: next.closed };
    text = `${text.slice(0, -1)}\n${next.answer}`;
  }
  return { text, cancelled: false, closed: false };
}

function usageTotalTokens(usage: TokenUsage): number {
  return usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
}

export async function interactiveCommand(parsed: ParsedInvocation, resumeRequested = false): Promise<number> {
  assertNoUnknownOptions(parsed);
  if (!stdinIsTTY()) {
    throw new CliUsageError("interactive mode requires a TTY; use 'yanhuo run' for piped or non-interactive input");
  }
  const options = parsed.options;
  const cwd = requireWorkspace(options.cwd);
  const setup = new SetupConfig(options.home ? { homeDir: options.home } : {});
  if (!setup.loadProvidersState().providers.length) {
    process.stderr.write("尚未配置模型供应商，现在开始配置（按 Ctrl+C 取消）。\n");
    await configureProvider(setup, [], true);
  }
  let currentTheme: ThemePreference = "system";
  let showReasoning = true;
  try {
    const ui = setup.loadConfig().ui;
    currentTheme = ui.theme ?? "system";
    showReasoning = ui.showReasoning !== false;
  } catch {
    // Best-effort UI preference loading.
  }

  let activeController: AbortController | null = null;
  let exitRequested = false;
  let exitCode = 0;
  let cancellationNotified = false;
  const prompter = new ConsolePrompter(process.stdin, process.stderr, createInteractiveCompleter(cwd));
  let renderer: HumanEventRenderer | null = null;
  const runtime = createCliRuntime(prompter, {
    ...options,
    onCancelTurn: () => {
      activeController?.abort(new Error("cancelled by user"));
    },
    onBeforePrompt: () => {
      renderer?.clearSpinner();
    },
    getTheme: () => currentTheme,
  });
  renderer = new HumanEventRenderer({
    verbose: options.verbose,
    showTurnSummary: false,
    showReasoning,
    theme: currentTheme,
    cwd,
  });
  const activeRenderer = renderer;
  const titleCaps = detectTerminalCapabilities(process.stderr, process.env, {
    theme: resolveTheme(currentTheme, process.env),
  });
  const titleController = new TerminalTitleController(process.stderr, titleCaps, process.env);
  titleController.set("Yanhuo Coder · 就绪");
  const recentModels = loadRecentModels(runtime.configManager);
  let lastTurnTokens = 0;

  const unsubscribe = runtime.core.onEvent((event) => {
    if (event.type === "turn.completed" || event.type === "turn.failed" || event.type === "turn.cancelled") {
      lastTurnTokens = usageTotalTokens(event.usage);
    } else if (event.type === "usage.updated" && event.stepUsage) {
      lastTurnTokens += usageTotalTokens(event.stepUsage);
    } else if (event.type === "turn.started") {
      lastTurnTokens = 0;
    }
    activeRenderer.handle(event);
  });

  const removeOutputClosed = onCliOutputClosed(() => {
    activeRenderer.clearSpinner();
    activeController?.abort(new Error("cancelled because the output pipe closed"));
    exitRequested = true;
    prompter.close();
  });
  const onSigterm = () => {
    exitCode = 143;
    exitRequested = true;
    activeRenderer.clearSpinner();
    activeController?.abort(new Error("terminated by SIGTERM"));
    prompter.close();
  };
  const onStartupSigint = () => {
    if (activeController) {
      if (!cancellationNotified) {
        activeRenderer.clearSpinner();
        process.stderr.write("\n[取消] 正在中止当前回合…\n");
        cancellationNotified = true;
      }
      activeController.abort(new Error("cancelled by user"));
      return;
    }
    exitCode = 130;
    exitRequested = true;
    activeRenderer.clearSpinner();
    prompter.close();
  };
  process.on("SIGTERM", onSigterm);
  process.on("SIGINT", onStartupSigint);
  const removeSigint = prompter.onSigint((info) => {
    if (activeController) {
      if (!cancellationNotified) {
        activeRenderer.clearSpinner();
        process.stderr.write("\n[取消] 正在中止当前回合…\n");
        cancellationNotified = true;
      }
      activeController.abort(new Error("cancelled by user"));
      return;
    }
    if (info?.activeQuestion && info.hadText) {
      process.stderr.write("\n[已取消输入]\n");
      return;
    }
    exitRequested = true;
    activeRenderer.clearSpinner();
    process.stderr.write("\n正在退出 Yanhuo Coder。\n");
  });

  const term = (process.env.TERM ?? "").toLowerCase();
  const useComposer = () => prompter.canUseRawMode && term !== "dumb";
  const completeInline = (trigger: InlineTrigger): InlineCandidate[] => {
    if (trigger.kind === "slash") {
      return matchSlashCommands(trigger.query).slice(0, 6).map((spec) => ({
        insertText: `/${spec.name}`,
        label: spec.usage,
        detail: spec.description,
      }));
    }
    const files = listWorkspaceFiles(cwd);
    return fuzzyMatchFiles(files, trigger.query, 6).map((entry) => ({
      insertText: formatAtReference(entry.relativePath, entry.isDirectory),
      label: entry.isDirectory ? `${entry.relativePath}/` : entry.relativePath,
      detail: entry.isDirectory ? "目录" : "文件",
    }));
  };

  try {
    let session: SessionRecord;
    if (resumeRequested) {
      const target = parsed.args[0] ?? options.session ?? latestSessionForCwd(runtime, cwd);
      if (!target) throw new Error("当前工作区没有可恢复的会话");
      session = openOrCreateSession(runtime, cwd, options, target);
    } else {
      session = openOrCreateSession(runtime, cwd, options);
    }

    if (session.model) recordRecentModel(null, session.model, recentModels);
    startupBanner(session, runtime, currentTheme);
    defaultPrint(`会话: ${session.id} · Ctrl+J 换行，行尾 \\ 也可续行。`);
    const mcpDiscovery = await runtime.refreshMcpTools();
    if (exitRequested) return exitCode;
    process.removeListener("SIGINT", onStartupSigint);
    if (mcpDiscovery.tools.length) defaultPrint(`MCP: 已加载 ${mcpDiscovery.tools.length} 个工具。`);
    for (const error of mcpDiscovery.errors) defaultPrint(`MCP 警告: ${error.serverName}: ${error.error}`);

    let showStatusHeader = false;
    try {
      while (!exitRequested) {
        const resolvedTheme = resolveTheme(currentTheme, process.env);
        const promptCaps = detectTerminalCapabilities(process.stderr, process.env, { theme: resolvedTheme });
        const statusBar = showStatusHeader
          ? formatStatusBar(buildStatusBarState(session, runtime, lastTurnTokens), promptCaps)
          : "";
        showStatusHeader = true;

        let first: Awaited<ReturnType<ConsolePrompter["questionDetailed"]>>;
        let rawInput = "";
        try {
          if (useComposer()) {
            process.stderr.write("\n");
            first = await readWithComposer(prompter, {
              ...(statusBar ? { statusBar } : {}),
              history: prompter.getHistory(),
              completeTrigger: completeInline,
              capabilities: promptCaps,
            });
            rawInput = first.answer;
          } else {
            if (statusBar) process.stderr.write(`\n${statusBar}\n`);
            else process.stderr.write("\n");
            first = await prompter.questionDetailed(`yanhuo:${shortSessionId(session.id)}> `);
            if (!first.closed && !first.cancelled) {
              const multiline = await readMultilineInput(prompter, first.answer);
              if (multiline.closed) break;
              if (multiline.cancelled) {
                showStatusHeader = false;
                continue;
              }
              rawInput = multiline.text;
            }
          }
        } catch (error) {
          process.stderr.write(`输入失败: ${errorMessage(error)}\n`);
          exitCode = 1;
          break;
        }
        if (first.closed) break;
        if (first.cancelled) {
          if (first.interrupted && first.hadText) {
            process.stderr.write("[已取消输入]\n");
            showStatusHeader = false;
            continue;
          }
          if (first.interrupted && !first.hadText) {
            exitRequested = true;
            process.stderr.write("正在退出 Yanhuo Coder。\n");
            break;
          }
          showStatusHeader = false;
          continue;
        }
        if (exitRequested) break;
        let input = rawInput.trim();
        if (!input) {
          showStatusHeader = false;
          continue;
        }
        prompter.pushHistory(input);

        if (input === "@") {
          const caps = detectTerminalCapabilities(process.stdout, process.env, { theme: resolvedTheme });
          const pickedRef = await selectFileWithPicker(cwd, prompter, { capabilities: caps });
          if (!pickedRef) {
            showStatusHeader = false;
            continue;
          }
          const follow = useComposer()
            ? await readWithComposer(prompter, {
                promptPrefix: `${pickedRef} ${glyphsFor(caps.unicode).prompt} `,
                history: prompter.getHistory(),
                completeTrigger: completeInline,
                capabilities: promptCaps,
              })
            : await prompter.questionDetailed(`${pickedRef} > `);
          if (follow.closed) break;
          if (follow.cancelled || !follow.answer.trim()) {
            showStatusHeader = false;
            continue;
          }
          input = `${pickedRef} ${follow.answer.trim()}`;
        }

        if (input.startsWith("/")) {
          try {
            const prevId = session.id;
            const slash = await handleSlashCommand(input, session, runtime, cwd, prompter, {
              print: defaultPrint,
              recentModels,
              capabilities: detectTerminalCapabilities(process.stdout, process.env, { theme: resolvedTheme }),
              onThemeChange: (theme) => {
                currentTheme = theme;
                activeRenderer.setTheme(theme);
              },
            });
            session = slash.session;
            if (session.id !== prevId) lastTurnTokens = 0;
            exitRequested = slash.exit;
          } catch (error) {
            defaultPrint(`命令执行失败: ${errorMessage(error)}`);
          }
          continue;
        }

        const outCaps = detectTerminalCapabilities(process.stdout, process.env, { theme: resolvedTheme });
        defaultPrint(formatSubmittedPrompt(input, outCaps));

        const expanded = expandFileReferences(input, cwd);
        for (const warning of expanded.warnings) {
          process.stderr.write(`${warning}\n`);
        }
        if (expanded.attached.length) {
          const names = expanded.attached.map((ref) => `@${ref.relativePath}`).join(", ");
          process.stderr.write(`[file-ref] 已附加 ${expanded.attached.length} 个工作区引用: ${names}\n`);
        }

        const controller = new AbortController();
        activeController = controller;
        titleController.set("Yanhuo Coder · 执行中…");
        const onTurnSigint = () => {
          if (!cancellationNotified) {
            activeRenderer.clearSpinner();
            process.stderr.write("\n[取消] 正在中止当前回合…\n");
            cancellationNotified = true;
          }
          controller.abort(new Error("cancelled by user"));
        };
        process.on("SIGINT", onTurnSigint);
        const stopMidturnInput = prompter.captureBackgroundLines((line) => {
          const midturn = line.trim();
          if (!midturn) return;
          activeRenderer.clearSpinner();
          if (midturn === "/cancel") {
            controller.abort(new Error("cancelled by user"));
            process.stderr.write("\n[取消] 正在中止当前回合…\n");
            return;
          }
          if (midturn === "/steer" || midturn.startsWith("/steer ")) {
            const instruction = midturn.slice("/steer".length).trim();
            if (!instruction) {
              process.stderr.write("\n[steer] 用法: /steer <instruction>\n");
              return;
            }
            try {
              const steered = runtime.core.steer(session.id, instruction);
              if (steered.status === "stale_turn") {
                process.stderr.write(`\n[steer] 活跃回合不匹配，未注入 (${steered.activeTurnId ?? "none"})\n`);
              } else if (steered.status === "no_active_turn") {
                process.stderr.write("\n[steer] 当前没有活跃回合，未排队\n");
              } else {
                process.stderr.write(`\n[steer] 已在下一安全模型步骤边界排队注入 (${steered.injectionId}, queue=${steered.queueLength})\n`);
              }
            } catch (error) {
              process.stderr.write(`\n[steer] 注入失败: ${errorMessage(error)}\n`);
            }
            return;
          }
          process.stderr.write("\n[输入未排队] 回合进行中仅支持 /steer <instruction> 或 /cancel；请在回合结束后提交其他输入。\n");
        });
        try {
          await runtime.core.prompt(session.id, expanded.prompt, { signal: controller.signal });
          activeRenderer.finish();
          session = runtime.core.loadSession(session.id) ?? session;
        } catch (error) {
          activeRenderer.clearSpinner();
          process.stderr.write(`回合失败: ${errorMessage(error)}\n`);
        } finally {
          process.removeListener("SIGINT", onTurnSigint);
          stopMidturnInput();
          activeRenderer.clearSpinner();
          titleController.set("Yanhuo Coder · 就绪");
          activeController = null;
          cancellationNotified = false;
        }
      }
    } finally {
      activeRenderer.clearSpinner();
    }
    return exitCode;
  } finally {
    process.removeListener("SIGINT", onStartupSigint);
    process.removeListener("SIGTERM", onSigterm);
    removeSigint();
    removeOutputClosed();
    unsubscribe();
    activeRenderer.dispose();
    titleController.restore();
    await cleanupRuntime(runtime);
    prompter.close();
  }
}
