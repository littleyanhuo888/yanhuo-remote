import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { AcpTestClient, type AcpFrame, type AcpTestClientOptions } from "../helpers/acpClient";
import { openAiChatTextSse, openAiChatToolCallSse, startMockModelServer } from "../helpers/mockModelServer";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";
import { SessionStore } from "../../packages/sessions/src/index";

registerTempDirCleanup();

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

function tempDir(prefix: string): string {
  return makeTempDir(prefix);
}

function writeMockProviderConfig(home: string, baseUrl: string): void {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
    version: 3,
    active: { providerId: "mock", model: "m", reasoningEffort: "medium" },
    providers: [{
      id: "mock",
      name: "Deterministic local mock",
      protocol: "openai-chat",
      baseUrl,
      apiKey: "local-test-key",
      maxRetries: 0,
      models: [{
        id: "m",
        contextWindow: 128000,
        maxOutputTokens: 4096,
        supportsReasoning: true,
        supportsTools: true,
        supportsParallelToolCalls: false,
      }],
    }],
    mcpServers: {},
    permissionDefaults: { mode: "default", allow: [], deny: [], ask: [] },
    hooks: [],
    memory: { enabled: false, projectFiles: false },
    trustedProjects: [],
    ui: { theme: "system", showReasoning: true },
  }, null, 2), "utf8");
}

