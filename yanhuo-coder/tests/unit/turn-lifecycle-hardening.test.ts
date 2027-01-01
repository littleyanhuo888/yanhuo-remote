import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { AgentCore, type CoreProviderAdapter, type CoreToolExecutor, type ResolvedModel } from "../../packages/core/src/index";
import { SessionStore } from "../../packages/sessions/src/index";
import type { AgentEvent, ConversationMessage, ModelStepResult, ToolDefinition } from "../../packages/shared/src/index";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";

registerTempDirCleanup();

function tempDir(prefix: string): string {
  return makeTempDir(prefix);
}

const writeTool: ToolDefinition = {
  name: "write_file",
  description: "write",
  inputSchema: { type: "object", properties: { path: "string", content: "string" } },
  write: true,
};

function model(contextWindow = 128000): ResolvedModel {
  return {
    provider: { id: "mock", name: "Mock", protocol: "openai", baseUrl: "http://127.0.0.1", models: [{ id: "m" }], defaultModel: "m" },
    model: "m",
    qualified: "mock::m",
    contextWindow,
    meta: { id: "m", contextWindow },
    efforts: ["off", "medium"],
  };
}

function textResult(text: string, inputTokens = 1, outputTokens = 1): ModelStepResult {
  return { text, reasoning: "", usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens }, toolCalls: [] };
}

function toolCallResult(id: string, input: Record<string, unknown>): ModelStepResult {
  return {
    text: "",
    reasoning: "",
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    toolCalls: [{ id, name: "write_file", argumentsJson: JSON.stringify(input) }],
  };
}

function toolsWithDefinitions(execute: CoreToolExecutor["execute"]): CoreToolExecutor {
  return {
    definitions: () => [writeTool],
    getDefinition: (name) => name === writeTool.name ? writeTool : undefined,
    execute,
  };
}

