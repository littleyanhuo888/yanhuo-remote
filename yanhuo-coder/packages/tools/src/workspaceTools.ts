import fs from "node:fs";
import path from "node:path";
import { isProbablyBinary, pathsEqual, truncate, writeFileAtomic } from "../../shared/src/index";
import { backgroundTaskManager, type BackgroundTaskSnapshot } from "./background";
import { executeCommand, type CommandResourceLimits, type CommandShell } from "./command";
import { inspectGit } from "./git";
import { applyUnifiedPatch } from "./patch";
import { ToolRegistry } from "./registry";
import { createUnifiedDiff, decodeUtf8Buffer, normalizeNewlines, readTextFileSnapshot, serializeTextFile, sha256Hex } from "./text";
import type { ToolDefinition, ToolExecutionContext, ToolExecutionResult, ToolHandler } from "./types";
import { globToRegExp, walkWorkspace } from "./walk";
import { Workspace } from "./workspace";

const MAX_TOOL_OUTPUT = 64 * 1024;
const MAX_READ_BYTES_DEFAULT = 8 * 1024 * 1024;
const MAX_READ_BYTES_ABSOLUTE = 32 * 1024 * 1024;
const MAX_GREP_FILE_BYTES_DEFAULT = 2 * 1024 * 1024;

function integerIn(value: unknown, fallback: number, min: number, max: number): number {
  const num = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(min, Math.min(max, num));
}

function logicalLines(text: string): string[] {
  const normalized = normalizeNewlines(text);
  if (!normalized) return [];
  const parts = normalized.split("\n");
  if (normalized.endsWith("\n")) parts.pop();
  return parts;
}

function workspaceForContext(ctx: ToolExecutionContext, pinned: Workspace | null): Workspace {
  const workspace = new Workspace(ctx.cwd);
  if (pinned && !pathsEqual(pinned.root, workspace.root)) {
    throw new Error(`tool context cwd does not match registry workspace: ${ctx.cwd}`);
  }
  return workspace;
}

