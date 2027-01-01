import crypto from "node:crypto";
import fs from "node:fs";
import { errorMessage, inspectUnifiedPatch, nowIso, pathWithin } from "../../shared/src/index";
import { classifyToolAction } from "./classify";
import { assessWorkspacePath, canonicalDirectory, type WorkspacePathAssessment } from "./paths";
import { PermissionRuleSet } from "./rules";
import type {
  DecidePermissionInput,
  PermissionAction,
  PermissionDecision,
  PermissionGrant,
  PermissionGrantFilter,
  PermissionMode,
  PermissionRequestCallback,
  PermissionRequestInput,
  PermissionRequestResult,
  PermissionScope,
  PermissionServiceOptions,
} from "./types";

const ACTIONS = new Set<PermissionAction>([
  "read",
  "write",
  "edit",
  "delete",
  "command",
  "network",
  "outside_workspace",
  "sensitive",
  "subagent",
  "ask_user",
]);

const DEFAULT_TIMEOUT_MS = 10 * 60_000;

interface ModeEvaluation {
  outcome: "allow" | "ask" | "deny";
  reason: string;
}

interface PromptOutcome {
  kind: "result" | "error" | "timeout" | "cancelled";
  result?: PermissionRequestResult;
  error?: unknown;
}

interface CommandGrantContext {
  raw: string;
  cwd: string;
  shell: string;
  background: boolean;
}

function normalizePathKey(filePath: string): string {
  return process.platform === "win32" ? filePath.toLowerCase() : filePath;
}

function candidatePaths(input: Record<string, unknown>): { paths: string[]; invalidPatch: boolean } {
  const directKeys = ["path", "file_path", "filePath", "target_path", "targetPath"];
  const paths: string[] = [];
  const seen = new Set<string>();
  const addPath = (value: string) => {
    if (!value || seen.has(value)) return;
    seen.add(value);
    paths.push(value);
  };
  for (const key of directKeys) {
    const value = input[key];
    if (typeof value === "string" && value) addPath(value);
  }
  let invalidPatch = false;
  if (typeof input.patch === "string") {
    const inspected = inspectUnifiedPatch(input.patch);
    for (const patchPath of inspected.paths) addPath(patchPath);
    invalidPatch = inspected.invalid;
  }
  return { paths, invalidPatch };
}

function commandGrantKey(context: CommandGrantContext): string {
  const digest = crypto.createHash("sha256").update(context.raw, "utf8").digest("hex");
  const cwd = process.platform === "win32" ? context.cwd.toLowerCase() : context.cwd;
  return `${digest}\u0000${cwd}\u0000${context.shell}\u0000${context.background ? "1" : "0"}`;
}

function validScope(scope: unknown): scope is PermissionScope {
  return scope === "once" || scope === "session" || scope === "rejected" || scope === "cancelled";
}

function refineBuiltinAction(toolName: string, input: Record<string, unknown>, action: PermissionAction): PermissionAction {
  if (action === "outside_workspace" || action === "sensitive" || action === "ask_user") return action;
  const name = toolName.toLowerCase();
  if (name === "edit_file") return "edit";
  if (name === "apply_patch") return classifyToolAction(name, input);
  return action;
}

export class PermissionService {
  readonly cwd: string;
  private mode: PermissionMode;
  private readonly request: PermissionRequestCallback | null;
  private readonly timeoutMs: number;
  private readonly rules: PermissionRuleSet;
  private readonly grants = new Map<string, PermissionGrant>();

