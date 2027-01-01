import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { DaemonClient, type YanhuoDaemon } from "../../packages/daemon/src/index";
import { SessionStore } from "../../packages/sessions/src/index";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";
import { startDaemonForTest, waitForCondition } from "../helpers/daemon";
import { openAiChatTextSse, openAiChatToolCallSse, startMockModelServer } from "../helpers/mockModelServer";

registerTempDirCleanup();

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

function tempDir(prefix: string): string {
  return makeTempDir(prefix);
}

async function stopDaemon(daemon: YanhuoDaemon): Promise<void> {
  if (!daemon.isStopped) await daemon.stop({ mode: "now" });
}

function eventStream(client: DaemonClient): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  client.onEvent((event) => events.push(event));
  return events;
}

async function createSession(client: DaemonClient, cwd: string): Promise<Record<string, unknown>> {
  const result = await client.request("session/create", { cwd, title: "daemon integration" }) as { session: Record<string, unknown> };
  return result.session;
}

function sessionIdOf(session: Record<string, unknown>): string {
  return String(session.id);
}

async function waitForKind(events: Array<Record<string, unknown>>, kind: string, timeoutMs = 5000): Promise<Record<string, unknown>> {
  const started = Date.now();
  for (;;) {
    const found = events.find((event) => event.kind === kind);
    if (found) return found;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${kind}; saw ${events.map((event) => event.kind).join(",")}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

interface DaemonAttachInternals {
  methodSessionAttach: (this: unknown, state: unknown, params: Record<string, unknown>) => {
    result: Record<string, unknown>;
    afterResponse: () => void;
  };
  emitTransient: (sessionId: string, kind: string, data: Record<string, unknown>) => unknown;
  pumpDurableEvents: (sessionId: string) => unknown;
  runtime: { store: SessionStore };
}

function daemonInternals(daemon: YanhuoDaemon): DaemonAttachInternals {
  return daemon as unknown as DaemonAttachInternals;
}

function afterAttachPrepared(daemon: YanhuoDaemon, hook: () => void): () => void {
  const internals = daemonInternals(daemon);
  const original = internals.methodSessionAttach;
  internals.methodSessionAttach = function (this: unknown, state: unknown, params: Record<string, unknown>) {
    const attached = original.call(this, state, params);
    hook();
    return attached;
  };
  return () => {
    internals.methodSessionAttach = original;
  };
}

describe("daemon session runtime over real IPC", () => {
  test("concurrent duplicate idempotencyKey submissions share one turn and never execute twice", async () => {
    const home = tempDir("yc-daemon-idem-home-");
    const cwd = tempDir("yc-daemon-idem-work-");
    const server = await startMockModelServer(() => ({
      sse: openAiChatTextSse("idempotent answer", { usage: { prompt_tokens: 8, completion_tokens: 3 } }),
      delayMs: 180,
    }));
    cleanup.push(server.close);
    const daemon = await startDaemonForTest({ home, cwd, baseUrl: server.baseUrl });
    cleanup.push(() => stopDaemon(daemon));
    const client = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token, clientName: "idem" });
    const events = eventStream(client);
    const session = await createSession(client, cwd);
    const sessionId = sessionIdOf(session);
    await client.request("session/attach", { sessionId, afterSeq: 0 });

    const key = "idempotency-key-concurrent";
    const [first, second] = await Promise.all([
      client.request("session/prompt", { sessionId, text: "answer once", idempotencyKey: key }),
      client.request("session/prompt", { sessionId, text: "answer once", idempotencyKey: key }),
    ]) as [{ turnId: string; deduplicated: boolean }, { turnId: string; deduplicated: boolean }];
    expect(first.turnId).toBe(second.turnId);
    expect([first.deduplicated, second.deduplicated].sort()).toEqual([false, true]);

    await waitForKind(events, "turn.completed");
    await waitForCondition(() => server.requests.length === 1);
    expect(server.requests.length).toBe(1);

    const repeated = await client.request("session/prompt", { sessionId, text: "answer once", idempotencyKey: key }) as { turnId: string; deduplicated: boolean };
    expect(repeated.turnId).toBe(first.turnId);
    expect(repeated.deduplicated).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(server.requests.length).toBe(1);

    const store = new SessionStore(path.join(home, "sessions"));
    const durable = store.findTurnByIdempotencyKey(sessionId, key);
    expect(durable?.turnId).toBe(first.turnId);
    expect(durable?.status).toBe("completed");
    client.close();
  }, 15000);

  test("idempotencyKey survives daemon restart and still returns the original completed turn", async () => {
    const home = tempDir("yc-daemon-idem-restart-home-");
    const cwd = tempDir("yc-daemon-idem-restart-work-");
    const server = await startMockModelServer(() => ({
      sse: openAiChatTextSse("restart durable answer", { usage: { prompt_tokens: 7, completion_tokens: 2 } }),
    }));
    cleanup.push(server.close);
    const firstDaemon = await startDaemonForTest({ home, cwd, baseUrl: server.baseUrl });
    const firstClient = await DaemonClient.connect({ endpoint: firstDaemon.endpoint, token: firstDaemon.token });
    const session = await createSession(firstClient, cwd);
    const sessionId = sessionIdOf(session);
    const key = "restart-proof-idempotency-key";
    const first = await firstClient.request("session/prompt", { sessionId, text: "run once across restart", idempotencyKey: key }) as { turnId: string; deduplicated: boolean };
    expect(first.deduplicated).toBe(false);
    await waitForCondition(() => {
      const events = new SessionStore(path.join(home, "sessions")).readEventsSince(sessionId, 0).events;
      return events.some((event) => event.kind === "turn.completed" && event.data.turnId === first.turnId);
    }, 5000);
    firstClient.close();
    await firstDaemon.stop({ mode: "now" });
    expect(server.requests.length).toBe(1);

    // Rotate the journal while the daemon is offline. The restart duplicate must
    // therefore come from archive reassembly, not merely from the easy active-file
    // happy path.
    const offlineStore = new SessionStore(path.join(home, "sessions"));
    const offlineSession = offlineStore.open(sessionId, { lock: true, recover: false });
    expect(offlineSession).toBeTruthy();
    expect(offlineStore.checkpoint(offlineSession!)).not.toBeNull();
    expect(offlineStore.archiveSegments(sessionId).length).toBeGreaterThan(0);
    offlineStore.closeAll();

    const secondDaemon = await startDaemonForTest({ home, cwd, baseUrl: server.baseUrl });
    cleanup.push(() => stopDaemon(secondDaemon));
    const secondClient = await DaemonClient.connect({ endpoint: secondDaemon.endpoint, token: secondDaemon.token });
    const duplicate = await secondClient.request("session/prompt", { sessionId, text: "run once across restart", idempotencyKey: key }) as { turnId: string; deduplicated: boolean };
    expect(duplicate).toMatchObject({ turnId: first.turnId, deduplicated: true });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(server.requests.length).toBe(1);
    secondClient.close();
  }, 15000);

  test("a failed first turn does not reject or misattribute the prompt queued behind it", async () => {
    const home = tempDir("yc-daemon-queue-failure-home-");
    const cwd = tempDir("yc-daemon-queue-failure-work-");
    const server = await startMockModelServer((request) => {
      if (request.count === 1) {
        return {
          sse: [`data: ${JSON.stringify({ error: { message: "injected model failure" } })}\n\n`],
          delayMs: 160,
        };
      }
      return { sse: openAiChatTextSse("queued prompt answer", { usage: { prompt_tokens: 8, completion_tokens: 3 } }) };
    });
    cleanup.push(server.close);
    const daemon = await startDaemonForTest({ home, cwd, baseUrl: server.baseUrl });
    cleanup.push(() => stopDaemon(daemon));
    const client = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token });
    const events = eventStream(client);
    const session = await createSession(client, cwd);
    const sessionId = sessionIdOf(session);
    await client.request("session/attach", { sessionId, afterSeq: 0 });

    const first = await client.request("session/prompt", { sessionId, text: "fail the first turn" }) as { turnId: string };
    const secondOutcome = client.request("session/prompt", {
      sessionId,
      text: "queued prompt must survive the first failure",
      idempotencyKey: "queued-after-failure",
    }) as Promise<{ turnId: string; deduplicated: boolean }>;

    const second = await secondOutcome;
    expect(second.turnId).toBeTruthy();
    expect(second.turnId).not.toBe(first.turnId);
    expect(second.deduplicated).toBe(false);

    const failed = await waitForKind(events, "turn.failed");
    expect(String((failed.data as { turnId?: unknown }).turnId)).toBe(first.turnId);
    await waitForCondition(() => events.some((event) =>
      event.kind === "turn.completed" && String((event.data as { turnId?: unknown }).turnId) === second.turnId,
    ), 7000);
    await waitForCondition(() => server.requests.length === 2, 3000);

    const retry = await client.request("session/prompt", {
      sessionId,
      text: "queued prompt must survive the first failure",
      idempotencyKey: "queued-after-failure",
    }) as { turnId: string; deduplicated: boolean };
    expect(retry).toMatchObject({ turnId: second.turnId, deduplicated: true });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(server.requests.length).toBe(2);

    const store = new SessionStore(path.join(home, "sessions"));
    expect(store.findTurnByIdempotencyKey(sessionId, "queued-after-failure")?.turnId).toBe(second.turnId);
    const starts = store.readEventsSince(sessionId, 0).events.filter((event) => event.kind === "turn.started");
    expect(starts.map((event) => event.data.turnId)).toEqual([first.turnId, second.turnId]);
    client.close();
  }, 15000);

  test("cancellation before durable start rejects that execution instead of hanging its start RPC", async () => {
    const home = tempDir("yc-daemon-start-cancel-home-");
    const cwd = tempDir("yc-daemon-start-cancel-work-");
    const server = await startMockModelServer(() => ({
      sse: openAiChatTextSse("late answer", { usage: { prompt_tokens: 6, completion_tokens: 2 } }),
      delayMs: 500,
    }));
    cleanup.push(server.close);
    const daemon = await startDaemonForTest({ home, cwd, baseUrl: server.baseUrl });
    cleanup.push(() => stopDaemon(daemon));
    const client = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token });
    const session = await createSession(client, cwd);
    const sessionId = sessionIdOf(session);
    await client.request("session/prompt", { sessionId, text: "hold the queue before cancelling" });

    const queuedOutcome = client.request("session/prompt", {
      sessionId,
      text: "cancelled while queued",
      idempotencyKey: "cancel-before-start",
    }, 3000).then(
      () => "resolved",
      (error) => error as { code?: unknown; message?: unknown },
    );
    const cancel = await client.request("session/cancel", { sessionId }) as { cancelled: boolean };
    expect(cancel.cancelled).toBe(true);
    const queued = await queuedOutcome;
    expect(queued).not.toBe("resolved");
    expect((queued as { code?: unknown }).code).toBe("INTERNAL_ERROR");
    expect(String((queued as { message?: unknown }).message)).toMatch(/cancelled|abort/i);

    const store = new SessionStore(path.join(home, "sessions"));
    expect(store.findTurnByIdempotencyKey(sessionId, "cancel-before-start")).toBeNull();
    expect(store.readEventsSince(sessionId, 0).events.filter((event) => event.kind === "turn.started")).toHaveLength(1);
    client.close();
  }, 10000);

  test("client disconnect does not abort a turn; reconnect cursor replays durable and live gaps without journal loss", async () => {
    const home = tempDir("yc-daemon-reconnect-home-");
    const cwd = tempDir("yc-daemon-reconnect-work-");
    const server = await startMockModelServer(() => ({
      sse: openAiChatTextSse("survived disconnect", { usage: { prompt_tokens: 10, completion_tokens: 4 }, chunks: 3 }),
      delayMs: 350,
    }));
    cleanup.push(server.close);
    const daemon = await startDaemonForTest({ home, cwd, baseUrl: server.baseUrl });
    cleanup.push(() => stopDaemon(daemon));

    const firstClient = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token, clientName: "first" });
    const firstEvents = eventStream(firstClient);
    const session = await createSession(firstClient, cwd);
    const sessionId = sessionIdOf(session);
    const attach = await firstClient.request("session/attach", { sessionId, afterSeq: 0 }) as { subscriptionId: string; cursor: { journalSeq: number; streamSeq: number; daemonInstanceId?: string } };
    expect(attach.subscriptionId).toBeTruthy();
    const prompt = await firstClient.request("session/prompt", { sessionId, text: "keep working after disconnect" }) as {
      turnId: string;
      cursor: { journalSeq: number; streamSeq: number; daemonInstanceId?: string };
    };
    expect(prompt.turnId).toBeTruthy();
    // Disconnecting the only client is a transport event, not a cancellation.
    firstClient.close();

    const secondClient = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token, clientName: "second" });
    const secondEvents = eventStream(secondClient);
    const reattach = await secondClient.request("session/attach", {
      sessionId,
      cursor: {
        journalSeq: prompt.cursor.journalSeq,
        streamSeq: prompt.cursor.streamSeq,
        ...(prompt.cursor.daemonInstanceId ? { daemonInstanceId: prompt.cursor.daemonInstanceId } : {}),
      },
    }) as { replayComplete: boolean; cursor: { journalSeq: number; streamSeq: number } };
    expect(reattach.replayComplete).toBe(true);

    const completed = await waitForKind(secondEvents, "turn.completed", 7000);
    expect(completed.transient).toBe(false);
    expect(String((completed.data as { turnId?: unknown }).turnId)).toBe(prompt.turnId);

    const durableReplay = secondEvents
      .filter((event) => event.transient === false)
      .map((event) => Number(event.journalSeq));
    expect(durableReplay.length).toBeGreaterThan(0);
    for (let index = 1; index < durableReplay.length; index++) {
      expect(durableReplay[index]).toBe(durableReplay[index - 1]! + 1);
    }
    expect(durableReplay[0]).toBe(prompt.cursor.journalSeq + 1);
    const liveDelta = secondEvents.find((event) => event.kind === "message.delta" && event.transient === true);
    expect(liveDelta).toBeTruthy();
    expect(liveDelta?.journalSeq).toBeNull();
    expect(firstEvents.some((event) => event.kind === "turn.completed")).toBe(false);
    secondClient.close();
  }, 15000);

  test("session/detach stops delivery without aborting the in-flight turn", async () => {
    const home = tempDir("yc-daemon-detach-home-");
    const cwd = tempDir("yc-daemon-detach-work-");
    const server = await startMockModelServer(() => ({
      sse: openAiChatTextSse("completed after detach", { usage: { prompt_tokens: 7, completion_tokens: 2 } }),
      delayMs: 250,
    }));
    cleanup.push(server.close);
    const daemon = await startDaemonForTest({ home, cwd, baseUrl: server.baseUrl });
    cleanup.push(() => stopDaemon(daemon));
    const client = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token });
    const session = await createSession(client, cwd);
    const sessionId = sessionIdOf(session);
    const attach = await client.request("session/attach", { sessionId, afterSeq: 0 }) as { subscriptionId: string };
    const prompt = await client.request("session/prompt", { sessionId, text: "continue after detach" }) as { turnId: string };
    const detached = await client.request("session/detach", { subscriptionId: attach.subscriptionId }) as { detached: boolean };
    expect(detached.detached).toBe(true);

    const store = new SessionStore(path.join(home, "sessions"));
    await waitForCondition(() => store.readEventsSince(sessionId, 0).events.some((event) =>
      event.kind === "turn.completed" && event.data.turnId === prompt.turnId && event.data.stopReason === "end_turn",
    ), 5000);
    client.close();
  }, 10000);

  test("attach afterSeq=0 replays the complete durable journal contiguously after an unattached turn", async () => {
    const home = tempDir("yc-daemon-afterseq-home-");
    const cwd = tempDir("yc-daemon-afterseq-work-");
    const server = await startMockModelServer(() => ({
      sse: openAiChatTextSse("durable replay answer", { usage: { prompt_tokens: 8, completion_tokens: 3 }, chunks: 2 }),
    }));
    cleanup.push(server.close);
    const daemon = await startDaemonForTest({ home, cwd, baseUrl: server.baseUrl });
    cleanup.push(() => stopDaemon(daemon));
    const client = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token });
    const session = await createSession(client, cwd);
    const sessionId = sessionIdOf(session);
    const prompt = await client.request("session/prompt", { sessionId, text: "complete before attach" }) as { turnId: string };
    const store = new SessionStore(path.join(home, "sessions"));
    await waitForCondition(() => store.readEventsSince(sessionId, 0).events.some((event) => event.kind === "turn.completed" && event.data.turnId === prompt.turnId), 5000);

    const events = eventStream(client);
    const attach = await client.request("session/attach", { sessionId, afterSeq: 0 }) as { replayComplete: boolean };
    expect(attach.replayComplete).toBe(true);
    await waitForCondition(() => events.some((event) => event.kind === "turn.completed" && event.transient === false), 3000);
    const durableSeqs = events.filter((event) => event.transient === false).map((event) => Number(event.journalSeq));
    expect(durableSeqs.length).toBeGreaterThan(1);
    expect(durableSeqs).toEqual(Array.from({ length: durableSeqs.length }, (_, index) => index + 1));
    expect(events.some((event) => event.kind === "message.user" && event.transient === false)).toBe(true);
    expect(events.some((event) => event.kind === "turn.completed" && event.transient === false)).toBe(true);
    client.close();
  }, 10000);

  test("numeric afterSeq replays durable history without rewriting old transient noise", async () => {
    const home = tempDir("yc-daemon-numeric-attach-home-");
    const cwd = tempDir("yc-daemon-numeric-attach-work-");
    const server = await startMockModelServer(() => ({
      sse: openAiChatTextSse("live after attach", { usage: { prompt_tokens: 5, completion_tokens: 2 }, chunks: 2 }),
    }));
    cleanup.push(server.close);
    const daemon = await startDaemonForTest({ home, cwd, baseUrl: server.baseUrl });
    cleanup.push(() => stopDaemon(daemon));
    const client = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token });
    const events = eventStream(client);
    const session = await createSession(client, cwd);
    const sessionId = sessionIdOf(session);

    await client.request("session/attach", { sessionId, afterSeq: 0 });
    const createdReplay = await waitForKind(events, "session.created");
    expect(createdReplay.transient).toBe(false);
    expect(events.some((event) => event.transient === true)).toBe(false);

    await client.request("session/prompt", { sessionId, text: "produce a live delta" });
    const delta = await waitForKind(events, "message.delta");
    expect(delta.transient).toBe(true);
    client.close();
  }, 10000);

  test("attach buffers live journal and transient events until durable replay finishes", async () => {
    const home = tempDir("yc-daemon-attach-order-home-");
    const cwd = tempDir("yc-daemon-attach-order-work-");
    const server = await startMockModelServer(() => ({ sse: openAiChatTextSse("unused") }));
    cleanup.push(server.close);
    const daemon = await startDaemonForTest({ home, cwd, baseUrl: server.baseUrl });
    cleanup.push(() => stopDaemon(daemon));
    const client = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token });
    const events = eventStream(client);
    const session = await createSession(client, cwd);
    const sessionId = sessionIdOf(session);
    const internals = daemonInternals(daemon);

    // This deterministically reproduces the microtask race: the subscription has
    // been registered and its replay batch prepared, but the post-response replay
    // has not run yet. A journal append plus a live transient must not leapfrog it.
    const restore = afterAttachPrepared(daemon, () => {
      internals.runtime.store.append(sessionId, "state", { status: "running", activeTurnId: "turn-race" });
      internals.pumpDurableEvents(sessionId);
      internals.emitTransient(sessionId, "test.interleaved", { marker: "after-registration" });
    });
    try {
      await client.request("session/attach", { sessionId, afterSeq: 0 });
    } finally {
      restore();
    }
    await waitForCondition(() => events.some((event) => event.kind === "test.interleaved"), 2000);

    const durableSeqs = events.filter((event) => event.transient === false).map((event) => Number(event.journalSeq));
    expect(durableSeqs).toEqual([1, 2]);
    const createdIndex = events.findIndex((event) => event.kind === "session.created" && event.transient === false);
    const liveDurableIndex = events.findIndex((event) => event.transient === false && Number(event.journalSeq) === 2);
    const interleavedIndex = events.findIndex((event) => event.kind === "test.interleaved");
    expect(createdIndex).toBeGreaterThanOrEqual(0);
    expect(liveDurableIndex).toBeGreaterThan(createdIndex);
    expect(interleavedIndex).toBeGreaterThan(liveDurableIndex);
    client.close();
  }, 10000);

  test("attach replay buffer overflow is explicit resync state rather than silent loss or unbounded memory", async () => {
    const home = tempDir("yc-daemon-attach-overflow-home-");
    const cwd = tempDir("yc-daemon-attach-overflow-work-");
    const server = await startMockModelServer(() => ({ sse: openAiChatTextSse("unused") }));
    cleanup.push(server.close);
    const daemon = await startDaemonForTest({
      home,
      cwd,
      baseUrl: server.baseUrl,
      daemonOptions: { attachReplayBufferSize: 2 },
    });
    cleanup.push(() => stopDaemon(daemon));
    const client = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token });
    const events = eventStream(client);
    const session = await createSession(client, cwd);
    const sessionId = sessionIdOf(session);
    const internals = daemonInternals(daemon);

    const restore = afterAttachPrepared(daemon, () => {
      for (let index = 0; index < 3; index++) {
        internals.emitTransient(sessionId, "test.overflow_probe", { index });
      }
    });
    try {
      await client.request("session/attach", { sessionId, afterSeq: 0 });
    } finally {
      restore();
    }

    const snapshot = await waitForKind(events, "session.snapshot", 2000);
    expect((snapshot.data as { resyncRequired?: unknown }).resyncRequired).toBe(true);
    expect((snapshot.data as { replayOverflow?: unknown }).replayOverflow).toBe(true);
    expect(events.some((event) => event.kind === "test.overflow_probe")).toBe(false);
    expect(events.some((event) => event.kind === "session.created" && event.transient === false)).toBe(true);
    expect(await client.request("daemon/ping")).toMatchObject({ ok: true });
    client.close();
  }, 10000);

  test("oversized durable replay is marked and replay continues without bricking attach", async () => {
    const home = tempDir("yc-daemon-oversize-replay-home-");
    const cwd = tempDir("yc-daemon-oversize-replay-work-");
    const maxFrameBytes = 16 * 1024;
    const server = await startMockModelServer(() => ({ sse: openAiChatTextSse("unused") }));
    cleanup.push(server.close);
    const daemon = await startDaemonForTest({
      home,
      cwd,
      baseUrl: server.baseUrl,
      daemonOptions: { maxFrameBytes },
    });
    cleanup.push(() => stopDaemon(daemon));
    const client = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token, maxFrameBytes });
    const events = eventStream(client);
    const session = await createSession(client, cwd);
    const sessionId = sessionIdOf(session);
    const internals = daemonInternals(daemon);

    const huge = "x".repeat(32 * 1024);
    internals.runtime.store.append(sessionId, "compaction", {
      compactionId: "oversized-compaction",
      messages: [{ role: "user", content: huge }],
      beforeTokens: 1,
      afterTokens: 1,
      compactionCount: 1,
    });
    internals.runtime.store.append(sessionId, "state", { status: "idle", activeTurnId: null, afterOversize: true });

    const attach = await client.request("session/attach", { sessionId, afterSeq: 0 }) as { replayComplete: boolean };
    expect(attach.replayComplete).toBe(true);
    await waitForCondition(() => events.some((event) => event.kind === "state" && (event.data as { afterOversize?: unknown }).afterOversize === true), 2000);

    const durableSeqs = events.filter((event) => event.transient === false).map((event) => Number(event.journalSeq));
    expect(durableSeqs).toEqual([1, 2, 3]);
    const compaction = events.find((event) => event.transient === false && Number(event.journalSeq) === 2);
    expect(compaction?.kind).toBe("compaction");
    expect((compaction?.data as { oversizeOmitted?: unknown }).oversizeOmitted).toBe(true);
    expect((compaction?.data as { originalBytes?: unknown }).originalBytes).toBeGreaterThan(maxFrameBytes);
    expect((compaction?.data as { messages?: unknown }).messages).toBeUndefined();
    const following = events.find((event) => event.transient === false && Number(event.journalSeq) === 3);
    expect(following?.kind).toBe("state");
    expect(await client.request("daemon/ping")).toMatchObject({ ok: true });
    client.close();
  }, 10000);

  test("two attached clients concurrent approval responses CAS once and fan out one resolution", async () => {
    const home = tempDir("yc-daemon-approval-home-");
    const cwd = tempDir("yc-daemon-approval-work-");
    const server = await startMockModelServer((request) => {
      const body = request.body as { messages?: Array<{ role?: string }> };
      if (body.messages?.some((message) => message.role === "tool")) {
        return { sse: openAiChatTextSse("approval flow finished", { usage: { prompt_tokens: 12, completion_tokens: 4 } }) };
      }
      return {
        sse: openAiChatToolCallSse([
          { id: "write-approval", name: "write_file", arguments: { path: "approved.txt", content: "approval result" }, argumentChunks: 2 },
        ], { usage: { prompt_tokens: 10, completion_tokens: 3 } }),
      };
    });
    cleanup.push(server.close);
    const daemon = await startDaemonForTest({ home, cwd, baseUrl: server.baseUrl });
    cleanup.push(() => stopDaemon(daemon));

    const clientA = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token, clientName: "approval-a" });
    const clientB = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token, clientName: "approval-b" });
    const eventsA = eventStream(clientA);
    const eventsB = eventStream(clientB);
    const session = await createSession(clientA, cwd);
    const sessionId = sessionIdOf(session);
    await clientA.request("session/attach", { sessionId, afterSeq: 0 });
    // Approval control events are not discretionary live noise: even a client
    // that suppresses normal live transient events must still see the request.
    await clientB.request("session/attach", { sessionId, afterSeq: 0, includeLive: false });
    await clientA.request("session/prompt", { sessionId, text: "write approved.txt" });

    const requestedA = await waitForKind(eventsA, "approval.requested");
    const requestedB = await waitForKind(eventsB, "approval.requested");
    const requestId = String((requestedA.data as { requestId?: unknown }).requestId);
    expect(String((requestedB.data as { requestId?: unknown }).requestId)).toBe(requestId);

    // A client that attaches only after the request was created still receives
    // the pending control-plane approval even when normal live noise is disabled.
    const clientC = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token, clientName: "approval-late" });
    const eventsC = eventStream(clientC);
    await clientC.request("session/attach", { sessionId, afterSeq: 0, includeLive: false });
    const requestedC = await waitForKind(eventsC, "approval.requested");
    expect(String((requestedC.data as { requestId?: unknown }).requestId)).toBe(requestId);

    const [responseA, responseB] = await Promise.all([
      clientA.request("approval/respond", { requestId, decision: { allowed: true, scope: "once" } }),
      clientB.request("approval/respond", { requestId, decision: { allowed: false, scope: "rejected" } }),
    ]) as [{ status: string; resolution?: { requestId: string; allowed: boolean } }, { status: string; resolution?: { requestId: string; allowed: boolean } }];
    expect([responseA.status, responseB.status].sort()).toEqual(["already_resolved", "resolved"]);
    const winner = responseA.status === "resolved" ? responseA : responseB;
    const loser = responseA.status === "resolved" ? responseB : responseA;
    expect(loser.resolution).toEqual(winner.resolution!);

    await waitForCondition(() =>
      eventsA.filter((event) => event.kind === "approval.resolved").length === 1 &&
      eventsB.filter((event) => event.kind === "approval.resolved").length === 1,
    );
    const duplicate = await clientA.request("approval/respond", { requestId, decision: { allowed: false, scope: "rejected" } }) as { status: string; resolution?: unknown };
    expect(duplicate.status).toBe("already_resolved");
    expect(duplicate.resolution).toEqual(winner.resolution);
    await waitForKind(eventsA, "turn.completed");
    expect(eventsA.filter((event) => event.kind === "approval.resolved").length).toBe(1);
    expect(eventsB.filter((event) => event.kind === "approval.resolved").length).toBe(1);
    expect(eventsC.filter((event) => event.kind === "approval.resolved").length).toBe(1);
    expect(eventsB.some((event) => event.kind === "message.delta" && event.transient === true)).toBe(false);
    expect(eventsC.some((event) => event.kind === "message.delta" && event.transient === true)).toBe(false);
    clientA.close();
    clientB.close();
    clientC.close();
  }, 15000);

  test("late attach receives exactly one original pending approval even after live-ring eviction", async () => {
    const home = tempDir("yc-daemon-approval-ring-home-");
    const cwd = tempDir("yc-daemon-approval-ring-work-");
    const server = await startMockModelServer((request) => {
      const body = request.body as { messages?: Array<{ role?: string }> };
      if (body.messages?.some((message) => message.role === "tool")) {
        return { sse: openAiChatTextSse("approval ring finished", { usage: { prompt_tokens: 8, completion_tokens: 2 } }) };
      }
      return {
        sse: openAiChatToolCallSse([
          { id: "write-ring-approval", name: "write_file", arguments: { path: "ring-approved.txt", content: "approval result" }, argumentChunks: 2 },
        ], { usage: { prompt_tokens: 8, completion_tokens: 2 } }),
      };
    });
    cleanup.push(server.close);
    const daemon = await startDaemonForTest({
      home,
      cwd,
      baseUrl: server.baseUrl,
      daemonOptions: { streamBufferSize: 16, approvalTimeoutMs: 3000 },
    });
    cleanup.push(() => stopDaemon(daemon));
    const firstClient = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token, clientName: "approval-first" });
    const firstEvents = eventStream(firstClient);
    const session = await createSession(firstClient, cwd);
    const sessionId = sessionIdOf(session);
    await firstClient.request("session/attach", { sessionId, afterSeq: 0 });
    await firstClient.request("session/prompt", { sessionId, text: "write ring-approved.txt" });
    const originalRequest = await waitForKind(firstEvents, "approval.requested");
    const requestId = String((originalRequest.data as { requestId?: unknown }).requestId);

    // Generate enough unrelated durable+transient noise that the original approval
    // envelope is necessarily outside the tiny 16-event live ring. Pending control
    // plane state must survive that eviction independently.
    for (let index = 0; index < 20; index++) {
      await firstClient.request("session/update", { sessionId, mode: "default" });
    }

    const lateClient = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token, clientName: "approval-late-after-eviction" });
    const lateEvents = eventStream(lateClient);
    const lateAttach = await lateClient.request("session/attach", { sessionId, afterSeq: 0, includeLive: false }) as {
      cursor: { journalSeq: number; streamSeq: number; daemonInstanceId?: string };
    };
    await waitForKind(lateEvents, "approval.requested");
    const lateRequests = lateEvents.filter((event) => event.kind === "approval.requested");
    expect(lateRequests).toHaveLength(1);
    expect(String((lateRequests[0]!.data as { requestId?: unknown }).requestId)).toBe(requestId);
    expect(lateRequests[0]!.streamSeq).toBe(originalRequest.streamSeq);

    // An object cursor obtained after the approval was requested is only a
    // replay position; it is not evidence that this new client has seen the
    // pending control-plane request. This is the exact ACP replacement-client
    // shape and must still receive the original approval envelope.
    const objectCursorClient = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token, clientName: "approval-object-cursor" });
    const objectCursorEvents = eventStream(objectCursorClient);
    await objectCursorClient.request("session/attach", {
      sessionId,
      cursor: {
        journalSeq: lateAttach.cursor.journalSeq,
        streamSeq: lateAttach.cursor.streamSeq,
        ...(lateAttach.cursor.daemonInstanceId ? { daemonInstanceId: lateAttach.cursor.daemonInstanceId } : {}),
      },
      includeLive: true,
    });
    await waitForKind(objectCursorEvents, "approval.requested");
    const objectRequests = objectCursorEvents.filter((event) => event.kind === "approval.requested");
    expect(objectRequests).toHaveLength(1);
    expect(String((objectRequests[0]!.data as { requestId?: unknown }).requestId)).toBe(requestId);

    const response = await lateClient.request("approval/respond", {
      requestId,
      decision: { allowed: true, scope: "once" },
    }) as { status: string };
    expect(response.status).toBe("resolved");
    await waitForKind(firstEvents, "turn.completed");
    firstClient.close();
    lateClient.close();
    objectCursorClient.close();
  }, 15000);

  test("input request fans out to clients, CAS resolves once, and late attach replays the pending control request", async () => {
    const home = tempDir("yc-daemon-input-home-");
    const cwd = tempDir("yc-daemon-input-work-");
    const server = await startMockModelServer((request) => {
      const body = request.body as { messages?: Array<{ role?: string; content?: unknown }> };
      if (body.messages?.some((message) => message.role === "tool")) {
        return { sse: openAiChatTextSse("input flow finished", { usage: { prompt_tokens: 10, completion_tokens: 3 } }) };
      }
      return {
        sse: openAiChatToolCallSse([
          { id: "ask-input", name: "ask_user", arguments: { question: "Which path should I take?", schema: { type: "object", properties: { answer: { type: "string" } } } }, argumentChunks: 2 },
        ], { usage: { prompt_tokens: 9, completion_tokens: 3 } }),
      };
    });
    cleanup.push(server.close);
    const daemon = await startDaemonForTest({ home, cwd, baseUrl: server.baseUrl });
    cleanup.push(() => stopDaemon(daemon));

    const clientA = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token, clientName: "input-a" });
    const clientB = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token, clientName: "input-b" });
    const eventsA = eventStream(clientA);
    const eventsB = eventStream(clientB);
    const session = await createSession(clientA, cwd);
    const sessionId = sessionIdOf(session);
    await clientA.request("session/attach", { sessionId, afterSeq: 0 });
    await clientB.request("session/attach", { sessionId, afterSeq: 0, includeLive: false });
    await clientA.request("session/prompt", { sessionId, text: "ask me a question" });

    const requestedA = await waitForKind(eventsA, "input.requested");
    const requestedB = await waitForKind(eventsB, "input.requested");
    const requestId = String((requestedA.data as { requestId?: unknown }).requestId);
    expect(String((requestedB.data as { requestId?: unknown }).requestId)).toBe(requestId);
    expect((requestedA.data as { question?: unknown }).question).toBe("Which path should I take?");
    expect((requestedA.data as { sessionId?: unknown }).sessionId).toBe(sessionId);
    expect((requestedA.data as { schema?: unknown }).schema).toMatchObject({ type: "object" });

    const clientC = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token, clientName: "input-late" });
    const eventsC = eventStream(clientC);
    await clientC.request("session/attach", { sessionId, afterSeq: 0, includeLive: false });
    const requestedC = await waitForKind(eventsC, "input.requested");
    expect(String((requestedC.data as { requestId?: unknown }).requestId)).toBe(requestId);
    expect(eventsC.filter((event) => event.kind === "input.requested")).toHaveLength(1);

    const [responseA, responseB] = await Promise.all([
      clientA.request("input/respond", { requestId, answer: "use the safe path" }),
      clientB.request("input/respond", { requestId, answer: "use the fast path" }),
    ]) as [{ status: string; resolution?: { answer: string; resolvedBy?: string } }, { status: string; resolution?: { answer: string; resolvedBy?: string } }];
    expect([responseA.status, responseB.status].sort()).toEqual(["already_resolved", "resolved"]);
    const winner = responseA.status === "resolved" ? responseA : responseB;
    const loser = responseA.status === "resolved" ? responseB : responseA;
    expect(loser.resolution).toEqual(winner.resolution!);
    expect(winner.resolution?.answer).toBe("use the safe path");
    expect(winner.resolution?.resolvedBy).toBeTruthy();

    await waitForCondition(() =>
      eventsA.filter((event) => event.kind === "input.resolved").length === 1 &&
      eventsB.filter((event) => event.kind === "input.resolved").length === 1 &&
      eventsC.filter((event) => event.kind === "input.resolved").length === 1,
    );
    const resolved = eventsA.find((event) => event.kind === "input.resolved");
    expect((resolved?.data as { resolution?: { answer?: unknown; status?: unknown } }).resolution).toMatchObject({
      answer: "use the safe path",
      status: "resolved",
    });
    const duplicate = await clientA.request("input/respond", { requestId, answer: "too late" }) as { status: string; resolution?: unknown };
    expect(duplicate.status).toBe("already_resolved");
    expect(duplicate.resolution).toEqual(winner.resolution);
    await waitForCondition(() => eventsA.some((event) => event.kind === "turn.completed"), 7000);
    expect(eventsB.some((event) => event.kind === "message.delta" && event.transient === true)).toBe(false);
    expect(eventsC.some((event) => event.kind === "message.delta" && event.transient === true)).toBe(false);
    clientA.close();
    clientB.close();
    clientC.close();
  }, 15000);

  test("session/cancel cancels a pending input request exactly like an approval", async () => {
    const home = tempDir("yc-daemon-input-cancel-home-");
    const cwd = tempDir("yc-daemon-input-cancel-work-");
    const server = await startMockModelServer((request) => {
      const body = request.body as { messages?: Array<{ role?: string }> };
      if (body.messages?.some((message) => message.role === "tool")) {
        return { sse: openAiChatTextSse("should not continue after cancel", { usage: { prompt_tokens: 5, completion_tokens: 2 } }) };
      }
      return {
        sse: openAiChatToolCallSse([
          { id: "ask-cancel", name: "ask_user", arguments: { question: "Cancel while waiting?" }, argumentChunks: 2 },
        ], { usage: { prompt_tokens: 5, completion_tokens: 2 } }),
      };
    });
    cleanup.push(server.close);
    const daemon = await startDaemonForTest({ home, cwd, baseUrl: server.baseUrl });
    cleanup.push(() => stopDaemon(daemon));
    const client = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token });
    const events = eventStream(client);
    const session = await createSession(client, cwd);
    const sessionId = sessionIdOf(session);
    await client.request("session/attach", { sessionId, afterSeq: 0 });
    await client.request("session/prompt", { sessionId, text: "ask then cancel" });
    const requested = await waitForKind(events, "input.requested");
    const requestId = String((requested.data as { requestId?: unknown }).requestId);

    const cancel = await client.request("session/cancel", { sessionId }) as { cancelled: boolean; cancelledInputs?: number };
    expect(cancel.cancelled).toBe(true);
    expect(cancel.cancelledInputs).toBe(1);
    const resolved = await waitForKind(events, "input.resolved", 3000);
    expect((resolved.data as { resolution?: { requestId?: unknown; status?: unknown } }).resolution).toMatchObject({
      requestId,
      status: "cancelled",
    });
    const duplicate = await client.request("input/respond", { requestId, answer: "too late" }) as { status: string; resolution?: { status?: unknown } };
    expect(duplicate.status).toBe("already_resolved");
    expect(duplicate.resolution?.status).toBe("cancelled");
    await waitForKind(events, "turn.cancelled", 5000);
    expect(server.requests.length).toBe(1);
    client.close();
  }, 10000);

  test("unanswered input times out fail-closed and the turn continues with a clean tool error", async () => {
    const home = tempDir("yc-daemon-input-timeout-home-");
    const cwd = tempDir("yc-daemon-input-timeout-work-");
    const server = await startMockModelServer((request) => {
      const body = request.body as { messages?: Array<{ role?: string; content?: unknown; isError?: unknown }> };
      if (body.messages?.some((message) => message.role === "tool")) {
        const tool = body.messages.find((message) => message.role === "tool");
        expect(String(tool?.content)).toContain("timed out");
        return { sse: openAiChatTextSse("continued after input timeout", { usage: { prompt_tokens: 8, completion_tokens: 2 } }) };
      }
      return {
        sse: openAiChatToolCallSse([
          { id: "ask-timeout", name: "ask_user", arguments: { question: "No one will answer" }, argumentChunks: 2 },
        ], { usage: { prompt_tokens: 6, completion_tokens: 2 } }),
      };
    });
    cleanup.push(server.close);
    const daemon = await startDaemonForTest({
      home,
      cwd,
      baseUrl: server.baseUrl,
      daemonOptions: { inputTimeoutMs: 80 },
    });
    cleanup.push(() => stopDaemon(daemon));
    const client = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token });
    const events = eventStream(client);
    const session = await createSession(client, cwd);
    const sessionId = sessionIdOf(session);
    await client.request("session/attach", { sessionId, afterSeq: 0 });
    await client.request("session/prompt", { sessionId, text: "ask without answering" });
    const requested = await waitForKind(events, "input.requested");
    const requestId = String((requested.data as { requestId?: unknown }).requestId);

    const resolved = await waitForKind(events, "input.resolved", 3000);
    expect((resolved.data as { resolution?: { status?: unknown; answer?: unknown } }).resolution).toMatchObject({
      status: "expired",
      answer: "",
    });
    const late = await client.request("input/respond", { requestId, answer: "late answer" }) as { status: string; resolution?: { status?: unknown } };
    expect(late.status).toBe("already_resolved");
    expect(late.resolution?.status).toBe("expired");
    await waitForCondition(() => events.some((event) => event.kind === "turn.completed"), 5000);
    expect(server.requests.length).toBe(2);
    client.close();
  }, 10000);

  test("session/cancel while approval is pending fails the approval closed and lets the turn finish", async () => {
    const home = tempDir("yc-daemon-cancel-approval-home-");
    const cwd = tempDir("yc-daemon-cancel-approval-work-");
    const server = await startMockModelServer((request) => {
      const body = request.body as { messages?: Array<{ role?: string }> };
      if (body.messages?.some((message) => message.role === "tool")) {
        return { sse: openAiChatTextSse("cancelled cleanly", { usage: { prompt_tokens: 6, completion_tokens: 2 } }) };
      }
      return {
        sse: openAiChatToolCallSse([
          { id: "write-cancel", name: "write_file", arguments: { path: "cancelled.txt", content: "must not write" }, argumentChunks: 2 },
        ], { usage: { prompt_tokens: 6, completion_tokens: 2 } }),
      };
    });
    cleanup.push(server.close);
    const daemon = await startDaemonForTest({ home, cwd, baseUrl: server.baseUrl });
    cleanup.push(() => stopDaemon(daemon));
    const client = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token });
    const events = eventStream(client);
    const session = await createSession(client, cwd);
    const sessionId = sessionIdOf(session);
    await client.request("session/attach", { sessionId, afterSeq: 0 });
    const prompt = await client.request("session/prompt", { sessionId, text: "write then cancel" }) as { turnId: string };
    const requested = await waitForKind(events, "approval.requested");
    const requestId = String((requested.data as { requestId?: unknown }).requestId);

    const cancel = await client.request("session/cancel", { sessionId }) as { cancelled: boolean; cancelledApprovals: number };
    expect(cancel.cancelled).toBe(true);
    expect(cancel.cancelledApprovals).toBe(1);
    const resolved = await waitForKind(events, "approval.resolved", 3000);
    expect(String((resolved.data as { resolution?: { requestId?: unknown; status?: unknown } }).resolution?.requestId)).toBe(requestId);
    expect((resolved.data as { resolution?: { status?: unknown } }).resolution?.status).toBe("cancelled");
    const completed = await waitForKind(events, "turn.completed", 4000);
    expect(String((completed.data as { turnId?: unknown }).turnId ?? (completed.data as { data?: { turnId?: unknown } }).data?.turnId)).toBe(prompt.turnId);
    expect(fs.existsSync(path.join(cwd, "cancelled.txt"))).toBe(false);
    client.close();
  }, 10000);

  test("unattached approval waits then expires to a fail-closed deny inside the real runtime", async () => {
    const home = tempDir("yc-daemon-approval-timeout-home-");
    const cwd = tempDir("yc-daemon-approval-timeout-work-");
    const server = await startMockModelServer((request) => {
      const body = request.body as { messages?: Array<{ role?: string }> };
      if (body.messages?.some((message) => message.role === "tool")) {
        return { sse: openAiChatTextSse("denied safely", { usage: { prompt_tokens: 8, completion_tokens: 2 } }) };
      }
      return {
        sse: openAiChatToolCallSse([
          { id: "write-timeout", name: "write_file", arguments: { path: "must-not-exist.txt", content: "deny" }, argumentChunks: 2 },
        ], { usage: { prompt_tokens: 6, completion_tokens: 2 } }),
      };
    });
    cleanup.push(server.close);
    const daemon = await startDaemonForTest({
      home,
      cwd,
      baseUrl: server.baseUrl,
      daemonOptions: { approvalTimeoutMs: 80 },
    });
    cleanup.push(() => stopDaemon(daemon));
    const client = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token });
    const session = await createSession(client, cwd);
    const sessionId = sessionIdOf(session);
    const prompt = await client.request("session/prompt", { sessionId, text: "write without an approver" }) as { turnId: string };

    const store = new SessionStore(path.join(home, "sessions"));
    await waitForCondition(() => {
      const events = store.readEventsSince(sessionId, 0).events;
      return events.some((event) => event.kind === "turn.completed" && event.data.turnId === prompt.turnId);
    }, 5000);
    expect(fs.existsSync(path.join(cwd, "must-not-exist.txt"))).toBe(false);
    const events = store.readEventsSince(sessionId, 0).events;
    const completed = events.find((event) => event.kind === "turn.completed" && event.data.turnId === prompt.turnId);
    expect(completed?.data.stopReason).toBe("end_turn");
    client.close();
  }, 10000);

  test("invalid or stale attach cursors degrade to snapshot resync instead of disconnecting", async () => {
    const home = tempDir("yc-daemon-resync-home-");
    const cwd = tempDir("yc-daemon-resync-work-");
    const server = await startMockModelServer(() => ({ sse: openAiChatTextSse("unused") }));
    cleanup.push(server.close);
    const daemon = await startDaemonForTest({ home, cwd, baseUrl: server.baseUrl });
    cleanup.push(() => stopDaemon(daemon));
    const client = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token });
    const events = eventStream(client);
    const session = await createSession(client, cwd);
    const sessionId = sessionIdOf(session);

    const attach = await client.request("session/attach", {
      sessionId,
      cursor: { journalSeq: 999999, streamSeq: 999999, daemonInstanceId: "not-this-daemon" },
    }) as { replayComplete: boolean; resyncRequired?: boolean; subscriptionId: string };
    expect(attach.replayComplete).toBe(false);
    expect(attach.resyncRequired).toBe(true);
    const snapshot = await waitForKind(events, "session.snapshot");
    expect((snapshot.data as { session?: { id?: unknown } }).session?.id).toBe(sessionId);
    const detached = await client.request("session/detach", { subscriptionId: attach.subscriptionId }) as { detached: boolean };
    expect(detached.detached).toBe(true);
    client.close();
  }, 10000);

  test("parallel sessions keep prompt execution, events, and cursors isolated", async () => {
    const home = tempDir("yc-daemon-parallel-home-");
    const cwd = tempDir("yc-daemon-parallel-work-");
    const server = await startMockModelServer(() => ({
      sse: openAiChatTextSse("parallel answer", { usage: { prompt_tokens: 6, completion_tokens: 2 }, chunks: 2 }),
      delayMs: 80,
    }));
    cleanup.push(server.close);
    const daemon = await startDaemonForTest({ home, cwd, baseUrl: server.baseUrl });
    cleanup.push(() => stopDaemon(daemon));
    const clientA = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token, clientName: "parallel-a" });
    const clientB = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token, clientName: "parallel-b" });
    const eventsA = eventStream(clientA);
    const eventsB = eventStream(clientB);
    const sessionA = await createSession(clientA, cwd);
    const sessionB = await createSession(clientB, cwd);
    const idA = sessionIdOf(sessionA);
    const idB = sessionIdOf(sessionB);
    await clientA.request("session/attach", { sessionId: idA, afterSeq: 0 });
    await clientB.request("session/attach", { sessionId: idB, afterSeq: 0 });

    const [promptA, promptB] = await Promise.all([
      clientA.request("session/prompt", { sessionId: idA, text: "session A prompt" }),
      clientB.request("session/prompt", { sessionId: idB, text: "session B prompt" }),
    ]) as [{ turnId: string }, { turnId: string }];
    expect(promptA.turnId).not.toBe(promptB.turnId);
    const [completedA, completedB] = await Promise.all([
      waitForKind(eventsA, "turn.completed"),
      waitForKind(eventsB, "turn.completed"),
    ]);
    expect(String((completedA.data as { turnId?: unknown }).turnId)).toBe(promptA.turnId);
    expect(String((completedB.data as { turnId?: unknown }).turnId)).toBe(promptB.turnId);
    expect(eventsA.every((event) => event.sessionId === idA)).toBe(true);
    expect(eventsB.every((event) => event.sessionId === idB)).toBe(true);
    const streamA = eventsA.map((event) => Number(event.streamSeq));
    const streamB = eventsB.map((event) => Number(event.streamSeq));
    expect(Math.max(...streamA)).toBeGreaterThan(0);
    expect(Math.max(...streamB)).toBeGreaterThan(0);
    await waitForCondition(() => server.requests.length === 2, 3000);
    clientA.close();
    clientB.close();
  }, 10000);

  test("an object cursor evicted from the bounded live stream buffer degrades to snapshot resync", async () => {
    const home = tempDir("yc-daemon-ringevict-home-");
    const cwd = tempDir("yc-daemon-ringevict-work-");
    const server = await startMockModelServer(() => ({
      sse: openAiChatTextSse("many small live deltas", { usage: { prompt_tokens: 9, completion_tokens: 4 }, chunks: 12 }),
    }));
    cleanup.push(server.close);
    const daemon = await startDaemonForTest({
      home,
      cwd,
      baseUrl: server.baseUrl,
      daemonOptions: { streamBufferSize: 16, resyncTailEvents: 8 },
    });
    cleanup.push(() => stopDaemon(daemon));
    const firstClient = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token });
    const firstEvents = eventStream(firstClient);
    const session = await createSession(firstClient, cwd);
    const sessionId = sessionIdOf(session);
    await firstClient.request("session/attach", { sessionId, afterSeq: 0 });
    const prompt = await firstClient.request("session/prompt", { sessionId, text: "overflow the live ring" }) as {
      cursor: { journalSeq: number; streamSeq: number; daemonInstanceId?: string };
    };
    await waitForKind(firstEvents, "turn.completed");

    const secondClient = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token });
    const secondEvents = eventStream(secondClient);
    const attach = await secondClient.request("session/attach", {
      sessionId,
      cursor: {
        journalSeq: prompt.cursor.journalSeq,
        streamSeq: prompt.cursor.streamSeq,
        ...(prompt.cursor.daemonInstanceId ? { daemonInstanceId: prompt.cursor.daemonInstanceId } : {}),
      },
    }) as { replayComplete: boolean; resyncRequired?: boolean };
    expect(attach.replayComplete).toBe(false);
    expect(attach.resyncRequired).toBe(true);
    const snapshot = await waitForKind(secondEvents, "session.snapshot");
    expect(String((snapshot.data as { reason?: unknown }).reason)).toContain("outside the retained buffer");
    await waitForCondition(() => secondEvents.some((event) => event.transient === false), 2000);
    const durableTail = secondEvents.filter((event) => event.transient === false).map((event) => Number(event.journalSeq));
    expect(durableTail.length).toBeGreaterThan(0);
    expect(durableTail.length).toBeLessThanOrEqual(8);
    for (let index = 1; index < durableTail.length; index++) expect(durableTail[index]).toBe(durableTail[index - 1]! + 1);
    firstClient.close();
    secondClient.close();
  }, 10000);

  test("daemon-owned sessions block direct writers but remain readable to followers until clean release", async () => {
    const home = tempDir("yc-daemon-writerlock-home-");
    const cwd = tempDir("yc-daemon-writerlock-work-");
    const daemon = await startDaemonForTest({ home, cwd, baseUrl: "http://127.0.0.1:9/v1" });
    cleanup.push(() => stopDaemon(daemon));
    const client = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token });
    const session = await createSession(client, cwd);
    const sessionId = sessionIdOf(session);
    // Creation through the daemon immediately establishes the same writer
    // ownership a long-running daemon must hold while clients are attached.
    await client.request("session/get", { sessionId });

    const direct = new SessionStore(path.join(home, "sessions"));
    expect(() => direct.open(sessionId, { lock: true, recover: false })).toThrow(/already open/);
    const follower = direct.open(sessionId, { lock: false, recover: false });
    expect(follower?.id).toBe(sessionId);
    client.close();
    await daemon.stop({ mode: "now" });

    const afterRelease = direct.open(sessionId, { lock: true, recover: false });
    expect(afterRelease?.id).toBe(sessionId);
    direct.closeAll();
    expect(fs.existsSync(path.join(home, "sessions", sessionId, "writer.lock"))).toBe(false);
  }, 10000);

  test("drain rejects new create/prompt, waits briefly, cancels in-flight work, and releases ownership", async () => {
    const home = tempDir("yc-daemon-drain-home-");
    const cwd = tempDir("yc-daemon-drain-work-");
    const server = await startMockModelServer(() => ({
      sse: openAiChatTextSse("too late", { usage: { prompt_tokens: 8, completion_tokens: 3 } }),
      delayMs: 2000,
    }));
    cleanup.push(server.close);
    const daemon = await startDaemonForTest({ home, cwd, baseUrl: server.baseUrl });
    cleanup.push(() => stopDaemon(daemon));
    const client = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token });
    const session = await createSession(client, cwd);
    const sessionId = sessionIdOf(session);
    await client.request("session/prompt", { sessionId, text: "long running drain probe" });
    // Wait until the model provider has actually received the HTTP request;
    // otherwise shutdown can cancel the turn before it ever becomes externally
    // visible, making the drain window inherently racy.
    await waitForCondition(() => server.requests.length === 1, 3000);

    const accepted = await client.request("daemon/shutdown", { mode: "drain", timeoutMs: 1200 }) as { accepted: boolean; draining: boolean };
    expect(accepted.accepted).toBe(true);
    expect(accepted.draining).toBe(true);
    const status = await client.request("daemon/status") as { draining: boolean; activeTurns: number };
    expect(status.draining).toBe(true);
    const createRejection = await client.request("session/create", { cwd }).then(
      () => null,
      (error) => error as { code?: unknown },
    );
    expect(createRejection).toMatchObject({ code: "DRAINING" });
    const promptRejection = await client.request("session/prompt", { sessionId, text: "must not start" }).then(
      () => null,
      (error) => error as { code?: unknown },
    );
    expect(promptRejection).toMatchObject({ code: "DRAINING" });
    const steerRejection = await client.request("session/steer", { sessionId, text: "must not strand steering" }).then(
      () => null,
      (error) => error as { code?: unknown },
    );
    expect(steerRejection).toMatchObject({ code: "DRAINING" });

    await waitForCondition(() => daemon.isStopped, 8000, 50);
    expect(fs.existsSync(path.join(home, "daemon.lock"))).toBe(false);
    expect(fs.existsSync(path.join(home, "sessions", sessionId, "writer.lock"))).toBe(false);
    const store = new SessionStore(path.join(home, "sessions"));
    const events = store.readEventsSince(sessionId, 0).events;
    expect(events.some((event) => event.kind === "turn.completed" && ["cancelled", "error"].includes(String(event.data.stopReason)))).toBe(true);
    client.close();
  }, 15000);

  test("drain does not fabricate a durable terminal event for a queued prompt that never started", async () => {
    const home = tempDir("yc-daemon-drain-queue-home-");
    const cwd = tempDir("yc-daemon-drain-queue-work-");
    const server = await startMockModelServer(() => ({
      sse: openAiChatTextSse("too late for queued prompt", { usage: { prompt_tokens: 8, completion_tokens: 3 } }),
      delayMs: 2000,
    }));
    cleanup.push(server.close);
    const daemon = await startDaemonForTest({ home, cwd, baseUrl: server.baseUrl });
    cleanup.push(() => stopDaemon(daemon));
    const client = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token });
    const session = await createSession(client, cwd);
    const sessionId = sessionIdOf(session);
    const first = await client.request("session/prompt", { sessionId, text: "hold the prompt queue" }) as { turnId: string };
    const secondOutcome = client.request("session/prompt", { sessionId, text: "queued behind drain", idempotencyKey: "queued-before-drain" }).then(
      () => "resolved",
      (error) => error as { code?: unknown },
    );
    await waitForCondition(() => server.requests.length === 1, 3000);

    await client.request("daemon/shutdown", { mode: "drain", timeoutMs: 100 });
    await waitForCondition(() => daemon.isStopped, 8000, 50);
    const second = await secondOutcome;
    // Depending on the exact shutdown interleaving the final socket flush can win
    // before the queued prompt's error response. Either way the caller must not
    // see a successful turn acceptance.
    expect(second).not.toBe("resolved");
    const store = new SessionStore(path.join(home, "sessions"));
    const rows = store.readEventsSince(sessionId, 0).events;
    const starts = rows.filter((event) => event.kind === "turn.started");
    const terminals = rows.filter((event) => event.kind === "turn.completed");
    expect(starts).toHaveLength(1);
    expect(starts[0]!.data.turnId).toBe(first.turnId);
    expect(terminals).toHaveLength(1);
    expect(terminals[0]!.data.turnId).toBe(first.turnId);
    expect(store.findTurnByIdempotencyKey(sessionId, "queued-before-drain")).toBeNull();
    client.close();
  }, 15000);

  test("session/steer injects at a safe step boundary and exposes the durable turn.steered audit event", async () => {
    const home = tempDir("yc-daemon-steer-live-home-");
    const cwd = tempDir("yc-daemon-steer-live-work-");
    const sleepCommand = process.platform === "win32" ? "Start-Sleep -Milliseconds 400" : "sleep 0.4";
    const server = await startMockModelServer((request) => {
      const body = request.body as { messages?: Array<{ role?: string }> };
      if (body.messages?.some((message) => message.role === "tool")) {
        return { sse: openAiChatTextSse("steered answer", { usage: { prompt_tokens: 9, completion_tokens: 3 } }) };
      }
      return {
        sse: openAiChatToolCallSse([
          { id: "sleep-for-steering", name: "run_command", arguments: { command: sleepCommand, timeout_ms: 3000 }, argumentChunks: 2 },
        ], { usage: { prompt_tokens: 7, completion_tokens: 2 } }),
      };
    });
    cleanup.push(server.close);
    const daemon = await startDaemonForTest({ home, cwd, baseUrl: server.baseUrl });
    cleanup.push(() => stopDaemon(daemon));
    const client = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token });
    const events = eventStream(client);
    const created = await client.request("session/create", { cwd, title: "daemon steering", mode: "bypassPermissions" }) as { session: Record<string, unknown> };
    const sessionId = sessionIdOf(created.session);
    await client.request("session/attach", { sessionId, afterSeq: 0 });
    const prompt = await client.request("session/prompt", { sessionId, text: "run a short sleep" }) as { turnId: string };
    await waitForKind(events, "tool.started");

    const steered = await client.request("session/steer", {
      sessionId,
      text: "when the command finishes, mention steering",
      expectedTurnId: prompt.turnId,
    }) as { queued: boolean; injectionId: string; status?: string; activeTurnId?: string };
    expect(steered).toMatchObject({ queued: true, status: "queued", activeTurnId: prompt.turnId });
    expect(steered.injectionId).toBeTruthy();

    await waitForKind(events, "turn.completed", 7000);
    const store = new SessionStore(path.join(home, "sessions"));
    const durable = store.readEventsSince(sessionId, 0).events;
    const audit = durable.find((event) => event.kind === "turn.steered" && event.data.injectionId === steered.injectionId);
    expect(audit?.data).toMatchObject({ turnId: prompt.turnId, text: "when the command finishes, mention steering" });
    const steeringMessage = durable.find((event) =>
      event.kind === "message.user" &&
      JSON.stringify(event.data).includes(steered.injectionId),
    );
    expect(steeringMessage?.seq).toBeGreaterThan(audit!.seq);
    expect((steeringMessage?.data.message as { metadata?: unknown } | undefined)?.metadata).toMatchObject({
      steering: true,
      turnId: prompt.turnId,
      injectionId: steered.injectionId,
    });
    expect(server.requests.length).toBe(2);
    const secondBody = server.requests[1]!.body as { messages?: Array<{ role?: string; content?: unknown }> };
    // The request-time task-state context is merged into a trailing user message
    // to preserve strict role alternation, so the wire content contains the exact
    // steering text as a prefix rather than being byte-identical to it. Durable
    // journal content remains the unmodified steering text asserted above.
    const injected = secondBody.messages?.find((message) =>
      message.role === "user" &&
      typeof message.content === "string" &&
      message.content.includes("when the command finishes, mention steering"),
    );
    expect(injected).toBeTruthy();
    client.close();
  }, 10000);

  test("steering while approval is pending does not interrupt or deadlock the permission wait", async () => {
    const home = tempDir("yc-daemon-steer-approval-home-");
    const cwd = tempDir("yc-daemon-steer-approval-work-");
    const server = await startMockModelServer((request) => {
      const body = request.body as { messages?: Array<{ role?: string }> };
      if (body.messages?.some((message) => message.role === "tool")) {
        return { sse: openAiChatTextSse("approval steering finished", { usage: { prompt_tokens: 8, completion_tokens: 3 } }) };
      }
      return {
        sse: openAiChatToolCallSse([
          { id: "write-before-steering", name: "write_file", arguments: { path: "approval-steered.txt", content: "approval steering" }, argumentChunks: 2 },
        ], { usage: { prompt_tokens: 7, completion_tokens: 2 } }),
      };
    });
    cleanup.push(server.close);
    const daemon = await startDaemonForTest({
      home,
      cwd,
      baseUrl: server.baseUrl,
      daemonOptions: { approvalTimeoutMs: 3000 },
    });
    cleanup.push(() => stopDaemon(daemon));
    const client = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token });
    const events = eventStream(client);
    const session = await createSession(client, cwd);
    const sessionId = sessionIdOf(session);
    await client.request("session/attach", { sessionId, afterSeq: 0 });
    const prompt = await client.request("session/prompt", { sessionId, text: "write approval-steered.txt" }) as { turnId: string };
    const requested = await waitForKind(events, "approval.requested");
    const requestId = String((requested.data as { requestId?: unknown }).requestId);

    const steered = await client.request("session/steer", {
      sessionId,
      text: "after approval, remember this steering",
      expectedTurnId: prompt.turnId,
    }) as { status?: string; injectionId?: string };
    expect(steered.status).toBe("queued");
    // The permission is still unresolved after steering: steering neither answers
    // nor cancels the broker wait.
    const status = await client.request("daemon/status") as { pendingApprovals?: unknown };
    expect(status.pendingApprovals).toBe(1);

    const response = await client.request("approval/respond", {
      requestId,
      decision: { allowed: true, scope: "once" },
    }) as { status: string };
    expect(response.status).toBe("resolved");
    await waitForKind(events, "turn.completed", 7000);
    const store = new SessionStore(path.join(home, "sessions"));
    const audit = store.readEventsSince(sessionId, 0).events.find((event) => event.kind === "turn.steered" && event.data.injectionId === steered.injectionId);
    expect(audit?.data).toMatchObject({ turnId: prompt.turnId, text: "after approval, remember this steering" });
    expect(fs.readFileSync(path.join(cwd, "approval-steered.txt"), "utf8")).toBe("approval steering");
    client.close();
  }, 10000);

  test("rejects invalid enum and approval payload shapes with INVALID_PARAMS", async () => {
    const home = tempDir("yc-daemon-validation-home-");
    const cwd = tempDir("yc-daemon-validation-work-");
    const server = await startMockModelServer(() => ({ sse: openAiChatTextSse("unused") }));
    cleanup.push(server.close);
    const daemon = await startDaemonForTest({ home, cwd, baseUrl: server.baseUrl });
    cleanup.push(() => stopDaemon(daemon));
    const client = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token });
    const expectCode = async (method: string, params: Record<string, unknown>, code: string) => {
      const error = await client.request(method, params).then(
        () => null,
        (failure) => failure as { code?: unknown },
      );
      expect(error).toMatchObject({ code });
    };

    await expectCode("session/create", { cwd, mode: "not-a-mode" }, "INVALID_PARAMS");
    await expectCode("session/create", { cwd, effort: "ludicrous" }, "INVALID_PARAMS");
    const session = await createSession(client, cwd);
    const sessionId = sessionIdOf(session);
    await expectCode("session/update", { sessionId, mode: "not-a-mode" }, "INVALID_PARAMS");
    await expectCode("session/update", { sessionId, effort: "ludicrous" }, "INVALID_PARAMS");
    await expectCode("session/events", { sessionId, afterSeq: -1 }, "INVALID_PARAMS");
    await expectCode("session/events", { sessionId, maxEvents: 0 }, "INVALID_PARAMS");
    await expectCode("session/events", { sessionId, maxBytes: 1023 }, "INVALID_PARAMS");
    await expectCode("session/mcp/register", { sessionId, configs: {} }, "INVALID_PARAMS");
    await expectCode("session/mcp/register", { sessionId, configs: [{ type: "stdio" }] }, "INVALID_PARAMS");
    await expectCode("session/mcp/register", { sessionId, configs: [{ name: "bad", type: "carrier-pigeon" }] }, "INVALID_PARAMS");
    await expectCode("session/mcp/register", { sessionId, configs: [{ name: "bad", type: "stdio", args: ["ok", 7] }] }, "INVALID_PARAMS");

    await expectCode("approval/respond", { requestId: "appr-missing" }, "INVALID_PARAMS");
    await expectCode("approval/respond", { requestId: "appr-missing", decision: { allowed: "yes", scope: "once" } }, "INVALID_PARAMS");
    await expectCode("approval/respond", { requestId: "appr-missing", decision: { allowed: true, scope: "sometimes" } }, "INVALID_PARAMS");
    await expectCode("approval/respond", { requestId: "appr-missing", decision: { allowed: true, scope: "once", reason: 42 } }, "INVALID_PARAMS");
    await expectCode("approval/respond", { requestId: "appr-missing", decision: { allowed: true, scope: "cancelled" } }, "INVALID_PARAMS");
    await expectCode("approval/respond", { requestId: "appr-missing", decision: { allowed: true, scope: "rejected" } }, "INVALID_PARAMS");
    await expectCode("input/respond", { requestId: "input-missing" }, "INVALID_PARAMS");
    await expectCode("input/respond", { requestId: "input-missing", answer: 42 }, "INVALID_PARAMS");
    await expectCode("input/respond", { requestId: "input-missing", answer: "x".repeat(64 * 1024 + 1) }, "INVALID_PARAMS");
    const inputNotFound = await client.request("input/respond", { requestId: "input-missing", answer: "answer" }) as { status: string };
    expect(inputNotFound.status).toBe("not_found");
    const notFound = await client.request("approval/respond", {
      requestId: "appr-missing",
      decision: { allowed: true, scope: "once" },
    }) as { status: string };
    expect(notFound.status).toBe("not_found");

    await expectCode("session/steer", { sessionId, text: "   " }, "INVALID_PARAMS");
    await expectCode("session/steer", { sessionId: "../not-a-session", text: "hello" }, "INVALID_PARAMS");
    await expectCode("session/steer", { sessionId: "sess-does-not-exist", text: "hello" }, "SESSION_NOT_FOUND");
    expect(server.requests.length).toBe(0);
    client.close();
  }, 10000);

  test("session/steer does not fake success for a stale expected turn", async () => {
    const home = tempDir("yc-daemon-steer-home-");
    const cwd = tempDir("yc-daemon-steer-work-");
    const server = await startMockModelServer(() => ({ sse: openAiChatTextSse("unused") }));
    cleanup.push(server.close);
    const daemon = await startDaemonForTest({ home, cwd, baseUrl: server.baseUrl });
    cleanup.push(() => stopDaemon(daemon));
    const client = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token });
    const session = await createSession(client, cwd);
    const rejection = await client.request("session/steer", {
      sessionId: sessionIdOf(session),
      text: "steer elsewhere",
      expectedTurnId: "turn-does-not-exist",
    }).then(() => null, (error) => error as { code?: unknown });
    expect(rejection).toMatchObject({ code: "STALE_TURN" });
    client.close();
  }, 10000);

  test("session/list truncates oversized results instead of destroying the connection", async () => {
    const home = tempDir("yc-daemon-listcap-home-");
    const cwd = tempDir("yc-daemon-listcap-work-");
    const server = await startMockModelServer(() => ({ sse: openAiChatTextSse("unused") }));
    cleanup.push(server.close);
    // The count cap is max(16, frameBudget/512), so any frame size at or below
    // 8 KiB of payload budget exercises the floor of 16 entries.
    const maxFrameBytes = 8 * 1024;
    const daemon = await startDaemonForTest({ home, cwd, baseUrl: server.baseUrl, daemonOptions: { maxFrameBytes } });
    cleanup.push(() => stopDaemon(daemon));
    const client = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token, maxFrameBytes });
    for (let index = 0; index < 20; index++) {
      await createSession(client, cwd);
    }
    const result = await client.request("session/list", {}) as {
      sessions: Array<Record<string, unknown>>;
      sessionsTruncated?: boolean;
      totalSessions?: number;
    };
    expect(result.sessionsTruncated).toBe(true);
    expect(result.totalSessions).toBe(20);
    expect(result.sessions.length).toBeGreaterThan(0);
    expect(result.sessions.length).toBeLessThan(20);
    // The authoritative invariant is byte-exact: the serialized response must
    // provably fit the frame payload budget (maxFrameBytes - 4096 reserve).
    expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(maxFrameBytes - 4096);
    // Ordering is most-recent-first, so truncation drops the oldest sessions.
    const updatedAts = result.sessions.map((entry) => String(entry.updatedAt));
    const sorted = [...updatedAts].sort((a, b) => b.localeCompare(a));
    expect(updatedAts).toEqual(sorted);
    // The connection survives: a follow-up request on the same socket answers.
    const ping = await client.request("daemon/ping", {}) as { ok?: boolean };
    expect(ping).toBeTruthy();
    client.close();
  }, 15000);

  test("session/list caps user-supplied titles to display length", async () => {
    const home = tempDir("yc-daemon-titlecap-home-");
    const cwd = tempDir("yc-daemon-titlecap-work-");
    const server = await startMockModelServer(() => ({ sse: openAiChatTextSse("unused") }));
    cleanup.push(server.close);
    const daemon = await startDaemonForTest({ home, cwd, baseUrl: server.baseUrl });
    cleanup.push(() => stopDaemon(daemon));
    const client = await DaemonClient.connect({ endpoint: daemon.endpoint, token: daemon.token });
    const hugeTitle = "t".repeat(5000);
    const result = await client.request("session/create", { cwd, title: hugeTitle }) as { session: Record<string, unknown> };
    expect(String(result.session.title).length).toBeGreaterThan(256);
    const list = await client.request("session/list", {}) as { sessions: Array<{ title: string }> };
    expect(list.sessions.length).toBe(1);
    expect(list.sessions[0]!.title.length).toBe(256);
    client.close();
  }, 10000);
});
