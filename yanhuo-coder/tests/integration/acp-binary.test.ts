import { afterEach, describe, expect, test } from "bun:test";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { YANHUO_VERSION } from "../../packages/shared/src/index";
import { computeSourceFingerprint, fileSha256, readTargetBuildManifest, type BuildManifest } from "../../scripts/source-fingerprint";
import { AcpTestClient, type AcpFrame, type AcpTestClientOptions } from "../helpers/acpClient";
import { openAiChatTextSse, openAiChatToolCallSse, startMockModelServer } from "../helpers/mockModelServer";

const root = path.resolve(import.meta.dirname, "..", "..");

function distBaseDir(): string {
	const override = process.env.YANHUO_BINARY_DIST_DIR?.trim();
	return override ? path.resolve(root, override) : path.join(root, "dist");
}

function binaryArtifact(): { target: string; binary: string; buildHint: string } {
	const distDir = distBaseDir();
	if (process.platform === "win32") {
		return { target: "windows-x64", binary: path.join(distDir, "windows-x64", "yanhuo.exe"), buildHint: "bun run build:windows" };
	}
	if (process.arch === "arm64") {
		return { target: "linux-arm64", binary: path.join(distDir, "linux-arm64", "yanhuo"), buildHint: "bun run build:linux-arm64" };
	}
	return { target: "linux-x64", binary: path.join(distDir, "linux-x64", "yanhuo"), buildHint: "bun run build:linux" };
}

function readCandidateOrDefaultManifest(target: string): BuildManifest | null {
	const override = process.env.YANHUO_BINARY_DIST_DIR?.trim();
	if (!override) return readTargetBuildManifest(root, target);
	const perTargetPath = path.join(distBaseDir(), target, "build-manifest.json");
	if (fs.existsSync(perTargetPath)) {
		try {
			const parsed = JSON.parse(fs.readFileSync(perTargetPath, "utf8")) as BuildManifest;
			if (parsed && parsed.target === target) return parsed;
		} catch {}
	}
	return null;
}

function requireBinary(): string {
	const artifact = binaryArtifact();
	if (!fs.existsSync(artifact.binary)) {
		throw new Error(`compiled binary is missing: ${artifact.binary} — run \`${artifact.buildHint}\` first, then re-run this suite`);
	}
	const stat = fs.statSync(artifact.binary);
	if (!stat.isFile() || stat.size < 1024 * 1024) {
		throw new Error(`compiled binary looks invalid: ${artifact.binary} (${stat.size} bytes) — rebuild with \`${artifact.buildHint}\``);
	}
	const manifest = readCandidateOrDefaultManifest(artifact.target);
	if (!manifest) {
		throw new Error(`compiled binary has no readable build manifest for ${artifact.target} — run \`${artifact.buildHint}\` first`);
	}
	if (manifest.format !== 2 || manifest.version !== YANHUO_VERSION || manifest.sourceHash !== computeSourceFingerprint(root)) {
		throw new Error(`compiled binary is stale relative to current sources — run \`${artifact.buildHint}\` first`);
	}
	if (manifest.artifactHash !== fileSha256(artifact.binary)) {
		throw new Error(`compiled binary hash does not match its build manifest — run \`${artifact.buildHint}\` first`);
	}
	return artifact.binary;
}

const cleanup: Array<() => Promise<void>> = [];

registerTempDirCleanup();

function tempDir(prefix: string): string {
	return makeTempDir(prefix);
}

afterEach(async () => {
	while (cleanup.length) await cleanup.pop()!();
});

function writeConfig(home: string, baseUrl: string): void {
	fs.mkdirSync(home, { recursive: true });
	fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
		version: 3,
		active: { providerId: "mock", model: "m", reasoningEffort: "medium" },
		providers: [{
			id: "mock",
			name: "Mock Provider",
			protocol: "openai-chat",
			baseUrl,
			apiKey: "test-key",
			maxRetries: 0,
			models: [{
				id: "m",
				contextWindow: 128000,
				maxOutputTokens: 4096,
				supportsReasoning: true,
				supportsTools: true,
				supportsParallelToolCalls: true,
			}],
		}],
		mcpServers: {},
		permissionDefaults: { mode: "default", allow: [], deny: [], ask: [] },
		hooks: [],
		memory: { enabled: true, projectFiles: true },
		trustedProjects: [],
		ui: { theme: "system", showReasoning: true },
	}, null, 2));
}

