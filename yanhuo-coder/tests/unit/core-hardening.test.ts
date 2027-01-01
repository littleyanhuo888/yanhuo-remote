import { describe, expect, test } from "bun:test";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentCore, type CoreProviderAdapter, type CoreToolExecutor, type ResolvedModel } from "../../packages/core/src/index";
import { SessionStore } from "../../packages/sessions/src/index";
import type { ConversationMessage, ModelStepResult, ToolDefinition } from "../../packages/shared/src/index";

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

function result(text: string, inputTokens = 1, outputTokens = 1): ModelStepResult {
  return { text, reasoning: "", usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens }, toolCalls: [] };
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
  modelInactivityTimeoutMs?: number;
  autoCompact?: boolean;
} = {}): AgentCore {
  return new AgentCore({
    store,
    providers,
    tools,
    permissionFactory: () => ({ decide: async () => ({ allowed: true, scope: "once" }) }),
    autoCompact: options.autoCompact ?? false,
    ...(options.toolTimeoutMs !== undefined ? { toolTimeoutMs: options.toolTimeoutMs } : {}),
    modelInactivityTimeoutMs: options.modelInactivityTimeoutMs ?? 1000,
  });
}

describe("Core shutdown and tool completion invariants", () => {
  test("closeAsync cancels the active turn and never starts queued prompts", async () => {
    const root = tempDir("yc-core-close-");
    const cwd = tempDir("yc-core-close-work-");
    const store = new SessionStore(path.join(root, "sessions"));
    let providerCalls = 0;
    const providers: CoreProviderAdapter = {
      resolveModel: () => model(),
      async streamStep(options) {
        providerCalls++;
        if (providerCalls > 1) return result("queued");
        return new Promise<ModelStepResult>((resolve, reject) => {
          const timer = setTimeout(() => resolve(result("late")), 100);
          options.signal.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(options.signal.reason);
          }, { once: true });
        });
      },
    };
    const core = coreWith(store, providers, toolsWithDefinitions(async () => ({ output: "ok" })));
    const session = core.createSession({ cwd });
    const turns = [core.prompt(session.id, "one"), core.prompt(session.id, "two"), core.prompt(session.id, "three")];
    await new Promise((resolve) => setTimeout(resolve, 10));
    await core.closeAsync();
    await Promise.allSettled(turns);
    expect(providerCalls).toBe(1);
    expect(session.messages.filter((message) => message.role === "user").map((message) => message.content)).toEqual(["one"]);
    const reopenedStore = new SessionStore(path.join(root, "sessions"));
    expect(reopenedStore.open(session.id)).not.toBeNull();
    reopenedStore.closeAll();
  });

  test("tool timeout ends the turn without retry and close tracks the late execution", async () => {
    const root = tempDir("yc-core-tool-timeout-");
    const cwd = tempDir("yc-core-tool-timeout-work-");
    const store = new SessionStore(path.join(root, "sessions"));
    let providerCalls = 0;
    let executions = 0;
    let lateSideEffects = 0;
    const providers: CoreProviderAdapter = {
      resolveModel: () => model(),
      async streamStep() {
        providerCalls++;
        return {
          text: "",
          reasoning: "",
          usage: { inputTokens: 1, outputTokens: 1 },
          toolCalls: [{ id: "call-timeout", name: "write_file", argumentsJson: JSON.stringify({ path: "a", content: "b" }) }],
        };
      },
    };
    const core = coreWith(store, providers, toolsWithDefinitions(() => {
      executions++;
      return new Promise((resolve) => setTimeout(() => {
        lateSideEffects++;
        resolve({ output: "late" });
      }, 60));
    }), { toolTimeoutMs: 20 });
    const session = core.createSession({ cwd });
    const turn = await core.prompt(session.id, "run");
    expect(turn.stopReason).toBe("error");
    expect(turn.error).toContain("outcome is unknown");
    expect(providerCalls).toBe(1);
    expect(executions).toBe(1);
    expect(session.messages.some((message) => message.role === "tool" && message.toolCallId === "call-timeout" && message.isError)).toBe(true);
    await core.closeAsync();
    expect(lateSideEffects).toBe(1);
  });

  test("cancelling one of two tools preserves pairing and allows the next prompt", async () => {
    const root = tempDir("yc-core-cancel-pair-");
    const cwd = tempDir("yc-core-cancel-pair-work-");
    const store = new SessionStore(path.join(root, "sessions"));
    let providerCalls = 0;
    const providers: CoreProviderAdapter = {
      resolveModel: () => model(),
      async streamStep() {
        providerCalls++;
        if (providerCalls > 1) return result("recovered");
        return {
          text: "",
          reasoning: "",
          usage: { inputTokens: 1, outputTokens: 1 },
          toolCalls: [
            { id: "call-1", name: "write_file", argumentsJson: JSON.stringify({ path: "a", content: "1" }) },
            { id: "call-2", name: "write_file", argumentsJson: JSON.stringify({ path: "b", content: "2" }) },
          ],
        };
      },
    };
    const core = coreWith(store, providers, toolsWithDefinitions((_name, _input, context) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve({ output: "done" }), 100);
      context.signal.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(context.signal.reason);
      }, { once: true });
    })));
    const session = core.createSession({ cwd });
    const turnPromise = core.prompt(session.id, "run two");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(core.cancel(session.id)).toBe(true);
    const cancelled = await turnPromise;
    expect(cancelled.stopReason).toBe("cancelled");
    expect(session.messages.filter((message) => message.role === "tool").map((message) => message.toolCallId)).toEqual(["call-1", "call-2"]);
    expect(core.validateSessionIntegrity(session.id).ok).toBe(true);
    const next = await core.prompt(session.id, "continue");
    expect(next.stopReason).toBe("end_turn");
    expect(next.text).toBe("recovered");
    expect(providerCalls).toBe(2);
    await core.closeAsync();
  });
});

