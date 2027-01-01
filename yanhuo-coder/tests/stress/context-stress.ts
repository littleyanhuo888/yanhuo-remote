import { describe, expect, test } from "bun:test";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateToolMessagePairing } from "../../packages/context/src/index";
import { AgentCore, type CoreProviderAdapter, type CoreToolExecutor } from "../../packages/core/src/index";
import { SessionStore } from "../../packages/sessions/src/index";
import type { ToolDefinition } from "../../packages/shared/src/index";

registerTempDirCleanup();

function tempDir(prefix: string): string {
  return makeTempDir(prefix);
}

const readDef: ToolDefinition = {
  name: "read_file",
  description: "read",
  inputSchema: { type: "object", properties: { path: { type: "string" } } },
  readOnly: true,
};

const todoDef: ToolDefinition = {
  name: "todo_write",
  description: "plan",
  inputSchema: {
    type: "object",
    properties: {
      todos: {
        type: "array",
        items: {
          type: "object",
          properties: {
            content: { type: "string" },
            status: { type: "string" },
          },
        },
      },
    },
  },
};

function stressTools(): CoreToolExecutor {
  return {
    definitions: () => [readDef, todoDef],
    getDefinition: (name) => name === readDef.name ? readDef : name === todoDef.name ? todoDef : undefined,
    async execute(name, input) {
      if (name === "todo_write") return { output: JSON.stringify(input.todos ?? []) };
      const artifact = String(input.path ?? "artifact.log");
      return {
        output: [
          `artifact: ${artifact}`,
          `diagnostic head for ${artifact}`,
          "large repeated diagnostic payload\n".repeat(700),
          `diagnostic tail for ${artifact}`,
        ].join("\n"),
      };
    },
  };
}

