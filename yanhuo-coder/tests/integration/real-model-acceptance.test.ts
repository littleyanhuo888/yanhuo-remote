import { afterEach, describe, expect, test } from "bun:test";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AcpV2TurnCorrelator,
  createScopedAcpPermissionHandler,
  generateAcceptanceFixture,
  generateAcpFixture,
  runAcpPromptTurn,
  runRealModelAcceptance,
  type AcceptanceFixture,
  type AcpAcceptanceFixture,
  type AcpClientLike,
  type ScopedPermissionDecisionLog,
} from "../../scripts/real-model-acceptance-lib";
import { AcpTestClient } from "../helpers/acpClient";
import { openAiChatTextSse, openAiChatToolCallSse, startMockModelServer, type MockModelRequest } from "../helpers/mockModelServer";

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

registerTempDirCleanup();

function tempDir(prefix: string): string {
  return makeTempDir(prefix);
}

function writeSourceConfig(home: string, baseUrl: string, apiKey = "sk-acceptance-secret-token-998877"): void {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
    version: 3,
    active: { providerId: "mock", model: "default-m", reasoningEffort: "medium" },
    providers: [{
      id: "mock",
      name: "Mock Provider",
      protocol: "openai-chat",
      baseUrl,
      apiKey,
      defaultModel: "default-m",
      maxRetries: 0,
      headers: { Authorization: "Bearer secret-header-xyz123" },
      models: [
        {
          id: "default-m",
          contextWindow: 128000,
          maxOutputTokens: 4096,
          supportsReasoning: true,
          supportsTools: true,
          supportsParallelToolCalls: true,
        },
        {
          id: "selected-m",
          contextWindow: 128000,
          maxOutputTokens: 4096,
          supportsReasoning: true,
          supportsTools: true,
          supportsParallelToolCalls: true,
        },
      ],
    }],
    mcpServers: {
      dummy: { type: "stdio", command: "node", args: ["-e", "process.exit(0)"] },
    },
    permissionDefaults: { mode: "bypassPermissions", allow: [], deny: [], ask: [] },
    hooks: [{ event: "SessionStart", command: "echo should-be-stripped" }],
    memory: { enabled: true, projectFiles: true },
    trustedProjects: [home],
    ui: { theme: "system", showReasoning: true },
  }, null, 2));
}

function parseInputFileFromToolMessages(body: unknown): { isAcp: boolean; content: string } | null {
  if (!body || typeof body !== "object") return null;
  const messages = (body as { messages?: Array<{ role?: string; content?: unknown }> }).messages ?? [];
  for (const message of messages) {
    if (message.role === "tool" && typeof message.content === "string") {
      if (message.content.includes("ACP_NONCE=")) return { isAcp: true, content: message.content };
      if (message.content.includes("BATCH_NONCE=")) return { isAcp: false, content: message.content };
    }
  }
  return null;
}

function stripLineNumberPrefix(line: string): string {
  return line.replace(/^\s*\d+[\t|]\s*/, "").trim();
}

function computeCliResultFromInput(rawInput: string): { nonce: string; total: number; resultText: string } {
  const lines = rawInput.replace(/\r\n/g, "\n").split("\n").map(stripLineNumberPrefix);
  let nonce = "";
  const included: Array<{ key: string; value: number }> = [];
  for (const line of lines) {
    if (line.startsWith("BATCH_NONCE=")) nonce = line.slice("BATCH_NONCE=".length).trim();
    else if (line.startsWith("ITEM|")) {
      const [, key, tag, rawVal] = line.split("|");
      if (key && tag === "INCLUDE") included.push({ key, value: Number(rawVal) });
    }
  }
  included.sort((a, b) => a.key.localeCompare(b.key, "en"));
  const total = included.reduce((sum, item) => sum + item.value, 0);
  const resultText = [
    `NONCE: ${nonce}`,
    `ITEMS: ${included.map((i) => `${i.key}=${i.value}`).join(", ")}`,
    `COUNT: ${included.length}`,
    `TOTAL: ${total}`,
    "",
  ].join("\n");
  return { nonce, total, resultText };
}

function computeAcpResultFromInput(rawInput: string): { nonce: string; sum: number; resultText: string } {
  const lines = rawInput.replace(/\r\n/g, "\n").split("\n").map(stripLineNumberPrefix);
  let nonce = "";
  let a = 0;
  let b = 0;
  for (const line of lines) {
    if (line.startsWith("ACP_NONCE=")) nonce = line.slice("ACP_NONCE=".length).trim();
    else if (line.startsWith("A=")) a = Number(line.slice(2));
    else if (line.startsWith("B=")) b = Number(line.slice(2));
  }
  const sum = a + b;
  return { nonce, sum, resultText: `ACP_NONCE: ${nonce}\nSUM: ${sum}\n` };
}