describe("Core streaming activity and compaction accounting", () => {
  test("tool-only provider activity resets the inactivity timer", async () => {
    const root = tempDir("yc-core-activity-");
    const cwd = tempDir("yc-core-activity-work-");
    const store = new SessionStore(path.join(root, "sessions"));
    let activity = 0;
    const providers: CoreProviderAdapter = {
      resolveModel: () => model(),
      async streamStep(options) {
        for (let index = 0; index < 6; index++) {
          await new Promise((resolve) => setTimeout(resolve, 8));
          activity++;
          options.onActivity?.();
        }
        return result("done");
      },
    };
    const core = coreWith(store, providers, toolsWithDefinitions(async () => ({ output: "ok" })), { modelInactivityTimeoutMs: 15 });
    const session = core.createSession({ cwd });
    const turn = await core.prompt(session.id, "stream tools");
    expect(turn.stopReason).toBe("end_turn");
    expect(turn.text).toBe("done");
    expect(activity).toBe(6);
    await core.closeAsync();
  });

  test("automatic compaction summary usage is included in the current turn", async () => {
    const root = tempDir("yc-core-usage-");
    const cwd = tempDir("yc-core-usage-work-");
    const store = new SessionStore(path.join(root, "sessions"));
    let summaryCalls = 0;
    const providers: CoreProviderAdapter = {
      resolveModel: () => model(200),
      async streamStep(options) {
        const first = options.messages[0]?.content;
        if (typeof first === "string" && first.startsWith("Summarize this coding conversation")) {
          summaryCalls++;
          return result("summary", 100, 50);
        }
        return result("done", 10, 5);
      },
    };
    const core = coreWith(store, providers, toolsWithDefinitions(async () => ({ output: "ok" })), { autoCompact: true });
    const session = core.createSession({ cwd });
    for (let index = 0; index < 12; index++) {
      store.appendMessage(session, { role: "user", content: `goal ${index} ${"context ".repeat(30)}` });
      store.appendMessage(session, { role: "assistant", content: `answer ${index} ${"context ".repeat(30)}` });
    }
    const turn = await core.prompt(session.id, "continue");
    expect(summaryCalls).toBe(1);
    expect(turn.usage.totalTokens).toBe(165);
    expect(session.usage.totalTokens).toBe(165);
    await core.closeAsync();
  });

  test("a no-progress compaction is not repaid every step, and re-arms only after material growth", async () => {
    const root = tempDir("yc-core-compactmemo-");
    const cwd = tempDir("yc-core-compactmemo-work-");
    const store = new SessionStore(path.join(root, "sessions"));
    const providers: CoreProviderAdapter = {
      resolveModel: () => model(200),
      async streamStep() {
        return result("done", 10, 5);
      },
    };
    const core = coreWith(store, providers, toolsWithDefinitions(async () => ({ output: "ok" })), { autoCompact: true });
    // Force the borderline-band outcome directly: compact() can return null even
    // after its paid summarize call when the realized replacement fails to shrink
    // the input. The economics producing that null are covered by context package
    // tests; what matters here is the core-level cost control — the null verdict
    // must not be repurchased on every step while the input is materially unchanged.
    let compactCalls = 0;
    const contextManager = (core as unknown as { contextManager: { compact: (...args: unknown[]) => unknown } }).contextManager;
    contextManager.compact = async () => {
      compactCalls++;
      return null;
    };
    const session = core.createSession({ cwd });
    for (let index = 0; index < 12; index++) {
      store.appendMessage(session, { role: "user", content: `goal ${index} ${"context ".repeat(30)}` });
      store.appendMessage(session, { role: "assistant", content: `answer ${index} ${"context ".repeat(30)}` });
    }

    await core.prompt(session.id, "continue");
    expect(compactCalls).toBe(1);
    // Small turns keep the conversation in the same structural state: each one
    // stays far over the compaction threshold, so without the memo every turn
    // would repay the doomed compaction attempt.
    for (let index = 0; index < 3; index++) {
      await core.prompt(session.id, `small ${index}`);
    }
    expect(compactCalls).toBe(1);
    // Once the input grows materially beyond its size at the last failure, the
    // economics may have flipped — exactly one fresh attempt is allowed.
    const currentSize = session.messages.reduce((total, message) => total + (message.content?.length ?? 0), 0);
    await core.prompt(session.id, `big ${"growth ".repeat(Math.ceil(currentSize / 7))}`);
    expect(compactCalls).toBe(2);
    // Shrinkage invalidates the verdict: a rewind/checkpoint truncation changes
    // the foldable mass distribution, and a stale-high baseline must not suppress
    // a compaction that could now succeed. Rewind removes the tail in-place, so
    // truncating the live array back to the seed length (still far over the tiny
    // window's threshold, but well below the growth-phase failure baseline) is
    // the faithful in-memory simulation of one.
    session.messages.splice(24);
    await core.prompt(session.id, "after rewind");
    expect(compactCalls).toBe(3);
    await core.closeAsync();
  });
});