function readBufferPrefix(filePath: string, bytes: number): Buffer {
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.alloc(bytes);
    const read = fs.readSync(fd, buffer, 0, bytes, 0);
    return buffer.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

async function readFileTool(workspace: Workspace, input: Record<string, unknown>): Promise<ToolExecutionResult> {
  const requestedPath = String(input.path);
  const absolutePath = workspace.existingFile(requestedPath);
  const stat = fs.statSync(absolutePath);
  const maxBytes = integerIn(input.max_bytes, MAX_READ_BYTES_DEFAULT, 1024, MAX_READ_BYTES_ABSOLUTE);
  const fileWasCut = stat.size > maxBytes;
  const buffer = fileWasCut ? readBufferPrefix(absolutePath, maxBytes) : fs.readFileSync(absolutePath);
  if (isProbablyBinary(buffer)) throw new Error(`refusing to read binary file as text: ${requestedPath}`);
  const partial = decodeUtf8Buffer(buffer, stat.mtimeMs);
  const lines = logicalLines(partial.text);
  const offset = integerIn(input.offset, 1, 1, Number.MAX_SAFE_INTEGER);
  const limit = integerIn(input.limit, 400, 1, 2000);
  const start = offset - 1;
  const selected = lines.slice(start, start + limit);
  const body = selected.map((line, index) => `${start + index + 1}\t${truncate(line, 500)}`).join("\n");
  const suffix = fileWasCut ? `\n… [file truncated at ${maxBytes} bytes; narrow offset/limit or raise max_bytes]` : "";
  return {
    output: truncate((body || `(no lines in requested range: offset ${offset})`) + suffix, MAX_TOOL_OUTPUT),
    metadata: {
      path: workspace.relative(absolutePath),
      sizeBytes: stat.size,
      mtimeMs: stat.mtimeMs,
      sha256: fileWasCut ? null : partial.sha256,
      encoding: "utf8",
      bom: partial.hadBom,
      lineEnding: partial.lineEnding,
      offset,
      limit,
      returnedLines: selected.length,
      totalLines: fileWasCut ? null : lines.length,
      fileBytesTruncated: fileWasCut,
      maxBytes,
    },
  };
}

async function writeFileTool(workspace: Workspace, input: Record<string, unknown>): Promise<ToolExecutionResult> {
  const requestedPath = String(input.path);
  const absolutePath = workspace.resolve(requestedPath);
  if (fs.existsSync(absolutePath) && !fs.statSync(absolutePath).isFile()) {
    throw new Error(`cannot overwrite non-file path: ${requestedPath}`);
  }
  const content = String(input.content);
  let before = "";
  let existed = false;
  if (fs.existsSync(absolutePath)) {
    const snapshot = readTextFileSnapshot(absolutePath);
    if (snapshot.binary) throw new Error(`refusing to overwrite binary file with text: ${requestedPath}`);
    before = snapshot.text;
    existed = true;
  }
  writeFileAtomic(absolutePath, content);
  const stat = fs.statSync(absolutePath);
  const relativePath = workspace.relative(absolutePath);
  const diff = createUnifiedDiff(before, content, existed ? `a/${relativePath}` : "/dev/null", `b/${relativePath}`);
  return {
    output: truncate(`wrote ${relativePath} (${content.length} chars, ${stat.size} bytes)`),
    diff: truncate(diff, MAX_TOOL_OUTPUT),
    metadata: {
      path: relativePath,
      existed,
      bytesWritten: stat.size,
      sha256: sha256Hex(fs.readFileSync(absolutePath)),
      mtimeMs: stat.mtimeMs,
    },
  };
}

function occurrencesOf(text: string, needle: string): number {
  if (!needle) return 0;
  return text.split(needle).length - 1;
}

function withDominantLineEnding(text: string, lineEnding: "\r\n" | "\n"): string {
  const normalized = normalizeNewlines(text);
  return lineEnding === "\r\n" ? normalized.replace(/\n/g, "\r\n") : normalized;
}

function expectedHashInput(input: Record<string, unknown>): string | null {
  if (typeof input.expectedHash === "string" && input.expectedHash) return input.expectedHash;
  if (typeof input.expected_hash === "string" && input.expected_hash) return input.expected_hash;
  return null;
}

function assertEditExpectations(input: Record<string, unknown>, sha256: string, mtimeMs: number, relativePath: string): void {
  if (typeof input.expected_mtime_ms === "number" && Math.abs(input.expected_mtime_ms - mtimeMs) > 1) {
    throw new Error(`edit conflict for ${relativePath}: expected mtime ${input.expected_mtime_ms}, current mtime ${mtimeMs}`);
  }
  const expectedHash = expectedHashInput(input);
  if (expectedHash && expectedHash.toLowerCase() !== sha256.toLowerCase()) {
    throw new Error(`edit conflict for ${relativePath}: expected sha256 ${expectedHash}, current sha256 ${sha256}`);
  }
}

async function editFileTool(workspace: Workspace, input: Record<string, unknown>): Promise<ToolExecutionResult> {
  const requestedPath = String(input.path);
  const absolutePath = workspace.existingFile(requestedPath);
  const relativePath = workspace.relative(absolutePath);
  const snapshot = readTextFileSnapshot(absolutePath);
  if (snapshot.binary) throw new Error(`refusing to edit binary file as text: ${requestedPath}`);
  assertEditExpectations(input, snapshot.sha256, snapshot.mtimeMs, relativePath);

  const rawOldText = String(input.old_text);
  const rawNewText = String(input.new_text);
  if (!rawOldText) throw new Error("old_text must not be empty");

  const rawOccurrences = occurrencesOf(snapshot.text, rawOldText);
  const normalizedBefore = normalizeNewlines(snapshot.text);
  const normalizedOldText = normalizeNewlines(rawOldText);
  const normalizedNewText = normalizeNewlines(rawNewText);
  const useRawExactMatch = rawOccurrences > 0;
  const matchText = useRawExactMatch ? snapshot.text : normalizedBefore;
  const oldText = useRawExactMatch ? rawOldText : normalizedOldText;
  const newText = useRawExactMatch ? withDominantLineEnding(rawNewText, snapshot.lineEnding) : normalizedNewText;
  const occurrences = occurrencesOf(matchText, oldText);
  if (occurrences === 0) throw new Error(`old_text not found in ${relativePath}`);
  if (occurrences > 1 && input.replace_all !== true) {
    throw new Error(`old_text matches ${occurrences} times in ${relativePath}; pass replace_all: true or provide more context`);
  }
  const afterText = input.replace_all === true ? matchText.split(oldText).join(newText) : matchText.replace(oldText, newText);
  const beforeWrite = fs.statSync(absolutePath);
  if (Math.abs(beforeWrite.mtimeMs - snapshot.mtimeMs) > 1 || beforeWrite.size !== snapshot.sizeBytes) {
    throw new Error(`edit conflict for ${relativePath}: file changed while the edit was being prepared`);
  }
  const outputText = useRawExactMatch
    ? `${snapshot.hadBom ? "\ufeff" : ""}${afterText}`
    : serializeTextFile(afterText, snapshot.hadBom, snapshot.lineEnding);
  writeFileAtomic(absolutePath, outputText);
  const afterBuffer = fs.readFileSync(absolutePath);
  const afterStat = fs.statSync(absolutePath);
  const diffBefore = useRawExactMatch ? snapshot.text : normalizedBefore;
  const diff = createUnifiedDiff(diffBefore, afterText, `a/${relativePath}`, `b/${relativePath}`);
  return {
    output: `edited ${relativePath} (${occurrences} replacement${occurrences === 1 ? "" : "s"})`,
    diff: truncate(diff, MAX_TOOL_OUTPUT),
    metadata: {
      path: relativePath,
      replacements: occurrences,
      bomPreserved: snapshot.hadBom,
      lineEnding: snapshot.lineEnding,
      exactRawMatch: useRawExactMatch,
      newlineNormalizedMatch: !useRawExactMatch,
      sha256Before: snapshot.sha256,
      sha256After: sha256Hex(afterBuffer),
      mtimeMsBefore: snapshot.mtimeMs,
      mtimeMsAfter: afterStat.mtimeMs,
    },
  };
}

async function applyPatchTool(workspace: Workspace, input: Record<string, unknown>): Promise<ToolExecutionResult> {
  const plan = applyUnifiedPatch(workspace, String(input.patch));
  const files = plan.changes.map((change) => `${change.kind === "add" ? "A" : change.kind === "delete" ? "D" : "M"} ${change.path}`);
  return {
    output: truncate(`applied patch to ${plan.changes.length} file${plan.changes.length === 1 ? "" : "s"}\n${files.join("\n")}`),
    diff: truncate(plan.combinedDiff, MAX_TOOL_OUTPUT),
    metadata: {
      files: plan.changes.map((change) => ({ path: change.path, kind: change.kind })),
      atomicPlanned: true,
      format: "unified-diff",
    },
  };
}

async function listDirectoryTool(workspace: Workspace, input: Record<string, unknown>): Promise<ToolExecutionResult> {
  const requestedPath = typeof input.path === "string" && input.path ? input.path : ".";
  const absolutePath = workspace.existingDirectory(requestedPath);
  const maxEntries = integerIn(input.max_entries, 500, 1, 5000);
  const entries = fs.readdirSync(absolutePath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const rows: string[] = [];
  let truncated = false;
  for (const entry of entries) {
    if (rows.length >= maxEntries) {
      truncated = true;
      break;
    }
    const fullPath = path.join(absolutePath, entry.name);
    if (entry.isDirectory()) rows.push(`[dir]  ${entry.name}/`);
    else if (entry.isFile()) {
      let size = "?";
      try {
        size = String(fs.statSync(fullPath).size);
      } catch {}
      rows.push(`[file] ${entry.name} (${size} bytes)`);
    } else if (entry.isSymbolicLink()) {
      let target = "";
      try {
        target = ` -> ${fs.readlinkSync(fullPath)}`;
      } catch {}
      rows.push(`[link] ${entry.name}${target}`);
    } else rows.push(`[other] ${entry.name}`);
  }
  if (entries.length > rows.length) truncated = true;
  return {
    output: truncate(rows.join("\n") || "(empty)"),
    metadata: {
      path: workspace.relative(absolutePath),
      entries: rows.length,
      totalEntries: entries.length,
      truncated,
    },
  };
}

async function globTool(workspace: Workspace, input: Record<string, unknown>): Promise<ToolExecutionResult> {
  const base = typeof input.path === "string" && input.path ? input.path : ".";
  const pattern = String(input.pattern);
  if (!pattern) throw new Error("glob pattern must not be empty");
  const regex = globToRegExp(pattern);
  const maxResults = integerIn(input.max_results, 300, 1, 5000);
  const type = typeof input.type === "string" ? input.type : "file";
  const walk = walkWorkspace(workspace, base, {
    includeDirectories: type === "directory" || type === "both",
    includeIgnored: input.include_ignored === true,
    maxEntries: Math.max(2000, maxResults * 20),
  });
  const matches: string[] = [];
  for (const entry of walk.entries) {
    if (type === "file" && entry.type !== "file") continue;
    if (type === "directory" && entry.type !== "directory") continue;
    if (!regex.test(entry.matchPath)) continue;
    matches.push(entry.type === "directory" ? `${entry.relativePath}/` : entry.relativePath);
    if (matches.length >= maxResults) break;
  }
  matches.sort();
  return {
    output: truncate(matches.join("\n") || "(no matches)"),
    metadata: {
      pattern,
      path: base,
      type,
      matches: matches.length,
      truncated: walk.truncated || matches.length >= maxResults,
    },
  };
}

interface GrepBlock {
  start: number;
  end: number;
}

async function grepTool(workspace: Workspace, input: Record<string, unknown>): Promise<ToolExecutionResult> {
  const base = typeof input.path === "string" && input.path ? input.path : ".";
  if (!String(input.pattern)) throw new Error("grep pattern must not be empty");
  let regex: RegExp;
  try {
    regex = new RegExp(String(input.pattern), input.ignore_case === true ? "i" : "");
  } catch (error) {
    throw new Error(`invalid grep regex: ${error instanceof Error ? error.message : String(error)}`);
  }
  const include = typeof input.include === "string" && input.include ? input.include : "**/*";
  const includeRegex = globToRegExp(include);
  const contextLines = integerIn(input.context_lines, 0, 0, 20);
  const maxMatches = integerIn(input.max_matches, 100, 1, 500);
  const maxFileBytes = integerIn(input.max_file_bytes, MAX_GREP_FILE_BYTES_DEFAULT, 1024, MAX_READ_BYTES_ABSOLUTE);
  const basePath = workspace.resolve(base);
  const baseStat = fs.existsSync(basePath) ? fs.statSync(basePath) : null;
  const walk = baseStat?.isFile()
    ? {
        entries: [{ absolutePath: basePath, relativePath: workspace.relative(basePath), matchPath: workspace.relative(basePath), type: "file" as const }],
        truncated: false,
      }
    : walkWorkspace(workspace, base, {
        includeIgnored: input.include_ignored === true,
        maxEntries: 20_000,
      });

  const blocks: string[] = [];
  let totalMatches = 0;
  let matchedFiles = 0;
  let skippedBinary = 0;
  let skippedLarge = 0;
  let hitMatchCap = false;

  for (const entry of walk.entries) {
    if (totalMatches >= maxMatches) {
      hitMatchCap = true;
      break;
    }
    if (entry.type !== "file" || !includeRegex.test(entry.matchPath)) continue;
    let safeAbsolutePath: string;
    try {
      safeAbsolutePath = workspace.existingFile(entry.relativePath);
    } catch {
      continue;
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(safeAbsolutePath);
    } catch {
      continue;
    }
    if (stat.size > maxFileBytes) {
      skippedLarge++;
      continue;
    }
    let buffer: Buffer;
    try {
      buffer = fs.readFileSync(safeAbsolutePath);
    } catch {
      continue;
    }
    if (isProbablyBinary(buffer)) {
      skippedBinary++;
      continue;
    }
    const lines = logicalLines(buffer.toString("utf8"));
    const matchingLines = new Set<number>();
    const fileBlocks: GrepBlock[] = [];
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
      if (!regex.test(lines[lineIndex]!)) continue;
      matchingLines.add(lineIndex);
      totalMatches++;
      const start = Math.max(0, lineIndex - contextLines);
      const end = Math.min(lines.length - 1, lineIndex + contextLines);
      const last = fileBlocks[fileBlocks.length - 1];
      if (last && start <= last.end + 1) last.end = Math.max(last.end, end);
      else fileBlocks.push({ start, end });
      if (totalMatches >= maxMatches) {
        hitMatchCap = true;
        break;
      }
    }
    if (matchingLines.size === 0) continue;
    matchedFiles++;
    const renderedBlocks: string[] = [];
    for (const block of fileBlocks) {
      const renderedLines: string[] = [];
      for (let lineIndex = block.start; lineIndex <= block.end; lineIndex++) {
        const marker = matchingLines.has(lineIndex) ? ":" : "-";
        renderedLines.push(`${entry.relativePath}${marker}${lineIndex + 1}${marker} ${truncate(lines[lineIndex]!, 300)}`);
      }
      renderedBlocks.push(renderedLines.join("\n"));
    }
    blocks.push(renderedBlocks.join("\n--\n"));
  }

  return {
    output: truncate(blocks.join("\n--\n") || "(no matches)", MAX_TOOL_OUTPUT),
    metadata: {
      pattern: String(input.pattern),
      include,
      path: base,
      totalMatches,
      matchedFiles,
      skippedBinary,
      skippedLarge,
      truncated: hitMatchCap || walk.truncated,
      maxMatches,
      maxFileBytes,
    },
  };
}

function formatCommandOutput(outcome: Awaited<ReturnType<typeof executeCommand>>, timeoutMs: number): string {
  const sections: string[] = [];
  if (outcome.cancelled) sections.push("command cancelled");
  else if (outcome.timedOut) sections.push(`command timed out after ${timeoutMs}ms`);
  else if (outcome.spawnError) sections.push(`command failed to start: ${outcome.spawnError}`);
  if (outcome.sandboxFailure && outcome.sandboxFailure !== outcome.spawnError) sections.push(`sandbox failure: ${outcome.sandboxFailure}`);
  if (outcome.processTreeCleanupVerified === false) {
    const survivors = outcome.processTreeSurvivingPids?.length ? `; surviving pids: ${outcome.processTreeSurvivingPids.join(",")}` : "";
    sections.push(`process-tree cleanup could not be fully verified${survivors}`);
  }
  sections.push(`exit code: ${outcome.exitCode === null ? "null" : outcome.exitCode}`);
  sections.push("--- stdout ---");
  sections.push(outcome.stdout || "(empty)");
  if (outcome.stdoutTruncated) sections.push(`… [stdout truncated, ${outcome.stdoutOmittedChars} chars omitted]`);
  sections.push("--- stderr ---");
  sections.push(outcome.stderr || "(empty)");
  if (outcome.stderrTruncated) sections.push(`… [stderr truncated, ${outcome.stderrOmittedChars} chars omitted]`);
  return sections.join("\n");
}

function formatBackgroundTask(task: BackgroundTaskSnapshot, includeOutput = false): string {
  const rows = [
    `${task.id} [${task.status}] ${task.label ?? task.command}`,
    `  cwd: ${task.cwd}`,
    `  started: ${task.startedAt}; duration: ${task.durationMs}ms${typeof task.pid === "number" ? `; pid: ${task.pid}` : ""}`,
  ];
  if (task.exitCode !== undefined) rows.push(`  exit code: ${task.exitCode === null ? "null" : task.exitCode}`);
  if (task.spawnError) rows.push(`  spawn error: ${task.spawnError}`);
  if (task.processTreeCleanupVerified === false) {
    rows.push(`  process-tree cleanup could not be fully verified${task.processTreeSurvivingPids?.length ? `; surviving pids: ${task.processTreeSurvivingPids.join(",")}` : ""}`);
  }
  if (includeOutput) {
    rows.push(`--- stdout ---\n${task.stdout || "(empty)"}`);
    rows.push(`--- stderr ---\n${task.stderr || "(empty)"}`);
  }
  return rows.join("\n");
}

function commandResourceLimits(input: Record<string, unknown>): CommandResourceLimits | undefined {
  const value = input.resource_limits;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const limits: CommandResourceLimits = {};
  if (typeof record.max_file_descriptors === "number") limits.maxFileDescriptors = Math.floor(record.max_file_descriptors);
  if (typeof record.max_memory_mb === "number") limits.maxMemoryMb = Math.floor(record.max_memory_mb);
  if (typeof record.max_cpu_seconds === "number") limits.maxCpuSeconds = Math.floor(record.max_cpu_seconds);
  return Object.keys(limits).length ? limits : undefined;
}

async function runCommandTool(workspace: Workspace, input: Record<string, unknown>, ctx: ToolExecutionContext): Promise<ToolExecutionResult> {
  const command = String(input.command);
  if (!command.trim()) throw new Error("command must not be empty");
  const commandCwd = workspace.existingDirectory(typeof input.cwd === "string" && input.cwd ? input.cwd : ".");
  const timeoutMs = integerIn(input.timeout_ms, input.background === true ? 600_000 : 120_000, 1, 600_000);
  const maxOutputChars = integerIn(input.max_output_chars, 64 * 1024, 1024, 512 * 1024);
  const resourceLimits = commandResourceLimits(input);
  if (input.background === true) {
    const startInput: Parameters<typeof backgroundTaskManager.start>[0] = {
      command,
      cwd: commandCwd,
      shell: (typeof input.shell === "string" ? input.shell : "auto") as CommandShell,
      timeoutMs,
      maxOutputChars,
    };
    if (ctx.sessionId) startInput.sessionId = ctx.sessionId;
    if (typeof input.label === "string") startInput.label = input.label;
    if (resourceLimits) startInput.resourceLimits = resourceLimits;
    if (typeof input.windows_parent_death_watcher === "boolean") startInput.windowsParentDeathWatcher = input.windows_parent_death_watcher;
    const task = backgroundTaskManager.start(startInput);
    return {
      output: truncate([
        `background task started: ${task.id}`,
        formatBackgroundTask(task),
        "Use background_tasks operation='read' to inspect output and operation='stop' to stop a task owned by this session.",
      ].join("\n"), MAX_TOOL_OUTPUT),
      isError: task.status === "spawn_failed",
      metadata: { background: true, task },
    };
  }
  const outcome = await executeCommand({
    command,
    cwd: commandCwd,
    signal: ctx.signal,
    shell: (typeof input.shell === "string" ? input.shell : "auto") as CommandShell,
    timeoutMs,
    maxOutputChars,
    ...(resourceLimits ? { resourceLimits } : {}),
    ...(typeof input.windows_parent_death_watcher === "boolean" ? { windowsParentDeathWatcher: input.windows_parent_death_watcher } : {}),
    ...(ctx.onProgress ? { onProgress: ctx.onProgress } : {}),
  });
  const operationalError = Boolean(outcome.spawnError) || Boolean(outcome.sandboxFailure) || outcome.timedOut || outcome.cancelled;
  return {
    output: truncate(formatCommandOutput(outcome, timeoutMs), Math.max(MAX_TOOL_OUTPUT, maxOutputChars * 2 + 4096)),
    isError: operationalError,
    metadata: {
      exitCode: outcome.exitCode,
      stdout: outcome.stdout,
      stderr: outcome.stderr,
      timedOut: outcome.timedOut,
      cancelled: outcome.cancelled,
      durationMs: outcome.durationMs,
      shell: outcome.shell,
      cwd: workspace.relative(commandCwd),
      stdoutTruncated: outcome.stdoutTruncated,
      stderrTruncated: outcome.stderrTruncated,
      ...(outcome.filteredEnvKeys?.length ? { filteredEnvKeys: outcome.filteredEnvKeys } : {}),
      ...(outcome.processIsolation ? { processIsolation: outcome.processIsolation } : {}),
      ...(outcome.spawnError ? { spawnError: outcome.spawnError } : {}),
      ...(outcome.sandboxFailure ? { sandboxFailure: outcome.sandboxFailure } : {}),
      ...(outcome.processTreeCleanupVerified !== undefined ? { processTreeCleanupVerified: outcome.processTreeCleanupVerified } : {}),
      ...(outcome.processTreeSurvivingPids?.length ? { processTreeSurvivingPids: outcome.processTreeSurvivingPids } : {}),
      ...(outcome.processTreeCleanupErrors?.length ? { processTreeCleanupErrors: outcome.processTreeCleanupErrors } : {}),
    },
  };
}

async function backgroundTasksTool(input: Record<string, unknown>, ctx: ToolExecutionContext): Promise<ToolExecutionResult> {
  const operation = String(input.operation ?? "list");
  const sessionId = ctx.sessionId;
  if (operation === "list") {
    const tasks = backgroundTaskManager.list(sessionId);
    return {
      output: truncate(tasks.length ? tasks.map((task) => formatBackgroundTask(task)).join("\n\n") : "(no background tasks owned by this session)", MAX_TOOL_OUTPUT),
      metadata: { tasks },
    };
  }
  const taskId = String(input.task_id ?? input.taskId ?? "");
  if (!taskId) throw new Error("task_id is required for read/stop");
  if (operation === "read") {
    const task = backgroundTaskManager.read(taskId, sessionId);
    return {
      output: truncate(formatBackgroundTask(task, true), MAX_TOOL_OUTPUT),
      isError: ["failed", "timed_out", "spawn_failed"].includes(task.status),
      metadata: { task },
    };
  }
  if (operation === "stop") {
    const task = await backgroundTaskManager.stop(taskId, sessionId);
    return {
      output: truncate(`background task stop requested\n${formatBackgroundTask(task, true)}`, MAX_TOOL_OUTPUT),
      metadata: { task },
    };
  }
  throw new Error(`unknown background_tasks operation: ${operation}`);
}

async function todoTool(input: Record<string, unknown>): Promise<ToolExecutionResult> {
  const todos = input.todos;
  return {
    output: truncate(JSON.stringify({ todos }, null, 2), MAX_TOOL_OUTPUT),
    metadata: { todos },
  };
}

async function askUserTool(input: Record<string, unknown>, ctx: ToolExecutionContext): Promise<ToolExecutionResult> {
  if (!ctx.askUser) throw new Error("ask_user requires a host-provided ctx.askUser callback");
  const question = String(input.question);
  const response = await ctx.askUser({
    question,
    ...(input.schema && typeof input.schema === "object" ? { schema: input.schema as Record<string, unknown> } : {}),
    ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
    ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
    ...(ctx.turnId ? { turnId: ctx.turnId } : {}),
  });
  if (typeof response === "string") {
    return { output: truncate(response, MAX_TOOL_OUTPUT), metadata: { cancelled: false } };
  }
  if (response.cancelled) {
    return {
      output: "user cancelled the question",
      isError: true,
      metadata: { cancelled: true, ...(response.metadata ?? {}) },
    };
  }
  const answer = response.answer ?? "";
  return {
    output: truncate(answer, MAX_TOOL_OUTPUT),
    metadata: { cancelled: false, ...(response.metadata ?? {}) },
  };
}

async function gitInspectTool(workspace: Workspace, input: Record<string, unknown>, ctx: ToolExecutionContext): Promise<ToolExecutionResult> {
  const result = await inspectGit(workspace, input, ctx.signal);
  return {
    output: result.output,
    metadata: { operation: result.operation, repositoryRoot: result.repositoryRoot, readOnly: true },
  };
}

const objectSchema = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

export function workspaceToolDefinitions(): ToolDefinition[] {
  return [
    {
      name: "read_file",
      description: "Read a UTF-8 text file inside the workspace with 1-based line numbers. Handles BOM and CRLF/LF, rejects binary files, and caps large reads.",
      inputSchema: objectSchema({
        path: { type: "string" },
        offset: { type: "integer", minimum: 1 },
        limit: { type: "integer", minimum: 1, maximum: 2000 },
        max_bytes: { type: "integer", minimum: 1024, maximum: MAX_READ_BYTES_ABSOLUTE },
      }, ["path"]),
      readOnly: true,
    },
    {
      name: "write_file",
      description: "Atomically write a UTF-8 text file inside the workspace, creating parent directories. Returns a unified diff.",
      inputSchema: objectSchema({
        path: { type: "string" },
        content: { type: "string" },
      }, ["path", "content"]),
      write: true,
    },
    {
      name: "edit_file",
      description: "Replace exact text in a UTF-8 workspace file. Matching is newline-normalized, while the file's BOM and dominant CRLF/LF style are preserved. Returns a unified diff.",
      inputSchema: objectSchema({
        path: { type: "string" },
        old_text: { type: "string" },
        new_text: { type: "string" },
        replace_all: { type: "boolean" },
        expected_mtime_ms: { type: "number" },
        expectedHash: { type: "string" },
        expected_hash: { type: "string" },
      }, ["path", "old_text", "new_text"]),
      write: true,
    },
    {
      name: "apply_patch",
      description: "Atomically apply a multi-file unified diff (not Codex patch format). Supports add, update, and delete file patches with standard @@ hunks. Renames, binary patches, absolute paths, and paths outside the workspace are rejected. All files are validated and planned before any write.",
      inputSchema: objectSchema({
        patch: { type: "string" },
      }, ["patch"]),
      write: true,
      destructive: true,
    },
    {
      name: "list_directory",
      description: "List direct entries in a workspace directory. Symlinks are displayed but not followed.",
      inputSchema: objectSchema({
        path: { type: "string" },
        max_entries: { type: "integer", minimum: 1, maximum: 5000 },
      }),
      readOnly: true,
      aliases: ["list_dir"],
    },
    {
      name: "glob",
      description: "Find workspace files matching a glob. Supports *, ?, and ** (brace expansion is not supported). Patterns match paths relative to the optional base path.",
      inputSchema: objectSchema({
        pattern: { type: "string" },
        path: { type: "string" },
        type: { type: "string", enum: ["file", "directory", "both"] },
        include_ignored: { type: "boolean" },
        max_results: { type: "integer", minimum: 1, maximum: 5000 },
      }, ["pattern"]),
      readOnly: true,
      aliases: ["glob_files"],
    },
    {
      name: "grep",
      description: "Search workspace text files with a JavaScript regular expression. Supports include glob, case-insensitive matching, and context lines; binary and oversized files are skipped.",
      inputSchema: objectSchema({
        pattern: { type: "string" },
        path: { type: "string" },
        include: { type: "string" },
        ignore_case: { type: "boolean" },
        context_lines: { type: "integer", minimum: 0, maximum: 20 },
        max_matches: { type: "integer", minimum: 1, maximum: 500 },
        max_file_bytes: { type: "integer", minimum: 1024, maximum: MAX_READ_BYTES_ABSOLUTE },
        include_ignored: { type: "boolean" },
      }, ["pattern"]),
      readOnly: true,
      aliases: ["grep_files"],
    },
    {
      name: "run_command",
      description: "Run a shell command in the workspace. Windows uses powershell.exe -NoProfile -ExecutionPolicy Bypass -Command by default (shell: 'cmd' is available) with UTF-8 output enabled; POSIX uses /bin/sh -c. stdout and stderr are streamed, capped, and returned separately. Secret-like environment keys are filtered; optional POSIX resource_limits fail closed when unavailable.",
      inputSchema: objectSchema({
        command: { type: "string" },
        shell: { type: "string", enum: ["auto", "powershell", "cmd", "sh"] },
        cwd: { type: "string" },
        timeout_ms: { type: "integer", minimum: 1, maximum: 600000 },
        max_output_chars: { type: "integer", minimum: 1024, maximum: 512000 },
        background: { type: "boolean" },
        label: { type: "string" },
        resource_limits: {
          type: "object",
          properties: {
            max_file_descriptors: { type: "integer", minimum: 16, maximum: 1048576 },
            max_memory_mb: { type: "integer", minimum: 8, maximum: 1048576 },
            max_cpu_seconds: { type: "integer", minimum: 1, maximum: 86400 },
          },
          additionalProperties: false,
        },
        windows_parent_death_watcher: { type: "boolean" },
      }, ["command"]),
      command: true,
      timeoutMs: 600000,
    },
    {
      name: "background_tasks",
      description: "List, read, or stop background shell tasks owned by the current session. Background tasks are started with run_command background:true and cannot be accessed by other sessions.",
      inputSchema: objectSchema({
        operation: { type: "string", enum: ["list", "read", "stop"] },
        task_id: { type: "string" },
      }, ["operation"]),
      command: true,
    },
    {
      name: "todo",
      description: "Replace the current task plan. The default handler echoes the validated todo list and exposes it in metadata for the agent core.",
      inputSchema: objectSchema({
        todos: {
          type: "array",
          items: {
            type: "object",
            properties: {
              content: { type: "string" },
              status: { type: "string", enum: ["pending", "in_progress", "completed"] },
              priority: { type: "string" },
            },
            required: ["content", "status"],
            additionalProperties: false,
          },
        },
      }, ["todos"]),
      aliases: ["todo_write"],
    },
    {
      name: "ask_user",
      description: "Ask the user a question through the host-provided ctx.askUser callback. Fails when no interactive callback is available.",
      inputSchema: objectSchema({
        question: { type: "string" },
        schema: { type: "object" },
      }, ["question"]),
    },
    {
      name: "git_inspect",
      description: "Read-only git inspection: status, diff --stat, log, show --stat, or blame. Uses Git optional locks disabled and never mutates the repository.",
      inputSchema: objectSchema({
        operation: { type: "string", enum: ["status", "diff", "log", "show", "blame"] },
        path: { type: "string" },
        staged: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 200 },
        revision: { type: "string" },
      }),
      readOnly: true,
    },
  ];
}