  constructor(options: PermissionServiceOptions) {
    if (!["plan", "default", "acceptEdits", "bypassPermissions"].includes(options.mode)) {
      throw new Error(`invalid permission mode: ${String(options.mode)}`);
    }
    this.mode = options.mode;
    this.cwd = canonicalDirectory(options.cwd);
    this.request = options.request ?? null;
    this.rules = new PermissionRuleSet(options.rules, this.cwd);
    const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isFinite(timeout) || timeout < 1) throw new Error("permission timeoutMs must be at least 1");
    this.timeoutMs = Math.floor(timeout);
  }

  getMode(): PermissionMode {
    return this.mode;
  }

  setMode(mode: PermissionMode): void {
    if (!["plan", "default", "acceptEdits", "bypassPermissions"].includes(mode)) {
      throw new Error(`invalid permission mode: ${String(mode)}`);
    }
    this.mode = mode;
  }

  listGrants(): PermissionGrant[] {
    return [...this.grants.values()]
      .map((grant) => ({ ...grant }))
      .sort((a, b) => a.key.localeCompare(b.key));
  }

  list(): PermissionGrant[] {
    return this.listGrants();
  }

  clearGrants(filter: PermissionGrantFilter = {}): number {
    let removed = 0;
    for (const [key, grant] of this.grants) {
      if (filter.action && grant.action !== filter.action) continue;
      if (filter.toolName && grant.toolName !== filter.toolName) continue;
      this.grants.delete(key);
      removed++;
    }
    return removed;
  }

  clear(filter: PermissionGrantFilter = {}): number {
    return this.clearGrants(filter);
  }

  private decision(allowed: boolean, scope: PermissionScope, reason: string, metadata: Record<string, unknown>): PermissionDecision {
    return { allowed, scope, reason, metadata };
  }

  private evaluateMode(action: PermissionAction, outsideWorkspace: boolean, sensitive: boolean, sensitiveReason: string | null, hasPath: boolean): ModeEvaluation {
    const riskDetails: string[] = [];
    if (outsideWorkspace) riskDetails.push("target is outside the workspace");
    if (sensitive) riskDetails.push(`target is sensitive${sensitiveReason ? ` (${sensitiveReason})` : ""}`);
    const riskSuffix = riskDetails.length ? `: ${riskDetails.join("; ")}` : "";

    if (this.mode === "bypassPermissions") {
      return {
        outcome: "allow",
        reason: sensitive
          ? `allowed by bypassPermissions despite sensitive target${sensitiveReason ? ` (${sensitiveReason})` : ""}`
          : "allowed by bypassPermissions mode",
      };
    }

    if (action === "ask_user") return { outcome: "allow", reason: "user interaction is not a workspace mutation" };

    if (this.mode === "plan") {
      if (action === "read") {
        if (outsideWorkspace || sensitive) return { outcome: "ask", reason: `read-only access requires approval in plan mode${riskSuffix}` };
        return { outcome: "allow", reason: "read-only action allowed in plan mode" };
      }
      return { outcome: "deny", reason: `${action} is not read-only and is denied in plan mode` };
    }

    if (this.mode === "acceptEdits" && (action === "write" || action === "edit") && !outsideWorkspace && !sensitive && hasPath) {
      return { outcome: "allow", reason: `${action} inside the workspace is auto-approved in acceptEdits mode` };
    }

    if (action === "read" && !outsideWorkspace && !sensitive) {
      return { outcome: "allow", reason: "read-only action inside the workspace is allowed" };
    }

    if (outsideWorkspace || sensitive) {
      return { outcome: "ask", reason: `${action} requires approval${riskSuffix}` };
    }
    switch (action) {
      case "write":
      case "edit":
        return { outcome: "ask", reason: `${action} operation requires approval` };
      case "delete":
        return { outcome: "ask", reason: "delete operations always require approval" };
      case "command":
        return { outcome: "ask", reason: "command execution requires approval" };
      case "network":
        return { outcome: "ask", reason: "network access requires approval" };
      case "subagent":
        return { outcome: "ask", reason: "subagent delegation requires approval" };
      case "outside_workspace":
        return { outcome: "ask", reason: "access outside the workspace requires approval" };
      case "sensitive":
        return { outcome: "ask", reason: "sensitive path access requires approval" };
      case "read":
        return { outcome: "allow", reason: "read-only action allowed" };
    }
  }

  private pathKind(filePath: string): "file" | "directory" | "unknown" {
    try {
      const stat = fs.statSync(filePath);
      return stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "unknown";
    } catch {
      return "unknown";
    }
  }

  private grantKey(action: PermissionAction, toolName: string, kind: "path" | "command", value: string): string {
    return `${action}\u0000${toolName.toLowerCase()}\u0000${kind}\u0000${value}`;
  }

  private makeGrant(action: PermissionAction, toolName: string, assessment: WorkspacePathAssessment | null, command: CommandGrantContext | null, effect: "allow" | "deny" = "allow"): PermissionGrant | null {
    if (assessment) {
      const keyPath = normalizePathKey(assessment.canonicalPath);
      return {
        key: this.grantKey(action, toolName, "path", keyPath),
        action,
        toolName,
        createdAt: nowIso(),
        effect,
        path: assessment.canonicalPath,
        pathKind: this.pathKind(assessment.canonicalPath),
      };
    }
    if (command) {
      if (!command.raw || command.raw.length > 1024 * 1024) return null;
      return {
        key: this.grantKey(action, toolName, "command", commandGrantKey(command)),
        action,
        toolName,
        createdAt: nowIso(),
        effect,
        commandHash: crypto.createHash("sha256").update(command.raw, "utf8").digest("hex"),
        commandCwd: command.cwd,
        commandShell: command.shell,
        commandBackground: command.background,
      };
    }
    return null;
  }

  private findGrant(action: PermissionAction, toolName: string, assessment: WorkspacePathAssessment | null, command: CommandGrantContext | null): PermissionGrant | null {
    for (const grant of this.grants.values()) {
      if (grant.action !== action || grant.toolName !== toolName) continue;
      if (grant.path && assessment) {
        if (pathWithin(grant.path, assessment.canonicalPath)) {
          if (grant.pathKind === "directory") return grant;
          if (normalizePathKey(grant.path) === normalizePathKey(assessment.canonicalPath)) return grant;
        }
      }
      if (grant.commandHash && command) {
        const key = this.grantKey(action, toolName, "command", commandGrantKey(command));
        if (grant.key === key) return grant;
      }
    }
    return null;
  }

  private async prompt(request: PermissionRequestInput, signal?: AbortSignal): Promise<PromptOutcome> {
    if (!this.request) return { kind: "error", error: new Error("no permission request callback is configured") };
    if (signal?.aborted) return { kind: "cancelled" };
    return new Promise<PromptOutcome>((resolve) => {
      let settled = false;
      const finish = (outcome: PromptOutcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(outcome);
      };
      const timer = setTimeout(() => finish({ kind: "timeout" }), this.timeoutMs);
      const onAbort = () => finish({ kind: "cancelled" });
      signal?.addEventListener("abort", onAbort, { once: true });
      Promise.resolve(this.request!(request)).then(
        (result) => finish({ kind: "result", result }),
        (error) => finish({ kind: "error", error }),
      );
    });
  }

  async decide(input: DecidePermissionInput): Promise<PermissionDecision> {
    const toolName = input.toolName;
    if (!toolName) throw new Error("toolName is required for permission decision");
    const requestedAction = input.action ?? classifyToolAction(toolName, input.input);
    if (!ACTIONS.has(requestedAction)) throw new Error(`invalid permission action: ${String(requestedAction)}`);
    const action = refineBuiltinAction(toolName, input.input, requestedAction);

    const explicitPath = typeof input.path === "string" && input.path ? input.path : null;
    const candidates = explicitPath ? { paths: [explicitPath], invalidPatch: false } : candidatePaths(input.input);
    const paths = candidates.paths;
    const assessments = paths.map((item) => assessWorkspacePath(this.cwd, item));
    const assessment = assessments[0] ?? null;
    const outsideWorkspace = assessments.some((item) => !item.insideWorkspace);
    const sensitiveAssessment = assessments.find((item) => item.sensitive) ?? null;
    const unparseablePatch = candidates.invalidPatch;
    const sensitive = sensitiveAssessment !== null || unparseablePatch;
    const sensitiveReason = sensitiveAssessment?.sensitiveReason ?? (unparseablePatch ? "patch contains an unparseable target path" : null);
    const command = input.command ?? (typeof input.input.command === "string" ? input.input.command : null);
    const commandContext: CommandGrantContext | null = command === null ? null : {
      raw: command,
      cwd: canonicalDirectory(typeof input.input.cwd === "string" && input.input.cwd ? input.input.cwd : this.cwd),
      shell: (typeof input.input.shell === "string" && input.input.shell ? input.input.shell : "auto").toLowerCase(),
      background: input.input.background === true,
    };
    const rule = this.rules.evaluate({ action, toolName, command, paths: assessments });
    if (rule.outcome === "deny") {
      return this.decision(false, "rejected", `denied by permission rule: ${rule.rule}`, {
        mode: this.mode,
        toolName,
        action,
        decisionSource: "rule",
        permissionRule: rule.rule,
      });
    }
    if (rule.outcome === "allow" && !unparseablePatch) {
      return this.decision(true, "once", `allowed by permission rule: ${rule.rule}`, {
        mode: this.mode,
        toolName,
        action,
        decisionSource: "rule",
        permissionRule: rule.rule,
        automatic: true,
      });
    }
    const evaluation: ModeEvaluation = rule.outcome === "ask"
      ? { outcome: "ask", reason: `approval required by permission rule: ${rule.rule}` }
      : this.evaluateMode(action, outsideWorkspace, sensitive, sensitiveReason, assessment !== null && !unparseablePatch);

    const metadata: Record<string, unknown> = {
      mode: this.mode,
      toolName,
      action,
      outsideWorkspace,
      sensitive,
      applicationLayerOnly: true,
    };
    if (assessment) metadata.path = assessment.canonicalPath;
    if (assessments.length > 1) metadata.additionalPaths = assessments.slice(1).map((item) => item.canonicalPath);
    if (sensitiveReason) metadata.sensitiveReason = sensitiveReason;
    if (rule.rule) metadata.permissionRule = rule.rule;
    if (command) metadata.command = command;
    if (input.toolCallId) metadata.toolCallId = input.toolCallId;

    if (evaluation.outcome === "deny") {
      return this.decision(false, "rejected", evaluation.reason, { ...metadata, decisionSource: "mode" });
    }

    if (evaluation.outcome === "allow") {
      return this.decision(true, "once", evaluation.reason, { ...metadata, decisionSource: "mode", automatic: true });
    }

    const grantAssessment = assessments.length === 1 ? assessment : null;
    const existingGrant = rule.outcome === "ask" ? null : this.findGrant(action, toolName, grantAssessment, commandContext);
    if (existingGrant) {
      if (existingGrant.effect === "deny") {
        return this.decision(false, "session", `denied by existing session grant: ${evaluation.reason}`, {
          ...metadata,
          decisionSource: "session_grant",
          grantKey: existingGrant.key,
        });
      }
      return this.decision(true, "session", `allowed by existing session grant: ${evaluation.reason}`, {
        ...metadata,
        decisionSource: "session_grant",
        grantKey: existingGrant.key,
      });
    }

    if (!this.request) {
      return this.decision(false, "rejected", `${evaluation.reason}; no permission request callback is configured`, {
        ...metadata,
        decisionSource: "callback_missing",
      });
    }

    const descriptionParts = [evaluation.reason];
    if (assessment) descriptionParts.push(`path: ${assessment.canonicalPath}`);
    if (command) descriptionParts.push(`command: ${command}`);
    const request: PermissionRequestInput = {
      kind: action,
      action,
      title: `Allow ${toolName} (${action})?`,
      description: descriptionParts.join("\n"),
      toolName,
      input: input.input,
      timeoutMs: this.timeoutMs,
      ...(assessment ? { path: assessment.canonicalPath } : {}),
      ...(command ? { command } : {}),
      ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
      metadata,
    };

    const outcome = await this.prompt(request, input.signal);
    if (outcome.kind === "timeout") {
      return this.decision(false, "cancelled", `permission request timed out after ${this.timeoutMs}ms`, {
        ...metadata,
        decisionSource: "timeout",
      });
    }
    if (outcome.kind === "cancelled") {
      return this.decision(false, "cancelled", "permission request was cancelled", {
        ...metadata,
        decisionSource: "cancelled",
      });
    }
    if (outcome.kind === "error") {
      return this.decision(false, "rejected", `permission request failed: ${errorMessage(outcome.error)}`, {
        ...metadata,
        decisionSource: "callback_error",
      });
    }

    const result = outcome.result;
    if (!result || typeof result.allowed !== "boolean" || !validScope(result.scope)) {
      return this.decision(false, "rejected", "permission callback returned an invalid result", {
        ...metadata,
        decisionSource: "callback_invalid",
      });
    }
    if (!result.allowed) {
      if (result.scope === "session") {
        const grant = this.makeGrant(action, toolName, grantAssessment, commandContext, "deny");
        if (grant) {
          this.grants.set(grant.key, grant);
          return this.decision(false, "session", "permission denied for this session", {
            ...metadata,
            decisionSource: "user",
            grantKey: grant.key,
            sessionGrantStored: true,
          });
        }
      }
      const scope = result.scope === "cancelled" ? "cancelled" : "rejected";
      return this.decision(false, scope, scope === "cancelled" ? "permission request was cancelled by the user" : "permission denied by the user", {
        ...metadata,
        decisionSource: "user",
      });
    }

    if (result.scope !== "once" && result.scope !== "session") {
      return this.decision(false, "rejected", "permission callback returned an inconsistent allow/reject scope", {
        ...metadata,
        decisionSource: "callback_invalid",
      });
    }

    if (result.scope === "session") {
      const grant = this.makeGrant(action, toolName, grantAssessment, commandContext);
      if (grant) {
        this.grants.set(grant.key, grant);
        return this.decision(true, "session", `${evaluation.reason}; approved for this session`, {
          ...metadata,
          decisionSource: "user",
          grantKey: grant.key,
          sessionGrantStored: true,
        });
      }
      return this.decision(true, "once", `${evaluation.reason}; approved once because no path or command grant key is available`, {
        ...metadata,
        decisionSource: "user",
        sessionGrantStored: false,
      });
    }

    return this.decision(true, "once", `${evaluation.reason}; approved once`, {
      ...metadata,
      decisionSource: "user",
    });
  }
}
