import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { ConfigManager } from "../../config/src/index";
import type { PermissionRequestInput, PermissionRequestResult } from "../../permissions/src/index";
import { createAgentRuntime, type AgentRuntime, type RuntimeAskUserHandler, type RuntimePermissionRequestHandler } from "../../runtime/src/index";
import type { EventsSinceResult, SessionSummary, StoredSessionEvent } from "../../sessions/src/index";
import {
  errorMessage,
  nowIso,
  randomId,
  REASONING_EFFORT_VALUES,
  type AgentEvent,
  type SessionRecord,
  type TurnResult,
  type UserContentPart,
  userContentHasImages,
} from "../../shared/src/index";
import { ApprovalBroker } from "./approval";
import { constantTimeTokenEqual, daemonEndpointForHome, ensureDaemonToken } from "./endpoint";
import { InputBroker } from "./input";
import { encodeDaemonFrame, NdjsonFrameDecoder, parseDaemonFrame } from "./frames";
import { acquireDaemonLock, DaemonAlreadyRunningError, type DaemonLockHandle } from "./lifecycle";
import {
  DAEMON_PROTOCOL_VERSION,
  DAEMON_VERSION,
  DEFAULT_APPROVAL_TIMEOUT_MS,
  DEFAULT_ATTACH_REPLAY_BUFFER_SIZE,
  DEFAULT_HANDSHAKE_TIMEOUT_MS,
  DEFAULT_INPUT_TIMEOUT_MS,
  DEFAULT_MAX_FRAME_BYTES,
  DEFAULT_RESYNC_TAIL_EVENTS,
  DEFAULT_STREAM_BUFFER_SIZE,
  DaemonRpcError,
  errorShape,
  type DaemonEventEnvelope,
  type DaemonFrame,
  type DaemonHelloResult,
} from "./types";

export interface DaemonRuntimeFactoryInput {
  homeDir: string;
  cwd: string;
  permissionRequest: RuntimePermissionRequestHandler;
  askUser: RuntimeAskUserHandler;
}

export type DaemonRuntimeFactory = (input: DaemonRuntimeFactoryInput) => AgentRuntime;

export interface YanhuoDaemonOptions {
  homeDir?: string;
  cwd?: string;
  runtimeFactory?: DaemonRuntimeFactory;
  approvalTimeoutMs?: number;
  inputTimeoutMs?: number;
  streamBufferSize?: number;
  resyncTailEvents?: number;
  /** Test/embedding knob for the bounded per-attach live replay buffer. Default 4096 events. */
  attachReplayBufferSize?: number;
  maxFrameBytes?: number;
  handshakeTimeoutMs?: number;
  drainTimeoutMs?: number;
  lockStaleMs?: number;
  startupGraceMs?: number;
  daemonLockHeartbeatIntervalMs?: number;
}

interface ConnectionState {
  id: string;
  socket: net.Socket;
  decoder: NdjsonFrameDecoder;
  authenticated: boolean;
  clientName: string | null;
  handshakeTimer: NodeJS.Timeout;
  subscriptions: Set<string>;
}

interface Subscription {
  id: string;
  sessionId: string;
  connection: ConnectionState;
  includeLive: boolean;
  createdAt: string;
  /**
   * Attach replay is post-response. Live broadcasts that race that short window
   * are buffered per subscription so replayed history is never interleaved after
   * newer events. The buffer is bounded; overflow degrades to explicit resync.
   */
  replayState: "replaying" | "live";
  replayBuffer: DaemonEventEnvelope[];
  replayBufferOverflowed: boolean;
}

interface SessionStreamState {
  currentStreamSeq: number;
  durableHighWater: number;
  ring: DaemonEventEnvelope[];
  durablePositions: Map<number, number>;
}

interface PromptStartInfo {
  turnId: string;
  startedSeq: number;
}

type PromptTerminalStatus = "completed" | "cancelled" | "failed";

interface PromptExecution {
  executionId: string;
  sessionId: string;
  text: string;
  contentParts?: UserContentPart[];
  idempotencyKey?: string;
  clientId?: string;
  controller: AbortController;
  startPromise: Promise<PromptStartInfo>;
  resolveStart: (info: PromptStartInfo) => void;
  rejectStart: (error: Error) => void;
  /** True exactly once the durable-start outcome has been resolved or rejected. */
  startSettled: boolean;
  completion?: Promise<TurnResult>;
  turnId?: string;
  startedSeq?: number;
  terminalStatus?: PromptTerminalStatus;
}

interface IdempotencyIndexEntry {
  status: "starting" | "running" | "completed" | "cancelled" | "failed" | "interrupted";
  turnId?: string;
  startedSeq?: number;
  execution?: PromptExecution;
}

interface AttachResult {
  result: Record<string, unknown>;
  afterResponse: () => void;
}

type CorePromptSeam = {
  prompt(sessionId: string, text: string, options: Record<string, unknown>): Promise<TurnResult>;
  steer?: (sessionId: string, text: string, options?: { expectedTurnId?: string; queueWhenIdle?: boolean }) => unknown;
};

type SessionMcpServerConfig = Parameters<AgentRuntime["registerSessionMcpServers"]>[1][number];

const PERMISSION_MODE_VALUES = ["plan", "default", "acceptEdits", "bypassPermissions"] as const;
const MCP_TRANSPORT_VALUES = ["stdio", "http", "streamable-http", "sse"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function requiredString(params: Record<string, unknown>, name: string): string {
  const value = params[name];
  if (typeof value !== "string" || !value) throw new DaemonRpcError("INVALID_PARAMS", `${name} must be a non-empty string`);
  return value;
}

function optionalString(params: Record<string, unknown>, name: string): string | undefined {
  const value = params[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new DaemonRpcError("INVALID_PARAMS", `${name} must be a string`);
  return value;
}

function parsePromptContentParts(value: unknown): UserContentPart[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new DaemonRpcError("INVALID_PARAMS", "contentParts must be an array");
  const parts: UserContentPart[] = [];
  for (const item of value) {
    if (!isRecord(item) || (item.type !== "text" && item.type !== "image")) {
      throw new DaemonRpcError("INVALID_PARAMS", "contentParts entries must be text or image objects");
    }
    if (item.type === "text") {
      if (typeof item.text !== "string") throw new DaemonRpcError("INVALID_PARAMS", "text content part requires text");
      parts.push({ type: "text", text: item.text });
      continue;
    }
    if (typeof item.mimeType !== "string" || typeof item.sha256 !== "string" || typeof item.blobRef !== "string" || typeof item.byteLength !== "number") {
      throw new DaemonRpcError("INVALID_PARAMS", "image content part requires mimeType, sha256, byteLength, and blobRef");
    }
    if ("data" in item) throw new DaemonRpcError("INVALID_PARAMS", "image content parts must not include inline base64 data");
    parts.push({
      type: "image",
      mimeType: item.mimeType,
      sha256: item.sha256,
      byteLength: item.byteLength,
      blobRef: item.blobRef,
      ...(typeof item.width === "number" ? { width: item.width } : {}),
      ...(typeof item.height === "number" ? { height: item.height } : {}),
    });
  }
  return parts;
}

const VALID_RPC_SESSION_ID = /^[a-zA-Z0-9][a-zA-Z0-9-_]{7,100}$/;

function requiredSessionId(params: Record<string, unknown>): string {
  const sessionId = requiredString(params, "sessionId");
  if (!VALID_RPC_SESSION_ID.test(sessionId)) throw new DaemonRpcError("INVALID_PARAMS", "sessionId is not a valid session id");
  return sessionId;
}

function validateEnumValue(value: string, allowed: readonly string[], name: string): void {
  if (!allowed.includes(value)) {
    throw new DaemonRpcError("INVALID_PARAMS", `${name} must be one of: ${allowed.join(", ")}`);
  }
}

function nonNegativeInteger(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function wait(ms: number): Promise<"timeout"> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), ms);
    timer.unref?.();
  });
}

function approvalTimeoutFromEnv(): number | null {
  const raw = process.env.YANHUO_DAEMON_APPROVAL_TIMEOUT_MS;
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null;
}

function inputTimeoutFromEnv(): number | null {
  const raw = process.env.YANHUO_DAEMON_INPUT_TIMEOUT_MS;
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null;
}

function isApprovalControlKind(kind: string): boolean {
  return kind === "approval.requested" || kind === "approval.resolved";
}

function isInputControlKind(kind: string): boolean {
  return kind === "input.requested" || kind === "input.resolved";
}

function isSessionControlKind(kind: string): boolean {
  return isApprovalControlKind(kind) || isInputControlKind(kind);
}

/**
 * Persistent local daemon. The transport is real node:net IPC (Windows named
 * pipe or POSIX unix socket); no part of the protocol depends on in-process
 * objects, so tests exercise the same bytes a CLI/desktop client receives.
 */
