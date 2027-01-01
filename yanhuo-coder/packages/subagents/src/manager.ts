import path from "node:path";
import {
  errorMessage,
  nowIso,
  pathsEqual,
  realpathSafe,
  truncate,
  type AgentEvent,
  type ConversationMessage,
  type SessionRecord,
} from "../../shared/src/index";
import type { AgentCore } from "../../core/src/index";
import type { SessionStore } from "../../sessions/src/index";
import { DEFAULT_SUBAGENT_ROLES, KNOWN_SUBAGENT_TOOL_NAMES } from "./roles";
import {
  SubagentFileWriteCoordinator,
  type FileWriteConflict,
} from "./write-coordinator";
import type {
  SubagentHandle,
  SubagentRole,
  SubagentRunSnapshot,
  SubagentRunState,
  SubagentTerminationReason,
  SubagentWriteConflictPolicy,
  SubagentsConfig,
} from "./types";

const DEFAULT_MAX_CONCURRENT = 3;
const DEFAULT_MAX_DEPTH = 1;
const DEFAULT_TOKEN_BUDGET = 200_000;
const DEFAULT_MAX_RESULT_CHARS = 4_000;
const DEFAULT_MAX_TASK_CHARS = 16_000;
const DEFAULT_MAX_READ_CHARS = 8_000;
const DEFAULT_MAX_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_COMPLETED_HISTORY = 50;
const DEFAULT_MAX_QUEUED = 32;
const DEFAULT_MAX_CHILDREN_PER_PARENT = 12;
const MAX_TRANSCRIPT_MESSAGES = 6;
const MAX_TRANSCRIPT_ENTRY_CHARS = 500;
const MAX_CONFLICTS_PER_RUN = 20;
const MAX_ERROR_CHARS = 1000;
const CANCELLATION_DRAIN_MS = 1000;

/** Best-effort marker used to make hidden/disallowed built-in tool input fail schema validation. */
export const SUBAGENT_TOOL_POLICY_INPUT_MARKER = "__subagent_tool_policy_violation";

const TOOL_ALIASES: Record<string, string> = {
  list_dir: "list_directory",
  glob_files: "glob",
  grep_files: "grep",
  todo_write: "todo",
};

function canonicalSubagentToolName(name: string): string {
  return TOOL_ALIASES[name] ?? name;
}

function normalizeAllowedTools(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => canonicalSubagentToolName(value.trim())).filter(Boolean))];
}

type TerminalRunState = Exclude<SubagentRunState, "queued" | "running">;

interface QueueWaiter {
  signal: AbortSignal;
  resolve: () => void;
  reject: (error: unknown) => void;
  onAbort: () => void;
}

interface SubagentRunRecord {
  sessionId: string;
  parentSessionId: string;
  parentToolCallId: string;
  turnId: string;
  roleId: string;
  roleName: string;
  title: string;
  model: string;
  cwd: string;
  depth: number;
  state: SubagentRunState;
  background: boolean;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
  terminationReason?: SubagentTerminationReason;
  timeoutMs: number;
  maxSteps: number;
  tokenBudget?: number;
  maxResultChars: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  steps: number;
  resultText: string;
  resultChars: number;
  resultTruncated: boolean;
  cancellationRequested: boolean;
  timedOut: boolean;
  tokenBudgetExceeded: boolean;
  stepBudgetExceeded: boolean;
  writeConflictTermination: boolean;
  writeLockPaths: string[];
  writeConflicts: FileWriteConflict[];
  disabledTools: string[];
  allowedTools: string[];
  toolAllowlistActive: boolean;
  cancellation: AbortController;
  promise: Promise<string>;
  cancel: (reason?: string) => boolean;
}

export interface SubagentDelegateInput {
  parent: SessionRecord;
  task: string;
  role?: string;
  title?: string;
  model?: string;
  background?: boolean;
  toolCallId: string;
  turnId: string;
  signal: AbortSignal;
  /** Optional additional caps. They can only tighten role/parent budgets, never raise them. */
  maxSteps?: number;
  tokenBudget?: number;
  timeoutMs?: number;
}

function finalAssistantText(messages: ConversationMessage[]): string {
  const found = [...messages].reverse().find((message) => message.role === "assistant" && message.content.trim());
  return found?.role === "assistant" ? found.content : "";
}

function positiveInteger(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const integer = Math.floor(value);
  return integer > 0 ? integer : null;
}

function nonNegativeInteger(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const integer = Math.floor(value);
  return integer >= 0 ? integer : null;
}

function clampInteger(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function minPositive(values: Array<number | null | undefined>): number | null {
  const valid = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0);
  return valid.length ? Math.floor(Math.min(...valid)) : null;
}

function totalTokensOf(record: SessionRecord): number {
  return record.usage.totalTokens ?? record.usage.inputTokens + record.usage.outputTokens;
}

function errorText(value: unknown, fallback: string): string {
  const message = errorMessage(value).trim();
  return message || fallback;
}

function formatDurationMs(timeoutMs: number): string {
  if (timeoutMs < 1000) return `${timeoutMs}ms`;
  return `${Math.floor(timeoutMs / 1000)}s`;
}

