import fs from "node:fs";
import path from "node:path";
import {
  ensureSecureDirectory,
  errorMessage,
  nowIso,
  pathWithin,
  pathsEqual,
  randomId,
  readJsonFile,
  realpathSafe,
  writeJsonAtomic,
  type AgentState,
  type ConversationMessage,
  type PermissionMode,
  type ReasoningEffort,
  type SessionRecord,
  type TokenUsage,
} from "../../shared/src/index";
import {
  appendJournalLineDurable,
  JournalAppendError,
  journalFileMaxSeq,
  listArchiveSegments,
  readAllJournalEvents,
  readEventsFile,
  readEventsFileFromOffset,
  repairTornTail,
  rotateJournal,
  type StoredEventKind,
  type StoredSessionEvent,
} from "./journal";
import {
  SNAPSHOT_FILE,
  SNAPSHOT_FORMAT,
  cloneSessionState,
  readSnapshotFile,
  writeSnapshotFile,
  type SessionSnapshot,
} from "./snapshot";
import { copySessionBlobs, readSessionBlob, writeSessionBlob, type SessionBlobWriteResult } from "./blobs";

export type { StoredEventKind, StoredSessionEvent } from "./journal";
export type { SessionSnapshot } from "./snapshot";
export { SNAPSHOT_FORMAT, SNAPSHOT_FILE } from "./snapshot";
export {
  SESSION_BLOBS_DIR,
  copySessionBlobs,
  readSessionBlob,
  resolveSessionBlobPath,
  sessionBlobsDir,
  writeSessionBlob,
  type SessionBlobWriteResult,
} from "./blobs";

export interface CreateSessionInput {
  cwd: string;
  title?: string;
  mode?: PermissionMode;
  model?: string;
  effort?: ReasoningEffort;
  contextWindow?: number | null;
  parentSessionId?: string;
  agentId?: string;
  metadata?: Record<string, unknown>;
}

export interface SessionSummary {
  sessionId: string;
  cwd: string;
  title: string;
  updatedAt: string;
  createdAt: string;
  status: AgentState;
  model?: string;
  messageCount: number;
  parentSessionId?: string;
}

export interface SessionStoreOptions {
  /**
   * Enable the snapshot/checkpoint layer. Default true. When disabled the store
   * behaves like the original full-scan implementation (but still repairs torn tails).
   */
  snapshots?: boolean;
  /**
   * Checkpoint at turn completion once the active journal segment exceeds this many
   * bytes since the last rotation. Default 4 MiB. Compaction always checkpoints.
   */
  snapshotMaxJournalBytes?: number;
  /**
   * Checkpoint at turn completion once at least this many events were journaled since
   * the last snapshot. Default 500.
   */
  snapshotMaxEvents?: number;
  /**
   * Grace period in milliseconds before an unreadable/corrupt writer lock file may be
   * treated as stale. Protects against stealing a lock that a concurrently starting
   * process created but has not finished writing yet. Default 5000.
   */
  lockCorruptGraceMs?: number;
  /**
   * Heartbeat interval for writer locks owned by this store. Default 1000 ms.
   * The timer is unref'ed and only exists while at least one lock is held.
   */
  lockHeartbeatIntervalMs?: number;
  /**
   * Age after which a present heartbeat is considered stale. Default 15000 ms.
   * A lock with no heartbeat field is treated as a legacy lock and falls back to
   * pid liveness alone, preserving pre-v0.3 interoperability.
   */
  lockStaleMs?: number;
  /**
   * Confirmation window before stealing a live-pid heartbeat-stale lock.
   * Default 2500 ms. The synchronous store API cannot await, so contention on
   * such a lock blocks briefly in the acquiring thread; uncontended acquisition
   * never pays this cost.
   */
  lockStealSettleMs?: number;
  /**
   * Grace window for transient lock-file read failures before poisoning the
   * writer. Default 10000 ms. While the lock state is ambiguous the store never
   * appends (so corruption is impossible), but a momentary antivirus/EBUSY/read
   * hiccup — common on Windows — no longer permanently bricks the session.
   * A confirmed foreign token still poisons immediately.
   */
  lockAmbiguityGraceMs?: number;
}

export type IdempotentTurnStatus = "running" | "completed" | "cancelled" | "failed" | "interrupted";

export interface IdempotentTurnLookup {
  turnId: string;
  startedSeq: number;
  completedSeq?: number;
  status: IdempotentTurnStatus;
}

interface SessionIdempotencyIndexState {
  /** Highest journal sequence whose idempotency facts are represented in entries. */
  indexedThroughSeq: number;
  entries: Map<string, IdempotentTurnLookup>;
  byTurnId: Map<string, string>;
  /** Interruption recovery is attributed to the newest unfinished started turn. */
  latestStartedTurnId: string | null;
  latestStartedCompleted: boolean;
}

/** Loud fail-closed error used when this writer discovers that its lock epoch was stolen. */
export class WriterLockLostError extends Error {
  constructor(sessionId: string, readonly reason: string) {
    super(`writer lock ownership lost for session ${sessionId} (${reason}); refusing further journal appends to prevent dual-writer corruption`);
    this.name = "WriterLockLostError";
  }
}

export interface WriterLockMetadata {
  token: string;
  pid: number;
  createdAt: string;
  heartbeatAt: string;
  instanceId: string;
  protocolVersion: number;
  /** Legacy alias retained for readers written before heartbeatAt existed. */
  at: string;
}

export const WRITER_LOCK_PROTOCOL_VERSION = 1;

export interface CheckpointInfo {
  sessionId: string;
  seq: number;
  at: string;
  rotated: boolean;
  archiveFile?: string;
  snapshotFile: string;
}

export interface EventsSinceResult {
  events: StoredSessionEvent[];
  /** High-water seq of the journal, i.e. the position a caught-up reader has reached. */
  latestSeq: number;
  /**
   * True when the returned events form an unbroken chain (afterSeq, latestSeq].
   * False signals journal damage or pruned history a daemon reader must handle
   * (e.g. by resynchronizing from a snapshot).
   */
  contiguous: boolean;
}

const VALID_SESSION_ID = /^[a-zA-Z0-9][a-zA-Z0-9-_]{7,100}$/;
const DEFAULT_SNAPSHOT_MAX_JOURNAL_BYTES = 4 * 1024 * 1024;
const DEFAULT_SNAPSHOT_MAX_EVENTS = 500;
const DEFAULT_LOCK_CORRUPT_GRACE_MS = 5000;
const DEFAULT_LOCK_STEAL_SETTLE_MS = 2500;

function normalizeCwd(cwd: string): string {
  const resolved = path.resolve(cwd);
  return realpathSafe(resolved) ?? resolved;
}

function emptyUsage(): TokenUsage {
  return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
}

function usageAdd(base: TokenUsage, delta: Partial<TokenUsage>): TokenUsage {
  const inputTokens = Math.max(0, base.inputTokens + (delta.inputTokens ?? 0));
  const outputTokens = Math.max(0, base.outputTokens + (delta.outputTokens ?? 0));
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    ...(base.cachedReadTokens || delta.cachedReadTokens
      ? { cachedReadTokens: (base.cachedReadTokens ?? 0) + (delta.cachedReadTokens ?? 0) }
      : {}),
    ...(base.cachedWriteTokens || delta.cachedWriteTokens
      ? { cachedWriteTokens: (base.cachedWriteTokens ?? 0) + (delta.cachedWriteTokens ?? 0) }
      : {}),
  };
}

function cloneMessages(messages: ConversationMessage[]): ConversationMessage[] {
  return JSON.parse(JSON.stringify(messages)) as ConversationMessage[];
}