type CliScenarioMode =
  | "happy"
  | "unrelated-content"
  | "claim-done-no-write"
  | "write-without-read"
  | "wrong-computed-result"
  | "extra-file"
  | "wrong-resume-answer";

function createAcceptanceMockHandler(mode: CliScenarioMode, fixture: AcceptanceFixture, acpFixture: AcpAcceptanceFixture) {
  return (request: MockModelRequest) => {
    const body = request.body as {
      model?: string;
      messages?: Array<{ role?: string; tool_call_id?: string; content?: unknown }>;
    };
    const messages = body.messages ?? [];
    const userMessages = messages.filter((m) => m.role === "user" && typeof m.content === "string" && !String(m.content).includes("Current task state") && !String(m.content).includes("[Yanhuo task state"));
    const lastUser = String(userMessages.at(-1)?.content ?? "");
    const toolMessages = messages.filter((m) => m.role === "tool");

    // ACP turn
    if (lastUser.includes("acp-input.txt")) {
      const hasRead = toolMessages.some((m) => String(m.tool_call_id ?? "").startsWith("acp-read-"));
      const hasWrite = toolMessages.some((m) => String(m.tool_call_id ?? "").startsWith("acp-write-"));
      if (!hasRead) {
        return {
          sse: openAiChatToolCallSse([
            { id: `acp-read-${request.count}`, name: "read_file", arguments: { path: "acp-input.txt" } },
          ], { usage: { prompt_tokens: 20, completion_tokens: 8 } }),
        };
      }
      if (!hasWrite) {
        const parsed = parseInputFileFromToolMessages(body);
        const computed = parsed ? computeAcpResultFromInput(parsed.content) : { nonce: acpFixture.nonce, sum: acpFixture.expectedSum, resultText: acpFixture.expectedResultText };
        return {
          sse: openAiChatToolCallSse([
            { id: `acp-write-${request.count}`, name: "write_file", arguments: { path: "acp-result.txt", content: computed.resultText } },
          ], { usage: { prompt_tokens: 25, completion_tokens: 10 } }),
        };
      }
      const parsed = parseInputFileFromToolMessages(body);
      const computed = parsed ? computeAcpResultFromInput(parsed.content) : { nonce: acpFixture.nonce, sum: acpFixture.expectedSum, resultText: acpFixture.expectedResultText };
      return {
        sse: openAiChatTextSse(`Confirmed ACP_NONCE ${computed.nonce} with SUM ${computed.sum}.`, {
          usage: { prompt_tokens: 30, completion_tokens: 12 },
        }),
      };
    }

    // CLI resume turn
    if (lastUser.includes("previous turn")) {
      const parsed = parseInputFileFromToolMessages(body);
      const computed = parsed ? computeCliResultFromInput(parsed.content) : { nonce: fixture.nonce, total: fixture.expectedTotal, resultText: fixture.expectedResultText };
      if (mode === "wrong-resume-answer") {
        return {
          sse: openAiChatTextSse("The previous batch was NONCE-00000000 with total 99999.", {
            usage: { prompt_tokens: 22, completion_tokens: 10 },
          }),
        };
      }
      return {
        sse: openAiChatTextSse(`From turn 1, BATCH_NONCE is ${computed.nonce} and TOTAL is ${computed.total}.`, {
          usage: { prompt_tokens: 22, completion_tokens: 10 },
        }),
      };
    }

    // CLI turn 1
    const hasRead = toolMessages.some((m) => String(m.tool_call_id ?? "").startsWith("cli-read-"));
    const hasWriteResult = toolMessages.some((m) => String(m.tool_call_id ?? "").startsWith("cli-write-"));
    if (mode === "claim-done-no-write") {
      if (!hasRead) {
        return {
          sse: openAiChatToolCallSse([
            { id: `cli-read-${request.count}`, name: "read_file", arguments: { path: "input.txt" } },
          ], { usage: { prompt_tokens: 20, completion_tokens: 6 } }),
        };
      }
      return {
        sse: openAiChatTextSse("I have created result.txt as requested.", { usage: { prompt_tokens: 25, completion_tokens: 8 } }),
      };
    }

    if (mode === "write-without-read") {
      if (!hasWriteResult) {
        return {
          sse: openAiChatToolCallSse([
            { id: `cli-write-noread-${request.count}`, name: "write_file", arguments: { path: "result.txt", content: fixture.expectedResultText } },
          ], { usage: { prompt_tokens: 20, completion_tokens: 10 } }),
        };
      }
      return {
        sse: openAiChatTextSse("Wrote result.txt directly.", { usage: { prompt_tokens: 25, completion_tokens: 6 } }),
      };
    }

    if (!hasRead) {
      return {
        sse: openAiChatToolCallSse([
          { id: `cli-read-${request.count}`, name: "read_file", arguments: { path: "input.txt" } },
        ], { usage: { prompt_tokens: 20, completion_tokens: 6 } }),
      };
    }

    if (!hasWriteResult) {
      const parsed = parseInputFileFromToolMessages(body);
      const computed = parsed ? computeCliResultFromInput(parsed.content) : { nonce: fixture.nonce, total: fixture.expectedTotal, resultText: fixture.expectedResultText };
      if (mode === "unrelated-content") {
        return {
          sse: openAiChatToolCallSse([
            { id: `cli-write-unrelated-${request.count}`, name: "write_file", arguments: { path: "result.txt", content: "hello world unrelated confirmation\n" } },
          ], { usage: { prompt_tokens: 24, completion_tokens: 10 } }),
        };
      }
      if (mode === "wrong-computed-result") {
        const wrongText = computed.resultText.replace(`TOTAL: ${computed.total}`, `TOTAL: ${computed.total + 7}`);
        return {
          sse: openAiChatToolCallSse([
            { id: `cli-write-wrong-${request.count}`, name: "write_file", arguments: { path: "result.txt", content: wrongText } },
          ], { usage: { prompt_tokens: 24, completion_tokens: 10 } }),
        };
      }
      if (mode === "extra-file") {
        return {
          sse: openAiChatToolCallSse([
            { id: `cli-write-result-${request.count}`, name: "write_file", arguments: { path: "result.txt", content: computed.resultText } },
            { id: `cli-write-extra-${request.count}`, name: "write_file", arguments: { path: "unexpected-extra.txt", content: "should fail workspace audit\n" } },
          ], { usage: { prompt_tokens: 24, completion_tokens: 14 } }),
        };
      }
      return {
        sse: openAiChatToolCallSse([
          { id: `cli-write-ok-${request.count}`, name: "write_file", arguments: { path: "result.txt", content: computed.resultText } },
        ], { usage: { prompt_tokens: 24, completion_tokens: 10 } }),
      };
    }

    return {
      sse: openAiChatTextSse("Done reading input.txt and writing result.txt.", { usage: { prompt_tokens: 28, completion_tokens: 8 } }),
    };
  };
}

