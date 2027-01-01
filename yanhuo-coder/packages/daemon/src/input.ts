import type { RuntimeAskUserHandler } from "../../runtime/src/index";
import { errorMessage, nowIso, randomId, type SessionRecord } from "../../shared/src/index";
import { DEFAULT_INPUT_TIMEOUT_MS } from "./types";

export type InputEventEmitter = (sessionId: string, kind: "input.requested" | "input.resolved", data: Record<string, unknown>) => void;

export interface InputResolution {
  requestId: string;
  /** Empty for cancelled/expired requests; successful client resolutions carry the validated answer. */
  answer: string;
  status: "resolved" | "expired" | "cancelled";
  at: string;
  resolvedBy?: string;
  reason?: string;
}

export interface InputRespondResult {
  status: "resolved" | "already_resolved" | "not_found";
  resolution?: InputResolution;
}

interface PendingInputRecord {
  requestId: string;
  sessionId: string;
  turnId?: string;
  createdAt: string;
  question: string;
  schema?: Record<string, unknown>;
  timeoutMs: number;
  status: "pending" | "resolved" | "expired" | "cancelled";
  timer: NodeJS.Timeout;
  resolveAnswer: (answer: string) => void;
  rejectAnswer: (error: Error) => void;
  cleanupAbortListener: () => void;
}

type AskUserInput = Parameters<RuntimeAskUserHandler>[0];

function inputError(message: string): Error {
  const error = new Error(message);
  error.name = "InputRequestError";
  return error;
}

/**
 * Daemon control-plane broker for ask_user elicitation. Resolution transitions
 * are synchronous first-writer-wins CAS operations, mirroring ApprovalBroker:
 * once a request leaves `pending`, later clients, cancellation, and timeout all
 * observe the same stored resolution instead of racing the model-facing promise.
 */
export class InputBroker {
  private readonly pending = new Map<string, PendingInputRecord>();
  private readonly resolved = new Map<string, InputResolution>();
  private readonly timeoutMs: number;
  private readonly emit: InputEventEmitter;

  constructor(options: { timeoutMs?: number; emit: InputEventEmitter }) {
    this.timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? DEFAULT_INPUT_TIMEOUT_MS));
    this.emit = options.emit;
  }

  request(input: AskUserInput): Promise<string> {
    const session: SessionRecord = input.session;
    const requestId = randomId("input", 8);
    const createdAt = nowIso();
    const effectiveTimeoutMs = this.timeoutMs;
    let resolveAnswer!: (answer: string) => void;
    let rejectAnswer!: (error: Error) => void;
    const promise = new Promise<string>((resolve, reject) => {
      resolveAnswer = resolve;
      rejectAnswer = reject;
    });
    const timer = setTimeout(() => {
      this.resolveCas(requestId, {
        answer: "",
        reason: `input request timed out after ${effectiveTimeoutMs}ms; fail-closed cancellation`,
      }, "expired");
    }, effectiveTimeoutMs);
    timer.unref?.();

    let cleanupAbortListener: () => void = () => undefined;
    const onAbort = () => {
      const reason = input.signal.reason;
      this.resolveCas(requestId, {
        answer: "",
        reason: `input request aborted: ${errorMessage(reason)}`,
      }, "cancelled");
    };
    input.signal.addEventListener("abort", onAbort, { once: true });
    cleanupAbortListener = () => input.signal.removeEventListener("abort", onAbort);

    const record: PendingInputRecord = {
      requestId,
      sessionId: session.id,
      ...(session.activeTurnId ? { turnId: session.activeTurnId } : {}),
      createdAt,
      question: input.question,
      ...(input.schema ? { schema: input.schema } : {}),
      timeoutMs: effectiveTimeoutMs,
      status: "pending",
      timer,
      resolveAnswer,
      rejectAnswer,
      cleanupAbortListener,
    };
    this.pending.set(requestId, record);
    this.emit(session.id, "input.requested", {
      requestId,
      sessionId: session.id,
      ...(record.turnId ? { turnId: record.turnId } : {}),
      createdAt,
      timeoutMs: effectiveTimeoutMs,
      question: input.question,
      ...(input.schema ? { schema: input.schema } : {}),
    });
    if (input.signal.aborted) onAbort();
    return promise;
  }

  respond(requestId: string, answer: string, clientId?: string): InputRespondResult {
    const won = this.resolveCas(requestId, { answer }, "resolved", clientId);
    if (won) return { status: "resolved", resolution: won };
    const existing = this.resolved.get(requestId);
    if (existing) return { status: "already_resolved", resolution: existing };
    return { status: "not_found" };
  }

  cancelSessionTurn(sessionId: string, turnId: string, reason: string): number {
    let count = 0;
    for (const record of [...this.pending.values()]) {
      if (record.sessionId !== sessionId || record.turnId !== turnId) continue;
      if (this.resolveCas(record.requestId, { answer: "", reason }, "cancelled")) count++;
    }
    return count;
  }

  cancelSession(sessionId: string, reason: string): number {
    let count = 0;
    for (const record of [...this.pending.values()]) {
      if (record.sessionId !== sessionId) continue;
      if (this.resolveCas(record.requestId, { answer: "", reason }, "cancelled")) count++;
    }
    return count;
  }

  cancelAll(reason: string): number {
    let count = 0;
    for (const requestId of [...this.pending.keys()]) {
      if (this.resolveCas(requestId, { answer: "", reason }, "cancelled")) count++;
    }
    return count;
  }

  pendingCount(): number {
    return this.pending.size;
  }

  private resolveCas(
    requestId: string,
    outcome: { answer: string; reason?: string },
    status: "resolved" | "expired" | "cancelled",
    clientId?: string,
  ): InputResolution | null {
    const record = this.pending.get(requestId);
    if (!record || record.status !== "pending") return null;
    // CAS commit point. Everything after this line is a consequence of the one
    // successful transition and cannot be claimed by another responder/timeout.
    record.status = status;
    this.pending.delete(requestId);
    clearTimeout(record.timer);
    record.cleanupAbortListener();
    const resolution: InputResolution = {
      requestId,
      answer: outcome.answer,
      status,
      at: nowIso(),
      ...(clientId ? { resolvedBy: clientId } : {}),
      ...(outcome.reason ? { reason: outcome.reason } : {}),
    };
    this.rememberResolution(resolution);
    this.emit(record.sessionId, "input.resolved", {
      requestId,
      sessionId: record.sessionId,
      ...(record.turnId ? { turnId: record.turnId } : {}),
      resolution,
    });
    if (status === "resolved") {
      record.resolveAnswer(outcome.answer);
    } else {
      record.rejectAnswer(inputError(outcome.reason ?? `input request ${status}`));
    }
    return resolution;
  }

  private rememberResolution(resolution: InputResolution): void {
    this.resolved.set(resolution.requestId, resolution);
    // Bounded memory for long-lived daemons, matching the approval broker.
    const maxResolved = 4096;
    while (this.resolved.size > maxResolved) {
      const oldest = this.resolved.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.resolved.delete(oldest);
    }
  }
}
