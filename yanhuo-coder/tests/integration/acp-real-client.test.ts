import { afterEach, describe, expect, test } from "bun:test";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { AcpTestClient, type AcpFrame } from "../helpers/acpClient";
import { openAiChatTextSse, openAiChatToolCallSse, startMockModelServer } from "../helpers/mockModelServer";

const repoRoot = path.resolve(import.meta.dirname, "..", "..");
const localMcpServerPath = path.resolve(repoRoot, "tests/helpers/localMcpServer.ts");
const mockMcpServerPath = path.resolve(repoRoot, "tests/helpers/mockMcpServer.ts");
const devTsEntryPath = path.resolve(repoRoot, "apps/acp/src/main.ts");
const realAcpAdapterFile = path.resolve(
	import.meta.dirname,
	"../../../paradev-build/packages/chat-runtime/src/harness/acp/acpAdapter.ts",
);

function resolveCompiledBinaryPath(): string {
	const override = process.env.YANHUO_ACP_BINARY?.trim();
	if (override) return path.resolve(override);
	if (process.platform === "win32") return path.join(repoRoot, "dist", "windows-x64", "yanhuo.exe");
	if (process.arch === "arm64") return path.join(repoRoot, "dist", "linux-arm64", "yanhuo");
	return path.join(repoRoot, "dist", "linux-x64", "yanhuo");
}

const compiledBinaryPath = resolveCompiledBinaryPath();
const hasCompiledBinary = fs.existsSync(compiledBinaryPath) && fs.statSync(compiledBinaryPath).isFile();

/**
 * Faithful-mock message normalization for the merged ephemeral task-state wire
 * format. The harness now merges the ephemeral [Yanhuo task state block into a
 * trailing user message (real content first, state trailing after a blank-line
 * separator) instead of always appending a separate user message. A mock that
 * wants to decide from the real user instruction strips the trailing state
 * section; purely-ephemeral messages (the separate-message form used when the
 * conversation tail is a tool result) are dropped wholesale as before.
 */
function withoutTaskState<T extends { role?: string; content?: unknown }>(messages: T[]): T[] {
  return messages
    .map((message) => {
      if (message.role === "user" && typeof message.content === "string") {
        const markerIndex = message.content.indexOf("\n\n[Yanhuo task state");
        if (markerIndex >= 0) return { ...message, content: message.content.slice(0, markerIndex) };
      }
      return message;
    })
    .filter((message) => !(message.role === "user" && typeof message.content === "string" && message.content.includes("[Yanhuo task state")));
}
const hasRealAcpClient = fs.existsSync(realAcpAdapterFile);
const requireRealAcpClient = process.env.YANHUO_REQUIRE_REAL_ACP_CLIENT === "1";

if (!hasRealAcpClient && !requireRealAcpClient) {
	console.warn(`[SKIPPED] paradev-build AcpAdapter not found at ${realAcpAdapterFile} (set YANHUO_REQUIRE_REAL_ACP_CLIENT=1 to enforce)`);
}
if (!hasCompiledBinary && !requireRealAcpClient) {
	console.warn(`[SKIPPED] compiled ACP binary not found at ${compiledBinaryPath} (set YANHUO_ACP_BINARY or YANHUO_REQUIRE_REAL_ACP_CLIENT=1)`);
}

interface LaunchTarget {
	label: "dev-ts" | "compiled-exe";
	command: string;
	args: string[];
	available: boolean;
	missingReason: string;
}

const launchTargets: LaunchTarget[] = [
	{
		label: "dev-ts",
		command: process.execPath,
		args: [devTsEntryPath],
		available: true,
		missingReason: "",
	},
	{
		label: "compiled-exe",
		command: compiledBinaryPath,
		args: ["acp"],
		available: hasCompiledBinary,
		missingReason: `compiled ACP binary not found at ${compiledBinaryPath} — build it or set YANHUO_ACP_BINARY`,
	},
];

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
	while (cleanup.length) await cleanup.pop()!();
});

registerTempDirCleanup();

function tempDir(prefix: string): string {
	return makeTempDir(prefix);
}

function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function readPidFile(pidFile: string): number[] {
	if (!fs.existsSync(pidFile)) return [];
	return fs.readFileSync(pidFile, "utf8")
		.split(/\r?\n/)
		.map((line) => Number(line.trim()))
		.filter((pid) => Number.isInteger(pid) && pid > 0);
}

function writeDualProviderConfig(home: string, primaryBaseUrl: string, secondaryBaseUrl: string): void {
	fs.mkdirSync(home, { recursive: true });
	fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
		version: 3,
		active: { providerId: "mock", model: "m", reasoningEffort: "medium" },
		providers: [
			{
				id: "mock",
				name: "Mock Provider 1",
				protocol: "openai-chat",
				baseUrl: primaryBaseUrl,
				apiKey: "test-key-1",
				maxRetries: 0,
				models: [{
					id: "m",
					contextWindow: 128000,
					maxOutputTokens: 4096,
					supportsReasoning: true,
					supportsTools: true,
					supportsParallelToolCalls: true,
				}],
			},
			{
				id: "mock2",
				name: "Mock Provider 2",
				protocol: "openai-chat",
				baseUrl: secondaryBaseUrl,
				apiKey: "test-key-2",
				maxRetries: 0,
				models: [{
					id: "m2",
					contextWindow: 64000,
					maxOutputTokens: 4096,
					supportsReasoning: true,
					supportsTools: true,
					supportsParallelToolCalls: true,
				}],
			},
		],
		mcpServers: {},
		permissionDefaults: { mode: "default", allow: [], deny: [], ask: [] },
		hooks: [],
		memory: { enabled: true, projectFiles: true },
		trustedProjects: [],
		ui: { theme: "system", showReasoning: true },
	}, null, 2));
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 10000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 15));
	}
	throw new Error(`timed out waiting for ${label}`);
}

async function expectRejects(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
	let caught: unknown = null;
	try {
		await promise;
	} catch (error) {
		caught = error;
	}
	expect(caught).not.toBeNull();
	const message = caught instanceof Error ? caught.message : String(caught);
	expect(message).toMatch(pattern);
}

