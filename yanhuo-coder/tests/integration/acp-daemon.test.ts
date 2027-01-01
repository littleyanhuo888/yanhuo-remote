import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { DaemonClient, daemonEndpointForHome, ensureDaemonToken, probeDaemon } from "../../packages/daemon/src/index";
import { SessionStore } from "../../packages/sessions/src/index";
import { AcpTestClient, type AcpFrame } from "../helpers/acpClient";
import { openAiChatTextSse, openAiChatToolCallSse, startMockModelServer } from "../helpers/mockModelServer";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";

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

function startDaemonAcpClient(home: string, cwd: string, options: {
  manualPermissions?: boolean;
  onServerRequest?: (frame: AcpFrame) => void;
} = {}): AcpTestClient {
  const client = new AcpTestClient(process.execPath, [path.resolve("apps/cli/src/main.ts"), "acp", "--daemon"], {
    cwd,
    ...(options.manualPermissions !== undefined ? { manualPermissions: options.manualPermissions } : {}),
    ...(options.onServerRequest ? { onServerRequest: options.onServerRequest } : {}),
    env: {
      YANHUO_CODER_HOME: home,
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

async function shutdownDaemonForHome(home: string): Promise<void> {
  try {
    const endpoint = daemonEndpointForHome(home);
    const token = ensureDaemonToken(home);
    if (!await probeDaemon(endpoint, token, 300)) return;
    const client = await DaemonClient.connect({ endpoint, token, clientName: "acp-daemon-test-cleanup", timeoutMs: 1000 });
    try {
      await client.request("daemon/shutdown", { mode: "now" }, 2000).catch(() => undefined);
    } finally {
      client.close();
    }
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (!await probeDaemon(endpoint, token, 200)) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  } catch {
    // Cleanup is best-effort; test failures must retain their original diagnostic.
  }
}

function messageTexts(requestBody: unknown): Array<{ role?: string; content?: unknown }> {
  return ((requestBody as { messages?: Array<{ role?: string; content?: unknown }> })?.messages ?? []);
}

describe("daemon-backed ACP over the real CLI and IPC daemon", () => {
  test("auto-starts the daemon, bridges approval fanout back to ACP, and injects mid-turn steering", async () => {
    const cwd = tempDir("yc-acp-daemon-work-");
    const home = tempDir("yc-acp-daemon-home-");
    cleanup.push(() => shutdownDaemonForHome(home));
    const modelServer = await startMockModelServer((request) => {
      const messages = messageTexts(request.body);
      const hasToolResult = messages.some((message) => message.role === "tool");
      if (!hasToolResult) {
        return {
          sse: openAiChatToolCallSse([{
            id: "call-daemon-write",
            name: "write_file",
            arguments: { path: "daemon.txt", content: "daemon acp approval\n" },
          }], { usage: { prompt_tokens: 14, completion_tokens: 5 } }),
        };
      }
      // The steering message is the conversation tail when injected, so the ephemeral
      // task state merges into it: the steering text is a verbatim prefix of the wire content.
      const steered = messages.some((message) => message.role === "user" && String(message.content ?? "").startsWith("DAEMON_STEER keep it exact"));
      return { sse: openAiChatTextSse(steered ? "daemon steering honored" : "daemon steering missing", { usage: { prompt_tokens: 28, completion_tokens: 5 } }) };
    });
    cleanup.push(modelServer.close);
    writeMockProviderConfig(home, modelServer.baseUrl);

    const permissionRequests: AcpFrame[] = [];
    const client = startDaemonAcpClient(home, cwd, {
      manualPermissions: true,
      onServerRequest: (frame) => {
        if (frame.method === "session/request_permission") permissionRequests.push(frame);
      },
    });
    const initialize = await client.request("initialize", {
      protocolVersion: 2,
      clientCapabilities: { elicitation: { form: true }, fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    }, 20000) as {
      protocolVersion: number;
      _meta?: { yanhuo?: { daemon?: { available?: boolean } } };
    };
    expect(initialize.protocolVersion).toBe(2);
    expect(initialize._meta?.yanhuo?.daemon?.available).toBe(true);

    const created = await client.request("session/new", { cwd, mcpServers: [] }, 15000) as { sessionId: string };
    const prompt = await client.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "write daemon.txt through the daemon" }],
    }, 15000) as { messageId?: string };
    expect(typeof prompt.messageId).toBe("string");

    const running = await client.waitForUpdate("state_update", (update) => update.state === "running", 15000);
    const turnId = String((running._meta as { turnId?: unknown } | undefined)?.turnId ?? "");
    expect(turnId).not.toBe("");
    await waitFor(() => permissionRequests.length === 1, "daemon approval bridge request", 15000);

    const steering = await client.request("_session/steering", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "DAEMON_STEER keep it exact" }],
      _meta: { steering: { idleBehavior: "promptRequired", expectedTurnId: turnId } },
    }, 10000) as { outcome?: string; turnId?: string; injectionId?: string };
    expect(steering.outcome).toBe("injected");
    expect(steering.turnId).toBe(turnId);
    expect(typeof steering.injectionId).toBe("string");

    client.approvePermission(permissionRequests[0]!.id!, "allow_once");
    const idle = await client.waitForIdle((update) => update.stopReason === "end_turn", 20000);
    expect((idle._meta as { turnId?: unknown } | undefined)?.turnId).toBe(turnId);
    expect(fs.readFileSync(path.join(cwd, "daemon.txt"), "utf8")).toBe("daemon acp approval\n");
    expect(modelServer.requests.length).toBe(2);
    const secondMessages = messageTexts(modelServer.requests[1]?.body);
    expect(secondMessages.filter((message) => message.role === "user" && String(message.content ?? "").startsWith("DAEMON_STEER keep it exact"))).toHaveLength(1);
    const assistantText = client.updatesOfKind("agent_message_chunk").map((update) => String((update.content as { text?: unknown } | undefined)?.text ?? "")).join("");
    expect(assistantText).toContain("daemon steering honored");
    client.validateCleanStdout();
  }, 45000);

  test("closing one ACP client does not interrupt the daemon session; a second client resumes with an incremental cursor", async () => {
    const cwd = tempDir("yc-acp-daemon-resume-work-");
    const home = tempDir("yc-acp-daemon-resume-home-");
    cleanup.push(() => shutdownDaemonForHome(home));
    const modelServer = await startMockModelServer(() => ({
      sse: openAiChatTextSse("daemon resume answer", { usage: { prompt_tokens: 9, completion_tokens: 3 }, chunks: 2 }),
      delayMs: 1200,
    }));
    cleanup.push(modelServer.close);
    writeMockProviderConfig(home, modelServer.baseUrl);

    const first = startDaemonAcpClient(home, cwd);
    await first.request("initialize", { protocolVersion: 2, clientCapabilities: {} }, 20000);
    const created = await first.request("session/new", { cwd, mcpServers: [] }, 15000) as { sessionId: string };
    const prompt = await first.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "produce a resumable daemon turn" }],
    }, 15000) as { messageId?: string };
    expect(typeof prompt.messageId).toBe("string");

    // Close the stdio client while the model request is still in flight. The
    // daemon-owned turn must continue even though this ACP process exits.
    await first.close();
    await waitFor(() => modelServer.requests.length === 1, "first daemon model request", 10000);
    const endpoint = daemonEndpointForHome(home);
    const token = ensureDaemonToken(home);
    const daemon = await DaemonClient.connect({ endpoint, token, clientName: "acp-daemon-resume-probe", timeoutMs: 2000 });
    cleanup.push(() => daemon.close());
    const events: Array<Record<string, unknown>> = [];
    daemon.onEvent((event) => events.push(event));
    await daemon.request("session/attach", { sessionId: created.sessionId, afterSeq: 0, includeLive: true });
    await waitFor(() => events.some((event) => event.kind === "turn.completed"), "daemon turn completion after ACP disconnect", 15000);

    const second = startDaemonAcpClient(home, cwd);
    await second.request("initialize", { protocolVersion: 2, clientCapabilities: {} }, 20000);
    const listed = await second.request("session/list", { cwd }, 10000) as { sessions?: Array<{ sessionId?: string }> };
    expect(listed.sessions?.some((session) => session.sessionId === created.sessionId)).toBe(true);

    const loaded = await second.request("session/resume", {
      sessionId: created.sessionId,
      cwd,
      cursor: { lastSeq: 0 },
    }, 15000) as { sessionId?: string; _meta?: { yanhuo?: { cursor?: { incremental?: boolean; lastSeq?: number } } } };
    expect(loaded.sessionId).toBe(created.sessionId);
    expect(loaded._meta?.yanhuo?.cursor?.incremental).toBe(true);
    expect((loaded._meta?.yanhuo?.cursor?.lastSeq ?? 0) as number).toBeGreaterThan(0);
    expect(second.updates.filter((row) => row.sessionId === created.sessionId).length).toBeGreaterThan(0);
    second.validateCleanStdout();
  }, 45000);

  test("a replacement ACP client receives and resolves an approval that was pending before attach", async () => {
    const cwd = tempDir("yc-acp-daemon-approval-work-");
    const home = tempDir("yc-acp-daemon-approval-home-");
    cleanup.push(() => shutdownDaemonForHome(home));
    const modelServer = await startMockModelServer((request) => {
      const hasToolResult = messageTexts(request.body).some((message) => message.role === "tool");
      if (!hasToolResult) {
        return {
          sse: openAiChatToolCallSse([{
            id: "call-reattach-write",
            name: "write_file",
            arguments: { path: "reattach.txt", content: "approval survived reconnect\n" },
          }], { usage: { prompt_tokens: 12, completion_tokens: 4 } }),
        };
      }
      return { sse: openAiChatTextSse("approval reconnect complete", { usage: { prompt_tokens: 24, completion_tokens: 4 } }) };
    });
    cleanup.push(modelServer.close);
    writeMockProviderConfig(home, modelServer.baseUrl);

    const firstPermissions: AcpFrame[] = [];
    const first = startDaemonAcpClient(home, cwd, {
      manualPermissions: true,
      onServerRequest: (frame) => {
        if (frame.method === "session/request_permission") firstPermissions.push(frame);
      },
    });
    await first.request("initialize", { protocolVersion: 2, clientCapabilities: {} }, 20000);
    const created = await first.request("session/new", { cwd, mcpServers: [] }, 15000) as { sessionId: string };
    await first.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "write reattach.txt and wait for approval" }],
    }, 15000);
    await waitFor(() => firstPermissions.length === 1, "first client pending approval", 15000);
    // Deliberately do not answer. Closing this stdio client must not cancel the
    // daemon-owned turn or resolve the daemon approval implicitly.
    await first.close();

    const secondPermissions: AcpFrame[] = [];
    const second = startDaemonAcpClient(home, cwd, {
      manualPermissions: true,
      onServerRequest: (frame) => {
        if (frame.method === "session/request_permission") secondPermissions.push(frame);
      },
    });
    await second.request("initialize", { protocolVersion: 2, clientCapabilities: {} }, 20000);
    const resumed = await second.request("session/resume", { sessionId: created.sessionId, cwd }, 15000) as { sessionId?: string };
    expect(resumed.sessionId).toBe(created.sessionId);
    await waitFor(() => secondPermissions.length === 1, "reattached client pending approval", 15000);
    second.approvePermission(secondPermissions[0]!.id!, "allow_once");
    await second.waitForIdle((update) => update.stopReason === "end_turn", 20000);
    expect(fs.readFileSync(path.join(cwd, "reattach.txt"), "utf8")).toBe("approval survived reconnect\n");
    expect(modelServer.requests.length).toBe(2);
    second.validateCleanStdout();
  }, 45000);

  test("daemon-backed session options, mode mutation, and fork preserve real daemon state", async () => {
    const cwd = tempDir("yc-acp-daemon-fork-work-");
    const home = tempDir("yc-acp-daemon-fork-home-");
    cleanup.push(() => shutdownDaemonForHome(home));
    const modelServer = await startMockModelServer(() => ({
      sse: openAiChatTextSse("fork source complete", { usage: { prompt_tokens: 8, completion_tokens: 3 } }),
    }));
    cleanup.push(modelServer.close);
    writeMockProviderConfig(home, modelServer.baseUrl);

    const client = startDaemonAcpClient(home, cwd);
    await client.request("initialize", { protocolVersion: 2, clientCapabilities: {} }, 20000);
    const created = await client.request("session/new", { cwd, mcpServers: [] }, 15000) as { sessionId: string };
    await client.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "create forkable daemon history" }],
    }, 15000);
    await client.waitForIdle((update) => update.stopReason === "end_turn", 15000);

    const mode = await client.request("session/set_mode", { sessionId: created.sessionId, modeId: "acceptEdits" }, 10000) as {
      configOptions?: Array<{ configId?: string; currentValue?: string }>;
    };
    expect(mode.configOptions?.find((option) => option.configId === "mode")?.currentValue).toBe("acceptEdits");
    const options = await client.request("session/options", { sessionId: created.sessionId }, 10000) as {
      configOptions?: Array<{ configId?: string; currentValue?: string }>;
    };
    expect(options.configOptions?.find((option) => option.configId === "mode")?.currentValue).toBe("acceptEdits");

    const beforeForkUpdates = client.updates.length;
    const fork = await client.request("session/fork", { sessionId: created.sessionId, cwd }, 15000) as { sessionId?: string };
    expect(typeof fork.sessionId).toBe("string");
    expect(fork.sessionId).not.toBe(created.sessionId);
    await waitFor(() => client.updates.length > beforeForkUpdates, "fork replay updates", 10000);
    const forkOptions = await client.request("session/options", { sessionId: fork.sessionId }, 10000) as {
      configOptions?: Array<{ configId?: string; currentValue?: string }>;
    };
    expect(forkOptions.configOptions?.find((option) => option.configId === "mode")?.currentValue).toBe("acceptEdits");
    client.validateCleanStdout();
  }, 45000);

  test("v1 negotiation preserves the blocking prompt contract over the daemon", async () => {
    const cwd = tempDir("yc-acp-daemon-v1-work-");
    const home = tempDir("yc-acp-daemon-v1-home-");
    cleanup.push(() => shutdownDaemonForHome(home));
    const modelServer = await startMockModelServer(() => ({
      sse: openAiChatTextSse("daemon v1 blocking answer", { usage: { prompt_tokens: 7, completion_tokens: 3 } }),
    }));
    cleanup.push(modelServer.close);
    writeMockProviderConfig(home, modelServer.baseUrl);

    const client = startDaemonAcpClient(home, cwd);
    const initialize = await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} }, 20000) as { protocolVersion?: number };
    expect(initialize.protocolVersion).toBe(1);
    const created = await client.request("session/new", { cwd, mcpServers: [] }, 15000) as { sessionId: string };
    const result = await client.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "answer in blocking v1 mode" }],
    }, 20000) as { stopReason?: string; messageId?: string; usage?: { inputTokens?: number; outputTokens?: number } };
    expect(result.stopReason).toBe("end_turn");
    expect(typeof result.messageId).toBe("string");
    expect(result.usage?.inputTokens).toBeGreaterThan(0);
    expect(result.usage?.outputTokens).toBeGreaterThan(0);
    expect(modelServer.requests.length).toBe(1);
    client.validateCleanStdout();
  }, 45000);

  test("a repeated idempotency key after turn completion resolves from the journal without re-execution", async () => {
    const cwd = tempDir("yc-acp-daemon-dedupe-work-");
    const home = tempDir("yc-acp-daemon-dedupe-home-");
    cleanup.push(() => shutdownDaemonForHome(home));
    const modelServer = await startMockModelServer(() => ({
      sse: openAiChatTextSse("dedupe answer", { usage: { prompt_tokens: 5, completion_tokens: 2 } }),
    }));
    cleanup.push(modelServer.close);
    writeMockProviderConfig(home, modelServer.baseUrl);

    const client = startDaemonAcpClient(home, cwd);
    await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} }, 20000);
    const created = await client.request("session/new", { cwd, mcpServers: [] }, 15000) as { sessionId: string };
    const promptParams = {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "run exactly once" }],
      idempotencyKey: "dedupe-test-key-1",
    };
    const first = await client.request("session/prompt", promptParams, 20000) as { stopReason?: string; messageId?: string };
    expect(first.stopReason).toBe("end_turn");
    expect(typeof first.messageId).toBe("string");
    expect(modelServer.requests.length).toBe(1);

    // The turn is already terminal and no live completion event will ever fire
    // again. The retry must resolve from the durable journal rather than hang,
    // and must not re-execute the model turn. The journaled reconstruction must
    // also carry the original turn's real terminal message id — clients use it
    // as an AIR fork/rewind point, so a fabricated id would be corrupt.
    const second = await client.request("session/prompt", promptParams, 15000) as { stopReason?: string; messageId?: string };
    expect(second.stopReason).toBe("end_turn");
    expect(typeof first.messageId).toBe("string");
    expect(second.messageId).toBe(first.messageId as string);
    expect(modelServer.requests.length).toBe(1);
    client.validateCleanStdout();
  }, 45000);

  test("a keyed retry of a crash-interrupted turn resolves with the loud non-execution error instead of hanging", async () => {
    const cwd = tempDir("yc-acp-daemon-interrupt-work-");
    const home = tempDir("yc-acp-daemon-interrupt-home-");
    cleanup.push(() => shutdownDaemonForHome(home));
    const modelServer = await startMockModelServer(() => ({
      sse: openAiChatTextSse("should never execute", { usage: { prompt_tokens: 5, completion_tokens: 2 } }),
    }));
    cleanup.push(modelServer.close);
    writeMockProviderConfig(home, modelServer.baseUrl);

    // Craft the post-crash-recovery journal state offline: the turn consumed the
    // idempotency key but recovery closed it with a session-level interrupted
    // marker instead of a turn.completed event. This is exactly the durable shape
    // a SIGKILLed mid-turn daemon leaves behind after the next open recovers it.
    const offlineStore = new SessionStore(path.join(home, "sessions"));
    const crafted = offlineStore.create({ cwd, title: "interrupted fixture" });
    offlineStore.append(crafted.id, "turn.started", {
      turnId: "turn-interrupted-fixture",
      prompt: "crashed mid-turn prompt",
      idempotencyKey: "interrupted-fixture-key",
    });
    offlineStore.append(crafted.id, "state", { status: "interrupted", recovered: true });
    offlineStore.closeAll();

    const client = startDaemonAcpClient(home, cwd);
    await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} }, 20000);
    await client.request("session/resume", { sessionId: crafted.id, cwd }, 15000);

    // The retry must not re-execute anything (zero model traffic), and it must
    // not hang waiting for a terminal event the dead turn can never produce.
    // The durable idempotency answer is the loud non-execution error that names
    // the interrupted turn.
    let rpcError: { message?: string } | null = null;
    try {
      await client.request("session/prompt", {
        sessionId: crafted.id,
        prompt: [{ type: "text", text: "crashed mid-turn prompt" }],
        idempotencyKey: "interrupted-fixture-key",
      }, 12000);
    } catch (error) {
      rpcError = error as { message?: string };
    }
    expect(rpcError).not.toBeNull();
    expect(rpcError!.message ?? "").toMatch(/interrupted/i);
    expect(rpcError!.message ?? "").toContain("turn-interrupted-fixture");
    expect(modelServer.requests.length).toBe(0);
    client.validateCleanStdout();
  }, 45000);

  test("bridges a daemon input.requested fanout back to the ACP elicitation and completes the ask_user turn", async () => {
    const cwd = tempDir("yc-acp-daemon-input-work-");
    const home = tempDir("yc-acp-daemon-input-home-");
    cleanup.push(() => shutdownDaemonForHome(home));
    const magicAnswer = "magic-word-42";
    const modelServer = await startMockModelServer((request) => {
      const messages = messageTexts(request.body);
      const toolResult = messages.find((message) => message.role === "tool");
      if (!toolResult) {
        return {
          sse: openAiChatToolCallSse([{
            id: "call-ask-user",
            name: "ask_user",
            arguments: { question: "what is the magic word?" },
          }], { usage: { prompt_tokens: 10, completion_tokens: 4 } }),
        };
      }
      const answered = typeof toolResult.content === "string" && toolResult.content.includes(magicAnswer);
      return { sse: openAiChatTextSse(answered ? "input bridge honored" : "input bridge missing", { usage: { prompt_tokens: 20, completion_tokens: 5 } }) };
    });
    cleanup.push(modelServer.close);
    writeMockProviderConfig(home, modelServer.baseUrl);

    const elicitations: AcpFrame[] = [];
    const client = new AcpTestClient(process.execPath, [path.resolve("apps/cli/src/main.ts"), "acp", "--daemon"], {
      cwd,
      elicitationAnswer: magicAnswer,
      onServerRequest: (frame) => {
        if (frame.method === "elicitation/create") elicitations.push(frame);
      },
      env: {
        YANHUO_CODER_HOME: home,
      },
    });
    cleanup.push(() => client.close());

    await client.request("initialize", {
      protocolVersion: 2,
      clientCapabilities: { elicitation: { form: true }, fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    }, 20000);
    const created = await client.request("session/new", { cwd, mcpServers: [] }, 15000) as { sessionId: string };
    await client.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "ask me for the magic word" }],
    }, 15000);

    // The daemon-core ask_user tool blocks on the daemon input channel, the
    // daemon fans input.requested out to attached clients, and this client's
    // facade must bridge it into a real ACP elicitation round trip.
    await waitFor(() => elicitations.length === 1, "daemon-bridged elicitation request", 15000);
    const question = JSON.stringify((elicitations[0]!.params as Record<string, unknown>) ?? {});
    expect(question).toContain("what is the magic word?");

    const idle = await client.waitForIdle((update) => update.stopReason === "end_turn", 20000);
    expect(idle.stopReason).toBe("end_turn");
    const assistantText = client.updatesOfKind("agent_message_chunk").map((update) => String((update.content as { text?: unknown } | undefined)?.text ?? "")).join("");
    expect(assistantText).toContain("input bridge honored");
    expect(modelServer.requests.length).toBe(2);
    client.validateCleanStdout();
  }, 45000);
});