function isolatedLayout(prefix: string): { rootDir: string; agentCwd: string; workspace: string; home: string } {
	const rootDir = tempDir(prefix);
	const agentCwd = path.join(rootDir, "agent-cwd");
	const workspace = path.join(rootDir, "workspace");
	const home = path.join(rootDir, "home");
	fs.mkdirSync(agentCwd, { recursive: true });
	fs.mkdirSync(workspace, { recursive: true });
	fs.mkdirSync(home, { recursive: true });
	cleanup.push(async () => {
		try {
			fs.rmSync(rootDir, { recursive: true, force: true });
		} catch {}
	});
	return { rootDir, agentCwd, workspace, home };
}

function startBinaryClient(layout: { agentCwd: string; home: string }, options: AcpTestClientOptions = {}): AcpTestClient {
	const client = new AcpTestClient(requireBinary(), ["acp"], {
		...options,
		cwd: layout.agentCwd,
		env: { YANHUO_CODER_HOME: layout.home },
	});
	cleanup.push(() => client.close());
	return client;
}

async function initialize(client: AcpTestClient, protocolVersion = 1): Promise<{ protocolVersion: number; agentInfo?: { name?: string; version?: string } }> {
	return client.request("initialize", {
		protocolVersion,
		clientCapabilities: { elicitation: { form: true }, fs: { readTextFile: false, writeTextFile: false }, terminal: false },
	}, 20000) as Promise<{ protocolVersion: number; agentInfo?: { name?: string; version?: string } }>;
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 8000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error(`timed out waiting for ${label}`);
}

