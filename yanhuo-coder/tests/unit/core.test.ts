import { describe, expect, test } from "bun:test";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { AgentCore, type CoreProviderAdapter, type CoreToolExecutor, type ResolvedModel } from "../../packages/core/src/index";
import { SessionStore } from "../../packages/sessions/src/index";
import { findSafeCompactionCut, validateToolMessagePairing } from "../../packages/context/src/index";
import type { ConversationMessage, ModelStepResult, SessionRecord, ToolDefinition } from "../../packages/shared/src/index";

registerTempDirCleanup();

function tempDir(prefix: string): string {
  return makeTempDir(prefix);
}

const toolDef: ToolDefinition = {
  name: "write_file",
  description: "write",
  inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
  write: true,
};

function resolvedModel(): ResolvedModel {
  return {
    provider: { id: "mock", name: "Mock", protocol: "openai", baseUrl: "http://127.0.0.1", models: [{ id: "mock-model" }], defaultModel: "mock-model" },
    model: "mock-model",
    qualified: "mock::mock-model",
    contextWindow: 128000,
    meta: { id: "mock-model", contextWindow: 128000 },
    efforts: ["off", "medium"],
  };
}

function providerWithSteps(steps: Array<(messages: ConversationMessage[], step: number) => ModelStepResult>): CoreProviderAdapter {
  let index = 0;
  return {
    resolveModel: resolvedModel,
    async streamStep(options) {
      const step = index++;
      const result = steps[Math.min(step, steps.length - 1)]!(options.messages.slice(1), step);
      for await (const char of result.text ? [result.text] : []) options.onDelta?.({ textDelta: char });
      return result;
    },
  };
}

function toolExecutor(): CoreToolExecutor & { writes: Map<string, string> } {
  const writes = new Map<string, string>();
  return {
    writes,
    definitions: () => [toolDef],
    getDefinition: (name) => name === toolDef.name ? toolDef : undefined,
    async execute(_name, input) {
      writes.set(String(input.path), String(input.content));
      return { output: `wrote ${String(input.path)}` };
    },
  };
}

function createCore(store: SessionStore, providers: CoreProviderAdapter, tools: CoreToolExecutor): AgentCore {
  return new AgentCore({
    store,
    providers,
    tools,
    permissionFactory: () => ({ decide: async () => ({ allowed: true, scope: "once" }) }),
    autoCompact: false,
    modelInactivityTimeoutMs: 1000,
  });
}