function sessionUpdatesFor(client: AcpTestClient, sessionId: string, kind?: string): Array<Record<string, unknown>> {
	return client.updates
		.filter((row) => row.sessionId === sessionId)
		.map((row) => row.update)
		.filter((update) => !kind || update.sessionUpdate === kind);
}

function idleCountFor(client: AcpTestClient, sessionId: string): number {
	return sessionUpdatesFor(client, sessionId, "state_update").filter((update) => update.state === "idle").length;
}

async function promptV2AndWaitIdle(client: AcpTestClient, sessionId: string, text: string, timeoutMs = 20000): Promise<string> {
	const idlesBefore = idleCountFor(client, sessionId);
	const response = await client.request("session/prompt", {
		sessionId,
		prompt: [{ type: "text", text }],
	}, timeoutMs) as { messageId?: string; stopReason?: string };
	expect(typeof response.messageId).toBe("string");
	expect(response.stopReason).toBeUndefined();
	expect(sessionUpdatesFor(client, sessionId, "user_message").some((update) => update.messageId === response.messageId)).toBe(true);
	await waitFor(
		() => idleCountFor(client, sessionId) >= idlesBefore + 1,
		`session ${sessionId} idle after "${text}"`,
		timeoutMs,
	);
	return response.messageId!;
}

async function realAcpAdapterClass(): Promise<any> {
	if (!hasRealAcpClient) {
		throw new Error(`paradev-build AcpAdapter is required (YANHUO_REQUIRE_REAL_ACP_CLIENT=1) but missing at ${realAcpAdapterFile}`);
	}
	const module = await import(pathToFileURL(realAcpAdapterFile).href);
	return module.AcpAdapter;
}

async function startHarnessedAdapter(input: {
	AcpAdapter: any;
	target: LaunchTarget;
	cwd: string;
	home: string;
	resumeSessionId?: string;
}) {
	if (!input.target.available) throw new Error(input.target.missingReason);
	const events: Array<Record<string, any>> = [];
	const adapter = new input.AcpAdapter({
		command: input.target.command,
		args: input.target.args,
		cwd: input.cwd,
		env: {
			...process.env,
			YANHUO_CODER_HOME: input.home,
			YANHUO_SUBAGENT_MCP_SCRIPT: mockMcpServerPath,
		},
		defaultModeId: "bypassPermissions",
		forkAtMessage: true,
		protocolVersion: 2,
		startupTimeoutMs: 15000,
		requestTimeoutMs: 10000,
		startOptionsGraceMs: 30,
		shellPollMs: 100,
		resolveAttachment: async () => null,
	});
	const iterable = adapter.start({
		cwd: input.cwd,
		...(input.resumeSessionId ? { resume: { harnessSessionId: input.resumeSessionId } } : {}),
	});
	const reader = (async () => {
		try {
			for await (const event of iterable) events.push(event as Record<string, any>);
		} catch (error) {
			events.push({ kind: "harness_error", error: error instanceof Error ? error.message : String(error) });
		}
	})();
	cleanup.push(async () => {
		await adapter.dispose().catch(() => undefined);
		await reader.catch(() => undefined);
	});
	await waitFor(
		() => events.some((event) => event.kind === "session" && event.session?.status === "idle"),
		`real ACP client (${input.target.label}) session idle`,
		15000,
	);
	return { adapter, events };
}

