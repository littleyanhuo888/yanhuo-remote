import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { SessionStore, WriterLockLostError, type SessionStoreOptions, type WriterLockMetadata } from "../../packages/sessions/src/index";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";

registerTempDirCleanup();

function tempDir(prefix: string): string {
  return makeTempDir(prefix);
}

function workspace(): string {
  return tempDir("yc-sessions-v3-work-");
}

function store(root: string, options: SessionStoreOptions = {}): SessionStore {
  return new SessionStore(path.join(root, "sessions"), { lockHeartbeatIntervalMs: 250, ...options });
}

function lockMetadata(file: string): WriterLockMetadata {
  return JSON.parse(fs.readFileSync(file, "utf8")) as WriterLockMetadata;
}

describe("SessionStore v3 journal kinds and idempotency", () => {
  test("accepts steering and checkpoint event kinds without affecting materialized messages", () => {
    const root = tempDir("yc-sessions-v3-kinds-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "mock::mock-model" });
    s.append(session.id, "turn.started", { turnId: "turn-kinds", prompt: "test", idempotencyKey: "kind-key" });
    s.append(session.id, "turn.steered", { turnId: "turn-kinds", text: "steer", injectionId: "steer-1", step: 0 });
    s.append(session.id, "checkpoint.started", { turnId: "turn-kinds", workspaceRoot: cwd });
    s.append(session.id, "checkpoint.completed", { turnId: "turn-kinds", status: "completed" });
    s.append(session.id, "turn.completed", { turnId: "turn-kinds", stopReason: "end_turn" });

    const exported = s.export(session.id);
    expect(exported.events.map((event) => event.kind)).toEqual([
      "session.created",
      "turn.started",
      "turn.steered",
      "checkpoint.started",
      "checkpoint.completed",
      "turn.completed",
    ]);
    const loaded = s.open(session.id, { lock: false, recover: false });
    expect(loaded?.messages).toEqual([]);
    s.closeAll();
  });

  test("findTurnByIdempotencyKey survives rotation and returns the canonical earliest turn", () => {
    const root = tempDir("yc-sessions-v3-rotate-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "mock::mock-model" });
    const started = s.append(session.id, "turn.started", { turnId: "turn-original", prompt: "once", idempotencyKey: "same-key" });
    expect(s.checkpoint(session)).not.toBeNull();
    // A duplicate start is invalid history, but even if tampering/rotation artifacts
    // produce one, the key must never be silently rebound away from the earliest turn.
    s.append(session.id, "turn.started", { turnId: "turn-duplicate", prompt: "twice", idempotencyKey: "same-key" });
    const completed = s.append(session.id, "turn.completed", { turnId: "turn-original", stopReason: "end_turn" });
    expect(s.checkpoint(session)).not.toBeNull();

    const found = s.findTurnByIdempotencyKey(session.id, "same-key");
    expect(found).toEqual({
      turnId: "turn-original",
      startedSeq: started.seq,
      completedSeq: completed.seq,
      status: "completed",
    });
    expect(s.archiveSegments(session.id).length).toBeGreaterThanOrEqual(2);
    s.closeAll();

    // A fresh store instance must see the same answer through archive reassembly.
    const fresh = store(root);
    expect(fresh.findTurnByIdempotencyKey(session.id, "same-key")?.turnId).toBe("turn-original");
  });

  test("findTurnByIdempotencyKey distinguishes running, cancelled, failed, and interrupted turns", () => {
    const root = tempDir("yc-sessions-v3-status-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "mock::mock-model" });

    s.append(session.id, "turn.started", { turnId: "turn-running", idempotencyKey: "running" });
    s.append(session.id, "turn.started", { turnId: "turn-cancelled", idempotencyKey: "cancelled" });
    s.append(session.id, "turn.completed", { turnId: "turn-cancelled", stopReason: "cancelled" });
    s.append(session.id, "turn.started", { turnId: "turn-failed", idempotencyKey: "failed" });
    s.append(session.id, "turn.completed", { turnId: "turn-failed", stopReason: "error", error: "boom" });
    s.append(session.id, "turn.started", { turnId: "turn-interrupted", idempotencyKey: "interrupted" });
    s.append(session.id, "state", { status: "interrupted", recovered: true });

    expect(s.findTurnByIdempotencyKey(session.id, "running")?.status).toBe("running");
    expect(s.findTurnByIdempotencyKey(session.id, "cancelled")?.status).toBe("cancelled");
    expect(s.findTurnByIdempotencyKey(session.id, "failed")?.status).toBe("failed");
    // The interrupted marker is later than every start in this synthetic sequence;
    // completed turns keep their terminal classification, while an unfinished turn is interrupted.
    expect(s.findTurnByIdempotencyKey(session.id, "interrupted")?.status).toBe("interrupted");
    expect(s.findTurnByIdempotencyKey(session.id, "missing")).toBeNull();
    s.closeAll();
  });

  test("idempotency lookups use the incremental index after the first crash-safe scan", () => {
    const root = tempDir("yc-sessions-v3-idemindex-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "mock::mock-model" });
    for (let index = 0; index < 5; index++) {
      s.append(session.id, "state", { status: "idle", marker: `before-${index}` });
    }
    expect(s.checkpoint(session)).not.toBeNull();
    expect(s.findTurnByIdempotencyKey(session.id, "prime-missing-key")).toBeNull();

    // Once indexed, appends through this writer maintain the idempotency map. A
    // lookup must not re-read either the active JSONL or rotated archive segments;
    // the daemon performs these lookups synchronously on its event loop.
    const mutableFs = fs as typeof fs & { readFileSync: typeof fs.readFileSync };
    const originalReadFileSync = mutableFs.readFileSync;
    const sessionDir = path.dirname(s.eventsFile(session.id));
    let journalReads = 0;
    mutableFs.readFileSync = ((file: unknown, options?: unknown) => {
      const fileName = String(file);
      if (fileName.startsWith(sessionDir) && fileName.endsWith(".jsonl")) journalReads++;
      return (originalReadFileSync as unknown as (target: unknown, targetOptions?: unknown) => unknown)(file, options);
    }) as unknown as typeof fs.readFileSync;
    try {
      const started = s.append(session.id, "turn.started", { turnId: "turn-indexed", idempotencyKey: "indexed-key" });
      expect(s.findTurnByIdempotencyKey(session.id, "indexed-key")).toEqual({
        turnId: "turn-indexed",
        startedSeq: started.seq,
        status: "running",
      });
      const completed = s.append(session.id, "turn.completed", { turnId: "turn-indexed", stopReason: "end_turn" });
      expect(s.findTurnByIdempotencyKey(session.id, "indexed-key")).toEqual({
        turnId: "turn-indexed",
        startedSeq: started.seq,
        completedSeq: completed.seq,
        status: "completed",
      });
      expect(journalReads).toBe(0);
    } finally {
      mutableFs.readFileSync = originalReadFileSync;
    }
    s.closeAll();
  });

  test("an fsync failure after complete journal bytes cannot cause seq reuse on recovery", () => {
    const root = tempDir("yc-sessions-v3-fsyncfail-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "mock::mock-model" });
    s.append(session.id, "state", { status: "idle", marker: "durable-before-failure" });

    const mutableFs = fs as typeof fs & { fsyncSync: typeof fs.fsyncSync };
    const originalFsync = mutableFs.fsyncSync;
    let failOnce = true;
    mutableFs.fsyncSync = ((fd: number) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("injected fsync failure");
      }
      return originalFsync(fd);
    }) as typeof fs.fsyncSync;
    try {
      expect(() => s.append(session.id, "state", { status: "idle", marker: "ambiguous-write" })).toThrow(/injected fsync failure/);
    } finally {
      mutableFs.fsyncSync = originalFsync;
    }

    // The bytes were fully written before the injected fsync failure. The failed
    // append is not accepted logically, but recovery must still observe that seq
    // on disk and continue after it rather than creating a conflicting duplicate.
    const recovered = s.append(session.id, "state", { status: "idle", marker: "after-recovery" });
    expect(recovered.seq).toBe(4);
    expect(s.export(session.id).events.map((event) => event.seq)).toEqual([1, 2, 3, 4]);
    expect(s.readEventsSince(session.id, 0).contiguous).toBe(true);
    s.closeAll();
  });

  test("journal reassembly dedupes identical rotation artifacts but rejects conflicting duplicate seqs", () => {
    const root = tempDir("yc-sessions-v3-dedupe-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "mock::mock-model" });
    s.append(session.id, "state", { status: "idle", marker: "before-rotation" });
    expect(s.checkpoint(session)).not.toBeNull();
    s.append(session.id, "state", { status: "idle", marker: "after-rotation" });

    // Emulate a crash/manual repair artifact in which the rotated prefix was also
    // stitched back into the active file. Byte-identical copies are one logical event,
    // not two applications of the same state/message.
    const archive = s.archiveSegments(session.id)[0]!;
    const active = s.eventsFile(session.id);
    const archivedBytes = fs.readFileSync(archive.file, "utf8");
    const activeBytes = fs.readFileSync(active, "utf8");
    fs.writeFileSync(active, `${archivedBytes}${activeBytes}`);

    const exported = s.export(session.id);
    expect(exported.events.map((event) => event.seq)).toEqual([1, 2, 3]);
    const since = s.readEventsSince(session.id, 0);
    expect(since.events.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(since.contiguous).toBe(true);

    // A same-seq copy with different payload is overlapping-writer/tamper evidence;
    // it must remain loud rather than being silently deduplicated.
    const lines = fs.readFileSync(active, "utf8").trim().split(/\r?\n/);
    const first = JSON.parse(lines[0]!) as { data: Record<string, unknown> };
    first.data.marker = "conflicting-copy";
    lines[0] = JSON.stringify(first);
    fs.writeFileSync(active, `${lines.join("\n")}\n`);
    expect(() => store(root).export(session.id)).toThrow(/conflicting duplicate journal sequence 1/);
    s.closeAll();
  });
});

describe("SessionStore v3 writer lock metadata and heartbeat", () => {
  test("writer locks carry identity metadata and heartbeat refreshes atomically", () => {
    const root = tempDir("yc-sessions-v3-lockmeta-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "mock::mock-model" });
    s.acquireLock(session.id);
    const file = s.lockFile(session.id);
    const first = lockMetadata(file);
    expect(first.token).toBeTruthy();
    expect(first.pid).toBe(process.pid);
    expect(first.createdAt).toBeTruthy();
    expect(first.heartbeatAt).toBeTruthy();
    expect(first.instanceId).toBeTruthy();
    expect(first.protocolVersion).toBe(1);
    expect(first.at).toBe(first.createdAt);

    expect(s.heartbeatLock(session.id)).toBe(true);
    const second = lockMetadata(file);
    expect(second.token).toBe(first.token);
    expect(second.instanceId).toBe(first.instanceId);
    expect(second.createdAt).toBe(first.createdAt);
    expect(Date.parse(second.heartbeatAt)).toBeGreaterThanOrEqual(Date.parse(first.heartbeatAt));
    s.closeAll();
    expect(fs.existsSync(file)).toBe(false);
  });

  test("owned writer lock heartbeats advance automatically on the store timer", async () => {
    const root = tempDir("yc-sessions-v3-autoheartbeat-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "mock::mock-model" });
    s.acquireLock(session.id);
    const file = s.lockFile(session.id);
    const first = lockMetadata(file);
    await new Promise((resolve) => setTimeout(resolve, 320));
    const second = lockMetadata(file);
    expect(second.token).toBe(first.token);
    expect(second.createdAt).toBe(first.createdAt);
    expect(Date.parse(second.heartbeatAt)).toBeGreaterThan(Date.parse(first.heartbeatAt));
    s.closeAll();
  });

  test("a heartbeat-stale lock is reclaimable even if the pid appears alive", () => {
    const root = tempDir("yc-sessions-v3-stalehb-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "mock::mock-model" });
    const file = s.lockFile(session.id);
    const now = new Date().toISOString();
    const stale: WriterLockMetadata = {
      token: "other-token",
      pid: process.pid,
      createdAt: new Date(Date.now() - 60_000).toISOString(),
      heartbeatAt: new Date(Date.now() - 60_000).toISOString(),
      instanceId: "other-instance",
      protocolVersion: 1,
      at: now,
    };
    fs.writeFileSync(file, JSON.stringify(stale));
    const contender = store(root, { lockStealSettleMs: 20 });
    expect(() => contender.acquireLock(session.id)).not.toThrow();
    contender.closeAll();
  });

  test("a heartbeat refreshed during the settle window prevents stale-lock theft", async () => {
    const root = tempDir("yc-sessions-v3-settle-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "mock::mock-model" });
    const file = s.lockFile(session.id);
    const stale: WriterLockMetadata = {
      token: "settle-token",
      pid: process.pid,
      createdAt: new Date(Date.now() - 60_000).toISOString(),
      heartbeatAt: new Date(Date.now() - 60_000).toISOString(),
      instanceId: "settle-instance",
      protocolVersion: 1,
      at: new Date(Date.now() - 60_000).toISOString(),
    };
    fs.writeFileSync(file, JSON.stringify(stale));

    // The contending acquire is synchronous by API design and blocks inside the
    // settle window. A separate process therefore performs the owner's delayed
    // heartbeat; the second lock read must observe it and refuse theft.
    const refreshScript = `
      const fs = require("node:fs");
      const target = ${JSON.stringify(file)};
      setTimeout(() => {
        try {
          const row = JSON.parse(fs.readFileSync(target, "utf8"));
          row.heartbeatAt = new Date().toISOString();
          row.at = row.heartbeatAt;
          fs.writeFileSync(target, JSON.stringify(row));
        } catch {}
      }, 50);
    `;
    const child = spawn(process.execPath, ["-e", refreshScript], { stdio: "ignore" });
    let acquireError: unknown = null;
    try {
      store(root, { lockStealSettleMs: 500 }).acquireLock(session.id);
    } catch (error) {
      acquireError = error;
    }
    await new Promise((resolve) => child.once("exit", resolve));

    expect(acquireError).toBeInstanceOf(Error);
    expect(String((acquireError as Error).message)).toContain("already open");
    expect(fs.existsSync(file)).toBe(true);
    expect(lockMetadata(file).token).toBe("settle-token");
    expect(Date.parse(lockMetadata(file).heartbeatAt)).toBeGreaterThan(Date.now() - 10_000);
    fs.rmSync(file, { force: true });
    s.closeAll();
  });

  test("a stolen writer lock poisons subsequent appends before touching the journal", () => {
    const root = tempDir("yc-sessions-v3-appendpoison-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "mock::mock-model" });
    s.acquireLock(session.id);
    const file = s.lockFile(session.id);
    const before = s.export(session.id).events.at(-1)?.seq ?? 0;

    fs.writeFileSync(file, JSON.stringify({ ...lockMetadata(file), token: "foreign-winner" }));
    expect(() => s.append(session.id, "state", { status: "idle", marker: "must-not-write" })).toThrow(WriterLockLostError);
    const after = s.export(session.id);
    expect(after.events.at(-1)?.seq).toBe(before);
    expect(after.events.some((event) => event.data.marker === "must-not-write")).toBe(false);
    // The poisoned state latches: a second append must fail even if the first one
    // already exposed the theft.
    expect(() => s.append(session.id, "state", { status: "idle", marker: "still-must-not-write" })).toThrow(WriterLockLostError);
    s.closeAll();
  });

  test("heartbeat-detected ownership loss remains poisoned even if the lock file is restored", () => {
    const root = tempDir("yc-sessions-v3-heartbeatpoison-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "mock::mock-model" });
    s.acquireLock(session.id);
    const file = s.lockFile(session.id);
    const originalBytes = fs.readFileSync(file, "utf8");

    fs.writeFileSync(file, JSON.stringify({ ...lockMetadata(file), token: "foreign-winner" }));
    expect(s.heartbeatLock(session.id)).toBe(false);
    fs.writeFileSync(file, originalBytes);
    // Restoration is ambiguous (the foreign writer may already have appended), so
    // the victim writer stays fail-closed rather than resuming silently.
    expect(() => s.append(session.id, "state", { status: "idle", marker: "must-stay-closed" })).toThrow(/writer lock ownership lost/);
    expect(s.export(session.id).events.some((event) => event.data.marker === "must-stay-closed")).toBe(false);
    s.closeAll();
  });

  test("a transient missing lock file blocks appends without poisoning, and recovery resumes writes", () => {
    const root = tempDir("yc-sessions-v3-transient-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "mock::mock-model" });
    s.acquireLock(session.id);
    const file = s.lockFile(session.id);
    const originalBytes = fs.readFileSync(file, "utf8");

    // Simulate a transient fs outage (antivirus/EBUSY/mid-rename window): the lock
    // file briefly cannot be verified. The append must refuse without latching,
    // because writing while uncertain is the corruption exposure — but a momentary
    // hiccup must not brick the session the way confirmed theft does.
    fs.rmSync(file, { force: true });
    // The transient message itself proves this is not the poison latch — the
    // WriterLockLostError message names ownership loss instead.
    expect(() => s.append(session.id, "state", { status: "idle", marker: "transient-blocked" })).toThrow(/temporarily unreadable/);
    expect(s.export(session.id).events.some((event) => event.data.marker === "transient-blocked")).toBe(false);

    // The hiccup clears with our token intact: writes resume with no permanent damage.
    fs.writeFileSync(file, originalBytes);
    expect(() => s.append(session.id, "state", { status: "idle", marker: "after-recovery" })).not.toThrow();
    expect(s.export(session.id).events.some((event) => event.data.marker === "after-recovery")).toBe(true);
    s.closeAll();
  });

  test("ambiguity persisting beyond the grace window eventually poisons the writer", () => {
    const root = tempDir("yc-sessions-v3-graceend-");
    const cwd = workspace();
    const s = store(root, { lockAmbiguityGraceMs: 20 });
    const session = s.create({ cwd, model: "mock::mock-model" });
    s.acquireLock(session.id);
    const file = s.lockFile(session.id);

    fs.rmSync(file, { force: true });
    expect(() => s.append(session.id, "state", { status: "idle", marker: "early" })).toThrow(/temporarily unreadable/);
    // A permanently missing lock is indistinguishable from theft-in-progress: after
    // the grace window the writer must fail closed permanently rather than risk a
    // foreign writer acquiring the unlocked session underneath it.
    const waitUntil = Date.now() + 80;
    while (Date.now() < waitUntil) { /* synchronous settle for the grace window */ }
    expect(() => s.append(session.id, "state", { status: "idle", marker: "late" })).toThrow(WriterLockLostError);
    expect(s.export(session.id).events.some((event) => event.data.marker === "late")).toBe(false);
    s.closeAll();
  });

  test("release only removes a lock whose token still belongs to this writer", () => {
    const root = tempDir("yc-sessions-v3-release-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "mock::mock-model" });
    s.acquireLock(session.id);
    const file = s.lockFile(session.id);
    const foreign = {
      ...lockMetadata(file),
      token: "foreign-token",
    };
    fs.writeFileSync(file, JSON.stringify(foreign));
    s.releaseLock(session.id);
    expect(fs.existsSync(file)).toBe(true);
    expect(lockMetadata(file).token).toBe("foreign-token");
  });
});
