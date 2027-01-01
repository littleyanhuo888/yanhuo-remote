import { afterEach, describe, expect, test } from "bun:test";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AcpTestClient, type AcpTestClientOptions } from "../helpers/acpClient";

const clients: AcpTestClient[] = [];

registerTempDirCleanup();

function tempDir(prefix: string): string {
  return makeTempDir(prefix);
}

function startClient(cwd: string, home: string, options: AcpTestClientOptions = {}): AcpTestClient {
  const client = new AcpTestClient(process.execPath, [path.resolve("tests/helpers/mockAcpAgent.ts")], {
    ...options,
    cwd,
    env: { YANHUO_TEST_CWD: cwd, YANHUO_TEST_HOME: home },
  });
  clients.push(client);
  return client;
}

afterEach(async () => {
  while (clients.length) await clients.pop()!.close();
});

describe("ACP stdio server", () => {
  test("v2 initialize, insertion prompt with permission/tool stream, resume, list and fork", async () => {
    const cwd = tempDir("yc-acp-cwd-");
    const home = tempDir("yc-acp-home-");
    const client = startClient(cwd, home);
    const initialize = await client.request("initialize", {
      protocolVersion: 2,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, elicitation: { form: true } },
      clientInfo: { name: "acp-test", version: "0" },
    }) as {
      protocolVersion: number;
      agentInfo?: { name?: string };
      capabilities?: { session?: unknown };
      _meta?: { steering?: { supported?: boolean; queuedTurnBoundary?: boolean; midTurnInjection?: boolean }; prompt?: { insertion?: boolean } };
    };
    expect(initialize.protocolVersion).toBe(2);
    expect(initialize.agentInfo?.name).toBe("Yanhuo Coder");
    expect(initialize.capabilities?.session).toBeTruthy();
    expect(initialize._meta?.steering?.supported).toBe(true);
    expect(initialize._meta?.steering?.midTurnInjection).toBe(true);
    expect(initialize._meta?.steering?.queuedTurnBoundary).toBe(true);
    expect(initialize._meta?.prompt?.insertion).toBe(true);

    const created = await client.request("session/new", { cwd, mcpServers: [] }) as { sessionId: string; configOptions?: unknown[] };
    expect(created.sessionId).toBeTruthy();
    expect(Array.isArray(created.configOptions)).toBe(true);

    const prompt = await client.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "create the mock file" }],
    }, 15000) as { messageId?: string; stopReason?: string };
    expect(typeof prompt.messageId).toBe("string");
    expect(prompt.stopReason).toBeUndefined();

    const echoes = client.updatesOfKind("user_message").filter((update) => update.messageId === prompt.messageId);
    expect(echoes.length).toBe(1);
    expect(JSON.stringify(echoes[0])).toContain("create the mock file");
    const echoIndex = client.frameIndexOf((frame) => frame.method === "session/update"
      && (frame.params as { update?: { messageId?: unknown } } | undefined)?.update?.messageId === prompt.messageId);
    const responseIndex = client.frameIndexOf((frame) => frame.id != null && !frame.method
      && (frame.result as { messageId?: unknown } | undefined)?.messageId === prompt.messageId);
    expect(echoIndex).toBeGreaterThanOrEqual(0);
    expect(responseIndex).toBeGreaterThan(echoIndex);

    const idle = await client.waitForIdle((update) => update.stopReason === "end_turn", 15000);
    expect(idle.state).toBe("idle");
    expect(client.updatesOfKind("agent_thought_chunk").length).toBeGreaterThan(0);
    expect(client.updatesOfKind("agent_message_chunk").length).toBeGreaterThan(0);
    expect(client.updatesOfKind("tool_call").length).toBe(1);
    expect(client.updatesOfKind("tool_call_update").length).toBe(1);
    expect(client.updatesOfKind("state_update").length).toBeGreaterThan(0);

    const sessions = await client.request("session/list", { cwd }) as { sessions: Array<{ sessionId: string }> };
    expect(sessions.sessions.some((session) => session.sessionId === created.sessionId)).toBe(true);

    const resumed = await client.request("session/resume", { sessionId: created.sessionId, cwd }) as { sessionId: string };
    expect(resumed.sessionId).toBe(created.sessionId);

    const forked = await client.request("session/fork", { sessionId: created.sessionId, cwd }) as { sessionId: string };
    expect(forked.sessionId).toBeTruthy();
    expect(forked.sessionId).not.toBe(created.sessionId);

    const changed = await client.request("session/set_config_option", {
      sessionId: created.sessionId,
      configId: "reasoning_effort",
      value: "off",
    }) as { configOptions: Array<{ configId?: string; currentValue?: string }> };
    expect(changed.configOptions.find((option) => option.configId === "reasoning_effort")?.currentValue).toBe("off");

    client.validateCleanStdout();
  });

  test("v1 negotiation keeps the blocking prompt contract with stopReason and no insertion echo", async () => {
    const cwd = tempDir("yc-acp-v1-cwd-");
    const home = tempDir("yc-acp-v1-home-");
    const client = startClient(cwd, home);
    const initialize = await client.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { elicitation: { form: true } },
    }) as { protocolVersion: number; _meta?: { prompt?: { insertion?: boolean } } };
    expect(initialize.protocolVersion).toBe(1);
    expect(initialize._meta?.prompt?.insertion).toBe(false);

    const created = await client.request("session/new", { cwd, mcpServers: [] }) as { sessionId: string };
    const prompt = await client.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "create the mock file" }],
    }, 15000) as { stopReason: string; messageId?: string; usage?: { inputTokens?: number } };
    expect(prompt.stopReason).toBe("end_turn");
    expect(prompt.usage?.inputTokens).toBeGreaterThan(0);
    expect(client.updatesOfKind("user_message").length).toBe(0);
    client.validateCleanStdout();
  });

  test("returns JSON-RPC parse and invalid-request errors for malformed, null, and invalid-param frames", async () => {
    const cwd = tempDir("yc-acp-invalid-cwd-");
    const home = tempDir("yc-acp-invalid-home-");
    const client = startClient(cwd, home);
    await client.request("initialize", { protocolVersion: 2, clientCapabilities: {} });

    client.sendRaw("{ definitely-not-json");
    const parseError = await client.waitForFrame((frame) => frame.error?.code === -32700);
    expect(parseError.id).toBeNull();
    expect(parseError.error?.message).toContain("Parse error");

    client.sendRaw("null");
    const nullFrameError = await client.waitForFrame((frame) => frame.error?.code === -32600 && frame.id === null);
    expect(nullFrameError.error?.message).toContain("non-null, non-array JSON object");

    client.sendRaw(JSON.stringify({ jsonrpc: "2.0", id: 901, method: "session/list", params: null }));
    const invalidParams = await client.waitForFrame((frame) => frame.id === 901 && frame.error !== undefined);
    expect(invalidParams.error?.code).toBe(-32600);
    expect(invalidParams.error?.message).toContain("params must be a non-null, non-array object");

    client.sendRaw(JSON.stringify({ jsonrpc: "2.0", id: null, method: "session/list", params: { cwd } }));
    const nullIdResult = await client.waitForFrame((frame) => frame.id === null && frame.result !== undefined);
    expect(nullIdResult.error).toBeUndefined();
    expect(nullIdResult.result).toMatchObject({ sessions: [], nextCursor: null });
    client.validateCleanStdout();
  });

  test("a second v2 prompt during a running turn is acknowledged immediately but queued until the first turn finishes", async () => {
    const cwd = tempDir("yc-acp-queue-cwd-");
    const home = tempDir("yc-acp-queue-home-");
    const permissionRequests: Array<string | number> = [];
    const client = startClient(cwd, home, {
      manualPermissions: true,
      onServerRequest: (frame) => {
        if (frame.method === "session/request_permission" && frame.id != null) permissionRequests.push(frame.id);
      },
    });
    await client.request("initialize", { protocolVersion: 2, clientCapabilities: {} });
    const created = await client.request("session/new", { cwd, mcpServers: [] }) as { sessionId: string };

    const first = await client.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "first instruction" }],
    }, 15000) as { messageId?: string; stopReason?: string };
    expect(typeof first.messageId).toBe("string");
    expect(first.stopReason).toBeUndefined();
    await client.waitForUpdate("tool_call", () => true, 10000);
    const permissionDeadline = Date.now() + 5000;
    while (permissionRequests.length < 1) {
      if (Date.now() > permissionDeadline) throw new Error("timed out waiting for the first permission request");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const second = await client.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "steering instruction" }],
    }, 15000) as { messageId?: string; stopReason?: string };
    expect(typeof second.messageId).toBe("string");
    expect(second.messageId).not.toBe(first.messageId);
    expect(second.stopReason).toBeUndefined();

    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(permissionRequests.length).toBe(1);
    expect(client.updatesOfKind("state_update").some((update) => update.state === "idle")).toBe(false);

    const firstPermissionRequest = permissionRequests[0];
    if (firstPermissionRequest === undefined) throw new Error("first permission request id is missing");
    client.approvePermission(firstPermissionRequest);

    const idles = await client.waitForUpdateCount("state_update", 2, (update) => update.state === "idle", 10000);
    expect(idles.every((update) => update.stopReason === "end_turn")).toBe(true);
    const echoIds = client.updatesOfKind("user_message").map((update) => update.messageId);
    expect(echoIds).toContain(first.messageId);
    expect(echoIds).toContain(second.messageId);
    client.validateCleanStdout();
  });

  test("a retried v2 insertion idempotency key dedupes without corrupting the echo queue", async () => {
    const cwd = tempDir("yc-acp-dedupe-cwd-");
    const home = tempDir("yc-acp-dedupe-home-");
    const client = startClient(cwd, home);
    await client.request("initialize", { protocolVersion: 2, clientCapabilities: {} });
    const created = await client.request("session/new", { cwd, mcpServers: [] }) as { sessionId: string };

    const first = await client.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "create the mock file" }],
      idempotencyKey: "v2-insertion-dedupe-key",
    }, 15000) as { messageId?: string };
    expect(typeof first.messageId).toBe("string");
    const firstIdle = await client.waitForIdle((update) => update.stopReason === "end_turn", 15000);
    expect((firstIdle._meta as { messageId?: unknown } | undefined)?.messageId).toBe(first.messageId);

    // The client retries the same logical prompt with the same key. No second
    // turn may execute, and the retry's echo bookkeeping must be retired through
    // a terminal update of its own rather than corrupting later turns.
    const retry = await client.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "create the mock file" }],
      idempotencyKey: "v2-insertion-dedupe-key",
    }, 15000) as { messageId?: string };
    expect(typeof retry.messageId).toBe("string");
    expect(retry.messageId).not.toBe(first.messageId);
    const dedupeTerminal = await client.waitForUpdate("state_update", (update) =>
      update.state === "idle" && (update._meta as { deduplicated?: unknown } | undefined)?.deduplicated === true, 10000);
    expect((dedupeTerminal._meta as { messageId?: unknown } | undefined)?.messageId).toBe(retry.messageId);
    expect(typeof (dedupeTerminal._meta as { turnId?: unknown } | undefined)?.turnId).toBe("string");

    // Exactly one turn ever executed for the two submissions.
    const journal = fs.readFileSync(path.join(home, "sessions", created.sessionId, "events.jsonl"), "utf8").trim().split(/\r?\n/)
      .map((line) => JSON.parse(line) as { kind: string });
    expect(journal.filter((event) => event.kind === "turn.started").length).toBe(1);

    // The echo queue must still be intact: a fresh follow-up prompt echoes and
    // terminates against its own message id, not the retired retry's.
    const followUp = await client.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "create the mock file again" }],
    }, 15000) as { messageId?: string };
    expect(typeof followUp.messageId).toBe("string");
    const followUpIdle = await client.waitForUpdate("state_update", (update) =>
      update.state === "idle" && (update._meta as { messageId?: unknown } | undefined)?.messageId === followUp.messageId, 15000);
    expect(followUpIdle.stopReason).toBe("end_turn");
    const echoIds = client.updatesOfKind("user_message").map((update) => update.messageId);
    expect(echoIds).toContain(first.messageId);
    expect(echoIds).toContain(retry.messageId);
    expect(echoIds).toContain(followUp.messageId);
    const journalAfter = fs.readFileSync(path.join(home, "sessions", created.sessionId, "events.jsonl"), "utf8").trim().split(/\r?\n/)
      .map((line) => JSON.parse(line) as { kind: string });
    expect(journalAfter.filter((event) => event.kind === "turn.started").length).toBe(2);
    client.validateCleanStdout();
  });

  test("client cancellation of a pending permission request completes the turn as a denial", async () => {
    const cwd = tempDir("yc-acp-cancel-req-cwd-");
    const home = tempDir("yc-acp-cancel-req-home-");
    let markPermissionSeen!: (requestId: string | number) => void;
    const permissionSeen = new Promise<string | number>((resolve) => {
      markPermissionSeen = resolve;
    });
    const client = startClient(cwd, home, {
      manualPermissions: true,
      onServerRequest: (frame) => {
        if (frame.method === "session/request_permission" && frame.id != null) markPermissionSeen(frame.id);
      },
    });
    await client.request("initialize", { protocolVersion: 2, clientCapabilities: {} });
    const created = await client.request("session/new", { cwd, mcpServers: [] }) as { sessionId: string };
    const prompt = await client.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "create the mock file" }],
    }, 15000) as { messageId?: string; stopReason?: string };
    expect(typeof prompt.messageId).toBe("string");
    expect(prompt.stopReason).toBeUndefined();
    const permissionRequestId = await permissionSeen;
    client.notify("$/cancel_request", { requestId: permissionRequestId });
    const idle = await client.waitForIdle(() => true, 15000);
    expect(idle.state).toBe("idle");
    client.validateCleanStdout();
  });
});
