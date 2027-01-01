import { describe, expect, test } from "bun:test";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { computeContextBudget, ContextManager, validateToolMessagePairing } from "../../packages/context/src/index";
import { AgentCore, type CoreProviderAdapter, type CoreToolExecutor } from "../../packages/core/src/index";
import { SessionStore } from "../../packages/sessions/src/index";
import type { ConversationMessage, ToolDefinition } from "../../packages/shared/src/index";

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

function executor(): CoreToolExecutor & { executions: number } {
	return {
		executions: 0,
		definitions: () => [readDef],
		getDefinition: (name) => name === readDef.name ? readDef : undefined,
		async execute() {
			this.executions++;
			return { output: "read" };
		},
	};
}

function longMessages(): ConversationMessage[] {
	const filler = "context filler ".repeat(28);
	const messages: ConversationMessage[] = [
		{ role: "user", content: `Original critical goal: build the context compaction verifier. ${filler}` },
		{ role: "assistant", content: "", toolCalls: [{ id: "old-read", name: "read_file", argumentsJson: JSON.stringify({ path: "a.txt" }) }] },
		{ role: "tool", toolCallId: "old-read", name: "read_file", content: `old file result ${filler}` },
	];
	for (let index = 0; index < 18; index++) {
		messages.push({ role: "user", content: `step ${index} ${filler}` });
		messages.push({ role: "assistant", content: `answer ${index} ${filler}` });
	}
	return messages;
}