function coreWith(store: SessionStore, providers: CoreProviderAdapter, tools: CoreToolExecutor, options: {
  toolTimeoutMs?: number;
  autoCompact?: boolean;
} = {}): AgentCore {
  return new AgentCore({
    store,
    providers,
    tools,
    permissionFactory: () => ({ decide: async () => ({ allowed: true, scope: "once" }) }),
    autoCompact: options.autoCompact ?? false,
    ...(options.toolTimeoutMs !== undefined ? { toolTimeoutMs: options.toolTimeoutMs } : {}),
    modelInactivityTimeoutMs: 1000,
  });
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

describe("fork boundary hardening (mid-turn fork safety)", () => {
  test("default fork during an active turn copies only up to the last fully-paired tool boundary", async () => {
    const root = tempDir("yc-fork-live-");
    const cwd = tempDir("yc-fork-live-work-");
    const store = new SessionStore(path.join(root, "sessions"));
    const toolStarted = deferred<void>();
    const toolGate = deferred<{ output: string }>();
    let callCount = 0;
    const providers: CoreProviderAdapter = {
      resolveModel: () => model(),
      async streamStep() {
        callCount += 1;
        // Turn 1 completes plainly; turn 2 issues a tool call whose executor hangs.
        if (callCount === 1) return textResult("first turn answer");
        return toolCallResult("call-live-1", { path: "live.txt", content: "data" });
      },
    };
    const core = coreWith(store, providers, toolsWithDefinitions(async () => {
      toolStarted.resolve();
      return toolGate.promise;
    }));
    const session = core.createSession({ cwd });
    await core.prompt(session.id, "first completed prompt");
    const completedLength = session.messages.length;
    expect(completedLength).toBe(2); // user + assistant of the finished turn

    const turn = core.prompt(session.id, "start the live turn");
    await toolStarted.promise.catch(() => undefined);
    // The turn is mid-flight: the journal tail is an open turn whose assistant
    // tool call has no durable result yet. A default fork must copy nothing of
    // it — not even the user prompt, which belongs to the still-open turn.
    const forked = core.forkSession(session.id);
    expect(forked.messages.length).toBe(completedLength);
    expect(forked.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(forked.messages[0]?.content).toBe("first completed prompt");
    expect(forked.messages.some((message) => typeof message.content === "string" && message.content.includes("start the live turn"))).toBe(false);
    // And the persisted copy must itself validate when reopened (lock-free: the
    // owning runtime still holds the live lock inside this test process).
    const reopened = new SessionStore(path.join(root, "sessions"));
    const reopenedFork = reopened.open(forked.id, { lock: false });
    expect(reopenedFork).not.toBeNull();
    expect(reopenedFork!.messages.length).toBe(completedLength);
    reopened.closeAll();
    // Let the original turn finish so closeAsync does not race the dangling tool.
    toolGate.resolve({ output: "done" });
    await turn.catch(() => undefined);
    await core.closeAsync();
  });

  test("default fork after a completed turn copies the full conversation", async () => {
    const root = tempDir("yc-fork-done-");
    const cwd = tempDir("yc-fork-done-work-");
    const store = new SessionStore(path.join(root, "sessions"));
    const providers: CoreProviderAdapter = {
      resolveModel: () => model(),
      async streamStep() {
        return textResult("finished answer");
      },
    };
    const core = coreWith(store, providers, toolsWithDefinitions(async () => ({ output: "ok" })));
    const session = core.createSession({ cwd });
    await core.prompt(session.id, "hello");
    const forked = core.forkSession(session.id);
    expect(forked.messages.length).toBe(session.messages.length);
    expect(forked.messages.length).toBeGreaterThanOrEqual(2);
    await core.closeAsync();
  });

  test("explicit invalid upToMessageId throws naming valid fork-point ids", async () => {
    const root = tempDir("yc-fork-invalid-");
    const cwd = tempDir("yc-fork-invalid-work-");
    const store = new SessionStore(path.join(root, "sessions"));
    const providers: CoreProviderAdapter = {
      resolveModel: () => model(),
      async streamStep() {
        return textResult("answer");
      },
    };
    const core = coreWith(store, providers, toolsWithDefinitions(async () => ({ output: "ok" })));
    const session = core.createSession({ cwd });
    const result = await core.prompt(session.id, "hello");
    let thrown: Error | null = null;
    try {
      core.forkSession(session.id, { upToMessageId: "msg_nonexistent" });
    } catch (error) {
      thrown = error as Error;
    }
    expect(thrown).not.toBeNull();
    expect(thrown!.message).toMatch(/message not found or incomplete for fork/);
    // The error must help AIR clients recover by naming a valid fork point.
    expect(thrown!.message).toContain(result.messageId);
    await core.closeAsync();
  });
});

describe("rewind active-turn guard", () => {
  test("rewindToCheckpoint throws while a turn is active and succeeds after the turn settles", async () => {
    const root = tempDir("yc-rewind-guard-");
    const cwd = tempDir("yc-rewind-guard-work-");
    const store = new SessionStore(path.join(root, "sessions"));
    let step = 0;
    const toolStarted = deferred<void>();
    const toolGate = deferred<{ output: string }>();
    const providers: CoreProviderAdapter = {
      resolveModel: () => model(),
      async streamStep() {
        step += 1;
        if (step === 1) return toolCallResult("call-rw-1", { path: "guarded.txt", content: "written" });
        return textResult("done");
      },
    };
    const core = coreWith(store, providers, toolsWithDefinitions(async (name, input) => {
      fs.writeFileSync(path.join(cwd, String(input.path)), String(input.content), "utf8");
      toolStarted.resolve();
      return toolGate.promise;
    }));
    const session = core.createSession({ cwd });
    // Complete a first turn so a checkpoint exists to rewind to.
    step = 1; // next streamStep returns text directly
    const firstTurn = await core.prompt(session.id, "first turn");
    expect(firstTurn.stopReason).toBe("end_turn");
    const firstTurnId = core.listCheckpoints(session.id)[0]?.turnId;
    expect(typeof firstTurnId).toBe("string");

    // Start a second turn whose tool blocks; while it is active, rewind must refuse.
    step = 0; // back to tool-call behavior
    const second = core.prompt(session.id, "second turn");
    await toolStarted.promise;
    expect(() => core.rewindToCheckpoint(session.id, firstTurnId!)).toThrow(/cannot rewind/i);
    toolGate.resolve({ output: "ok" });
    await second.catch(() => undefined);

    // After the turn settles the guard lifts and a dry-run rewind is legal again.
    if (typeof firstTurnId !== "string") throw new Error("first turn checkpoint missing");
    const dry = core.rewindToCheckpoint(session.id, firstTurnId, { dryRun: true });
    expect(dry.turnId).toBe(firstTurnId);
    expect(dry.status).toBe("planned");
    await core.closeAsync();
  });
});

describe("ephemeral task-state merge", () => {
  test("task state merges into the trailing user message at step 0 and never persists into session messages", async () => {
    const root = tempDir("yc-taskstate-");
    const cwd = tempDir("yc-taskstate-work-");
    const store = new SessionStore(path.join(root, "sessions"));
    const captured: ConversationMessage[][] = [];
    let step = 0;
    const providers: CoreProviderAdapter = {
      resolveModel: () => model(),
      async streamStep(options) {
        captured.push(options.messages.map((message) => ({ ...message })));
        step += 1;
        if (step === 1) return toolCallResult("call-ts-1", { path: "x.txt", content: "y" });
        return textResult("final answer");
      },
    };
    const core = coreWith(store, providers, toolsWithDefinitions(async () => ({ output: "ok" })));
    const session = core.createSession({ cwd });
    session.todos = [{ content: "write the thing", status: "in_progress" }];
    store.updateSession(session, { todos: session.todos });
    const result = await core.prompt(session.id, "please write x.txt");
    expect(result.stopReason).toBe("end_turn");
    expect(captured.length).toBeGreaterThanOrEqual(2);

    // Step 0: the wire tail must be a single user message merging prompt + task
    // state — original content first, marker intact and trailing — with no
    // consecutive user,user pair anywhere in the request.
    const step0 = captured[0]!;
    for (let index = 1; index < step0.length; index += 1) {
      expect(!(step0[index - 1]!.role === "user" && step0[index]!.role === "user")).toBe(true);
    }
    const tail0 = step0[step0.length - 1]!;
    expect(tail0.role).toBe("user");
    expect(typeof tail0.content).toBe("string");
    expect((tail0.content as string).startsWith("please write x.txt")).toBe(true);
    const markerIndex = (tail0.content as string).indexOf("[Yanhuo task state");
    expect(markerIndex).toBeGreaterThan("please write x.txt".length);
    // The marker is trailing: nothing but the task-state block follows it.
    expect((tail0.content as string).indexOf("write the thing")).toBeGreaterThan(markerIndex);

    // Step 1: the conversation tail is a tool result, so the ephemeral state is
    // a separate trailing user message marked ephemeral — still no user,user pair.
    const step1 = captured[1]!;
    for (let index = 1; index < step1.length; index += 1) {
      expect(!(step1[index - 1]!.role === "user" && step1[index]!.role === "user")).toBe(true);
    }
    const tail1 = step1[step1.length - 1]!;
    expect(tail1.role).toBe("user");
    expect((tail1.content as string).startsWith("[Yanhuo task state")).toBe(true);
    expect(step1[step1.length - 2]!.role).toBe("tool");

    // The ephemeral state is a request-time view only: nothing in the durable
    // session or journal may contain the marker.
    for (const message of session.messages) {
      if (typeof message.content === "string") expect(message.content.includes("[Yanhuo task state")).toBe(false);
    }
    const journal = fs.readFileSync(path.join(root, "sessions", session.id, "events.jsonl"), "utf8");
    expect(journal.includes("[Yanhuo task state")).toBe(false);
    await core.closeAsync();
  });
});

describe("post-cancel detached tool execution diagnostics", () => {
  test("a non-cooperative tool settling after cancel emits tool.post_cancel_completion", async () => {
    const root = tempDir("yc-postcancel-");
    const cwd = tempDir("yc-postcancel-work-");
    const store = new SessionStore(path.join(root, "sessions"));
    const events: AgentEvent[] = [];
    const toolStarted = deferred<void>();
    const providers: CoreProviderAdapter = {
      resolveModel: () => model(),
      async streamStep() {
        return toolCallResult("call-pc-1", { path: "late.txt", content: "late write" });
      },
    };
    // The executor deliberately ignores the abort signal: it resolves well after
    // the cancellation grace window and performs a side effect, simulating a
    // non-cooperative shell/write tool.
    const core = coreWith(store, providers, toolsWithDefinitions(async (_name, input) => {
      toolStarted.resolve();
      await new Promise((resolve) => setTimeout(resolve, 150));
      fs.writeFileSync(path.join(cwd, String(input.path)), String(input.content), "utf8");
      return { output: "late output" };
    }));
    core.onEvent((event) => events.push(event));
    const session = core.createSession({ cwd });
    const turn = core.prompt(session.id, "run the slow tool");
    await toolStarted.promise;
    core.cancel(session.id);
    const result = await turn;
    expect(result.stopReason).toBe("cancelled");
    await waitFor(() => events.some((event) => (event as { type?: string }).type === "tool.post_cancel_completion"), "post-cancel diagnostic event");
    const diagnostic = events.find((event) => (event as { type?: string }).type === "tool.post_cancel_completion") as unknown as {
      toolCallId?: string;
      outcome?: string;
      name?: string;
    };
    expect(diagnostic.toolCallId).toBe("call-pc-1");
    expect(diagnostic.outcome).toBe("resolved");
    expect(diagnostic.name).toBe("write_file");
    await core.closeAsync();
  });

  test("a cooperative tool produces no post-cancel diagnostic", async () => {
    const root = tempDir("yc-postcancel-coop-");
    const cwd = tempDir("yc-postcancel-coop-work-");
    const store = new SessionStore(path.join(root, "sessions"));
    const events: AgentEvent[] = [];
    const toolStarted = deferred<void>();
    const providers: CoreProviderAdapter = {
      resolveModel: () => model(),
      async streamStep() {
        return toolCallResult("call-coop-1", { path: "coop.txt", content: "x" });
      },
    };
    const core = coreWith(store, providers, toolsWithDefinitions(async (_name, _input, context) => {
      toolStarted.resolve();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve({ output: "done" }), 5000);
        context.signal.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(context.signal.reason);
        }, { once: true });
      });
    }));
    core.onEvent((event) => events.push(event));
    const session = core.createSession({ cwd });
    const turn = core.prompt(session.id, "run the cooperative tool");
    await toolStarted.promise;
    core.cancel(session.id);
    const result = await turn;
    expect(result.stopReason).toBe("cancelled");
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(events.some((event) => (event as { type?: string }).type === "tool.post_cancel_completion")).toBe(false);
    await core.closeAsync();
  });
});

