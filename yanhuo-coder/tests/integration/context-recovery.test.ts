import { afterEach, describe, expect, test } from "bun:test";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
	computeContextBudget,
	validateToolMessagePairing,
} from "../../packages/context/src/index";
import {
	AgentCore,
	type CoreProviderAdapter,
	type CoreToolExecutor,
	type ResolvedModel,
} from "../../packages/core/src/index";
import {
	PermissionService,
	type PermissionAction,
	type PermissionRequestResult,
} from "../../packages/permissions/src/index";
import { SessionStore } from "../../packages/sessions/src/index";
import { readAllJournalEvents } from "../../packages/sessions/src/journal";
import { readSnapshotFile } from "../../packages/sessions/src/snapshot";
import type {
	AgentEvent,
	ConversationMessage,
	ModelStepResult,
	SessionRecord,
	ToolDefinition,
} from "../../packages/shared/src/index";
import { createWorkspaceToolRegistry } from "../../packages/tools/src/index";

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	while (cleanup.length) {
		const task = cleanup.pop()!;
		try {
			await task();
		} catch {}
	}
});

registerTempDirCleanup();

function tempDir(prefix: string): string {
	return makeTempDir(prefix);
}

function stripVolatile(session: SessionRecord): Record<string, unknown> {
	const clone = JSON.parse(JSON.stringify(session)) as Record<string, unknown>;
	delete clone.updatedAt;
	return clone;
}

function makeResolvedModel(id: string, contextWindow: number, efforts: ResolvedModel["efforts"] = ["off", "medium"]): ResolvedModel {
	return {
		provider: {
			id: "mock",
			name: "Mock",
			protocol: "openai",
			baseUrl: "http://127.0.0.1",
			models: [{ id, contextWindow }],
			defaultModel: id,
		},
		model: id,
		qualified: `mock::${id}`,
		contextWindow,
		meta: { id, contextWindow },
		efforts,
	};
}

const readDef: ToolDefinition = {
	name: "read_file",
	description: "Read a file",
	inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
	readOnly: true,
};

const writeDef: ToolDefinition = {
	name: "write_file",
	description: "Write a file",
	inputSchema: {
		type: "object",
		properties: { path: { type: "string" }, content: { type: "string" } },
		required: ["path", "content"],
	},
	write: true,
};

const todoDef: ToolDefinition = {
	name: "todo_write",
	description: "Update plan",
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

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 15));
	}
	throw new Error(`timed out waiting for ${label}`);
}