function defaultSession(input: CreateSessionInput, id: string): SessionRecord {
  const now = nowIso();
  const cwd = normalizeCwd(input.cwd);
  return {
    id,
    cwd,
    title: input.title || "Yanhuo Coder session",
    mode: input.mode ?? "default",
    model: input.model ?? "",
    effort: input.effort ?? "medium",
    effortByModel: {},
    messages: [],
    todos: [],
    usage: emptyUsage(),
    contextWindow: input.contextWindow ?? null,
    status: "idle",
    createdAt: now,
    updatedAt: now,
    workspace: cwd,
    compactionCount: 0,
    ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
    ...(input.agentId ? { agentId: input.agentId } : {}),
    ...(input.metadata ? { metadata: input.metadata } : {}),
  };
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user / higher privilege:
    // it is very much alive, so the lock must be respected rather than reclaimed.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Synchronous bounded sleep for the lock-steal settle window. SessionStore's
 * acquisition API is synchronous throughout the codebase; using Atomics.wait
 * confines the necessary delay to the exceptional contended-acquire path without
 * changing every caller into an async API.
 */
function sleepSync(ms: number): void {
  if (ms <= 0) return;
  const cells = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(cells, 0, 0, ms);
}

/** Apply one journal event to the materialized session state. Shared by full replay and tail replay. */
function applyEvent(session: SessionRecord, event: StoredSessionEvent): void {
  const data = event.data;
  switch (event.kind) {
    case "session.created":
      break;
    case "session.updated": {
      const patch = data.patch as Partial<SessionRecord> | undefined;
      if (patch) {
        Object.assign(session, patch);
        if (patch.messages) session.messages = cloneMessages(patch.messages);
      }
      break;
    }
    case "message.user":
    case "message.assistant":
    case "message.tool": {
      const message = data.message as ConversationMessage | undefined;
      if (message) session.messages.push(message);
      break;
    }
    case "usage": {
      const delta = data.delta as Partial<TokenUsage> | undefined;
      if (data.usage) session.usage = data.usage as TokenUsage;
      else if (delta) session.usage = usageAdd(session.usage, delta);
      break;
    }
    case "state": {
      if (typeof data.status === "string") session.status = data.status as AgentState;
      if (typeof data.activeTurnId === "string") session.activeTurnId = data.activeTurnId;
      if (data.activeTurnId === null) delete session.activeTurnId;
      break;
    }
    case "compaction": {
      if (Array.isArray(data.messages)) session.messages = cloneMessages(data.messages as ConversationMessage[]);
      if (typeof data.compactionCount === "number") session.compactionCount = data.compactionCount;
      break;
    }
    case "forked":
    case "turn.started":
    case "turn.completed":
    case "turn.steered":
    case "checkpoint.started":
    case "checkpoint.completed":
    case "tool.started":
    case "permission":
    case "interruption.recovered":
      break;
  }
  session.updatedAt = event.at;
}

interface RebuildResult {
  session: SessionRecord;
  /** Events available for recovery enrichment (tool.started input/timestamps). Tail-only when a snapshot was used. */
  events: StoredSessionEvent[];
  usedSnapshot: boolean;
  corruptSnapshot: boolean;
}

interface HeldWriterLock {
  token: string;
  createdAt: string;
}

/**
 * Atomic lock rewrite without creating the parent directory. Unlike the generic
 * config-file helper this deliberately fails when the session directory itself
 * was removed: a heartbeat must never resurrect deleted storage.
 */
function rewriteLockFileAtomic(file: string, metadata: WriterLockMetadata): void {
  const temp = path.join(path.dirname(file), `.writer-lock-${process.pid}-${randomId("hb", 4)}.tmp`);
  try {
    const fd = fs.openSync(temp, "wx", 0o600);
    try {
      const buffer = Buffer.from(JSON.stringify(metadata), "utf8");
      let written = 0;
      while (written < buffer.length) {
        const chunk = fs.writeSync(fd, buffer, written, buffer.length - written, null);
        if (chunk <= 0) throw new Error(`short write replacing ${file}`);
        written += chunk;
      }
      if (process.platform !== "win32") fs.fchmodSync(fd, 0o600);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function parseIsoMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export class SessionStore {
  readonly rootDir: string;
  private readonly seqCache = new Map<string, number>();
  private readonly seqCacheStat = new Map<string, { size: number; mtimeMs: number }>();
  private readonly heldLocks = new Map<string, HeldWriterLock>();
  private readonly checkpointDue = new Map<string, "compaction" | "turn.completed">();
  private readonly checkpointSeqs = new Map<string, number>();
  private readonly snapshotSeqCache = new Map<string, { seq: number; size: number; mtimeMs: number }>();
  private readonly snapshotsEnabled: boolean;
  private readonly snapshotMaxJournalBytes: number;
  private readonly snapshotMaxEvents: number;
  private readonly lockCorruptGraceMs: number;
  private readonly lockHeartbeatIntervalMs: number;
  private readonly lockStaleMs: number;
  private readonly lockStealSettleMs: number;
  private readonly lockAmbiguityGraceMs: number;
  private readonly poisonedWriterLocks = new Map<string, string>();
  private readonly ambiguousWriterLockSince = new Map<string, number>();
  private readonly idempotencyIndexes = new Map<string, SessionIdempotencyIndexState>();
  private readonly lockInstanceId = randomId("writer-instance", 8);
  private readonly lockToken = `${process.pid}:${randomId("writer", 16)}`;
  private lockHeartbeatTimer: NodeJS.Timeout | null = null;
  private lastCheckpointErrorValue: string | null = null;

  constructor(rootDir: string, options: SessionStoreOptions = {}) {
    const resolved = path.resolve(rootDir);
    fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
    this.rootDir = realpathSafe(resolved) ?? resolved;
    ensureSecureDirectory(this.rootDir);
    this.snapshotsEnabled = options.snapshots !== false;
    this.snapshotMaxJournalBytes = options.snapshotMaxJournalBytes ?? DEFAULT_SNAPSHOT_MAX_JOURNAL_BYTES;
    this.snapshotMaxEvents = options.snapshotMaxEvents ?? DEFAULT_SNAPSHOT_MAX_EVENTS;
    this.lockCorruptGraceMs = options.lockCorruptGraceMs ?? DEFAULT_LOCK_CORRUPT_GRACE_MS;
    this.lockHeartbeatIntervalMs = Math.max(1, Math.floor(options.lockHeartbeatIntervalMs ?? 1000));
    this.lockStaleMs = Math.max(1, Math.floor(options.lockStaleMs ?? 15000));
    this.lockStealSettleMs = Math.max(0, Math.floor(options.lockStealSettleMs ?? DEFAULT_LOCK_STEAL_SETTLE_MS));
    this.lockAmbiguityGraceMs = Math.max(0, Math.floor(options.lockAmbiguityGraceMs ?? 10000));
  }

  private assertId(sessionId: string): void {
    if (!VALID_SESSION_ID.test(sessionId)) throw new Error(`invalid session id: ${sessionId}`);
  }

  sessionDir(sessionId: string): string {
    this.assertId(sessionId);
    const dir = path.join(this.rootDir, sessionId);
    if (!pathWithin(this.rootDir, dir)) throw new Error("session path escapes store");
    return dir;
  }

  eventsFile(sessionId: string): string {
    return path.join(this.sessionDir(sessionId), "events.jsonl");
  }

  metaFile(sessionId: string): string {
    return path.join(this.sessionDir(sessionId), "meta.json");
  }

  lockFile(sessionId: string): string {
    return path.join(this.sessionDir(sessionId), "writer.lock");
  }

  snapshotFile(sessionId: string): string {
    return path.join(this.sessionDir(sessionId), SNAPSHOT_FILE);
  }

  writeImageBlob(sessionId: string, bytes: Buffer, mimeType: string): SessionBlobWriteResult {
    return writeSessionBlob(this.sessionDir(sessionId), bytes, mimeType);
  }

  readImageBlob(sessionId: string, blobRef: string): Buffer {
    return readSessionBlob(this.sessionDir(sessionId), blobRef);
  }

  /** Diagnostic for the most recent automatic checkpoint failure (explicit checkpoint() calls throw instead). */
  lastCheckpointError(): string | null {
    return this.lastCheckpointErrorValue;
  }

  create(input: CreateSessionInput): SessionRecord {
    if (!fs.existsSync(input.cwd) || !fs.statSync(input.cwd).isDirectory()) {
      throw new Error(`working directory does not exist: ${input.cwd}`);
    }
    const id = randomId("yc", 8);
    const session = defaultSession(input, id);
    ensureSecureDirectory(this.sessionDir(id));
    this.append(id, "session.created", { session });
    this.saveMeta(session);
    return session;
  }

  importLegacy(legacyFile: string, cwdOverride?: string): SessionRecord {
    const legacy = readJsonFile<Record<string, unknown>>(legacyFile);
    if (!legacy || typeof legacy !== "object") throw new Error(`invalid legacy session file: ${legacyFile}`);
    const cwd = cwdOverride || String(legacy.cwd || "");
    if (!cwd) throw new Error("legacy session has no cwd");
    const session = this.create({
      cwd,
      title: typeof legacy.title === "string" ? `${legacy.title} (imported)` : "Imported Yanhuo Coder session",
      mode: (legacy.mode as PermissionMode) || "default",
      model: String(legacy.model || ""),
      effort: (legacy.effort as ReasoningEffort) || "medium",
      contextWindow: typeof legacy.contextWindow === "number" ? legacy.contextWindow : null,
      metadata: { importedFrom: legacyFile, legacySessionId: legacy.id ?? null, readOnlySource: true },
    });
    const messages = Array.isArray(legacy.messages) ? (legacy.messages as ConversationMessage[]) : [];
    for (const message of messages) {
      if (message.role === "user") this.append(session.id, "message.user", { message });
      else if (message.role === "assistant") this.append(session.id, "message.assistant", { message });
      else if (message.role === "tool") this.append(session.id, "message.tool", { message });
    }
    session.messages = cloneMessages(messages);
    this.saveMeta(session);
    return session;
  }

  /**
   * Read every journal event of the session in seq order, reassembling rotated
   * archive segments and the active journal. This is the complete-history view
   * used by export/fork and by the fallback load path when no valid snapshot exists.
   */
  private readEvents(sessionId: string): StoredSessionEvent[] {
    const events = readAllJournalEvents(this.sessionDir(sessionId), this.eventsFile(sessionId), { sessionId });
    // Complete-history consumers (load fallback, export/fork, idempotency lookup)
    // must not silently materialize a session after an entire journal line was
    // lost. Incremental readers report non-contiguity as a resync signal, but a
    // full-history read has no honest partial result and therefore fails closed.
    for (let index = 0; index < events.length; index++) {
      if (events[index]!.seq !== index + 1) {
        throw new Error(`session ${sessionId} journal is not contiguous: expected seq ${index + 1}, found ${events[index]!.seq}`);
      }
    }
    return events;
  }

  /**
   * Read the tail of the journal newer than a valid snapshot, using the recorded
   * byte offset as a validated fast path. Never reads archive segments: rotation
   * only happens after a snapshot write at the journal high-water mark, so events
   * newer than the latest snapshot can only live in the active journal file.
   */
  private readTailEvents(sessionId: string, snapshot: SessionSnapshot): StoredSessionEvent[] {
    const active = this.eventsFile(sessionId);
    const fromOffset = readEventsFileFromOffset(active, snapshot.byteOffset, { sessionId });
    if (fromOffset !== null) {
      const first = fromOffset[0];
      if (first === undefined || first.seq === snapshot.seq + 1) return fromOffset.filter((event) => event.seq > snapshot.seq);
    }
    return readEventsFile(active, { sessionId }).filter((event) => event.seq > snapshot.seq);
  }

  private initializeRecord(initial: SessionRecord): SessionRecord {
    return {
      ...initial,
      messages: [],
      todos: Array.isArray(initial.todos) ? [...initial.todos] : [],
      usage: emptyUsage(),
      effortByModel: { ...(initial.effortByModel ?? {}) },
    };
  }

  private rebuild(sessionId: string): RebuildResult | null {
    const activeFile = this.eventsFile(sessionId);
    const snapshotResult = this.snapshotsEnabled ? readSnapshotFile(this.snapshotFile(sessionId), sessionId) : ({ status: "missing" } as const);

    if (snapshotResult.status === "ok") {
      const snapshot = snapshotResult.snapshot;
      const tail = this.readTailEvents(sessionId, snapshot);
      const session = cloneSessionState(snapshot.state);
      // Normalize mutable containers in case a hand-restored or older snapshot is missing them.
      if (!Array.isArray(session.messages)) session.messages = [];
      if (!Array.isArray(session.todos)) session.todos = [];
      if (!session.usage || typeof session.usage !== "object") session.usage = emptyUsage();
      if (!session.effortByModel || typeof session.effortByModel !== "object") session.effortByModel = {};
      let lastSeq = snapshot.seq;
      for (const event of tail) {
        lastSeq = Math.max(lastSeq, event.seq);
        applyEvent(session, event);
      }
      this.seqCache.set(sessionId, lastSeq);
      this.seqCacheStat.set(sessionId, this.statActiveFile(sessionId));
      return { session, events: tail, usedSnapshot: true, corruptSnapshot: false };
    }

    const events = this.readEvents(sessionId);
    if (events.length === 0) {
      if (snapshotResult.status === "corrupt") {
        throw new Error(`session ${sessionId} has a corrupt snapshot and an empty journal: ${snapshotResult.reason}`);
      }
      return null;
    }
    const first = events.find((event) => event.kind === "session.created");
    const initial = first?.data.session as SessionRecord | undefined;
    if (!initial?.id) throw new Error(`session ${sessionId} is missing creation event`);
    const session = this.initializeRecord(initial);
    let lastSeq = 0;
    for (const event of events) {
      lastSeq = Math.max(lastSeq, event.seq);
      applyEvent(session, event);
    }
    this.seqCache.set(sessionId, lastSeq);
    this.seqCacheStat.set(sessionId, this.statActiveFile(sessionId));
    return { session, events, usedSnapshot: false, corruptSnapshot: snapshotResult.status === "corrupt" };
  }

  private recoverInterrupted(session: SessionRecord, events: StoredSessionEvent[]): SessionRecord {
    // Completion is derived from the materialized messages themselves. This is
    // correct both for full journal replay and for snapshot+tail loads: every
    // durable tool result is a tool-role message in the state, independent of
    // whether its event still sits in the active journal or a rotated segment.
    const completed = new Set<string>();
    for (const message of session.messages) {
      if (message.role === "tool" && message.toolCallId) completed.add(message.toolCallId);
    }
    // tool.started events only enrich the synthetic recovery messages with the
    // original input/timestamp. They are best-effort: pre-snapshot starts may live
    // in rotated segments and are not re-scanned, in which case the assistant
    // message's own arguments are used instead.
    // Authoritative conversation rewrites (compaction and checkpoint message
    // truncation) intentionally remove the assistant/tool messages that older
    // tool.started events refer to. Those historical starts must not be
    // resurrected as phantom interruptions after the rewrite. Only starts newer
    // than the latest rewrite can represent a genuine crash-interrupted tool.
    let authoritativeMessageRewriteSeq = 0;
    for (const event of events) {
      if (event.kind === "compaction") {
        authoritativeMessageRewriteSeq = event.seq;
        continue;
      }
      if (event.kind === "session.updated") {
        const patch = event.data.patch as { messages?: unknown } | undefined;
        if (Array.isArray(patch?.messages)) authoritativeMessageRewriteSeq = event.seq;
      }
    }
    const started = new Map<string, { name: string; input: unknown; at: string }>();
    for (const event of events) {
      if (event.kind !== "tool.started" || event.seq <= authoritativeMessageRewriteSeq) continue;
      const id = dataId(event.data.toolCallId);
      if (id) started.set(id, { name: String(event.data.name ?? "unknown"), input: event.data.input, at: event.at });
    }
    const expected = new Map<string, { name: string; input: unknown; at: string }>();
    for (const message of session.messages) {
      if (message.role !== "assistant") continue;
      for (const call of message.toolCalls ?? []) {
        if (!completed.has(call.id)) {
          const startedInfo = started.get(call.id);
          expected.set(call.id, {
            name: call.name,
            input: startedInfo?.input ?? safeArguments(call.argumentsJson),
            at: startedInfo?.at ?? session.updatedAt,
          });
        }
      }
    }
    for (const toolCallId of started.keys()) {
      if (!completed.has(toolCallId) && !expected.has(toolCallId)) {
        const startedInfo = started.get(toolCallId)!;
        expected.set(toolCallId, startedInfo);
      }
    }
    let changed = false;
    for (const [toolCallId, info] of expected) {
      const message: ConversationMessage = {
        role: "tool",
        toolCallId,
        name: info.name,
        content: "error: tool execution was interrupted before a durable result was recorded; it was not retried automatically. Verify workspace state before continuing.",
        isError: true,
        metadata: { recovered: true, interruptedAt: info.at },
      };
      this.append(session.id, "message.tool", { message, recovered: true });
      this.append(session.id, "interruption.recovered", { toolCallId, name: info.name });
      session.messages.push(message);
      changed = true;
    }
    if (["running", "thinking", "executing_tool", "waiting_permission", "waiting_user", "compacting"].includes(session.status)) {
      session.status = "interrupted";
      delete session.activeTurnId;
      this.append(session.id, "state", { status: "interrupted", recovered: true });
      changed = true;
    }
    if (changed) this.saveMeta(session);
    return session;
  }

  private writerLockMetadata(createdAt: string, heartbeatAt = nowIso()): WriterLockMetadata {
    return {
      token: this.lockToken,
      pid: process.pid,
      createdAt,
      heartbeatAt,
      instanceId: this.lockInstanceId,
      protocolVersion: WRITER_LOCK_PROTOCOL_VERSION,
      at: createdAt,
    };
  }

  /**
   * A heartbeat-bearing lock is stale when its heartbeat is too old and the lock
   * belongs to another writer identity. Legacy locks without heartbeat metadata
   * are deliberately conservative: pid liveness remains their only staleness
   * signal, matching the pre-v0.3 behaviour. Requiring instanceId/createdAt for
   * heartbeat stealing reduces (but cannot mathematically eliminate) the Windows
   * pid-reuse race; those fields make an accidentally reused pid extremely
   * unlikely to share a plausible writer identity and timeline.
   */
  private isHeartbeatStale(existing: Partial<WriterLockMetadata>): boolean {
    if (existing.token === this.lockToken) return false;
    if (typeof existing.instanceId !== "string" || !existing.instanceId) return false;
    const heartbeatMs = parseIsoMs(existing.heartbeatAt);
    const createdMs = parseIsoMs(existing.createdAt);
    if (heartbeatMs === null || createdMs === null) return false;
    // A heartbeat predating creation by more than a small clock-skew allowance is
    // internally inconsistent. Treat it as corrupt metadata and be conservative.
    if (heartbeatMs < createdMs - 5000) return false;
    return Date.now() - heartbeatMs > this.lockStaleMs;
  }

  private poisonWriterLock(sessionId: string, reason: string): WriterLockLostError {
    if (!this.poisonedWriterLocks.has(sessionId)) this.poisonedWriterLocks.set(sessionId, reason);
    return new WriterLockLostError(sessionId, this.poisonedWriterLocks.get(sessionId)!);
  }

  /**
   * Cheap ownership verification for the journal write path. A lock file read is
   * small compared with the fsynced journal append that follows, and it closes
   * most of the race in which a stalled live writer resumes after another store
   * has stolen its lock. Sessions intentionally written without a lock (legacy
   * import/fork internals and read-only tests) have no ownership epoch to check.
   */
  /**
   * Ambiguity bookkeeping for lock-file state that can neither be confirmed as
   * ours nor confirmed as stolen (missing/unreadable/unparseable). The writer
   * must not append while uncertain — that alone prevents corruption — but only
   * ambiguity persisting beyond the grace window justifies the permanent poison
   * latch; momentary Windows fs noise must not brick the session. Returns the
   * poison error when latching, or null while still inside the grace window.
   */
  private noteWriterLockAmbiguity(sessionId: string, reason: string): WriterLockLostError | null {
    const now = Date.now();
    if (!this.ambiguousWriterLockSince.has(sessionId)) this.ambiguousWriterLockSince.set(sessionId, now);
    if (now - this.ambiguousWriterLockSince.get(sessionId)! >= this.lockAmbiguityGraceMs) {
      return this.poisonWriterLock(sessionId, `${reason} (persisted beyond the ${this.lockAmbiguityGraceMs}ms ambiguity grace window)`);
    }
    return null;
  }

  private clearWriterLockAmbiguity(sessionId: string): void {
    this.ambiguousWriterLockSince.delete(sessionId);
  }

  private assertWriterLockUsableForAppend(sessionId: string): void {
    const poisoned = this.poisonedWriterLocks.get(sessionId);
    if (poisoned) throw new WriterLockLostError(sessionId, poisoned);
    const held = this.heldLocks.get(sessionId);
    if (!held) return;
    const existing = readJsonFile<Partial<WriterLockMetadata>>(this.lockFile(sessionId));
    if (existing?.token === held.token) {
      this.clearWriterLockAmbiguity(sessionId);
      return;
    }
    if (existing) {
      // The file parsed and carries someone else's token: theft is confirmed, not
      // ambiguous. Fail closed permanently — appending is never safe again.
      throw this.poisonWriterLock(sessionId, "lock token now belongs to another writer");
    }
    const latched = this.noteWriterLockAmbiguity(sessionId, "lock file is missing or unreadable");
    if (latched) throw latched;
    // Refuse this append without latching: writing while the lock state is unknown
    // is exactly the exposure the check exists to prevent, but the refusal itself
    // is transient — the next append re-verifies and may proceed once the fs hiccup
    // clears with our token still intact.
    throw new Error(`writer lock state for session ${sessionId} is temporarily unreadable; refusing this journal append without poisoning the writer`);
  }

  private ensureLockHeartbeatTimer(): void {
    if (this.lockHeartbeatTimer) return;
    this.lockHeartbeatTimer = setInterval(() => {
      this.heartbeatLocks();
    }, this.lockHeartbeatIntervalMs);
    this.lockHeartbeatTimer.unref?.();
  }

  private stopLockHeartbeatIfIdle(): void {
    if (this.heldLocks.size !== 0 || !this.lockHeartbeatTimer) return;
    clearInterval(this.lockHeartbeatTimer);
    this.lockHeartbeatTimer = null;
  }

  /** Refresh one owned writer lock heartbeat. Returns false when ownership was lost or is uncertain. */
  heartbeatLock(sessionId: string): boolean {
    const held = this.heldLocks.get(sessionId);
    if (!held) return false;
    const file = this.lockFile(sessionId);
    const existing = readJsonFile<Partial<WriterLockMetadata>>(file);
    if (existing && existing.token !== held.token) {
      this.poisonWriterLock(sessionId, "heartbeat found another writer's token");
      return false;
    }
    if (!existing) {
      // Missing/unreadable is ambiguous, not proof of theft — but rewriting blind
      // could overwrite a foreign lock we merely failed to parse, so do not write.
      this.noteWriterLockAmbiguity(sessionId, "heartbeat found the lock file missing or unreadable");
      return false;
    }
    try {
      rewriteLockFileAtomic(file, this.writerLockMetadata(held.createdAt));
      this.clearWriterLockAmbiguity(sessionId);
      return true;
    } catch (error) {
      // A failed rewrite is ambiguous: the atomic replace may or may not have
      // landed. Re-read instead of guessing — if our token is verifiably intact
      // there is no theft and nothing to poison; only genuine uncertainty or a
      // foreign token may escalate, through the same paths as a normal read.
      const verify = readJsonFile<Partial<WriterLockMetadata>>(file);
      if (verify?.token === held.token) {
        this.clearWriterLockAmbiguity(sessionId);
        return true;
      }
      if (verify) {
        this.poisonWriterLock(sessionId, `heartbeat rewrite failed and the lock now belongs to another writer: ${errorMessage(error)}`);
        return false;
      }
      this.noteWriterLockAmbiguity(sessionId, `heartbeat rewrite failed and the lock state is unverifiable: ${errorMessage(error)}`);
      return false;
    }
  }

  /** Refresh every writer lock owned by this store; primarily used by the persistent daemon. */
  heartbeatLocks(): number {
    let refreshed = 0;
    for (const sessionId of [...this.heldLocks.keys()]) {
      if (this.heartbeatLock(sessionId)) refreshed++;
    }
    return refreshed;
  }

  /**
   * Confirm a live-pid heartbeat-stale lock across a settle window before theft.
   * The daemon performs fsync-heavy synchronous journal work on one event loop;
   * a long stall, debugger pause, or SIGSTOP can make a live owner miss 15s of
   * heartbeats without being dead. Stealing on the first stale read would create
   * two writers. Staleness must therefore persist for the same lock identity on
   * two independent reads. If the owner resumes heartbeating, or the lock epoch
   * changes, acquisition stays conservative. Append-time ownership checks and
   * heartbeat poisoning remain the fail-closed backstop for a pause longer than
   * even this window.
   */
  private confirmHeartbeatSteal(file: string, first: Partial<WriterLockMetadata>): "steal" | "retry" | "occupied" {
    sleepSync(this.lockStealSettleMs);
    const second = readJsonFile<Partial<WriterLockMetadata>>(file);
    if (!second) return fs.existsSync(file) ? "occupied" : "retry";
    if (second.token !== first.token || second.instanceId !== first.instanceId || second.createdAt !== first.createdAt) {
      return "occupied";
    }
    if (!second.pid || !isProcessAlive(second.pid)) return "steal";
    return this.isHeartbeatStale(second) ? "steal" : "occupied";
  }

  acquireLock(sessionId: string): void {
    this.assertId(sessionId);
    const poisoned = this.poisonedWriterLocks.get(sessionId);
    if (poisoned) throw new WriterLockLostError(sessionId, poisoned);
    if (this.heldLocks.get(sessionId)?.token === this.lockToken) return;
    const file = this.lockFile(sessionId);
    ensureSecureDirectory(path.dirname(file));
    for (let attempt = 0; attempt < 2; attempt++) {
      let created = false;
      const createdAt = nowIso();
      try {
        const fd = fs.openSync(file, "wx", 0o600);
        created = true;
        try {
          const buffer = Buffer.from(JSON.stringify(this.writerLockMetadata(createdAt)), "utf8");
          let written = 0;
          while (written < buffer.length) {
            const chunk = fs.writeSync(fd, buffer, written, buffer.length - written, null);
            if (chunk <= 0) throw new Error(`short write creating ${file}`);
            written += chunk;
          }
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
      } catch (error) {
        if (created) {
          // The file was created but writing the content failed: remove the stub so
          // it does not block others as an unreadable young lock, then rethrow.
          fs.rmSync(file, { force: true });
          throw error;
        }
        const existing = readJsonFile<Partial<WriterLockMetadata>>(file);
        if (existing?.token === this.lockToken) {
          this.heldLocks.set(sessionId, {
            token: this.lockToken,
            createdAt: typeof existing.createdAt === "string" ? existing.createdAt : createdAt,
          });
          this.ensureLockHeartbeatTimer();
          return;
        }
        if (!existing) {
          // Unreadable or corrupt lock content. It may be a lock a concurrently
          // starting process created a moment ago and has not finished writing:
          // never steal a young corrupt lock. Once it is older than the grace
          // period it can only be crash residue and is safe to reclaim.
          const age = lockFileAgeMs(file);
          if (age !== null && age < this.lockCorruptGraceMs) {
            throw new Error(`session ${sessionId} is already open (writer lock is unreadable and too recent to reclaim)`);
          }
          fs.rmSync(file, { force: true });
          continue;
        }
        if (!existing.pid || !isProcessAlive(existing.pid)) {
          // A dead owner cannot resume writing; no settle delay is needed.
          fs.rmSync(file, { force: true });
          continue;
        }
        if (this.isHeartbeatStale(existing)) {
          const decision = this.confirmHeartbeatSteal(file, existing);
          if (decision === "retry") continue;
          if (decision === "steal") {
            fs.rmSync(file, { force: true });
            continue;
          }
        }
        throw new Error(`session ${sessionId} is already open by process ${existing.pid}`);
      }
      const verify = readJsonFile<Partial<WriterLockMetadata>>(file);
      if (verify?.token !== this.lockToken) {
        fs.rmSync(file, { force: true });
        throw new Error(`could not verify session writer lock for ${sessionId}`);
      }
      this.heldLocks.set(sessionId, { token: this.lockToken, createdAt });
      this.ensureLockHeartbeatTimer();
      return;
    }
    throw new Error(`could not acquire session writer lock for ${sessionId}`);
  }

  releaseLock(sessionId: string): void {
    const held = this.heldLocks.get(sessionId);
    if (!held || held.token !== this.lockToken) return;
    const file = this.lockFile(sessionId);
    const existing = readJsonFile<Partial<WriterLockMetadata>>(file);
    if (existing?.token === this.lockToken) fs.rmSync(file, { force: true });
    this.heldLocks.delete(sessionId);
    this.clearWriterLockAmbiguity(sessionId);
    this.stopLockHeartbeatIfIdle();
  }

  open(sessionId: string, options: { cwd?: string; lock?: boolean; recover?: boolean } = {}): SessionRecord | null {
    this.assertId(sessionId);
    const rebuilt = this.rebuild(sessionId);
    if (!rebuilt) return null;
    let session = rebuilt.session;
    if (options.cwd) {
      const expected = normalizeCwd(options.cwd);
      if (!pathsEqual(session.cwd, expected)) return null;
    }
    const locked = options.lock !== false;
    if (locked) this.acquireLock(sessionId);
    const mayRecover = options.recover !== false && locked;
    if (mayRecover) session = this.recoverInterrupted(session, rebuilt.events);
    if (locked && this.snapshotsEnabled) this.repairCheckpointState(sessionId, session, rebuilt);
    return session;
  }

  /**
   * Writer-only maintenance after a successful open: quarantine a corrupt snapshot,
   * rebuild it from the (just re-scanned) journal, and opportunistically checkpoint
   * oversized legacy journals so later opens stop paying the full-scan cost.
   */
  private repairCheckpointState(sessionId: string, session: SessionRecord, rebuilt: RebuildResult): void {
    try {
      if (rebuilt.corruptSnapshot) {
        const quarantined = this.quarantineSnapshot(sessionId);
        if (quarantined) this.checkpoint(session);
        return;
      }
      if (!rebuilt.usedSnapshot) {
        const size = fileSize(this.eventsFile(sessionId));
        if (size >= this.snapshotMaxJournalBytes) this.checkpoint(session);
      }
    } catch (error) {
      // Checkpoint maintenance must never break session loading.
      this.lastCheckpointErrorValue = errorMessage(error);
    }
  }

  private quarantineSnapshot(sessionId: string): boolean {
    const file = this.snapshotFile(sessionId);
    try {
      if (!fs.existsSync(file)) return false;
      const target = path.join(this.sessionDir(sessionId), `snapshot.corrupt-${Date.now().toString(36)}.json`);
      fs.renameSync(file, target);
      // Forget any cached snapshot position so the next checkpoint is not
      // suppressed as a no-op against a file that no longer exists.
      this.checkpointSeqs.delete(sessionId);
      return true;
    } catch {
      return false;
    }
  }

  peek(sessionId: string): SessionRecord | null {
    return this.open(sessionId, { lock: false, recover: false });
  }

  saveMeta(session: SessionRecord): void {
    session.updatedAt = nowIso();
    writeJsonAtomic(this.metaFile(session.id), session, { mode: 0o600 });
    this.maybeAutoCheckpoint(session);
  }

  /**
   * Automatic checkpoint triggers piggyback on saveMeta because every state-changing
   * store method funnels through it with the live session object. Triggering kinds
   * are flagged by append(); the policy evaluation itself is cheap and gated.
   */
  private maybeAutoCheckpoint(session: SessionRecord): void {
    if (!this.snapshotsEnabled) return;
    const trigger = this.checkpointDue.get(session.id);
    if (!trigger) return;
    this.checkpointDue.delete(session.id);
    try {
      const highWater = this.lastSeq(session.id);
      const snapshotSeq = this.currentSnapshotSeq(session.id);
      if (highWater <= snapshotSeq) return; // nothing new since the last snapshot
      if (trigger === "turn.completed") {
        const sinceEvents = highWater - snapshotSeq;
        const bytes = fileSize(this.eventsFile(session.id));
        if (sinceEvents < this.snapshotMaxEvents && bytes < this.snapshotMaxJournalBytes) return;
      }
      // Compaction-triggered checkpoints always run: the post-compaction state is
      // small and it is the point where pre-compaction detail becomes archival.
      this.checkpoint(session);
    } catch (error) {
      this.lastCheckpointErrorValue = errorMessage(error);
    }
  }

  private currentSnapshotSeq(sessionId: string): number {
    const own = this.checkpointSeqs.get(sessionId);
    if (own !== undefined) return own;
    if (!this.snapshotsEnabled) return 0;
    // Validate the cached value against the file stat so polling followers only pay
    // the (potentially large) snapshot parse+checksum cost when the file changed.
    let size = 0;
    let mtimeMs = 0;
    try {
      const stat = fs.statSync(this.snapshotFile(sessionId));
      if (stat.isFile()) {
        size = stat.size;
        mtimeMs = stat.mtimeMs;
      }
    } catch {
      // missing
    }
    const cached = this.snapshotSeqCache.get(sessionId);
    if (cached && cached.size === size && cached.mtimeMs === mtimeMs) return cached.seq;
    if (size === 0) {
      this.snapshotSeqCache.set(sessionId, { seq: 0, size, mtimeMs });
      return 0;
    }
    const result = readSnapshotFile(this.snapshotFile(sessionId), sessionId);
    const seq = result.status === "ok" ? result.snapshot.seq : 0;
    this.snapshotSeqCache.set(sessionId, { seq, size, mtimeMs });
    return seq;
  }

  /**
   * Write a snapshot of the session state at the current journal high-water mark,
   * then rotate the active journal into an archive segment. The snapshot is written
   * and fsynced BEFORE the rotation: a crash in between merely skips one rotation,
   * and events newer than the latest snapshot can never end up inside archives,
   * which is what makes snapshot+tail loading sound.
   *
   * Returns null when there are no new events since the latest snapshot.
   */
  checkpoint(session: SessionRecord): CheckpointInfo | null {
    this.assertId(session.id);
    if (!this.snapshotsEnabled) return null;
    const seq = this.lastSeq(session.id);
    if (seq <= 0) return null;
    if (seq <= this.currentSnapshotSeq(session.id)) return null;
    const active = this.eventsFile(session.id);
    const byteOffset = fileSize(active);
    const snapshot = writeSnapshotFile(this.snapshotFile(session.id), {
      format: SNAPSHOT_FORMAT,
      sessionId: session.id,
      seq,
      at: nowIso(),
      byteOffset,
      state: cloneSessionState(session),
    });
    this.checkpointSeqs.set(session.id, seq);
    let rotated = false;
    let archiveFile: string | undefined;
    try {
      const segment = rotateJournal(this.sessionDir(session.id), active, seq);
      if (segment) {
        rotated = true;
        archiveFile = segment.file;
        // The active journal file was replaced: refresh the cache validation stat so
        // fresh readers do not mistake the rotation for external corruption.
        this.seqCacheStat.set(session.id, this.statActiveFile(session.id));
      }
    } catch (error) {
      // Rotation is an optimization; a transient failure (e.g. a Windows file
      // scanner holding the journal) is retried at the next checkpoint.
      this.lastCheckpointErrorValue = errorMessage(error);
    }
    return {
      sessionId: session.id,
      seq: snapshot.seq,
      at: snapshot.at,
      rotated,
      ...(archiveFile ? { archiveFile } : {}),
      snapshotFile: this.snapshotFile(session.id),
    };
  }

  private statActiveFile(sessionId: string): { size: number; mtimeMs: number } {
    try {
      const stat = fs.statSync(this.eventsFile(sessionId));
      return stat.isFile() ? { size: stat.size, mtimeMs: stat.mtimeMs } : { size: 0, mtimeMs: 0 };
    } catch {
      return { size: 0, mtimeMs: 0 };
    }
  }

  /**
   * High-water seq of the session journal: the position a fully caught-up reader
   * has reached. Zero when the session does not exist. This is the stable logical
   * cursor for incremental replay; it never decreases and survives rotation.
   *
   * The writer fast path is cache-only: appends go through this instance, so the
   * cache cannot be stale. Pass `{ fresh: true }` when the journal may have been
   * appended to by another store instance or process (daemon-style followers);
   * freshness is then validated against the file stat and re-derived only when
   * the journal actually changed.
   */
  lastSeq(sessionId: string, options: { fresh?: boolean } = {}): number {
    this.assertId(sessionId);
    const cached = this.seqCache.get(sessionId);
    if (cached !== undefined && !options.fresh) return cached;
    const stat = this.statActiveFile(sessionId);
    if (cached !== undefined && options.fresh) {
      const known = this.seqCacheStat.get(sessionId);
      if (known && stat.size === known.size && stat.mtimeMs === known.mtimeMs) return cached;
    }
    const highWater = Math.max(this.currentSnapshotSeq(sessionId), journalFileMaxSeq(this.eventsFile(sessionId)));
    if (highWater > 0) {
      this.seqCache.set(sessionId, highWater);
      this.seqCacheStat.set(sessionId, stat);
    }
    return highWater;
  }

  /**
   * Incremental event read for daemon-style replay: all events with seq greater
   * than `afterSeq`, in order. Uses the snapshot boundary to avoid scanning
   * archive segments when the cursor is already past them.
   */
  readEventsSince(sessionId: string, afterSeq = 0): EventsSinceResult {
    this.assertId(sessionId);
    const active = this.eventsFile(sessionId);
    const snapshotSeq = this.currentSnapshotSeq(sessionId);
    let events: StoredSessionEvent[];
    if (afterSeq >= snapshotSeq) {
      // The cursor is at or beyond the snapshot boundary: every newer event is in
      // the active journal file. If a rotation happened after the cursor was taken
      // the tail may sit at the start of the fresh file, which this read covers.
      events = readEventsFile(active, { sessionId }).filter((event) => event.seq > afterSeq);
    } else {
      // Unlike complete-history materialization, follower replay must be able
      // to report a cleanly missing sequence as `contiguous:false` so callers
      // can resync instead of receiving a hard load failure.
      events = readAllJournalEvents(this.sessionDir(sessionId), active, { sessionId }).filter((event) => event.seq > afterSeq);
    }
    events.sort((a, b) => a.seq - b.seq);
    // This is the follower-facing replay API: validate high-water freshness against
    // the journal stat because appends may come from another store instance/process.
    const latestSeq = this.lastSeq(sessionId, { fresh: true });
    let contiguous = true;
    for (let index = 0; index < events.length; index++) {
      if (events[index]!.seq !== afterSeq + index + 1) {
        contiguous = false;
        break;
      }
    }
    if (contiguous) {
      // An unbroken chain must also reach the high-water mark; otherwise events the
      // reader expects are missing (journal damage or truncated history).
      const endSeq = events.length > 0 ? events[events.length - 1]!.seq : afterSeq;
      contiguous = endSeq === latestSeq;
    }
    return { events, latestSeq, contiguous };
  }

  private emptyIdempotencyIndex(): SessionIdempotencyIndexState {
    return {
      indexedThroughSeq: 0,
      entries: new Map<string, IdempotentTurnLookup>(),
      byTurnId: new Map<string, string>(),
      latestStartedTurnId: null,
      latestStartedCompleted: false,
    };
  }

  private applyIdempotencyIndexEvent(state: SessionIdempotencyIndexState, event: StoredSessionEvent): void {
    if (event.kind === "turn.started") {
      const turnId = typeof event.data.turnId === "string" && event.data.turnId ? event.data.turnId : null;
      if (!turnId) return;
      state.latestStartedTurnId = turnId;
      state.latestStartedCompleted = false;
      const key = typeof event.data.idempotencyKey === "string" && event.data.idempotencyKey ? event.data.idempotencyKey : null;
      if (!key) return;
      const existing = state.entries.get(key);
      // The canonical key binding is the earliest durable start. Sequence-ordered
      // indexing therefore first-writer-wins; corrupt duplicate starts can never
      // silently rebind a key to a later turn.
      if (!existing || event.seq < existing.startedSeq) {
        if (existing?.turnId && state.byTurnId.get(existing.turnId) === key) state.byTurnId.delete(existing.turnId);
        state.entries.set(key, { turnId, startedSeq: event.seq, status: "running" });
        state.byTurnId.set(turnId, key);
      }
      return;
    }

    if (event.kind === "turn.completed") {
      const turnId = typeof event.data.turnId === "string" && event.data.turnId ? event.data.turnId : null;
      if (!turnId) return;
      if (state.latestStartedTurnId === turnId) state.latestStartedCompleted = true;
      const key = state.byTurnId.get(turnId);
      const entry = key ? state.entries.get(key) : undefined;
      if (!entry || entry.turnId !== turnId || event.seq < entry.startedSeq) return;
      if (entry.completedSeq !== undefined && event.seq >= entry.completedSeq) return;
      const stopReason = typeof event.data.stopReason === "string" ? event.data.stopReason : "";
      entry.completedSeq = event.seq;
      if (stopReason === "cancelled") entry.status = "cancelled";
      else if (stopReason === "error" || typeof event.data.error === "string") entry.status = "failed";
      else entry.status = "completed";
      return;
    }

    if (event.kind === "state" && event.data.status === "interrupted") {
      const turnId = state.latestStartedTurnId;
      if (!turnId || state.latestStartedCompleted) return;
      const key = state.byTurnId.get(turnId);
      const entry = key ? state.entries.get(key) : undefined;
      if (entry && entry.completedSeq === undefined) entry.status = "interrupted";
    }
  }

  /**
   * Bring the per-session idempotency index current. The first lookup after a
   * store opens still performs one crash-safe full reassembly, but subsequent
   * lookups apply only events newer than the indexed high-water mark. Appends
   * through this writer update the index directly, so the daemon no longer pays
   * an O(whole journal) synchronous scan for every new idempotency key.
   */
  private refreshIdempotencyIndex(sessionId: string): SessionIdempotencyIndexState {
    let state = this.idempotencyIndexes.get(sessionId);
    if (!state) {
      state = this.emptyIdempotencyIndex();
      this.idempotencyIndexes.set(sessionId, state);
    }
    const highWater = this.lastSeq(sessionId, { fresh: true });
    if (state.indexedThroughSeq > highWater) {
      throw new Error(`session ${sessionId} journal high-water moved backwards while indexing idempotency keys`);
    }
    if (state.indexedThroughSeq === highWater) return state;
    const since = this.readEventsSince(sessionId, state.indexedThroughSeq);
    if (!since.contiguous) {
      throw new Error(`session ${sessionId} journal is not contiguous while indexing idempotency keys`);
    }
    for (const event of since.events) this.applyIdempotencyIndexEvent(state, event);
    state.indexedThroughSeq = since.latestSeq;
    return state;
  }

  private noteAppendedEventForIdempotencyIndex(event: StoredSessionEvent): void {
    const state = this.idempotencyIndexes.get(event.sessionId);
    if (!state) return;
    // If another writer/follower-visible event intervened, do not guess: leave
    // the index behind and let the next lookup apply the complete ordered tail.
    if (event.seq !== state.indexedThroughSeq + 1) return;
    this.applyIdempotencyIndexEvent(state, event);
    state.indexedThroughSeq = event.seq;
  }

  /**
   * Locate a turn by its durable idempotency key. Sequence order, not file order
   * or segment discovery order, decides the canonical start; if corrupt/overlapping
   * history somehow contains duplicate starts for the same key, the earliest start
   * remains the stable answer and later starts cannot silently rebind the key.
   */
  findTurnByIdempotencyKey(sessionId: string, key: string): IdempotentTurnLookup | null {
    this.assertId(sessionId);
    if (!key) return null;
    const state = this.refreshIdempotencyIndex(sessionId);
    const entry = state.entries.get(key);
    return entry ? { ...entry } : null;
  }

  append(sessionId: string, kind: StoredEventKind, data: Record<string, unknown>): StoredSessionEvent {
    this.assertId(sessionId);
    // A writer whose lock epoch was stolen must fail closed before touching the
    // journal. Continuing would let two live writers derive the same next seq and
    // turn the journal into permanently conflicting duplicate history.
    this.assertWriterLockUsableForAppend(sessionId);
    // Inspect the tail before every append. Without this, a crash-torn or partially
    // written final line would fuse with the next appended line into a permanently
    // corrupt middle line and brick the journal. The inspection is constant-cost
    // for clean journals (single trailing-byte probe).
    const repair = repairTornTail(this.eventsFile(sessionId));
    if (repair.removedBytes > 0 || repair.finalizedBytes > 0) {
      // The journal on disk no longer matches what this process has seen: a truncated
      // fragment may have removed events the seq cache counted, and a finalized event
      // (crash after the payload but before the newline) advanced the journal beyond
      // it. Re-derive the high-water mark from disk instead of trusting the cache.
      this.seqCache.delete(sessionId);
      this.seqCacheStat.delete(sessionId);
    }
    const nextSeq = this.lastSeq(sessionId) + 1;
    const event: StoredSessionEvent = {
      seq: nextSeq,
      id: randomId("evt", 6),
      sessionId,
      at: nowIso(),
      kind,
      data,
    };
    let written;
    try {
      written = appendJournalLineDurable(this.eventsFile(sessionId), JSON.stringify(event));
    } catch (error) {
      // A write/fsync failure is ambiguous: some or all bytes may already be on
      // disk even though the append did not succeed and therefore must not be
      // accepted logically. Never trust the pre-write high-water cache after such
      // a failure. The next append first repairs any torn tail, then re-derives
      // the high-water mark, which also detects a complete line whose fsync alone
      // failed and prevents accidental seq reuse. Open/setup failures are different:
      // no byte from this attempt can have reached the journal, so the last
      // accepted in-memory high-water remains the correct position even while the
      // journal path is temporarily unreadable.
      const bytesMayBeDurable = !(error instanceof JournalAppendError) || error.bytesMayBeDurable;
      if (bytesMayBeDurable) {
        this.seqCache.delete(sessionId);
        this.seqCacheStat.delete(sessionId);
      }
      throw error;
    }
    this.seqCache.set(sessionId, nextSeq);
    this.seqCacheStat.set(sessionId, { size: written.endSize, mtimeMs: written.endMtimeMs });
    this.noteAppendedEventForIdempotencyIndex(event);
    if (kind === "compaction") this.checkpointDue.set(sessionId, "compaction");
    else if (kind === "turn.completed" && !this.checkpointDue.has(sessionId)) this.checkpointDue.set(sessionId, "turn.completed");
    return event;
  }

  appendMessage(session: SessionRecord, message: ConversationMessage): void {
    session.messages.push(message);
    if (message.role === "user") this.append(session.id, "message.user", { message });
    else if (message.role === "assistant") this.append(session.id, "message.assistant", { message });
    else if (message.role === "tool") this.append(session.id, "message.tool", { message });
    else this.append(session.id, "session.updated", { patch: { messages: session.messages } });
    this.saveMeta(session);
  }

  assistantMessageEndSeq(sessionId: string, messageId: string): number | undefined {
    const events = this.readEvents(sessionId);
    const index = events.findIndex((event) => {
      if (event.kind !== "message.assistant") return false;
      const message = (event.data as { message?: { metadata?: Record<string, unknown> } }).message;
      return message?.metadata?.messageId === messageId;
    });
    if (index < 0) return undefined;
    const assistantEvent = events[index]!;
    const message = (assistantEvent.data as { message?: { toolCalls?: Array<{ id?: unknown }> } }).message;
    const pending = new Set((message?.toolCalls ?? []).map((call) => String(call.id ?? "")).filter(Boolean));
    if (pending.size === 0) return assistantEvent.seq;
    for (const event of events.slice(index + 1)) {
      if (event.kind !== "message.tool") continue;
      const toolMessage = (event.data as { message?: { toolCallId?: unknown } }).message;
      pending.delete(String(toolMessage?.toolCallId ?? ""));
      if (pending.size === 0) return event.seq;
    }
    return undefined;
  }

  recordUsage(session: SessionRecord, delta: Partial<TokenUsage>): void {
    session.usage = usageAdd(session.usage, delta);
    this.append(session.id, "usage", { delta, usage: session.usage });
    this.saveMeta(session);
  }

  recordState(session: SessionRecord, status: AgentState, activeTurnId?: string | null): void {
    session.status = status;
    if (activeTurnId === null || activeTurnId === undefined) delete session.activeTurnId;
    else session.activeTurnId = activeTurnId;
    this.append(session.id, "state", { status, activeTurnId: activeTurnId ?? null });
    this.saveMeta(session);
  }

  updateSession(session: SessionRecord, patch: Partial<SessionRecord>): void {
    Object.assign(session, patch);
    this.append(session.id, "session.updated", { patch });
    this.saveMeta(session);
  }

  replaceMessagesAfterCompaction(session: SessionRecord, messages: ConversationMessage[], compactionId: string, beforeTokens: number, afterTokens: number): void {
    session.messages = cloneMessages(messages);
    session.compactionCount = (session.compactionCount ?? 0) + 1;
    this.append(session.id, "compaction", {
      compactionId,
      messages: session.messages,
      beforeTokens,
      afterTokens,
      compactionCount: session.compactionCount,
    });
    this.saveMeta(session);
  }

  list(options: { cwd?: string; limit?: number } = {}): SessionSummary[] {
    if (!fs.existsSync(this.rootDir)) return [];
    const cwd = options.cwd ? normalizeCwd(options.cwd) : null;
    const rows: SessionSummary[] = [];
    for (const entry of fs.readdirSync(this.rootDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !VALID_SESSION_ID.test(entry.name)) continue;
      try {
        const session = this.peek(entry.name);
        if (!session) continue;
        if (cwd && !pathsEqual(session.cwd, cwd)) continue;
        rows.push({
          sessionId: session.id,
          cwd: session.cwd,
          title: session.title,
          updatedAt: session.updatedAt,
          createdAt: session.createdAt,
          status: session.status,
          model: session.model,
          messageCount: session.messages.length,
          ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
        });
      } catch {
        continue;
      }
    }
    rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return rows.slice(0, options.limit ?? 100);
  }

  fork(sessionId: string, options: { cwd?: string; upToSeq?: number } = {}): SessionRecord {
    const source = this.open(sessionId, { ...(options.cwd ? { cwd: options.cwd } : {}), lock: false, recover: false });
    if (!source) throw new Error("session not found");
    const fork = this.create({
      cwd: source.cwd,
      title: `${source.title || "Yanhuo Coder session"} (fork)`,
      mode: source.mode,
      model: source.model,
      effort: source.effort,
      contextWindow: source.contextWindow,
      ...(source.parentSessionId ? { parentSessionId: source.parentSessionId } : {}),
      metadata: { ...(source.metadata ?? {}), forkedFrom: source.id, forkedAtSeq: options.upToSeq ?? null },
    });
    const events = this.readEvents(source.id).filter((event) => event.kind !== "session.created" && (options.upToSeq === undefined || event.seq <= options.upToSeq));
    for (const event of events) {
      if (event.kind === "forked" || event.kind === "state") continue;
      this.append(fork.id, event.kind, event.data);
    }
    copySessionBlobs(this.sessionDir(source.id), this.sessionDir(fork.id));
    const copy = this.open(fork.id, { lock: false, recover: false });
    if (!copy) throw new Error("failed to reconstruct fork");
    this.append(fork.id, "forked", { sourceSessionId: source.id, upToSeq: options.upToSeq ?? null });
    return copy;
  }

  export(sessionId: string): { format: string; exportedAt: string; events: StoredSessionEvent[]; session: SessionRecord } {
    const session = this.open(sessionId, { lock: false, recover: false });
    if (!session) throw new Error("session not found");
    return {
      format: "yanhuo-coder-session-events-v1",
      exportedAt: nowIso(),
      session,
      events: this.readEvents(sessionId),
    };
  }

  /** Archive segments for inspection/maintenance tooling, in chained order. */
  archiveSegments(sessionId: string): Array<{ file: string; lastSeq: number }> {
    return listArchiveSegments(this.sessionDir(sessionId));
  }

  closeAll(): void {
    for (const sessionId of [...this.heldLocks.keys()]) this.releaseLock(sessionId);
    if (this.lockHeartbeatTimer) {
      clearInterval(this.lockHeartbeatTimer);
      this.lockHeartbeatTimer = null;
    }
  }
}

function fileSize(file: string): number {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
}

function lockFileAgeMs(file: string): number | null {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return null;
    return Math.max(0, Date.now() - stat.mtimeMs);
  } catch {
    return null;
  }
}

function dataId(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function safeArguments(text: string): unknown {
  try {
    return JSON.parse(text || "{}");
  } catch {
    return {};
  }
}

export function sessionStoreError(error: unknown): string {
  return errorMessage(error);
}
