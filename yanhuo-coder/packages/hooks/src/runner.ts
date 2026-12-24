import fs from "node:fs";
import path from "node:path";
import { hookMatcherMatches } from "./matcher";
import { parseHookStdout } from "./output";
import { runShellCommand } from "./shell";
import {
  HOOK_EVENT_NAMES,
  type HookCommandConfig,
  type HookDecision,
  type HookEventMap,
  type HookEventName,
  type HookExecutionResult,
  type HookInvocation,
  type HookRunOptions,
  type HookRunSummary,
  type HookRunnerOptions,
  type HookSource,
  type HookStdinPayload,
  type HooksConfig,
} from "./types";

interface PreparedHook {
  source: HookSource;
  index: number;
  command: string;
  matcher?: string | string[];
  timeoutMs: number;
  cwd?: string;
  env?: Record<string, string>;
  shell?: string;
}

interface NormalizedHook {
  hook?: PreparedHook;
  error?: string;
  command: string;
  source: HookSource;
  index: number;
}

const TOOL_HOOK_EVENTS = new Set<HookEventName>(["PreToolUse", "PostToolUse", "PermissionRequest"]);
const FAIL_CLOSED_EVENTS = new Set<HookEventName>(["PreToolUse", "PermissionRequest"]);
const DECISION_EVENTS = new Set<HookEventName>(["UserPromptSubmit", "PreToolUse", "PermissionRequest", "Stop"]);
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 120_000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function tail(value: string, maxChars = 4096): string {
  return value.length <= maxChars ? value : value.slice(value.length - maxChars);
}

function canonicalPath(value: string): string {
  const resolved = path.resolve(value);
  let real = resolved;
  try {
    const native = fs.realpathSync.native as ((target: string) => string) | undefined;
    real = native ? native(resolved) : fs.realpathSync(resolved);
  } catch {
    try {
      real = fs.realpathSync(resolved);
    } catch {
      real = resolved;
    }
  }
  return process.platform === "win32" ? real.toLowerCase() : real;
}

function canonicalPathWithin(root: string, target: string): boolean {
  if (root === target) return true;
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return target.startsWith(prefix);
}

function filteredProcessEnvironment(): Record<string, string> {
  const output: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") output[key] = value;
  }
  return output;
}

function clampTimeout(value: unknown, fallback: number, maximum: number): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return fallback;
  return Math.max(100, Math.min(maximum, Math.floor(numeric)));
}

function rawEntries(map: HookEventMap | undefined, event: HookEventName): unknown[] {
  const value = map?.[event];
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function normalizeHook(raw: unknown, source: HookSource, index: number, defaultTimeoutMs: number, maxTimeoutMs: number): NormalizedHook {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { source, index, command: "[invalid hook entry]", error: "hook entry is not an object" };
  }
  const candidate = raw as HookCommandConfig;
  const command = typeof candidate.command === "string" ? candidate.command.trim() : "";
  if (!command) return { source, index, command: "[invalid hook entry]", error: "hook command is empty or missing" };
  if (candidate.matcher !== undefined) {
    const valid = typeof candidate.matcher === "string" || (Array.isArray(candidate.matcher) && candidate.matcher.every((item) => typeof item === "string"));
    if (!valid) return { source, index, command, error: "hook matcher must be a string or string array" };
  }
  if (candidate.cwd !== undefined && (typeof candidate.cwd !== "string" || !candidate.cwd.trim())) {
    return { source, index, command, error: "hook cwd must be a non-empty string" };
  }
  if (candidate.shell !== undefined && (typeof candidate.shell !== "string" || !candidate.shell.trim())) {
    return { source, index, command, error: "hook shell must be a non-empty string" };
  }
  if (candidate.env !== undefined) {
    if (!candidate.env || typeof candidate.env !== "object" || Array.isArray(candidate.env)) {
      return { source, index, command, error: "hook env must be an object" };
    }
    if (Object.values(candidate.env).some((value) => typeof value !== "string")) {
      return { source, index, command, error: "hook env values must be strings" };
    }
  }

  const hook: PreparedHook = {
    source,
    index,
    command,
    timeoutMs: clampTimeout(candidate.timeoutMs, defaultTimeoutMs, maxTimeoutMs),
    ...(candidate.matcher !== undefined ? { matcher: Array.isArray(candidate.matcher) ? [...candidate.matcher] : candidate.matcher } : {}),
    ...(candidate.cwd !== undefined ? { cwd: candidate.cwd } : {}),
    ...(candidate.env !== undefined ? { env: { ...candidate.env } } : {}),
    ...(candidate.shell !== undefined ? { shell: candidate.shell } : {}),
  };
  return { source, index, command, hook };
}

