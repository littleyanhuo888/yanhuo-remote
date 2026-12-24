import type { PermissionMode } from "../../shared/src/index";

export type { PermissionMode } from "../../shared/src/index";

export type PermissionAction =
  | "read"
  | "write"
  | "edit"
  | "delete"
  | "command"
  | "network"
  | "outside_workspace"
  | "sensitive"
  | "subagent"
  | "ask_user";

export type PermissionScope = "once" | "session" | "rejected" | "cancelled";

export interface PermissionDecision {
  allowed: boolean;
  scope: PermissionScope;
  reason?: string;
  metadata?: Record<string, unknown>;
}

export interface PermissionRequestInput {
  kind: PermissionAction;
  action: PermissionAction;
  title: string;
  description: string;
  toolName: string;
  input: Record<string, unknown>;
  path?: string;
  command?: string;
  toolCallId?: string;
  timeoutMs: number;
  metadata?: Record<string, unknown>;
}

export interface PermissionRequestResult {
  allowed: boolean;
  scope: PermissionScope;
}

export type PermissionRequestCallback = (request: PermissionRequestInput) => Promise<PermissionRequestResult>;

/**
 * Static permission defaults. Bare actions/tools and tool globs match whole
 * operations. Use `command:npm test*`, `path:src/**`, `read_file:src/**`, or
 * `run_command(npm test*)` for target-specific rules. Relative path patterns
 * are anchored to the service cwd and matched against canonical real paths.
 */
export interface PermissionRules {
  allow: string[];
  deny: string[];
  ask: string[];
}

export interface PermissionServiceOptions {
  mode: PermissionMode;
  cwd: string;
  request?: PermissionRequestCallback;
  timeoutMs?: number;
  rules?: PermissionRules;
}

export interface DecidePermissionInput {
  toolName: string;
  input: Record<string, unknown>;
  action?: PermissionAction;
  path?: string;
  command?: string;
  toolCallId?: string;
  signal?: AbortSignal;
}

export interface PermissionGrant {
  key: string;
  action: PermissionAction;
  toolName: string;
  createdAt: string;
  effect?: "allow" | "deny";
  path?: string;
  pathKind?: "file" | "directory" | "unknown";
  commandHash?: string;
  commandCwd?: string;
  commandShell?: string;
  commandBackground?: boolean;
}

export interface PermissionGrantFilter {
  action?: PermissionAction;
  toolName?: string;
}