describe("AgentCore", () => {
  test("runs model -> tool -> final answer and persists the session", async () => {
    const root = tempDir("yc-core-");
    const cwd = tempDir("yc-work-");
    const store = new SessionStore(path.join(root, "sessions"));
    const tools = toolExecutor();
    const providers = providerWithSteps([
      () => ({
        text: "",
        reasoning: "",
        usage: { inputTokens: 10, outputTokens: 5 },
        toolCalls: [{ id: "call-1", name: "write_file", argumentsJson: JSON.stringify({ path: "hello.txt", content: "hello" }) }],
      }),
      () => ({ text: "done", reasoning: "", usage: { inputTokens: 20, outputTokens: 3 }, toolCalls: [] }),
    ]);
    const core = createCore(store, providers, tools);
    const events: string[] = [];
    core.onEvent((event) => events.push(event.type));
    const session = core.createSession({ cwd });
    const result = await core.prompt(session.id, "create hello");
    expect(result.stopReason).toBe("end_turn");
    expect(result.text).toBe("done");
    expect(tools.writes.get("hello.txt")).toBe("hello");
    expect(events).toContain("tool.started");
    expect(events).toContain("tool.completed");
    expect(events).toContain("turn.completed");
    const loaded = core.loadSession(session.id);
    expect(loaded?.messages.some((message) => message.role === "tool" && message.toolCallId === "call-1")).toBe(true);
    expect(core.validateSessionIntegrity(session.id).ok).toBe(true);
    core.close();
  });

  test("passes read-only tool calls through the permission pipeline so sensitive reads can be denied", async () => {
    const root = tempDir("yc-core-read-perm-");
    const cwd = tempDir("yc-work-read-perm-");
    const store = new SessionStore(path.join(root, "sessions"));
    const readTool: ToolDefinition = {
      name: "read_file",
      description: "read",
      inputSchema: { type: "object", properties: { path: { type: "string" } } },
      readOnly: true,
    };
    const tools: CoreToolExecutor = {
      definitions: () => [readTool],
      getDefinition: (name) => name === "read_file" ? readTool : undefined,
      async execute() {
        return { output: "secret contents" };
      },
    };
    const providers = providerWithSteps([
      () => ({
        text: "",
        reasoning: "",
        usage: { inputTokens: 1, outputTokens: 1 },
        toolCalls: [{ id: "read-env", name: "read_file", argumentsJson: JSON.stringify({ path: ".env" }) }],
      }),
      () => ({ text: "cannot read secrets", reasoning: "", usage: { inputTokens: 1, outputTokens: 1 }, toolCalls: [] }),
    ]);
    const decisions: Array<{ action: string; path?: string }> = [];
    const core = new AgentCore({
      store,
      providers,
      tools,
      permissionFactory: () => ({
        decide: async (input) => {
          decisions.push({ action: input.action, ...(input.path ? { path: input.path } : {}) });
          return { allowed: false, scope: "rejected", reason: "sensitive file denied" };
        },
      }),
      autoCompact: false,
    });
    const session = core.createSession({ cwd });
    const result = await core.prompt(session.id, "read env");
    expect(result.stopReason).toBe("end_turn");
    expect(decisions).toEqual([{ action: "read", path: ".env" }]);
    const toolMessage = session.messages.find((message) => message.role === "tool" && message.toolCallId === "read-env");
    expect(toolMessage?.role === "tool" && toolMessage.isError).toBe(true);
    expect(toolMessage?.content).toContain("sensitive file denied");
    core.close();
  });

  test("stops repeated identical tool calls without breaking tool pairing", async () => {
    const root = tempDir("yc-core-loop-");
    const cwd = tempDir("yc-work-loop-");
    const store = new SessionStore(path.join(root, "sessions"));
    const tools = toolExecutor();
    const repeated = () => ({
      text: "",
      reasoning: "",
      usage: { inputTokens: 1, outputTokens: 1 },
      toolCalls: [{ id: `call-${Math.random()}`, name: "write_file", argumentsJson: JSON.stringify({ path: "a", content: "b" }) }],
    });
    const core = createCore(store, providerWithSteps([repeated]), tools);
    const session = core.createSession({ cwd });
    const result = await core.prompt(session.id, "loop");
    expect(result.stopReason).toBe("max_turn_requests");
    expect(core.validateSessionIntegrity(session.id).ok).toBe(true);
    expect(tools.writes.size).toBeLessThanOrEqual(2);
    core.close();
  });

  test("classifies task timeout as a failure rather than user cancellation", async () => {
    const root = tempDir("yc-core-timeout-");
    const cwd = tempDir("yc-work-timeout-");
    const store = new SessionStore(path.join(root, "sessions"));
    let providerCalls = 0;
    const providers: CoreProviderAdapter = {
      resolveModel: resolvedModel,
      streamStep: () => {
        providerCalls++;
        return new Promise<ModelStepResult>(() => undefined);
      },
    };
    const core = new AgentCore({
      store,
      providers,
      tools: toolExecutor(),
      permissionFactory: () => ({ decide: async () => ({ allowed: true, scope: "once" }) }),
      autoCompact: false,
      taskTimeoutMs: 20,
      modelInactivityTimeoutMs: 5000,
    });
    const session = core.createSession({ cwd });
    const result = await core.prompt(session.id, "wait");
    expect(result.stopReason).toBe("error");
    expect(result.error).toContain("task timed out");
    core.close();
  });

  test("refuses to send orphan tool results to a provider", async () => {
    const root = tempDir("yc-core-orphan-");
    const cwd = tempDir("yc-work-orphan-");
    const store = new SessionStore(path.join(root, "sessions"));
    let providerCalls = 0;
    const providers: CoreProviderAdapter = {
      resolveModel: resolvedModel,
      async streamStep() {
        providerCalls++;
        return { text: "unreachable", reasoning: "", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, toolCalls: [] };
      },
    };
    const core = createCore(store, providers, toolExecutor());
    const session = core.createSession({ cwd });
    store.appendMessage(session, { role: "tool", toolCallId: "orphan", name: "write_file", content: "stale" });
    const result = await core.prompt(session.id, "continue");
    expect(result.stopReason).toBe("error");
    expect(result.error).toContain("orphan tool result");
    expect(providerCalls).toBe(0);
    core.close();
  });

  test("a denied prompt still has a paired turn.started event", async () => {
    const root = tempDir("yc-core-hook-deny-");
    const cwd = tempDir("yc-work-hook-deny-");
    const store = new SessionStore(path.join(root, "sessions"));
    const core = new AgentCore({
      store,
      providers: {
        resolveModel: resolvedModel,
        streamStep: async () => ({ text: "unreachable", reasoning: "", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, toolCalls: [] }),
      },
      tools: toolExecutor(),
      permissionFactory: () => ({ decide: async () => ({ allowed: true, scope: "once" }) }),
      hooks: { run: async (event) => event === "UserPromptSubmit" ? { decision: "deny", reason: "blocked" } : undefined },
      autoCompact: false,
    });
    const session = core.createSession({ cwd });
    const result = await core.prompt(session.id, "do not run");
    expect(result.stopReason).toBe("error");
    const rawEvents = fs.readFileSync(path.join(root, "sessions", session.id, "events.jsonl"), "utf8")
      .trim().split(/\r?\n/).map((line) => JSON.parse(line) as { kind: string });
    expect(rawEvents.findIndex((event) => event.kind === "turn.started")).toBeGreaterThanOrEqual(0);
    expect(rawEvents.findIndex((event) => event.kind === "turn.started")).toBeLessThan(rawEvents.findIndex((event) => event.kind === "turn.completed"));
    core.close();
  });

  test("serializes manual compaction behind a running prompt", async () => {
    const root = tempDir("yc-core-compact-race-");
    const cwd = tempDir("yc-work-compact-race-");
    const store = new SessionStore(path.join(root, "sessions"));
    const callKinds: string[] = [];
    const providers: CoreProviderAdapter = {
      resolveModel: resolvedModel,
      async streamStep(options) {
        const lastContent = options.messages.at(-1)?.content ?? "";
        const last = typeof lastContent === "string" ? lastContent : "";
        const isSummary = last.includes("Summarize this coding conversation");
        callKinds.push(isSummary ? "summary" : "prompt");
        if (!isSummary) await new Promise((resolve) => setTimeout(resolve, 40));
        return {
          text: isSummary ? "summary of earlier work" : "prompt complete",
          reasoning: "",
          usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
          toolCalls: [],
        };
      },
    };
    const core = createCore(store, providers, toolExecutor());
    const session = core.createSession({ cwd });
    // The history must be large enough for compaction to be economically
    // profitable: compact() refuses conversations whose smallest possible
    // replacement cannot shrink the input, and a handful of one-line messages
    // is exactly that case. Long assistant outputs with short user lines keep
    // the deterministic digest small while removal of the aged outputs pays.
    for (let index = 0; index < 29; index++) {
      const content = index % 2 === 0
        ? `history ${index}`
        : `history ${index} ${"detailed migration implementation output with diagnostics ".repeat(8)}`;
      store.appendMessage(session, { role: index % 2 === 0 ? "user" : "assistant", content });
    }
    const prompt = core.prompt(session.id, "finish the current task");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const compacted = await core.compact(session.id);
    const result = await prompt;
    expect(result.stopReason).toBe("end_turn");
    expect(compacted).toBe(true);
    expect(callKinds.slice(0, 2)).toEqual(["prompt", "summary"]);
    core.close();
  });
});