describe("core idempotency dedupe", () => {
  test("concurrent same-key prompts execute once: the retry attaches in-flight and is marked deduplicated", async () => {
    const root = tempDir("yc-idem-inflight-");
    const cwd = tempDir("yc-idem-inflight-work-");
    const store = new SessionStore(path.join(root, "sessions"));
    let providerCalls = 0;
    const gate = deferred<void>();
    const providers: CoreProviderAdapter = {
      resolveModel: () => model(),
      async streamStep() {
        providerCalls += 1;
        await gate.promise;
        return textResult("the single answer");
      },
    };
    const core = coreWith(store, providers, toolsWithDefinitions(async () => ({ output: "ok" })));
    const session = core.createSession({ cwd });
    const first = core.prompt(session.id, "the logical prompt", { idempotencyKey: "key-inflight" });
    const second = core.prompt(session.id, "the logical prompt", { idempotencyKey: "key-inflight" });
    await waitFor(() => providerCalls === 1, "first provider call");
    gate.resolve();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult.stopReason).toBe("end_turn");
    expect(secondResult.stopReason).toBe("end_turn");
    expect(secondResult.text).toBe("the single answer");
    expect((secondResult as { deduplicated?: boolean }).deduplicated).toBe(true);
    expect((firstResult as { deduplicated?: boolean }).deduplicated).not.toBe(true);
    // Exactly one execution happened: one provider round, one journaled turn, one
    // user message — the retry never duplicated the prompt or the side effects.
    expect(providerCalls).toBe(1);
    const journal = fs.readFileSync(path.join(root, "sessions", session.id, "events.jsonl"), "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line) as { kind: string; data: Record<string, unknown> });
    expect(journal.filter((event) => event.kind === "turn.started").length).toBe(1);
    expect(journal.filter((event) => event.kind === "turn.completed").length).toBe(1);
    expect(session.messages.filter((message) => message.role === "user").length).toBe(1);
    await core.closeAsync();
  });

  test("post-completion same-key prompt resolves from the journal without re-executing", async () => {
    const root = tempDir("yc-idem-journal-");
    const cwd = tempDir("yc-idem-journal-work-");
    const store = new SessionStore(path.join(root, "sessions"));
    let providerCalls = 0;
    const providers: CoreProviderAdapter = {
      resolveModel: () => model(),
      async streamStep() {
        providerCalls += 1;
        return textResult("durable answer", 11, 7);
      },
    };
    const core = coreWith(store, providers, toolsWithDefinitions(async () => ({ output: "ok" })));
    const session = core.createSession({ cwd });
    const first = await core.prompt(session.id, "original prompt", { idempotencyKey: "key-complete" });
    expect(first.stopReason).toBe("end_turn");
    expect(providerCalls).toBe(1);
    const usersBefore = session.messages.filter((message) => message.role === "user").length;

    const retry = await core.prompt(session.id, "original prompt", { idempotencyKey: "key-complete" });
    expect((retry as { deduplicated?: boolean }).deduplicated).toBe(true);
    expect(retry.stopReason).toBe("end_turn");
    expect(retry.text).toBe("durable answer");
    expect(retry.usage.inputTokens).toBe(11);
    expect(retry.usage.outputTokens).toBe(7);
    const journaledTurnId = fs.readFileSync(path.join(root, "sessions", session.id, "events.jsonl"), "utf8").trim().split(/\r?\n/)
      .map((line) => JSON.parse(line) as { kind: string; data: Record<string, unknown> })
      .find((event) => event.kind === "turn.started")?.data.turnId as string | undefined;
    expect(typeof journaledTurnId).toBe("string");
    expect((retry as { turnId?: string }).turnId).toBe(journaledTurnId as string);
    expect(retry.messageId).toBe(first.messageId);
    // Nothing re-executed: no new provider round, no duplicated user message.
    expect(providerCalls).toBe(1);
    expect(session.messages.filter((message) => message.role === "user").length).toBe(usersBefore);
    const journal = fs.readFileSync(path.join(root, "sessions", session.id, "events.jsonl"), "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line) as { kind: string });
    expect(journal.filter((event) => event.kind === "turn.started").length).toBe(1);
    await core.closeAsync();
  });

  test("keyless prompts are never deduplicated", async () => {
    const root = tempDir("yc-idem-keyless-");
    const cwd = tempDir("yc-idem-keyless-work-");
    const store = new SessionStore(path.join(root, "sessions"));
    let providerCalls = 0;
    const providers: CoreProviderAdapter = {
      resolveModel: () => model(),
      async streamStep() {
        providerCalls += 1;
        return textResult(`answer ${providerCalls}`);
      },
    };
    const core = coreWith(store, providers, toolsWithDefinitions(async () => ({ output: "ok" })));
    const session = core.createSession({ cwd });
    const first = await core.prompt(session.id, "same text");
    const second = await core.prompt(session.id, "same text");
    expect((first as { deduplicated?: boolean }).deduplicated).not.toBe(true);
    expect((second as { deduplicated?: boolean }).deduplicated).not.toBe(true);
    expect(providerCalls).toBe(2);
    expect(session.messages.filter((message) => message.role === "user").length).toBe(2);
    await core.closeAsync();
  });

  test("a retry of an interrupted keyed turn returns a loud non-execution error instead of duplicating side effects", async () => {
    const root = tempDir("yc-idem-interrupted-");
    const cwd = tempDir("yc-idem-interrupted-work-");
    const store = new SessionStore(path.join(root, "sessions"));
    let providerCalls = 0;
    const providers: CoreProviderAdapter = {
      resolveModel: () => model(),
      async streamStep() {
        providerCalls += 1;
        return textResult("should never run");
      },
    };
    const core = coreWith(store, providers, toolsWithDefinitions(async () => ({ output: "ok" })));
    const session = core.createSession({ cwd });
    // Simulate the crash window: a turn consumed the key but never journaled a
    // terminal event. The durable journal scan must classify this as interrupted.
    store.append(session.id, "turn.started", { turnId: "turn-crashed", prompt: "crashed prompt", idempotencyKey: "key-interrupted" });
    const retry = await core.prompt(session.id, "crashed prompt", { idempotencyKey: "key-interrupted" });
    expect((retry as { deduplicated?: boolean }).deduplicated).toBe(true);
    expect(retry.stopReason).toBe("error");
    expect(retry.error).toMatch(/interrupted/i);
    expect(retry.error).toMatch(/key-interrupted/);
    expect((retry as { turnId?: string }).turnId).toBe("turn-crashed");
    expect(providerCalls).toBe(0);
    expect(session.messages.filter((message) => message.role === "user").length).toBe(0);
    await core.closeAsync();
  });
});
