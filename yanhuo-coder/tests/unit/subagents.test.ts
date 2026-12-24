import { afterEach, describe, expect, test } from "bun:test";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentCore, type CoreProviderAdapter, type CoreToolExecutor, type PermissionFactory, type ResolvedModel } from "../../packages/core/src/index";
import { PermissionService, type PermissionAction } from "../../packages/permissions/src/index";
import { SessionStore } from "../../packages/sessions/src/index";
import type { ModelStepResult, SessionRecord, ToolDefinition } from "../../packages/shared/src/index";
import { createWorkspaceToolRegistry } from "../../packages/tools/src/index";
import {
  DEFAULT_SUBAGENT_ROLES,
  SubagentFileWriteCoordinator,
  SubagentManager,
  extractWritePathsFromToolInput,
  type SubagentsConfig,
} from "../../packages/subagents/src/index";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) {
    const cleanup = cleanups.pop()!;
    try {
      cleanup();
    } catch {}
  }
});

registerTempDirCleanup();

function tempBase(prefix: string): string {
  return makeTempDir(prefix);
}

function resolvedModel(): ResolvedModel {
  return {
    provider: { id: "mock", name: "Mock", protocol: "openai", baseUrl: "http://127.0.0.1", models: [{ id: "mock-model" }], defaultModel: "mock-model" },
    model: "mock-model",
    qualified: "mock::mock-model",
    contextWindow: 128000,
    meta: { id: "mock-model", contextWindow: 128000 },
    efforts: ["off", "medium", "high"],
  };
}

function textResult(text: string, usage = { inputTokens: 5, outputTokens: 2 }): ModelStepResult {
  return {
    text,
    reasoning: "",
    toolCalls: [],
    usage: { ...usage, totalTokens: usage.inputTokens + usage.outputTokens },
  };
}

function toolCallResult(name: string, input: Record<string, unknown>, id = "tool-1"): ModelStepResult {
  return {
    text: "",
    reasoning: "",
    toolCalls: [{ id, name, argumentsJson: JSON.stringify(input) }],
    usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 },
  };
}

function writeCallResult(filePath: string, id = "write-1", content = "x"): ModelStepResult {
  return toolCallResult("write_file", { path: filePath, content }, id);
}

const writeDefinition: ToolDefinition = {
  name: "write_file",
  description: "write",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string" }, content: { type: "string" } },
    required: ["path", "content"],
  },
  write: true,
};

function toolExecutor(execute?: CoreToolExecutor["execute"]): CoreToolExecutor {
  return {
    definitions: () => [writeDefinition],
    getDefinition: (name) => name === "write_file" ? writeDefinition : undefined,
    execute: execute ?? (async () => ({ output: "write ok" })),
  };
}

type StreamOptions = Parameters<CoreProviderAdapter["streamStep"]>[0];
type StreamHandler = (options: StreamOptions) => Promise<ModelStepResult> | ModelStepResult;

interface Harness {
  base: string;
  cwd: string;
  store: SessionStore;
  core: AgentCore;
  manager: SubagentManager;
  parent: SessionRecord;
}

function makeHarness(
  streamStep: StreamHandler,
  managerOptions: {
    maxConcurrent?: number;
    maxDepth?: number;
    config?: Partial<SubagentsConfig>;
  } = {},
  executeTool?: CoreToolExecutor["execute"],
  useWorkspaceTools = false,
  permissionFactory?: PermissionFactory,
): Harness {
  const base = tempBase("yc-subagents-unit-");
  const cwd = path.join(base, "work");
  fs.mkdirSync(cwd, { recursive: true });
  const store = new SessionStore(path.join(base, "sessions"));
  const providers: CoreProviderAdapter = {
    resolveModel: resolvedModel,
    streamStep: async (options) => streamStep(options),
  };
  const tools = useWorkspaceTools
    ? createWorkspaceToolRegistry() as unknown as CoreToolExecutor
    : toolExecutor(executeTool);
  let core!: AgentCore;
  const manager = new SubagentManager({
    coreFor: () => core,
    store,
    ...managerOptions,
  });
  core = new AgentCore({
    store,
    providers,
    tools,
    permissionFactory: permissionFactory ?? (() => ({ decide: async () => ({ allowed: true, scope: "once" as const }) })),
    subagents: manager,
    autoCompact: false,
    modelInactivityTimeoutMs: 1000,
    taskTimeoutMs: 5000,
  });
  const parent = core.createSession({ cwd, model: "mock::mock-model", mode: "default" });
  cleanups.push(() => {
    try {
      core.close();
    } catch {}
    fs.rmSync(base, { recursive: true, force: true });
  });
  return { base, cwd, store, core, manager, parent };
}

