import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  AgentCore,
  type CoreProviderAdapter,
  type CoreToolExecutor,
  type ResolvedModel,
} from "../../packages/core/src/index";
import { SessionStore } from "../../packages/sessions/src/index";
import type { AgentEvent, ConversationMessage, ModelStepResult, ToolDefinition } from "../../packages/shared/src/index";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";

registerTempDirCleanup();

function tempDir(prefix: string): string {
  return makeTempDir(prefix);
}

const writeTool: ToolDefinition = {
  name: "write_file",
  description: "write a workspace file",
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

function immediateFinal(text = "done"): ModelStepResult {
  return { text, reasoning: "", usage: { inputTokens: 4, outputTokens: 2 }, toolCalls: [] };
}

function writeCall(id: string, file: string, content: string): ModelStepResult {
  return {
    text: "",
    reasoning: "",
    usage: { inputTokens: 4, outputTokens: 2 },
    toolCalls: [{ id, name: "write_file", argumentsJson: JSON.stringify({ path: file, content }) }],
  };
}

function deferred(): { promise: Promise<void>; release: () => void; resolved: () => boolean } {
  let release!: () => void;
  let done = false;
  const promise = new Promise<void>((resolve) => {
    release = () => {
      done = true;
      resolve();
    };
  });
  return { promise, release, resolved: () => done };
}

function memoryWriteExecutor(execute?: (input: Record<string, unknown>) => Promise<void>): CoreToolExecutor {
  return {
    definitions: () => [writeTool],
    getDefinition: (name) => name === "write_file" ? writeTool : undefined,
    async execute(_name, input) {
      await execute?.(input);
      return { output: `wrote ${String(input.path)}` };
    },
  };
}

function allowCore(store: SessionStore, providers: CoreProviderAdapter, tools: CoreToolExecutor, options: { checkpointFailurePolicy?: "best_effort" | "fail_turn" } = {}): AgentCore {
  return new AgentCore({
    store,
    providers,
    tools,
    permissionFactory: () => ({ decide: async () => ({ allowed: true, scope: "once" }) }),
    autoCompact: false,
    modelInactivityTimeoutMs: 1000,
    ...(options.checkpointFailurePolicy ? { checkpointFailurePolicy: options.checkpointFailurePolicy } : {}),
  });
}

function journalRows(root: string, sessionId: string): Array<{ kind: string; seq: number; data: Record<string, unknown> }> {
  const file = path.join(root, "sessions", sessionId, "events.jsonl");
  return fs.readFileSync(file, "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line) as { kind: string; seq: number; data: Record<string, unknown> });
}

describe("AgentCore mid-turn steering", () => {
  test("injects steering at the next model step after a running tool batch and journals turn.steered exactly once", async () => {
    const root = tempDir("yc-steer-core-");
    const cwd = tempDir("yc-steer-work-");
    const store = new SessionStore(path.join(root, "sessions"));
    const toolGate = deferred();
    const toolStarted = deferred();
    const modelMessages: ConversationMessage[][] = [];
    let step = 0;
    const providers: CoreProviderAdapter = {
      resolveModel: resolvedModel,
      async streamStep(options) {
        modelMessages.push(options.messages.map((message) => JSON.parse(JSON.stringify(message)) as ConversationMessage));
        const current = step++;
        if (current === 0) return writeCall("call-write", "out.txt", "content");
        return immediateFinal("steered done");
      },
    };
    const tools = memoryWriteExecutor(async () => {
      toolStarted.release();
      await toolGate.promise;
    });
    const core = allowCore(store, providers, tools);
    const events: AgentEvent[] = [];
    core.onEvent((event) => events.push(event));
    const session = core.createSession({ cwd });

    const prompt = core.prompt(session.id, "write the file");
    await toolStarted.promise;
    const activeTurnId = core.activeTurnId(session.id);
    expect(activeTurnId).toBeTruthy();
    const accepted = core.steer(session.id, "please use uppercase content", { expectedTurnId: activeTurnId! });
    expect(accepted.status).toBe("queued");
    expect(accepted.activeTurnId).toBe(activeTurnId!);
    expect(accepted.queueLength).toBe(1);
    const secondAccepted = core.steer(session.id, "also keep it short", { expectedTurnId: activeTurnId! });
    expect(secondAccepted.status).toBe("queued");
    expect(secondAccepted.queueLength).toBe(2);
    toolGate.release();

    const result = await prompt;
    expect(result.stopReason).toBe("end_turn");
    expect(modelMessages.length).toBe(2);
    const steeringMessage = modelMessages[1]?.find((message) => message.role === "user" && typeof message.content === "string" && message.content.startsWith("please use uppercase content"));
    expect(steeringMessage?.role).toBe("user");
    expect(steeringMessage?.metadata).toMatchObject({ steering: true, turnId: activeTurnId, injectionId: accepted.injectionId });
    // The last injected steering message is the conversation tail at this step, so
    // the ephemeral task state merges into it: the steering text stays a verbatim
    // prefix with the runtime state trailing behind the separator.
    const injectedTexts = modelMessages[1]?.filter((message) => message.metadata?.steering === true).map((message) => String(message.content).split("\n\n[Yanhuo task state")[0]) ?? [];
    expect(injectedTexts).toEqual(["please use uppercase content", "also keep it short"]);
    expect(events.filter((event) => (event as { type: string }).type === "turn.steered")).toHaveLength(2);

    const rows = journalRows(root, session.id);
    const steeredRows = rows.filter((row) => row.kind === "turn.steered");
    expect(steeredRows).toHaveLength(2);
    expect(steeredRows.map((row) => row.data.text)).toEqual(["please use uppercase content", "also keep it short"]);
    expect(steeredRows[0]?.data).toMatchObject({ turnId: activeTurnId, injectionId: accepted.injectionId, step: 1 });
    expect(steeredRows[1]?.data).toMatchObject({ turnId: activeTurnId, injectionId: secondAccepted.injectionId, step: 1 });
    const steeredSeq = steeredRows[0]!.seq;
    const steeringUserSeq = rows.find((row) => row.kind === "message.user" && JSON.stringify(row.data).includes(accepted.injectionId))?.seq;
    expect(steeringUserSeq).toBeGreaterThan(steeredSeq);
    core.close();
  });

  test("does not interrupt or deadlock a pending permission prompt before injection", async () => {
    const root = tempDir("yc-steer-perm-core-");
    const cwd = tempDir("yc-steer-perm-work-");
    const store = new SessionStore(path.join(root, "sessions"));
    const permissionSeen = deferred();
    const permissionGate = deferred();
    const modelMessages: ConversationMessage[][] = [];
    let step = 0;
    const providers: CoreProviderAdapter = {
      resolveModel: resolvedModel,
      async streamStep(options) {
        modelMessages.push(options.messages.map((message) => JSON.parse(JSON.stringify(message)) as ConversationMessage));
        if (step++ === 0) return writeCall("call-permission", "approved.txt", "ok");
        return immediateFinal("permission flow complete");
      },
    };
    const core = new AgentCore({
      store,
      providers,
      tools: memoryWriteExecutor(),
      permissionFactory: () => ({
        decide: async () => {
          permissionSeen.release();
          await permissionGate.promise;
          return { allowed: true, scope: "once" };
        },
      }),
      autoCompact: false,
      modelInactivityTimeoutMs: 1000,
    });
    const events: AgentEvent[] = [];
    core.onEvent((event) => events.push(event));
    const session = core.createSession({ cwd });
    const prompt = core.prompt(session.id, "write after approval");

    await permissionSeen.promise;
    const accepted = core.steer(session.id, "keep the write minimal");
    expect(accepted.status).toBe("queued");
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(events.filter((event) => (event as { type: string }).type === "turn.steered")).toHaveLength(0);
    expect(step).toBe(1);
    permissionGate.release();

    const result = await prompt;
    expect(result.stopReason).toBe("end_turn");
    expect(events.filter((event) => (event as { type: string }).type === "turn.steered")).toHaveLength(1);
    // The ephemeral task state merges into the trailing user message (here the
    // steering injection), so the wire content carries the steering text as a
    // prefix with the runtime state trailing behind the separator.
    expect(modelMessages[1]?.some((message) => message.role === "user" && typeof message.content === "string" && message.content.startsWith("keep the write minimal"))).toBe(true);
    core.close();
  });

  test("cancellation does not drop an uninjected steering item; it is injected once into the next turn", async () => {
    const root = tempDir("yc-steer-cancel-core-");
    const cwd = tempDir("yc-steer-cancel-work-");
    const store = new SessionStore(path.join(root, "sessions"));
    const toolStarted = deferred();
    const toolGate = deferred();
    const modelMessages: ConversationMessage[][] = [];
    let step = 0;
    const providers: CoreProviderAdapter = {
      resolveModel: resolvedModel,
      async streamStep(options) {
        modelMessages.push(options.messages.map((message) => JSON.parse(JSON.stringify(message)) as ConversationMessage));
        if (step++ === 0) return writeCall("call-cancelled-write", "cancelled.txt", "content");
        return immediateFinal("next turn done");
      },
    };
    const tools = memoryWriteExecutor(async () => {
      toolStarted.release();
      await toolGate.promise;
    });
    const core = allowCore(store, providers, tools);
    const session = core.createSession({ cwd });
    const first = core.prompt(session.id, "start cancellable work");
    await toolStarted.promise;
    const accepted = core.steer(session.id, "steering must survive cancellation");
    expect(accepted.status).toBe("queued");
    expect(core.cancel(session.id)).toBe(true);
    toolGate.release();
    const cancelled = await first;
    expect(cancelled.stopReason).toBe("cancelled");
    expect(core.queuedSteering(session.id)).toHaveLength(1);

    const second = await core.prompt(session.id, "continue");
    expect(second.stopReason).toBe("end_turn");
    const steeringMessages = modelMessages[1]?.filter((message) => message.role === "user" && typeof message.content === "string" && message.content.startsWith("steering must survive cancellation")) ?? [];
    expect(steeringMessages).toHaveLength(1);
    expect(steeringMessages[0]?.metadata).toMatchObject({ steering: true, injectionId: accepted.injectionId });
    const rows = journalRows(root, session.id);
    expect(rows.filter((row) => row.kind === "turn.steered")).toHaveLength(1);
    expect(rows.find((row) => row.kind === "turn.steered")?.data.turnId).not.toBe(accepted.activeTurnId);
    core.close();
  });

  test("returns queued_for_next_turn without dropping steering when no turn is active", async () => {
    const root = tempDir("yc-steer-next-core-");
    const cwd = tempDir("yc-steer-next-work-");
    const store = new SessionStore(path.join(root, "sessions"));
    const modelMessages: ConversationMessage[][] = [];
    const providers: CoreProviderAdapter = {
      resolveModel: resolvedModel,
      async streamStep(options) {
        modelMessages.push(options.messages.map((message) => JSON.parse(JSON.stringify(message)) as ConversationMessage));
        return immediateFinal("next turn complete");
      },
    };
    const core = allowCore(store, providers, memoryWriteExecutor());
    const session = core.createSession({ cwd });
    const accepted = core.steer(session.id, "remember this constraint");
    expect(accepted.status).toBe("queued_for_next_turn");

    const result = await core.prompt(session.id, "start work");
    expect(result.stopReason).toBe("end_turn");
    const steeringMessage = modelMessages[0]?.find((message) => message.role === "user" && typeof message.content === "string" && message.content.startsWith("remember this constraint"));
    expect(steeringMessage?.metadata).toMatchObject({ steering: true, injectionId: accepted.injectionId });
    const rows = journalRows(root, session.id);
    expect(rows.filter((row) => row.kind === "turn.steered")).toHaveLength(1);
    expect(rows.find((row) => row.kind === "turn.steered")?.data.step).toBe(0);
    core.close();
  });

  test("a journaling failure during injection keeps steering queued instead of silently dropping it", async () => {
    const root = tempDir("yc-steer-writefail-core-");
    const cwd = tempDir("yc-steer-writefail-work-");
    const store = new SessionStore(path.join(root, "sessions"));
    const providers: CoreProviderAdapter = {
      resolveModel: resolvedModel,
      async streamStep() {
        return immediateFinal("eventually steered");
      },
    };
    const core = allowCore(store, providers, memoryWriteExecutor());
    const session = core.createSession({ cwd });
    const accepted = core.steer(session.id, "do not lose this instruction");
    expect(accepted.status).toBe("queued_for_next_turn");

    const originalAppend = store.append.bind(store);
    let failInjection = true;
    store.append = ((sessionId, kind, data) => {
      if (failInjection && kind === "turn.steered") throw new Error("injected steering journal failure");
      return originalAppend(sessionId, kind, data);
    }) as SessionStore["append"];
    const failedTurn = await core.prompt(session.id, "first turn");
    expect(failedTurn.stopReason).toBe("error");
    expect(core.queuedSteering(session.id).map((entry) => entry.injectionId)).toEqual([accepted.injectionId]);

    failInjection = false;
    const recoveredTurn = await core.prompt(session.id, "second turn");
    expect(recoveredTurn.stopReason).toBe("end_turn");
    expect(core.queuedSteering(session.id)).toHaveLength(0);
    const rows = journalRows(root, session.id);
    expect(rows.filter((row) => row.kind === "turn.steered" && row.data.injectionId === accepted.injectionId)).toHaveLength(1);
    expect(rows.some((row) => row.kind === "message.user" && JSON.stringify(row.data).includes(accepted.injectionId))).toBe(true);
    store.append = originalAppend;
    core.close();
  });

  test("returns stale_turn for a mismatched expectedTurnId without queueing", async () => {
    const root = tempDir("yc-steer-stale-core-");
    const cwd = tempDir("yc-steer-stale-work-");
    const store = new SessionStore(path.join(root, "sessions"));
    const modelGate = deferred();
    const providers: CoreProviderAdapter = {
      resolveModel: resolvedModel,
      async streamStep() {
        await modelGate.promise;
        return immediateFinal("released");
      },
    };
    const core = allowCore(store, providers, memoryWriteExecutor());
    const session = core.createSession({ cwd });
    const prompt = core.prompt(session.id, "wait");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const activeTurnId = core.activeTurnId(session.id);
    expect(activeTurnId).toBeTruthy();

    const stale = core.steer(session.id, "too late", { expectedTurnId: "turn-not-current" });
    expect(stale.status).toBe("stale_turn");
    expect(stale.queueLength).toBe(0);
    expect(core.queuedSteering(session.id)).toHaveLength(0);
    modelGate.release();
    expect((await prompt).stopReason).toBe("end_turn");
    expect(journalRows(root, session.id).some((row) => row.kind === "turn.steered")).toBe(false);
    core.close();
  });

  test("passes idempotencyKey through to durable turn.started data and dedupes repeats in core", async () => {
    const root = tempDir("yc-idem-core-");
    const cwd = tempDir("yc-idem-work-");
    const store = new SessionStore(path.join(root, "sessions"));
    const providers: CoreProviderAdapter = {
      resolveModel: resolvedModel,
      async streamStep() {
        return immediateFinal("done");
      },
    };
    const core = allowCore(store, providers, memoryWriteExecutor());
    const session = core.createSession({ cwd });
    await core.prompt(session.id, "first", { idempotencyKey: "client-key-1" });
    // Core owns the durable dedupe guarantee so that direct embedders share it
    // with the daemon transport: a repeated key never produces a second turn.
    const retry = await core.prompt(session.id, "second", { idempotencyKey: "client-key-1" });
    expect((retry as { deduplicated?: boolean }).deduplicated).toBe(true);
    const starts = journalRows(root, session.id).filter((row) => row.kind === "turn.started");
    expect(starts).toHaveLength(1);
    expect(starts.every((row) => row.data.idempotencyKey === "client-key-1")).toBe(true);
    core.close();
  });

  test("a pre-aborted prompt is not accepted and does not write orphan turn terminal events", async () => {
    const root = tempDir("yc-preabort-core-");
    const cwd = tempDir("yc-preabort-work-");
    const store = new SessionStore(path.join(root, "sessions"));
    let modelCalls = 0;
    const providers: CoreProviderAdapter = {
      resolveModel: resolvedModel,
      async streamStep() {
        modelCalls++;
        return immediateFinal("must not run");
      },
    };
    const core = allowCore(store, providers, memoryWriteExecutor());
    const session = core.createSession({ cwd });
    const controller = new AbortController();
    controller.abort(new Error("cancelled before submission"));
    const failure = await core.prompt(session.id, "never start", { signal: controller.signal, idempotencyKey: "preaborted-key" }).then(
      () => null,
      (error) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect(modelCalls).toBe(0);
    const rows = journalRows(root, session.id);
    expect(rows.some((row) => row.kind === "turn.started")).toBe(false);
    expect(rows.some((row) => row.kind === "turn.completed")).toBe(false);
    expect(store.findTurnByIdempotencyKey(session.id, "preaborted-key")).toBeNull();
    core.close();
  });
});

describe("AgentCore checkpoint integration", () => {
  function fileWriteCore(root: string, cwd: string, providers: CoreProviderAdapter, options: { checkpointFailurePolicy?: "best_effort" | "fail_turn" } = {}): { core: AgentCore; store: SessionStore } {
    const store = new SessionStore(path.join(root, "sessions"));
    const tools: CoreToolExecutor = {
      definitions: () => [writeTool],
      getDefinition: (name) => name === "write_file" ? writeTool : undefined,
      async execute(_name, input) {
        const target = path.join(cwd, String(input.path));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, String(input.content), "utf8");
        return { output: `wrote ${String(input.path)}` };
      },
    };
    return { core: allowCore(store, providers, tools, options), store };
  }

  test("captures turn baseline/final diff and exposes list/diff/rewind through core", async () => {
    const root = tempDir("yc-core-cp-");
    const cwd = tempDir("yc-core-cp-work-");
    fs.writeFileSync(path.join(cwd, "base.txt"), "before\n", "utf8");
    let step = 0;
    const providers: CoreProviderAdapter = {
      resolveModel: resolvedModel,
      async streamStep() {
        if (step++ === 0) return writeCall("call-write-base", "base.txt", "after\n");
        return immediateFinal("checkpointed");
      },
    };
    const { core } = fileWriteCore(root, cwd, providers);
    const session = core.createSession({ cwd });
    const events: AgentEvent[] = [];
    core.onEvent((event) => events.push(event));
    const result = await core.prompt(session.id, "modify base");
    expect(result.stopReason).toBe("end_turn");

    const checkpoints = core.listCheckpoints(session.id);
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]?.status).toBe("completed");
    const turnId = checkpoints[0]!.turnId;
    const diff = core.diffCheckpoint(session.id, turnId);
    expect(diff.modified).toContain("base.txt");
    expect(events.filter((event) => (event as { type: string }).type === "checkpoint.started")).toHaveLength(1);
    expect(events.filter((event) => (event as { type: string }).type === "checkpoint.completed")).toHaveLength(1);
    const rows = journalRows(root, session.id);
    expect(rows.some((row) => row.kind === "checkpoint.started")).toBe(true);
    expect(rows.some((row) => row.kind === "checkpoint.completed" && row.data.status === "completed")).toBe(true);

    const dry = core.rewindToCheckpoint(session.id, turnId, { dryRun: true });
    expect(dry.status).toBe("planned");
    expect(fs.readFileSync(path.join(cwd, "base.txt"), "utf8")).toBe("after\n");
    const rewound = core.rewindToCheckpoint(session.id, turnId, {});
    expect(rewound.status).toBe("restored");
    expect(fs.readFileSync(path.join(cwd, "base.txt"), "utf8")).toBe("before\n");
    core.close();
  });

  test("continues the turn with explicit best_effort policy when checkpoint home is unwritable", async () => {
    const root = tempDir("yc-core-cp-ro-");
    const cwd = tempDir("yc-core-cp-ro-work-");
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, "checkpoints"), "not a directory", "utf8");
    const providers: CoreProviderAdapter = {
      resolveModel: resolvedModel,
      async streamStep() {
        return immediateFinal("still completed");
      },
    };
    const { core } = fileWriteCore(root, cwd, providers);
    const session = core.createSession({ cwd });
    const result = await core.prompt(session.id, "run despite checkpoint failure");
    expect(result.stopReason).toBe("end_turn");
    const rows = journalRows(root, session.id);
    expect(rows.some((row) => row.kind === "checkpoint.started")).toBe(true);
    expect(rows.some((row) => row.kind === "checkpoint.completed" && row.data.status === "failed")).toBe(true);
    core.close();
  });

  test("fail_turn checkpoint policy makes checkpoint capture failure explicit in the turn result", async () => {
    const root = tempDir("yc-core-cp-fail-");
    const cwd = tempDir("yc-core-cp-fail-work-");
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, "checkpoints"), "not a directory", "utf8");
    const providers: CoreProviderAdapter = {
      resolveModel: resolvedModel,
      async streamStep() {
        return immediateFinal("must not be reached");
      },
    };
    const { core } = fileWriteCore(root, cwd, providers, { checkpointFailurePolicy: "fail_turn" });
    const session = core.createSession({ cwd });
    const result = await core.prompt(session.id, "fail if checkpointing fails");
    expect(result.stopReason).toBe("error");
    expect(result.error).toContain("workspace checkpoint baseline failed");
    core.close();
  });

  test("multiple rewind truncations remain durable across forced journal rotations", async () => {
    const root = tempDir("yc-core-cp-multi-rewind-");
    const cwd = tempDir("yc-core-cp-multi-rewind-work-");
    fs.writeFileSync(path.join(cwd, "file.txt"), "original\n", "utf8");
    let request = 0;
    const providers: CoreProviderAdapter = {
      resolveModel: resolvedModel,
      async streamStep(options) {
        request++;
        const hasTool = options.messages.some((message) => message.role === "tool");
        if (!hasTool) return writeCall(`call-write-${request}`, "file.txt", `turn ${request}\n`);
        return immediateFinal(`answer ${request}`);
      },
    };
    const { core } = fileWriteCore(root, cwd, providers);
    const events: AgentEvent[] = [];
    core.onEvent((event) => events.push(event));
    const session = core.createSession({ cwd });
    await core.prompt(session.id, "first");
    await core.prompt(session.id, "second");
    const turnIds = events.filter((event) => event.type === "turn.started").map((event) => event.turnId);
    expect(turnIds).toHaveLength(2);

    const second = core.rewindToCheckpoint(session.id, turnIds[1]!, { truncateMessages: true });
    expect(second.status).toBe("restored");
    expect(session.messages).toHaveLength(4);
    expect(session.messages[0]?.content).toBe("first");
    expect(session.messages.some((message) => message.content === "second")).toBe(false);
    const first = core.rewindToCheckpoint(session.id, turnIds[0]!, { truncateMessages: true });
    expect(first.status).toBe("restored");
    expect(session.messages).toHaveLength(0);
    expect(fs.readFileSync(path.join(cwd, "file.txt"), "utf8")).toBe("original\n");
    await core.closeAsync();

    const reopenedStore = new SessionStore(path.join(root, "sessions"));
    const reopenedCore = allowCore(reopenedStore, providers, memoryWriteExecutor());
    const reopened = reopenedCore.loadSession(session.id, { cwd });
    expect(reopened?.messages).toHaveLength(0);
    await reopenedCore.closeAsync();
  });

  test("rewind truncateMessages uses the session store seam and dry-run does not mutate conversation or files", async () => {
    const root = tempDir("yc-core-cp-truncate-");
    const cwd = tempDir("yc-core-cp-truncate-work-");
    fs.writeFileSync(path.join(cwd, "file.txt"), "original\n", "utf8");
    let request = 0;
    const providers: CoreProviderAdapter = {
      resolveModel: resolvedModel,
      async streamStep(options) {
        request++;
        const hasTool = options.messages.some((message) => message.role === "tool");
        if (request === 1) return immediateFinal("first answer");
        if (!hasTool) return writeCall("call-second-write", "file.txt", "turn two\n");
        return immediateFinal("second answer");
      },
    };
    const { core } = fileWriteCore(root, cwd, providers);
    const events: AgentEvent[] = [];
    core.onEvent((event) => events.push(event));
    const session = core.createSession({ cwd });
    await core.prompt(session.id, "first prompt");
    const firstMessageCount = session.messages.length;
    await core.prompt(session.id, "second prompt");
    const turnIds = events.filter((event) => event.type === "turn.started").map((event) => event.turnId);
    expect(turnIds).toHaveLength(2);
    const secondTurnId = turnIds[1]!;
    const beforeMessages = session.messages.length;
    expect(beforeMessages).toBeGreaterThan(firstMessageCount);
    expect(fs.readFileSync(path.join(cwd, "file.txt"), "utf8")).toBe("turn two\n");

    const dry = core.rewindToCheckpoint(session.id, secondTurnId, { dryRun: true, truncateMessages: true });
    expect(dry.status).toBe("planned");
    expect(dry.truncateMessagesStatus).toBe("applied");
    expect(dry.truncatedMessages).toBe(false);
    expect(session.messages).toHaveLength(beforeMessages);
    expect(fs.readFileSync(path.join(cwd, "file.txt"), "utf8")).toBe("turn two\n");

    const rewound = core.rewindToCheckpoint(session.id, secondTurnId, { truncateMessages: true });
    expect(rewound.status).toBe("restored");
    expect(rewound.truncateMessagesStatus).toBe("applied");
    expect(rewound.truncatedMessages).toBe(true);
    expect(session.messages).toHaveLength(firstMessageCount);
    expect(fs.readFileSync(path.join(cwd, "file.txt"), "utf8")).toBe("original\n");
    await core.closeAsync();

    const reopenedStore = new SessionStore(path.join(root, "sessions"));
    const reopenedCore = allowCore(reopenedStore, providers, memoryWriteExecutor());
    const reopened = reopenedCore.loadSession(session.id, { cwd });
    expect(reopened?.messages).toHaveLength(firstMessageCount);
    expect(reopened?.messages.some((message) => message.content === "second prompt")).toBe(false);
    await reopenedCore.closeAsync();
  });
});
