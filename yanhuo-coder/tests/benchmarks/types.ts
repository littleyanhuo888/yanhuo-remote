import type { WorkspaceDiff } from "./workspaceAudit";

export type BenchmarkMode = "mock" | "real";
export type BenchmarkTaskId = "A" | "B" | "C" | "D" | "E" | "F" | "G";

export interface BenchmarkCommandResult {
  command: string;
  args: string[];
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  spawnError?: string;
}

export interface BenchmarkCheck {
  name: string;
  passed: boolean;
  details?: string;
}

export interface VerificationContext {
  workspace: string;
  diff: WorkspaceDiff;
  fileExists(relativePath: string): boolean;
  readText(relativePath: string): string | null;
  runBun(args: string[], timeoutMs?: number): Promise<BenchmarkCommandResult>;
  runModuleAssertions(relativeModulePath: string, assertionsSource: string, timeoutMs?: number): Promise<BenchmarkCommandResult>;
}

export interface VerificationResult {
  passed: boolean;
  checks: BenchmarkCheck[];
}

export interface ChangePolicy {
  /** Workspace-relative paths or simple glob patterns that may be added/modified. */
  allowed: string[];
  /** Paths that must appear in the final added/modified/deleted change set. */
  requiredChanged?: string[];
  /** Paths or globs that are allowed to be deleted. Deletion is otherwise unexpected. */
  allowDeleted?: string[];
  maxChangedFiles?: number;
}

export type BenchmarkMockStep =
  | {
      kind: "tools";
      calls: Array<{
        name: string;
        arguments: Record<string, unknown>;
      }>;
    }
  | {
      kind: "text";
      text: string;
    };

export interface CancelResumeTaskConfig {
  /** Relative workspace path whose presence on disk confirms the initial side effect completed before cancellation. */
  firstSideEffectPath: string;
  /** Prompt sent after restarting the fresh process and calling session/load on the original sessionId. */
  resumePrompt: string;
  /** Deterministic manual user edit performed while no agent process is running. */
  applyDowntimeEdit(workspace: string): void;
  /** Scripted mock steps before deterministic pause/cancel (used in mock mode). */
  mockTurn1Script: BenchmarkMockStep[];
  /** Scripted mock steps after process restart and session/load (used in mock mode). */
  mockTurn2Script: BenchmarkMockStep[];
}

export interface CancelResumeAudit {
  sessionId: string;
  firstProcessPid?: number;
  secondProcessPid?: number;
  firstSideEffectPresentBeforeCancel: boolean;
  cancelStopReason?: string;
  firstProcessExited: boolean;
  downtimeManualEditApplied: boolean;
  requestsBeforeLoad: number;
  requestsAfterLoad: number;
  loadAutoSubmittedModelRequest: boolean;
  resumeStopReason?: string;
}

export interface BenchmarkSummary {
  totalTasks: number;
  implementedTasks: number;
  tasksRequested: number;
  tasksRun: number;
  tasksPassed: number;
  tasksFailed: number;
  tasksSkipped: number;
  coverageRate: number;
  executedSuccessRate: number | null;
  /** Backward-compatible alias for executedSuccessRate; never conflated with overallPass. */
  successRate: number | null;
  overallPass: boolean;
  totalDurationMs: number;
  totalModelRequests: number;
  totalToolCalls: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
  totalRepeatedToolCalls: number;
  totalModifiedFiles: number;
  totalChangedFiles: number;
  totalUnexpectedChanges: number;
}

export interface BenchmarkTask {
  id: BenchmarkTaskId;
  title: string;
  capability: string;
  prompt: string;
  verificationCommand: string;
  implemented: boolean;
  implementationNote?: string;
  orchestration?: "single-turn" | "cancel-resume";
  changePolicy: ChangePolicy;
  createFixture(workspace: string): void;
  verify(context: VerificationContext): Promise<VerificationResult>;
  mockScript?: BenchmarkMockStep[];
  cancelResume?: CancelResumeTaskConfig;
}

export function check(name: string, passed: boolean, details?: string): BenchmarkCheck {
  return {
    name,
    passed,
    ...(details ? { details } : {}),
  };
}

export function mergeChecks(checks: BenchmarkCheck[]): VerificationResult {
  return {
    passed: checks.every((row) => row.passed),
    checks,
  };
}
