import type { ReasoningEffort } from "../../shared/src/index";
import type { FileWriteConflict } from "./write-coordinator";

export type SubagentToolPolicy = "read_only" | "workspace_write";

export type SubagentRunState = "queued" | "running" | "completed" | "failed" | "cancelled" | "unknown";

export type SubagentTerminationReason =
  | "parent_cancelled"
  | "manual_cancel"
  | "timeout"
  | "token_budget"
  | "step_budget"
  | "write_conflict"
  | "policy_violation"
  | "error";

export type SubagentWriteConflictPolicy = "cancel" | "detect";

export interface SubagentRole {
  id: string;
  name: string;
  description: string;
  defaultModel?: string;
  reasoningEffort: ReasoningEffort;
  toolPolicy: SubagentToolPolicy;
  /**
   * Explicit tool allowlist. An empty array means the broad policy default. Non-empty
   * allowlists are inherited/intersected by descendants and enforced by the manager on a
   * best-effort basis around the current core tool.started/cancellation pipeline; a
   * first-class execution-time authorization hook in core is still the correct hard boundary.
   */
  allowedTools: string[];
  /** Additional tools hidden from the child and best-effort rejected if invoked anyway. */
  deniedTools?: string[];
  maxSteps: number;
  timeoutMs?: number;
  tokenBudget?: number;
  maxResultChars?: number;
  /** Whether this role may delegate further when the global depth budget permits it. */
  allowDelegation?: boolean;
  systemPrompt: string;
  builtin?: boolean;
  enabled?: boolean;
}

export interface SubagentsConfig {
  enabled: boolean;
  fallbackModel?: string;
  roles: SubagentRole[];
  /** Maximum subagent session depth. Root sessions are depth 0; the default of 1 permits direct children only. */
  maxDepth?: number;
  /** Fallback timeout used when a role does not define one. */
  defaultTimeoutMs?: number;
  /** Hard ceiling for every child timeout, including role-specific values. */
  maxTimeoutMs?: number;
  /** Fallback per-child cumulative token budget. */
  defaultTokenBudget?: number;
  /** Maximum characters accepted for one delegated task prompt. */
  maxTaskChars?: number;
  /** Maximum characters of child final output returned to the parent context. */
  maxResultChars?: number;
  /** Maximum characters produced by read/catalog status queries. */
  maxReadChars?: number;
  /** cancel = best-effort first-writer-wins cancellation; detect = only record conflicts. */
  writeConflictPolicy?: SubagentWriteConflictPolicy;
  /** Maximum number of children waiting for a concurrency slot. */
  maxQueued?: number;
  /** Maximum lifetime number of direct children one parent session may create in this process. */
  maxChildrenPerParent?: number;
  /** Number of terminal run records retained in memory for status queries. */
  completedRunHistoryLimit?: number;
}

export interface SubagentRunSnapshot {
  sessionId: string;
  parentSessionId: string;
  roleId: string;
  title: string;
  model: string;
  cwd: string;
  depth: number;
  state: SubagentRunState;
  background: boolean;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  error?: string;
  terminationReason?: SubagentTerminationReason;
  timeoutMs: number;
  maxSteps: number;
  tokenBudget?: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  steps: number;
  resultChars: number;
  resultTruncated: boolean;
  writeLockPaths: string[];
  writeConflicts: FileWriteConflict[];
}

export interface SubagentHandle {
  readonly sessionId: string;
  readonly parentSessionId: string;
  readonly roleId: string;
  readonly state: SubagentRunState;
  readonly done: Promise<string>;
  cancel(): boolean;
  snapshot(): SubagentRunSnapshot;
}