export class YanhuoDaemon {
  readonly homeDir: string;
  readonly cwd: string;
  readonly endpoint: string;
  readonly token: string;
  readonly instanceId = randomId("daemon", 8);
  private readonly options: YanhuoDaemonOptions;
  private readonly maxFrameBytes: number;
  private readonly handshakeTimeoutMs: number;
  private readonly streamBufferSize: number;
  private readonly resyncTailEvents: number;
  private readonly attachReplayBufferSize: number;
  private readonly drainTimeoutMs: number;
  private readonly approvals: ApprovalBroker;
  private readonly inputs: InputBroker;
  private runtime!: AgentRuntime;
  private server: net.Server | null = null;
  private lock: DaemonLockHandle | null = null;
  private readonly sockets = new Set<net.Socket>();
  private readonly connections = new Map<net.Socket, ConnectionState>();
  private readonly subscriptions = new Map<string, Subscription>();
  private readonly streams = new Map<string, SessionStreamState>();
  private readonly pendingApprovalEvents = new Map<string, Map<string, DaemonEventEnvelope>>();
  private readonly pendingInputEvents = new Map<string, Map<string, DaemonEventEnvelope>>();
  private readonly idempotency = new Map<string, Map<string, IdempotencyIndexEntry>>();
  private readonly pendingPromptStarts = new Map<string, PromptExecution[]>();
  private readonly promptCompletions = new Set<Promise<unknown>>();
  private readonly promptExecutions = new Set<PromptExecution>();
  private readonly activeTurns = new Map<string, Set<string>>();
  private coreUnsubscribe: (() => void) | null = null;
  private startedAt = "";
  private draining = false;
  private stopped = false;
  private endpointOwned = false;
  private endpointIdentity: { dev: number; ino: number } | null = null;
  private shutdownPromise: Promise<void> | null = null;

  private constructor(options: YanhuoDaemonOptions, homeDir: string, token: string) {
    this.options = options;
    this.homeDir = homeDir;
    this.cwd = path.resolve(options.cwd ?? process.cwd());
    this.endpoint = daemonEndpointForHome(homeDir);
    this.token = token;
    this.maxFrameBytes = Math.max(1024, Math.floor(options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES));
    this.handshakeTimeoutMs = Math.max(100, Math.floor(options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS));
    this.streamBufferSize = Math.max(16, Math.floor(options.streamBufferSize ?? DEFAULT_STREAM_BUFFER_SIZE));
    this.resyncTailEvents = Math.max(1, Math.floor(options.resyncTailEvents ?? DEFAULT_RESYNC_TAIL_EVENTS));
    this.attachReplayBufferSize = Math.max(1, Math.floor(options.attachReplayBufferSize ?? DEFAULT_ATTACH_REPLAY_BUFFER_SIZE));
    this.drainTimeoutMs = Math.max(0, Math.floor(options.drainTimeoutMs ?? 30000));
    this.approvals = new ApprovalBroker({
      timeoutMs: options.approvalTimeoutMs ?? approvalTimeoutFromEnv() ?? DEFAULT_APPROVAL_TIMEOUT_MS,
      emit: (sessionId, kind, data) => this.emitTransient(sessionId, kind, data),
    });
    this.inputs = new InputBroker({
      timeoutMs: options.inputTimeoutMs ?? inputTimeoutFromEnv() ?? DEFAULT_INPUT_TIMEOUT_MS,
      emit: (sessionId, kind, data) => this.emitTransient(sessionId, kind, data),
    });
  }

  static async start(options: YanhuoDaemonOptions = {}): Promise<YanhuoDaemon> {
    const homeDir = path.resolve(options.homeDir ?? new ConfigManager().homeDir);
    const token = ensureDaemonToken(homeDir);
    const daemon = new YanhuoDaemon(options, homeDir, token);
    await daemon.startInternal();
    return daemon;
  }

  get isDraining(): boolean {
    return this.draining;
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  private async startInternal(): Promise<void> {
    this.lock = await acquireDaemonLock({
      homeDir: this.homeDir,
      endpoint: this.endpoint,
      authToken: this.token,
      ...(this.options.lockStaleMs !== undefined ? { staleMs: this.options.lockStaleMs } : {}),
      ...(this.options.startupGraceMs !== undefined ? { startupGraceMs: this.options.startupGraceMs } : {}),
      ...(this.options.daemonLockHeartbeatIntervalMs !== undefined ? { heartbeatIntervalMs: this.options.daemonLockHeartbeatIntervalMs } : {}),
    });
    try {
      await this.cleanStaleEndpoint();
      const permissionRequest: RuntimePermissionRequestHandler = async (session: SessionRecord, request: PermissionRequestInput): Promise<PermissionRequestResult> =>
        this.approvals.request(session, request);
      const askUser: RuntimeAskUserHandler = async (input) => this.inputs.request(input);
      const factory = this.options.runtimeFactory ?? ((input: DaemonRuntimeFactoryInput) => createAgentRuntime({
        homeDir: input.homeDir,
        cwd: input.cwd,
        permissionRequest: input.permissionRequest,
        askUser: input.askUser,
      }));
      this.runtime = factory({ homeDir: this.homeDir, cwd: this.cwd, permissionRequest, askUser });
      this.coreUnsubscribe = this.runtime.core.onEvent((event) => this.handleCoreEvent(event));
      this.server = net.createServer((socket) => this.acceptConnection(socket));
      await new Promise<void>((resolve, reject) => {
        const server = this.server!;
        const onError = (error: Error) => reject(error);
        server.once("error", onError);
        server.listen(this.endpoint, () => {
          server.off("error", onError);
          resolve();
        });
      });
      if (process.platform !== "win32") {
        try {
          fs.chmodSync(this.endpoint, 0o600);
        } catch {
          // Socket permission hardening is best-effort on filesystems that do not
          // support chmod; the containing home directory is still user-private.
        }
        try {
          const stat = fs.lstatSync(this.endpoint);
          this.endpointIdentity = { dev: stat.dev, ino: stat.ino };
        } catch {
          this.endpointIdentity = null;
        }
      }
      this.endpointOwned = true;
      this.startedAt = nowIso();
    } catch (error) {
      await this.cleanupFailedStart();
      if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
        throw new DaemonAlreadyRunningError();
      }
      throw error;
    }
  }

