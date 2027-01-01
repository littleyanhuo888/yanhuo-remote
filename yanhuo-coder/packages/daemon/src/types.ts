export const DAEMON_PROTOCOL_VERSION = 1;
export const DAEMON_VERSION = "0.3.0";
export const DEFAULT_MAX_FRAME_BYTES = 1024 * 1024;
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 3000;
export const DEFAULT_APPROVAL_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_INPUT_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_STREAM_BUFFER_SIZE = 1024;
export const DEFAULT_RESYNC_TAIL_EVENTS = 256;
export const DEFAULT_ATTACH_REPLAY_BUFFER_SIZE = 4096;

export interface DaemonErrorShape {
  code: string;
  message: string;
  data?: Record<string, unknown>;
}

export interface DaemonRequestFrame {
  type: "request";
  id: string;
  method: string;
  params?: Record<string, unknown>;
}

export interface DaemonResponseFrame {
  type: "response";
  id: string;
  result?: unknown;
  error?: DaemonErrorShape;
}

export interface DaemonEventFrame {
  type: "event";
  subscriptionId: string;
  event: Record<string, unknown>;
}

export type DaemonFrame = DaemonRequestFrame | DaemonResponseFrame | DaemonEventFrame;

export interface DaemonEventEnvelope {
  sessionId: string;
  journalSeq: number | null;
  streamSeq: number;
  kind: string;
  transient: boolean;
  at: string;
  data: Record<string, unknown>;
}

export interface DaemonStreamCursor {
  journalSeq: number;
  streamSeq: number;
  /** Additive restart disambiguator. Older clients may omit it when sending a cursor. */
  daemonInstanceId?: string;
}

export interface DaemonHelloResult {
  version: string;
  pid: number;
  startedAt: string;
  protocolVersion: number;
  capabilities: {
    incrementalResume: boolean;
    steering: boolean;
    approvals: boolean;
    input: boolean;
    namedPipe: boolean;
    unixSocket: boolean;
  };
}

export type ApprovalScope = "once" | "session" | "rejected" | "cancelled";

export interface ApprovalDecisionInput {
  allowed: boolean;
  scope: ApprovalScope;
  reason?: string;
}

export interface ApprovalResolution extends ApprovalDecisionInput {
  requestId: string;
  status: "resolved" | "expired" | "cancelled";
  at: string;
  clientId?: string;
}

export class DaemonRpcError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "DaemonRpcError";
  }
}

export function errorShape(error: unknown): DaemonErrorShape {
  if (error instanceof DaemonRpcError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.data ? { data: error.data } : {}),
    };
  }
  return {
    code: "INTERNAL_ERROR",
    message: error instanceof Error ? error.message : String(error),
  };
}