describe("compiled binary ACP surface (dist artifact, real spawn)", () => {
	test(`compiled binary artifact exists and is a substantial file (run \`${binaryArtifact().buildHint}\` first if missing)`, () => {
		const binary = requireBinary();
		expect(fs.existsSync(binary)).toBe(true);
	});

	test("initialize, session/new, streaming prompt with permission approval, usage, list, resume, and cross-restart load", async () => {
		const layout = isolatedLayout("yc-bin-acp-main-");
		const modelServer = await startMockModelServer((request) => {
			const body = request.body as { messages?: Array<{ role?: string }>; tools?: unknown[] };
			expect(Array.isArray(body.tools)).toBe(true);
			if (body.messages?.some((message) => message.role === "tool")) {
				return { sse: openAiChatTextSse("created target file", { usage: { prompt_tokens: 31, completion_tokens: 7 } }) };
			}
			const frames = openAiChatToolCallSse([
				{ id: "call-write", name: "write_file", arguments: { path: "target.txt", content: "acp binary\n" }, argumentChunks: 4 },
			], { usage: { prompt_tokens: 20, completion_tokens: 6 } });
			frames.unshift(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "need to write the file" } }] })}\n\n`);
			return { sse: frames };
		});
		cleanup.push(modelServer.close);
		writeConfig(layout.home, modelServer.baseUrl);

		const permissionFrames: AcpFrame[] = [];
		const client = startBinaryClient(layout, {
			permissionOption: "allow_once",
			onServerRequest: (frame) => {
				if (frame.method === "session/request_permission") permissionFrames.push(frame);
			},
		});

		const init = await initialize(client);
		expect(init.protocolVersion).toBe(1);
		expect(init.agentInfo?.name).toBe("Yanhuo Coder");

		const created = await client.request("session/new", { cwd: layout.workspace, mcpServers: [] }, 15000) as {
			sessionId: string;
			configOptions?: Array<{ configId?: string; currentValue?: string }>;
			modes?: { currentModeId?: string };
		};
		expect(created.sessionId).toMatch(/^yc-/);
		expect(created.configOptions?.find((option) => option.configId === "model")?.currentValue).toBe("mock::m");
		expect(created.modes?.currentModeId).toBe("default");

		const prompt = await client.request("session/prompt", {
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "create target.txt" }],
		}, 30000) as { stopReason: string; usage?: { inputTokens?: number; outputTokens?: number } };
		expect(prompt).toMatchObject({ stopReason: "end_turn" });
		expect(fs.readFileSync(path.join(layout.workspace, "target.txt"), "utf8")).toBe("acp binary\n");
		expect(modelServer.requests.length).toBe(2);

		expect(permissionFrames.length).toBeGreaterThan(0);
		const permissionParams = permissionFrames[0]?.params as { options?: Array<{ optionId?: string }>; toolCall?: { toolCallId?: string } };
		expect(permissionParams?.options?.some((option) => option.optionId === "allow_once")).toBe(true);
		expect(typeof permissionParams?.toolCall?.toolCallId).toBe("string");

		expect(client.updatesOfKind("agent_thought_chunk").length).toBeGreaterThan(0);
		expect(client.updatesOfKind("agent_message_chunk").length).toBeGreaterThan(0);
		expect(client.updatesOfKind("tool_call").some((update) => update.status === "in_progress")).toBe(true);
		expect(client.updatesOfKind("tool_call_update").some((update) => update.status === "completed")).toBe(true);
		const liveUsageUpdates = client.updatesOfKind("usage_update");
		expect(liveUsageUpdates.length).toBeGreaterThan(0);
		expect(liveUsageUpdates.some((update) => update.used === 38)).toBe(true);
		expect(client.updatesOfKind("state_update").some((update) => update.state === "idle" && update.stopReason === "end_turn")).toBe(true);

		const sessions = await client.request("session/list", { cwd: layout.workspace }, 10000) as { sessions: Array<{ sessionId: string; title?: string | null }> };
		expect(sessions.sessions.some((session) => session.sessionId === created.sessionId)).toBe(true);

		const modeSwitched = await client.request("session/set_mode", { sessionId: created.sessionId, modeId: "acceptEdits" }, 10000) as {
			configOptions?: Array<{ configId?: string; currentValue?: string }>;
		};
		expect(modeSwitched.configOptions?.find((option) => option.configId === "mode")?.currentValue).toBe("acceptEdits");
		await client.request("session/set_mode", { sessionId: created.sessionId, modeId: "default" }, 10000);

		const resumed = await client.request("session/resume", { sessionId: created.sessionId, cwd: layout.workspace }, 10000) as { sessionId: string };
		expect(resumed.sessionId).toBe(created.sessionId);
		expect(client.updatesOfKind("user_message").length).toBeGreaterThan(0);
		client.validateCleanStdout();

		await client.close();
		const restarted = startBinaryClient(layout, { permissionOption: "allow_once" });
		await initialize(restarted, 2);
		const loaded = await restarted.request("session/load", { sessionId: created.sessionId, cwd: layout.workspace }, 15000) as { sessionId: string };
		expect(loaded.sessionId).toBe(created.sessionId);
		expect(restarted.updatesOfKind("user_message").length).toBeGreaterThan(0);
		expect(restarted.updatesOfKind("tool_call").some((update) => update.status === "completed")).toBe(true);
		expect(JSON.stringify(restarted.updatesOfKind("agent_message_chunk"))).toContain("created target file");
		restarted.validateCleanStdout();
	});

	test("denied permission completes the turn without writing the file", async () => {
		const layout = isolatedLayout("yc-bin-acp-deny-");
		const modelServer = await startMockModelServer((request) => {
			const body = request.body as { messages?: Array<{ role?: string; content?: unknown }> };
			if (body.messages?.some((message) => message.role === "tool")) {
				return { sse: openAiChatTextSse("understood, not writing", { usage: { prompt_tokens: 24, completion_tokens: 5 } }) };
			}
			return {
				sse: openAiChatToolCallSse([
					{ id: "call-write", name: "write_file", arguments: { path: "denied.txt", content: "should not exist\n" }, argumentChunks: 2 },
				], { usage: { prompt_tokens: 12, completion_tokens: 4 } }),
			};
		});
		cleanup.push(modelServer.close);
		writeConfig(layout.home, modelServer.baseUrl);

		const client = startBinaryClient(layout, { permissionOption: "reject_once" });
		await initialize(client);
		const created = await client.request("session/new", { cwd: layout.workspace, mcpServers: [] }, 15000) as { sessionId: string };
		const prompt = await client.request("session/prompt", {
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "create denied.txt" }],
		}, 30000) as { stopReason: string };
		expect(prompt.stopReason).toBe("end_turn");
		expect(fs.existsSync(path.join(layout.workspace, "denied.txt"))).toBe(false);
		expect(client.updatesOfKind("tool_call_update").some((update) => update.status === "failed")).toBe(true);
		expect(JSON.stringify(client.updatesOfKind("tool_call_update"))).toContain("denied");
		client.validateCleanStdout();
	});

	test("session/cancel aborts an in-flight model turn", async () => {
		const layout = isolatedLayout("yc-bin-acp-cancel-");
		const modelServer = await startMockModelServer(() => ({
			sse: openAiChatTextSse("slow answer that never completes in time", { usage: { prompt_tokens: 10, completion_tokens: 4 } }),
			delayMs: 8000,
		}));
		cleanup.push(modelServer.close);
		writeConfig(layout.home, modelServer.baseUrl);

		const client = startBinaryClient(layout, { permissionOption: "allow_once" });
		await initialize(client);
		const created = await client.request("session/new", { cwd: layout.workspace, mcpServers: [] }, 15000) as { sessionId: string };
		const promptPromise = client.request("session/prompt", {
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "slow question" }],
		}, 30000) as Promise<{ stopReason: string }>;
		await waitFor(() => modelServer.requests.length > 0, "model request in flight");
		client.notify("session/cancel", { sessionId: created.sessionId });
		const prompt = await promptPromise;
		expect(prompt.stopReason).toBe("cancelled");
		await waitFor(() => client.updatesOfKind("state_update").some((update) => update.state === "idle" && update.stopReason === "cancelled"), "cancelled idle state");
		client.validateCleanStdout();
	});

	test("session/fork at an AIR message point drops later turns", async () => {
		const layout = isolatedLayout("yc-bin-acp-fork-");
		let finalAnswers = 0;
		const modelServer = await startMockModelServer((request) => {
			const body = request.body as { messages?: Array<{ role?: string }> };
			if (body.messages?.some((message) => message.role === "tool")) {
				finalAnswers += 1;
				return { sse: openAiChatTextSse(`final answer ${finalAnswers}`, { usage: { prompt_tokens: 20, completion_tokens: 5 } }) };
			}
			return {
				sse: openAiChatToolCallSse([
					{ id: "call-write", name: "write_file", arguments: { path: "target.txt", content: "fork test\n" }, argumentChunks: 2 },
				], { usage: { prompt_tokens: 10, completion_tokens: 4 } }),
			};
		});
		cleanup.push(modelServer.close);
		writeConfig(layout.home, modelServer.baseUrl);

		const client = startBinaryClient(layout, { permissionOption: "allow_once" });
		await initialize(client);
		const created = await client.request("session/new", { cwd: layout.workspace, mcpServers: [] }, 15000) as { sessionId: string };
		await client.request("session/prompt", {
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "create target.txt" }],
		}, 30000);
		const firstMessageId = client.updatesOfKind("agent_message_chunk").at(-1)?.messageId;
		expect(typeof firstMessageId).toBe("string");

		await client.request("session/prompt", {
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "second instruction after fork" }],
		}, 30000);
		const forked = await client.request("session/fork", {
			sessionId: created.sessionId,
			cwd: layout.workspace,
			_meta: { jetbrains: { air: { fork: { version: 1, messageId: firstMessageId } } } },
		}, 15000) as { sessionId: string };
		expect(forked.sessionId).not.toBe(created.sessionId);
		await client.waitForFrame((frame) => frame.method === "session/update"
			&& (frame.params as { sessionId?: string; update?: { sessionUpdate?: string } } | undefined)?.sessionId === forked.sessionId
			&& (frame.params as { update?: { sessionUpdate?: string } } | undefined)?.update?.sessionUpdate === "usage_update");

		const replayed = client.updates.filter((row) => row.sessionId === forked.sessionId).map((row) => row.update);
		const replayText = JSON.stringify(replayed);
		expect(replayText).toContain("create target.txt");
		expect(replayText).toContain("final answer 1");
		expect(replayText).not.toContain("second instruction after fork");
		expect(replayText).not.toContain("final answer 2");
		client.validateCleanStdout();
	});

	test("client-injected desktop-format stdio MCP server stays scoped to its session", async () => {
		const layout = isolatedLayout("yc-bin-acp-mcp-");
		const modelServer = await startMockModelServer((request) => {
			const body = request.body as {
				messages?: Array<{ role?: string; content?: unknown }>;
				tools?: Array<{ function?: { name?: string }; name?: string }>;
			};
			const lastUser = [...(body.messages ?? [])].reverse().find((message) => message.role === "user");
			if (typeof lastUser?.content === "string" && lastUser.content.includes("second session")) {
				return { sse: openAiChatTextSse("second session answer", { usage: { prompt_tokens: 12, completion_tokens: 4 } }) };
			}
			if (body.messages?.some((message) => message.role === "tool")) {
				return { sse: openAiChatTextSse("mcp answer", { usage: { prompt_tokens: 22, completion_tokens: 5 } }) };
			}
			return {
				sse: openAiChatToolCallSse([
					{ id: "call-echo", name: "mcp__mock__echo", arguments: { text: "wire" }, argumentChunks: 2 },
				], { usage: { prompt_tokens: 10, completion_tokens: 4 } }),
			};
		});
		cleanup.push(modelServer.close);
		writeConfig(layout.home, modelServer.baseUrl);

		const client = startBinaryClient(layout, { permissionOption: "allow_once" });
		await initialize(client);
		const created = await client.request("session/new", {
			cwd: layout.workspace,
			mcpServers: [{
				name: "mock",
				type: "stdio",
				command: process.execPath,
				args: [path.join(root, "tests", "helpers", "mockMcpServer.ts")],
				env: [{ name: "YANHUO_TEST_ENV", value: "present" }],
			}],
		}, 20000) as { sessionId: string };
		const prompt = await client.request("session/prompt", {
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "use the echo tool" }],
		}, 30000) as { stopReason: string };
		expect(prompt.stopReason).toBe("end_turn");
		const firstBody = modelServer.requests[0]?.body as { tools?: Array<{ function?: { name?: string } }> };
		const firstRequestTools = firstBody.tools ?? [];
		expect(firstRequestTools.some((tool) => tool.function?.name === "mcp__mock__echo")).toBe(true);
		expect(JSON.stringify(client.updatesOfKind("tool_call_update"))).toContain("echo:wire");

		const second = await client.request("session/new", { cwd: layout.workspace, mcpServers: [] }, 15000) as { sessionId: string };
		await client.request("session/prompt", {
			sessionId: second.sessionId,
			prompt: [{ type: "text", text: "second session" }],
		}, 30000);
		const secondRequest = modelServer.requests.at(-1)?.body as { tools?: Array<{ function?: { name?: string } }> };
		expect(secondRequest.tools?.some((tool) => tool.function?.name === "mcp__mock__echo")).not.toBe(true);
		client.validateCleanStdout();
	});

	test("forwards child subagent streaming under the child session id", async () => {
		const layout = isolatedLayout("yc-bin-acp-subagent-");
		const modelServer = await startMockModelServer((request) => {
			const body = request.body as { messages?: Array<{ role?: string; content?: unknown }> };
			const serialized = JSON.stringify(body.messages ?? []);
			if (serialized.includes("You are an exploration subagent")) {
				return { sse: openAiChatTextSse("child findings over acp", { usage: { prompt_tokens: 8, completion_tokens: 4 } }) };
			}
			if (body.messages?.some((message) => message.role === "tool")) {
				return { sse: openAiChatTextSse("parent received child findings", { usage: { prompt_tokens: 12, completion_tokens: 4 } }) };
			}
			return {
				sse: openAiChatToolCallSse([
					{ id: "delegate-acp", name: "delegate_subagent", arguments: { task: "inspect acp forwarding", role: "explore" }, argumentChunks: 2 },
				], { usage: { prompt_tokens: 10, completion_tokens: 4 } }),
			};
		});
		cleanup.push(modelServer.close);
		writeConfig(layout.home, modelServer.baseUrl);

		const client = startBinaryClient(layout, { permissionOption: "allow_once" });
		await initialize(client);
		const created = await client.request("session/new", { cwd: layout.workspace, mcpServers: [] }, 15000) as { sessionId: string };
		const prompt = await client.request("session/prompt", {
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "delegate exploration" }],
		}, 30000) as { stopReason: string };
		expect(prompt.stopReason).toBe("end_turn");
		const announcement = client.updatesOfKind("subagent_update")[0];
		expect(announcement).toBeTruthy();
		const childSessionId = String(announcement?.sessionId ?? "");
		expect(childSessionId).not.toBe("");
		const childTextUpdates = client.updates.filter((row) => row.sessionId === childSessionId && row.update.sessionUpdate === "agent_message_chunk");
		const childText = childTextUpdates.map((row) => String((row.update.content as { text?: unknown } | undefined)?.text ?? "")).join("");
		expect(childText).toBe("child findings over acp");
		client.validateCleanStdout();
	});

	test("JSON-RPC error surface for failed model turns and unknown config options", async () => {
		const layout = isolatedLayout("yc-bin-acp-error-");
		const modelServer = await startMockModelServer(() => ({ status: 500, json: { error: { message: "mock upstream failure" } } }));
		cleanup.push(modelServer.close);
		writeConfig(layout.home, modelServer.baseUrl);

		const client = startBinaryClient(layout, { permissionOption: "allow_once" });
		await initialize(client);
		const created = await client.request("session/new", { cwd: layout.workspace, mcpServers: [] }, 15000) as { sessionId: string };
		await new Promise((resolve) => setImmediate(resolve));
		await expect(client.request("session/set_config_option", {
			sessionId: created.sessionId,
			configId: "does_not_exist",
			value: "x",
		}, 10000)).rejects.toThrow("unknown config option");
		await expect(client.request("session/prompt", {
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "hello" }],
		}, 30000)).rejects.toThrow("mock upstream failure");
		const idleStates = client.updatesOfKind("state_update").filter((update) => update.state === "idle");
		expect(JSON.stringify(idleStates)).toContain("mock upstream failure");
		client.validateCleanStdout();
	});
});
