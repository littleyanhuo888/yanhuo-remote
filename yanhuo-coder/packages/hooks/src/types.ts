export const HOOK_EVENT_NAMES = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PermissionRequest",
  "Stop",
  "SessionEnd",
] as const;

export type HookEventName = (typeof HOOK_EVENT_NAMES)[number];
export type HookDecision = "allow" | "deny" | "ask";
export type HookSource = "user" | "project";

export interface HookCommandConfig {
  command: string;
  matcher?: string | string[];
  timeoutMs?: number;
  cwd?: string;
  env?: Record<string, string>;
  shell?: string;
}

export type HookEventMap = Partial<Record<HookEventName, HookCommandConfig[]>>;

export interface TrustedProjectConfig {
  path: string;
  allowHooks?: boolean;
}

export interface HooksConfig {
  userHooks?: HookEventMap;
  projectHooks?: HookEventMap;
  trustedProjects?: Array<string | TrustedProjectConfig>;
}

export interface HookRunnerOptions {
  cwd: string;
  homeDir?: string;
  defaultTimeoutMs?: number;
  maxTimeoutMs?: number;
  environment?: Record<string, string>;
}

export interface HookInvocation {
  cwd?: string;
  sessionId?: string;
  turnId?: string;
  prompt?: string;
  toolName?: string;
  toolInput?: unknown;
  toolOutput?: unknown;
  toolError?: string;
  permissionKind?: string;
  permissionTitle?: string;
  reason?: string;
  stopReason?: string;
  metadata?: Record<string, unknown>;
}

export interface HookRunOptions {
  signal?: AbortSignal;
}

export type HookExecutionStatus =
  | "success"
  | "failed"
  | "timeout"
  | "aborted"
  | "invalid_config"
  | "invalid_output";

export interface HookExecutionResult {
  source: HookSource;
  event: HookEventName;
  command: string;
  status: HookExecutionStatus;
  decision?: HookDecision;
  reason?: string;
  exitCode?: number | null;
  signal?: string | null;
  durationMs: number;
  stdoutTail?: string;
  stderrTail?: string;
  error?: string;
  output?: Record<string, unknown>;
}

export interface HookRunSummary {
  event: HookEventName;
  decision?: HookDecision;
  reason?: string;
  hooksExecuted: number;
  skippedUntrustedProjectHooks: number;
  failed: boolean;
  results: HookExecutionResult[];
}

export interface HookStdinPayload {
  version: 1;
  event: HookEventName;
  hookEventName: HookEventName;
  cwd: string;
  homeDir?: string;
  timestamp: string;
  sessionId?: string;
  turnId?: string;
  prompt?: string;
  toolName?: string;
  toolInput?: unknown;
  toolOutput?: unknown;
  toolError?: string;
  permissionKind?: string;
  permissionTitle?: string;
  reason?: string;
  stopReason?: string;
  metadata?: Record<string, unknown>;
}