describe("Context, permissions, and session recovery formal regression", () => {
	test("1. multi-compaction long session preserves critical constraints, latest requirements, tool pairing, and folded large outputs", async () => {
		const root = tempDir("yc-ctx-multi-");
		const cwd = tempDir("yc-ctx-multi-work-");
		const store = new SessionStore(path.join(root, "sessions"));

		const modelPayloads: string[] = [];
		let summaryCalls = 0;
		let readCount = 0;
		const compactionEvents: Array<{ status: string; beforeTokens?: number; afterTokens?: number; error?: string }> = [];

		const tools: CoreToolExecutor = {
			definitions: () => [readDef, todoDef],
			getDefinition: (name) => (name === "read_file" ? readDef : name === "todo_write" ? todoDef : undefined),
			async execute(name, input) {
				if (name === "todo_write") return { output: JSON.stringify(input.todos ?? []) };
				readCount += 1;
				const target = String(input.path ?? `log-${readCount}.txt`);
				return {
					output: [
						`HEAD_MARKER:${target}`,
						"verbose diagnostic trace line\n".repeat(450),
						`TAIL_MARKER:${target}`,
					].join("\n"),
				};
			},
		};

		const providers: CoreProviderAdapter = {
			resolveModel: () => makeResolvedModel("small-window", 5000, ["off"]),
			async streamStep(options) {
				const serialized = JSON.stringify(options.messages);
				if (serialized.includes("Summarize this coding conversation")) {
					summaryCalls += 1;
					// Deliberately lossy model summary to verify deterministic state retention carries constraints forward.
					return {
						text: `model summary #${summaryCalls}: continued work`,
						reasoning: "",
						toolCalls: [],
						usage: { inputTokens: 200, outputTokens: 20 },
					};
				}
				modelPayloads.push(serialized);
				const last = options.messages.filter((m) => m.metadata?.taskState !== true).at(-1);
				if (last?.role === "tool") {
					return {
						text: `processed tool ${last.toolCallId} cleanly`,
						reasoning: "",
						toolCalls: [],
						usage: { inputTokens: 300, outputTokens: 25 },
					};
				}
				const userText = last?.role === "user" ? (typeof last.content === "string" ? last.content : last.content.map((part) => part.type === "text" ? part.text : "").join("\n")) : "";
				const inspectMatch = userText.match(/inspect file (\d+)/);
				if (inspectMatch) {
					return {
						text: "",
						reasoning: "",
						toolCalls: [{
							id: `read-call-${inspectMatch[1]}`,
							name: "read_file",
							argumentsJson: JSON.stringify({ path: `src/module-${inspectMatch[1]}.ts` }),
						}],
						usage: { inputTokens: 250, outputTokens: 20 },
					};
				}
				if (userText.includes("record plan")) {
					return {
						text: "",
						reasoning: "",
						toolCalls: [{
							id: "todo-plan-1",
							name: "todo_write",
							argumentsJson: JSON.stringify({
								todos: [
									{ content: "audit parser tokens", status: "completed" },
									{ content: "verify zero regression on release", status: "in_progress" },
								],
							}),
						}],
						usage: { inputTokens: 220, outputTokens: 20 },
					};
				}
				return {
					text: "acknowledged step",
					reasoning: "",
					toolCalls: [],
					usage: { inputTokens: 220, outputTokens: 18 },
				};
			},
		};

		const core = new AgentCore({
			store,
			providers,
			tools,
			permissionFactory: () => ({ decide: async () => ({ allowed: true, scope: "once" }) }),
			autoCompact: true,
			keepRecentMessagesAfterCompaction: 6,
			modelInactivityTimeoutMs: 2000,
		});
		cleanup.push(() => core.closeAsync());
		core.onEvent((event) => {
			if (event.type === "context.compacted") {
				compactionEvents.push({
					status: event.status,
					...(event.beforeTokens !== undefined ? { beforeTokens: event.beforeTokens } : {}),
					...(event.afterTokens !== undefined ? { afterTokens: event.afterTokens } : {}),
					...(event.error !== undefined ? { error: event.error } : {}),
				});
			}
		});

		const session = core.createSession({ cwd });
		const initTurn = await core.prompt(
			session.id,
			"Primary goal: migrate the tokenizer safely. Constraint: never alter public wire schemas during migration.",
		);
		expect(initTurn.stopReason).toBe("end_turn");

		const planTurn = await core.prompt(session.id, "record plan");
		expect(planTurn.stopReason).toBe("end_turn");

		const midConstraintTurn = await core.prompt(
			session.id,
			"Hard constraint: must not introduce external npm dependencies and 禁止修改生产配置.",
		);
		expect(midConstraintTurn.stopReason).toBe("end_turn");

		for (let round = 1; round <= 36; round++) {
			const promptText = round % 2 === 0
				? `inspect file ${round} for migration details`
				: `continue tokenizer migration round ${round} with careful validation`;
			const turn = await core.prompt(session.id, promptText);
			expect(turn.stopReason).toBe("end_turn");
			expect(validateToolMessagePairing(session.messages).ok).toBe(true);
		}

		// Trigger one more large tool output so active context retains a tool call+result pair after compaction.
		const finalToolTurn = await core.prompt(session.id, "inspect file 99 for release diagnostics");
		expect(finalToolTurn.stopReason).toBe("end_turn");

		const latestReqTurn = await core.prompt(
			session.id,
			"Latest requirement: emit deterministic release diagnostics before exiting.",
		);
		expect(latestReqTurn.stopReason).toBe("end_turn");

		const completedCompactions = compactionEvents.filter((event) => event.status === "completed");
		expect(session.compactionCount ?? 0).toBeGreaterThanOrEqual(3);
		expect(completedCompactions.length).toBeGreaterThanOrEqual(3);
		expect(compactionEvents.filter((event) => event.status === "failed")).toEqual([]);
		expect(summaryCalls).toBeGreaterThanOrEqual(3);

		const latestPayload = modelPayloads.at(-1) ?? "";
		expect(latestPayload).toContain("migrate the tokenizer safely");
		expect(latestPayload).toContain("never alter public wire schemas");
		expect(latestPayload).toContain("must not introduce external npm dependencies");
		expect(latestPayload).toContain("禁止修改生产配置");
		expect(latestPayload).toContain("emit deterministic release diagnostics before exiting");
		expect(latestPayload).toContain("verify zero regression on release");
		expect(latestPayload).toContain("[Context compacted]");
		expect(latestPayload).toContain("[Yanhuo task state");
		expect(latestPayload).toContain("src/module-99.ts");

		expect(validateToolMessagePairing(session.messages).ok).toBe(true);
		const toolMessages = session.messages.filter((message) => message.role === "tool");
		expect(toolMessages.length).toBeGreaterThan(0);
		// Every retained tool message stays within tool-result char budget and preserves head/tail markers when truncated.
		expect(toolMessages.every((message) => message.content.length <= 16_500)).toBe(true);
		expect(toolMessages.some((message) => message.content.includes("HEAD_MARKER:src/module-99.ts") && message.content.includes("TAIL_MARKER:src/module-99.ts"))).toBe(true);

		// Also verify ContextManager folds oversized tool outputs when no safe compaction cut exists.
		const uncompactableMessages: ConversationMessage[] = [
			{ role: "user", content: "Inspect giant build log" },
			{
				role: "assistant",
				content: "",
				toolCalls: [{ id: "giant-call", name: "read_file", argumentsJson: JSON.stringify({ path: "giant.log" }) }],
			},
			{
				role: "tool",
				toolCallId: "giant-call",
				name: "read_file",
				content: `GIANT_HEAD\n${"noisy build trace line\n".repeat(400)}GIANT_TAIL`,
			},
			{ role: "assistant", content: "summarized giant build log" },
			{ role: "user", content: "follow up" },
		];
		const { ContextManager } = await import("../../packages/context/src/index");
		const cm = new ContextManager();
		const folded = await cm.compact({
			messages: uncompactableMessages,
			contextWindow: 1600,
			keepRecentMessages: 4,
			summarize: async () => "unused",
		});
		expect(folded).not.toBeNull();
		expect(folded!.messages.some((message) => message.role === "tool" && message.content.includes("large tool output folded for context budget"))).toBe(true);
		expect(validateToolMessagePairing(folded!.messages).ok).toBe(true);

		const reopened = store.open(session.id, { lock: false, recover: false });
		expect(reopened).not.toBeNull();
		expect(reopened!.compactionCount ?? 0).toBe(session.compactionCount ?? 0);
		expect(reopened!.messages.length).toBe(session.messages.length);
		expect(validateToolMessagePairing(reopened!.messages).ok).toBe(true);
	}, 30000);

	test("1b. multi-compaction retains late-session critical constraints added after 16+ prior user turns", async () => {
		const root = tempDir("yc-ctx-late-constraint-");
		const cwd = tempDir("yc-ctx-late-constraint-work-");
		const store = new SessionStore(path.join(root, "sessions"));

		const modelPayloads: string[] = [];
		const providers: CoreProviderAdapter = {
			resolveModel: () => makeResolvedModel("small-window", 3_600, ["off"]),
			async streamStep(options) {
				const serialized = JSON.stringify(options.messages);
				if (serialized.includes("Summarize this coding conversation")) {
					return { text: "short summary", reasoning: "", toolCalls: [], usage: { inputTokens: 80, outputTokens: 10 } };
				}
				modelPayloads.push(serialized);
				return {
					text: `ack ${"details ".repeat(35)}`,
					reasoning: "",
					toolCalls: [],
					usage: { inputTokens: 100, outputTokens: 30 },
				};
			},
		};

		const core = new AgentCore({
			store,
			providers,
			tools: {
				definitions: () => [readDef],
				getDefinition: (name) => (name === "read_file" ? readDef : undefined),
				execute: async () => ({ output: "ok" }),
			},
			permissionFactory: () => ({ decide: async () => ({ allowed: true, scope: "once" }) }),
			autoCompact: true,
			keepRecentMessagesAfterCompaction: 4,
			modelInactivityTimeoutMs: 2000,
		});
		cleanup.push(() => core.closeAsync());

		const session = core.createSession({ cwd });
		await core.prompt(session.id, "Initial goal: build release packaging pipeline.");
		// Saturate prior continuationState.userRequirements (>16 entries) across many routine rounds and compactions.
		for (let round = 1; round <= 40; round++) {
			await core.prompt(session.id, `routine step ${round}: check module ${round} ${"padding ".repeat(25)}`);
		}
		// Introduce a brand-new critical constraint late in the session, then run enough turns to compact it.
		await core.prompt(session.id, "Critical late constraint: must never bypass SHA-256 verification and 禁止跳过发布校验.");
		for (let round = 41; round <= 48; round++) {
			await core.prompt(session.id, `follow-up verification step ${round} ${"padding ".repeat(25)}`);
		}
		await core.prompt(session.id, "final release check");

		const finalPayload = modelPayloads.at(-1) ?? "";
		expect(session.compactionCount ?? 0).toBeGreaterThanOrEqual(3);
		expect(finalPayload).toContain("build release packaging pipeline");
		expect(finalPayload).toContain("must never bypass SHA-256 verification");
		expect(finalPayload).toContain("禁止跳过发布校验");
	}, 30000);

	test("2. model switch changes context window budget mid-session and triggers budget recalculation + compaction", async () => {
		const root = tempDir("yc-ctx-switch-");
		const cwd = tempDir("yc-ctx-switch-work-");
		const store = new SessionStore(path.join(root, "sessions"));

		const models: Record<string, ResolvedModel> = {
			"mock::large": makeResolvedModel("large", 128_000, ["off", "medium", "high"]),
			"mock::tight": makeResolvedModel("tight", 3_000, ["off"]),
		};

		const usageWindows: Array<number | null | undefined> = [];
		const compactedEvents: AgentEvent[] = [];

		const tools: CoreToolExecutor = {
			definitions: () => [readDef],
			getDefinition: (name) => (name === "read_file" ? readDef : undefined),
			async execute() {
				// Return 28,000 chars: fits under large model toolResultCharBudget (32768), truncated under tight model (16384).
				return { output: `START:${"A".repeat(28_000)}:END` };
			},
		};

		const providers: CoreProviderAdapter = {
			resolveModel: (qualified) => models[qualified ?? "mock::large"] ?? models["mock::large"]!,
			async streamStep(options) {
				const serialized = JSON.stringify(options.messages);
				if (serialized.includes("Summarize this coding conversation")) {
					return { text: "tight-model summary", reasoning: "", toolCalls: [], usage: { inputTokens: 150, outputTokens: 20 } };
				}
				const last = options.messages.filter((m) => m.metadata?.taskState !== true).at(-1);
				if (last?.role === "tool") {
					return { text: `tool size=${last.content.length}`, reasoning: "", toolCalls: [], usage: { inputTokens: 180, outputTokens: 15 } };
				}
				if (last?.role === "user" && (typeof last.content === "string" ? last.content : "").includes("read oversized")) {
					return {
						text: "",
						reasoning: "",
						toolCalls: [{ id: `read-${Date.now()}-${Math.random()}`, name: "read_file", argumentsJson: JSON.stringify({ path: "big.log" }) }],
						usage: { inputTokens: 160, outputTokens: 15 },
					};
				}
				return { text: `reply on ${options.model} ${"detail ".repeat(45)}`, reasoning: "", toolCalls: [], usage: { inputTokens: 120, outputTokens: 60 } };
			},
		};

		const core = new AgentCore({
			store,
			providers,
			tools,
			permissionFactory: () => ({ decide: async () => ({ allowed: true, scope: "once" }) }),
			autoCompact: true,
			keepRecentMessagesAfterCompaction: 4,
			modelInactivityTimeoutMs: 2000,
		});
		cleanup.push(() => core.closeAsync());
		core.onEvent((event) => {
			if (event.type === "usage.updated") usageWindows.push(event.contextWindow);
			if (event.type === "context.compacted") compactedEvents.push(event);
		});

		const session = core.createSession({ cwd, model: "mock::large", effort: "high" });
		expect(session.contextWindow).toBe(128_000);
		expect(session.effort).toBe("high");

		// Accumulate ~12 turns of history — far below 128k budget, well above 3k budget.
		for (let index = 0; index < 10; index++) {
			const turn = await core.prompt(session.id, `large model round ${index}: ${"specification ".repeat(35)}`);
			expect(turn.stopReason).toBe("end_turn");
		}
		expect(session.compactionCount).toBe(0);

		const largeBudget = computeContextBudget(session.messages, 128_000);
		const tightBudget = computeContextBudget(session.messages, 3_000);
		expect(tightBudget.inputBudget).toBeLessThan(largeBudget.inputBudget);
		expect(tightBudget.compactionThreshold).toBeLessThan(largeBudget.compactionThreshold);
		expect(tightBudget.toolResultBudget).toBeLessThan(largeBudget.toolResultBudget);
		expect(tightBudget.utilization).toBeGreaterThan(largeBudget.utilization);

		// Switch mid-session to tight context window model.
		core.setModel(session.id, "mock::tight");
		expect(session.model).toBe("mock::tight");
		expect(session.contextWindow).toBe(3_000);
		expect(session.effort).toBe("off");

		const afterSwitch = await core.prompt(session.id, "continue after switching to tight model");
		expect(afterSwitch.stopReason).toBe("end_turn");
		expect(session.compactionCount).toBeGreaterThanOrEqual(1);
		expect(compactedEvents.some((event) => event.type === "context.compacted" && event.status === "completed")).toBe(true);
		expect(usageWindows).toContain(128_000);
		expect(usageWindows).toContain(3_000);

		// Tool output char budget also recalculates for tight window: toolResultBudget=4096 -> max 16384 chars.
		const toolTurnTight = await core.prompt(session.id, "read oversized on tight");
		expect(toolTurnTight.stopReason).toBe("end_turn");
		const tightToolMsg = [...session.messages].reverse().find((message) => message.role === "tool");
		expect(tightToolMsg).toBeDefined();
		expect(tightToolMsg!.content.length).toBeLessThanOrEqual(16_384 + 64);

		// Switch back to large model: effort remembered ("high") and contextWindow restored (128_000).
		core.setModel(session.id, "mock::large");
		expect(session.contextWindow).toBe(128_000);
		expect(session.effort).toBe("high");
		const toolTurnLarge = await core.prompt(session.id, "read oversized on large");
		expect(toolTurnLarge.stopReason).toBe("end_turn");
		const largeToolMsg = [...session.messages].reverse().find((message) => message.role === "tool");
		expect(largeToolMsg).toBeDefined();
		expect(largeToolMsg!.content.length).toBeGreaterThan(tightToolMsg!.content.length);
		expect(validateToolMessagePairing(session.messages).ok).toBe(true);
	});

	test("3. permission approval/denial state behaves consistently across cancel and re-entry", async () => {
		const root = tempDir("yc-ctx-perm-");
		const cwd = tempDir("yc-ctx-perm-work-");
		const store = new SessionStore(path.join(root, "sessions"));

		const promptCalls: Array<{ toolName: string; path?: string }> = [];
		let pendingPermissionWait = false;
		let nextDecision: PermissionRequestResult = { allowed: true, scope: "session" };
		let hangPermission = false;
		let slowModelStep = false;

		const writtenFiles = new Map<string, number>();
		const tools: CoreToolExecutor = {
			definitions: () => [writeDef],
			getDefinition: (name) => (name === "write_file" ? writeDef : undefined),
			async execute(_name, input) {
				const target = String(input.path ?? "unknown.txt");
				writtenFiles.set(target, (writtenFiles.get(target) ?? 0) + 1);
				fs.writeFileSync(path.join(cwd, target), String(input.content ?? ""), "utf8");
				return { output: `wrote ${target}` };
			},
		};

		const providers: CoreProviderAdapter = {
			resolveModel: () => makeResolvedModel("m", 64_000),
			async streamStep(options) {
				if (slowModelStep) {
					return new Promise<ModelStepResult>((_resolve, reject) => {
						options.signal.addEventListener("abort", () => reject(options.signal.reason ?? new Error("cancelled")), { once: true });
					});
				}
				const last = options.messages.filter((m) => m.metadata?.taskState !== true).at(-1);
				if (last?.role === "tool") {
					return { text: `tool outcome: ${last.content}`, reasoning: "", toolCalls: [], usage: { inputTokens: 10, outputTokens: 5 } };
				}
				const text = last?.role === "user" ? (typeof last.content === "string" ? last.content : "") : "";
				const match = text.match(/write (\S+)/);
				if (match) {
					return {
						text: "",
						reasoning: "",
						toolCalls: [{
							id: `call-${match[1]}-${Math.random().toString(36).slice(2, 7)}`,
							name: "write_file",
							argumentsJson: JSON.stringify({ path: match[1], content: `data:${text}\n` }),
						}],
						usage: { inputTokens: 10, outputTokens: 5 },
					};
				}
				return { text: "ok", reasoning: "", toolCalls: [], usage: { inputTokens: 10, outputTokens: 5 } };
			},
		};

		const core = new AgentCore({
			store,
			providers,
			tools,
			permissionFactory: (session) => {
				const service = new PermissionService({
					mode: session.mode,
					cwd: session.cwd,
					request: async (request) => {
						promptCalls.push({ toolName: request.toolName, ...(request.path ? { path: request.path } : {}) });
						if (hangPermission) {
							pendingPermissionWait = true;
							return new Promise<PermissionRequestResult>(() => undefined);
						}
						return nextDecision;
					},
				});
				return {
					decide: async (input) => {
						if (service.getMode() !== session.mode) service.setMode(session.mode);
						return service.decide({
							toolName: input.toolName,
							input: input.input,
							action: input.action as PermissionAction,
							...(input.path ? { path: input.path } : {}),
							...(input.command ? { command: input.command } : {}),
							...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
						});
					},
				};
			},
			autoCompact: false,
			modelInactivityTimeoutMs: 5000,
		});
		cleanup.push(() => core.closeAsync());

		const session = core.createSession({ cwd, mode: "default" });

		// 1) Approve `approved.txt` for the whole session.
		nextDecision = { allowed: true, scope: "session" };
		const first = await core.prompt(session.id, "write approved.txt");
		expect(first.stopReason).toBe("end_turn");
		expect(promptCalls).toHaveLength(1);
		expect(writtenFiles.get("approved.txt")).toBe(1);

		// 2) Deny `once-denied.txt` once -> denied, not written, does NOT store session deny.
		nextDecision = { allowed: false, scope: "rejected" };
		const onceDeny = await core.prompt(session.id, "write once-denied.txt");
		expect(onceDeny.stopReason).toBe("end_turn");
		expect(promptCalls).toHaveLength(2);
		expect(writtenFiles.get("once-denied.txt")).toBeUndefined();

		// 3) Deny `always-denied.txt` for the session -> denied and cached for session.
		nextDecision = { allowed: false, scope: "session" };
		const sessionDeny = await core.prompt(session.id, "write always-denied.txt");
		expect(sessionDeny.stopReason).toBe("end_turn");
		expect(promptCalls).toHaveLength(3);
		expect(writtenFiles.get("always-denied.txt")).toBeUndefined();

		// 4) Cancel while waiting for user permission on `cancel-target.txt`.
		hangPermission = true;
		const waitingTurn = core.prompt(session.id, "write cancel-target.txt");
		await waitFor(() => pendingPermissionWait, "permission prompt to enter wait");
		expect(core.cancel(session.id)).toBe(true);
		const cancelledPerm = await waitingTurn;
		expect(cancelledPerm.stopReason).toBe("cancelled");
		expect(writtenFiles.get("cancel-target.txt")).toBeUndefined();
		expect(validateToolMessagePairing(session.messages).ok).toBe(true);
		hangPermission = false;
		pendingPermissionWait = false;
		expect(promptCalls).toHaveLength(4);

		// 5) Cancel during an in-flight model step as well.
		slowModelStep = true;
		const slowTurn = core.prompt(session.id, "slow turn");
		await new Promise((resolve) => setTimeout(resolve, 25));
		expect(core.cancel(session.id)).toBe(true);
		expect((await slowTurn).stopReason).toBe("cancelled");
		slowModelStep = false;

		// 6) Re-entry after cancellations:
		// - `approved.txt` uses existing session allow grant (no new prompt).
		const reApproved = await core.prompt(session.id, "write approved.txt");
		expect(reApproved.stopReason).toBe("end_turn");
		expect(promptCalls).toHaveLength(4);
		expect(writtenFiles.get("approved.txt")).toBe(2);

		// - `always-denied.txt` uses existing session deny grant (no new prompt, still blocked).
		const reAlwaysDenied = await core.prompt(session.id, "write always-denied.txt");
		expect(reAlwaysDenied.stopReason).toBe("end_turn");
		expect(promptCalls).toHaveLength(4);
		expect(writtenFiles.get("always-denied.txt")).toBeUndefined();

		// - `once-denied.txt` WAS only rejected once, so re-entry prompts again and can now be approved.
		nextDecision = { allowed: true, scope: "once" };
		const reOnceDenied = await core.prompt(session.id, "write once-denied.txt");
		expect(reOnceDenied.stopReason).toBe("end_turn");
		expect(promptCalls).toHaveLength(5);
		expect(writtenFiles.get("once-denied.txt")).toBe(1);

		// - `cancel-target.txt` had its permission cancelled (no grant cached), so re-entry prompts cleanly.
		nextDecision = { allowed: true, scope: "once" };
		const reCancelTarget = await core.prompt(session.id, "write cancel-target.txt");
		expect(reCancelTarget.stopReason).toBe("end_turn");
		expect(promptCalls).toHaveLength(6);
		expect(writtenFiles.get("cancel-target.txt")).toBe(1);
		expect(validateToolMessagePairing(session.messages).ok).toBe(true);
	});

	test("4. mid-turn interruption and recovery prevent duplicate execution of completed tools and preserve user edits", async () => {
		const root = tempDir("yc-ctx-interrupt-");
		const cwd = tempDir("yc-ctx-interrupt-work-");
		const sessionsRoot = path.join(root, "sessions");
		const store1 = new SessionStore(sessionsRoot);
		const workspaceTools = createWorkspaceToolRegistry();

		const toolExecutionLog: Array<{ name: string; path?: string }> = [];
		const trackedTools: CoreToolExecutor = {
			definitions: () => workspaceTools.definitions(),
			getDefinition: (name) => workspaceTools.get(name)?.definition,
			async execute(name, input, context) {
				toolExecutionLog.push({ name, ...(typeof input.path === "string" ? { path: input.path } : {}) });
				return workspaceTools.execute(name, input, {
					cwd: context.cwd,
					signal: context.signal,
					sessionId: context.sessionId,
					turnId: context.turnId,
					toolCallId: context.toolCallId,
				});
			},
		};

		// Turn 1 completes `write_file` on app.ts durably.
		let phase = 1;
		const provider1: CoreProviderAdapter = {
			resolveModel: () => makeResolvedModel("m", 64_000),
			async streamStep(options) {
				const last = options.messages.filter((m) => m.metadata?.taskState !== true).at(-1);
				if (phase === 1 && last?.role !== "tool") {
					return {
						text: "",
						reasoning: "",
						toolCalls: [{
							id: "call-completed-write",
							name: "write_file",
							argumentsJson: JSON.stringify({ path: "app.ts", content: "export const version = 1;\n" }),
						}],
						usage: { inputTokens: 20, outputTokens: 10 },
					};
				}
				return { text: "wrote app.ts v1", reasoning: "", toolCalls: [], usage: { inputTokens: 25, outputTokens: 8 } };
			},
		};

		const core1 = new AgentCore({
			store: store1,
			providers: provider1,
			tools: trackedTools,
			permissionFactory: () => ({ decide: async () => ({ allowed: true, scope: "once" }) }),
			autoCompact: false,
		});
		const session = core1.createSession({ cwd });
		const t1 = await core1.prompt(session.id, "create app.ts");
		expect(t1.stopReason).toBe("end_turn");
		expect(toolExecutionLog).toEqual([{ name: "write_file", path: "app.ts" }]);
		expect(fs.readFileSync(path.join(cwd, "app.ts"), "utf8")).toBe("export const version = 1;\n");

		// Now simulate a mid-turn crash during a second turn BEFORE the second tool's durable result is recorded.
		store1.append(session.id, "turn.started", { turnId: "turn-crash", prompt: "modify second.ts" });
		store1.appendMessage(session, { role: "user", content: "create second.ts" });
		store1.appendMessage(session, {
			role: "assistant",
			content: "",
			toolCalls: [{
				id: "call-crashed-write",
				name: "write_file",
				argumentsJson: JSON.stringify({ path: "second.ts", content: "should never be auto-retried\n" }),
			}],
		});
		store1.append(session.id, "tool.started", {
			turnId: "turn-crash",
			toolCallId: "call-crashed-write",
			name: "write_file",
			input: { path: "second.ts", content: "should never be auto-retried\n" },
		});
		store1.recordState(session, "executing_tool", "turn-crash");
		await core1.closeAsync();

		// User manually edits app.ts while the agent was down!
		const userManualContent = "export const version = 1;\n// user manual hotfix must survive recovery\n";
		fs.writeFileSync(path.join(cwd, "app.ts"), userManualContent, "utf8");

		// Reopen with a brand-new SessionStore and AgentCore.
		const store2 = new SessionStore(sessionsRoot);
		const modelSeenHistory: ConversationMessage[][] = [];
		phase = 2;
		const provider2: CoreProviderAdapter = {
			resolveModel: () => makeResolvedModel("m", 64_000),
			async streamStep(options) {
				modelSeenHistory.push(options.messages);
				const last = options.messages.filter((m) => m.metadata?.taskState !== true).at(-1);
				if (last?.role === "tool" && last.name === "read_file") {
					return {
						text: `verified user edit intact: ${last.content.includes("user manual hotfix")}`,
						reasoning: "",
						toolCalls: [],
						usage: { inputTokens: 30, outputTokens: 10 },
					};
				}
				return {
					text: "",
					reasoning: "",
					toolCalls: [{
						id: "call-verify-read",
						name: "read_file",
						argumentsJson: JSON.stringify({ path: "app.ts" }),
					}],
					usage: { inputTokens: 25, outputTokens: 8 },
				};
			},
		};
		const core2 = new AgentCore({
			store: store2,
			providers: provider2,
			tools: trackedTools,
			permissionFactory: () => ({ decide: async () => ({ allowed: true, scope: "once" }) }),
			autoCompact: false,
		});
		cleanup.push(() => core2.closeAsync());

		const recovered = core2.loadSession(session.id, { cwd });
		expect(recovered).not.toBeNull();
		expect(recovered!.status).toBe("interrupted");
		expect(validateToolMessagePairing(recovered!.messages).ok).toBe(true);

		// Neither call-completed-write nor call-crashed-write was re-executed during recovery.
		expect(toolExecutionLog).toEqual([{ name: "write_file", path: "app.ts" }]);
		expect(fs.existsSync(path.join(cwd, "second.ts"))).toBe(false);
		expect(fs.readFileSync(path.join(cwd, "app.ts"), "utf8")).toBe(userManualContent);

		// Verify exact tool messages: call-completed-write kept original non-error result, call-crashed-write got synthetic recovered error.
		const completedTool = recovered!.messages.find((message) => message.role === "tool" && message.toolCallId === "call-completed-write");
		const recoveredTool = recovered!.messages.find((message) => message.role === "tool" && message.toolCallId === "call-crashed-write");
		expect(completedTool?.role === "tool" && completedTool.isError).toBeFalsy();
		expect(recoveredTool?.role === "tool" && recoveredTool.isError).toBe(true);
		expect(recoveredTool?.role === "tool" && recoveredTool.content).toContain("not retried automatically");
		expect(recoveredTool?.role === "tool" && recoveredTool.metadata?.recovered).toBe(true);

		// Follow-up prompt reads app.ts and observes user's manual edit without re-executing earlier writes.
		const followUp = await core2.prompt(session.id, "inspect app.ts after crash recovery");
		expect(followUp.stopReason).toBe("end_turn");
		expect(followUp.text).toBe("verified user edit intact: true");
		expect(toolExecutionLog).toEqual([
			{ name: "write_file", path: "app.ts" },
			{ name: "read_file", path: "app.ts" },
		]);
		expect(fs.readFileSync(path.join(cwd, "app.ts"), "utf8")).toBe(userManualContent);
		expect(modelSeenHistory[0]?.some((message) => message.role === "tool" && message.toolCallId === "call-crashed-write")).toBe(true);
	});

	test("5. large event log recovery, snapshot generation, and journal rotation match full replay identically", () => {
		const root = tempDir("yc-ctx-large-log-");
		const cwd = tempDir("yc-ctx-large-log-work-");
		const sessionsRoot = path.join(root, "sessions");

		const writer = new SessionStore(sessionsRoot, {
			snapshotMaxEvents: 60,
			snapshotMaxJournalBytes: 8 * 1024,
		});
		cleanup.push(() => writer.closeAll());

		const session = writer.create({ cwd, model: "mock::m", title: "large-journal-test" });

		// Generate > 450 journal events across 100+ turns with messages, usage, updates, and turn completions.
		for (let turn = 1; turn <= 90; turn++) {
			writer.append(session.id, "turn.started", { turnId: `t-${turn}`, prompt: `prompt ${turn}` });
			writer.appendMessage(session, { role: "user", content: `user turn ${turn}: ${"payload ".repeat(20)}` });
			if (turn % 5 === 0) {
				const callId = `tc-${turn}`;
				writer.appendMessage(session, {
					role: "assistant",
					content: "",
					toolCalls: [{ id: callId, name: "read_file", argumentsJson: JSON.stringify({ path: `f-${turn}.ts` }) }],
				});
				writer.appendMessage(session, {
					role: "tool",
					toolCallId: callId,
					name: "read_file",
					content: `content of f-${turn}.ts`,
				});
			}
			writer.appendMessage(session, { role: "assistant", content: `assistant turn ${turn}` });
			writer.recordUsage(session, { inputTokens: 15, outputTokens: 7, cachedReadTokens: 2 });
			writer.append(session.id, "turn.completed", { turnId: `t-${turn}`, stopReason: "end_turn" });
			writer.recordState(session, "completed", null);
		}

		// Add post-checkpoint tail events that stay in the active events.jsonl.
		writer.appendMessage(session, { role: "user", content: "post-rotation tail message" });
		writer.recordUsage(session, { inputTokens: 9, outputTokens: 4 });
		writer.updateSession(session, { metadata: { checkpointVerified: true } });

		const snapshotPath = writer.snapshotFile(session.id);
		expect(fs.existsSync(snapshotPath)).toBe(true);
		const snapRead = readSnapshotFile(snapshotPath, session.id);
		expect(snapRead.status).toBe("ok");
		if (snapRead.status !== "ok") throw new Error("expected valid snapshot");

		const segments = writer.archiveSegments(session.id);
		expect(segments.length).toBeGreaterThanOrEqual(3);
		for (let i = 1; i < segments.length; i++) {
			expect(segments[i]!.lastSeq).toBeGreaterThan(segments[i - 1]!.lastSeq);
		}

		// Verify incremental replay across archive segments and post-snapshot tail.
		const fullSince = writer.readEventsSince(session.id, 0);
		expect(fullSince.contiguous).toBe(true);
		expect(fullSince.events.length).toBe(fullSince.latestSeq);
		expect(fullSince.latestSeq).toBeGreaterThan(450);

		const tailSince = writer.readEventsSince(session.id, snapRead.snapshot.seq);
		expect(tailSince.contiguous).toBe(true);
		expect(tailSince.events.length).toBeGreaterThan(0);
		expect(tailSince.events[0]!.seq).toBe(snapRead.snapshot.seq + 1);

		// Simulate torn trailing fragment on the active journal after the latest valid event.
		const activeFile = writer.eventsFile(session.id);
		fs.appendFileSync(activeFile, '{"seq":999999,"kind":"torn-tail-crash');
		writer.closeAll();

		// Compare snapshot+tail reconstruction against full journal replay (snapshots: false).
		const viaSnapshot = new SessionStore(sessionsRoot).open(session.id, { lock: false, recover: false });
		const viaFullReplay = new SessionStore(sessionsRoot, { snapshots: false }).open(session.id, { lock: false, recover: false });
		expect(viaSnapshot).not.toBeNull();
		expect(viaFullReplay).not.toBeNull();
		expect(stripVolatile(viaSnapshot!)).toEqual(stripVolatile(viaFullReplay!));
		expect(viaSnapshot!.messages.at(-1)?.content).toBe("post-rotation tail message");
		expect(viaSnapshot!.metadata?.checkpointVerified).toBe(true);
		expect(validateToolMessagePairing(viaSnapshot!.messages).ok).toBe(true);

		// Subsequent append repairs torn tail cleanly and maintains contiguity.
		const writer2 = new SessionStore(sessionsRoot);
		cleanup.push(() => writer2.closeAll());
		const reopenedForWrite = writer2.open(session.id);
		expect(reopenedForWrite).not.toBeNull();
		const nextEvent = writer2.append(session.id, "state", { status: "idle" });
		expect(nextEvent.seq).toBe(fullSince.latestSeq + 1);
		expect(writer2.readEventsSince(session.id, 0).contiguous).toBe(true);
		writer2.closeAll();

		// Corrupt snapshot.json -> fallback reads full archive+active history with zero loss, and locked open quarantines + rebuilds.
		const expectedAfterIdle = new SessionStore(sessionsRoot, { snapshots: false }).open(session.id, { lock: false, recover: false });
		expect(expectedAfterIdle).not.toBeNull();
		fs.writeFileSync(snapshotPath, '{"format":"yanhuo-coder-session-snapshot-v1","corrupt":true}', "utf8");
		const fallback = new SessionStore(sessionsRoot).open(session.id, { lock: false, recover: false });
		expect(fallback).not.toBeNull();
		expect(stripVolatile(fallback!)).toEqual(stripVolatile(expectedAfterIdle!));

		const healer = new SessionStore(sessionsRoot);
		cleanup.push(() => healer.closeAll());
		expect(healer.open(session.id)).not.toBeNull();
		expect(readSnapshotFile(snapshotPath, session.id).status).toBe("ok");
		expect(fs.readdirSync(healer.sessionDir(session.id)).some((name) => name.startsWith("snapshot.corrupt-"))).toBe(true);
		healer.closeAll();
	}, 30000);

	test("6. cross-process file lock contention rejects concurrent writers and cleanly reclaims + recovers after SIGKILL crash", async () => {
		const root = tempDir("yc-ctx-lock-");
		const cwd = tempDir("yc-ctx-lock-work-");
		const sessionsRoot = path.join(root, "sessions");
		const store = new SessionStore(sessionsRoot);
		const created = store.create({ cwd, model: "mock::m" });
		store.closeAll();

		const sessionsModuleUrl = pathToFileURL(path.resolve("packages/sessions/src/index.ts")).href;
		const holderScript = path.join(root, "holder.ts");
		fs.writeFileSync(
			holderScript,
			[
				`import { SessionStore } from ${JSON.stringify(sessionsModuleUrl)};`,
				`const store = new SessionStore(process.argv[2]!);`,
				`const session = store.open(process.argv[3]!, { cwd: process.argv[4]! });`,
				`if (!session) throw new Error("failed to open session");`,
				`store.appendMessage(session, { role: "user", content: "held by child process" });`,
				`store.appendMessage(session, {`,
				`  role: "assistant",`,
				`  content: "",`,
				`  toolCalls: [{ id: "child-call-1", name: "write_file", argumentsJson: JSON.stringify({ path: "crash.txt", content: "x" }) }],`,
				`});`,
				`store.append(session.id, "tool.started", { turnId: "t-child", toolCallId: "child-call-1", name: "write_file", input: { path: "crash.txt" } });`,
				`store.recordState(session, "executing_tool", "t-child");`,
				`process.stdout.write("LOCKED:" + process.pid + "\\n");`,
				`setInterval(() => undefined, 1000);`,
			].join("\n"),
			"utf8",
		);

		const contenderScript = path.join(root, "contender.ts");
		fs.writeFileSync(
			contenderScript,
			[
				`import { SessionStore } from ${JSON.stringify(sessionsModuleUrl)};`,
				`const store = new SessionStore(process.argv[2]!);`,
				`try {`,
				`  store.open(process.argv[3]!, { cwd: process.argv[4]! });`,
				`  process.stdout.write("UNEXPECTED_OPEN\\n");`,
				`  process.exit(0);`,
				`} catch (error) {`,
				`  process.stderr.write((error instanceof Error ? error.message : String(error)) + "\\n");`,
				`  process.exit(42);`,
				`}`,
			].join("\n"),
			"utf8",
		);

		const holder = spawn(process.execPath, [holderScript, sessionsRoot, created.id, cwd], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		cleanup.push(() => {
			if (holder.exitCode === null && holder.signalCode === null) {
				try {
					holder.kill("SIGKILL");
				} catch {}
			}
		});

		let holderStdout = "";
		let holderStderr = "";
		holder.stdout.on("data", (chunk) => {
			holderStdout += String(chunk);
		});
		holder.stderr.on("data", (chunk) => {
			holderStderr += String(chunk);
		});

		await waitFor(() => holderStdout.includes("LOCKED:"), `child lock holder ready (stderr=${holderStderr})`, 8000);
		const holderPid = Number(holderStdout.match(/LOCKED:(\d+)/)?.[1] ?? 0);
		expect(holderPid).toBeGreaterThan(0);

		// In-process second writer is rejected cleanly while live writer holds lock.
		const localContender = new SessionStore(sessionsRoot);
		expect(() => localContender.open(created.id, { cwd })).toThrow(new RegExp(`already open by process ${holderPid}`));

		// Real second child process is also rejected cleanly.
		const contenderProc = Bun.spawn({
			cmd: [process.execPath, contenderScript, sessionsRoot, created.id, cwd],
			stdout: "pipe",
			stderr: "pipe",
		});
		const [contenderCode, contenderErr] = await Promise.all([
			contenderProc.exited,
			new Response(contenderProc.stderr).text(),
		]);
		expect(contenderCode).toBe(42);
		expect(contenderErr).toContain(`already open by process ${holderPid}`);

		// Read-only peek still works without disturbing lock or mutating the session.
		const peeked = localContender.peek(created.id);
		expect(peeked?.status).toBe("executing_tool");

		// Crash the lock holder brutally with SIGKILL so writer.lock stays stale on disk.
		holder.kill("SIGKILL");
		await new Promise<void>((resolve) => {
			if (holder.exitCode !== null || holder.signalCode !== null) {
				resolve();
				return;
			}
			holder.once("exit", () => resolve());
		});

		const lockFilePath = localContender.lockFile(created.id);
		expect(fs.existsSync(lockFilePath)).toBe(true);
		const staleLock = JSON.parse(fs.readFileSync(lockFilePath, "utf8")) as { pid?: number };
		expect(staleLock.pid).toBe(holderPid);

		// Reclaimer opens the session: stale lock is reclaimed and the crashed tool call is recovered.
		const reclaimer = new SessionStore(sessionsRoot);
		cleanup.push(() => reclaimer.closeAll());
		const recovered = reclaimer.open(created.id, { cwd });
		expect(recovered).not.toBeNull();
		expect(recovered!.status).toBe("interrupted");
		expect(validateToolMessagePairing(recovered!.messages).ok).toBe(true);
		const recoveredTool = recovered!.messages.find((message) => message.role === "tool" && message.toolCallId === "child-call-1");
		expect(recoveredTool?.role === "tool" && recoveredTool.isError).toBe(true);
		expect(recoveredTool?.role === "tool" && recoveredTool.metadata?.recovered).toBe(true);

		const newLock = JSON.parse(fs.readFileSync(lockFilePath, "utf8")) as { pid?: number };
		expect(newLock.pid).toBe(process.pid);

		reclaimer.appendMessage(recovered!, { role: "user", content: "post-crash continuation" });
		reclaimer.closeAll();
		expect(fs.existsSync(lockFilePath)).toBe(false);
	});

	test("7. write failure recovery prevents duplicate or corrupted sequence numbers", () => {
		const root = tempDir("yc-ctx-writefail-");
		const cwd = tempDir("yc-ctx-writefail-work-");
		const sessionsRoot = path.join(root, "sessions");
		const store = new SessionStore(sessionsRoot);
		cleanup.push(() => store.closeAll());

		const session = store.create({ cwd, model: "mock::m" });
		store.appendMessage(session, { role: "user", content: "message 1" });
		store.appendMessage(session, { role: "assistant", content: "reply 1" });
		const eventsFile = store.eventsFile(session.id);
		const seqBeforeFailure = store.lastSeq(session.id);
		expect(seqBeforeFailure).toBe(3);

		// Force append failure by replacing events.jsonl with a directory.
		const savedBytes = fs.readFileSync(eventsFile);
		fs.rmSync(eventsFile);
		fs.mkdirSync(eventsFile);

		expect(() => store.append(session.id, "message.user", { message: { role: "user", content: "failed write" } })).toThrow();
		expect(() => store.append(session.id, "message.user", { message: { role: "user", content: "second failed write" } })).toThrow();
		expect(store.lastSeq(session.id)).toBe(seqBeforeFailure);

		// Restore file with a simulated torn partial write appended at the end.
		fs.rmSync(eventsFile, { recursive: true, force: true });
		fs.writeFileSync(eventsFile, Buffer.concat([savedBytes, Buffer.from('{"seq":4,"id":"evt-torn', "utf8")]));

		// Next durable append must repair the torn tail and claim seq = seqBeforeFailure + 1 with no gaps or duplicates.
		const recovered1 = store.append(session.id, "message.user", { message: { role: "user", content: "recovered 1" } });
		expect(recovered1.seq).toBe(seqBeforeFailure + 1);

		// Also simulate an event written completely without its terminating newline, then append again.
		const unterminatedSeq = recovered1.seq + 1;
		const unterminated = {
			seq: unterminatedSeq,
			id: "evt-no-newline",
			sessionId: session.id,
			at: new Date().toISOString(),
			kind: "message.assistant",
			data: { message: { role: "assistant", content: "finalized orphan" } },
		};
		fs.appendFileSync(eventsFile, JSON.stringify(unterminated), "utf8");

		const recovered2 = store.append(session.id, "message.user", { message: { role: "user", content: "recovered 2" } });
		expect(recovered2.seq).toBe(unterminatedSeq + 1);

		const allEvents = readAllJournalEvents(store.sessionDir(session.id), eventsFile, { sessionId: session.id });
		const seqs = allEvents.map((event) => event.seq);
		expect(seqs).toEqual([1, 2, 3, 4, 5, 6]);
		expect(new Set(seqs).size).toBe(seqs.length);
		expect(store.readEventsSince(session.id, 0).contiguous).toBe(true);

		const reopened = new SessionStore(sessionsRoot).open(session.id, { lock: false, recover: false });
		expect(reopened?.messages.map((message) => message.content)).toEqual([
			"message 1",
			"reply 1",
			"recovered 1",
			"finalized orphan",
			"recovered 2",
		]);
	});

	test("8. summarizer timeout and compaction failure fall back deterministically without losing continuity or crashing turns", async () => {
		const root = tempDir("yc-ctx-fallback-");
		const cwd = tempDir("yc-ctx-fallback-work-");
		const store = new SessionStore(path.join(root, "sessions"));

		let summaryMode: "timeout" | "error" | "empty" = "timeout";
		let summaryAttempts = 0;
		const normalPayloads: string[] = [];
		const compactionStatuses: Array<{ status: string; error?: string }> = [];

		const providers: CoreProviderAdapter = {
			resolveModel: () => makeResolvedModel("tiny", 3_200, ["off"]),
			async streamStep(options) {
				const serialized = JSON.stringify(options.messages);
				if (serialized.includes("Summarize this coding conversation")) {
					summaryAttempts += 1;
					if (summaryMode === "timeout") {
						return new Promise<ModelStepResult>((_resolve, reject) => {
							options.signal.addEventListener("abort", () => reject(options.signal.reason ?? new Error("aborted")), { once: true });
						});
					}
					if (summaryMode === "error") {
						throw new Error("503 summarizer service unavailable");
					}
					return { text: "   \n  ", reasoning: "", toolCalls: [], usage: { inputTokens: 10, outputTokens: 1 } };
				}
				normalPayloads.push(serialized);
				return {
					text: `continued turn ${normalPayloads.length}`,
					reasoning: "",
					toolCalls: [],
					usage: { inputTokens: 100, outputTokens: 20 },
				};
			},
		};

		const core = new AgentCore({
			store,
			providers,
			tools: {
				definitions: () => [readDef],
				getDefinition: (name) => (name === "read_file" ? readDef : undefined),
				execute: async () => ({ output: "ok" }),
			},
			permissionFactory: () => ({ decide: async () => ({ allowed: true, scope: "once" }) }),
			autoCompact: true,
			keepRecentMessagesAfterCompaction: 4,
			modelInactivityTimeoutMs: 60,
		});
		cleanup.push(() => core.closeAsync());
		core.onEvent((event) => {
			if (event.type === "context.compacted") {
				compactionStatuses.push({ status: event.status, ...(event.error ? { error: event.error } : {}) });
			}
		});

		const session = core.createSession({ cwd });
		const seedHistory = (tag: string) => {
			store.appendMessage(session, {
				role: "user",
				content: `Critical goal (${tag}): build deterministic recovery. Constraint: never skip safety checks.`,
			});
			// The seed must overflow the 3200-token window's compaction threshold
			// (~1968 tokens) on its own, independent of estimator drift. Measured with
			// the layered v0.3 estimator this generation is ~2380 tokens.
			for (let i = 0; i < 10; i++) {
				store.appendMessage(session, { role: "user", content: `${tag} user step ${i}: ${"context ".repeat(100)}` });
				store.appendMessage(session, { role: "assistant", content: `${tag} assistant step ${i}: ${"analysis ".repeat(100)}` });
			}
		};

		// (a) Summarizer timeout -> deterministic fallback succeeds, turn finishes cleanly.
		seedHistory("timeout-case");
		summaryMode = "timeout";
		const turnAfterTimeout = await core.prompt(session.id, "continue despite summarizer timeout");
		expect(turnAfterTimeout.stopReason).toBe("end_turn");
		expect(summaryAttempts).toBe(1);
		expect(session.compactionCount).toBe(1);
		const summaryMsg1 = session.messages[0];
		expect(summaryMsg1?.role === "user" && summaryMsg1.metadata?.compaction).toBe(true);
		expect(summaryMsg1?.content).toContain("Deterministic continuation summary (model summarization unavailable):");
		expect(summaryMsg1?.content).toContain("never skip safety checks");
		expect(normalPayloads.at(-1)).toContain("build deterministic recovery");

		// (b) Summarizer throws 503 error -> deterministic fallback succeeds, turn finishes cleanly.
		seedHistory("error-case");
		summaryMode = "error";
		const turnAfterError = await core.prompt(session.id, "continue despite summarizer 503");
		expect(turnAfterError.stopReason).toBe("end_turn");
		expect(summaryAttempts).toBe(2);
		expect(session.compactionCount).toBe(2);
		expect(session.messages[0]?.content).toContain("Deterministic continuation summary (model summarization unavailable):");
		expect(session.messages[0]?.content).toContain("never skip safety checks");

		// (c) Summarizer returns empty string -> deterministic fallback succeeds, turn finishes cleanly.
		seedHistory("empty-case");
		summaryMode = "empty";
		const turnAfterEmpty = await core.prompt(session.id, "continue despite empty summary");
		expect(turnAfterEmpty.stopReason).toBe("end_turn");
		expect(summaryAttempts).toBe(3);
		expect(session.compactionCount).toBe(3);
		expect(session.messages[0]?.content).toContain("Deterministic continuation summary (model summarization unavailable):");

		expect(compactionStatuses.filter((item) => item.status === "completed")).toHaveLength(3);
		expect(validateToolMessagePairing(session.messages).ok).toBe(true);

		// (d) Manual compaction on a session too short to compact returns false and emits failed status without crashing subsequent turns.
		const shortSession = core.createSession({ cwd });
		store.appendMessage(shortSession, { role: "user", content: "hi" });
		const compactedShort = await core.compact(shortSession.id);
		expect(compactedShort).toBe(false);
		expect(compactionStatuses.some((item) => item.status === "failed" && item.error === "no safe compaction boundary")).toBe(true);
		const shortTurn = await core.prompt(shortSession.id, "still responsive");
		expect(shortTurn.stopReason).toBe("end_turn");
	});
});