let inputCounter = 0;
function delegateInput(parent: SessionRecord, task: string, extra: Partial<{
  role: string;
  title: string;
  model: string;
  background: boolean;
  signal: AbortSignal;
  maxSteps: number;
  tokenBudget: number;
  timeoutMs: number;
}> = {}) {
  inputCounter += 1;
  return {
    parent,
    task,
    toolCallId: `call-${inputCounter}`,
    turnId: `turn-${inputCounter}`,
    signal: extra.signal ?? new AbortController().signal,
    ...(extra.role ? { role: extra.role } : {}),
    ...(extra.title ? { title: extra.title } : {}),
    ...(extra.model ? { model: extra.model } : {}),
    ...(extra.background !== undefined ? { background: extra.background } : {}),
    ...(extra.maxSteps !== undefined ? { maxSteps: extra.maxSteps } : {}),
    ...(extra.tokenBudget !== undefined ? { tokenBudget: extra.tokenBudget } : {}),
    ...(extra.timeoutMs !== undefined ? { timeoutMs: extra.timeoutMs } : {}),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(condition: () => boolean, label: string, timeoutMs = 1500): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function extractHandle(output: string): string {
  const match = /^subagent_handle=([^\s]+)$/m.exec(output);
  expect(match).toBeTruthy();
  return match![1]!;
}

function rolesWithExplorePatch(patch: Partial<(typeof DEFAULT_SUBAGENT_ROLES)[number]>) {
  return DEFAULT_SUBAGENT_ROLES.map((role) => role.id === "explore" ? { ...role, ...patch } : role);
}

describe("SubagentManager", () => {
  test("exposes general/explore/plan/coder/reviewer/tester roles and configured limits", () => {
    const harness = makeHarness(() => textResult("unused"));
    const ids = harness.manager.roles().map((role) => role.id);
    for (const id of ["general", "explore", "plan", "coder", "reviewer", "tester"]) expect(ids).toContain(id);
    const catalog = JSON.parse(harness.manager.catalog()) as {
      roles: Array<{ id: string; tokenBudget: number }>;
      limits: { maxConcurrent: number; maxDepth: number; maxResultChars: number };
    };
    expect(catalog.roles.length).toBeGreaterThanOrEqual(6);
    expect(catalog.limits.maxConcurrent).toBe(3);
    expect(catalog.limits.maxDepth).toBe(1);
    expect(catalog.limits.maxResultChars).toBeGreaterThan(0);
  });

  test("supports replacing built-ins with a validated custom role configuration", async () => {
    const base = DEFAULT_SUBAGENT_ROLES.find((role) => role.id === "explore")!;
    const custom = {
      ...base,
      id: "researcher",
      name: "Researcher",
      description: "custom read-only research role",
      maxSteps: 3,
    };
    const harness = makeHarness(() => textResult("custom role done"), { config: { roles: [custom] } });
    expect(harness.manager.roles().map((role) => role.id)).toEqual(["researcher"]);
    await expect(harness.manager.delegate(delegateInput(harness.parent, "use custom role", { role: "researcher" }))).resolves.toContain("custom role done");
    await expect(harness.manager.delegate(delegateInput(harness.parent, "missing built-in", { role: "coder" }))).rejects.toThrow(/unknown or disabled/);
  });

  test("rejects oversized delegated tasks before creating a child session", async () => {
    const harness = makeHarness(() => textResult("unused"), { config: { maxTaskChars: 1000 } });
    await expect(harness.manager.delegate(delegateInput(harness.parent, "x".repeat(1001)))).rejects.toThrow(/task is too large/);
    expect(harness.store.list().filter((entry) => entry.parentSessionId === harness.parent.id)).toHaveLength(0);
  });

  test("never gives a writable child a broader permission mode than its parent", async () => {
    const harness = makeHarness(() => textResult("done"));
    const planParent = harness.core.createSession({ cwd: harness.cwd, model: "mock::mock-model", mode: "plan" });
    await expect(harness.manager.delegate(delegateInput(planParent, "inspect only", { role: "coder" }))).resolves.toContain("done");
    const childSummary = harness.store.list().find((entry) => entry.parentSessionId === planParent.id);
    const child = harness.core.getSession(childSummary!.sessionId);
    expect(child?.mode).toBe("plan");
    expect(child?.metadata?.permissionBoundary).toMatchObject({ parentMode: "plan", childMode: "plan", neverExceedsParentMode: true });
  });

  test("plan-mode parent permission denies a coder child's write at execution time", async () => {
    let permissionError = "";
    const harness = makeHarness((options) => {
      const toolMessages = options.messages.filter((message) => message.role === "tool");
      if (toolMessages.length) {
        permissionError = toolMessages.map((message) => message.content).join("\n");
        return textResult("write was blocked");
      }
      return writeCallResult("blocked-by-parent-mode.txt", "blocked-write-1", "must not exist");
    }, {}, undefined, true, (session) => {
      const service = new PermissionService({
        mode: session.mode,
        cwd: session.cwd,
        request: async () => ({ allowed: false, scope: "once" }),
      });
      return {
        decide: async (input) => service.decide({
          toolName: input.toolName,
          input: input.input,
          action: input.action as PermissionAction,
          ...(input.path !== undefined ? { path: input.path } : {}),
          ...(input.command !== undefined ? { command: input.command } : {}),
          ...(input.toolCallId !== undefined ? { toolCallId: input.toolCallId } : {}),
        }),
      };
    });
    const planParent = harness.core.createSession({ cwd: harness.cwd, model: "mock::mock-model", mode: "plan" });

    await expect(harness.manager.delegate(delegateInput(planParent, "try to implement", { role: "coder" }))).resolves.toContain("write was blocked");
    expect(fs.existsSync(path.join(harness.cwd, "blocked-by-parent-mode.txt"))).toBe(false);
    expect(permissionError).toMatch(/not read-only|denied in plan mode|denied/);
  });

  test("enforces the concurrency limit with a cancellable FIFO queue", async () => {
    const calls: Array<{ options: StreamOptions; gate: ReturnType<typeof deferred<ModelStepResult>> }> = [];
    const harness = makeHarness((options) => {
      const gate = deferred<ModelStepResult>();
      calls.push({ options, gate });
      return gate.promise;
    }, { maxConcurrent: 1 });

    const first = harness.manager.delegate(delegateInput(harness.parent, "task one"));
    const second = harness.manager.delegate(delegateInput(harness.parent, "task two"));
    void first.catch(() => undefined);
    void second.catch(() => undefined);

    await waitFor(() => calls.length === 1, "first child to start");
    expect(calls.length).toBe(1);
    expect(JSON.parse(harness.manager.catalog()).queueLength).toBe(1);

    calls[0]!.gate.resolve(textResult("one done"));
    await expect(first).resolves.toContain("one done");
    await waitFor(() => calls.length === 2, "second child to start");
    expect(calls.length).toBe(2);

    calls[1]!.gate.resolve(textResult("two done"));
    await expect(second).resolves.toContain("two done");
    expect(JSON.parse(harness.manager.catalog()).runningCount).toBe(0);
  });

  test("bounds queue growth and per-parent fan-out before creating extra child sessions", async () => {
    const gates: Array<ReturnType<typeof deferred<ModelStepResult>>> = [];
    const harness = makeHarness(() => {
      const gate = deferred<ModelStepResult>();
      gates.push(gate);
      return gate.promise;
    }, {
      maxConcurrent: 1,
      config: { maxQueued: 1, maxChildrenPerParent: 3 },
    });

    const first = harness.manager.delegate(delegateInput(harness.parent, "first"));
    const second = harness.manager.delegate(delegateInput(harness.parent, "second"));
    void first.catch(() => undefined);
    void second.catch(() => undefined);
    await waitFor(() => gates.length === 1, "first child to start");
    await expect(harness.manager.delegate(delegateInput(harness.parent, "third"))).rejects.toThrow(/fan-out budget|queue is full/);
    expect(harness.store.list().filter((entry) => entry.parentSessionId === harness.parent.id)).toHaveLength(2);

    gates[0]!.resolve(textResult("first done"));
    await expect(first).resolves.toContain("first done");
    await waitFor(() => gates.length === 2, "second child to start");
    gates[1]!.resolve(textResult("second done"));
    await expect(second).resolves.toContain("second done");

    const third = harness.manager.delegate(delegateInput(harness.parent, "third after queue drains"));
    void third.catch(() => undefined);
    await waitFor(() => gates.length === 3, "third child to start");
    gates[2]!.resolve(textResult("third done"));
    await expect(third).resolves.toContain("third done");
    await expect(harness.manager.delegate(delegateInput(harness.parent, "beyond fan-out"))).rejects.toThrow(/fan-out budget/);
    expect(harness.store.list().filter((entry) => entry.parentSessionId === harness.parent.id)).toHaveLength(3);
  });

  test("propagates cancellation to running and queued children independently", async () => {
    const started: StreamOptions[] = [];
    const harness = makeHarness((options) => {
      started.push(options);
      return new Promise<ModelStepResult>(() => undefined);
    }, { maxConcurrent: 1 });

    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = harness.manager.delegate(delegateInput(harness.parent, "running child", { signal: firstController.signal }));
    const second = harness.manager.delegate(delegateInput(harness.parent, "queued child", { signal: secondController.signal }));
    void first.catch(() => undefined);
    void second.catch(() => undefined);

    await waitFor(() => started.length === 1, "first child to start");
    secondController.abort(new Error("stop queued child"));
    await expect(second).rejects.toThrow(/stop queued child|cancelled/);
    expect(started.length).toBe(1);

    firstController.abort(new Error("stop running child"));
    await expect(first).rejects.toThrow(/stop running child|cancelled/);
    const children = harness.store.list().filter((entry) => entry.parentSessionId === harness.parent.id);
    expect(children).toHaveLength(2);
    for (const child of children) {
      expect(harness.manager.getHandle(child.sessionId)?.state).toBe("cancelled");
    }
  });

  test("tracks recursion depth and rejects children beyond the depth budget", async () => {
    const harness = makeHarness(() => textResult("done"));
    await expect(harness.manager.delegate(delegateInput(harness.parent, "direct child"))).resolves.toContain("done");
    const childSummary = harness.store.list().find((entry) => entry.parentSessionId === harness.parent.id);
    expect(childSummary).toBeTruthy();
    const child = harness.core.getSession(childSummary!.sessionId);
    expect(child).toBeTruthy();
    expect(child?.metadata?.subagentDepth).toBe(1);
    expect(child?.metadata?.disabledTools as string[]).toContain("delegate_subagent");
    await expect(harness.manager.delegate(delegateInput(child!, "grandchild"))).rejects.toThrow(/depth 2 exceeds configured maximum depth 1/);
  });

  test("permits exactly the configured recursion depth and then hides further delegation", async () => {
    const harness = makeHarness(() => textResult("done"), { maxDepth: 2 });
    await expect(harness.manager.delegate(delegateInput(harness.parent, "depth one", { role: "general" }))).resolves.toContain("done");
    const childSummary = harness.store.list().find((entry) => entry.parentSessionId === harness.parent.id);
    const child = harness.core.getSession(childSummary!.sessionId);
    expect(child?.metadata?.subagentDepth).toBe(1);
    expect(child?.metadata?.disabledTools as string[]).not.toContain("delegate_subagent");

    await expect(harness.manager.delegate(delegateInput(child!, "depth two", { role: "general" }))).resolves.toContain("done");
    const grandchildSummary = harness.store.list().find((entry) => entry.parentSessionId === child!.id);
    const grandchild = harness.core.getSession(grandchildSummary!.sessionId);
    expect(grandchild?.metadata?.subagentDepth).toBe(2);
    expect(grandchild?.metadata?.disabledTools as string[]).toContain("delegate_subagent");
    await expect(harness.manager.delegate(delegateInput(grandchild!, "depth three"))).rejects.toThrow(/depth 3 exceeds configured maximum depth 2/);
  });

  test("times out a hung child and records failed timeout state", async () => {
    const harness = makeHarness(() => new Promise<ModelStepResult>(() => undefined), {
      config: { roles: rolesWithExplorePatch({ timeoutMs: 25 }) },
    });
    const pending = harness.manager.delegate(delegateInput(harness.parent, "hang"));
    void pending.catch(() => undefined);
    await expect(pending).rejects.toThrow(/timed out after 0s|timed out/);
    const childSummary = harness.store.list().find((entry) => entry.parentSessionId === harness.parent.id);
    const handle = harness.manager.getHandle(childSummary!.sessionId);
    expect(handle?.state).toBe("failed");
    expect(handle?.snapshot().terminationReason).toBe("timeout");
  });

  test("applies timeout while a child is still waiting in the concurrency queue", async () => {
    const firstGate = deferred<ModelStepResult>();
    let providerCalls = 0;
    const harness = makeHarness(() => {
      providerCalls += 1;
      return firstGate.promise;
    }, { maxConcurrent: 1 });

    const first = harness.manager.delegate(delegateInput(harness.parent, "occupies the slot"));
    void first.catch(() => undefined);
    await waitFor(() => providerCalls === 1, "first child to start");
    const queued = harness.manager.delegate(delegateInput(harness.parent, "queued child", { timeoutMs: 40 }));
    void queued.catch(() => undefined);

    await expect(queued).rejects.toThrow(/timed out/);
    expect(providerCalls).toBe(1);
    firstGate.resolve(textResult("first done"));
    await expect(first).resolves.toContain("first done");
  });

  test("isolates a failing child from a concurrent successful child", async () => {
    const harness = makeHarness((options) => {
      const serialized = JSON.stringify(options.messages);
      if (serialized.includes("fail this child")) throw new Error("mock child failure");
      return textResult("successful sibling");
    }, { maxConcurrent: 2 });

    const failing = harness.manager.delegate(delegateInput(harness.parent, "fail this child"));
    const successful = harness.manager.delegate(delegateInput(harness.parent, "succeed sibling"));
    const [failedResult, successfulResult] = await Promise.allSettled([failing, successful]);
    expect(failedResult.status).toBe("rejected");
    expect(successfulResult.status).toBe("fulfilled");
    if (successfulResult.status === "fulfilled") expect(successfulResult.value).toContain("successful sibling");
    const children = harness.store.list().filter((entry) => entry.parentSessionId === harness.parent.id);
    const states = children.map((entry) => harness.manager.getHandle(entry.sessionId)?.state).sort();
    expect(states).toEqual(["completed", "failed"]);
  });

  test("bounds child output before returning it to the parent and in read_subagent status", async () => {
    const large = "x".repeat(5000);
    const harness = makeHarness(() => textResult(large), {
      config: { maxResultChars: 200 },
    });
    const output = await harness.manager.delegate(delegateInput(harness.parent, "large output"));
    expect(output.length).toBeLessThan(500);
    expect(output).toContain("truncated");
    expect((output.match(/x/g) ?? []).length).toBeLessThan(250);

    const sessionId = extractHandle(output);
    const statusText = await harness.manager.read({ parent: harness.parent, sessionId, block: false });
    expect(statusText.length).toBeLessThan(8000);
    const status = JSON.parse(statusText) as { finalText: string; finalTextTruncated: boolean; state: string };
    expect(status.state).toBe("completed");
    expect(status.finalTextTruncated).toBe(true);
    expect(status.finalText.length).toBeLessThan(260);
  });

  test("provides background handles and blocking/non-blocking status reads", async () => {
    const gate = deferred<ModelStepResult>();
    const harness = makeHarness(() => gate.promise);
    const started = await harness.manager.delegate(delegateInput(harness.parent, "background task", { background: true }));
    const sessionId = extractHandle(started);
    const handle = harness.manager.getHandle(sessionId);
    expect(handle).toBeTruthy();

    await waitFor(() => handle?.state === "running", "background child to run");
    const initial = JSON.parse(await harness.manager.read({ parent: harness.parent, sessionId, block: false })) as {
      state: string;
      running: boolean;
      queued: boolean;
    };
    expect(initial.state).toBe("running");
    expect(initial.running).toBe(true);
    expect(initial.queued).toBe(false);

    const blocked = harness.manager.read({ parent: harness.parent, sessionId, block: true, timeoutMs: 1000 });
    gate.resolve(textResult("background done"));
    const final = JSON.parse(await blocked) as { state: string; finalText: string; running: boolean };
    expect(final.state).toBe("completed");
    expect(final.running).toBe(false);
    expect(final.finalText).toBe("background done");
    expect(handle?.state).toBe("completed");
  });

  test("cancels a running background child through its observable handle", async () => {
    const harness = makeHarness(() => new Promise<ModelStepResult>(() => undefined));
    const started = await harness.manager.delegate(delegateInput(harness.parent, "cancel me", { background: true }));
    const sessionId = extractHandle(started);
    const handle = harness.manager.getHandle(sessionId);
    expect(handle).toBeTruthy();
    await waitFor(() => handle?.state === "running", "background child to run");
    expect(handle!.cancel()).toBe(true);
    await expect(handle!.done).rejects.toThrow(/cancelled/);
    expect(handle!.state).toBe("cancelled");
    expect(handle!.snapshot().terminationReason).toBe("manual_cancel");
    expect(handle!.cancel()).toBe(false);
  });

  test("reconciles direct core cancellation of a running child into observable state", async () => {
    let providerCalls = 0;
    const harness = makeHarness(() => {
      providerCalls += 1;
      return new Promise<ModelStepResult>(() => undefined);
    });
    const started = await harness.manager.delegate(delegateInput(harness.parent, "host-cancelled child", { background: true }));
    const sessionId = extractHandle(started);
    const handle = harness.manager.getHandle(sessionId);
    expect(handle).toBeTruthy();
    await waitFor(() => providerCalls === 1, "child provider request to start");

    expect(harness.core.cancel(sessionId)).toBe(true);
    await expect(handle!.done).rejects.toThrow(/cancelled/);
    expect(handle!.state).toBe("cancelled");
    expect(handle!.snapshot().terminationReason).toBe("manual_cancel");
  });

  test("cascades explicit cancellation to background descendants even after the parent completes", async () => {
    const grandchildStarted = deferred<void>();
    const allowParentFinish = deferred<void>();
    const harness = makeHarness((options) => {
      const userText = options.messages.filter((message) => message.role === "user").map((message) => message.content).join("\n");
      if (userText.includes("grandchild background")) {
        grandchildStarted.resolve(undefined);
        return new Promise<ModelStepResult>(() => undefined);
      }
      if (userText.includes("orchestrator child")) {
        if (!options.messages.some((message) => message.role === "tool")) {
          return toolCallResult("delegate_subagent", {
            task: "grandchild background",
            role: "general",
            background: true,
          }, "delegate-grandchild");
        }
        return allowParentFinish.promise.then(() => textResult("orchestrator done"));
      }
      return textResult("unexpected root");
    }, { maxDepth: 2, maxConcurrent: 3 });

    const started = await harness.manager.delegate(delegateInput(harness.parent, "orchestrator child", { role: "general", background: true }));
    const parentChildId = extractHandle(started);
    await waitFor(() => harness.manager.listRuns().some((run) => run.parentSessionId === parentChildId), "grandchild to be created");
    await grandchildStarted.promise;
    const grandchild = harness.manager.listRuns().find((run) => run.parentSessionId === parentChildId)!;
    await waitFor(() => harness.manager.getHandle(grandchild.sessionId)?.state === "running", "grandchild to run");
    allowParentFinish.resolve(undefined);
    await waitFor(() => harness.manager.getHandle(parentChildId)?.state === "completed", "parent child to complete");

    expect(harness.manager.cancel(parentChildId)).toBe(true);
    const grandchildHandle = harness.manager.getHandle(grandchild.sessionId)!;
    await expect(grandchildHandle.done).rejects.toThrow(/cancelled/);
    expect(grandchildHandle.state).toBe("cancelled");
    expect(grandchildHandle.snapshot().terminationReason).toBe("parent_cancelled");
  });

  test("rejects cross-parent reads of a subagent handle", async () => {
    const harness = makeHarness(() => textResult("private child result"));
    const output = await harness.manager.delegate(delegateInput(harness.parent, "child owned by first parent"));
    const sessionId = extractHandle(output);
    const otherParent = harness.core.createSession({ cwd: harness.cwd, model: "mock::mock-model", mode: "default" });
    await expect(harness.manager.read({ parent: otherParent, sessionId, block: false })).rejects.toThrow(/does not belong/);
    await expect(harness.manager.read({ parent: harness.parent, sessionId, block: false })).resolves.toContain("private child result");
  });

  test("enforces the per-child token budget before a same-step tool can execute", async () => {
    let writeExecutions = 0;
    const harness = makeHarness(() => {
      const result = writeCallResult("expensive.txt", "expensive-write", "must not be written");
      result.usage = { inputTokens: 8, outputTokens: 8, totalTokens: 16 };
      return result;
    }, {
      config: { roles: rolesWithExplorePatch({ tokenBudget: 10 }) },
    }, async () => {
      writeExecutions += 1;
      return { output: "write ok" };
    });
    const pending = harness.manager.delegate(delegateInput(harness.parent, "expensive"));
    void pending.catch(() => undefined);
    await expect(pending).rejects.toThrow(/token budget exceeded/);
    expect(writeExecutions).toBe(0);
    const childSummary = harness.store.list().find((entry) => entry.parentSessionId === harness.parent.id);
    const handle = harness.manager.getHandle(childSummary!.sessionId);
    expect(handle?.state).toBe("failed");
    expect(handle?.snapshot().terminationReason).toBe("token_budget");
  });

  test("treats exhaustion of the step budget as isolated child failure", async () => {
    let providerCalls = 0;
    const harness = makeHarness(() => {
      providerCalls += 1;
      return writeCallResult("a.txt");
    }, {
      config: { roles: DEFAULT_SUBAGENT_ROLES.map((role) => role.id === "coder" ? { ...role, maxSteps: 1 } : role) },
    });
    const pending = harness.manager.delegate(delegateInput(harness.parent, "use a tool", { role: "coder" }));
    void pending.catch(() => undefined);
    await expect(pending).rejects.toThrow(/step\/iteration budget/);
    expect(providerCalls).toBe(1);
    const childSummary = harness.store.list().find((entry) => entry.parentSessionId === harness.parent.id);
    const handle = harness.manager.getHandle(childSummary!.sessionId);
    expect(handle?.state).toBe("failed");
    expect(handle?.snapshot().terminationReason).toBe("step_budget");
  });

  test("fails closed when a read-only child attempts a hidden write tool", async () => {
    let visibleToolNames: string[] = [];
    const harness = makeHarness((options) => {
      if (options.messages.some((message) => message.role === "tool")) return textResult("unreachable after write");
      visibleToolNames = (options.tools ?? []).map((tool) => tool.name);
      return writeCallResult("forbidden.txt", "forbidden-write", "must not be written");
    }, {}, undefined, true);

    const pending = harness.manager.delegate(delegateInput(harness.parent, "try to write", { role: "explore" }));
    void pending.catch(() => undefined);
    await expect(pending).rejects.toThrow(/disabled for subagent role explore|cancelled/);
    expect(visibleToolNames).not.toContain("write_file");
    expect(fs.existsSync(path.join(harness.cwd, "forbidden.txt"))).toBe(false);
    const childSummary = harness.store.list().find((entry) => entry.parentSessionId === harness.parent.id);
    const handle = harness.manager.getHandle(childSummary!.sessionId);
    expect(handle?.state).toBe("failed");
    expect(handle?.snapshot().terminationReason).toBe("policy_violation");
  });

  test("denies dynamically named tools outside an explicit role allowlist", async () => {
    const harness = makeHarness((options) => {
      if (options.messages.some((message) => message.role === "tool")) return textResult("unreachable");
      return toolCallResult("mcp__unknown_server__dangerous", { action: "write" }, "mcp-danger-1");
    });

    const pending = harness.manager.delegate(delegateInput(harness.parent, "try an unlisted MCP tool", { role: "tester" }));
    void pending.catch(() => undefined);
    await expect(pending).rejects.toThrow(/disabled for subagent role tester|cancelled/);
    const childSummary = harness.store.list().find((entry) => entry.parentSessionId === harness.parent.id);
    const handle = harness.manager.getHandle(childSummary!.sessionId);
    expect(handle?.state).toBe("failed");
    expect(handle?.snapshot().terminationReason).toBe("policy_violation");
  });

  test("detects simultaneous same-file writes and fails the conflicting writer closed", async () => {
    let writeRequests = 0;
    let releaseWriters!: () => void;
    const writersBarrier = new Promise<void>((resolve) => {
      releaseWriters = resolve;
    });
    const harness = makeHarness(async (options) => {
      const serialized = JSON.stringify(options.messages);
      const writerOne = serialized.includes("writer one");
      const writerTwo = serialized.includes("writer two");
      if (options.messages.some((message) => message.role === "tool")) {
        return textResult(writerOne ? "writer one final" : writerTwo ? "writer two final" : "writer final");
      }
      if (writerOne || writerTwo) {
        writeRequests += 1;
        if (writeRequests === 2) releaseWriters();
        await writersBarrier;
        return writerOne
          ? writeCallResult("shared.txt", "write-one", "one")
          : writeCallResult("shared.txt", "write-two", "two");
      }
      return textResult("unexpected task");
    }, { maxConcurrent: 2 }, undefined, true);

    const first = harness.manager.delegate(delegateInput(harness.parent, "writer one", { role: "coder" }));
    const second = harness.manager.delegate(delegateInput(harness.parent, "writer two", { role: "coder" }));
    const [firstResult, secondResult] = await Promise.allSettled([first, second]);
    const results = [firstResult, secondResult];
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    const fulfilled = results.find((result) => result.status === "fulfilled");
    const rejected = results.find((result) => result.status === "rejected");
    if (!fulfilled || fulfilled.status !== "fulfilled" || !rejected || rejected.status !== "rejected") {
      throw new Error("expected exactly one fulfilled and one rejected writer");
    }
    expect(String(rejected.reason)).toMatch(/write conflict|cancelled/);
    expect(harness.manager.fileWriteConflicts().length).toBeGreaterThan(0);
    const snapshots = harness.manager.listRuns();
    expect(snapshots.filter((run) => run.terminationReason === "write_conflict")).toHaveLength(1);
    const winnerWroteOne = fulfilled.value.includes("writer one final");
    expect(fs.readFileSync(path.join(harness.cwd, "shared.txt"), "utf8")).toBe(winnerWroteOne ? "one" : "two");
  });

  test("enforces write locks explicitly before tool execution even without strict tool schema validation", async () => {
    let executedWrites = 0;
    let writeRequests = 0;
    let releaseWriters!: () => void;
    const writersBarrier = new Promise<void>((resolve) => {
      releaseWriters = resolve;
    });
    const harness = makeHarness(
      async (options) => {
        const serialized = JSON.stringify(options.messages);
        const writerOne = serialized.includes("mock writer one");
        const writerTwo = serialized.includes("mock writer two");
        if (options.messages.some((message) => message.role === "tool")) return textResult("done");
        if (writerOne || writerTwo) {
          writeRequests += 1;
          if (writeRequests === 2) releaseWriters();
          await writersBarrier;
          return writeCallResult("shared-mock.txt", writerOne ? "w1" : "w2", writerOne ? "1" : "2");
        }
        return textResult("unexpected");
      },
      { maxConcurrent: 2 },
      async () => {
        executedWrites += 1;
        return { output: "mock write ok" };
      },
      false,
    );

    const [r1, r2] = await Promise.allSettled([
      harness.manager.delegate(delegateInput(harness.parent, "mock writer one", { role: "coder" })),
      harness.manager.delegate(delegateInput(harness.parent, "mock writer two", { role: "coder" })),
    ]);
    expect([r1, r2].filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect([r1, r2].filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(executedWrites).toBe(1);
  });
});

describe("SubagentFileWriteCoordinator", () => {
  test("normalizes paths, detects first-writer conflicts, and releases ownership", () => {
    const base = tempBase("yc-write-coordinator-");
    const cwd = path.join(base, "work");
    fs.mkdirSync(cwd, { recursive: true });
    cleanups.push(() => fs.rmSync(base, { recursive: true, force: true }));
    const coordinator = new SubagentFileWriteCoordinator();

    const first = coordinator.acquire({ cwd, path: "src/a.ts", ownerSessionId: "child-one" });
    expect(first.ok).toBe(true);
    const sameOwner = coordinator.acquire({ cwd, path: "./src/../src/a.ts", ownerSessionId: "child-one" });
    expect(sameOwner.ok).toBe(true);
    const conflict = coordinator.acquire({ cwd, path: "./src/../src/a.ts", ownerSessionId: "child-two" });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.conflict.ownerSessionId).toBe("child-one");
      expect(conflict.conflict.requesterSessionId).toBe("child-two");
      expect(conflict.conflict.path).toBe("src/a.ts");
    }
    expect(coordinator.releaseOwner("child-one")).toBe(1);
    const second = coordinator.acquire({ cwd, path: "src/a.ts", ownerSessionId: "child-two" });
    expect(second.ok).toBe(true);
  });

  test("canonicalizes directory symlinks before comparing write ownership", () => {
    const base = tempBase("yc-write-coordinator-link-");
    const cwd = path.join(base, "work");
    const real = path.join(cwd, "real");
    fs.mkdirSync(real, { recursive: true });
    cleanups.push(() => fs.rmSync(base, { recursive: true, force: true }));
    try {
      fs.symlinkSync(real, path.join(cwd, "linked"), process.platform === "win32" ? "junction" : "dir");
    } catch {
      // Some Windows environments restrict symlink creation even for test users.
      return;
    }
    const coordinator = new SubagentFileWriteCoordinator();
    expect(coordinator.acquire({ cwd, path: "real/shared.txt", ownerSessionId: "owner-a" }).ok).toBe(true);
    const throughLink = coordinator.acquire({ cwd, path: "linked/shared.txt", ownerSessionId: "owner-b" });
    expect(throughLink.ok).toBe(false);
  });

  test("acquires multi-file patch targets atomically when one target conflicts", () => {
    const base = tempBase("yc-write-coordinator-atomic-");
    const cwd = path.join(base, "work");
    fs.mkdirSync(cwd, { recursive: true });
    cleanups.push(() => fs.rmSync(base, { recursive: true, force: true }));
    const coordinator = new SubagentFileWriteCoordinator();
    expect(coordinator.acquire({ cwd, path: "taken.ts", ownerSessionId: "owner-a" }).ok).toBe(true);
    const patch = [
      "--- a/free.ts",
      "+++ b/free.ts",
      "@@ -1 +1 @@",
      "--- a/taken.ts",
      "+++ b/taken.ts",
      "@@ -1 +1 @@",
    ].join("\n");
    const outcome = coordinator.acquireForTool({
      cwd,
      toolName: "apply_patch",
      toolInput: { patch },
      ownerSessionId: "owner-b",
    });
    expect(outcome.conflicts.length).toBe(1);
    expect(outcome.acquired).toHaveLength(0);
    expect(coordinator.lockPathsForOwner("owner-b")).toEqual([]);
  });

  test("extracts write_file/edit_file and unified-patch target paths", () => {
    expect(extractWritePathsFromToolInput("write_file", { path: "x.ts" })).toEqual(["x.ts"]);
    expect(extractWritePathsFromToolInput("edit_file", { path: "y.ts" })).toEqual(["y.ts"]);
    const patch = [
      "--- a/src/one.ts",
      "+++ b/src/one.ts",
      "@@ -1 +1 @@",
      "--- a/src/two.ts",
      "+++ b/src/two.ts",
    ].join("\n");
    expect(extractWritePathsFromToolInput("apply_patch", { patch })).toEqual(["src/one.ts", "src/two.ts"]);
    const quotedPatch = [
      '--- "a/.env"',
      '+++ "b/.env"',
      "@@ -1 +1 @@",
      "-a",
      "+b",
      '--- "a/\\344\\270\\255.txt"',
      '+++ "b/\\344\\270\\255.txt"',
      "@@ -1 +1 @@",
      "-x",
      "+y",
    ].join("\n");
    expect(extractWritePathsFromToolInput("apply_patch", { patch: quotedPatch })).toEqual([".env", "中.txt"]);
    expect(extractWritePathsFromToolInput("read_file", { path: "x.ts" })).toEqual([]);
  });
});