for (const target of launchTargets) {
	describe(`ACP full protocol matrix [${target.label}]`, () => {
		const skipTarget = !target.available && !requireRealAcpClient;

		test.skipIf(skipTarget)(
			"initialize v1 compatibility, mode/model/provider/effort switching, session/load replay, and clean exit",
			async () => {
				if (!target.available) throw new Error(target.missingReason);
				const cwd = tempDir(`yc-acp-v1-${target.label}-cwd-`);
				const home = tempDir(`yc-acp-v1-${target.label}-home-`);

				const primaryModel = await startMockModelServer(() => ({
					sse: openAiChatTextSse("answered by mock1", { usage: { prompt_tokens: 15, completion_tokens: 4 } }),
				}));
				const secondaryModel = await startMockModelServer(() => ({
					sse: openAiChatTextSse("answered by mock2 high", { usage: { prompt_tokens: 21, completion_tokens: 6 } }),
				}));
				cleanup.push(primaryModel.close, secondaryModel.close);
				writeDualProviderConfig(home, primaryModel.baseUrl, secondaryModel.baseUrl);

				const client = new AcpTestClient(target.command, target.args, {
					cwd: repoRoot,
					env: { YANHUO_CODER_HOME: home },
					permissionOption: "allow_once",
				});
				cleanup.push(() => client.close());
				const pid1 = client.child.pid!;

				const init = await client.request("initialize", {
					protocolVersion: 1,
					clientCapabilities: { elicitation: { form: true }, fs: { readTextFile: false, writeTextFile: false }, terminal: false },
				}, 20000) as { protocolVersion: number; agentInfo?: { name?: string } };
				expect(init.protocolVersion).toBe(1);
				expect(init.agentInfo?.name).toBe("Yanhuo Coder");

				const created = await client.request("session/new", { cwd, mcpServers: [] }, 15000) as {
					sessionId: string;
					configOptions?: Array<{ configId?: string; currentValue?: string }>;
				};
				expect(created.sessionId).toMatch(/^yc-/);
				expect(created.configOptions?.find((o) => o.configId === "model")?.currentValue).toBe("mock::m");
				expect(created.configOptions?.find((o) => o.configId === "reasoning_effort")?.currentValue).toBe("medium");

				// Mode switching
				const modeRes = await client.request("session/set_mode", { sessionId: created.sessionId, modeId: "acceptEdits" }) as {
					configOptions?: Array<{ configId?: string; currentValue?: string }>;
				};
				expect(modeRes.configOptions?.find((o) => o.configId === "mode")?.currentValue).toBe("acceptEdits");
				await client.request("session/set_mode", { sessionId: created.sessionId, modeId: "default" });

				// Provider/model switch + reasoning effort switch
				const modelSwitch = await client.request("session/set_config_option", {
					sessionId: created.sessionId,
					configId: "model",
					value: "mock2::m2",
				}) as { configOptions?: Array<{ configId?: string; currentValue?: string }> };
				expect(modelSwitch.configOptions?.find((o) => o.configId === "model")?.currentValue).toBe("mock2::m2");

				const effortSwitch = await client.request("session/set_config_option", {
					sessionId: created.sessionId,
					configId: "reasoning_effort",
					value: "high",
				}) as { configOptions?: Array<{ configId?: string; currentValue?: string }> };
				expect(effortSwitch.configOptions?.find((o) => o.configId === "reasoning_effort")?.currentValue).toBe("high");

				// Invalid effort must return an error
				await expectRejects(client.request("session/set_config_option", {
					sessionId: created.sessionId,
					configId: "reasoning_effort",
					value: "ultra-invalid",
				}), /invalid reasoning effort/i);

				// Synchronous v1 prompt routes to mock2::m2
				const promptRes = await client.request("session/prompt", {
					sessionId: created.sessionId,
					prompt: [{ type: "text", text: "hello on v1 secondary provider" }],
				}, 20000) as { stopReason?: string; usage?: { inputTokens?: number; outputTokens?: number } };
				expect(promptRes.stopReason).toBe("end_turn");
				expect(promptRes.usage?.inputTokens).toBe(21);
				expect(promptRes.usage?.outputTokens).toBe(6);
				expect(primaryModel.requests.length).toBe(0);
				expect(secondaryModel.requests.length).toBe(1);
				const sentBody = secondaryModel.requests[0]!.body as { model?: string; reasoning_effort?: string };
				expect(sentBody.model).toBe("m2");
				expect(sentBody.reasoning_effort).toBe("high");

				client.validateCleanStdout();
				await client.close();
				await waitFor(() => !isProcessAlive(pid1), `${target.label} v1 process exit`, 5000);

				// Cross-restart session/load on v1
				const reloaded = new AcpTestClient(target.command, target.args, {
					cwd: repoRoot,
					env: { YANHUO_CODER_HOME: home },
					permissionOption: "allow_once",
				});
				cleanup.push(() => reloaded.close());
				const pid2 = reloaded.child.pid!;
				await reloaded.request("initialize", {
					protocolVersion: 1,
					clientCapabilities: { elicitation: { form: true }, fs: { readTextFile: false, writeTextFile: false }, terminal: false },
				}, 20000);
				const loadResult = await reloaded.request("session/load", { sessionId: created.sessionId, cwd, mcpServers: [] }, 15000);
				expect(loadResult).toBeNull();
				const replayedText = JSON.stringify(sessionUpdatesFor(reloaded, created.sessionId));
				expect(replayedText).toContain("hello on v1 secondary provider");
				expect(replayedText).toContain("answered by mock2 high");
				reloaded.validateCleanStdout();
				await reloaded.close();
				await waitFor(() => !isProcessAlive(pid2), `${target.label} v1 reloaded exit`, 5000);
			},
			45000,
		);

		test.skipIf(skipTarget)(
			"v2 async prompt, permission denial & approval, unified diff on edit_file, tool progress, AIR message-point fork, and cross-restart resume",
			async () => {
				if (!target.available) throw new Error(target.missingReason);
				const cwd = tempDir(`yc-acp-v2-${target.label}-cwd-`);
				const home = tempDir(`yc-acp-v2-${target.label}-home-`);

				const modelServer = await startMockModelServer((request) => {
					const body = request.body as { messages?: Array<{ role?: string; content?: unknown; tool_call_id?: string }> };
					const msgs = withoutTaskState(body.messages ?? []);
					const lastUser = [...msgs].reverse().find((m) => m.role === "user");
					const userText = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content ?? "");
					const lastMsg = msgs.at(-1);

					if (userText.includes("STEP1_DENY")) {
						if (lastMsg?.role === "tool") {
							return { sse: openAiChatTextSse("step1 denied cleanly", { usage: { prompt_tokens: 18, completion_tokens: 5 } }) };
						}
						return {
							sse: openAiChatToolCallSse([{
								id: "call-deny",
								name: "write_file",
								arguments: { path: "denied.txt", content: "must not exist\n" },
								argumentChunks: 2,
							}], { usage: { prompt_tokens: 12, completion_tokens: 4 } }),
						};
					}

					if (userText.includes("STEP2_WRITE")) {
						if (lastMsg?.role === "tool") {
							return { sse: openAiChatTextSse("step2 write complete", { usage: { prompt_tokens: 24, completion_tokens: 6 } }) };
						}
						const frames = openAiChatToolCallSse([{
							id: "call-write",
							name: "write_file",
							arguments: { path: "notes.txt", content: "line 1\nline 2 original\nline 3\n" },
							argumentChunks: 3,
						}], { usage: { prompt_tokens: 16, completion_tokens: 5 } });
						frames.unshift(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "writing notes.txt" } }] })}\n\n`);
						return { sse: frames };
					}

					if (userText.includes("STEP3_EDIT")) {
						if (lastMsg?.role === "tool") {
							return { sse: openAiChatTextSse("step3 edit complete", { usage: { prompt_tokens: 28, completion_tokens: 6 } }) };
						}
						return {
							sse: openAiChatToolCallSse([{
								id: "call-edit",
								name: "edit_file",
								arguments: { path: "notes.txt", old_text: "line 2 original", new_text: "line 2 updated" },
								argumentChunks: 2,
							}], { usage: { prompt_tokens: 20, completion_tokens: 5 } }),
						};
					}

					if (userText.includes("STEP4_PROGRESS")) {
						if (lastMsg?.role === "tool") {
							return { sse: openAiChatTextSse("step4 command complete", { usage: { prompt_tokens: 30, completion_tokens: 6 } }) };
						}
						return {
							sse: openAiChatToolCallSse([{
								id: "call-cmd",
								name: "run_command",
								arguments: { command: "echo progress-line-alpha && echo progress-line-beta" },
								argumentChunks: 2,
							}], { usage: { prompt_tokens: 22, completion_tokens: 5 } }),
						};
					}

					return { sse: openAiChatTextSse("unexpected prompt", { usage: { prompt_tokens: 10, completion_tokens: 3 } }) };
				});
				cleanup.push(modelServer.close);
				writeDualProviderConfig(home, modelServer.baseUrl, modelServer.baseUrl);

				const permissionRequests: AcpFrame[] = [];
				const client = new AcpTestClient(target.command, target.args, {
					cwd: repoRoot,
					env: { YANHUO_CODER_HOME: home },
					manualPermissions: true,
					onServerRequest: (frame) => {
						if (frame.method === "session/request_permission") permissionRequests.push(frame);
					},
				});
				cleanup.push(() => client.close());
				const pid1 = client.child.pid!;

				const init = await client.request("initialize", {
					protocolVersion: 2,
					clientCapabilities: { elicitation: { form: true }, fs: { readTextFile: false, writeTextFile: false }, terminal: false },
				}, 20000) as { protocolVersion: number };
				expect(init.protocolVersion).toBe(2);

				const created = await client.request("session/new", { cwd, mcpServers: [] }, 15000) as { sessionId: string };
				await client.request("session/set_mode", { sessionId: created.sessionId, modeId: "default" });

				// STEP 1: Permission DENIAL
				const idles1 = idleCountFor(client, created.sessionId);
				const step1Res = await client.request("session/prompt", {
					sessionId: created.sessionId,
					prompt: [{ type: "text", text: "STEP1_DENY create denied.txt" }],
				}, 15000) as { messageId?: string; stopReason?: string };
				expect(typeof step1Res.messageId).toBe("string");
				expect(step1Res.stopReason).toBeUndefined();
				await waitFor(() => permissionRequests.length >= 1, "step1 permission request");
				client.approvePermission(permissionRequests[0]!.id!, "reject_once");
				await waitFor(() => idleCountFor(client, created.sessionId) >= idles1 + 1, "step1 idle");
				expect(fs.existsSync(path.join(cwd, "denied.txt"))).toBe(false);
				expect(sessionUpdatesFor(client, created.sessionId, "tool_call_update").some(
					(u) => u.toolCallId === "call-deny" && u.status === "failed",
				)).toBe(true);

				// STEP 2: Permission APPROVAL + thought chunk + messageId ordering
				const idles2 = idleCountFor(client, created.sessionId);
				const step2Res = await client.request("session/prompt", {
					sessionId: created.sessionId,
					prompt: [{ type: "text", text: "STEP2_WRITE create notes.txt" }],
				}, 15000) as { messageId?: string };
				const echoIdx = client.frameIndexOf((f) => f.method === "session/update"
					&& (f.params as { update?: { messageId?: unknown } } | undefined)?.update?.messageId === step2Res.messageId);
				const respIdx = client.frameIndexOf((f) => f.id !== undefined && !f.method
					&& (f.result as { messageId?: unknown } | undefined)?.messageId === step2Res.messageId);
				expect(echoIdx).toBeGreaterThanOrEqual(0);
				expect(respIdx).toBeGreaterThan(echoIdx);
				await waitFor(() => permissionRequests.length >= 2, "step2 permission request");
				client.approvePermission(permissionRequests[1]!.id!, "allow_once");
				await waitFor(() => idleCountFor(client, created.sessionId) >= idles2 + 1, "step2 idle");
				expect(fs.readFileSync(path.join(cwd, "notes.txt"), "utf8")).toBe("line 1\nline 2 original\nline 3\n");
				expect(sessionUpdatesFor(client, created.sessionId, "agent_thought_chunk").length).toBeGreaterThan(0);

				// Capture AIR message-point id right after Step 2
				const step2AgentMessageId = sessionUpdatesFor(client, created.sessionId, "agent_message_chunk").at(-1)?.messageId;
				expect(typeof step2AgentMessageId).toBe("string");

				// STEP 3: edit_file with unified diff content
				const idles3 = idleCountFor(client, created.sessionId);
				await client.request("session/prompt", {
					sessionId: created.sessionId,
					prompt: [{ type: "text", text: "STEP3_EDIT update line 2" }],
				}, 15000);
				await waitFor(() => permissionRequests.length >= 3, "step3 permission request");
				client.approvePermission(permissionRequests[2]!.id!, "allow_once");
				await waitFor(() => idleCountFor(client, created.sessionId) >= idles3 + 1, "step3 idle");
				expect(fs.readFileSync(path.join(cwd, "notes.txt"), "utf8")).toBe("line 1\nline 2 updated\nline 3\n");

				const editUpdate = sessionUpdatesFor(client, created.sessionId, "tool_call_update").find(
					(u) => u.toolCallId === "call-edit" && u.status === "completed",
				);
				expect(editUpdate).toBeTruthy();
				const editContent = (editUpdate?.content ?? []) as Array<Record<string, any>>;
				const diffBlock = editContent.find((item) => item.type === "diff");
				expect(diffBlock).toBeTruthy();
				expect(diffBlock?.patch?.format).toBe("unified-diff");
				expect(String(diffBlock?.patch?.text ?? "")).toContain("-line 2 original");
				expect(String(diffBlock?.patch?.text ?? "")).toContain("+line 2 updated");

				// STEP 4: run_command with tool progress chunks
				const idles4 = idleCountFor(client, created.sessionId);
				await client.request("session/prompt", {
					sessionId: created.sessionId,
					prompt: [{ type: "text", text: "STEP4_PROGRESS run echo" }],
				}, 15000);
				await waitFor(() => permissionRequests.length >= 4, "step4 permission request");
				client.approvePermission(permissionRequests[3]!.id!, "allow_once");
				await waitFor(() => idleCountFor(client, created.sessionId) >= idles4 + 1, "step4 idle");
				const progressChunks = sessionUpdatesFor(client, created.sessionId, "tool_call_content_chunk")
					.filter((u) => u.toolCallId === "call-cmd");
				expect(progressChunks.length).toBeGreaterThan(0);
				expect(JSON.stringify(progressChunks)).toContain("progress-line-alpha");

				// AIR message-point fork at Step 2 — must exclude Step 3 & Step 4
				const forked = await client.request("session/fork", {
					sessionId: created.sessionId,
					cwd,
					_meta: { jetbrains: { air: { fork: { version: 1, messageId: step2AgentMessageId } } } },
				}, 15000) as { sessionId: string };
				expect(forked.sessionId).not.toBe(created.sessionId);
				await client.waitForFrame((frame) => frame.method === "session/update"
					&& (frame.params as { sessionId?: string; update?: { sessionUpdate?: string } } | undefined)?.sessionId === forked.sessionId
					&& (frame.params as { update?: { sessionUpdate?: string } } | undefined)?.update?.sessionUpdate === "usage_update");
				const forkReplayJson = JSON.stringify(sessionUpdatesFor(client, forked.sessionId));
				expect(forkReplayJson).toContain("STEP2_WRITE");
				expect(forkReplayJson).toContain("step2 write complete");
				expect(forkReplayJson).not.toContain("STEP3_EDIT");
				expect(forkReplayJson).not.toContain("step3 edit complete");
				expect(forkReplayJson).not.toContain("STEP4_PROGRESS");

				client.validateCleanStdout();
				await client.close();
				await waitFor(() => !isProcessAlive(pid1), `${target.label} v2 process exit`, 5000);

				// Cross-restart session/resume of the forked session
				const resumedClient = new AcpTestClient(target.command, target.args, {
					cwd: repoRoot,
					env: { YANHUO_CODER_HOME: home },
					permissionOption: "allow_once",
				});
				cleanup.push(() => resumedClient.close());
				const pid2 = resumedClient.child.pid!;
				await resumedClient.request("initialize", {
					protocolVersion: 2,
					clientCapabilities: { elicitation: { form: true }, fs: { readTextFile: false, writeTextFile: false }, terminal: false },
				}, 20000);
				const resumed = await resumedClient.request("session/resume", { sessionId: forked.sessionId, cwd }, 15000) as { sessionId: string };
				expect(resumed.sessionId).toBe(forked.sessionId);
				const resumedReplayJson = JSON.stringify(sessionUpdatesFor(resumedClient, forked.sessionId));
				expect(resumedReplayJson).toContain("STEP2_WRITE");
				expect(resumedReplayJson).toContain("step2 write complete");
				expect(resumedReplayJson).not.toContain("STEP3_EDIT");
				resumedClient.validateCleanStdout();
				await resumedClient.close();
				await waitFor(() => !isProcessAlive(pid2), `${target.label} v2 resumed exit`, 5000);
			},
			60000,
		);

		test.skipIf(skipTarget)(
			"session/cancel, queued prompts, concurrent sessions, subagent forwarding, desktop stdio MCP isolation, and zero orphan processes",
			async () => {
				if (!target.available) throw new Error(target.missingReason);
				const cwd = tempDir(`yc-acp-multi-${target.label}-cwd-`);
				const home = tempDir(`yc-acp-multi-${target.label}-home-`);
				const mcpPidFile = path.join(home, "injected-mcp.pids");
				const expectedSha = crypto.createHash("sha256").update("acp-real-mcp").digest("hex");

				let releaseQueueFirst!: () => void;
				const queueFirstGate = new Promise<void>((resolve) => {
					releaseQueueFirst = resolve;
				});
				let queueFirstStarted = false;
				let cancelTurnStarted = false;

				const modelServer = await startMockModelServer(async (request) => {
					const body = request.body as {
						messages?: Array<{ role?: string; content?: unknown }>;
						tools?: Array<{ function?: { name?: string } }>;
					};
					const msgs = withoutTaskState(body.messages ?? []);
					const serialized = JSON.stringify(msgs);
					if (serialized.includes("You are an exploration subagent")) {
						return { sse: openAiChatTextSse("subagent child findings", { usage: { prompt_tokens: 9, completion_tokens: 4 } }) };
					}

					const lastUser = [...msgs].reverse().find((m) => m.role === "user");
					const userText = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content ?? "");
					const lastMsg = msgs.at(-1);

					if (userText.includes("USE_LOCAL_MCP")) {
						if (lastMsg?.role === "tool") {
							return { sse: openAiChatTextSse("mcp hash verified", { usage: { prompt_tokens: 20, completion_tokens: 5 } }) };
						}
						return {
							sse: openAiChatToolCallSse([{
								id: "call-sha",
								name: "mcp__localtools__compute__sha256",
								arguments: { text: "acp-real-mcp" },
								argumentChunks: 2,
							}], { usage: { prompt_tokens: 14, completion_tokens: 4 } }),
						};
					}

					if (userText.includes("SESSION_B_CHECK_NO_MCP")) {
						return { sse: openAiChatTextSse("session B clean", { usage: { prompt_tokens: 10, completion_tokens: 4 } }) };
					}

					if (userText.includes("DELEGATE_CHILD")) {
						if (lastMsg?.role === "tool") {
							return { sse: openAiChatTextSse("parent aggregated child", { usage: { prompt_tokens: 16, completion_tokens: 4 } }) };
						}
						return {
							sse: openAiChatToolCallSse([{
								id: "call-subagent",
								name: "delegate_subagent",
								arguments: { task: "inspect workspace for acp test", role: "explore" },
								argumentChunks: 2,
							}], { usage: { prompt_tokens: 12, completion_tokens: 4 } }),
						};
					}

					if (userText.includes("QUEUE_FIRST")) {
						queueFirstStarted = true;
						await queueFirstGate;
						return { sse: openAiChatTextSse("queue first done", { usage: { prompt_tokens: 12, completion_tokens: 4 } }) };
					}

					if (userText.includes("QUEUE_SECOND")) {
						return { sse: openAiChatTextSse("queue second done", { usage: { prompt_tokens: 12, completion_tokens: 4 } }) };
					}

					if (userText.includes("CANCEL_ME_NOW")) {
						cancelTurnStarted = true;
						return {
							sse: openAiChatTextSse("never-seen-after-cancel", { usage: { prompt_tokens: 12, completion_tokens: 4 } }),
							delayMs: 8000,
						};
					}

					return { sse: openAiChatTextSse("fallback", { usage: { prompt_tokens: 8, completion_tokens: 2 } }) };
				});
				cleanup.push(modelServer.close);
				writeDualProviderConfig(home, modelServer.baseUrl, modelServer.baseUrl);

				const client = new AcpTestClient(target.command, target.args, {
					cwd: repoRoot,
					env: { YANHUO_CODER_HOME: home },
					permissionOption: "allow_once",
				});
				cleanup.push(() => client.close());
				const acpPid = client.child.pid!;

				await client.request("initialize", {
					protocolVersion: 2,
					clientCapabilities: { elicitation: { form: true }, fs: { readTextFile: false, writeTextFile: false }, terminal: false },
				}, 20000);

				// Session A WITH desktop-format stdio MCP injection
				const sessionA = await client.request("session/new", {
					cwd,
					mcpServers: [{
						name: "localtools",
						type: "stdio",
						command: process.execPath,
						args: [localMcpServerPath, "--root", cwd, "--name", "localtools", "--pid-file", mcpPidFile],
						env: [{ name: "YANHUO_MCP_TAG", value: "desktop-injected" }],
					}],
				}, 15000) as { sessionId: string };

				// Session B concurrently WITHOUT MCP servers
				const sessionB = await client.request("session/new", { cwd, mcpServers: [] }, 15000) as { sessionId: string };

				// 1. Desktop stdio MCP works in Session A
				await promptV2AndWaitIdle(client, sessionA.sessionId, "USE_LOCAL_MCP", 20000);
				const sessionATools = ((modelServer.requests[0]?.body as { tools?: Array<{ function?: { name?: string } }> })?.tools ?? [])
					.map((t) => t.function?.name);
				expect(sessionATools).toContain("mcp__localtools__compute__sha256");
				expect(JSON.stringify(sessionUpdatesFor(client, sessionA.sessionId, "tool_call_update"))).toContain(expectedSha);

				// Capture injected MCP child PID
				await waitFor(() => readPidFile(mcpPidFile).length > 0, "injected MCP pid recorded");
				const injectedMcpPids = readPidFile(mcpPidFile);
				expect(injectedMcpPids.some((pid) => isProcessAlive(pid))).toBe(true);

				// 2. Session B is isolated and does NOT receive Session A's MCP tools
				const reqCountBeforeB = modelServer.requests.length;
				await promptV2AndWaitIdle(client, sessionB.sessionId, "SESSION_B_CHECK_NO_MCP", 20000);
				const sessionBTools = ((modelServer.requests[reqCountBeforeB]?.body as { tools?: Array<{ function?: { name?: string } }> })?.tools ?? [])
					.map((t) => t.function?.name);
				expect(sessionBTools).not.toContain("mcp__localtools__compute__sha256");

				// 3. Child subagent streaming updates forwarded under child sessionId
				await promptV2AndWaitIdle(client, sessionA.sessionId, "DELEGATE_CHILD", 20000);
				const announcement = sessionUpdatesFor(client, sessionA.sessionId, "subagent_update")[0];
				expect(announcement).toBeTruthy();
				const caps = announcement?.capabilities as { cancel?: unknown; _meta?: { "sh.superset"?: { prompt?: unknown; background?: unknown } } } | undefined;
				expect(caps?.cancel).toBeTruthy();
				expect(caps?._meta?.["sh.superset"]?.prompt).toBeTruthy();
				expect(caps?._meta?.["sh.superset"]?.background).toBeTruthy();
				const childSessionId = String(announcement?.sessionId ?? "");
				expect(childSessionId).not.toBe("");
				const childText = sessionUpdatesFor(client, childSessionId, "agent_message_chunk")
					.map((u) => String((u.content as { text?: unknown } | undefined)?.text ?? ""))
					.join("");
				expect(childText).toBe("subagent child findings");

				// 4. Queued prompts on Session A + concurrent session/cancel on Session B in the same ACP process
				const aIdlesBefore = idleCountFor(client, sessionA.sessionId);
				const bIdlesBefore = idleCountFor(client, sessionB.sessionId);

				const q1 = await client.request("session/prompt", {
					sessionId: sessionA.sessionId,
					prompt: [{ type: "text", text: "QUEUE_FIRST" }],
				}, 15000) as { messageId?: string };
				await waitFor(() => queueFirstStarted, "QUEUE_FIRST in flight");

				// Queue second prompt on Session A while first is still running
				const q2 = await client.request("session/prompt", {
					sessionId: sessionA.sessionId,
					prompt: [{ type: "text", text: "QUEUE_SECOND" }],
				}, 15000) as { messageId?: string };
				expect(q2.messageId).not.toBe(q1.messageId);
				expect(sessionUpdatesFor(client, sessionA.sessionId, "user_message").some((u) => u.messageId === q2.messageId)).toBe(true);

				// Concurrently start a slow turn on Session B and cancel ONLY Session B
				await client.request("session/prompt", {
					sessionId: sessionB.sessionId,
					prompt: [{ type: "text", text: "CANCEL_ME_NOW" }],
				}, 15000);
				await waitFor(() => cancelTurnStarted, "Session B cancel turn started");
				const cancelStart = Date.now();
				client.notify("session/cancel", { sessionId: sessionB.sessionId });
				await waitFor(() => idleCountFor(client, sessionB.sessionId) >= bIdlesBefore + 1, "Session B cancelled to idle", 5000);
				expect(Date.now() - cancelStart).toBeLessThan(5000);
				const sessionBIdle = sessionUpdatesFor(client, sessionB.sessionId, "state_update").filter((u) => u.state === "idle").at(-1);
				expect(sessionBIdle?.stopReason).toBe("cancelled");
				const sessionBText = sessionUpdatesFor(client, sessionB.sessionId, "agent_message_chunk")
					.map((u) => String((u.content as { text?: unknown } | undefined)?.text ?? ""))
					.join("");
				expect(sessionBText).not.toContain("never-seen-after-cancel");

				// Session A's first prompt is still waiting cleanly, untouched by Session B's cancellation
				expect(idleCountFor(client, sessionA.sessionId)).toBe(aIdlesBefore);
				releaseQueueFirst();
				await waitFor(() => idleCountFor(client, sessionA.sessionId) >= aIdlesBefore + 2, "Session A both queued turns finished", 15000);
				const aChunks = sessionUpdatesFor(client, sessionA.sessionId, "agent_message_chunk")
					.map((u) => String((u.content as { text?: unknown } | undefined)?.text ?? ""))
					.join("");
				const firstPos = aChunks.indexOf("queue first done");
				const secondPos = aChunks.indexOf("queue second done");
				expect(firstPos).toBeGreaterThanOrEqual(0);
				expect(secondPos).toBeGreaterThan(firstPos);

				client.validateCleanStdout();

				// 5. Clean stdin close -> zero orphan ACP process or injected MCP child processes
				await client.close();
				await waitFor(() => !isProcessAlive(acpPid), `${target.label} ACP process exit`, 5000);
				for (const mcpPid of injectedMcpPids) {
					await waitFor(() => !isProcessAlive(mcpPid), `injected MCP pid ${mcpPid} terminated on ACP exit`, 5000);
				}
			},
			60000,
		);
	});
}

describe("real Paradev AcpAdapter end-to-end compatibility (dev-ts + compiled-exe)", () => {
	for (const target of launchTargets) {
		const skipAdapterTest = (!hasRealAcpClient || !target.available) && !requireRealAcpClient;

		test.skipIf(skipAdapterTest)(
			`drives [${target.label}] through mode/config switch, permission denial & approval, edit_file, cancelTurn, subagent MCP, AIR fork, and resume`,
			async () => {
				if (!target.available) throw new Error(target.missingReason);
				const AcpAdapter = await realAcpAdapterClass();
				const cwd = tempDir(`yc-paradev-${target.label}-cwd-`);
				const home = tempDir(`yc-paradev-${target.label}-home-`);

				let slowTurnStarted = false;
				const primaryModel = await startMockModelServer(() => ({
					sse: openAiChatTextSse("primary unexpected", { usage: { prompt_tokens: 10, completion_tokens: 3 } }),
				}));
				const secondaryModel = await startMockModelServer((request) => {
					const body = request.body as { messages?: Array<{ role?: string; content?: unknown }> };
					const msgs = withoutTaskState(body.messages ?? []);
					const lastUser = [...msgs].reverse().find((m) => m.role === "user");
					const userText = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content ?? "");
					const lastMsg = msgs.at(-1);

					if (userText.includes("DENY_FILE")) {
						if (lastMsg?.role === "tool") {
							return { sse: openAiChatTextSse("denied as instructed", { usage: { prompt_tokens: 20, completion_tokens: 4 } }) };
						}
						return {
							sse: openAiChatToolCallSse([{
								id: "call-deny",
								name: "write_file",
								arguments: { path: "blocked.txt", content: "blocked\n" },
								argumentChunks: 2,
							}], { usage: { prompt_tokens: 12, completion_tokens: 4 } }),
						};
					}

					if (userText.includes("WRITE_TARGET")) {
						if (lastMsg?.role === "tool") {
							return { sse: openAiChatTextSse("real client completed", { usage: { prompt_tokens: 30, completion_tokens: 6 } }) };
						}
						return {
							sse: openAiChatToolCallSse([{
								id: "call-write",
								name: "write_file",
								arguments: { path: "target.txt", content: "real client v1\n" },
								argumentChunks: 3,
							}], { usage: { prompt_tokens: 18, completion_tokens: 5 } }),
						};
					}

					if (userText.includes("EDIT_TARGET")) {
						if (lastMsg?.role === "tool") {
							return { sse: openAiChatTextSse("edit turn completed", { usage: { prompt_tokens: 34, completion_tokens: 6 } }) };
						}
						return {
							sse: openAiChatToolCallSse([{
								id: "call-edit",
								name: "edit_file",
								arguments: { path: "target.txt", old_text: "real client v1", new_text: "real client v2" },
								argumentChunks: 2,
							}], { usage: { prompt_tokens: 22, completion_tokens: 5 } }),
						};
					}

					if (userText.includes("CANCEL_SLOW")) {
						slowTurnStarted = true;
						return {
							sse: openAiChatTextSse("never-seen-after-paradev-cancel", { usage: { prompt_tokens: 12, completion_tokens: 4 } }),
							delayMs: 8000,
						};
					}

					return { sse: openAiChatTextSse("unexpected", { usage: { prompt_tokens: 8, completion_tokens: 2 } }) };
				});
				cleanup.push(primaryModel.close, secondaryModel.close);
				writeDualProviderConfig(home, primaryModel.baseUrl, secondaryModel.baseUrl);

				const previousSubagentScript = process.env.YANHUO_SUBAGENT_MCP_SCRIPT;
				process.env.YANHUO_SUBAGENT_MCP_SCRIPT = mockMcpServerPath;
				cleanup.push(async () => {
					if (previousSubagentScript === undefined) delete process.env.YANHUO_SUBAGENT_MCP_SCRIPT;
					else process.env.YANHUO_SUBAGENT_MCP_SCRIPT = previousSubagentScript;
				});

				const first = await startHarnessedAdapter({ AcpAdapter, target, cwd, home });
				expect(await first.adapter.setMode("default")).toBe(true);
				expect(await first.adapter.setConfigOption("model", "mock2::m2")).toBe(true);
				expect(await first.adapter.setConfigOption("reasoning_effort", "high")).toBe(true);

				// 1. Permission decline
				first.adapter.prompt([{ type: "text", text: "DENY_FILE create blocked.txt" }]);
				await waitFor(
					() => first.events.some((e) => e.kind === "item" && e.item?.kind === "approval_request"),
					"first approval request (decline)",
				);
				const firstApproval = first.events.find((e) => e.kind === "item" && e.item?.kind === "approval_request")!.item;
				first.adapter.respondToApproval(firstApproval.id, { type: "decline" });
				await waitFor(
					() => first.events.some((e) => e.kind === "item" && e.item?.kind === "agent_message" && e.item.text?.includes("denied as instructed")),
					"decline turn answer",
				);
				await waitFor(
					() => first.events.at(-1)?.kind === "session" && first.events.at(-1)?.session?.status === "idle"
						|| first.events.filter((e) => e.kind === "turn" && e.turn?.status === "completed").length >= 1,
					"turn 1 completed",
				);
				expect(fs.existsSync(path.join(cwd, "blocked.txt"))).toBe(false);
				expect(primaryModel.requests.length).toBe(0);
				expect(secondaryModel.requests.length).toBeGreaterThanOrEqual(1);

				// Verify subagent MCP tool was injected into the session by Paradev AcpAdapter
				const firstRequestTools = (secondaryModel.requests[0]?.body as { tools?: Array<{ function?: { name?: string } }> }).tools ?? [];
				expect(firstRequestTools.some((tool) => tool.function?.name === "mcp__yanhuo-subagent__echo")).toBe(true);

				// 2. Permission accept + write_file
				const approvalsBefore2 = new Set(
					first.events.filter((e) => e.kind === "item" && e.item?.kind === "approval_request").map((e) => e.item.id),
				);
				first.adapter.prompt([{ type: "text", text: "WRITE_TARGET create target.txt" }]);
				await waitFor(
					() => first.events.some((e) => e.kind === "item" && e.item?.kind === "approval_request" && !approvalsBefore2.has(e.item.id)),
					"second approval request (accept)",
				);
				const secondApproval = first.events.find(
					(e) => e.kind === "item" && e.item?.kind === "approval_request" && !approvalsBefore2.has(e.item.id),
				)!.item;
				first.adapter.respondToApproval(secondApproval.id, { type: "accept" });
				await waitFor(
					() => first.events.some((e) => e.kind === "item" && e.item?.kind === "agent_message" && typeof e.item.agentMessageId === "string" && e.item.text?.includes("real client completed")),
					"write turn answer",
				);
				await waitFor(
					() => first.events.filter((e) => e.kind === "turn" && e.turn?.status === "completed").length >= 2,
					"turn 2 completed",
				);
				expect(fs.readFileSync(path.join(cwd, "target.txt"), "utf8")).toBe("real client v1\n");

				const forkAnchor = first.events
					.map((e) => e.item)
					.find((item) => item?.kind === "agent_message" && typeof item.agentMessageId === "string" && item.text?.includes("real client completed"));
				expect(forkAnchor).toBeTruthy();

				// 3. edit_file with approval
				const approvalsBefore3 = new Set(
					first.events.filter((e) => e.kind === "item" && e.item?.kind === "approval_request").map((e) => e.item.id),
				);
				first.adapter.prompt([{ type: "text", text: "EDIT_TARGET update target.txt" }]);
				await waitFor(
					() => first.events.some((e) => e.kind === "item" && e.item?.kind === "approval_request" && !approvalsBefore3.has(e.item.id)),
					"third approval request (edit)",
				);
				const thirdApproval = first.events.find(
					(e) => e.kind === "item" && e.item?.kind === "approval_request" && !approvalsBefore3.has(e.item.id),
				)!.item;
				first.adapter.respondToApproval(thirdApproval.id, { type: "accept" });
				await waitFor(
					() => first.events.some((e) => e.kind === "item" && e.item?.kind === "agent_message" && e.item.text?.includes("edit turn completed")),
					"edit turn answer",
				);
				await waitFor(
					() => first.events.filter((e) => e.kind === "turn" && e.turn?.status === "completed").length >= 3,
					"turn 3 completed",
				);
				expect(fs.readFileSync(path.join(cwd, "target.txt"), "utf8")).toBe("real client v2\n");

				// 4. cancelTurn on slow turn
				const turnsBeforeCancel = first.events.filter((e) => e.kind === "turn" && e.turn?.status === "running").length;
				first.adapter.prompt([{ type: "text", text: "CANCEL_SLOW" }]);
				await waitFor(
					() => slowTurnStarted && first.events.filter((e) => e.kind === "turn" && e.turn?.status === "running").length > turnsBeforeCancel,
					"slow turn running",
				);
				first.adapter.cancelTurn();
				await waitFor(
					() => first.events.some((e) => e.kind === "turn" && (e.turn?.status === "interrupted" || e.turn?.status === "cancelled")),
					"cancelled turn state",
					10000,
				);

				// 5. AIR message-point fork at Turn 2 (must exclude Turn 3 edit)
				const forkedSessionId = await first.adapter.fork({ upToMessageId: forkAnchor.agentMessageId });
				expect(typeof forkedSessionId).toBe("string");
				const originalSessionId = first.events.find((e) => e.kind === "session" && typeof e.session?.harnessSessionId === "string")?.session.harnessSessionId;
				expect(forkedSessionId).not.toBe(originalSessionId);
				await first.adapter.dispose();

				// 6. Cross-restart resume of forked session via Paradev AcpAdapter
				const resumed = await startHarnessedAdapter({
					AcpAdapter,
					target,
					cwd,
					home,
					resumeSessionId: forkedSessionId!,
				});
				await waitFor(
					() => resumed.events.some((e) => e.kind === "item" && e.item?.kind === "agent_message" && e.item.text?.includes("real client completed")),
					"replayed agent message after fork resume",
				);
				expect(resumed.events.some((e) => e.kind === "item" && e.item?.kind === "user_message")).toBe(true);
				expect(resumed.events.some((e) => e.kind === "item" && e.item?.kind === "agent_message" && e.item.text?.includes("edit turn completed"))).toBe(false);
				expect(resumed.events.some((e) => e.kind === "harness_error")).toBe(false);
				await resumed.adapter.dispose();
			},
			60000,
		);
	}
});