async function settleWithin(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      promise.then(() => undefined, () => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        if (timer.unref) timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isTerminalState(state: SubagentRunState): boolean {
  return state !== "queued" && state !== "running";
}

export class SubagentManager {
  private readonly coreFor: () => AgentCore;
  private readonly store: SessionStore;
  private readonly config: SubagentsConfig;
  private readonly maxConcurrent: number;
  private readonly maxDepth: number;
  private readonly defaultTokenBudget: number;
  private readonly maxResultChars: number;
  private readonly maxTaskChars: number;
  private readonly maxReadChars: number;
  private readonly maxTimeoutMs: number;
  private readonly writeConflictPolicy: SubagentWriteConflictPolicy;
  private readonly completedRunHistoryLimit: number;
  private readonly maxQueued: number;
  private readonly maxChildrenPerParent: number;
  private readonly runs = new Map<string, SubagentRunRecord>();
  private readonly childCounts = new Map<string, number>();
  private readonly writeLocks = new SubagentFileWriteCoordinator();
  private runningCount = 0;
  private readonly queue: QueueWaiter[] = [];

  constructor(args: {
    coreFor: () => AgentCore;
    store: SessionStore;
    config?: Partial<SubagentsConfig>;
    maxConcurrent?: number;
    maxDepth?: number;
    writeConflictPolicy?: SubagentWriteConflictPolicy;
  }) {
    this.coreFor = args.coreFor;
    this.store = args.store;
    this.maxConcurrent = clampInteger(args.maxConcurrent ?? DEFAULT_MAX_CONCURRENT, 1, 32);
    this.config = {
      enabled: args.config?.enabled ?? true,
      ...(args.config?.fallbackModel ? { fallbackModel: args.config.fallbackModel } : {}),
      roles: args.config?.roles?.length ? args.config.roles : DEFAULT_SUBAGENT_ROLES,
      ...(args.config?.maxDepth !== undefined ? { maxDepth: args.config.maxDepth } : {}),
      ...(args.config?.defaultTimeoutMs !== undefined ? { defaultTimeoutMs: args.config.defaultTimeoutMs } : {}),
      ...(args.config?.maxTimeoutMs !== undefined ? { maxTimeoutMs: args.config.maxTimeoutMs } : {}),
      ...(args.config?.defaultTokenBudget !== undefined ? { defaultTokenBudget: args.config.defaultTokenBudget } : {}),
      ...(args.config?.maxResultChars !== undefined ? { maxResultChars: args.config.maxResultChars } : {}),
      ...(args.config?.maxTaskChars !== undefined ? { maxTaskChars: args.config.maxTaskChars } : {}),
      ...(args.config?.maxReadChars !== undefined ? { maxReadChars: args.config.maxReadChars } : {}),
      ...(args.config?.writeConflictPolicy ? { writeConflictPolicy: args.config.writeConflictPolicy } : {}),
      ...(args.config?.maxQueued !== undefined ? { maxQueued: args.config.maxQueued } : {}),
      ...(args.config?.maxChildrenPerParent !== undefined ? { maxChildrenPerParent: args.config.maxChildrenPerParent } : {}),
      ...(args.config?.completedRunHistoryLimit !== undefined ? { completedRunHistoryLimit: args.config.completedRunHistoryLimit } : {}),
    };
    const roleIds = new Set<string>();
    for (const role of this.config.roles) {
      if (typeof role.id !== "string" || !role.id.trim()) throw new Error("subagent role id must not be empty");
      if (roleIds.has(role.id)) throw new Error(`duplicate subagent role id: ${role.id}`);
      roleIds.add(role.id);
    }
    this.maxDepth = clampInteger(args.maxDepth ?? args.config?.maxDepth ?? DEFAULT_MAX_DEPTH, 0, 8);
    this.defaultTokenBudget = clampInteger(args.config?.defaultTokenBudget ?? DEFAULT_TOKEN_BUDGET, 1_000, 2_000_000);
    this.maxResultChars = clampInteger(args.config?.maxResultChars ?? DEFAULT_MAX_RESULT_CHARS, 200, 32_000);
    this.maxTaskChars = clampInteger(args.config?.maxTaskChars ?? DEFAULT_MAX_TASK_CHARS, 1_000, 128_000);
    this.maxReadChars = clampInteger(args.config?.maxReadChars ?? DEFAULT_MAX_READ_CHARS, 1_000, 32_000);
    this.maxTimeoutMs = clampInteger(args.config?.maxTimeoutMs ?? DEFAULT_MAX_TIMEOUT_MS, 1_000, 2 * 60 * 60_000);
    this.writeConflictPolicy = args.writeConflictPolicy ?? args.config?.writeConflictPolicy ?? "cancel";
    this.maxQueued = clampInteger(args.config?.maxQueued ?? DEFAULT_MAX_QUEUED, 0, 256);
    this.maxChildrenPerParent = clampInteger(args.config?.maxChildrenPerParent ?? DEFAULT_MAX_CHILDREN_PER_PARENT, 1, 128);
    this.completedRunHistoryLimit = clampInteger(args.config?.completedRunHistoryLimit ?? DEFAULT_COMPLETED_HISTORY, 0, 500);
  }

  roles(): SubagentRole[] {
    return this.config.roles
      .filter((role) => role.enabled !== false)
      .map((role) => this.normalizeRole(role));
  }

  catalog(): string {
    const core = this.coreFor();
    const snapshots = this.listRuns().slice(-30);
    const writeLocks = this.writeLocks.snapshot();
    return this.serializeBounded({
      roles: this.roles().map((role) => ({
        id: role.id,
        name: role.name,
        description: role.description,
        toolPolicy: role.toolPolicy,
        defaultModel: role.defaultModel || this.config.fallbackModel || null,
        reasoningEffort: role.reasoningEffort,
        maxSteps: role.maxSteps,
        timeoutMs: role.timeoutMs ?? null,
        tokenBudget: role.tokenBudget ?? this.defaultTokenBudget,
        allowedTools: [...role.allowedTools],
        deniedTools: [...(role.deniedTools ?? [])],
        allowDelegation: role.allowDelegation !== false,
      })),
      limits: {
        maxConcurrent: this.maxConcurrent,
        maxDepth: this.maxDepth,
        defaultTokenBudget: this.defaultTokenBudget,
        maxResultChars: this.maxResultChars,
        maxReadChars: this.maxReadChars,
        maxTaskChars: this.maxTaskChars,
        maxTimeoutMs: this.maxTimeoutMs,
        maxQueued: this.maxQueued,
        maxChildrenPerParent: this.maxChildrenPerParent,
        completedRunHistoryLimit: this.completedRunHistoryLimit,
        writeConflictPolicy: this.writeConflictPolicy,
      },
      running: snapshots.filter((run) => run.state === "running").map((run) => run.sessionId),
      queued: snapshots.filter((run) => run.state === "queued").map((run) => run.sessionId),
      runningCount: this.runningCount,
      queueLength: this.queue.length,
      runs: snapshots,
      writeLocks: writeLocks.slice(0, 200),
      writeLocksTruncated: writeLocks.length > 200,
      sessionCount: core.listSessions().length,
    });
  }

  listRuns(): SubagentRunSnapshot[] {
    return [...this.runs.values()]
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((run) => this.snapshotRun(run));
  }

  getHandle(sessionId: string): SubagentHandle | null {
    const run = this.runs.get(sessionId);
    if (!run) return null;
    return {
      sessionId: run.sessionId,
      parentSessionId: run.parentSessionId,
      roleId: run.roleId,
      get state() {
        return run.state;
      },
      done: run.promise,
      cancel: () => this.cancel(sessionId),
      snapshot: () => this.snapshotRun(run),
    };
  }

  fileWriteLocks() {
    return this.writeLocks.snapshot();
  }

  fileWriteConflicts() {
    return this.writeLocks.conflicts();
  }

  private normalizeRole(role: SubagentRole): SubagentRole {
    const normalized: SubagentRole = {
      ...role,
      allowedTools: normalizeAllowedTools(Array.isArray(role.allowedTools) ? role.allowedTools : []),
      ...(role.deniedTools ? { deniedTools: normalizeAllowedTools(role.deniedTools) } : {}),
      maxSteps: clampInteger(positiveInteger(role.maxSteps) ?? 20, 1, 500),
      systemPrompt: truncate(typeof role.systemPrompt === "string" ? role.systemPrompt : "", 20_000),
    };
    if (role.timeoutMs !== undefined) normalized.timeoutMs = clampInteger(role.timeoutMs, 1, 2 * 60 * 60_000);
    if (role.tokenBudget !== undefined) normalized.tokenBudget = clampInteger(role.tokenBudget, 1, 2_000_000);
    if (role.maxResultChars !== undefined) normalized.maxResultChars = clampInteger(role.maxResultChars, 200, 32_000);
    return normalized;
  }

  private resolveRole(id?: string): SubagentRole {
    if (!this.config.enabled) throw new Error("subagents are disabled");
    const requested = id?.trim() || "explore";
    const role = this.config.roles.find((entry) => entry.id === requested && entry.enabled !== false);
    if (!role) throw new Error(`unknown or disabled subagent role: ${requested}`);
    return this.normalizeRole(role);
  }

  private acquireSlot(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(signal.reason ?? new Error("cancelled"));
    if (this.runningCount < this.maxConcurrent) {
      this.runningCount += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: QueueWaiter = {
        signal,
        resolve,
        reject,
        onAbort: () => undefined,
      };
      waiter.onAbort = () => {
        const index = this.queue.indexOf(waiter);
        if (index >= 0) this.queue.splice(index, 1);
        signal.removeEventListener("abort", waiter.onAbort);
        reject(signal.reason ?? new Error("cancelled"));
      };
      this.queue.push(waiter);
      signal.addEventListener("abort", waiter.onAbort, { once: true });
    });
  }

  private releaseSlot(): void {
    while (this.queue.length) {
      const waiter = this.queue.shift()!;
      waiter.signal.removeEventListener("abort", waiter.onAbort);
      if (waiter.signal.aborted) {
        waiter.reject(waiter.signal.reason ?? new Error("cancelled"));
        continue;
      }
      // Ownership of the slot is transferred directly; runningCount intentionally stays unchanged.
      waiter.resolve();
      return;
    }
    this.runningCount = Math.max(0, this.runningCount - 1);
  }

  private metadataDepth(parent: SessionRecord): number {
    const explicit = nonNegativeInteger(parent.metadata?.subagentDepth);
    if (explicit !== null) return Math.min(explicit, 1000);
    return parent.parentSessionId ? 1 : 0;
  }

  private inheritedDisabledTools(parent: SessionRecord): Set<string> {
    const disabled = new Set<string>();
    const raw = parent.metadata?.disabledTools;
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item === "string" && item.trim()) disabled.add(canonicalSubagentToolName(item));
      }
    }
    return disabled;
  }

  private inheritedAllowedTools(parent: SessionRecord): string[] | null {
    if (parent.metadata?.subagentToolAllowlistActive !== true) return null;
    const raw = parent.metadata?.subagentAllowedTools;
    if (!Array.isArray(raw)) return [];
    return normalizeAllowedTools(raw.filter((item): item is string => typeof item === "string"));
  }

  private effectiveAllowedTools(role: SubagentRole, parent: SessionRecord): string[] | null {
    const inherited = this.inheritedAllowedTools(parent);
    const roleAllowed = role.allowedTools.length ? normalizeAllowedTools(role.allowedTools) : null;
    if (inherited && roleAllowed) {
      const roleSet = new Set(roleAllowed);
      return inherited.filter((name) => roleSet.has(name));
    }
    return inherited ?? roleAllowed;
  }

  private disabledToolsFor(
    role: SubagentRole,
    parent: SessionRecord,
    depth: number,
    allowedTools: string[] | null,
  ): string[] {
    const disabled = this.inheritedDisabledTools(parent);
    if (role.toolPolicy === "read_only") {
      for (const name of ["write_file", "edit_file", "apply_patch", "run_command", "background_tasks"]) disabled.add(name);
    }
    if (allowedTools) {
      const allowed = new Set(allowedTools);
      for (const name of KNOWN_SUBAGENT_TOOL_NAMES) {
        if (!allowed.has(name)) disabled.add(name);
      }
    }
    for (const name of role.deniedTools ?? []) disabled.add(canonicalSubagentToolName(name));

    const mayDelegate = depth < this.maxDepth
      && role.allowDelegation !== false
      && !disabled.has("delegate_subagent");
    if (!mayDelegate) {
      disabled.add("delegate_subagent");
      disabled.add("read_subagent");
    }
    return [...disabled].sort();
  }

  private positiveMetadataNumber(parent: SessionRecord, key: string): number | null {
    return positiveInteger(parent.metadata?.[key]);
  }

  private snapshotRun(run: SubagentRunRecord): SubagentRunSnapshot {
    const startedMs = run.startedAt ? Date.parse(run.startedAt) : NaN;
    const endMs = run.finishedAt ? Date.parse(run.finishedAt) : Date.now();
    const durationMs = Number.isFinite(startedMs) ? Math.max(0, endMs - startedMs) : null;
    return {
      sessionId: run.sessionId,
      parentSessionId: run.parentSessionId,
      roleId: run.roleId,
      title: truncate(run.title, 200),
      model: truncate(run.model, 200),
      cwd: run.cwd,
      depth: run.depth,
      state: run.state,
      background: run.background,
      createdAt: run.createdAt,
      ...(run.startedAt ? { startedAt: run.startedAt } : {}),
      ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
      ...(durationMs !== null ? { durationMs } : {}),
      ...(run.error ? { error: truncate(run.error, 500) } : {}),
      ...(run.terminationReason ? { terminationReason: run.terminationReason } : {}),
      timeoutMs: run.timeoutMs,
      maxSteps: run.maxSteps,
      ...(run.tokenBudget !== undefined ? { tokenBudget: run.tokenBudget } : {}),
      inputTokens: run.inputTokens,
      outputTokens: run.outputTokens,
      totalTokens: run.totalTokens,
      steps: run.steps,
      resultChars: run.resultChars,
      resultTruncated: run.resultTruncated,
      writeLockPaths: [...run.writeLockPaths],
      writeConflicts: run.writeConflicts.map((conflict) => ({ ...conflict })),
    };
  }

  private emitRunUpdate(run: SubagentRunRecord, state: "running" | "idle" | "failed" | "cancelled"): void {
    this.coreFor().emitRuntimeEvent({
      type: "subagent.updated",
      sessionId: run.parentSessionId,
      subagentSessionId: run.sessionId,
      parentToolCallId: run.parentToolCallId,
      state,
      title: run.title,
      model: run.model,
      ...(run.error ? { error: truncate(run.error, 500) } : {}),
      at: nowIso(),
    });
  }

  beforeToolExecution(input: {
    session: SessionRecord;
    turnId: string;
    toolCallId: string;
    toolName: string;
    input: Record<string, unknown>;
  }): { allowed: true } | { allowed: false; reason: string } {
    const run = this.runs.get(input.session.id);
    if (!run) return { allowed: true };
    const canonicalToolName = canonicalSubagentToolName(input.toolName);
    const outsideAllowlist = run.toolAllowlistActive && !run.allowedTools.includes(canonicalToolName);
    if (run.disabledTools.includes(canonicalToolName) || outsideAllowlist) {
      const message = `tool ${input.toolName} is disabled for subagent role ${run.roleId}`;
      if (!run.terminationReason) {
        run.terminationReason = "policy_violation";
        this.cancelRunTree(run.sessionId, "parent_cancelled", new Error(message));
      }
      return { allowed: false, reason: message };
    }
    const outcome = this.writeLocks.acquireForTool({
      cwd: run.cwd,
      toolName: input.toolName,
      toolInput: input.input,
      ownerSessionId: run.sessionId,
      ownerTitle: run.title,
    });
    if (!outcome.paths.length) return { allowed: true };
    if (outcome.acquired.length) run.writeLockPaths = this.writeLocks.lockPathsForOwner(run.sessionId);
    if (!outcome.conflicts.length) return { allowed: true };
    for (const conflict of outcome.conflicts) {
      if (run.writeConflicts.length < MAX_CONFLICTS_PER_RUN) run.writeConflicts.push({ ...conflict });
    }
    if (this.writeConflictPolicy === "cancel") {
      const first = outcome.conflicts[0]!;
      const message = `write conflict on ${first.path}: already owned by subagent ${first.ownerSessionId}`;
      if (!run.writeConflictTermination) {
        run.writeConflictTermination = true;
        run.terminationReason = "write_conflict";
        this.cancelRunTree(run.sessionId, "parent_cancelled", new Error(message));
      }
      return { allowed: false, reason: message };
    }
    return { allowed: true };
  }

  private observeRunEvent(run: SubagentRunRecord, event: AgentEvent): void {
    if (event.sessionId !== run.sessionId) return;
    if (event.type !== "usage.updated") return;
    run.inputTokens = event.usage.inputTokens;
    run.outputTokens = event.usage.outputTokens;
    run.totalTokens = event.usage.totalTokens ?? event.usage.inputTokens + event.usage.outputTokens;
    if (event.stepUsage) run.steps += 1;
    if (run.tokenBudget !== undefined && run.totalTokens > run.tokenBudget && !run.tokenBudgetExceeded) {
      run.tokenBudgetExceeded = true;
      run.terminationReason = "token_budget";
      const error = new Error(`subagent token budget exceeded (${run.totalTokens} > ${run.tokenBudget})`);
      this.cancelRunTree(run.sessionId, "parent_cancelled", error);
    }
    if (run.steps > run.maxSteps && !run.stepBudgetExceeded) {
      run.stepBudgetExceeded = true;
      run.terminationReason = "step_budget";
      const error = new Error(`subagent step budget exceeded (${run.steps} > ${run.maxSteps})`);
      this.cancelRunTree(run.sessionId, "parent_cancelled", error);
    }
  }

  private cancellationFailure(run: SubagentRunRecord, fallback = "subagent was cancelled"): Error {
    if (run.timedOut || run.terminationReason === "timeout") return new Error(`subagent timed out after ${formatDurationMs(run.timeoutMs)}`);
    if (run.tokenBudgetExceeded || run.terminationReason === "token_budget") {
      return new Error(`subagent token budget exceeded${run.tokenBudget !== undefined ? ` (${run.totalTokens} > ${run.tokenBudget})` : ""}`);
    }
    if (run.stepBudgetExceeded || run.terminationReason === "step_budget") return new Error(`subagent step budget exceeded (${run.steps} > ${run.maxSteps})`);
    if (run.writeConflictTermination || run.terminationReason === "write_conflict") {
      const first = run.writeConflicts[0];
      return new Error(first ? `write conflict on ${first.path}: already owned by subagent ${first.ownerSessionId}` : "write conflict with another subagent");
    }
    if (run.terminationReason === "policy_violation") return new Error(errorText(run.cancellation.signal.reason, "subagent attempted a tool disabled by its role"));
    return new Error(errorText(run.cancellation.signal.reason, fallback));
  }

  private terminalFailureState(run: SubagentRunRecord, parentSignal: AbortSignal): TerminalRunState {
    if (run.timedOut || run.tokenBudgetExceeded || run.stepBudgetExceeded || run.writeConflictTermination || run.terminationReason === "policy_violation") return "failed";
    if (run.cancellationRequested || run.cancellation.signal.aborted || parentSignal.aborted) return "cancelled";
    return "failed";
  }

  private updateFinalUsage(run: SubagentRunRecord, child: SessionRecord): void {
    run.inputTokens = child.usage.inputTokens;
    run.outputTokens = child.usage.outputTokens;
    run.totalTokens = totalTokensOf(child);
  }

  private markUnstartedTerminal(child: SessionRecord, state: TerminalRunState): void {
    if (state !== "cancelled" && state !== "failed") return;
    try {
      this.store.recordState(child, state);
    } catch {
      // Status persistence is best-effort for a child that never entered AgentCore.prompt.
    }
  }

  private recordTerminalMetadata(child: SessionRecord, run: SubagentRunRecord): void {
    try {
      this.store.updateSession(child, {
        metadata: {
          ...(child.metadata ?? {}),
          subagentManagerState: run.state,
          subagentTerminationReason: run.terminationReason ?? null,
          subagentFinishedAt: run.finishedAt ?? nowIso(),
          ...(run.error ? { subagentManagerError: truncate(run.error, MAX_ERROR_CHARS) } : {}),
        },
      });
    } catch {
      // Terminal metadata is an observability aid; never let it change execution outcome.
    }
  }

  private completionText(run: SubagentRunRecord, warning?: string): string {
    const tokenSummary = `${run.totalTokens} token${run.totalTokens === 1 ? "" : "s"}`;
    const stepSummary = `${run.steps} step${run.steps === 1 ? "" : "s"}`;
    const lines = [
      `subagent_handle=${run.sessionId}`,
      `subagent ${run.sessionId} (${run.roleName}, ${run.model}) completed in ${stepSummary}, ${tokenSummary}:`,
      run.resultText,
    ];
    if (run.resultTruncated) {
      lines.push(`[subagent output truncated from ${run.resultChars} chars to ${run.maxResultChars} chars; use read_subagent for bounded status]`);
    }
    if (warning) lines.push(`[warning: ${warning}]`);
    return lines.filter(Boolean).join("\n");
  }

  private pruneCompletedRuns(): void {
    if (this.runs.size <= this.completedRunHistoryLimit) return;
    const terminal = [...this.runs.values()]
      .filter((run) => isTerminalState(run.state))
      .sort((a, b) => (a.finishedAt ?? a.createdAt).localeCompare(b.finishedAt ?? b.createdAt));
    let overflow = this.runs.size - this.completedRunHistoryLimit;
    for (const run of terminal) {
      if (overflow <= 0) break;
      this.runs.delete(run.sessionId);
      overflow -= 1;
    }
  }

  private cancelRunTree(rootSessionId: string, reason = "manual_cancel", cause?: unknown): boolean {
    let cancelled = false;
    const pending = [rootSessionId];
    const seen = new Set<string>();
    while (pending.length) {
      const sessionId = pending.shift()!;
      if (seen.has(sessionId)) continue;
      seen.add(sessionId);
      const run = this.runs.get(sessionId);
      if (!run) continue;
      if (!isTerminalState(run.state)) {
        const effectiveReason = sessionId === rootSessionId && reason !== "parent_cancelled" ? "manual_cancel" : "parent_cancelled";
        run.cancellationRequested = true;
        if (!run.terminationReason) run.terminationReason = effectiveReason;
        if (!run.cancellation.signal.aborted) {
          const fallback = effectiveReason === "parent_cancelled" ? "cancelled by parent" : "cancelled by user";
          run.cancellation.abort(sessionId === rootSessionId && cause !== undefined ? cause : new Error(fallback));
        }
        this.coreFor().cancel(run.sessionId);
        cancelled = true;
      }
      // Even a terminal parent may still have independently started background descendants;
      // explicit cancellation is a tree operation so those children are not orphaned.
      for (const child of this.runs.values()) {
        if (child.parentSessionId === sessionId) pending.push(child.sessionId);
      }
    }
    return cancelled;
  }

  async delegate(input: SubagentDelegateInput): Promise<string> {
    const role = this.resolveRole(input.role);
    const task = input.task.trim();
    if (!task) throw new Error("subagent task is required");
    if (task.length > this.maxTaskChars) throw new Error(`subagent task is too large (${task.length} > ${this.maxTaskChars} chars); delegate a bounded summary instead`);
    if (input.signal.aborted) throw new Error(errorText(input.signal.reason, "cancelled"));

    const depth = this.metadataDepth(input.parent) + 1;
    if (depth > this.maxDepth) {
      throw new Error(`subagent recursion depth ${depth} exceeds configured maximum depth ${this.maxDepth}`);
    }
    if (this.runningCount >= this.maxConcurrent && this.queue.length >= this.maxQueued) {
      throw new Error(`subagent queue is full (${this.queue.length} >= ${this.maxQueued}); cancel or wait for queued children before delegating more`);
    }
    const existingChildCount = this.childCounts.get(input.parent.id) ?? 0;
    if (existingChildCount >= this.maxChildrenPerParent) {
      throw new Error(`parent session ${input.parent.id} reached its subagent fan-out budget (${this.maxChildrenPerParent})`);
    }

    const core = this.coreFor();
    const allowedTools = this.effectiveAllowedTools(role, input.parent);
    const disabledTools = this.disabledToolsFor(role, input.parent, depth, allowedTools);
    const parentStepCap = this.positiveMetadataNumber(input.parent, "maxSteps");
    const inheritedTokenBudget = this.positiveMetadataNumber(input.parent, "subagentTokenBudget");
    const stepBudget = minPositive([role.maxSteps, parentStepCap, positiveInteger(input.maxSteps)]) ?? 20;
    const tokenBudget = minPositive([
      role.tokenBudget ?? this.defaultTokenBudget,
      inheritedTokenBudget,
      positiveInteger(input.tokenBudget),
    ]) ?? this.defaultTokenBudget;
    const fallbackTimeout = positiveInteger(this.config.defaultTimeoutMs) ?? Math.max(60_000, stepBudget * 45_000);
    const requestedTimeout = positiveInteger(role.timeoutMs) ?? fallbackTimeout;
    const timeoutMs = Math.min(
      this.maxTimeoutMs,
      minPositive([requestedTimeout, positiveInteger(input.timeoutMs)]) ?? requestedTimeout,
    );
    const maxResultChars = clampInteger(Math.min(role.maxResultChars ?? this.maxResultChars, this.maxResultChars), 200, 32_000);
    const childMode = role.toolPolicy === "read_only" ? "plan" : input.parent.mode;
    const model = input.model?.trim() || role.defaultModel || this.config.fallbackModel || input.parent.model;
    if (model.length > 300) throw new Error(`subagent model identifier is too long (${model.length} > 300 chars)`);
    const rootSessionId = typeof input.parent.metadata?.subagentRootSessionId === "string"
      ? input.parent.metadata.subagentRootSessionId
      : (input.parent.parentSessionId ? input.parent.parentSessionId : input.parent.id);

    const child = core.createSession({
      cwd: input.parent.cwd,
      title: input.title || task.replace(/\s+/g, " ").slice(0, 80),
      mode: childMode,
      model,
      effort: role.reasoningEffort,
      parentSessionId: input.parent.id,
      agentId: role.id,
      metadata: {
        roleId: role.id,
        roleName: role.name,
        disabledTools,
        maxSteps: stepBudget,
        subagent: true,
        subagentDepth: depth,
        subagentRootSessionId: rootSessionId,
        subagentTokenBudget: tokenBudget,
        subagentTimeoutMs: timeoutMs,
        subagentMaxResultChars: maxResultChars,
        subagentToolAllowlistActive: allowedTools !== null,
        subagentAllowedTools: allowedTools ?? [],
        toolPolicy: role.toolPolicy,
        permissionBoundary: {
          parentMode: input.parent.mode,
          childMode,
          neverExceedsParentMode: true,
          hiddenToolsAreNotHardEnforcement: true,
        },
      },
    });
    this.childCounts.set(input.parent.id, existingChildCount + 1);

    const cancellation = new AbortController();
    let resolvePromise!: (value: string) => void;
    let rejectPromise!: (error: Error) => void;
    const promise = new Promise<string>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });

    const cancelRun = (reason = "manual_cancel"): boolean => this.cancelRunTree(child.id, reason);

    const run: SubagentRunRecord = {
      sessionId: child.id,
      parentSessionId: input.parent.id,
      parentToolCallId: input.toolCallId,
      turnId: input.turnId,
      roleId: role.id,
      roleName: role.name,
      title: child.title,
      model,
      cwd: input.parent.cwd,
      depth,
      state: "queued",
      background: input.background === true,
      createdAt: nowIso(),
      timeoutMs,
      maxSteps: stepBudget,
      tokenBudget,
      maxResultChars,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      steps: 0,
      resultText: "",
      resultChars: 0,
      resultTruncated: false,
      cancellationRequested: false,
      timedOut: false,
      tokenBudgetExceeded: false,
      stepBudgetExceeded: false,
      writeConflictTermination: false,
      writeLockPaths: [],
      writeConflicts: [],
      disabledTools: [...disabledTools],
      allowedTools: allowedTools ? [...allowedTools] : [],
      toolAllowlistActive: allowedTools !== null,
      cancellation,
      promise,
      cancel: cancelRun,
    };

    const abortFromParent = () => {
      this.cancelRunTree(child.id, "parent_cancelled", input.signal.reason ?? new Error("cancelled by parent"));
    };
    input.signal.addEventListener("abort", abortFromParent, { once: true });
    this.runs.set(child.id, run);
    void promise.catch(() => undefined);

    const execute = async (): Promise<void> => {
      let slotAcquired = false;
      let promptStarted = false;
      let promptResultPromise: Promise<unknown> | undefined;
      let unsubscribe: (() => void) | undefined;
      let timer: NodeJS.Timeout | undefined;
      try {
        // The timeout covers the whole child lifecycle, including time spent waiting for
        // a concurrency slot. Otherwise a saturated queue could keep children alive forever.
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const message = `subagent timed out after ${formatDurationMs(timeoutMs)}`;
            run.timedOut = true;
            run.terminationReason = "timeout";
            this.cancelRunTree(child.id, "parent_cancelled", new Error(message));
            reject(new Error(message));
          }, timeoutMs);
          if (timer.unref) timer.unref();
        });
        void timeoutPromise.catch(() => undefined);

        await this.acquireSlot(cancellation.signal);
        slotAcquired = true;
        if (cancellation.signal.aborted) throw cancellation.signal.reason ?? new Error("cancelled");
        run.state = "running";
        run.startedAt = nowIso();
        this.emitRunUpdate(run, "running");
        unsubscribe = this.coreFor().onEvent((event) => this.observeRunEvent(run, event));

        const resultPromise = core.prompt(child.id, `${role.systemPrompt}\n\nTask:\n${task}`, { signal: cancellation.signal });
        promptResultPromise = resultPromise;
        promptStarted = true;

        let result;
        try {
          result = await Promise.race([resultPromise, timeoutPromise]);
        } finally {
          if (timer) clearTimeout(timer);
        }
        this.updateFinalUsage(run, child);

        if (run.tokenBudgetExceeded || run.totalTokens > tokenBudget) {
          run.tokenBudgetExceeded = true;
          run.terminationReason = "token_budget";
          throw new Error(`subagent token budget exceeded (${run.totalTokens} > ${tokenBudget})`);
        }
        if (result.stopReason === "error") throw new Error(result.error || "subagent turn failed");
        if (result.stopReason === "cancelled") {
          // AgentCore.cancel(childId) can be invoked directly by a host/ACP client without
          // going through manager.cancel(). Reconcile that external cancellation into the
          // observable run state and cascade it to any descendants once the turn reports back.
          if (!run.cancellationRequested && !run.cancellation.signal.aborted && !input.signal.aborted) {
            if (!run.terminationReason) run.terminationReason = "manual_cancel";
            this.cancelRunTree(run.sessionId, "manual_cancel");
          }
          throw this.cancellationFailure(run);
        }
        if (result.stopReason === "refusal") throw new Error("subagent model refused the task");
        if (result.stopReason === "max_turn_requests") {
          run.stepBudgetExceeded = true;
          run.terminationReason = "step_budget";
          const partial = result.text || finalAssistantText(child.messages);
          if (partial) {
            run.resultText = truncate(partial, maxResultChars);
            run.resultChars = partial.length;
            run.resultTruncated = partial.length > maxResultChars;
          }
          throw new Error(`subagent reached its step/iteration budget (${stepBudget})`);
        }

        const text = result.text || finalAssistantText(child.messages) || "Subagent completed.";
        run.resultText = truncate(text, maxResultChars);
        run.resultChars = text.length;
        run.resultTruncated = text.length > maxResultChars;
        run.state = "completed";
        run.finishedAt = nowIso();
        this.recordTerminalMetadata(child, run);
        this.emitRunUpdate(run, "idle");
        resolvePromise(this.completionText(run, result.stopReason === "max_tokens" ? "model output reached max_tokens and may be incomplete" : undefined));
      } catch (error) {
        const message = truncate(errorText(error, "subagent failed"), MAX_ERROR_CHARS);
        run.error = message;
        run.state = this.terminalFailureState(run, input.signal);
        run.finishedAt = nowIso();
        if (!promptStarted) this.markUnstartedTerminal(child, run.state);
        this.recordTerminalMetadata(child, run);
        this.emitRunUpdate(run, run.state === "cancelled" ? "cancelled" : "failed");
        const prefix = run.state === "cancelled" ? "cancelled" : "failed";
        rejectPromise(new Error(`subagent ${child.id} ${prefix}: ${message}`));
      } finally {
        if (timer) clearTimeout(timer);
        input.signal.removeEventListener("abort", abortFromParent);
        // The caller was already settled above, but keep the concurrency slot and write
        // ownership until AgentCore has had a bounded chance to observe cancellation. This
        // avoids admitting another child while a non-cooperative tool is still unwinding.
        if (promptResultPromise) await settleWithin(promptResultPromise, CANCELLATION_DRAIN_MS);
        unsubscribe?.();
        run.writeLockPaths = this.writeLocks.lockPathsForOwner(child.id);
        this.writeLocks.releaseOwner(child.id);
        if (slotAcquired) this.releaseSlot();
        this.pruneCompletedRuns();
      }
    };

    void execute().catch((fatal) => {
      // The normal execution path settles `promise` inside execute(). This final guard only
      // handles unexpected failures in terminal bookkeeping itself and prevents an unhandled rejection.
      const message = truncate(errorText(fatal, "subagent manager bookkeeping failed"), MAX_ERROR_CHARS);
      if (!run.error) run.error = message;
      if (!isTerminalState(run.state)) {
        run.state = "failed";
        run.finishedAt = nowIso();
        this.recordTerminalMetadata(child, run);
      }
      rejectPromise(new Error(`subagent ${child.id} failed: ${message}`));
    });
    if (input.background) {
      return `subagent_handle=${child.id}\nsubagent ${child.id} (${role.name}, ${model}) started in background. Use read_subagent with session_id ${child.id} to inspect or wait; the handle can be cancelled through the subagent manager.`;
    }
    return promise;
  }

  private persistedState(record: SessionRecord): SubagentRunState {
    const managerState = record.metadata?.subagentManagerState;
    if (managerState === "completed" || managerState === "failed" || managerState === "cancelled") return managerState;
    if (record.status === "completed") return "completed";
    if (record.status === "cancelled") return "cancelled";
    if (record.status === "failed" || record.status === "interrupted") return "failed";
    return "unknown";
  }

  private serializeBounded(payload: Record<string, unknown>): string {
    const copy = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;
    const fits = () => JSON.stringify(copy, null, 2).length <= this.maxReadChars;
    if (fits()) return JSON.stringify(copy, null, 2);
    for (const key of ["runs", "writeLocks", "messages"]) {
      if (!Array.isArray(copy[key])) continue;
      const entries = copy[key] as unknown[];
      while (entries.length && !fits()) entries.pop();
    }
    if (!fits() && typeof copy.finalText === "string") {
      copy.finalTextTruncated = true;
      copy.finalText = truncate(copy.finalText, Math.max(200, Math.floor(this.maxReadChars / 5)));
    }
    if (!fits() && Array.isArray(copy.messages)) copy.messages = [];
    if (!fits() && typeof copy.finalText === "string") copy.finalText = truncate(copy.finalText, 200);
    if (fits()) return JSON.stringify(copy, null, 2);
    return JSON.stringify({
      sessionId: typeof copy.sessionId === "string" ? copy.sessionId : null,
      state: typeof copy.state === "string" ? copy.state : "unknown",
      truncated: true,
      note: `status output exceeded ${this.maxReadChars} chars; details omitted`,
    }, null, 2);
  }

  async read(input: { parent: SessionRecord; sessionId: string; block?: boolean; timeoutMs?: number }): Promise<string> {
    const sessionId = input.sessionId.trim();
    if (!sessionId) throw new Error("session_id is required");
    const run = this.runs.get(sessionId);
    const active = run && !isTerminalState(run.state);
    if (run && run.parentSessionId !== input.parent.id) throw new Error("subagent session does not belong to the current parent session");

    if (input.block && active) {
      const timeoutMs = clampInteger(input.timeoutMs ?? 120_000, 1, 600_000);
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          run.promise.then(() => "settled", () => "settled"),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`timed out waiting for subagent ${sessionId}`)), timeoutMs);
            if (timer.unref) timer.unref();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    const record = this.store.open(sessionId, { lock: false, recover: false });
    if (!record) throw new Error(`unknown subagent session: ${sessionId}`);
    if (record.parentSessionId !== input.parent.id) throw new Error("subagent session does not belong to the current parent session");
    const parentRoot = realpathSafe(input.parent.cwd) ?? path.resolve(input.parent.cwd);
    const childRoot = realpathSafe(record.cwd) ?? path.resolve(record.cwd);
    if (!pathsEqual(parentRoot, childRoot)) throw new Error("subagent session belongs to a different workspace");

    const finalMaxChars = Math.max(300, Math.floor(this.maxReadChars / 4));
    const rawFinal = run?.resultText || finalAssistantText(record.messages);
    const rawFinalChars = run?.resultChars || rawFinal.length;
    const finalText = truncate(rawFinal, finalMaxChars);
    const transcriptTail = record.messages.slice(-MAX_TRANSCRIPT_MESSAGES).map((message) => {
      if (message.role === "tool") return `tool ${message.name}: ${truncate(message.content, MAX_TRANSCRIPT_ENTRY_CHARS)}`;
      if (message.role === "assistant") return `assistant: ${truncate(message.content, MAX_TRANSCRIPT_ENTRY_CHARS)}`;
      return `${message.role}: ${truncate(typeof message.content === "string" ? message.content : message.content.map((part) => part.type === "text" ? part.text : `[image ${part.mimeType} ${part.sha256}]`).join("\n"), MAX_TRANSCRIPT_ENTRY_CHARS)}`;
    });
    const state = run?.state ?? this.persistedState(record);
    const usageTotal = record.usage.totalTokens ?? record.usage.inputTokens + record.usage.outputTokens;
    return this.serializeBounded({
      sessionId,
      handle: `subagent_handle=${sessionId}`,
      roleId: record.agentId ?? null,
      title: truncate(record.title, 200),
      model: truncate(record.model, 200),
      state,
      sessionStatus: record.status,
      running: state === "running",
      queued: state === "queued",
      background: run?.background === true,
      depth: run?.depth ?? (typeof record.metadata?.subagentDepth === "number" ? record.metadata.subagentDepth : null),
      createdAt: run?.createdAt ?? record.createdAt,
      startedAt: run?.startedAt ?? null,
      finishedAt: run?.finishedAt ?? null,
      error: run?.error ? truncate(run.error, 500) : (typeof record.metadata?.subagentManagerError === "string" ? truncate(record.metadata.subagentManagerError, 500) : null),
      terminationReason: run?.terminationReason ?? (typeof record.metadata?.subagentTerminationReason === "string" ? record.metadata.subagentTerminationReason : null),
      inputTokens: record.usage.inputTokens,
      outputTokens: record.usage.outputTokens,
      totalTokens: usageTotal,
      steps: run?.steps ?? null,
      maxSteps: run?.maxSteps ?? (typeof record.metadata?.maxSteps === "number" ? record.metadata.maxSteps : null),
      tokenBudget: run?.tokenBudget ?? (typeof record.metadata?.subagentTokenBudget === "number" ? record.metadata.subagentTokenBudget : null),
      timeoutMs: run?.timeoutMs ?? (typeof record.metadata?.subagentTimeoutMs === "number" ? record.metadata.subagentTimeoutMs : null),
      finalText,
      finalTextChars: rawFinalChars,
      finalTextTruncated: rawFinalChars > finalMaxChars || run?.resultTruncated === true,
      writeLockPaths: run?.writeLockPaths ?? [],
      writeConflicts: run?.writeConflicts ?? [],
      messages: transcriptTail,
    });
  }

  cancel(sessionId: string): boolean {
    const run = this.runs.get(sessionId);
    if (!run) return false;
    return run.cancel("manual_cancel");
  }
}
