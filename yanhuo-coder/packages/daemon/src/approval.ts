import type { PermissionRequestInput, PermissionRequestResult } from "../../permissions/src/index";
import { nowIso, randomId, type SessionRecord } from "../../shared/src/index";
import { DEFAULT_APPROVAL_TIMEOUT_MS, type ApprovalDecisionInput, type ApprovalResolution } from "./types";

export type ApprovalEventEmitter = (sessionId: string, kind: "approval.requested" | "approval.resolved", data: Record<string, unknown>) => void;

interface PendingApprovalRecord {
  requestId: string;
  sessionId: string;
  turnId?: string;
  createdAt: string;
  input: PermissionRequestInput;
  status: "pending" | "resolved" | "expired" | "cancelled";
  timer: NodeJS.Timeout;
  settle: (result: PermissionRequestResult) => void;
}

export interface ApprovalRespondResult {
  status: "resolved" | "already_resolved" | "not_found";
  resolution?: ApprovalResolution;
}

function approvalResult(decision: ApprovalDecisionInput): PermissionRequestResult {
  return { allowed: decision.allowed, scope: decision.scope };
}

/**
 * Session approval broker. State transitions are synchronous CAS operations:
 * once a record leaves `pending`, no later response or timeout can win. JavaScript
 * runs these transitions on one event-loop turn, which gives the required atomic
 * first-writer-wins behaviour without depending on client ordering.
 */
export class ApprovalBroker {
  private readonly pending = new Map<string, PendingApprovalRecord>();
  private readonly resolved = new Map<string, ApprovalResolution>();
  private readonly timeoutMs: number;
  private readonly emit: ApprovalEventEmitter;

  constructor(options: { timeoutMs?: number; emit: ApprovalEventEmitter }) {
    this.timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS));
    this.emit = options.emit;
  }

  request(session: SessionRecord, input: PermissionRequestInput): Promise<PermissionRequestResult> {
    const requestId = randomId("appr", 8);
    const createdAt = nowIso();
    const effectiveTimeoutMs = Math.max(1, Math.min(this.timeoutMs, Math.floor(input.timeoutMs || this.timeoutMs)));
    let settle!: (result: PermissionRequestResult) => void;
    const promise = new Promise<PermissionRequestResult>((resolve) => {
      settle = resolve;
    });
    const timer = setTimeout(() => {
      this.resolveCas(requestId, {
        allowed: false,
        scope: "rejected",
        reason: `approval timed out after ${effectiveTimeoutMs}ms; fail-closed deny`,
      }, "expired");
    }, effectiveTimeoutMs);
    timer.unref?.();
    const record: PendingApprovalRecord = {
      requestId,
      sessionId: session.id,
      ...(session.activeTurnId ? { turnId: session.activeTurnId } : {}),
      createdAt,
      input,
      status: "pending",
      timer,
      settle,
    };
    this.pending.set(requestId, record);
    this.emit(session.id, "approval.requested", {
      requestId,
      sessionId: session.id,
      ...(record.turnId ? { turnId: record.turnId } : {}),
      createdAt,
      timeoutMs: effectiveTimeoutMs,
      request: input,
    });
    return promise;
  }

  respond(requestId: string, decision: ApprovalDecisionInput, clientId?: string): ApprovalRespondResult {
    const won = this.resolveCas(requestId, decision, "resolved", clientId);
    if (won) return { status: "resolved", resolution: won };
    const existing = this.resolved.get(requestId);
    if (existing) return { status: "already_resolved", resolution: existing };
    return { status: "not_found" };
  }

  cancelSessionTurn(sessionId: string, turnId: string, reason: string): number {
    let count = 0;
    for (const record of [...this.pending.values()]) {
      if (record.sessionId !== sessionId || record.turnId !== turnId) continue;
      if (this.resolveCas(record.requestId, { allowed: false, scope: "cancelled", reason }, "cancelled")) count++;
    }
    return count;
  }

  cancelSession(sessionId: string, reason: string): number {
    let count = 0;
    for (const record of [...this.pending.values()]) {
      if (record.sessionId !== sessionId) continue;
      if (this.resolveCas(record.requestId, { allowed: false, scope: "cancelled", reason }, "cancelled")) count++;
    }
    return count;
  }

  cancelAll(reason: string): number {
    let count = 0;
    for (const requestId of [...this.pending.keys()]) {
      if (this.resolveCas(requestId, { allowed: false, scope: "cancelled", reason }, "cancelled")) count++;
    }
    return count;
  }

  pendingCount(): number {
    return this.pending.size;
  }

  pendingForSession(sessionId: string): number {
    let count = 0;
    for (const record of this.pending.values()) if (record.sessionId === sessionId) count++;
    return count;
  }

  pendingRequestsForSession(sessionId: string): Array<Record<string, unknown>> {
    const rows: Array<Record<string, unknown>> = [];
    for (const record of this.pending.values()) {
      if (record.sessionId !== sessionId || record.status !== "pending") continue;
      rows.push({
        requestId: record.requestId,
        sessionId: record.sessionId,
        ...(record.turnId ? { turnId: record.turnId } : {}),
        createdAt: record.createdAt,
        timeoutMs: Math.max(1, Math.min(this.timeoutMs, Math.floor(record.input.timeoutMs || this.timeoutMs))),
        request: record.input,
      });
    }
    return rows;
  }

  private resolveCas(
    requestId: string,
    decision: ApprovalDecisionInput,
    status: "resolved" | "expired" | "cancelled",
    clientId?: string,
  ): ApprovalResolution | null {
    const record = this.pending.get(requestId);
    if (!record || record.status !== "pending") return null;
    // CAS commit point. Everything after this line is a consequence of the one
    // successful transition and cannot be claimed by another responder/timeout.
    record.status = status;
    this.pending.delete(requestId);
    clearTimeout(record.timer);
    const resolution: ApprovalResolution = {
      requestId,
      allowed: decision.allowed,
      scope: decision.scope,
      ...(decision.reason ? { reason: decision.reason } : {}),
      status,
      at: nowIso(),
      ...(clientId ? { clientId } : {}),
    };
    this.rememberResolution(resolution);
    this.emit(record.sessionId, "approval.resolved", {
      requestId,
      sessionId: record.sessionId,
      ...(record.turnId ? { turnId: record.turnId } : {}),
      resolution,
    });
    record.settle(approvalResult(decision));
    return resolution;
  }

  private rememberResolution(resolution: ApprovalResolution): void {
    this.resolved.set(resolution.requestId, resolution);
    // Bounded memory for long-lived daemons. Resolution ids are random and the
    // important duplicate-response window is normally short, but keeping the most
    // recent few thousand costs very little.
    const maxResolved = 4096;
    while (this.resolved.size > maxResolved) {
      const oldest = this.resolved.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.resolved.delete(oldest);
    }
  }
}