function invalidConfigResult(event: HookEventName, normalized: NormalizedHook, started: number): HookExecutionResult {
  return {
    source: normalized.source,
    event,
    command: normalized.command,
    status: "invalid_config",
    durationMs: Date.now() - started,
    ...(normalized.error ? { error: normalized.error, reason: normalized.error } : {}),
  };
}

function isFailure(result: HookExecutionResult): boolean {
  return result.status !== "success";
}

function decisionRank(decision: HookDecision): number {
  if (decision === "deny") return 3;
  if (decision === "ask") return 2;
  return 1;
}

function aggregateDecision(event: HookEventName, results: HookExecutionResult[]): Pick<HookRunSummary, "decision" | "reason"> {
  if (!DECISION_EVENTS.has(event)) return {};
  const decided = results
    .filter((result) => result.decision)
    .sort((a, b) => decisionRank(b.decision ?? "allow") - decisionRank(a.decision ?? "allow"));
  const strongest = decided[0];
  if (strongest?.decision === "deny") {
    return { decision: "deny", ...(strongest.reason ? { reason: strongest.reason } : {}) };
  }

  if (FAIL_CLOSED_EVENTS.has(event)) {
    const failure = results.find(isFailure);
    if (failure) {
      const reason = failure.reason || failure.error || `${failure.source} hook ${failure.status}`;
      return { decision: "deny", reason: `hook enforcement failed closed: ${reason}` };
    }
  }

  if (!strongest?.decision) return {};
  return { decision: strongest.decision, ...(strongest.reason ? { reason: strongest.reason } : {}) };
}

function payloadFor(event: HookEventName, invocation: HookInvocation, cwd: string, homeDir?: string): HookStdinPayload {
  return {
    version: 1,
    event,
    hookEventName: event,
    cwd,
    timestamp: new Date().toISOString(),
    ...(homeDir ? { homeDir } : {}),
    ...(invocation.sessionId !== undefined ? { sessionId: invocation.sessionId } : {}),
    ...(invocation.turnId !== undefined ? { turnId: invocation.turnId } : {}),
    ...(invocation.prompt !== undefined ? { prompt: invocation.prompt } : {}),
    ...(invocation.toolName !== undefined ? { toolName: invocation.toolName } : {}),
    ...(invocation.toolInput !== undefined ? { toolInput: invocation.toolInput } : {}),
    ...(invocation.toolOutput !== undefined ? { toolOutput: invocation.toolOutput } : {}),
    ...(invocation.toolError !== undefined ? { toolError: invocation.toolError } : {}),
    ...(invocation.permissionKind !== undefined ? { permissionKind: invocation.permissionKind } : {}),
    ...(invocation.permissionTitle !== undefined ? { permissionTitle: invocation.permissionTitle } : {}),
    ...(invocation.reason !== undefined ? { reason: invocation.reason } : {}),
    ...(invocation.stopReason !== undefined ? { stopReason: invocation.stopReason } : {}),
    ...(invocation.metadata !== undefined ? { metadata: invocation.metadata } : {}),
  };
}

export class HookRunner {
  private readonly config: HooksConfig;
  private readonly cwd: string;
  private readonly homeDir?: string;
  private readonly defaultTimeoutMs: number;
  private readonly maxTimeoutMs: number;
  private readonly environment: Record<string, string>;

  constructor(config: HooksConfig = {}, options: HookRunnerOptions) {
    this.config = config && typeof config === "object" ? config : {};
    this.cwd = path.resolve(options.cwd);
    if (options.homeDir) this.homeDir = path.resolve(options.homeDir);
    this.maxTimeoutMs = clampTimeout(options.maxTimeoutMs, MAX_TIMEOUT_MS, 10 * 60_000);
    this.defaultTimeoutMs = clampTimeout(options.defaultTimeoutMs, DEFAULT_TIMEOUT_MS, this.maxTimeoutMs);
    this.environment = { ...filteredProcessEnvironment(), ...(options.environment ?? {}) };
  }

  isProjectTrusted(cwd = this.cwd): boolean {
    const target = canonicalPath(cwd);
    for (const entry of this.config.trustedProjects ?? []) {
      const trustedPath = typeof entry === "string" ? entry : entry?.path;
      const allowed = typeof entry === "string" ? true : entry?.allowHooks !== false;
      if (!allowed || typeof trustedPath !== "string" || !trustedPath.trim()) continue;
      if (canonicalPathWithin(canonicalPath(trustedPath), target)) return true;
    }
    return false;
  }