describe("context management", () => {
	test("computes context budgets and compaction thresholds from the model window", () => {
		const budget = computeContextBudget([{ role: "user", content: "hello" }], 128000);
		expect(budget.contextWindow).toBe(128000);
		expect(budget.inputBudget).toBeLessThan(128000);
		expect(budget.compactionThreshold).toBeLessThan(budget.inputBudget);
		expect(budget.toolResultBudget).toBeGreaterThan(4096);
		expect(budget.utilization).toBeGreaterThan(0);
	});

	test("falls back to a deterministic summary without splitting tool call pairs when summarization fails", async () => {
		const manager = new ContextManager();
		const messages = longMessages();
		const result = await manager.compact({
			messages,
			contextWindow: 200,
			keepRecentMessages: 8,
			summarize: async () => { throw new Error("summary unavailable"); },
		});
		expect(result).not.toBeNull();
		expect(result!.summary).toContain("Original critical goal");
		expect(result!.messages[0]?.role).toBe("user");
		expect(String((result!.messages[0] as { content?: string }).content)).toContain("Original critical goal");
		expect(result!.removedCount).toBeGreaterThan(0);
		expect(validateToolMessagePairing(result!.messages).ok).toBe(true);
	});

	test("returns null without a paid summarize call when even the minimum compaction replacement cannot shrink the context", async () => {
		const manager = new ContextManager();
		const messages: ConversationMessage[] = [];
		for (let index = 0; index < 15; index++) {
			messages.push({ role: index % 2 === 0 ? "user" : "assistant", content: `s${index}` });
		}
		let summarizeCalls = 0;
		const result = await manager.compact({
			messages,
			contextWindow: 200,
			keepRecentMessages: 14,
			summarize: async () => {
				summarizeCalls += 1;
				return "summary";
			},
		});
		expect(result).toBeNull();
		expect(summarizeCalls).toBe(0);
	});

	test("discards a paid compaction result when the realized replacement makes zero or negative token progress", async () => {
		const manager = new ContextManager();
		const messages: ConversationMessage[] = [];
		for (let index = 0; index < 15; index++) {
			messages.push({ role: index % 2 === 0 ? "user" : "assistant", content: `s${index} ${"detail ".repeat(40)}` });
		}
		let summarizeCalls = 0;
		const result = await manager.compact({
			messages,
			keepRecentMessages: 14,
			summarize: async () => {
				summarizeCalls += 1;
				return "verbose summary that costs far more than the removed context ".repeat(80);
			},
		});
		expect(result).toBeNull();
		expect(summarizeCalls).toBe(1);
	});

	test("auto-compacts inside AgentCore, records observable token changes, and does not execute tools while compacting", async () => {
		const root = tempDir("yc-context-store-");
		const cwd = tempDir("yc-context-work-");
		const store = new SessionStore(path.join(root, "sessions"));
		const tools = executor();
		let sawSummaryRequest = false;
		let sawCompactedPrompt = false;
		const providers: CoreProviderAdapter = {
			resolveModel: () => ({
				provider: { id: "mock", name: "Mock", protocol: "openai", baseUrl: "http://127.0.0.1", models: [{ id: "m" }], defaultModel: "m" },
				model: "m",
				qualified: "mock::m",
				contextWindow: 200,
				meta: { id: "m", contextWindow: 200 },
				efforts: ["off", "medium"],
			}),
			async streamStep(options) {
				const first = options.messages[0];
				const serialized = JSON.stringify(options.messages);
				if (first?.role === "user" && typeof first.content === "string" && first.content.includes("Summarize this coding conversation")) {
					sawSummaryRequest = true;
					expect(serialized).toContain("Original critical goal");
					return { text: "summary preserving the original goal and completed file read", reasoning: "", toolCalls: [], usage: { inputTokens: 500, outputTokens: 20 } };
				}
				if (serialized.includes("[Context compacted]")) sawCompactedPrompt = true;
				return { text: "continued after compaction", reasoning: "", toolCalls: [], usage: { inputTokens: 100, outputTokens: 10 } };
			},
		};
		const core = new AgentCore({
			store,
			providers,
			tools,
			permissionFactory: () => ({ decide: async () => ({ allowed: true, scope: "once" }) }),
			autoCompact: true,
			keepRecentMessagesAfterCompaction: 8,
		});
		const events: Array<Record<string, unknown>> = [];
		core.onEvent((event) => {
			if (event.type === "context.compacted") events.push(event as unknown as Record<string, unknown>);
		});
		const session = core.createSession({ cwd });
		for (const message of longMessages()) store.appendMessage(session, message);
		const result = await core.prompt(session.id, "continue the verifier");
		expect(result.stopReason).toBe("end_turn");
		expect(result.text).toBe("continued after compaction");
		expect(sawSummaryRequest).toBe(true);
		expect(sawCompactedPrompt).toBe(true);
		expect(tools.executions).toBe(0);
		const completed = events.find((event) => event.status === "completed");
		expect(completed).toBeTruthy();
		expect(Number(completed?.beforeTokens)).toBeGreaterThan(Number(completed?.afterTokens));
		expect(session.compactionCount).toBe(1);
		expect(validateToolMessagePairing(session.messages).ok).toBe(true);
		core.close();
	});

	test("merges deterministic files, errors, plan state, and user constraints into model-backed compaction", async () => {
		const manager = new ContextManager();
		const messages = longMessages();
		messages.splice(2, 0, { role: "user", content: "Important constraint: never edit the production desktop client." });
		messages.splice(4, 0,
			{ role: "assistant", content: "", toolCalls: [{ id: "todo-call", name: "todo_write", argumentsJson: JSON.stringify({ todos: [{ content: "verify compaction", status: "in_progress" }] }) }] },
			{ role: "tool", toolCallId: "todo-call", name: "todo_write", content: "1. [in_progress] verify compaction" },
		);
		const result = await manager.compact({
			messages,
			contextWindow: 20000,
			keepRecentMessages: 8,
			summarize: async () => "model-only summary without structured details",
		});
		expect(result).not.toBeNull();
		const replacement = String(result!.messages[0]?.content ?? "");
		expect(replacement).toContain("model-only summary");
		expect(replacement).toContain("never edit the production desktop client");
		expect(replacement).toContain("Files mentioned or modified");
		expect(replacement).toContain("a.txt");
		expect(replacement).toContain("verify compaction");
		expect(validateToolMessagePairing(result!.messages).ok).toBe(true);
	});

	test("folds very large preserved tool outputs so compaction converges", async () => {
		const manager = new ContextManager();
		const messages = longMessages();
		// Use token-dense structured output rather than a repeated single letter:
		// long runs of one character compress extremely well in real BPE tokenizers
		// and therefore should not force context folding by themselves.
		const denseOutput = Array.from({ length: 1500 }, (_, index) =>
			`{"id":${index},"key":"value-${index % 19}","flags":[true,false,null],"checksum":"${(index * 2654435761).toString(36)}"}`,
		).join("\n");
		messages.push(
			{ role: "assistant", content: "", toolCalls: [{ id: "huge-read", name: "read_file", argumentsJson: JSON.stringify({ path: "huge.log" }) }] },
			{ role: "tool", toolCallId: "huge-read", name: "read_file", content: `head\n${denseOutput}\ntail` },
		);
		const before = messages.reduce((total, message) => total + message.content.length, 0);
		const result = await manager.compact({
			messages,
			contextWindow: 20000,
			keepRecentMessages: 8,
			summarize: async () => "summary",
		});
		expect(result).not.toBeNull();
		const folded = result!.messages.find((message) => message.role === "tool" && message.toolCallId === "huge-read");
		expect(folded?.content).toContain("large tool output folded");
		expect(folded?.content.length).toBeLessThan(8000);
		const after = result!.messages.reduce((total, message) => total + message.content.length, 0);
		expect(after).toBeLessThan(before);
		expect(validateToolMessagePairing(result!.messages).ok).toBe(true);
	});

	test("injects ephemeral task state and todos into model requests without persisting it", async () => {
		const root = tempDir("yc-context-state-");
		const cwd = tempDir("yc-context-state-work-");
		const store = new SessionStore(path.join(root, "sessions"));
		let sawTaskState = false;
		const providers: CoreProviderAdapter = {
			resolveModel: () => ({
				provider: { id: "mock", name: "Mock", protocol: "openai", baseUrl: "http://127.0.0.1", models: [{ id: "m" }], defaultModel: "m" },
				model: "m",
				qualified: "mock::m",
				contextWindow: 128000,
				meta: { id: "m", contextWindow: 128000 },
				efforts: ["off", "medium"],
			}),
			async streamStep(options) {
				// The ephemeral state reaches the model inside the trailing user
				// message (merged wire format): either as a separate taskState-marked
				// message when the tail is a tool result, or merged into the trailing
				// user message's content at step 0. Either way the marker text and the
				// current todo content must be visible to the model.
				const serialized = JSON.stringify(options.messages);
				const taskStateVisible = options.messages.some((message) =>
					message.metadata?.taskState === true
					|| (message.role === "user" && typeof message.content === "string" && message.content.includes("[Yanhuo task state")));
				if (taskStateVisible && serialized.includes("finish the parser") && serialized.includes("run the focused tests")) sawTaskState = true;
				return { text: "done", reasoning: "", toolCalls: [], usage: { inputTokens: 10, outputTokens: 2 } };
			},
		};
		const core = new AgentCore({
			store,
			providers,
			tools: executor(),
			permissionFactory: () => ({ decide: async () => ({ allowed: true, scope: "once" }) }),
			autoCompact: false,
		});
		const session = core.createSession({ cwd });
		session.todos = [{ content: "run the focused tests", status: "in_progress" }];
		const result = await core.prompt(session.id, "finish the parser");
		expect(result.stopReason).toBe("end_turn");
		expect(sawTaskState).toBe(true);
		expect(session.messages.some((message) => message.metadata?.taskState === true)).toBe(false);
		core.close();
	});
});