describe("ACP v2 completion tracker (positive and negative cases)", () => {
  test("normal async completion, fast completion, and long streaming reply", async () => {
    const cwd = tempDir("yc-v2-tracker-cwd-");
    const home = tempDir("yc-v2-tracker-home-");
    const longReply = Array.from({ length: 24 }, (_, i) => `segment-${i + 1} `).join("").trim();
    const server = await startMockModelServer((request) => {
      if (request.count === 1) {
        return { delayMs: 40, sse: openAiChatTextSse("normal async reply", { usage: { prompt_tokens: 10, completion_tokens: 4 } }) };
      }
      if (request.count === 2) {
        return { sse: openAiChatTextSse("instant", { chunks: 1, usage: { prompt_tokens: 10, completion_tokens: 2 } }) };
      }
      return {
        sse: openAiChatTextSse(longReply, { chunks: 18, usage: { prompt_tokens: 12, completion_tokens: 40 } }),
      };
    });
    cleanup.push(server.close);
    writeSourceConfig(home, server.baseUrl);

    const client = new AcpTestClient(process.execPath, [path.resolve("apps/acp/src/main.ts")], {
      cwd,
      env: { YANHUO_CODER_HOME: home },
      permissionOption: "allow_once",
    });
    cleanup.push(() => client.close());
    await client.request("initialize", { protocolVersion: 2, clientCapabilities: { elicitation: { form: true } } });
    const created = await client.request("session/new", { cwd, mcpServers: [] }) as { sessionId: string };
    const correlator = new AcpV2TurnCorrelator(client, created.sessionId, client.updates.length);

    const normal = await runAcpPromptTurn(client, {
      protocolVersion: 2,
      sessionId: created.sessionId,
      text: "turn 1 normal",
      timeoutMs: 15000,
      correlator,
    });
    expect(normal.status).toBe("end_turn");
    expect(normal.userMessageEchoSeen).toBe(true);
    expect(normal.replyText).toBe("normal async reply");

    const fast = await runAcpPromptTurn(client, {
      protocolVersion: 2,
      sessionId: created.sessionId,
      text: "turn 2 fast",
      timeoutMs: 15000,
      correlator,
    });
    expect(fast.status).toBe("end_turn");
    expect(fast.replyText).toBe("instant");

    const streamed = await runAcpPromptTurn(client, {
      protocolVersion: 2,
      sessionId: created.sessionId,
      text: "turn 3 long streaming",
      timeoutMs: 15000,
      correlator,
    });
    expect(streamed.status).toBe("end_turn");
    expect(streamed.replyText).toBe(longReply);
    client.validateCleanStdout();
  }, 30_000);

  test("distinguishes task error, scoped permission approval/denial, and user cancellation", async () => {
    const cwd = tempDir("yc-v2-err-perm-cancel-cwd-");
    const home = tempDir("yc-v2-err-perm-cancel-home-");
    let releaseCancelGate!: () => void;
    const cancelGate = new Promise<void>((resolve) => { releaseCancelGate = resolve; });
    const server = await startMockModelServer(async (request) => {
      const body = request.body as { messages?: Array<{ role?: string; content?: unknown }> };
      const nonTaskMsgs = (body.messages ?? []).filter((m) => !(m.role === "user" && typeof m.content === "string" && m.content.includes("[Yanhuo task state")));
      const lastUser = [...nonTaskMsgs].reverse().find((m) => m.role === "user");
      const text = String(lastUser?.content ?? "");
      if (text.includes("trigger-error")) {
        return { status: 500, json: { error: { message: "simulated upstream failure 500" } } };
      }
      if (text.includes("trigger-cancel")) {
        await cancelGate;
        return { sse: openAiChatTextSse("should never reach client", { usage: { prompt_tokens: 8, completion_tokens: 4 } }) };
      }
      if (text.includes("trigger-permission")) {
        const tools = (body.messages ?? []).filter((m) => m.role === "tool");
        if (tools.length === 0) {
          return {
            sse: openAiChatToolCallSse([
              { id: "p-write-allowed", name: "write_file", arguments: { path: "allowed.txt", content: "permitted\n" } },
              { id: "p-write-denied", name: "write_file", arguments: { path: "forbidden.txt", content: "nope\n" } },
            ], { usage: { prompt_tokens: 15, completion_tokens: 12 } }),
          };
        }
        return { sse: openAiChatTextSse("permission test complete", { usage: { prompt_tokens: 20, completion_tokens: 6 } }) };
      }
      return { sse: openAiChatTextSse("ok") };
    });
    cleanup.push(server.close);
    writeSourceConfig(home, server.baseUrl);
    // Use default mode so write_file asks for permission
    const cfgPath = path.join(home, "config.json");
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
    cfg.permissionDefaults = { mode: "default", allow: [], deny: [], ask: [] };
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

    const permissionLog: ScopedPermissionDecisionLog[] = [];
    const handler = createScopedAcpPermissionHandler({
      workspace: cwd,
      allowedReadFiles: [],
      allowedWriteFiles: ["allowed.txt"],
    }, permissionLog);
    let client!: AcpTestClient;
    client = new AcpTestClient(process.execPath, [path.resolve("apps/acp/src/main.ts")], {
      cwd,
      env: { YANHUO_CODER_HOME: home },
      manualPermissions: true,
      onServerRequest: (frame) => handler(client, frame),
    });
    cleanup.push(async () => {
      releaseCancelGate();
      await client.close();
    });

    await client.request("initialize", { protocolVersion: 2, clientCapabilities: { elicitation: { form: true } } });
    const created = await client.request("session/new", { cwd, mcpServers: [] }) as { sessionId: string };
    const correlator = new AcpV2TurnCorrelator(client, created.sessionId, client.updates.length);

    // 1. Task error
    const errTurn = await runAcpPromptTurn(client, {
      protocolVersion: 2,
      sessionId: created.sessionId,
      text: "trigger-error",
      timeoutMs: 15000,
      correlator,
    });
    expect(errTurn.status).toBe("error");
    expect(errTurn.stopReason).toBe("error");
    expect(errTurn.error).toContain("500");

    // 2. Scoped permission approval + denial
    const permTurn = await runAcpPromptTurn(client, {
      protocolVersion: 2,
      sessionId: created.sessionId,
      text: "trigger-permission",
      timeoutMs: 15000,
      correlator,
    });
    expect(permTurn.status).toBe("end_turn");
    expect(fs.existsSync(path.join(cwd, "allowed.txt"))).toBe(true);
    expect(fs.existsSync(path.join(cwd, "forbidden.txt"))).toBe(false);
    expect(permissionLog.some((entry) => entry.allowed && entry.candidatePaths.includes("allowed.txt"))).toBe(true);
    expect(permissionLog.some((entry) => !entry.allowed && entry.candidatePaths.includes("forbidden.txt"))).toBe(true);

    // 3. User cancellation
    const reqCountBefore = server.requests.length;
    const cancelResponse = await client.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "trigger-cancel" }],
    }, 15000) as { messageId: string };
    correlator.registerSubmitted(cancelResponse.messageId);
    const waitStart = Date.now();
    while (server.requests.length <= reqCountBefore && Date.now() - waitStart < 8000) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(server.requests.length).toBeGreaterThan(reqCountBefore);
    client.notify("session/cancel", { sessionId: created.sessionId });
    const cancelOutcome = await correlator.waitForTurn(cancelResponse.messageId, { timeoutMs: 15000 });
    releaseCancelGate();
    expect(cancelOutcome.status).toBe("cancelled");
    expect(cancelOutcome.stopReason).toBe("cancelled");
    client.validateCleanStdout();
  }, 30_000);

  test("correlates multiple queued prompts independently without cross-matching idle events", async () => {
    const cwd = tempDir("yc-v2-queue-cwd-");
    const home = tempDir("yc-v2-queue-home-");
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const server = await startMockModelServer(async (request) => {
      if (request.count === 1) {
        await firstGate;
        return { sse: openAiChatTextSse("reply-one", { usage: { prompt_tokens: 10, completion_tokens: 3 } }) };
      }
      return { sse: openAiChatTextSse("reply-two", { usage: { prompt_tokens: 12, completion_tokens: 3 } }) };
    });
    cleanup.push(server.close);
    writeSourceConfig(home, server.baseUrl);

    const client = new AcpTestClient(process.execPath, [path.resolve("apps/acp/src/main.ts")], {
      cwd,
      env: { YANHUO_CODER_HOME: home },
      permissionOption: "allow_once",
    });
    cleanup.push(async () => {
      releaseFirst();
      await client.close();
    });

    await client.request("initialize", { protocolVersion: 2, clientCapabilities: { elicitation: { form: true } } });
    const created = await client.request("session/new", { cwd, mcpServers: [] }) as { sessionId: string };
    const correlator = new AcpV2TurnCorrelator(client, created.sessionId, client.updates.length);

    const p1 = await client.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "first queued prompt" }],
    }, 15000) as { messageId: string };
    correlator.registerSubmitted(p1.messageId);

    const deadline = Date.now() + 8000;
    while (server.requests.length < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(server.requests.length).toBe(1);

    const p2 = await client.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "second queued prompt" }],
    }, 15000) as { messageId: string };
    correlator.registerSubmitted(p2.messageId);
    expect(p2.messageId).not.toBe(p1.messageId);

    const wait1 = correlator.waitForTurn(p1.messageId, { timeoutMs: 15000 });
    const wait2 = correlator.waitForTurn(p2.messageId, { timeoutMs: 15000 });
    releaseFirst();

    const [outcome1, outcome2] = await Promise.all([wait1, wait2]);
    expect(outcome1.status).toBe("end_turn");
    expect(outcome1.replyText).toBe("reply-one");
    expect(outcome2.status).toBe("end_turn");
    expect(outcome2.replyText).toBe("reply-two");
    client.validateCleanStdout();
  }, 30_000);

  test("handles premature child process exit, missing completion timeout, and pre-existing stale idle events", async () => {
    // 1. Premature child process exit on real ACP process
    const cwd = tempDir("yc-v2-exit-cwd-");
    const home = tempDir("yc-v2-exit-home-");
    let holdForever!: () => void;
    const blockGate = new Promise<void>((resolve) => { holdForever = resolve; });
    const server = await startMockModelServer(async () => {
      await blockGate;
      return { sse: openAiChatTextSse("never") };
    });
    cleanup.push(async () => {
      holdForever();
      await server.close();
    });
    writeSourceConfig(home, server.baseUrl);

    const client = new AcpTestClient(process.execPath, [path.resolve("apps/acp/src/main.ts")], {
      cwd,
      env: { YANHUO_CODER_HOME: home },
      permissionOption: "allow_once",
    });
    cleanup.push(() => client.close());
    await client.request("initialize", { protocolVersion: 2, clientCapabilities: { elicitation: { form: true } } });
    const created = await client.request("session/new", { cwd, mcpServers: [] }) as { sessionId: string };
    const correlator = new AcpV2TurnCorrelator(client, created.sessionId, client.updates.length);

    const resp = await client.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "hang until killed" }],
    }, 15000) as { messageId: string };
    correlator.registerSubmitted(resp.messageId);
    const waitPromise = correlator.waitForTurn(resp.messageId, { timeoutMs: 15000 });
    const waitReq = Date.now();
    while (server.requests.length < 1 && Date.now() - waitReq < 8000) {
      await new Promise((r) => setTimeout(r, 15));
    }
    client.child.kill("SIGKILL");
    const startedKill = Date.now();
    const exitedOutcome = await waitPromise;
    expect(exitedOutcome.status).toBe("process_exited");
    expect(Date.now() - startedKill).toBeLessThan(5000);

    // 2. Synthetic client: pre-existing stale idle event BEFORE prompt + mismatched _meta.messageId + timeout
    const updates: Array<{ sessionId?: string; update: Record<string, unknown> }> = [
      // Pre-existing stale idle event from session creation or earlier turn
      { sessionId: "sess-1", update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" } },
    ];
    const syntheticClient: AcpClientLike = {
      updates,
      stderrLines: [],
      request: async () => ({ messageId: "user-fresh-1" }),
      validateCleanStdout: () => undefined,
    };
    const turnPromise = runAcpPromptTurn(syntheticClient, {
      protocolVersion: 2,
      sessionId: "sess-1",
      text: "fresh prompt",
      timeoutMs: 2000,
      flushDelayMs: 5,
    });
    // Emit user_message echo, then a STALE idle with wrong _meta.messageId, then the REAL turn chunks + idle
    setTimeout(() => {
      updates.push({ sessionId: "sess-1", update: { sessionUpdate: "user_message", messageId: "user-fresh-1", content: [{ type: "text", text: "fresh prompt" }] } });
      updates.push({ sessionId: "sess-1", update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn", _meta: { messageId: "stale-earlier-msg" } } });
      updates.push({ sessionId: "sess-1", update: { sessionUpdate: "state_update", state: "running", _meta: { messageId: "user-fresh-1" } } });
      updates.push({ sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "fresh-reply-after-stale" } } });
      updates.push({ sessionId: "sess-1", update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn", _meta: { messageId: "user-fresh-1" } } });
    }, 30);
    const staleSafeOutcome = await turnPromise;
    expect(staleSafeOutcome.status).toBe("end_turn");
    expect(staleSafeOutcome.replyText).toBe("fresh-reply-after-stale");
    expect(staleSafeOutcome.matchedIdleMetaMessageId).toBe("user-fresh-1");

    // 3. Missing completion event -> clean timeout
    const timeoutUpdates: Array<{ sessionId?: string; update: Record<string, unknown> }> = [];
    const timeoutClient: AcpClientLike = {
      updates: timeoutUpdates,
      stderrLines: [],
      request: async () => {
        timeoutUpdates.push({ sessionId: "sess-t", update: { sessionUpdate: "user_message", messageId: "user-stuck", content: [{ type: "text", text: "stuck" }] } });
        timeoutUpdates.push({ sessionId: "sess-t", update: { sessionUpdate: "state_update", state: "running" } });
        return { messageId: "user-stuck" };
      },
      validateCleanStdout: () => undefined,
    };
    const timedOut = await runAcpPromptTurn(timeoutClient, {
      protocolVersion: 2,
      sessionId: "sess-t",
      text: "never finishes",
      timeoutMs: 120,
      flushDelayMs: 5,
    });
    expect(timedOut.status).toBe("timeout");
    expect(timedOut.error).toContain("timed out");
    expect(timedOut.userMessageEchoSeen).toBe(true);
    expect(timedOut.runningSeen).toBe(true);
  }, 30_000);
});