describe("context stress", () => {
  test("100 scripted rounds with large outputs preserve goal, constraints, plan, pairing, and recovery", async () => {
    const root = tempDir("yc-context-stress-store-");
    const cwd = tempDir("yc-context-stress-work-");
    const store = new SessionStore(path.join(root, "sessions"));
    let normalPayloads: string[] = [];
    let summaryRequests = 0;
    let finalAnswerCount = 0;
    const providers: CoreProviderAdapter = {
      resolveModel: () => ({
        provider: { id: "mock", name: "Mock", protocol: "openai", baseUrl: "http://127.0.0.1", models: [{ id: "m" }], defaultModel: "m" },
        model: "m",
        qualified: "mock::m",
        contextWindow: 8000,
        meta: { id: "m", contextWindow: 8000 },
        efforts: ["off"],
      }),
      async streamStep(options) {
        const serialized = JSON.stringify(options.messages);
        if (serialized.includes("Summarize this coding conversation")) {
          summaryRequests += 1;
          return {
            text: "lossy model summary: implementation continued; some details omitted",
            reasoning: "",
            toolCalls: [],
            usage: { inputTokens: 500, outputTokens: 30 },
          };
        }
        normalPayloads.push(serialized);
        if (normalPayloads.length > 2000) normalPayloads = normalPayloads.slice(-500);
        // Ephemeral task-state messages are harness-generated runtime context, not
        // user instructions (their own header says so). A faithful mock model must
        // decide from the real conversation, otherwise stale requirement text inside
        // the injected state is mistaken for the current instruction and loops.
        const wireMessages = options.messages.filter((message) => !message.metadata?.ephemeral);
        const lastMessage = wireMessages.at(-1);
        if (lastMessage?.role === "tool") {
          finalAnswerCount += 1;
          return { text: `completed step ${finalAnswerCount}`, reasoning: "x".repeat(600), toolCalls: [], usage: { inputTokens: 600, outputTokens: 40 } };
        }
        const userText = lastMessage?.role === "user" ? (typeof lastMessage.content === "string" ? lastMessage.content : lastMessage.content.map((part) => part.type === "text" ? part.text : "").join("\n")) : serialized;
        const planMatch = userText.match(/update plan (\d+)/);
        if (planMatch) {
          return {
            text: "",
            reasoning: "",
            toolCalls: [{
              id: `todo-${planMatch[1]}`,
              name: "todo_write",
              argumentsJson: JSON.stringify({ todos: [
                { content: "preserve the critical goal", status: "completed" },
                { content: `finish stress round ${planMatch[1]}`, status: "in_progress" },
                { content: "run final verification", status: "pending" },
              ] }),
            }],
            usage: { inputTokens: 500, outputTokens: 25 },
          };
        }
        const inspectMatch = userText.match(/inspect artifact (\d+)/);
        if (inspectMatch) {
          return {
            text: "",
            reasoning: "y".repeat(600),
            toolCalls: [{
              id: `read-${inspectMatch[1]}`,
              name: "read_file",
              argumentsJson: JSON.stringify({ path: `artifact-${inspectMatch[1]}.log` }),
            }],
            usage: { inputTokens: 700, outputTokens: 35 },
          };
        }
        return { text: "acknowledged", reasoning: "", toolCalls: [], usage: { inputTokens: 500, outputTokens: 12 } };
      },
    };

    const core = new AgentCore({
      store,
      providers,
      tools: stressTools(),
      permissionFactory: () => ({ decide: async () => ({ allowed: true, scope: "once" }) }),
      autoCompact: true,
      keepRecentMessagesAfterCompaction: 8,
      modelInactivityTimeoutMs: 2000,
    });
    const failures: string[] = [];
    core.onEvent((event) => {
      if (event.type === "context.compacted" && event.status === "failed") failures.push(String(event.error ?? "unknown compaction failure"));
    });
    const session = core.createSession({ cwd });

    const first = await core.prompt(session.id, "Original critical goal: complete the long-running parser migration. Important constraint: never modify the production desktop client during this test.");
    expect(first.stopReason).toBe("end_turn");
    // Folding is verified as an engaged-in-production invariant: a folded large
    // output must be observable in the live session at some point across the
    // stress run. Whether any specific output is folded in the FINAL tail is
    // positional luck — the two most recent messages are deliberately protected
    // from folding so the model keeps full-fidelity recent tool results, and
    // older folded messages are eventually cut by boundary compaction.
    let foldingObservedDuringRun = false;
    for (let round = 1; round <= 100; round++) {
      const promptText = round % 20 === 1
        ? `update plan ${round}`
        : round % 3 === 0
          ? `inspect artifact ${round} and continue the parser migration`
          : `continue parser migration round ${round}`;
      const result = await core.prompt(session.id, promptText);
      expect(["end_turn", "max_turn_requests"]).toContain(result.stopReason);
      if (session.messages.some((message) => message.role === "tool" && message.content.includes("large tool output folded"))) {
        foldingObservedDuringRun = true;
      }
      if (round === 50) {
        const midPairing = validateToolMessagePairing(session.messages);
        expect(midPairing.errors).toEqual([]);
      }
    }

    const finalStatus = await core.prompt(session.id, "status check: what is the current task, what files were inspected, and what remains?");
    expect(finalStatus.stopReason).toBe("end_turn");
    const latestPayload = normalPayloads.at(-1) ?? "";
    expect(latestPayload).toContain("Original critical goal");
    expect(latestPayload).toContain("never modify the production desktop client");
    expect(latestPayload).toContain("run final verification");
    expect(latestPayload).toMatch(/artifact-\d+\.log/);
    expect(latestPayload).toContain("[Yanhuo task state");

    // Exercise the manual compaction public API end-to-end as a smoke path.
    await core.compact(session.id);

    expect(session.compactionCount).toBeGreaterThanOrEqual(3);
    expect(summaryRequests).toBeGreaterThanOrEqual(1);
    expect(failures).toEqual([]);
    expect(validateToolMessagePairing(session.messages).ok).toBe(true);
    expect(foldingObservedDuringRun).toBe(true);
    expect(session.usage.totalTokens).toBeGreaterThan(0);

    const recovered = store.open(session.id, { lock: false, recover: false });
    expect(recovered?.messages.length).toBe(session.messages.length);
    expect(validateToolMessagePairing(recovered?.messages ?? []).ok).toBe(true);
    expect(recovered?.compactionCount ?? 0).toBe(session.compactionCount ?? 0);
    await core.closeAsync();
  }, 90000);
});