function startSourceAcpClient(home: string, options: AcpTestClientOptions & { cwd?: string; env?: Record<string, string | undefined> } = {}): AcpTestClient {
  const client = new AcpTestClient(process.execPath, [path.resolve("apps/acp/src/main.ts")], {
    ...options,
    env: {
      YANHUO_CODER_HOME: home,
      YANHUO_CODER_MAX_STEPS: "8",
      ...(options.env ?? {}),
    },
  });
  cleanup.push(() => client.close());
  return client;
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function updatesFor(client: AcpTestClient, sessionId: string, kind: string): Array<Record<string, unknown>> {
  return client.updates
    .filter((row) => row.sessionId === sessionId)
    .map((row) => row.update)
    .filter((update) => update.sessionUpdate === kind);
}

function journalEvents(home: string, sessionId: string): Array<{ seq: number; kind: string; data: Record<string, unknown> }> {
  const file = path.join(home, "sessions", sessionId, "events.jsonl");
  return fs.readFileSync(file, "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line) as { seq: number; kind: string; data: Record<string, unknown> });
}

function messageTexts(requestBody: unknown): Array<{ role?: string; content?: unknown }> {
  return ((requestBody as { messages?: Array<{ role?: string; content?: unknown }> })?.messages ?? []);
}

describe("ACP v2 steering and incremental resume against the real source server", () => {
  test("initialize advertises v2 steering/incremental cursor capabilities and explicit steering is injected mid-turn", async () => {
    const cwd = tempDir("yc-acp-steer-cwd-");
    const home = tempDir("yc-acp-steer-home-");
    const modelServer = await startMockModelServer((request) => {
      const messages = messageTexts(request.body);
      const hasToolResult = messages.some((message) => message.role === "tool");
      if (!hasToolResult) {
        return {
          sse: openAiChatToolCallSse([{
            id: "call-steered-write",
            name: "write_file",
            arguments: { path: "steered.txt", content: "written after approval\n" },
          }], { usage: { prompt_tokens: 12, completion_tokens: 5 } }),
        };
      }
      return { sse: openAiChatTextSse("steered turn complete", { usage: { prompt_tokens: 24, completion_tokens: 5 } }) };
    });
    cleanup.push(modelServer.close);
    writeMockProviderConfig(home, modelServer.baseUrl);

    const permissionRequests: AcpFrame[] = [];
    const client = startSourceAcpClient(home, {
      manualPermissions: true,
      onServerRequest: (frame) => {
        if (frame.method === "session/request_permission") permissionRequests.push(frame);
      },
    });
    const initialize = await client.request("initialize", {
      protocolVersion: 2,
      clientCapabilities: { elicitation: { form: true }, fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    }, 15000) as {
      protocolVersion: number;
      capabilities?: { mcpCapabilities?: { http?: boolean; sse?: boolean } };
      _meta?: {
        steering?: { supported?: boolean; midTurnInjection?: boolean; queuedTurnBoundary?: boolean };
        yanhuo?: { incrementalResume?: { afterSeq?: boolean; cursor?: boolean } };
      };
    };
    expect(initialize.protocolVersion).toBe(2);
    expect(initialize.capabilities?.mcpCapabilities).toEqual({ http: true, sse: true });
    expect(initialize._meta?.steering).toEqual({ supported: true, midTurnInjection: true, queuedTurnBoundary: true });
    expect(initialize._meta?.yanhuo?.incrementalResume).toEqual({ afterSeq: true, cursor: true });

    const created = await client.request("session/new", { cwd, mcpServers: [] }, 15000) as { sessionId: string };
    const prompt = await client.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "START_STEERING_TURN write steered.txt" }],
    }, 15000) as { messageId?: string };
    expect(typeof prompt.messageId).toBe("string");

    const running = await client.waitForUpdate("state_update", (update) => update.state === "running", 10000);
    const turnId = (running._meta as { turnId?: unknown } | undefined)?.turnId;
    expect(typeof turnId).toBe("string");
    await waitFor(() => permissionRequests.length === 1, "permission request");

    const steering = await client.request("_session/steering", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "STEERING_CONSTRAINT keep the file minimal" }],
      _meta: { steering: { idleBehavior: "promptRequired", expectedTurnId: turnId } },
    }, 10000) as { outcome?: string; turnId?: string; injectionId?: string };
    expect(steering.outcome).toBe("injected");
    expect(steering.turnId).toBe(String(turnId));
    expect(typeof steering.injectionId).toBe("string");

    client.approvePermission(permissionRequests[0]!.id!, "allow_once");
    const idle = await client.waitForIdle((update) => update.stopReason === "end_turn", 15000);
    expect((idle._meta as { turnId?: unknown } | undefined)?.turnId).toBe(turnId);
    expect(fs.readFileSync(path.join(cwd, "steered.txt"), "utf8")).toBe("written after approval\n");

    expect(modelServer.requests.length).toBe(2);
    const secondMessages = messageTexts(modelServer.requests[1]?.body);
    const steeringIndexes = secondMessages.flatMap((message, index) => message.role === "user" && String(message.content ?? "").startsWith("STEERING_CONSTRAINT keep the file minimal") ? [index] : []);
    expect(steeringIndexes).toHaveLength(1);
    const toolIndex = secondMessages.findIndex((message) => message.role === "tool");
    expect(toolIndex).toBeGreaterThanOrEqual(0);
    expect(steeringIndexes[0]!).toBeGreaterThan(toolIndex);

    const steeringUpdates = updatesFor(client, created.sessionId, "user_message")
      .filter((update) => JSON.stringify(update.content ?? []).includes("STEERING_CONSTRAINT"));
    expect(steeringUpdates).toHaveLength(1);
    expect(updatesFor(client, created.sessionId, "state_update").filter((update) => update.state === "running")).toHaveLength(1);

    const rows = journalEvents(home, created.sessionId);
    const steeredRows = rows.filter((row) => row.kind === "turn.steered");
    expect(steeredRows).toHaveLength(1);
    expect(steeredRows[0]?.data).toMatchObject({ turnId, text: "STEERING_CONSTRAINT keep the file minimal", injectionId: steering.injectionId });
    expect(rows.some((row) => row.kind === "checkpoint.started")).toBe(true);
    expect(rows.some((row) => row.kind === "checkpoint.completed" && row.data.status === "completed")).toBe(true);

    const stale = await client.request("_session/steering", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "late expected-turn steering" }],
      _meta: { steering: { expectedTurnId: turnId } },
    }, 10000) as { outcome?: string };
    expect(stale.outcome).toBe("staleTurn");
    const idleSteer = await client.request("_session/steering", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "idle steering must not vanish silently" }],
      _meta: { steering: { idleBehavior: "promptRequired" } },
    }, 10000) as { outcome?: string };
    expect(idleSteer.outcome).toBe("promptRequired");
    expect(journalEvents(home, created.sessionId).filter((row) => row.kind === "turn.steered")).toHaveLength(1);
    client.validateCleanStdout();
  }, 30000);

  test("v2 session/prompt with explicit steering params uses the running turn rather than enqueueing a new turn", async () => {
    const cwd = tempDir("yc-acp-v2steer-cwd-");
    const home = tempDir("yc-acp-v2steer-home-");
    const modelServer = await startMockModelServer((request) => {
      const hasToolResult = messageTexts(request.body).some((message) => message.role === "tool");
      if (!hasToolResult) {
        return {
          sse: openAiChatToolCallSse([{
            id: "call-v2-write",
            name: "write_file",
            arguments: { path: "v2.txt", content: "v2 steering\n" },
          }], { usage: { prompt_tokens: 11, completion_tokens: 4 } }),
        };
      }
      return { sse: openAiChatTextSse("v2 steering complete", { usage: { prompt_tokens: 20, completion_tokens: 4 } }) };
    });
    cleanup.push(modelServer.close);
    writeMockProviderConfig(home, modelServer.baseUrl);
    const permissionRequests: AcpFrame[] = [];
    const client = startSourceAcpClient(home, {
      manualPermissions: true,
      onServerRequest: (frame) => {
        if (frame.method === "session/request_permission") permissionRequests.push(frame);
      },
    });
    await client.request("initialize", { protocolVersion: 2, clientCapabilities: {} }, 15000);
    const created = await client.request("session/new", { cwd, mcpServers: [] }, 15000) as { sessionId: string };
    await client.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "START_V2_EXPLICIT_STEERING" }],
    }, 15000);
    const running = await client.waitForUpdate("state_update", (update) => update.state === "running", 10000);
    const turnId = String((running._meta as { turnId?: unknown } | undefined)?.turnId ?? "");
    expect(turnId).not.toBe("");
    await waitFor(() => permissionRequests.length === 1, "permission request");

    const steered = await client.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "V2_EXPLICIT_STEER use the existing turn" }],
      _meta: { steering: { midTurnInjection: true } },
    }, 10000) as { outcome?: string; messageId?: string; _meta?: { steering?: { turnId?: string } } };
    expect(steered.outcome).toBe("injected");
    expect(typeof steered.messageId).toBe("string");
    expect(steered._meta?.steering?.turnId).toBe(turnId);

    client.approvePermission(permissionRequests[0]!.id!, "allow_once");
    await client.waitForIdle((update) => update.stopReason === "end_turn", 15000);
    const steeringEchoes = updatesFor(client, created.sessionId, "user_message")
      .filter((update) => JSON.stringify(update.content ?? []).includes("V2_EXPLICIT_STEER use the existing turn"));
    expect(steeringEchoes).toHaveLength(1);
    expect(updatesFor(client, created.sessionId, "state_update").filter((update) => update.state === "running")).toHaveLength(1);
    const secondMessages = messageTexts(modelServer.requests[1]?.body);
    expect(secondMessages.filter((message) => message.role === "user" && String(message.content ?? "").startsWith("V2_EXPLICIT_STEER use the existing turn"))).toHaveLength(1);
    expect(journalEvents(home, created.sessionId).filter((row) => row.kind === "turn.steered")).toHaveLength(1);
    client.validateCleanStdout();
  }, 30000);

  test("explicit v2 steering that loses the idle race becomes an acknowledged queued prompt instead of vanishing", async () => {
    const cwd = tempDir("yc-acp-idle-steer-cwd-");
    const home = tempDir("yc-acp-idle-steer-home-");
    const modelServer = await startMockModelServer(() => ({
      sse: openAiChatTextSse("idle steering answer", { usage: { prompt_tokens: 7, completion_tokens: 3 } }),
    }));
    cleanup.push(modelServer.close);
    writeMockProviderConfig(home, modelServer.baseUrl);
    const client = startSourceAcpClient(home);
    await client.request("initialize", { protocolVersion: 2, clientCapabilities: {} }, 15000);
    const created = await client.request("session/new", { cwd, mcpServers: [] }, 15000) as { sessionId: string };
    const response = await client.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "IDLE_EXPLICIT_STEER must still run" }],
      _meta: { steering: { midTurnInjection: true } },
    }, 10000) as { outcome?: string; messageId?: string; _meta?: { steering?: { injectionId?: string } } };
    expect(response.outcome).toBe("queuedTurnBoundary");
    expect(typeof response.messageId).toBe("string");
    expect(response._meta?.steering?.injectionId).toBeUndefined();
    await client.waitForIdle((update) => update.stopReason === "end_turn", 15000);
    expect(modelServer.requests).toHaveLength(1);
    expect(JSON.stringify(messageTexts(modelServer.requests[0]?.body))).toContain("IDLE_EXPLICIT_STEER must still run");
    expect(journalEvents(home, created.sessionId).filter((row) => row.kind === "turn.steered")).toHaveLength(0);
    client.validateCleanStdout();
  }, 30000);

  test("session/resume supports incremental afterSeq/cursor replay, falls back honestly, and preserves replay-before-response ordering", async () => {
    const cwd = tempDir("yc-acp-cursor-cwd-");
    const home = tempDir("yc-acp-cursor-home-");
    const modelServer = await startMockModelServer((request) => {
      const text = JSON.stringify(messageTexts(request.body).map((message) => message.content));
      const answer = text.includes("SECOND_CURSOR_PROMPT") ? "second cursor answer" : "first cursor answer";
      return { sse: openAiChatTextSse(answer, { usage: { prompt_tokens: 10, completion_tokens: 4 } }) };
    });
    cleanup.push(modelServer.close);
    writeMockProviderConfig(home, modelServer.baseUrl);
    const client = startSourceAcpClient(home);
    await client.request("initialize", { protocolVersion: 2, clientCapabilities: {} }, 15000);
    const created = await client.request("session/new", { cwd, mcpServers: [] }, 15000) as { sessionId: string };

    await client.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "FIRST_CURSOR_PROMPT" }],
    }, 15000);
    await client.waitForIdle((update) => update.stopReason === "end_turn", 15000);

    const full = await client.request("session/resume", { sessionId: created.sessionId, cwd }, 15000) as {
      _meta?: { yanhuo?: { cursor?: { lastSeq?: number; incremental?: boolean; fallback?: string } } };
    };
    const fullCursor = full._meta?.yanhuo?.cursor;
    expect(fullCursor?.incremental).toBe(false);
    expect(fullCursor?.fallback).toBe("full_replay");
    expect(typeof fullCursor?.lastSeq).toBe("number");
    const firstSeq = fullCursor!.lastSeq!;

    await client.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "SECOND_CURSOR_PROMPT" }],
    }, 15000);
    await client.waitForIdle((update) => update.stopReason === "end_turn", 15000);
    await client.close();

    const restarted = startSourceAcpClient(home);
    await restarted.request("initialize", { protocolVersion: 2, clientCapabilities: {} }, 15000);
    const incremental = await restarted.request("session/resume", {
      sessionId: created.sessionId,
      cwd,
      cursor: { seq: firstSeq },
    }, 15000) as {
      _meta?: { yanhuo?: { cursor?: { lastSeq?: number; incremental?: boolean; fallback?: string } } };
    };
    const incrementalCursor = incremental._meta?.yanhuo?.cursor;
    expect(incrementalCursor?.incremental).toBe(true);
    expect(incrementalCursor?.fallback).toBeUndefined();
    expect(incrementalCursor?.lastSeq).toBeGreaterThan(firstSeq);

    const incrementalUsers = updatesFor(restarted, created.sessionId, "user_message")
      .filter((update) => typeof update.messageId === "string" && update.messageId.startsWith("incremental-user-"));
    expect(incrementalUsers).toHaveLength(1);
    expect(JSON.stringify(incrementalUsers[0]?.content ?? [])).toContain("SECOND_CURSOR_PROMPT");
    expect(JSON.stringify(incrementalUsers[0]?.content ?? [])).not.toContain("FIRST_CURSOR_PROMPT");
    const lastIncrementalReplayIndex = Math.max(...restarted.frames.flatMap((frame, index) => {
      if (frame.method !== "session/update") return [];
      const update = (frame.params as { update?: { messageId?: unknown } } | undefined)?.update;
      return typeof update?.messageId === "string" && update.messageId.startsWith("incremental-user-") ? [index] : [];
    }));
    const incrementalResponseIndex = restarted.frameIndexOf((frame) => frame.id != null && !frame.method
      && (frame.result as { _meta?: { yanhuo?: { cursor?: { incremental?: unknown } } } } | undefined)?._meta?.yanhuo?.cursor?.incremental === true);
    expect(lastIncrementalReplayIndex).toBeGreaterThanOrEqual(0);
    expect(incrementalResponseIndex).toBeGreaterThan(lastIncrementalReplayIndex);

    const staleCursor = await restarted.request("session/resume", {
      sessionId: created.sessionId,
      cwd,
      afterSeq: (incrementalCursor?.lastSeq ?? 0) + 1000,
    }, 15000) as {
      _meta?: { yanhuo?: { cursor?: { incremental?: boolean; fallback?: string } } };
    };
    expect(staleCursor._meta?.yanhuo?.cursor?.incremental).toBe(false);
    expect(staleCursor._meta?.yanhuo?.cursor?.fallback).toBe("full_replay");
    expect(updatesFor(restarted, created.sessionId, "user_message").some((update) => typeof update.messageId === "string" && update.messageId.startsWith("history-user-"))).toBe(true);

    client.validateCleanStdout();
    restarted.validateCleanStdout();
  }, 40000);

  test("incremental resume remains contiguous after journal snapshot rotation", async () => {
    const cwd = tempDir("yc-acp-rotate-cwd-");
    const home = tempDir("yc-acp-rotate-home-");
    const store = new SessionStore(path.join(home, "sessions"), { snapshotMaxEvents: 3, snapshotMaxJournalBytes: 1024 });
    const seeded = store.create({ cwd });
    const seedTurn = (turnId: string, prompt: string, answer: string) => {
      store.append(seeded.id, "turn.started", { turnId, prompt });
      store.appendMessage(seeded, { role: "user", content: prompt });
      store.appendMessage(seeded, { role: "assistant", content: answer, metadata: { messageId: `${turnId}-assistant` } });
      store.append(seeded.id, "turn.completed", { turnId, stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
      store.saveMeta(seeded);
    };
    seedTurn("turn-seeded-one", "FIRST_ROTATED_PROMPT", "first rotated answer");
    const cursor = store.lastSeq(seeded.id, { fresh: true });
    seedTurn("turn-seeded-two", "SECOND_ROTATED_PROMPT", "second rotated answer");
    expect(store.archiveSegments(seeded.id).length).toBeGreaterThan(0);
    store.closeAll();

    const modelServer = await startMockModelServer(() => ({
      sse: openAiChatTextSse("unused for replay", { usage: { prompt_tokens: 4, completion_tokens: 2 } }),
    }));
    cleanup.push(modelServer.close);
    writeMockProviderConfig(home, modelServer.baseUrl);
    const client = startSourceAcpClient(home);
    await client.request("initialize", { protocolVersion: 2, clientCapabilities: {} }, 15000);
    const resumed = await client.request("session/resume", {
      sessionId: seeded.id,
      cwd,
      afterSeq: cursor,
    }, 15000) as { _meta?: { yanhuo?: { cursor?: { incremental?: boolean; fallback?: string; lastSeq?: number } } } };
    expect(resumed._meta?.yanhuo?.cursor?.incremental).toBe(true);
    expect(resumed._meta?.yanhuo?.cursor?.fallback).toBeUndefined();
    expect(resumed._meta?.yanhuo?.cursor?.lastSeq).toBeGreaterThan(cursor);
    const incrementalUsers = updatesFor(client, seeded.id, "user_message")
      .filter((update) => typeof update.messageId === "string" && update.messageId.startsWith("incremental-user-"));
    expect(incrementalUsers).toHaveLength(1);
    expect(JSON.stringify(incrementalUsers[0]?.content ?? [])).toContain("SECOND_ROTATED_PROMPT");
    expect(JSON.stringify(incrementalUsers[0]?.content ?? [])).not.toContain("FIRST_ROTATED_PROMPT");
    client.validateCleanStdout();
  }, 30000);

  test("incremental resume does not drop a tool result when the cursor splits the assistant/tool pair", async () => {
    const cwd = tempDir("yc-acp-split-cursor-cwd-");
    const home = tempDir("yc-acp-split-cursor-home-");
    const store = new SessionStore(path.join(home, "sessions"));
    const seeded = store.create({ cwd });
    store.append(seeded.id, "turn.started", { turnId: "turn-split-cursor", prompt: "split cursor" });
    store.appendMessage(seeded, { role: "user", content: "SPLIT_CURSOR_PROMPT" });
    store.appendMessage(seeded, {
      role: "assistant",
      content: "",
      toolCalls: [{ id: "call-split-cursor", name: "write_file", argumentsJson: JSON.stringify({ path: "split.txt", content: "split" }) }],
      metadata: { messageId: "split-assistant" },
    });
    const cursor = store.lastSeq(seeded.id, { fresh: true });
    store.appendMessage(seeded, { role: "tool", toolCallId: "call-split-cursor", name: "write_file", content: "split tool output" });
    store.append(seeded.id, "turn.completed", { turnId: "turn-split-cursor", stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
    store.saveMeta(seeded);
    store.closeAll();

    const modelServer = await startMockModelServer(() => ({
      sse: openAiChatTextSse("unused for replay", { usage: { prompt_tokens: 4, completion_tokens: 2 } }),
    }));
    cleanup.push(modelServer.close);
    writeMockProviderConfig(home, modelServer.baseUrl);
    const client = startSourceAcpClient(home);
    await client.request("initialize", { protocolVersion: 2, clientCapabilities: {} }, 15000);
    const resumed = await client.request("session/resume", {
      sessionId: seeded.id,
      cwd,
      afterSeq: cursor,
    }, 15000) as { _meta?: { yanhuo?: { cursor?: { incremental?: boolean; fallback?: string; lastSeq?: number } } } };
    expect(resumed._meta?.yanhuo?.cursor?.incremental).toBe(true);
    expect(resumed._meta?.yanhuo?.cursor?.fallback).toBeUndefined();
    const completions = updatesFor(client, seeded.id, "tool_call_update")
      .filter((update) => update.toolCallId === "call-split-cursor");
    expect(completions).toHaveLength(1);
    expect(completions[0]?.rawOutput).toBe("split tool output");
    expect(updatesFor(client, seeded.id, "tool_call").filter((update) => update.toolCallId === "call-split-cursor")).toHaveLength(0);
    client.validateCleanStdout();
  }, 30000);

  test("v1 explicit steering works while the blocking prompt request is still in flight", async () => {
    const cwd = tempDir("yc-acp-v1steer-cwd-");
    const home = tempDir("yc-acp-v1steer-home-");
    const modelServer = await startMockModelServer((request) => {
      const hasToolResult = messageTexts(request.body).some((message) => message.role === "tool");
      if (!hasToolResult) {
        return {
          sse: openAiChatToolCallSse([{
            id: "call-v1-steer-write",
            name: "write_file",
            arguments: { path: "v1-steered.txt", content: "v1 steering\n" },
          }], { usage: { prompt_tokens: 10, completion_tokens: 4 } }),
        };
      }
      return { sse: openAiChatTextSse("v1 steered completion", { usage: { prompt_tokens: 18, completion_tokens: 4 } }) };
    });
    cleanup.push(modelServer.close);
    writeMockProviderConfig(home, modelServer.baseUrl);
    const permissionRequests: AcpFrame[] = [];
    const client = startSourceAcpClient(home, {
      manualPermissions: true,
      onServerRequest: (frame) => {
        if (frame.method === "session/request_permission") permissionRequests.push(frame);
      },
    });
    await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} }, 15000);
    const created = await client.request("session/new", { cwd, mcpServers: [] }, 15000) as { sessionId: string };
    const promptPromise = client.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "V1_BLOCKING_STEER_TARGET" }],
    }, 15000) as Promise<{ stopReason?: string }>;
    await waitFor(() => permissionRequests.length === 1, "v1 permission request");
    const steering = await client.request("_session/steering", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "V1_MIDTURN_STEERING_CONSTRAINT" }],
      _meta: { steering: { idleBehavior: "promptRequired" } },
    }, 10000) as { outcome?: string };
    expect(steering.outcome).toBe("injected");
    client.approvePermission(permissionRequests[0]!.id!, "allow_once");
    const promptResult = await promptPromise;
    expect(promptResult.stopReason).toBe("end_turn");
    const secondMessages = messageTexts(modelServer.requests[1]?.body);
    expect(secondMessages.filter((message) => message.role === "user" && String(message.content ?? "").startsWith("V1_MIDTURN_STEERING_CONSTRAINT"))).toHaveLength(1);
    expect(journalEvents(home, created.sessionId).filter((row) => row.kind === "turn.steered")).toHaveLength(1);
    expect(updatesFor(client, created.sessionId, "user_message")
      .filter((update) => JSON.stringify(update.content ?? []).includes("V1_MIDTURN_STEERING_CONSTRAINT"))).toHaveLength(1);
    client.validateCleanStdout();
  }, 30000);

  test("v1 negotiation preserves the blocking prompt contract", async () => {
    const cwd = tempDir("yc-acp-v1compat-cwd-");
    const home = tempDir("yc-acp-v1compat-home-");
    const modelServer = await startMockModelServer(() => ({
      sse: openAiChatTextSse("v1 blocking answer", { usage: { prompt_tokens: 9, completion_tokens: 3 } }),
    }));
    cleanup.push(modelServer.close);
    writeMockProviderConfig(home, modelServer.baseUrl);
    const client = startSourceAcpClient(home);
    const initialize = await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} }, 15000) as {
      protocolVersion: number;
      _meta?: { prompt?: { insertion?: boolean }; steering?: { supported?: boolean } };
    };
    expect(initialize.protocolVersion).toBe(1);
    expect(initialize._meta?.prompt?.insertion).toBe(false);
    expect(initialize._meta?.steering?.supported).toBe(true);
    const created = await client.request("session/new", { cwd, mcpServers: [] }, 15000) as { sessionId: string };
    const response = await client.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "V1_BLOCKING_PROMPT" }],
    }, 15000) as { stopReason?: string; messageId?: string; usage?: { inputTokens?: number } };
    expect(response.stopReason).toBe("end_turn");
    expect(typeof response.messageId).toBe("string");
    expect(response.usage?.inputTokens).toBeGreaterThan(0);
    expect(updatesFor(client, created.sessionId, "user_message")).toHaveLength(0);
    client.validateCleanStdout();
  }, 30000);
});