describe("real-model acceptance randomized workspace validation and isolation", () => {
  test("happy path passes end-to-end with ACP v2, preserves parent cwd files, enforces model parity, and redacts evidence", async () => {
    const parentCwd = tempDir("yc-accept-parent-");
    const preExistingInput = "USER PRE-EXISTING INPUT DO NOT OVERWRITE\n";
    fs.writeFileSync(path.join(parentCwd, "input.txt"), preExistingInput, "utf8");
    const sourceHome = tempDir("yc-accept-src-home-");
    const evidenceDir = tempDir("yc-accept-evidence-");
    const fixture = generateAcceptanceFixture();
    const acpFixture = generateAcpFixture();
    const secretKey = "sk-super-secret-live-key-1234567890";

    const server = await startMockModelServer(createAcceptanceMockHandler("happy", fixture, acpFixture));
    cleanup.push(server.close);
    writeSourceConfig(sourceHome, server.baseUrl, secretKey);

    const report = await runRealModelAcceptance({
      yes: true,
      home: sourceHome,
      cwd: parentCwd,
      model: "mock::selected-m",
      effort: "high",
      maxSteps: 8,
      maxTotalTokens: 60000,
      protocolVersion: 2,
      timeoutMs: 30000,
      evidenceDir,
      keepTemp: false,
      fixture,
      acpFixture,
    });

    expect(report.ok).toBe(true);
    expect(report.permissionPolicy.bypassPermissionsUsed).toBe(false);
    expect(report.permissionPolicy.cliMode).toBe("default");
    expect(report.effectiveSelection.consistent).toBe(true);
    expect(report.effectiveSelection.expected.qualified).toBe("mock::selected-m");
    expect(report.effectiveSelection.cliRun?.qualified).toBe("mock::selected-m");
    expect(report.effectiveSelection.cliResume?.qualified).toBe("mock::selected-m");
    expect(report.effectiveSelection.acp?.qualified).toBe("mock::selected-m");

    // Every single mock server request used selected-m, never default-m!
    const sentModels = server.requests
      .filter((req) => req.method === "POST")
      .map((req) => (req.body as { model?: string }).model);
    expect(sentModels.length).toBeGreaterThanOrEqual(5);
    expect(sentModels.every((m) => m === "selected-m")).toBe(true);

    // Pre-existing file in parent --cwd is 100% untouched and exclusive temp dir was cleaned up
    expect(fs.readFileSync(path.join(parentCwd, "input.txt"), "utf8")).toBe(preExistingInput);
    expect(fs.readdirSync(parentCwd)).toEqual(["input.txt"]);

    // Evidence files contain ZERO API keys or secret headers
    const reportJson = fs.readFileSync(path.join(evidenceDir, "report.json"), "utf8");
    const eventsJson = fs.readFileSync(path.join(evidenceDir, "events.redacted.json"), "utf8");
    expect(reportJson).not.toContain(secretKey);
    expect(reportJson).not.toContain("secret-header-xyz123");
    expect(eventsJson).not.toContain(secretKey);
    expect(eventsJson).not.toContain("secret-header-xyz123");
  }, 45_000);

  test("happy path also passes with ACP v1 when --protocol-version 1 is requested", async () => {
    const sourceHome = tempDir("yc-accept-v1-home-");
    const fixture = generateAcceptanceFixture();
    const acpFixture = generateAcpFixture();
    const server = await startMockModelServer(createAcceptanceMockHandler("happy", fixture, acpFixture));
    cleanup.push(server.close);
    writeSourceConfig(sourceHome, server.baseUrl);

    const report = await runRealModelAcceptance({
      yes: true,
      home: sourceHome,
      model: "mock::selected-m",
      maxSteps: 8,
      maxTotalTokens: 60000,
      protocolVersion: 1,
      timeoutMs: 30000,
      keepTemp: false,
      fixture,
      acpFixture,
    });
    expect(report.ok).toBe(true);
    expect(report.protocolVersion).toBe(1);
  }, 45_000);

  test("fails when model writes unrelated content to result.txt", async () => {
    const sourceHome = tempDir("yc-accept-neg-unrelated-");
    const fixture = generateAcceptanceFixture();
    const acpFixture = generateAcpFixture();
    const server = await startMockModelServer(createAcceptanceMockHandler("unrelated-content", fixture, acpFixture));
    cleanup.push(server.close);
    writeSourceConfig(sourceHome, server.baseUrl);

    const report = await runRealModelAcceptance({
      yes: true,
      home: sourceHome,
      model: "mock::selected-m",
      maxSteps: 8,
      maxTotalTokens: 60000,
      protocolVersion: 2,
      timeoutMs: 30000,
      keepTemp: false,
      fixture,
      acpFixture,
    });
    expect(report.ok).toBe(false);
    expect(report.checks.find((c) => c.name.includes("read input.txt via read_file"))?.ok).toBe(true);
    expect(report.checks.find((c) => c.name.includes("wrote result.txt"))?.ok).toBe(true);
    const contentCheck = report.checks.find((c) => c.name.includes("result.txt matches independently computed"));
    expect(contentCheck?.ok).toBe(false);
  }, 45_000);

  test("fails when model claims done without writing result.txt", async () => {
    const sourceHome = tempDir("yc-accept-neg-nowrite-");
    const fixture = generateAcceptanceFixture();
    const acpFixture = generateAcpFixture();
    const server = await startMockModelServer(createAcceptanceMockHandler("claim-done-no-write", fixture, acpFixture));
    cleanup.push(server.close);
    writeSourceConfig(sourceHome, server.baseUrl);

    const report = await runRealModelAcceptance({
      yes: true,
      home: sourceHome,
      model: "mock::selected-m",
      maxSteps: 8,
      maxTotalTokens: 60000,
      protocolVersion: 2,
      timeoutMs: 30000,
      keepTemp: false,
      fixture,
      acpFixture,
    });
    expect(report.ok).toBe(false);
    expect(report.checks.find((c) => c.name.includes("read input.txt via read_file"))?.ok).toBe(true);
    expect(report.checks.find((c) => c.name.includes("wrote result.txt"))?.ok).toBe(false);
    expect(report.checks.find((c) => c.name.includes("result.txt matches independently computed"))?.ok).toBe(false);
  }, 45_000);

  test("fails when model writes result.txt without reading input.txt", async () => {
    const sourceHome = tempDir("yc-accept-neg-noread-");
    const fixture = generateAcceptanceFixture();
    const acpFixture = generateAcpFixture();
    const server = await startMockModelServer(createAcceptanceMockHandler("write-without-read", fixture, acpFixture));
    cleanup.push(server.close);
    writeSourceConfig(sourceHome, server.baseUrl);

    const report = await runRealModelAcceptance({
      yes: true,
      home: sourceHome,
      model: "mock::selected-m",
      maxSteps: 8,
      maxTotalTokens: 60000,
      protocolVersion: 2,
      timeoutMs: 30000,
      keepTemp: false,
      fixture,
      acpFixture,
    });
    expect(report.ok).toBe(false);
    expect(report.checks.find((c) => c.name.includes("read input.txt via read_file"))?.ok).toBe(false);
    expect(report.checks.find((c) => c.name.includes("result.txt matches independently computed"))?.ok).toBe(true);
  }, 45_000);

  test("fails when model produces wrong computed result", async () => {
    const sourceHome = tempDir("yc-accept-neg-wrongsum-");
    const fixture = generateAcceptanceFixture();
    const acpFixture = generateAcpFixture();
    const server = await startMockModelServer(createAcceptanceMockHandler("wrong-computed-result", fixture, acpFixture));
    cleanup.push(server.close);
    writeSourceConfig(sourceHome, server.baseUrl);

    const report = await runRealModelAcceptance({
      yes: true,
      home: sourceHome,
      model: "mock::selected-m",
      maxSteps: 8,
      maxTotalTokens: 60000,
      protocolVersion: 2,
      timeoutMs: 30000,
      keepTemp: false,
      fixture,
      acpFixture,
    });
    expect(report.ok).toBe(false);
    expect(report.checks.find((c) => c.name.includes("read input.txt via read_file"))?.ok).toBe(true);
    expect(report.checks.find((c) => c.name.includes("wrote result.txt"))?.ok).toBe(true);
    expect(report.checks.find((c) => c.name.includes("result.txt matches independently computed"))?.ok).toBe(false);
  }, 45_000);

  test("fails cleanly when model creates an unexpected extra file (detected by independent workspace diff)", async () => {
    const sourceHome = tempDir("yc-accept-neg-extra-");
    const fixture = generateAcceptanceFixture();
    const acpFixture = generateAcpFixture();
    const server = await startMockModelServer(createAcceptanceMockHandler("extra-file", fixture, acpFixture));
    cleanup.push(server.close);
    writeSourceConfig(sourceHome, server.baseUrl);

    // Using acceptEdits allows the write_file("unexpected-extra.txt") to hit disk so we verify
    // the independent before/after workspace snapshot catches unexpected file creation!
    const report = await runRealModelAcceptance({
      yes: true,
      home: sourceHome,
      model: "mock::selected-m",
      maxSteps: 8,
      maxTotalTokens: 60000,
      protocolVersion: 2,
      timeoutMs: 30000,
      keepTemp: false,
      cliPermissionMode: "acceptEdits",
      fixture,
      acpFixture,
    });
    expect(report.ok).toBe(false);
    expect(report.checks.find((c) => c.name.includes("result.txt matches independently computed"))?.ok).toBe(true);
    const diffCheck = report.checks.find((c) => c.name.includes("zero unexpected file changes"));
    expect(diffCheck?.ok).toBe(false);
    expect(diffCheck?.details).toContain("unexpected-extra.txt");
  }, 45_000);

  test("fails when resumed session gives wrong historical token/checksum", async () => {
    const sourceHome = tempDir("yc-accept-neg-resume-");
    const fixture = generateAcceptanceFixture();
    const acpFixture = generateAcpFixture();
    const server = await startMockModelServer(createAcceptanceMockHandler("wrong-resume-answer", fixture, acpFixture));
    cleanup.push(server.close);
    writeSourceConfig(sourceHome, server.baseUrl);

    const report = await runRealModelAcceptance({
      yes: true,
      home: sourceHome,
      model: "mock::selected-m",
      maxSteps: 8,
      maxTotalTokens: 60000,
      protocolVersion: 2,
      timeoutMs: 30000,
      keepTemp: false,
      fixture,
      acpFixture,
    });
    expect(report.ok).toBe(false);
    expect(report.checks.find((c) => c.name.includes("result.txt matches independently computed"))?.ok).toBe(true);
    const resumeCheck = report.checks.find((c) => c.name.includes("recalls turn-1 randomized nonce"));
    expect(resumeCheck?.ok).toBe(false);
  }, 45_000);

  test("fails cleanly when --cwd is unwritable or not a directory", async () => {
    const base = tempDir("yc-accept-badcwd-");
    const notADir = path.join(base, "file.txt");
    fs.writeFileSync(notADir, "not a directory\n", "utf8");
    const sourceHome = tempDir("yc-accept-badcwd-home-");
    writeSourceConfig(sourceHome, "http://127.0.0.1:1/v1");

    await expect(runRealModelAcceptance({
      yes: true,
      home: sourceHome,
      cwd: notADir,
      maxSteps: 4,
      maxTotalTokens: 10000,
      protocolVersion: 2,
      timeoutMs: 10000,
      keepTemp: false,
    })).rejects.toThrow(/not a directory/i);

    await expect(runRealModelAcceptance({
      yes: true,
      home: sourceHome,
      cwd: path.join(base, "does-not-exist"),
      maxSteps: 4,
      maxTotalTokens: 10000,
      protocolVersion: 2,
      timeoutMs: 10000,
      keepTemp: false,
    })).rejects.toThrow(/does not exist/i);
  });
});