  async run(event: HookEventName, invocation: HookInvocation = {}, options: HookRunOptions = {}): Promise<HookRunSummary> {
    if (!HOOK_EVENT_NAMES.includes(event)) throw new Error(`unknown hook event: ${event}`);
    const invocationCwd = path.resolve(invocation.cwd ?? this.cwd);
    const trusted = this.isProjectTrusted(invocationCwd);
    const userRaws = rawEntries(this.config.userHooks, event).map((raw, index) => ({ raw, source: "user" as const, index }));
    const projectRaws = rawEntries(this.config.projectHooks, event).map((raw, index) => ({ raw, source: "project" as const, index }));
    const selected = [...userRaws, ...(trusted ? projectRaws : [])];
    const skippedUntrustedProjectHooks = trusted ? 0 : projectRaws.length;
    const results: HookExecutionResult[] = [];
    let hooksExecuted = 0;

    for (const item of selected) {
      if (options.signal?.aborted) break;
      const started = Date.now();
      const normalized = normalizeHook(item.raw, item.source, item.index, this.defaultTimeoutMs, this.maxTimeoutMs);
      if (!normalized.hook) {
        results.push(invalidConfigResult(event, normalized, started));
        continue;
      }
      const hook = normalized.hook;
      if (TOOL_HOOK_EVENTS.has(event) && !hookMatcherMatches(hook.matcher, invocation.toolName)) continue;

      const payload = payloadFor(event, invocation, invocationCwd, this.homeDir);
      const hookCwd = hook.cwd ? path.resolve(invocationCwd, hook.cwd) : invocationCwd;
      const execution = await runShellCommand({
        command: hook.command,
        cwd: hookCwd,
        env: { ...this.environment, ...(hook.env ?? {}) },
        input: `${JSON.stringify(payload)}\n`,
        timeoutMs: hook.timeoutMs,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(hook.shell ? { shell: hook.shell } : {}),
      });
      hooksExecuted++;
      const parsed = parseHookStdout(execution.stdout);
      const status = execution.status === "success" && parsed.invalidReason ? "invalid_output" : execution.status;
      const error = execution.error ?? parsed.invalidReason;
      results.push({
        source: hook.source,
        event,
        command: hook.command,
        status,
        ...(parsed.decision ? { decision: parsed.decision } : {}),
        ...(parsed.reason ? { reason: parsed.reason } : error ? { reason: error } : {}),
        exitCode: execution.exitCode,
        signal: execution.signal,
        durationMs: execution.durationMs,
        ...(execution.stdout ? { stdoutTail: tail(execution.stdout) } : {}),
        ...(execution.stderr ? { stderrTail: tail(execution.stderr) } : {}),
        ...(error ? { error } : {}),
        ...(parsed.output ? { output: parsed.output } : {}),
      });
    }

    const aggregate = aggregateDecision(event, results);
    return {
      event,
      ...aggregate,
      hooksExecuted,
      skippedUntrustedProjectHooks,
      failed: results.some(isFailure),
      results,
    };
  }

  sessionStart(invocation: HookInvocation = {}, options: HookRunOptions = {}): Promise<HookRunSummary> {
    return this.run("SessionStart", invocation, options);
  }

  userPromptSubmit(prompt: string, invocation: Omit<HookInvocation, "prompt"> = {}, options: HookRunOptions = {}): Promise<HookRunSummary> {
    return this.run("UserPromptSubmit", { ...invocation, prompt }, options);
  }

  preToolUse(toolName: string, toolInput: unknown, invocation: Omit<HookInvocation, "toolName" | "toolInput"> = {}, options: HookRunOptions = {}): Promise<HookRunSummary> {
    return this.run("PreToolUse", { ...invocation, toolName, toolInput }, options);
  }

  postToolUse(toolName: string, toolInput: unknown, toolOutput: unknown, invocation: Omit<HookInvocation, "toolName" | "toolInput" | "toolOutput"> = {}, options: HookRunOptions = {}): Promise<HookRunSummary> {
    return this.run("PostToolUse", { ...invocation, toolName, toolInput, toolOutput }, options);
  }

  permissionRequest(toolName: string, toolInput: unknown, invocation: Omit<HookInvocation, "toolName" | "toolInput"> = {}, options: HookRunOptions = {}): Promise<HookRunSummary> {
    return this.run("PermissionRequest", { ...invocation, toolName, toolInput }, options);
  }

  stop(stopReason: string, invocation: Omit<HookInvocation, "stopReason"> = {}, options: HookRunOptions = {}): Promise<HookRunSummary> {
    return this.run("Stop", { ...invocation, stopReason }, options);
  }

  sessionEnd(invocation: HookInvocation = {}, options: HookRunOptions = {}): Promise<HookRunSummary> {
    return this.run("SessionEnd", invocation, options);
  }
}

export function hookRunnerError(error: unknown): string {
  return errorMessage(error);
}