describe("SessionStore recovery", () => {
  test("recovers an interrupted assistant tool call without re-executing it", () => {
    const root = tempDir("yc-store-");
    const cwd = tempDir("yc-work-store-");
    const store = new SessionStore(path.join(root, "sessions"));
    const session = store.create({ cwd, model: "mock::mock-model" });
    store.appendMessage(session, { role: "user", content: "task" });
    store.appendMessage(session, {
      role: "assistant",
      content: "",
      toolCalls: [{ id: "call-crash", name: "write_file", argumentsJson: JSON.stringify({ path: "x", content: "y" }) }],
    });
    store.recordState(session, "executing_tool", "turn-crash");
    store.releaseLock(session.id);
    const recovered = store.open(session.id, { cwd });
    expect(recovered?.status).toBe("interrupted");
    const toolMessages = recovered?.messages.filter((message) => message.role === "tool") ?? [];
    expect(toolMessages.length).toBe(1);
    expect(toolMessages[0]?.isError).toBe(true);
    expect(validateToolMessagePairing(recovered?.messages ?? []).ok).toBe(true);
  });

  test("read-only open, fork, and export do not inject recovery events into a live session", () => {
    const root = tempDir("yc-store-live-");
    const cwd = tempDir("yc-work-live-");
    const store = new SessionStore(path.join(root, "sessions"));
    const session = store.create({ cwd, model: "mock::mock-model" });
    store.appendMessage(session, { role: "user", content: "task" });
    store.appendMessage(session, {
      role: "assistant",
      content: "",
      toolCalls: [{ id: "live-call", name: "write_file", argumentsJson: JSON.stringify({ path: "x", content: "y" }) }],
    });
    store.recordState(session, "executing_tool", "turn-live");
    const eventsFile = path.join(root, "sessions", session.id, "events.jsonl");
    const before = fs.readFileSync(eventsFile, "utf8");
    expect(store.open(session.id, { lock: false })?.status).toBe("executing_tool");
    store.fork(session.id);
    store.export(session.id);
    expect(fs.readFileSync(eventsFile, "utf8")).toBe(before);
    store.closeAll();
  });

  test("ignores a torn final event line and rejects a second writer", () => {
    const root = tempDir("yc-store-torn-");
    const cwd = tempDir("yc-work-torn-");
    const store = new SessionStore(path.join(root, "sessions"));
    const session = store.create({ cwd, model: "mock::mock-model" });
    store.appendMessage(session, { role: "user", content: "durable prefix" });
    const eventsFile = path.join(root, "sessions", session.id, "events.jsonl");
    fs.appendFileSync(eventsFile, '{"seq":999,"sessionId":"partial"');
    const reopened = store.open(session.id, { lock: false, recover: false });
    expect(reopened?.messages.some((message) => message.content === "durable prefix")).toBe(true);

    store.acquireLock(session.id);
    const contender = new SessionStore(path.join(root, "sessions"));
    expect(() => contender.open(session.id)).toThrow("already open");
    store.closeAll();
  });

  test("rejects a writer lock held by another live process", async () => {
    const root = tempDir("yc-store-process-lock-");
    const cwd = tempDir("yc-work-process-lock-");
    const storeRoot = path.join(root, "sessions");
    const store = new SessionStore(storeRoot);
    const session = store.create({ cwd, model: "mock::mock-model" });
    const moduleUrl = pathToFileURL(path.resolve("packages/sessions/src/index.ts")).href;
    const holder = path.join(root, "lock-holder.ts");
    fs.writeFileSync(holder, `import { SessionStore } from ${JSON.stringify(moduleUrl)};\nconst store = new SessionStore(process.argv[2]!);\nstore.acquireLock(process.argv[3]!);\nconsole.log("ready");\nsetInterval(() => undefined, 1000);\n`);
    const child = spawn(process.execPath, [holder, storeRoot, session.id], { stdio: ["ignore", "pipe", "pipe"] });
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("lock holder did not start")), 2000);
        child.stdout.once("data", () => {
          clearTimeout(timer);
          resolve();
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`lock holder exited early with code ${code}`));
        });
      });
      const contender = new SessionStore(storeRoot);
      expect(() => contender.open(session.id)).toThrow("already open");
    } finally {
      child.kill();
    }
  });
});

describe("context compaction boundaries", () => {
  test("does not split assistant tool calls from their results", () => {
    const messages: ConversationMessage[] = [
      { role: "user", content: "goal" },
      { role: "assistant", content: "", toolCalls: [{ id: "a", name: "read_file", argumentsJson: "{}" }] },
      { role: "tool", toolCallId: "a", name: "read_file", content: "content" },
      { role: "assistant", content: "next" },
      { role: "user", content: "continue" },
      { role: "assistant", content: "recent" },
    ];
    expect(findSafeCompactionCut(messages, 2)).not.toBe(2);
    const cut = findSafeCompactionCut(messages, 2);
    expect(cut).toBeGreaterThanOrEqual(3);
  });
});
