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

export type { StoredEventKind, StoredSessionEvent } from "./journal";
export type { SessionSnapshot } from "./snapshot";
export { SNAPSHOT_FORMAT, SNAPSHOT_FILE } from "./snapshot";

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
}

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

export class SessionStore {
  readonly rootDir: string;
  private readonly seqCache = new Map<string, number>();
  private readonly seqCacheStat = new Map<string, { size: number; mtimeMs: number }>();
  private readonly heldLocks = new Map<string, string>();
  private readonly checkpointDue = new Map<string, "compaction" | "turn.completed">();
  private readonly checkpointSeqs = new Map<string, number>();
  private readonly snapshotSeqCache = new Map<string, { seq: number; size: number; mtimeMs: number }>();
  private readonly snapshotsEnabled: boolean;
  private readonly snapshotMaxJournalBytes: number;
  private readonly snapshotMaxEvents: number;
  private readonly lockCorruptGraceMs: number;
  private readonly lockToken = `${process.pid}:${randomId("writer", 16)}`;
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
    return readAllJournalEvents(this.sessionDir(sessionId), this.eventsFile(sessionId), { sessionId });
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
    const started = new Map<string, { name: string; input: unknown; at: string }>();
    for (const event of events) {
      if (event.kind !== "tool.started") continue;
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

  acquireLock(sessionId: string): void {
    this.assertId(sessionId);
    if (this.heldLocks.get(sessionId) === this.lockToken) return;
    const file = this.lockFile(sessionId);
    ensureSecureDirectory(path.dirname(file));
    for (let attempt = 0; attempt < 2; attempt++) {
      let created = false;
      try {
        const fd = fs.openSync(file, "wx", 0o600);
        created = true;
        try {
          fs.writeSync(fd, JSON.stringify({ token: this.lockToken, pid: process.pid, at: nowIso() }));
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
        const existing = readJsonFile<{ token?: string; pid?: number }>(file);
        if (existing?.token === this.lockToken) {
          this.heldLocks.set(sessionId, this.lockToken);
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
          fs.rmSync(file, { force: true });
          continue;
        }
        throw new Error(`session ${sessionId} is already open by process ${existing.pid}`);
      }
      const verify = readJsonFile<{ token?: string }>(file);
      if (verify?.token !== this.lockToken) {
        fs.rmSync(file, { force: true });
        throw new Error(`could not verify session writer lock for ${sessionId}`);
      }
      this.heldLocks.set(sessionId, this.lockToken);
      return;
    }
    throw new Error(`could not acquire session writer lock for ${sessionId}`);
  }

  releaseLock(sessionId: string): void {
    if (this.heldLocks.get(sessionId) !== this.lockToken) return;
    const file = this.lockFile(sessionId);
    const existing = readJsonFile<{ token?: string }>(file);
    if (existing?.token === this.lockToken) fs.rmSync(file, { force: true });
    this.heldLocks.delete(sessionId);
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
      events = this.readEvents(sessionId).filter((event) => event.seq > afterSeq);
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

  append(sessionId: string, kind: StoredEventKind, data: Record<string, unknown>): StoredSessionEvent {
    this.assertId(sessionId);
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
    const written = appendJournalLineDurable(this.eventsFile(sessionId), JSON.stringify(event));
    this.seqCache.set(sessionId, nextSeq);
    this.seqCacheStat.set(sessionId, { size: written.endSize, mtimeMs: written.endMtimeMs });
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
