import { describe, expect, test } from "bun:test";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionStore, type SessionStoreOptions } from "../../packages/sessions/src/index";
import { readSnapshotFile } from "../../packages/sessions/src/snapshot";
import { readEventsFile, readEventsFileFromOffset, repairTornTail } from "../../packages/sessions/src/journal";
import { validateToolMessagePairing } from "../../packages/context/src/index";
import type { ConversationMessage, SessionRecord } from "../../packages/shared/src/index";

registerTempDirCleanup();

function tempDir(prefix: string): string {
  return makeTempDir(prefix);
}

function workspace(): string {
  return tempDir("yc-sess-work-");
}

function store(root: string, options?: SessionStoreOptions): SessionStore {
  return new SessionStore(path.join(root, "sessions"), options);
}

function stripVolatile(session: SessionRecord): Record<string, unknown> {
  const clone = JSON.parse(JSON.stringify(session)) as Record<string, unknown>;
  delete clone.updatedAt;
  return clone;
}

function journalLines(file: string): string[] {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split(/\r?\n/).filter((line) => line.trim());
}

describe("SessionStore snapshots and checkpoints", () => {
  test("checkpoint writes a valid snapshot and rotates the active journal into an archive segment", () => {
    const root = tempDir("yc-sess-ckpt-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "mock::mock-model" });
    s.appendMessage(session, { role: "user", content: "hello" });
    s.appendMessage(session, { role: "assistant", content: "hi there" });
    s.recordUsage(session, { inputTokens: 10, outputTokens: 5 });

    const info = s.checkpoint(session);
    expect(info).not.toBeNull();
    expect(info!.rotated).toBe(true);
    expect(info!.seq).toBeGreaterThan(0);
    expect(fs.existsSync(s.snapshotFile(session.id))).toBe(true);

    const snapshotRead = readSnapshotFile(s.snapshotFile(session.id), session.id);
    expect(snapshotRead.status).toBe("ok");
    if (snapshotRead.status !== "ok") return;
    expect(snapshotRead.snapshot.seq).toBe(info!.seq);
    expect(snapshotRead.snapshot.state.messages.length).toBe(2);
    expect(snapshotRead.snapshot.state.usage.inputTokens).toBe(10);

    // Active journal was rotated away: it is empty or missing, and the archive segment holds the history.
    expect(journalLines(s.eventsFile(session.id)).length).toBe(0);
    const segments = s.archiveSegments(session.id);
    expect(segments.length).toBe(1);
    expect(segments[0]!.lastSeq).toBe(info!.seq);
    s.closeAll();
  });

  test("snapshot+tail load reconstructs state identical to a full journal replay", () => {
    const root = tempDir("yc-sess-equiv-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "mock::mock-model", title: "equivalence" });
    s.appendMessage(session, { role: "user", content: "first" });
    s.appendMessage(session, { role: "assistant", content: "answer one" });
    s.recordUsage(session, { inputTokens: 100, outputTokens: 40, cachedReadTokens: 7 });
    s.updateSession(session, { metadata: { custom: "value" } });
    s.recordState(session, "running", "turn-1");
    // checkpoint mid-turn on purpose: snapshots are point-in-time state, not only idle state
    expect(s.checkpoint(session)).not.toBeNull();
    // post-checkpoint tail events
    s.appendMessage(session, { role: "user", content: "second" });
    s.recordUsage(session, { inputTokens: 50, outputTokens: 10, cachedReadTokens: 3 });
    s.recordState(session, "completed", null);
    s.closeAll();

    const viaSnapshot = store(root).open(session.id, { lock: false, recover: false });
    const viaFullScan = store(root, { snapshots: false }).open(session.id, { lock: false, recover: false });
    expect(viaSnapshot).not.toBeNull();
    expect(viaFullScan).not.toBeNull();
    expect(stripVolatile(viaSnapshot!)).toEqual(stripVolatile(viaFullScan!));
    expect(viaSnapshot!.messages.map((m) => m.content)).toEqual(["first", "answer one", "second"]);
    expect(viaSnapshot!.usage.inputTokens).toBe(150);
    expect(viaSnapshot!.usage.cachedReadTokens).toBe(10);
    expect(viaSnapshot!.status).toBe("completed");
    expect(viaSnapshot!.metadata?.custom).toBe("value");
  });

  test("compaction automatically checkpoints and bounds the active journal", () => {
    const root = tempDir("yc-sess-compact-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "mock::mock-model" });
    s.appendMessage(session, { role: "user", content: "work on the project" });
    s.appendMessage(session, { role: "assistant", content: "working" });
    const compacted: ConversationMessage[] = [
      { role: "user", content: "work on the project" },
      { role: "assistant", content: "summary of earlier work" },
    ];
    s.replaceMessagesAfterCompaction(session, compacted, "compact-1", 9000, 1200);

    // Compaction must checkpoint: snapshot exists, journal rotated, compactionCount tracked.
    expect(fs.existsSync(s.snapshotFile(session.id))).toBe(true);
    expect(s.archiveSegments(session.id).length).toBe(1);
    expect(journalLines(s.eventsFile(session.id)).length).toBe(0);
    s.closeAll();

    const loaded = store(root).open(session.id, { lock: false, recover: false });
    expect(loaded?.compactionCount).toBe(1);
    expect(loaded?.messages.length).toBe(2);
    expect(loaded?.messages[1]?.content).toBe("summary of earlier work");
  });

  test("turn completion checkpoints only beyond the configured event/byte thresholds", () => {
    const root = tempDir("yc-sess-trigger-");
    const cwd = workspace();

    // Below thresholds: no checkpoint.
    const quiet = store(root, { snapshotMaxEvents: 100, snapshotMaxJournalBytes: 1024 * 1024 });
    const quietSession = quiet.create({ cwd, model: "m" });
    quiet.append(quietSession.id, "turn.completed", { turnId: "t1", stopReason: "end_turn" });
    quiet.recordState(quietSession, "completed", null);
    expect(fs.existsSync(quiet.snapshotFile(quietSession.id))).toBe(false);
    quiet.closeAll();

    // Event-count trigger: create + turn.completed + state = 3 events since no snapshot.
    const countStore = store(root, { snapshotMaxEvents: 3, snapshotMaxJournalBytes: 1024 * 1024 });
    const countSession = countStore.create({ cwd, model: "m" });
    countStore.append(countSession.id, "turn.completed", { turnId: "t1", stopReason: "end_turn" });
    countStore.recordState(countSession, "completed", null);
    expect(fs.existsSync(countStore.snapshotFile(countSession.id))).toBe(true);
    countStore.closeAll();

    // Byte-size trigger with a large event payload.
    const byteStore = store(root, { snapshotMaxEvents: 100000, snapshotMaxJournalBytes: 1024 });
    const byteSession = byteStore.create({ cwd, model: "m" });
    byteStore.append(byteSession.id, "turn.completed", { turnId: "t1", stopReason: "end_turn", payload: "x".repeat(4096) });
    byteStore.recordState(byteSession, "completed", null);
    expect(fs.existsSync(byteStore.snapshotFile(byteSession.id))).toBe(true);
    byteStore.closeAll();
  });

  test("checkpoint is a no-op when there are no new events since the latest snapshot", () => {
    const root = tempDir("yc-sess-noop-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "m" });
    s.appendMessage(session, { role: "user", content: "hi" });
    expect(s.checkpoint(session)).not.toBeNull();
    const segmentsAfterFirst = s.archiveSegments(session.id).length;
    expect(s.checkpoint(session)).toBeNull();
    expect(s.archiveSegments(session.id).length).toBe(segmentsAfterFirst);
    s.closeAll();
  });

  test("crash between snapshot write and rotation never double-applies pre-snapshot events", () => {
    const root = tempDir("yc-sess-crashmid-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "m" });
    s.appendMessage(session, { role: "user", content: "before" });
    s.recordUsage(session, { inputTokens: 100, outputTokens: 50 });
    s.checkpoint(session);
    s.appendMessage(session, { role: "assistant", content: "after" });
    s.recordUsage(session, { inputTokens: 10, outputTokens: 5 });
    s.closeAll();

    // Reconstruct the crash window: the snapshot exists but the rotation never happened,
    // so the active journal still contains the pre-snapshot events. Emulate by stitching
    // the archive segment back in front of the active tail.
    const active = s.eventsFile(session.id);
    const segment = s.archiveSegments(session.id)[0]!;
    const stitched = `${fs.readFileSync(segment.file, "utf8")}${fs.existsSync(active) ? fs.readFileSync(active, "utf8") : ""}`;
    fs.rmSync(segment.file);
    fs.writeFileSync(active, stitched);

    const loaded = store(root).open(session.id, { lock: false, recover: false });
    // Exactly one copy of every message; usage applied exactly once.
    expect(loaded?.messages.map((m) => m.content)).toEqual(["before", "after"]);
    expect(loaded?.usage.inputTokens).toBe(110);
    expect(loaded?.usage.outputTokens).toBe(55);

    // seq numbering also stays consistent for the next append.
    const writer = store(root);
    const next = writer.append(session.id, "state", { status: "idle" });
    expect(next.seq).toBe(writer.lastSeq(session.id));
    const since = writer.readEventsSince(session.id, 0);
    expect(since.contiguous).toBe(true);
  });

  test("first locked open of an oversized legacy journal checkpoints opportunistically", () => {
    const root = tempDir("yc-sess-migrate-");
    const cwd = workspace();
    // Build a legacy-style journal with snapshots disabled.
    const legacy = store(root, { snapshots: false });
    const session = legacy.create({ cwd, model: "m" });
    for (let index = 0; index < 12; index++) {
      legacy.append(session.id, "state", { status: "idle", payload: "y".repeat(512) });
    }
    legacy.closeAll();
    const sizeBefore = fs.statSync(legacy.eventsFile(session.id)).size;
    expect(sizeBefore).toBeGreaterThan(1024);
    expect(fs.existsSync(legacy.snapshotFile(session.id))).toBe(false);

    // Open with a low byte threshold: the open itself must convert the journal.
    const migrated = store(root, { snapshotMaxJournalBytes: 1024 });
    const loaded = migrated.open(session.id);
    expect(loaded).not.toBeNull();
    expect(fs.existsSync(migrated.snapshotFile(session.id))).toBe(true);
    expect(migrated.archiveSegments(session.id).length).toBe(1);
    expect(journalLines(migrated.eventsFile(session.id)).length).toBe(0);
    migrated.closeAll();

    // And the migrated session still loads the full state.
    expect(store(root).open(session.id, { lock: false, recover: false })?.status).toBe("idle");
  });

  test("legacy sessions without any snapshot fully recover through the fallback scan", () => {
    const root = tempDir("yc-sess-legacy-");
    const cwd = workspace();
    // Write the session with snapshots disabled: the journal is the only thing on disk.
    const writer = store(root, { snapshots: false });
    const session = writer.create({ cwd, model: "mock::mock-model", title: "legacy" });
    writer.appendMessage(session, { role: "user", content: "legacy question" });
    writer.appendMessage(session, { role: "assistant", content: "legacy answer" });
    writer.recordUsage(session, { inputTokens: 42, outputTokens: 21 });
    writer.recordState(session, "completed", null);
    writer.closeAll();
    expect(fs.existsSync(writer.snapshotFile(session.id))).toBe(false);

    const reader = store(root);
    const loaded = reader.open(session.id, { lock: false, recover: false });
    expect(loaded?.messages.map((m) => m.content)).toEqual(["legacy question", "legacy answer"]);
    expect(loaded?.usage.inputTokens).toBe(42);
    expect(loaded?.status).toBe("completed");
    expect(loaded?.title).toBe("legacy");
    // seq continuity across the boundary: new appends must not reuse earlier seqs.
    const next = reader.append(session.id, "state", { status: "idle" });
    expect(next.seq).toBe(6);
  });

  test("a corrupt snapshot never loses the journal: fallback recovers everything and locked open rebuilds", () => {
    const root = tempDir("yc-sess-corrupt-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "mock::mock-model" });
    s.appendMessage(session, { role: "user", content: "before checkpoint" });
    s.checkpoint(session);
    s.appendMessage(session, { role: "user", content: "after checkpoint" });
    s.recordUsage(session, { inputTokens: 5, outputTokens: 2 });
    s.closeAll();

    // Corrupt the snapshot content while keeping it parseable-looking in places.
    const snapFile = s.snapshotFile(session.id);
    const original = fs.readFileSync(snapFile, "utf8");
    fs.writeFileSync(snapFile, `${original.slice(0, 60)}corrupted-by-bit-rot${original.slice(120)}`);

    // Read-only fallback: full state recovered from the journal, nothing is written.
    const readOnly = store(root);
    const recovered = readOnly.open(session.id, { lock: false, recover: false });
    expect(recovered?.messages.map((m) => m.content)).toEqual(["before checkpoint", "after checkpoint"]);
    expect(recovered?.usage.inputTokens).toBe(5);
    expect(fs.existsSync(snapFile)).toBe(true); // not quarantined by a read-only open

    // Locked open quarantines the corrupt file and writes a fresh valid snapshot.
    const writer = store(root);
    const locked = writer.open(session.id);
    expect(locked?.messages.length).toBe(2);
    const names = fs.readdirSync(writer.sessionDir(session.id));
    expect(names.some((name) => name.startsWith("snapshot.corrupt-"))).toBe(true);
    const rewritten = readSnapshotFile(snapFile, session.id);
    expect(rewritten.status).toBe("ok");
    writer.closeAll();

    // And the rewritten snapshot now serves loads again.
    const reloaded = store(root).open(session.id, { lock: false, recover: false });
    expect(reloaded?.messages.map((m) => m.content)).toEqual(["before checkpoint", "after checkpoint"]);
  });

  test("checksum mismatch is detected even when the snapshot shape looks valid", () => {
    const root = tempDir("yc-sess-checksum-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "m" });
    s.appendMessage(session, { role: "user", content: "original content" });
    s.checkpoint(session);
    s.closeAll();

    // Tamper with the state in a structurally valid way: same keys, valid JSON, wrong content.
    const snapFile = s.snapshotFile(session.id);
    const parsed = JSON.parse(fs.readFileSync(snapFile, "utf8")) as { state: { title: string } };
    parsed.state.title = "tampered title";
    fs.writeFileSync(snapFile, JSON.stringify(parsed));

    const read = readSnapshotFile(snapFile, session.id);
    expect(read.status).toBe("corrupt");
    // Loading must fall back to the journal rather than trusting the tampered state.
    const loaded = store(root).open(session.id, { lock: false, recover: false });
    expect(loaded?.title).not.toBe("tampered title");
    expect(loaded?.messages.length).toBe(1);
  });
});

describe("SessionStore torn tail and write failure hardening", () => {
  test("torn tail is truncated before the next append instead of bricking the journal", () => {
    const root = tempDir("yc-sess-torn-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "m" });
    s.appendMessage(session, { role: "user", content: "durable prefix" });
    const file = s.eventsFile(session.id);
    fs.appendFileSync(file, '{"seq":999,"sessionId":"torn-fragment');

    // The next append must first remove the fragment; otherwise the new line fuses
    // with it into an unparseable middle line and the journal is permanently corrupt.
    s.appendMessage(session, { role: "user", content: "after the tear" });

    const lines = journalLines(file);
    expect(lines.length).toBe(3);
    for (const line of lines) {
      const event = JSON.parse(line) as { seq: number; kind: string };
      expect(event.seq).toBeGreaterThan(0);
    }
    const seqs = lines.map((line) => (JSON.parse(line) as { seq: number }).seq);
    expect(seqs).toEqual([1, 2, 3]);

    const loaded = store(root).open(session.id, { lock: false, recover: false });
    expect(loaded?.messages.map((m) => m.content)).toEqual(["durable prefix", "after the tear"]);
    s.closeAll();
  });

  test("a complete event missing only its newline is finalized rather than truncated", () => {
    const root = tempDir("yc-sess-finalize-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "m" });
    s.appendMessage(session, { role: "user", content: "durable" });
    const file = s.eventsFile(session.id);
    // Simulate a crash that wrote the full event but died before the newline.
    const orphan = { seq: 3, id: "evt-orphan", sessionId: session.id, at: new Date().toISOString(), kind: "message.user", data: { message: { role: "user", content: "orphan complete" } } };
    fs.appendFileSync(file, JSON.stringify(orphan));

    s.appendMessage(session, { role: "user", content: "successor" });
    const lines = journalLines(file);
    expect(lines.length).toBe(4);
    const third = JSON.parse(lines[2]!) as { seq: number; kind: string };
    expect(third.kind).toBe("message.user");
    // Successor continues after the finalized orphan seq rather than colliding with it.
    const fourth = JSON.parse(lines[3]!) as { seq: number };
    expect(fourth.seq).toBe(4);

    const loaded = store(root).open(session.id, { lock: false, recover: false });
    expect(loaded?.messages.map((m) => m.content)).toEqual(["durable", "orphan complete", "successor"]);
    s.closeAll();
  });

  test("a failed append does not consume a seq and the journal stays contiguous after recovery", () => {
    const root = tempDir("yc-sess-writefail-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "m" });
    s.appendMessage(session, { role: "user", content: "before failure" });
    const file = s.eventsFile(session.id);
    const lastGoodSeq = s.lastSeq(session.id);

    // Break the append path by replacing the journal file with a directory, while
    // preserving the durable bytes so they can be restored afterwards.
    const durableBytes = fs.readFileSync(file);
    fs.rmSync(file);
    fs.mkdirSync(file);
    expect(() => s.append(session.id, "message.user", { message: { role: "user", content: "doomed" } })).toThrow();
    expect(s.lastSeq(session.id)).toBe(lastGoodSeq);

    // Restore the journal and retry: the same seq is reused and the chain has no gaps.
    fs.rmSync(file, { recursive: true, force: true });
    fs.writeFileSync(file, durableBytes);
    const rewrite = s.append(session.id, "message.user", { message: { role: "user", content: "recovered write" } });
    expect(rewrite.seq).toBe(lastGoodSeq + 1);
    const since = s.readEventsSince(session.id, 0);
    expect(since.contiguous).toBe(true);
    expect(since.latestSeq).toBe(lastGoodSeq + 1);
    const loaded = store(root).open(session.id, { lock: false, recover: false });
    expect(loaded?.messages.map((m) => m.content)).toEqual(["before failure", "recovered write"]);
    s.closeAll();
  });

  test("middle-of-journal corruption remains a hard error instead of silent data loss", () => {
    const root = tempDir("yc-sess-midcorrupt-");
    const cwd = workspace();
    const s = store(root, { snapshots: false });
    const session = s.create({ cwd, model: "m" });
    s.appendMessage(session, { role: "user", content: "one" });
    s.appendMessage(session, { role: "user", content: "two" });
    s.closeAll();
    const file = s.eventsFile(session.id);
    const lines = journalLines(file);
    lines[1] = "{not valid json at all";
    fs.writeFileSync(file, `${lines.join("\n")}\n`);
    expect(() => store(root, { snapshots: false }).open(session.id, { lock: false, recover: false })).toThrow(/corrupt session event log/);
  });

  test("a cleanly deleted middle journal line is hard corruption during full recovery", () => {
    const root = tempDir("yc-sess-gapcorrupt-");
    const cwd = workspace();
    const s = store(root, { snapshots: false });
    const session = s.create({ cwd, model: "m" });
    s.appendMessage(session, { role: "user", content: "one" });
    s.appendMessage(session, { role: "user", content: "two" });
    s.closeAll();
    const file = s.eventsFile(session.id);
    const lines = journalLines(file);
    lines.splice(1, 1);
    fs.writeFileSync(file, `${lines.join("\n")}\n`);
    expect(() => store(root, { snapshots: false }).open(session.id, { lock: false, recover: false })).toThrow(/journal is not contiguous/);
    const incremental = store(root, { snapshots: false }).readEventsSince(session.id, 0);
    expect(incremental.contiguous).toBe(false);
  });
});

describe("SessionStore large journal behaviour", () => {
  test("loading with a valid snapshot does not scan archive segments", () => {
    const root = tempDir("yc-sess-bigload-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "m" });
    // Build two generations of events, checkpointing twice so multiple archive segments exist.
    for (let index = 0; index < 60; index++) {
      s.appendMessage(session, { role: index % 2 === 0 ? "user" : "assistant", content: `message ${index} ${"padding".repeat(20)}` });
    }
    s.checkpoint(session);
    for (let index = 60; index < 120; index++) {
      s.appendMessage(session, { role: index % 2 === 0 ? "user" : "assistant", content: `message ${index} ${"padding".repeat(20)}` });
    }
    s.checkpoint(session);
    s.appendMessage(session, { role: "user", content: "tail message" });
    s.closeAll();

    const segments = s.archiveSegments(session.id);
    expect(segments.length).toBe(2);

    // Corrupt the oldest archive segment in the middle. If loading scanned the
    // archives this would throw; with a valid snapshot it must not even be read.
    const oldest = segments[0]!.file;
    const content = fs.readFileSync(oldest, "utf8");
    const midpoint = Math.floor(content.length / 2);
    fs.writeFileSync(oldest, `${content.slice(0, midpoint)}CORRUPT-MIDDLE${content.slice(midpoint + 10)}`);

    const loaded = store(root).open(session.id, { lock: false, recover: false });
    expect(loaded).not.toBeNull();
    expect(loaded!.messages.length).toBe(121);
    expect(loaded!.messages[loaded!.messages.length - 1]!.content).toBe("tail message");

    // Incremental replay from a cursor past the snapshot boundary must not need archives either.
    const reader = store(root);
    const latestSeq = reader.lastSeq(session.id);
    expect(reader.readEventsSince(session.id, latestSeq - 1).events.length).toBe(1);
  }, 20000);

  test("many-events load replays only the tail: archived corruption is invisible until export", () => {
    const root = tempDir("yc-sess-tailproof-");
    const cwd = workspace();
    // Few but chunky events: enough journal volume to prove segmented loading without
    // paying hundreds of fsyncs on slow disks.
    const eventCount = 60;
    const s = store(root);
    const session = s.create({ cwd, model: "m" });
    for (let index = 0; index < eventCount; index++) {
      s.append(session.id, "state", { status: "idle", index, payload: "x".repeat(2048) });
    }
    s.checkpoint(session);
    s.closeAll();

    // Damage an archive segment beyond recognition.
    const segment = s.archiveSegments(session.id)[0]!;
    fs.writeFileSync(segment.file, "total garbage\nmore garbage\n");

    // Load must succeed entirely from the snapshot: the journal is large but no full replay happens.
    const before = Date.now();
    const loaded = store(root).open(session.id, { lock: false, recover: false });
    const elapsed = Date.now() - before;
    expect(loaded?.status).toBe("idle");
    expect(elapsed).toBeLessThan(5000);

    // A full-history read (export) surfaces the corruption loudly instead of silently dropping it.
    expect(() => store(root).export(session.id)).toThrow();
  }, 20000);

  test("export and fork reassemble the complete event history across rotated segments", () => {
    const root = tempDir("yc-sess-export-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "m" });
    s.appendMessage(session, { role: "user", content: "part one" });
    s.checkpoint(session);
    s.appendMessage(session, { role: "assistant", content: "part two" });
    s.checkpoint(session);
    s.appendMessage(session, { role: "user", content: "part three" });

    const exported = s.export(session.id);
    expect(exported.format).toBe("yanhuo-coder-session-events-v1");
    const kinds = exported.events.map((event) => event.kind);
    expect(kinds).toContain("session.created");
    // seq chain complete across the rotation boundaries
    exported.events.forEach((event, index) => {
      expect(event.seq).toBe(index + 1);
    });
    expect(exported.session.messages.length).toBe(3);

    const fork = s.fork(session.id);
    const forkedMessages = fork.messages.map((m) => m.content);
    expect(forkedMessages).toEqual(["part one", "part two", "part three"]);
    s.closeAll();
  });

  test("cross-instance follower observes writer appends and rotation without reopen", () => {
    const root = tempDir("yc-sess-xinst-");
    const cwd = workspace();
    const writer = store(root);
    const follower = store(root);
    const session = writer.create({ cwd, model: "m" });

    for (let index = 0; index < 3; index++) writer.append(session.id, "state", { status: "idle", index });

    // Follower primes its caches through the freshness-validated path.
    const first = follower.readEventsSince(session.id, 0);
    expect(first.contiguous).toBe(true);
    expect(first.latestSeq).toBe(writer.lastSeq(session.id));
    const primeCursor = first.latestSeq;

    // Writer appends more; the follower must observe them without reopening or any
    // explicit invalidation, purely via journal stat validation.
    for (let index = 0; index < 2; index++) writer.append(session.id, "state", { status: "idle", more: index });
    const second = follower.readEventsSince(session.id, primeCursor);
    expect(second.events.length).toBe(2);
    expect(second.events.map((event) => event.seq)).toEqual([primeCursor + 1, primeCursor + 2]);
    expect(second.contiguous).toBe(true);
    expect(second.latestSeq).toBe(primeCursor + 2);
    expect(follower.lastSeq(session.id, { fresh: true })).toBe(primeCursor + 2);

    // Writer checkpoints (rotating the journal away) before appending anything new.
    // The follower's cache validation stat still describes the pre-rotation file.
    writer.checkpoint(session);
    const atBoundary = follower.readEventsSince(session.id, primeCursor + 2);
    expect(atBoundary.events.length).toBe(0);
    expect(atBoundary.contiguous).toBe(true);
    expect(atBoundary.latestSeq).toBe(primeCursor + 2);

    // Events appended after the rotation must still reach the follower contiguously,
    // even though its cursor was taken before the rotation happened.
    for (let index = 0; index < 4; index++) writer.append(session.id, "state", { status: "idle", post: index });
    const across = follower.readEventsSince(session.id, primeCursor);
    expect(across.events.length).toBe(6);
    expect(across.events[0]!.seq).toBe(primeCursor + 1);
    expect(across.contiguous).toBe(true);
    expect(across.latestSeq).toBe(primeCursor + 6);

    // A cursor past the rotation boundary uses the active-only fast path.
    const tailOnly = follower.readEventsSince(session.id, across.latestSeq - 1);
    expect(tailOnly.events.length).toBe(1);
    expect(tailOnly.contiguous).toBe(true);

    writer.closeAll();
    follower.closeAll();
  });

  test("incremental replay stays contiguous across rotations", () => {
    const root = tempDir("yc-sess-cursor-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "m" });
    const seen: number[] = [];
    let cursor = 0;
    for (let round = 0; round < 5; round++) {
      for (let index = 0; index < 10; index++) {
        s.append(session.id, "state", { status: "idle", round, index });
      }
      if (round % 2 === 1) s.checkpoint(session);
      const chunk = s.readEventsSince(session.id, cursor);
      expect(chunk.contiguous).toBe(true);
      for (const event of chunk.events) seen.push(event.seq);
      cursor = chunk.latestSeq;
    }
    // Every event observed exactly once, in order, with no gaps across five rotations.
    expect(seen).toEqual(Array.from({ length: 51 }, (_, index) => index + 1));
    s.closeAll();
  }, 20000);
});

describe("SessionStore recovery with snapshots", () => {
  test("interrupted tool calls inside snapshot state are still marked after rotation", () => {
    const root = tempDir("yc-sess-recover-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "m" });
    s.appendMessage(session, { role: "user", content: "task" });
    s.appendMessage(session, {
      role: "assistant",
      content: "",
      toolCalls: [{ id: "call-in-snapshot", name: "write_file", argumentsJson: JSON.stringify({ path: "x", content: "y" }) }],
    });
    // Checkpoint captures the unpaired tool call inside the snapshot state, then rotates
    // the journal away. Recovery must still synthesize the interrupted tool result.
    s.checkpoint(session);
    s.recordState(session, "executing_tool", "turn-crash");
    s.closeAll();

    const firstStore = store(root);
    const recovered = firstStore.open(session.id);
    expect(recovered?.status).toBe("interrupted");
    const toolMessages = recovered?.messages.filter((message) => message.role === "tool") ?? [];
    expect(toolMessages.length).toBe(1);
    expect(toolMessages[0]?.isError).toBe(true);
    expect(toolMessages[0]?.content).toContain("interrupted");
    expect(toolMessages[0]?.metadata?.recovered).toBe(true);
    expect(validateToolMessagePairing(recovered?.messages ?? []).ok).toBe(true);
    firstStore.closeAll();

    // Recovery must be idempotent: a second open does not double-synthesize.
    const store2 = store(root);
    const again = store2.open(session.id);
    expect(again?.messages.filter((message) => message.role === "tool").length).toBe(1);
    store2.closeAll();
  });

  test("completed tool results inside snapshot state are not re-marked as interrupted", () => {
    const root = tempDir("yc-sess-norecover-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "m" });
    s.appendMessage(session, { role: "user", content: "task" });
    s.appendMessage(session, {
      role: "assistant",
      content: "",
      toolCalls: [{ id: "paired-call", name: "write_file", argumentsJson: "{}" }],
    });
    s.appendMessage(session, { role: "tool", toolCallId: "paired-call", name: "write_file", content: "done" });
    s.checkpoint(session);
    s.recordState(session, "executing_tool", "turn-1");
    s.closeAll();

    const eventsBefore = s.readEventsSince(session.id, 0).events.length;
    const recovered = store(root).open(session.id);
    // The call IS paired inside the snapshot, so no synthetic message may be added —
    // only the interrupted state transition.
    expect(recovered?.messages.filter((message) => message.role === "tool").length).toBe(1);
    expect(recovered?.status).toBe("interrupted");
    const eventsAfter = store(root).readEventsSince(session.id, 0).events.length;
    expect(eventsAfter - eventsBefore).toBeLessThanOrEqual(2);
  });
});

describe("SessionStore writer lock hardening", () => {
  test("rejects a second writer in the same process and tolerates read-only peeks", () => {
    const root = tempDir("yc-sess-lock-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "m" });
    s.acquireLock(session.id);
    const contender = store(root);
    expect(() => contender.open(session.id)).toThrow("already open");
    expect(() => contender.peek(session.id)).not.toThrow();
    s.closeAll();
    // After release the session can be opened again.
    expect(store(root).open(session.id)).not.toBeNull();
  });

  test("a young unreadable lock file is not stolen, an old one is reclaimed", () => {
    const root = tempDir("yc-sess-lockgrace-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "m" });
    s.closeAll();
    const lockFile = s.lockFile(session.id);
    // Simulate a lock a concurrently starting process just created but has not finished writing.
    fs.writeFileSync(lockFile, '{"token":"incompl');
    expect(() => store(root).acquireLock(session.id)).toThrow(/already open/);
    // Age the file beyond the grace period: now it can only be crash residue.
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lockFile, old, old);
    expect(() => store(root).acquireLock(session.id)).not.toThrow();
    store(root).closeAll();
  });

  test("a lock left by a dead process is reclaimed", () => {
    const root = tempDir("yc-sess-lockdead-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "m" });
    s.closeAll();
    const lockFile = s.lockFile(session.id);
    // Use a pid that is extremely unlikely to be alive.
    fs.writeFileSync(lockFile, JSON.stringify({ token: "other-process-token", pid: 4194303, at: new Date().toISOString() }));
    expect(() => store(root).acquireLock(session.id)).not.toThrow();
    store(root).closeAll();
  });

  test("a lock held by a live process is respected", () => {
    const root = tempDir("yc-sess-locklive-");
    const cwd = workspace();
    const s = store(root);
    const session = s.create({ cwd, model: "m" });
    s.closeAll();
    const lockFile = s.lockFile(session.id);
    fs.writeFileSync(lockFile, JSON.stringify({ token: "someone-else", pid: process.pid, at: new Date().toISOString() }));
    // pid is ours but the token is not: another writer identity in the same pid (fork-style) — respected.
    expect(() => store(root).acquireLock(session.id)).toThrow("already open");
  });
});

describe("journal primitives", () => {
  test("readEventsFileFromOffset validates line boundaries and rejects bad offsets", () => {
    const dir = tempDir("yc-journal-prim-");
    const file = path.join(dir, "events.jsonl");
    const event1 = JSON.stringify({ seq: 1, id: "e1", sessionId: "s", at: "t", kind: "state", data: {} });
    const event2 = JSON.stringify({ seq: 2, id: "e2", sessionId: "s", at: "t", kind: "state", data: {} });
    fs.writeFileSync(file, `${event1}\n${event2}\n`);

    // Reading from the exact boundary yields only the second event.
    const offset = Buffer.byteLength(event1) + 1;
    const tail = readEventsFileFromOffset(file, offset);
    expect(tail).not.toBeNull();
    expect(tail!.length).toBe(1);
    expect(tail![0]!.seq).toBe(2);

    // Misaligned offsets are rejected so callers fall back to a full scan.
    expect(readEventsFileFromOffset(file, offset + 1)).toBeNull();
    // Offset beyond the end of file is rejected.
    expect(readEventsFileFromOffset(file, 999999)).toBeNull();
    // Offset zero reads everything.
    expect(readEventsFileFromOffset(file, 0)!.length).toBe(2);
    // Offset exactly at end of file yields an empty tail.
    expect(readEventsFileFromOffset(file, Buffer.byteLength(`${event1}\n${event2}\n`))!.length).toBe(0);
  });

  test("valid JSON with a malformed event envelope is hard corruption even at the tail", () => {
    const dir = tempDir("yc-journal-envelope-");
    const file = path.join(dir, "events.jsonl");
    fs.writeFileSync(file, `${JSON.stringify({ seq: 99, note: "complete json but not an event" })}\n`);
    expect(() => readEventsFile(file)).toThrow(/invalid event envelope/);
    const unterminated = path.join(dir, "unterminated.jsonl");
    fs.writeFileSync(unterminated, JSON.stringify({ seq: 99, note: "complete json but not an event" }));
    expect(() => repairTornTail(unterminated)).toThrow(/invalid final event envelope/);

    const base = { seq: 1, id: "evt", sessionId: "session", kind: "session.created", at: new Date().toISOString(), data: {} };
    for (const [name, mutation] of Object.entries({
      zeroSeq: { seq: 0 },
      emptyId: { id: "" },
      arrayData: { data: [] },
    })) {
      const invalid = path.join(dir, `${name}.jsonl`);
      fs.writeFileSync(invalid, `${JSON.stringify({ ...base, ...mutation })}\n`);
      expect(() => readEventsFile(invalid)).toThrow(/invalid event envelope/);
    }
  });

  test("repairTornTail truncates garbage, finalizes complete events, and leaves clean files untouched", () => {
    const dir = tempDir("yc-journal-repair-");
    const file = path.join(dir, "events.jsonl");

    // Garbage fragment: truncated.
    fs.writeFileSync(file, `${JSON.stringify({ seq: 1, id: "e", sessionId: "s", at: "t", kind: "state", data: {} })}\n{"seq":2,"part`);
    const truncated = repairTornTail(file);
    expect(truncated.removedBytes).toBeGreaterThan(0);
    expect(fs.readFileSync(file, "utf8").endsWith("}\n")).toBe(true);

    // Complete event missing newline: finalized.
    const orphan = JSON.stringify({ seq: 2, id: "e2", sessionId: "s", at: "t", kind: "state", data: {} });
    fs.appendFileSync(file, orphan);
    const finalized = repairTornTail(file);
    expect(finalized.finalizedBytes).toBe(orphan.length);
    expect(fs.readFileSync(file, "utf8").endsWith("}\n")).toBe(true);

    // Clean file: untouched.
    const before = fs.readFileSync(file, "utf8");
    const clean = repairTornTail(file);
    expect(clean.removedBytes).toBe(0);
    expect(clean.finalizedBytes).toBe(0);
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });
});