export function createWorkspaceToolRegistry(cwd?: string): ToolRegistry {
  const pinned = cwd ? new Workspace(cwd) : null;
  const registry = new ToolRegistry();
  const workspaceOf = (ctx: ToolExecutionContext) => workspaceForContext(ctx, pinned);
  const entries: Array<[ToolDefinition, ToolHandler]> = workspaceToolDefinitions().map((definition) => {
    switch (definition.name) {
      case "read_file":
        return [definition, (input, ctx) => readFileTool(workspaceOf(ctx), input)];
      case "write_file":
        return [definition, (input, ctx) => writeFileTool(workspaceOf(ctx), input)];
      case "edit_file":
        return [definition, (input, ctx) => editFileTool(workspaceOf(ctx), input)];
      case "apply_patch":
        return [definition, (input, ctx) => applyPatchTool(workspaceOf(ctx), input)];
      case "list_directory":
        return [definition, (input, ctx) => listDirectoryTool(workspaceOf(ctx), input)];
      case "glob":
        return [definition, (input, ctx) => globTool(workspaceOf(ctx), input)];
      case "grep":
        return [definition, (input, ctx) => grepTool(workspaceOf(ctx), input)];
      case "run_command":
        return [definition, (input, ctx) => runCommandTool(workspaceOf(ctx), input, ctx)];
      case "background_tasks":
        return [definition, (input, ctx) => backgroundTasksTool(input, ctx)];
      case "todo":
        return [definition, (input) => todoTool(input)];
      case "ask_user":
        return [definition, (input, ctx) => askUserTool(input, ctx)];
      case "git_inspect":
        return [definition, (input, ctx) => gitInspectTool(workspaceOf(ctx), input, ctx)];
      default:
        throw new Error(`no workspace handler registered for ${definition.name}`);
    }
  });
  registry.registerAll(entries);
  return registry;
}