  private async cleanupFailedStart(): Promise<void> {
    try {
      if (this.server) {
        const server = this.server;
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } catch {
      // Best-effort startup cleanup.
    }
    try {
      if (this.runtime) await this.runtime.closeAsync();
    } catch {
      // Best-effort startup cleanup.
    }
    this.removeOwnedEndpoint();
    this.lock?.release();
    this.lock = null;
  }

  private async cleanStaleEndpoint(): Promise<void> {
    if (process.platform === "win32") return;
    if (!fs.existsSync(this.endpoint)) return;
    // The singleton lock is already owned here. An endpoint that still answers an
    // authenticated ping belongs to a daemon outside the lock protocol and must
    // not be unlinked; otherwise it is crash residue.
    const { probeDaemon } = await import("./client");
    if (await probeDaemon(this.endpoint, this.token, 650)) {
      throw new DaemonAlreadyRunningError();
    }
    const stat = fs.lstatSync(this.endpoint);
    // Only a real unix socket can be daemon crash residue. A regular file (or
    // anything else) merely occupying the contracted name is user/foreign data
    // and must never be deleted by startup recovery.
    if (!stat.isSocket()) throw new Error(`daemon endpoint path is occupied by a non-socket: ${this.endpoint}`);
    fs.rmSync(this.endpoint, { force: true });
  }

  private acceptConnection(socket: net.Socket): void {
    socket.setNoDelay?.(true);
    const state: ConnectionState = {
      id: randomId("client", 6),
      socket,
      decoder: new NdjsonFrameDecoder(this.maxFrameBytes),
      authenticated: false,
      clientName: null,
      handshakeTimer: setTimeout(() => {
        socket.destroy();
      }, this.handshakeTimeoutMs),
      subscriptions: new Set<string>(),
    };
    state.handshakeTimer.unref?.();
    this.sockets.add(socket);
    this.connections.set(socket, state);
    socket.on("data", (chunk: Buffer) => this.handleSocketData(state, chunk));
    socket.on("error", () => socket.destroy());
    socket.on("close", () => this.cleanupConnection(state));
  }

  private cleanupConnection(state: ConnectionState): void {
    clearTimeout(state.handshakeTimer);
    for (const subscriptionId of [...state.subscriptions]) this.removeSubscription(subscriptionId);
    this.connections.delete(state.socket);
    this.sockets.delete(state.socket);
    state.socket.destroy();
  }

  private handleSocketData(state: ConnectionState, chunk: Buffer): void {
    const decoded = state.decoder.push(chunk);
    if (decoded.oversized) {
      state.socket.destroy();
      return;
    }
    for (const line of decoded.frames) {
      if (state.socket.destroyed) return;
      this.handleFrameLine(state, line);
    }
  }

  private handleFrameLine(state: ConnectionState, line: Buffer): void {
    const parsed = parseDaemonFrame(line);
    if (!parsed.ok) {
      // There is no reliable request id to correlate an error with; malformed
      // framing is a protocol violation and terminates the connection.
      state.socket.destroy();
      return;
    }
    const frame = parsed.frame;
    if (frame.type !== "request") {
      state.socket.destroy();
      return;
    }
    if (!state.authenticated) {
      this.handleUnauthenticatedRequest(state, frame);
      return;
    }
    if (frame.method === "daemon/hello") {
      this.sendResponse(state, frame.id, undefined, { code: "ALREADY_AUTHENTICATED", message: "connection is already authenticated" });
      return;
    }
    void this.dispatchRequest(state, frame.id, frame.method, frame.params ?? {});
  }

  private handleUnauthenticatedRequest(state: ConnectionState, frame: Extract<DaemonFrame, { type: "request" }>): void {
    if (frame.method !== "daemon/hello") {
      this.sendResponseThenClose(state, frame.id, undefined, {
        code: "UNAUTHENTICATED",
        message: "first daemon frame must be daemon/hello",
      });
      return;
    }
    const params = frame.params ?? {};
    if (params.protocolVersion !== DAEMON_PROTOCOL_VERSION) {
      this.sendResponseThenClose(state, frame.id, undefined, {
        code: "PROTOCOL_VERSION_MISMATCH",
        message: `unsupported daemon protocol version: ${String(params.protocolVersion)}`,
      });
      return;
    }
    if (!constantTimeTokenEqual(params.token, this.token)) {
      this.sendResponseThenClose(state, frame.id, undefined, {
        code: "UNAUTHENTICATED",
        message: "invalid daemon token",
      });
      return;
    }
    state.authenticated = true;
    state.clientName = typeof params.clientName === "string" ? params.clientName : null;
    clearTimeout(state.handshakeTimer);
    const result: DaemonHelloResult = {
      version: DAEMON_VERSION,
      pid: process.pid,
      startedAt: this.startedAt,
      protocolVersion: DAEMON_PROTOCOL_VERSION,
      capabilities: {
        incrementalResume: true,
        steering: true,
        approvals: true,
        input: true,
        namedPipe: process.platform === "win32",
        unixSocket: process.platform !== "win32",
      },
    };
    this.sendResponse(state, frame.id, result);
  }

  private async dispatchRequest(state: ConnectionState, id: string, method: string, params: Record<string, unknown>): Promise<void> {
    const afterResponse: Array<() => void> = [];
    try {
      const result = await this.invokeMethod(state, method, params, afterResponse);
      this.sendResponse(state, id, result);
    } catch (error) {
      this.sendResponse(state, id, undefined, errorShape(error));
    }
    for (const task of afterResponse) {
      try {
        task();
      } catch (error) {
        process.stderr.write(`[yanhuo-daemon] post-response task failed: ${errorMessage(error)}\n`);
      }
    }
  }

  private sendResponse(state: ConnectionState, id: string, result?: unknown, error?: { code: string; message: string; data?: Record<string, unknown> }): void {
    if (state.socket.destroyed) return;
    const frame: DaemonFrame = error
      ? { type: "response", id, error }
      : { type: "response", id, result };
    this.sendFrame(state, frame);
  }

  private sendResponseThenClose(state: ConnectionState, id: string, result?: unknown, error?: { code: string; message: string }): void {
    if (state.socket.destroyed) return;
    const frame: DaemonFrame = error
      ? { type: "response", id, error }
      : { type: "response", id, result };
    try {
      state.socket.write(encodeDaemonFrame(frame, this.maxFrameBytes), () => {
        state.socket.end();
      });
    } catch {
      state.socket.destroy();
    }
  }

  private sendFrame(state: ConnectionState, frame: DaemonFrame): void {
    if (state.socket.destroyed || state.socket.writableEnded) return;
    try {
      state.socket.write(encodeDaemonFrame(frame, this.maxFrameBytes));
    } catch {
      state.socket.destroy();
    }
  }

  private async invokeMethod(
    state: ConnectionState,
    method: string,
    params: Record<string, unknown>,
    afterResponse: Array<() => void>,
  ): Promise<unknown> {
    switch (method) {
      case "daemon/ping":
        return { ok: true, version: DAEMON_VERSION, uptimeMs: this.startedAt ? Math.max(0, Date.now() - Date.parse(this.startedAt)) : 0 };
      case "daemon/status":
        return this.statusResult();
      case "daemon/shutdown":
        return this.methodShutdown(params);
      case "session/list":
        return this.boundedSessionListResult(this.runtime.core.listSessions(optionalString(params, "cwd")));
      case "session/create":
        return this.methodSessionCreate(params);
      case "session/get":
        return this.methodSessionGet(params);
      case "session/events":
        return this.methodSessionEvents(params);
      case "session/fork":
        return this.methodSessionFork(params);
      case "session/update":
        return this.methodSessionUpdate(params);
      case "session/mcp/register":
        return this.methodSessionMcpRegister(params);
      case "session/mcp/list":
        return this.methodSessionMcpList(params);
      case "session/attach": {
        const attached = this.methodSessionAttach(state, params);
        afterResponse.push(attached.afterResponse);
        return attached.result;
      }
      case "session/detach":
        return this.methodSessionDetach(params);
      case "session/prompt":
        return this.methodSessionPrompt(state, params);
      case "session/steer":
        return this.methodSessionSteer(params);
      case "session/cancel":
        return this.methodSessionCancel(params);
      case "approval/respond":
        return this.methodApprovalRespond(state, params);
      case "input/respond":
        return this.methodInputRespond(state, params);
      default:
        throw new DaemonRpcError("METHOD_NOT_FOUND", `unknown daemon method: ${method}`);
    }
  }

  private statusResult(): Record<string, unknown> {
    const activeTurns = [...this.activeTurns.values()].reduce((count, turns) => count + turns.size, 0);
    const clients = [...this.connections.values()].filter((connection) => connection.authenticated).length;
    return {
      pid: process.pid,
      startedAt: this.startedAt,
      draining: this.draining,
      ...this.boundedSessionListResult(this.runtime.core.listSessions()),
      clients,
      activeTurns,
      pendingApprovals: this.approvals.pendingCount(),
      pendingInputs: this.inputs.pendingCount(),
    };
  }

  // Session summaries are small scalars, but several fields are user-controlled
  // and unbounded: titles come from CLI --title or imports, cwd is a real
  // filesystem path (up to ~32K chars on Windows long-path), and model accepts
  // arbitrary strings through session/update. An oversized RPC response destroys
  // the whole connection in sendFrame, so the list is display-capped per field
  // and then measured byte-exactly against the frame budget: entries are halved
  // off the (oldest) tail until the serialized response provably fits — a count
  // heuristic alone cannot deliver that invariant across multibyte titles and
  // degenerate small-frame configs. The full field values stay authoritative on
  // the session record itself, reachable through session/get.
  private boundedSessionListResult(summaries: SessionSummary[]): Record<string, unknown> {
    const budget = this.framePayloadBudgetBytes();
    const bounded = summaries.map((summary) => ({
      ...summary,
      title: summary.title.slice(0, 256),
      cwd: summary.cwd.slice(0, 1024),
      ...(summary.model !== undefined ? { model: summary.model.slice(0, 256) } : {}),
    }));
    const fits = (response: Record<string, unknown>): boolean => Buffer.byteLength(JSON.stringify(response), "utf8") <= budget;
    const fastPath = { sessions: bounded };
    if (fits(fastPath)) return fastPath;
    const build = (entries: typeof bounded): Record<string, unknown> => ({
      sessions: entries,
      sessionsTruncated: true,
      totalSessions: summaries.length,
      message: "session list exceeds the daemon frame budget; results were truncated to the most recent entries",
    });
    let kept = bounded;
    // Floor-halving is load-bearing: ceil(1/2) would pin a single oversized
    // entry in an infinite loop, while floor drives 1 -> 0 and terminates.
    while (kept.length > 0 && !fits(build(kept))) kept = kept.slice(0, kept.length >> 1);
    return build(kept);
  }

  private methodShutdown(params: Record<string, unknown>): Record<string, unknown> {
    if (params.mode !== undefined && params.mode !== "drain" && params.mode !== "now") {
      throw new DaemonRpcError("INVALID_PARAMS", "mode must be drain or now");
    }
    if (params.timeoutMs !== undefined && (typeof params.timeoutMs !== "number" || !Number.isFinite(params.timeoutMs) || params.timeoutMs < 0)) {
      throw new DaemonRpcError("INVALID_PARAMS", "timeoutMs must be a finite non-negative number");
    }
    const mode = params.mode === "now" ? "now" : "drain";
    const timeoutMs = mode === "now" ? 0 : Math.max(0, Math.floor(typeof params.timeoutMs === "number" ? params.timeoutMs : this.drainTimeoutMs));
    this.initiateShutdown(mode, timeoutMs);
    return { accepted: true, draining: true, mode, timeoutMs };
  }

  private methodSessionCreate(params: Record<string, unknown>): Record<string, unknown> {
    if (this.draining) throw new DaemonRpcError("DRAINING", "daemon is draining; session/create is not accepted");
    const input: Record<string, unknown> = {
      cwd: optionalString(params, "cwd") ?? this.cwd,
    };
    for (const name of ["title", "mode", "model", "providerId", "effort"] as const) {
      const value = optionalString(params, name);
      if (value !== undefined) input[name] = value;
    }
    if (params.metadata !== undefined) {
      if (!isRecord(params.metadata)) throw new DaemonRpcError("INVALID_PARAMS", "metadata must be an object");
      input.metadata = params.metadata;
    }
    if (input.mode !== undefined) validateEnumValue(String(input.mode), PERMISSION_MODE_VALUES, "mode");
    if (input.effort !== undefined) validateEnumValue(String(input.effort), REASONING_EFFORT_VALUES, "effort");
    const session = this.runtime.createSession(input as Parameters<AgentRuntime["createSession"]>[0]);
    this.ensureStreamState(session.id, true);
    return { session: this.sessionForDaemonFrames(session) };
  }

  private requireSessionRecord(sessionId: string, cwd?: string): SessionRecord {
    const session = this.runtime.core.loadSession(sessionId, cwd ? { cwd } : {});
    if (!session) throw new DaemonRpcError("SESSION_NOT_FOUND", `unknown session: ${sessionId}`);
    return session;
  }

  private methodSessionGet(params: Record<string, unknown>): Record<string, unknown> {
    const sessionId = requiredSessionId(params);
    const session = this.requireSessionRecord(sessionId, optionalString(params, "cwd"));
    this.ensureStreamState(session.id, true);
    return { session: this.sessionForDaemonFrames(session) };
  }

  private methodSessionEvents(params: Record<string, unknown>): Record<string, unknown> {
    const sessionId = requiredSessionId(params);
    const session = this.requireSessionRecord(sessionId);
    let afterSeq = 0;
    if (params.afterSeq !== undefined) {
      if (typeof params.afterSeq !== "number" || !Number.isInteger(params.afterSeq) || params.afterSeq < 0) {
        throw new DaemonRpcError("INVALID_PARAMS", "afterSeq must be a non-negative integer");
      }
      afterSeq = params.afterSeq;
    }
    let maxEvents = 128;
    if (params.maxEvents !== undefined) {
      if (typeof params.maxEvents !== "number" || !Number.isInteger(params.maxEvents) || params.maxEvents < 1) {
        throw new DaemonRpcError("INVALID_PARAMS", "maxEvents must be a positive integer");
      }
      maxEvents = params.maxEvents;
    }
    maxEvents = Math.min(maxEvents, 1024);
    let maxBytes = 512 * 1024;
    if (params.maxBytes !== undefined) {
      if (typeof params.maxBytes !== "number" || !Number.isInteger(params.maxBytes) || params.maxBytes < 1024) {
        throw new DaemonRpcError("INVALID_PARAMS", "maxBytes must be an integer of at least 1024");
      }
      maxBytes = params.maxBytes;
    }
    maxBytes = Math.min(maxBytes, Math.max(1024, this.maxFrameBytes - 4096));

    const tail = this.runtime.store.readEventsSince(session.id, afterSeq);
    const events: StoredSessionEvent[] = [];
    let bytes = 0;
    for (const event of tail.events) {
      const eventBytes = Buffer.byteLength(JSON.stringify(event), "utf8") + 2;
      if (events.length > 0 && (events.length >= maxEvents || bytes + eventBytes > maxBytes)) break;
      if (events.length === 0 && eventBytes > maxBytes) {
        throw new DaemonRpcError(
          "EVENT_TOO_LARGE",
          `journal event seq=${event.seq} exceeds the daemon frame budget; use a direct local SessionStore for oversized archives`,
          { seq: event.seq, bytes: eventBytes, maxBytes },
        );
      }
      events.push(event);
      bytes += eventBytes;
    }
    const complete = events.length === tail.events.length;
    const nextAfterSeq = events.length ? events[events.length - 1]!.seq : afterSeq;
    let sliceContiguous = true;
    for (let index = 0; index < events.length; index++) {
      if (events[index]!.seq !== afterSeq + index + 1) {
        sliceContiguous = false;
        break;
      }
    }
    return {
      events,
      latestSeq: tail.latestSeq,
      contiguous: complete ? tail.contiguous : sliceContiguous,
      complete,
      nextAfterSeq,
      cursor: this.currentCursor(session.id),
    };
  }

  private methodSessionFork(params: Record<string, unknown>): Record<string, unknown> {
    if (this.draining) throw new DaemonRpcError("DRAINING", "daemon is draining; session/fork is not accepted");
    const sessionId = requiredSessionId(params);
    const cwd = optionalString(params, "cwd");
    const upToMessageId = optionalString(params, "upToMessageId");
    let upToSeq: number | undefined;
    if (params.upToSeq !== undefined) {
      if (typeof params.upToSeq !== "number" || !Number.isInteger(params.upToSeq) || params.upToSeq < 0) {
        throw new DaemonRpcError("INVALID_PARAMS", "upToSeq must be a non-negative integer");
      }
      upToSeq = params.upToSeq;
    }
    const session = this.runtime.core.forkSession(sessionId, {
      ...(cwd ? { cwd } : {}),
      ...(upToMessageId ? { upToMessageId } : {}),
      ...(upToSeq !== undefined ? { upToSeq } : {}),
    });
    this.ensureStreamState(session.id, true);
    return { session: this.sessionForDaemonFrames(session) };
  }

  private methodSessionUpdate(params: Record<string, unknown>): Record<string, unknown> {
    const sessionId = requiredSessionId(params);
    let session = this.requireSessionRecord(sessionId);
    let changed = false;
    const mode = optionalString(params, "mode");
    if (mode !== undefined) {
      validateEnumValue(mode, PERMISSION_MODE_VALUES, "mode");
      session = this.runtime.core.setMode(sessionId, mode as SessionRecord["mode"]);
      changed = true;
    }
    const model = optionalString(params, "model");
    if (model !== undefined) {
      session = this.runtime.core.setModel(sessionId, model);
      changed = true;
    }
    const effort = optionalString(params, "effort");
    if (effort !== undefined) {
      validateEnumValue(effort, REASONING_EFFORT_VALUES, "effort");
      session = this.runtime.core.setEffort(sessionId, effort as SessionRecord["effort"]);
      changed = true;
    }
    if (!changed) throw new DaemonRpcError("INVALID_PARAMS", "session/update requires at least one mutable field");
    return { session: this.sessionForDaemonFrames(session) };
  }

  private async methodSessionMcpRegister(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = requiredSessionId(params);
    this.requireSessionRecord(sessionId);
    if (!Array.isArray(params.configs)) throw new DaemonRpcError("INVALID_PARAMS", "configs must be an array");
    const configs = params.configs.map((entry, index) => {
      if (!isRecord(entry) || typeof entry.name !== "string" || !entry.name) {
        throw new DaemonRpcError("INVALID_PARAMS", `configs[${index}] must be an object with a non-empty name`);
      }
      const copy: Record<string, unknown> = { ...entry };
      const invalid = (detail: string): never => {
        throw new DaemonRpcError("INVALID_PARAMS", `configs[${index}].${detail}`);
      };
      if (copy.type !== undefined && (typeof copy.type !== "string" || !MCP_TRANSPORT_VALUES.includes(copy.type as typeof MCP_TRANSPORT_VALUES[number]))) {
        invalid("type is not a supported MCP transport");
      }
      for (const field of ["command", "cwd", "url", "protocolVersion"] as const) {
        if (copy[field] !== undefined && typeof copy[field] !== "string") invalid(`${field} must be a string`);
      }
      if (copy.args !== undefined && (!Array.isArray(copy.args) || copy.args.some((arg) => typeof arg !== "string"))) {
        invalid("args must be an array of strings");
      }
      for (const field of ["env", "headers"] as const) {
        const value = copy[field];
        if (value !== undefined && (!isRecord(value) || Object.values(value).some((entryValue) => typeof entryValue !== "string"))) {
          invalid(`${field} must be an object with string values`);
        }
      }
      for (const field of ["connectTimeoutMs", "requestTimeoutMs", "reconnectBaseDelayMs", "reconnectMaxDelayMs"] as const) {
        const value = copy[field];
        if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < 0)) invalid(`${field} must be a finite non-negative number`);
      }
      if (copy.capabilities !== undefined && !isRecord(copy.capabilities)) invalid("capabilities must be an object");
      if (copy.clientInfo !== undefined && (
        !isRecord(copy.clientInfo) ||
        typeof copy.clientInfo.name !== "string" ||
        typeof copy.clientInfo.version !== "string"
      )) invalid("clientInfo must contain string name and version fields");
      return copy as unknown as SessionMcpServerConfig;
    });
    const discovery = await this.runtime.registerSessionMcpServers(sessionId, configs);
    return { discovery };
  }

  private methodSessionMcpList(params: Record<string, unknown>): Record<string, unknown> {
    const sessionId = requiredSessionId(params);
    this.requireSessionRecord(sessionId);
    return { configs: this.runtime.sessionMcpServerConfigs(sessionId) };
  }

  private methodSessionDetach(params: Record<string, unknown>): Record<string, unknown> {
    const subscriptionId = requiredString(params, "subscriptionId");
    return { detached: this.removeSubscription(subscriptionId) };
  }

  private async methodSessionPrompt(state: ConnectionState, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.draining) throw new DaemonRpcError("DRAINING", "daemon is draining; session/prompt is not accepted");
    const sessionId = requiredSessionId(params);
    const contentParts = parsePromptContentParts(params.contentParts);
    const text = typeof params.text === "string" ? params.text : "";
    if (!text && !userContentHasImages(contentParts ?? [])) {
      throw new DaemonRpcError("INVALID_PARAMS", "text must be a non-empty string");
    }
    const idempotencyKey = optionalString(params, "idempotencyKey");
    if (idempotencyKey !== undefined && (!idempotencyKey || idempotencyKey.length > 512)) {
      throw new DaemonRpcError("INVALID_PARAMS", "idempotencyKey must be a non-empty string of at most 512 characters");
    }
    const clientId = optionalString(params, "clientId") ?? state.id;
    const session = this.runtime.core.getSession(sessionId);
    if (!session) throw new DaemonRpcError("SESSION_NOT_FOUND", `unknown session: ${sessionId}`);
    this.ensureStreamState(sessionId, true);

    if (idempotencyKey) {
      const existing = this.idempotencyIndex(sessionId).get(idempotencyKey);
      if (existing) return this.idempotentPromptResult(sessionId, existing, true);
      const durable = this.runtime.store.findTurnByIdempotencyKey(sessionId, idempotencyKey);
      if (durable) {
        const entry: IdempotencyIndexEntry = {
          status: durable.status,
          turnId: durable.turnId,
          startedSeq: durable.startedSeq,
        };
        this.idempotencyIndex(sessionId).set(idempotencyKey, entry);
        return this.idempotentPromptResult(sessionId, entry, true);
      }
    }

    let resolveStart!: (info: PromptStartInfo) => void;
    let rejectStart!: (error: Error) => void;
    const startPromise = new Promise<PromptStartInfo>((resolve, reject) => {
      resolveStart = resolve;
      rejectStart = reject;
    });
    const execution: PromptExecution = {
      executionId: randomId("prompt", 6),
      sessionId,
      text,
      ...(contentParts ? { contentParts } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ...(clientId ? { clientId } : {}),
      controller: new AbortController(),
      startPromise,
      resolveStart,
      rejectStart,
      startSettled: false,
    };
    if (idempotencyKey) {
      this.idempotencyIndex(sessionId).set(idempotencyKey, { status: "starting", execution });
    }
    const queue = this.pendingPromptStarts.get(sessionId) ?? [];
    queue.push(execution);
    this.pendingPromptStarts.set(sessionId, queue);
    this.promptExecutions.add(execution);
    this.startPromptExecution(execution);
    const started = await execution.startPromise;
    return {
      turnId: started.turnId,
      deduplicated: false,
      cursor: this.currentCursor(sessionId),
    };
  }

  private async idempotentPromptResult(sessionId: string, entry: IdempotencyIndexEntry, deduplicated: boolean): Promise<Record<string, unknown>> {
    if (!entry.turnId && entry.execution) {
      await entry.execution.startPromise;
    }
    if (!entry.turnId) throw new DaemonRpcError("TURN_NOT_STARTED", "idempotent turn has not durably started");
    return {
      turnId: entry.turnId,
      deduplicated,
      // The dedupe contract only requires turnId, but surfacing the terminal
      // status lets clients distinguish a completed dedupe hit from a cancelled,
      // failed, or crash-interrupted one without re-scanning the journal.
      // Backward compatible: pre-v0.3.0 clients ignore unknown fields.
      status: entry.status,
      cursor: this.currentCursor(sessionId),
    };
  }

  private idempotencyIndex(sessionId: string): Map<string, IdempotencyIndexEntry> {
    let index = this.idempotency.get(sessionId);
    if (!index) {
      index = new Map<string, IdempotencyIndexEntry>();
      this.idempotency.set(sessionId, index);
    }
    return index;
  }

  private startPromptExecution(execution: PromptExecution): void {
    const options: Record<string, unknown> = { signal: execution.controller.signal };
    if (execution.idempotencyKey) {
      // Core/C2 integration seam: current v0.2 AgentCore ignores unknown options,
      // while the v0.3 core can consume idempotencyKey and persist it atomically in
      // turn.started. Daemon-level dedupe below is correct even before that hook exists.
      options.idempotencyKey = execution.idempotencyKey;
    }
    if (execution.contentParts) options.contentParts = execution.contentParts;
    options.yanhuoDaemonExecutionId = execution.executionId;
    let completion: Promise<TurnResult>;
    try {
      completion = (this.runtime.core as unknown as CorePromptSeam).prompt(execution.sessionId, execution.text, options);
    } catch (error) {
      completion = Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    execution.completion = completion;
    const tracked = completion.catch(() => undefined);
    this.promptCompletions.add(tracked);
    void completion.then(
      (result) => this.finishPromptExecution(execution, result),
      (error) => this.failPromptExecution(execution, error),
    ).finally(() => {
      this.promptCompletions.delete(tracked);
      this.promptExecutions.delete(execution);
      if (execution.turnId) this.activeTurnSet(execution.sessionId).delete(execution.turnId);
    });
  }

  private finishPromptExecution(execution: PromptExecution, result: TurnResult): void {
    const status: PromptTerminalStatus = result.stopReason === "cancelled" ? "cancelled" : result.stopReason === "error" ? "failed" : "completed";
    execution.terminalStatus = status;
    if (!execution.turnId) {
      // A completion is execution-scoped: it can only describe this prompt, never
      // a different prompt queued behind it in the same session. If the runtime
      // finished before making turn.started durable (the cancellation/startup
      // window), this execution was never accepted and its own start RPC must be
      // settled here. Session-wide turn.failed/turn.cancelled events must not do
      // this job: they carry the finished turn's id, not the queued execution's.
      this.rejectUnstartedPromptExecution(execution, new Error(`turn ended before durable start: ${result.stopReason}`));
      return;
    }
    if (execution.idempotencyKey) {
      const entry = this.idempotencyIndex(execution.sessionId).get(execution.idempotencyKey);
      if (entry && entry.execution === execution) {
        entry.status = status;
        entry.turnId = execution.turnId;
        if (execution.startedSeq !== undefined) entry.startedSeq = execution.startedSeq;
      }
    }
  }

  private failPromptExecution(execution: PromptExecution, error: unknown): void {
    const failure = error instanceof Error ? error : new Error(String(error));
    execution.terminalStatus = "failed";
    if (!execution.turnId) {
      this.rejectUnstartedPromptExecution(execution, failure);
      return;
    }
    if (execution.idempotencyKey) {
      const entry = this.idempotencyIndex(execution.sessionId).get(execution.idempotencyKey);
      if (entry && entry.execution === execution) entry.status = "failed";
    }
  }

  private rejectUnstartedPromptExecution(execution: PromptExecution, error: Error): void {
    if (execution.startSettled) return;
    execution.startSettled = true;
    this.removePendingPromptStart(execution);
    execution.rejectStart(error);
    if (execution.idempotencyKey) {
      const index = this.idempotencyIndex(execution.sessionId);
      // Never delete a replacement entry created by a truthful retry. Unstarted
      // executions normally cannot overlap for one key, but the ownership check
      // keeps settlement execution-scoped even under a future core regression.
      if (index.get(execution.idempotencyKey)?.execution === execution) index.delete(execution.idempotencyKey);
    }
  }

  private removePendingPromptStart(execution: PromptExecution): void {
    const queue = this.pendingPromptStarts.get(execution.sessionId);
    if (!queue) return;
    const index = queue.indexOf(execution);
    if (index >= 0) queue.splice(index, 1);
    if (!queue.length) this.pendingPromptStarts.delete(execution.sessionId);
  }

  private async methodSessionSteer(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.draining) throw new DaemonRpcError("DRAINING", "daemon is draining; session/steer is not accepted");
    const sessionId = requiredSessionId(params);
    const text = requiredString(params, "text");
    if (!text.trim()) throw new DaemonRpcError("INVALID_PARAMS", "text must not be empty");
    const expectedTurnId = optionalString(params, "expectedTurnId");
    if (params.queueWhenIdle !== undefined && typeof params.queueWhenIdle !== "boolean") {
      throw new DaemonRpcError("INVALID_PARAMS", "queueWhenIdle must be a boolean");
    }
    this.requireSessionRecord(sessionId);
    const steer = (this.runtime.core as unknown as CorePromptSeam).steer;
    if (typeof steer !== "function") {
      throw new DaemonRpcError(
        "UNSUPPORTED",
        "mid-turn steering is not supported by the installed AgentCore integration yet",
        { requiredCoreFeature: "AgentCore.steer" },
      );
    }
    const result = await steer.call(this.runtime.core, sessionId, text, {
      ...(expectedTurnId ? { expectedTurnId } : {}),
      ...(typeof params.queueWhenIdle === "boolean" ? { queueWhenIdle: params.queueWhenIdle } : {}),
    });
    if (!isRecord(result)) throw new DaemonRpcError("INTERNAL_ERROR", "AgentCore.steer returned an invalid result");
    if (result.status === "stale_turn") {
      throw new DaemonRpcError("STALE_TURN", "expectedTurnId does not match the active turn");
    }
    if (typeof result.injectionId !== "string" || !result.injectionId) {
      throw new DaemonRpcError("INTERNAL_ERROR", "AgentCore.steer did not return an injectionId");
    }
    return {
      queued: result.status !== "no_active_turn",
      injectionId: result.injectionId,
      ...(typeof result.status === "string" ? { status: result.status } : {}),
      ...(typeof result.activeTurnId === "string" ? { activeTurnId: result.activeTurnId } : {}),
      ...(typeof result.queueLength === "number" ? { queueLength: result.queueLength } : {}),
    };
  }

  private methodSessionCancel(params: Record<string, unknown>): Record<string, unknown> {
    const sessionId = requiredSessionId(params);
    this.requireSessionRecord(sessionId);
    // A turn waiting in a control-plane broker cannot reach its terminal core
    // event while that promise itself is still pending. Cancel brokers eagerly
    // and before tripping the core abort signal; otherwise the signal's abort
    // listener would win the CAS anonymously and session/cancel could neither
    // report nor fan out the explicit cancellation it was asked to perform.
    const cancelledApprovals = this.approvals.cancelSession(sessionId, "cancelled by session/cancel");
    const cancelledInputs = this.inputs.cancelSession(sessionId, "cancelled by session/cancel");
    const coreCancelled = this.runtime.core.cancel(sessionId);
    let aborted = 0;
    for (const execution of [...this.promptExecutions]) {
      if (execution.sessionId !== sessionId || execution.terminalStatus) continue;
      execution.controller.abort(new Error("cancelled by session/cancel"));
      aborted++;
    }
    return { cancelled: coreCancelled || aborted > 0 || cancelledApprovals > 0 || cancelledInputs > 0, abortedPrompts: aborted, cancelledApprovals, cancelledInputs };
  }

  private methodApprovalRespond(state: ConnectionState, params: Record<string, unknown>): Record<string, unknown> {
    const requestId = requiredString(params, "requestId");
    if (!isRecord(params.decision) || typeof params.decision.allowed !== "boolean") {
      throw new DaemonRpcError("INVALID_PARAMS", "decision.allowed must be a boolean");
    }
    const scope = params.decision.scope;
    if (scope !== "once" && scope !== "session" && scope !== "rejected" && scope !== "cancelled") {
      throw new DaemonRpcError("INVALID_PARAMS", "decision.scope is invalid");
    }
    if (params.decision.reason !== undefined && typeof params.decision.reason !== "string") {
      throw new DaemonRpcError("INVALID_PARAMS", "decision.reason must be a string when provided");
    }
    if (params.decision.allowed === true && (scope === "rejected" || scope === "cancelled")) {
      throw new DaemonRpcError("INVALID_PARAMS", "an allowed approval cannot use a rejected or cancelled scope");
    }
    const result = this.approvals.respond(requestId, {
      allowed: params.decision.allowed,
      scope,
      ...(typeof params.decision.reason === "string" ? { reason: params.decision.reason } : {}),
    }, state.id);
    return {
      status: result.status,
      ...(result.resolution ? { resolution: result.resolution } : {}),
    };
  }

  private methodInputRespond(state: ConnectionState, params: Record<string, unknown>): Record<string, unknown> {
    const requestId = requiredString(params, "requestId");
    if (typeof params.answer !== "string") {
      throw new DaemonRpcError("INVALID_PARAMS", "answer must be a string");
    }
    const answerBytes = Buffer.byteLength(params.answer, "utf8");
    if (answerBytes > 64 * 1024) {
      throw new DaemonRpcError("INVALID_PARAMS", "answer must be at most 64 KiB encoded as UTF-8", { bytes: answerBytes, maxBytes: 64 * 1024 });
    }
    const result = this.inputs.respond(requestId, params.answer, state.id);
    return {
      status: result.status,
      ...(result.resolution ? { resolution: result.resolution } : {}),
    };
  }

  private methodSessionAttach(state: ConnectionState, params: Record<string, unknown>): AttachResult {
    const sessionId = requiredSessionId(params);
    const session = this.runtime.core.getSession(sessionId);
    if (!session) throw new DaemonRpcError("SESSION_NOT_FOUND", `unknown session: ${sessionId}`);
    const framedSession = this.sessionForDaemonFrames(session);
    const stream = this.ensureStreamState(sessionId, true);
    if (params.includeLive !== undefined && typeof params.includeLive !== "boolean") {
      throw new DaemonRpcError("INVALID_PARAMS", "includeLive must be a boolean");
    }
    const includeLive = params.includeLive !== false;
    const subscription: Subscription = {
      id: randomId("sub", 8),
      sessionId,
      connection: state,
      includeLive,
      createdAt: nowIso(),
      replayState: "replaying",
      replayBuffer: [],
      replayBufferOverflowed: false,
    };

    const latestSeq = this.runtime.store.lastSeq(sessionId, { fresh: true });
    let journalCursor = 0;
    let streamCursor = 0;
    let validCursor = true;
    let resyncReason: string | null = null;
    const hasAfterSeq = params.afterSeq !== undefined;
    const hasCursor = params.cursor !== undefined;
    if (hasAfterSeq && hasCursor) throw new DaemonRpcError("INVALID_PARAMS", "pass either afterSeq or cursor, not both");
    if (hasAfterSeq) {
      if (!nonNegativeInteger(params.afterSeq)) {
        validCursor = false;
        resyncReason = "afterSeq is not a non-negative integer";
      } else {
        journalCursor = params.afterSeq as number;
      }
    } else if (hasCursor) {
      if (!isRecord(params.cursor) || !nonNegativeInteger(params.cursor.journalSeq) || !nonNegativeInteger(params.cursor.streamSeq)) {
        validCursor = false;
        resyncReason = "cursor shape is invalid";
      } else {
        journalCursor = params.cursor.journalSeq as number;
        streamCursor = params.cursor.streamSeq as number;
        if (typeof params.cursor.daemonInstanceId === "string" && params.cursor.daemonInstanceId !== this.instanceId) {
          validCursor = false;
          resyncReason = "cursor belongs to a previous daemon instance";
        } else if (!this.streamCoversCursor(stream, streamCursor)) {
          validCursor = false;
          resyncReason = "live stream cursor is outside the retained buffer";
        }
      }
    }
    if (journalCursor > latestSeq) {
      validCursor = false;
      resyncReason = "journal cursor is newer than the journal high-water mark";
    }

    this.subscriptions.set(subscription.id, subscription);
    state.subscriptions.add(subscription.id);

    if (!validCursor) {
      return this.prepareResyncAttach(subscription, session, stream, latestSeq, resyncReason ?? "cursor is stale");
    }

    let since: EventsSinceResult;
    try {
      since = this.runtime.store.readEventsSince(sessionId, journalCursor);
    } catch (error) {
      // Attach must be all-or-nothing. A hard journal error after the
      // subscription was registered must not leave a phantom subscriber that
      // receives events even though the RPC itself failed.
      this.removeSubscription(subscription.id);
      throw error;
    }
    if (!since.contiguous) {
      return this.prepareResyncAttach(subscription, session, stream, latestSeq, "journal is not contiguous at the requested cursor");
    }
    const durable = since.events.map((event) => this.durableReplayEnvelope(sessionId, event));
    // A numeric afterSeq is only a journal high-water mark: it cannot represent
    // a live-stream position, so the contract replays durable events and then
    // starts live delivery anew. Object cursors additionally resume the memory
    // stream. Pending approval/input control events are exempt from includeLive
    // filtering in both forms because control-plane fanout is not discretionary.
    const transient = this.transientReplayWithControlEvents(sessionId, stream, streamCursor, hasCursor, includeLive);
    const result: Record<string, unknown> = {
      subscriptionId: subscription.id,
      session: framedSession,
      cursor: this.currentCursor(sessionId),
      replayComplete: true,
    };
    return {
      result,
      afterResponse: () => this.completeAttachReplay(subscription, session, [durable, transient]),
    };
  }

  private prepareResyncAttach(
    subscription: Subscription,
    session: SessionRecord,
    stream: SessionStreamState,
    latestSeq: number,
    reason: string,
  ): AttachResult {
    const tailAfter = Math.max(0, latestSeq - this.resyncTailEvents);
    let tail: StoredSessionEvent[] = [];
    try {
      tail = this.runtime.store.readEventsSince(session.id, tailAfter).events;
    } catch {
      tail = [];
    }
    const snapshot: DaemonEventEnvelope = {
      sessionId: session.id,
      journalSeq: null,
      streamSeq: stream.currentStreamSeq,
      kind: "session.snapshot",
      transient: true,
      at: nowIso(),
      data: { session: this.sessionForDaemonFrames(session), reason },
    };
    const durable = tail.map((event) => this.durableReplayEnvelope(session.id, event));
    const result: Record<string, unknown> = {
      subscriptionId: subscription.id,
      session: this.sessionForDaemonFrames(session),
      cursor: this.currentCursor(session.id),
      replayComplete: false,
      resyncRequired: true,
      reason,
    };
    return {
      result,
      afterResponse: () => {
        // Pending approvals/input requests are current control-plane state, not
        // discretionary live noise. Replay their original envelopes even when a
        // stale cursor forces a snapshot resync or the bounded transient ring has
        // evicted them.
        this.completeAttachReplay(subscription, session, [[snapshot], this.pendingControlReplay(session.id), durable]);
      },
    };
  }

  /**
   * Finish a post-response attach replay atomically with respect to broadcast
   * ordering. JavaScript cannot interleave core continuations inside this
   * synchronous flush, and any event that already won the race into the small
   * replaying window is emitted after durable/transient replay in original order.
   */
  private completeAttachReplay(subscription: Subscription, session: SessionRecord, batches: DaemonEventEnvelope[][]): void {
    for (const batch of batches) {
      for (const envelope of batch) {
        if (!this.subscriptions.has(subscription.id)) return;
        this.sendEvent(subscription, envelope, true);
      }
    }

    if (!subscription.replayBufferOverflowed) {
      while (subscription.replayBuffer.length) {
        if (!this.subscriptions.has(subscription.id)) return;
        if (subscription.replayBufferOverflowed) break;
        const envelope = subscription.replayBuffer.shift()!;
        this.writeEventToSubscription(subscription, envelope);
      }
    }

    if (subscription.replayBufferOverflowed && this.subscriptions.has(subscription.id)) {
      // The cap means the client can no longer be proven to have every live event
      // from the replay window. Drop the partial buffer and make the loss explicit
      // with control-plane resync state rather than letting memory grow or silently
      // continuing with a gap.
      subscription.replayBuffer = [];
      const snapshot: DaemonEventEnvelope = {
        sessionId: session.id,
        journalSeq: null,
        streamSeq: this.ensureStreamState(session.id, false).currentStreamSeq,
        kind: "session.snapshot",
        transient: true,
        at: nowIso(),
        data: {
          session: this.sessionForDaemonFrames(session),
          reason: "live event buffer overflowed during attach replay; resync required",
          resyncRequired: true,
          replayOverflow: true,
        },
      };
      this.sendEvent(subscription, snapshot, true);
    }

    subscription.replayBuffer = [];
    subscription.replayBufferOverflowed = false;
    subscription.replayState = "live";
  }

  private framePayloadBudgetBytes(): number {
    // Leave headroom for the response/event envelope itself. This mirrors the
    // session/events paging budget rather than letting one payload consume the
    // entire wire frame and fail only after JSON envelope overhead is added.
    return Math.max(1024, this.maxFrameBytes - 4096);
  }

  private sessionForDaemonFrames(session: SessionRecord): SessionRecord | Record<string, unknown> {
    const bytes = Buffer.byteLength(JSON.stringify(session), "utf8");
    const budget = this.framePayloadBudgetBytes();
    if (bytes <= budget) return session;
    // A giant materialized conversation must not make attach impossible merely
    // because the envelope embeds a SessionRecord. Preserve the scalar identity
    // and state fields clients need, make the omission explicit, and leave large
    // journal-derived arrays to paginated session/events access.
    return {
      id: session.id,
      cwd: session.cwd,
      title: session.title.slice(0, 256),
      mode: session.mode,
      model: session.model,
      effort: session.effort,
      effortByModel: { ...(session.effortByModel ?? {}) },
      messages: [],
      todos: [],
      usage: session.usage,
      contextWindow: session.contextWindow,
      status: session.status,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      workspace: session.workspace ?? session.cwd,
      compactionCount: session.compactionCount ?? 0,
      ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
      ...(session.agentId ? { agentId: session.agentId } : {}),
      oversizeOmitted: true,
      originalBytes: bytes,
      frameBudgetBytes: budget,
      message: "session record exceeds the daemon frame budget; large fields such as messages and metadata were omitted",
    };
  }

  private removeSubscription(subscriptionId: string): boolean {
    const subscription = this.subscriptions.get(subscriptionId);
    if (!subscription) return false;
    subscription.connection.subscriptions.delete(subscriptionId);
    subscription.replayBuffer = [];
    subscription.replayBufferOverflowed = false;
    subscription.replayState = "live";
    this.subscriptions.delete(subscriptionId);
    return true;
  }

  private streamCoversCursor(stream: SessionStreamState, streamSeq: number): boolean {
    if (streamSeq > stream.currentStreamSeq) return false;
    if (streamSeq === stream.currentStreamSeq) return true;
    const first = stream.ring[0]?.streamSeq;
    if (first === undefined) return stream.currentStreamSeq === 0 && streamSeq === 0;
    return streamSeq + 1 >= first;
  }

  private transientAfter(stream: SessionStreamState, streamSeq: number): DaemonEventEnvelope[] {
    return stream.ring.filter((envelope) => envelope.transient && envelope.streamSeq > streamSeq);
  }

  private ensureStreamState(sessionId: string, initializeAtCurrentJournal: boolean): SessionStreamState {
    let stream = this.streams.get(sessionId);
    if (!stream) {
      stream = {
        currentStreamSeq: 0,
        durableHighWater: initializeAtCurrentJournal ? this.runtime.store.lastSeq(sessionId, { fresh: true }) : 0,
        ring: [],
        durablePositions: new Map<number, number>(),
      };
      this.streams.set(sessionId, stream);
    }
    return stream;
  }

  private appendStreamEnvelope(
    sessionId: string,
    kind: string,
    data: Record<string, unknown>,
    journalSeq: number | null,
    transient: boolean,
    at = nowIso(),
  ): DaemonEventEnvelope {
    const stream = this.ensureStreamState(sessionId, false);
    const envelope: DaemonEventEnvelope = {
      sessionId,
      journalSeq,
      streamSeq: stream.currentStreamSeq + 1,
      kind,
      transient,
      at,
      data,
    };
    stream.currentStreamSeq = envelope.streamSeq;
    stream.ring.push(envelope);
    if (journalSeq !== null) stream.durablePositions.set(journalSeq, envelope.streamSeq);
    while (stream.ring.length > this.streamBufferSize) {
      const evicted = stream.ring.shift();
      if (evicted?.journalSeq !== null && evicted?.journalSeq !== undefined) stream.durablePositions.delete(evicted.journalSeq);
    }
    return envelope;
  }

  private durableReplayEnvelope(sessionId: string, event: StoredSessionEvent): DaemonEventEnvelope {
    const stream = this.ensureStreamState(sessionId, false);
    return {
      sessionId,
      journalSeq: event.seq,
      // Historical durable replay is ordered by journalSeq. streamSeq remains the
      // current live-memory high-water; strictly increasing memory positions are
      // reserved for events first observed by this daemon instance. This keeps
      // replay from creating cursor gaps for other attached clients.
      streamSeq: stream.durablePositions.get(event.seq) ?? stream.currentStreamSeq,
      kind: event.kind,
      transient: false,
      at: event.at,
      data: event.data,
    };
  }

  private emitTransient(sessionId: string, kind: string, data: Record<string, unknown>, at = nowIso()): DaemonEventEnvelope {
    const envelope = this.appendStreamEnvelope(sessionId, kind, data, null, true, at);
    if (kind === "approval.requested" && typeof data.requestId === "string" && data.requestId) {
      let pending = this.pendingApprovalEvents.get(sessionId);
      if (!pending) {
        pending = new Map<string, DaemonEventEnvelope>();
        this.pendingApprovalEvents.set(sessionId, pending);
      }
      pending.set(data.requestId, envelope);
    } else if (kind === "approval.resolved" && typeof data.requestId === "string") {
      const pending = this.pendingApprovalEvents.get(sessionId);
      pending?.delete(data.requestId);
      if (pending && !pending.size) this.pendingApprovalEvents.delete(sessionId);
    } else if (kind === "input.requested" && typeof data.requestId === "string" && data.requestId) {
      let pending = this.pendingInputEvents.get(sessionId);
      if (!pending) {
        pending = new Map<string, DaemonEventEnvelope>();
        this.pendingInputEvents.set(sessionId, pending);
      }
      pending.set(data.requestId, envelope);
    } else if (kind === "input.resolved" && typeof data.requestId === "string") {
      const pending = this.pendingInputEvents.get(sessionId);
      pending?.delete(data.requestId);
      if (pending && !pending.size) this.pendingInputEvents.delete(sessionId);
    }
    this.broadcastEnvelope(envelope);
    return envelope;
  }

  private pendingApprovalReplay(sessionId: string): DaemonEventEnvelope[] {
    return [...(this.pendingApprovalEvents.get(sessionId)?.values() ?? [])].sort((left, right) => left.streamSeq - right.streamSeq);
  }

  private pendingInputReplay(sessionId: string): DaemonEventEnvelope[] {
    return [...(this.pendingInputEvents.get(sessionId)?.values() ?? [])].sort((left, right) => left.streamSeq - right.streamSeq);
  }

  private pendingControlReplay(sessionId: string): DaemonEventEnvelope[] {
    return [...this.pendingApprovalReplay(sessionId), ...this.pendingInputReplay(sessionId)]
      .sort((left, right) => left.streamSeq - right.streamSeq);
  }

  private transientReplayWithControlEvents(
    sessionId: string,
    stream: SessionStreamState,
    streamCursor: number,
    objectCursor: boolean,
    includeLive: boolean,
  ): DaemonEventEnvelope[] {
    const replay = this.transientAfter(stream, streamCursor).filter((envelope) =>
      (objectCursor && includeLive) || isSessionControlKind(envelope.kind),
    );
    const seen = new Set(replay);
    for (const envelope of this.pendingControlReplay(sessionId)) {
      // Every still-pending approval/input request is current control-plane state
      // for every attach. A stream cursor is merely a replay position, not proof
      // that this particular client ever saw or bridged the request (ACP obtains
      // such a cursor immediately before its first attach). It is far safer for a
      // reattached client to dedupe a repeated requestId than for an unanswered
      // control prompt to be invisible until timeout.
      if (!seen.has(envelope)) {
        seen.add(envelope);
        replay.push(envelope);
      }
    }
    return replay.sort((left, right) => left.streamSeq - right.streamSeq);
  }

  private pumpDurableEvents(sessionId: string): StoredSessionEvent[] {
    const stream = this.ensureStreamState(sessionId, false);
    let since;
    try {
      since = this.runtime.store.readEventsSince(sessionId, stream.durableHighWater);
    } catch (error) {
      process.stderr.write(`[yanhuo-daemon] journal pump failed for ${sessionId}: ${errorMessage(error)}\n`);
      return [];
    }
    if (!since.contiguous) {
      // A daemon must never skip a journal gap and then advertise the later seq as
      // if replay were complete. Keep the high-water unmoved so attach/resync can
      // diagnose the same damage instead of silently losing durable events.
      process.stderr.write(`[yanhuo-daemon] journal pump stopped at non-contiguous durable history for ${sessionId}\n`);
      return [];
    }
    const envelopes: DaemonEventEnvelope[] = [];
    for (const event of since.events) {
      const envelope = this.appendStreamEnvelope(
        sessionId,
        event.kind,
        event.data,
        event.seq,
        false,
        event.at,
      );
      envelopes.push(envelope);
    }
    stream.durableHighWater = Math.max(stream.durableHighWater, since.latestSeq);
    for (const envelope of envelopes) this.broadcastEnvelope(envelope);
    return since.events;
  }

  private broadcastEnvelope(envelope: DaemonEventEnvelope): void {
    for (const subscription of [...this.subscriptions.values()]) {
      if (subscription.sessionId !== envelope.sessionId) continue;
      this.sendEvent(subscription, envelope, false);
    }
  }

  private sendEvent(subscription: Subscription, envelope: DaemonEventEnvelope, replay: boolean): void {
    // includeLive=false suppresses discretionary model/event noise, but approval
    // and input control events are part of the session control plane: every
    // attached client must be able to observe and race the CAS response regardless
    // of that filter.
    const controlEvent = isSessionControlKind(envelope.kind);
    if (!replay && envelope.transient && !subscription.includeLive && !controlEvent) return;
    if (!replay && subscription.replayState === "replaying") {
      if (!subscription.replayBufferOverflowed) {
        if (subscription.replayBuffer.length >= this.attachReplayBufferSize) {
          subscription.replayBufferOverflowed = true;
        } else {
          subscription.replayBuffer.push(envelope);
        }
      }
      return;
    }
    this.writeEventToSubscription(subscription, envelope);
  }

  /**
   * Write one event frame without applying replay buffering. Oversized event
   * payloads are replaced by a small in-order marker instead of destroying the
   * socket: journal content must never permanently brick attach/replay.
   */
  private writeEventToSubscription(subscription: Subscription, envelope: DaemonEventEnvelope): void {
    if (subscription.connection.socket.destroyed) {
      this.removeSubscription(subscription.id);
      return;
    }
    let frame: DaemonFrame = {
      type: "event",
      subscriptionId: subscription.id,
      event: envelope as unknown as Record<string, unknown>,
    };
    let bytes: Buffer;
    try {
      bytes = encodeDaemonFrame(frame, this.maxFrameBytes);
    } catch {
      const originalBytes = Buffer.byteLength(JSON.stringify(frame), "utf8");
      const fallback: DaemonEventEnvelope = {
        ...envelope,
        data: {
          oversizeOmitted: true,
          originalKind: envelope.kind.slice(0, 128),
          originalBytes,
          maxFrameBytes: this.maxFrameBytes,
          message: "event payload exceeded the daemon frame budget and was omitted from replay",
          ...(envelope.kind === "session.snapshot" ? { resyncRequired: true } : {}),
        },
      };
      frame = {
        type: "event",
        subscriptionId: subscription.id,
        event: fallback as unknown as Record<string, unknown>,
      };
      try {
        bytes = encodeDaemonFrame(frame, this.maxFrameBytes);
      } catch {
        // The fallback is intentionally tiny. If pathological envelope metadata
        // still cannot fit, dropping the connection is the only honest outcome.
        subscription.connection.socket.destroy();
        return;
      }
    }
    if (subscription.connection.socket.destroyed || subscription.connection.socket.writableEnded) return;
    subscription.connection.socket.write(bytes);
  }

  private currentCursor(sessionId: string): Record<string, unknown> {
    const stream = this.ensureStreamState(sessionId, false);
    return {
      journalSeq: this.runtime.store.lastSeq(sessionId, { fresh: true }),
      streamSeq: stream.currentStreamSeq,
      daemonInstanceId: this.instanceId,
    };
  }

  private activeTurnSet(sessionId: string): Set<string> {
    let turns = this.activeTurns.get(sessionId);
    if (!turns) {
      turns = new Set<string>();
      this.activeTurns.set(sessionId, turns);
    }
    return turns;
  }

  private handleCoreEvent(event: AgentEvent): void {
    const sessionId = event.sessionId;
    const durableEvents = this.pumpDurableEvents(sessionId);
    if (event.type === "turn.started") {
      const started = durableEvents.find((item) => item.kind === "turn.started" && item.data.turnId === event.turnId);
      this.markPromptStarted(sessionId, event.turnId, started?.seq ?? this.runtime.store.lastSeq(sessionId, { fresh: true }));
    }
    if (event.type === "turn.completed" || event.type === "turn.cancelled" || event.type === "turn.failed") {
      const reason = `turn ended with ${event.type}`;
      this.approvals.cancelSessionTurn(sessionId, event.turnId, reason);
      this.inputs.cancelSessionTurn(sessionId, event.turnId, reason);
    }
    const { type, at } = event;
    const data: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(event)) {
      if (key !== "type" && key !== "sessionId" && key !== "at") data[key] = value;
    }
    this.emitTransient(sessionId, type, data, at);
  }

  private markPromptStarted(sessionId: string, turnId: string, startedSeq: number): void {
    // FIFO is sound because AgentCore serializes each session's prompt chain and
    // executePrompt appends/emits turn.started before its first await. Starts
    // therefore become observable in exactly submission order. The complementary
    // invariant is settlement ownership: an execution is removed from this queue
    // either here, or by its own completion/failure in rejectUnstartedPromptExecution
    // — never by another turn's terminal event. The defensive sweep below should
    // never encounter a settled entry; it only turns a future settlement bug into
    // a bounded cleanup rather than a permanent FIFO misattribution.
    const queue = this.pendingPromptStarts.get(sessionId);
    while (queue?.length && queue[0]!.startSettled) queue.shift();
    const execution = queue?.shift();
    if (!queue?.length) this.pendingPromptStarts.delete(sessionId);
    if (!execution || execution.startSettled) return;
    execution.startSettled = true;
    execution.turnId = turnId;
    execution.startedSeq = startedSeq;
    this.activeTurnSet(sessionId).add(turnId);
    if (execution.idempotencyKey) {
      const entry = this.idempotencyIndex(sessionId).get(execution.idempotencyKey);
      if (entry && entry.execution === execution) {
        entry.status = "running";
        entry.turnId = turnId;
        entry.startedSeq = startedSeq;
      }
    }
    execution.resolveStart({ turnId, startedSeq });
  }

  private initiateShutdown(mode: "drain" | "now", timeoutMs: number): void {
    this.draining = true;
    if (this.shutdownPromise) return;
    this.shutdownPromise = this.shutdownInternal(mode, timeoutMs).catch((error) => {
      process.stderr.write(`[yanhuo-daemon] shutdown failed: ${errorMessage(error)}\n`);
    });
  }

  /** Stop the daemon. Tests and the future CLI both use the same drain path. */
  async stop(options: { mode?: "drain" | "now"; timeoutMs?: number } = {}): Promise<void> {
    const mode = options.mode ?? "now";
    this.initiateShutdown(mode, options.timeoutMs ?? (mode === "now" ? 0 : this.drainTimeoutMs));
    await this.shutdownPromise;
  }

  private async shutdownInternal(mode: "drain" | "now", timeoutMs: number): Promise<void> {
    if (this.stopped) return;
    const effectiveTimeout = mode === "now" ? 0 : timeoutMs;
    if (effectiveTimeout > 0) {
      await this.waitForPromptCompletions(effectiveTimeout);
    }
    const completed = await this.waitForPromptCompletions(0);
    if (!completed) {
      for (const execution of [...this.promptExecutions]) {
        if (!execution.terminalStatus) execution.controller.abort(new Error("daemon shutdown timeout expired"));
      }
      for (const session of this.runtime?.core.openSessions() ?? []) this.runtime.core.cancel(session.id);
      this.approvals.cancelAll("daemon shutdown before approval was resolved");
      this.inputs.cancelAll("daemon shutdown before input was resolved");
      await this.waitForPromptCompletions(Math.min(5000, Math.max(500, effectiveTimeout || 5000)));
    }
    this.approvals.cancelAll("daemon shutdown");
    this.inputs.cancelAll("daemon shutdown");

    try {
      if (this.runtime) {
        // AgentCore is expected to make prompt cancellation cooperative, but a
        // provider/tool can still be non-cooperative. Drain ownership must have a
        // bounded critical section regardless: after the close deadline, release
        // writer locks as crash recovery would and continue transport cleanup.
        // The core close promise remains observable so a late rejection cannot
        // become an unhandled rejection in the daemon process.
        const closeTimeoutMs = Math.min(5000, Math.max(1000, effectiveTimeout || 5000));
        const closeOutcome = this.runtime.closeAsync().then(
          () => "closed" as const,
          (error) => {
            process.stderr.write(`[yanhuo-daemon] runtime close failed: ${errorMessage(error)}\n`);
            return "failed" as const;
          },
        );
        const outcome = await Promise.race([closeOutcome, wait(closeTimeoutMs)]);
        if (outcome === "timeout") {
          process.stderr.write(`[yanhuo-daemon] runtime close timed out after ${closeTimeoutMs}ms; releasing owned session writer locks\n`);
          try {
            this.runtime.store.closeAll();
          } catch (error) {
            process.stderr.write(`[yanhuo-daemon] fallback session lock cleanup failed: ${errorMessage(error)}\n`);
          }
        }
      }
    } finally {
      await this.closeTransport();
      this.stopped = true;
    }
  }

  private async waitForPromptCompletions(timeoutMs: number): Promise<boolean> {
    const pending = [...this.promptCompletions];
    if (!pending.length) return true;
    if (timeoutMs <= 0) return false;
    const result = await Promise.race([
      Promise.allSettled(pending).then(() => "done" as const),
      wait(timeoutMs),
    ]);
    return result === "done";
  }

  private async closeTransport(): Promise<void> {
    let serverClose: Promise<void> | null = null;
    if (this.server) {
      const server = this.server;
      this.server = null;
      serverClose = new Promise<void>((resolve) => {
        const timer = setTimeout(() => resolve(), 1000);
        timer.unref?.();
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    // End rather than immediately destroy client sockets. Responses that were
    // accepted just before shutdown (notably DRAINING errors) are otherwise
    // trivially lost when a named pipe/socket is destroyed while its write is
    // still in libuv's queue. end() preserves write ordering and flushes the
    // final FIN/EOF after those bytes. Run it concurrently with server.close:
    // waiting for close first would otherwise add a needless one-second penalty
    // whenever any client is connected. The short timer is only a backstop for
    // peers that never acknowledge the half-close.
    const sockets = [...this.sockets];
    for (const socket of sockets) {
      try {
        socket.end();
      } catch {
        socket.destroy();
      }
    }
    const destroyTimer = setTimeout(() => {
      for (const socket of sockets) socket.destroy();
    }, 100);
    destroyTimer.unref?.();
    if (serverClose) await serverClose;
    this.sockets.clear();
    this.connections.clear();
    this.subscriptions.clear();
    this.coreUnsubscribe?.();
    this.coreUnsubscribe = null;
    this.removeOwnedEndpoint();
    this.lock?.release();
    this.lock = null;
  }

  private removeOwnedEndpoint(): void {
    if (!this.endpointOwned || process.platform === "win32") return;
    try {
      if (!fs.existsSync(this.endpoint)) return;
      const stat = fs.lstatSync(this.endpoint);
      // The singleton lock prevents cooperative replacement, but a same-user rogue
      // or a crashed/restarted external actor can still replace the filesystem
      // object. Remove only the exact socket inode this daemon bound; never delete
      // somebody else's replacement merely because it occupies the contracted path.
      const owned = this.endpointIdentity && stat.dev === this.endpointIdentity.dev && stat.ino === this.endpointIdentity.ino;
      if (owned && (stat.isSocket() || stat.isFile())) fs.rmSync(this.endpoint, { force: true });
    } catch {
      // Endpoint cleanup is best-effort; stale cleanup runs at the next start.
    }
    this.endpointOwned = false;
    this.endpointIdentity = null;
  }
}

export async function startYanhuoDaemon(options: YanhuoDaemonOptions = {}): Promise<YanhuoDaemon> {
  return YanhuoDaemon.start(options);
}
