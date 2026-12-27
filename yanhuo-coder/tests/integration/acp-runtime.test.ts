import { afterEach, describe, expect, test } from "bun:test";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AcpTestClient } from "../helpers/acpClient";
import { MockHttpMcpServer } from "../helpers/mockHttpMcpServer";
import { openAiChatTextSse, openAiChatToolCallSse, startMockModelServer } from "../helpers/mockModelServer";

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

function idleCount(client: AcpTestClient): number {
	return client.updatesOfKind("state_update").filter((update) => update.state === "idle").length;
}

async function promptAndWaitIdle(client: AcpTestClient, sessionId: string, text: string, timeoutMs = 20000): Promise<string> {
	const idlesBefore = idleCount(client);
	const response = await client.request("session/prompt", {
		sessionId,
		prompt: [{ type: "text", text }],
	}, timeoutMs) as { messageId?: string; stopReason?: string };
	expect(typeof response.messageId).toBe("string");
	expect(response.stopReason).toBeUndefined();
	expect(client.updatesOfKind("user_message").some((update) => update.messageId === response.messageId)).toBe(true);
	await client.waitForUpdateCount("state_update", idlesBefore + 1, (update) => update.state === "idle", timeoutMs);
	return response.messageId!;
}

describe("native ACP runtime", () => {
	test("runs the real Agent Core through stdio ACP with a mock model, permission prompt, file write, and resume", async () => {
		const cwd = tempDir("yc-acp-real-cwd-");
		const home = tempDir("yc-acp-real-home-");
		const modelServer = await startMockModelServer((request) => {
			const body = request.body as { messages?: Array<{ role?: string }>; tools?: unknown[] };
			expect(Array.isArray(body.tools)).toBe(true);
			if (body.messages?.some((message) => message.role === "tool")) {
				return { sse: openAiChatTextSse("created target file", { usage: { prompt_tokens: 31, completion_tokens: 7 } }) };
			}
			const frames = openAiChatToolCallSse([
				{ id: "call-write", name: "write_file", arguments: { path: "target.txt", content: "acp runtime\n" }, argumentChunks: 4 },
			], { usage: { prompt_tokens: 20, completion_tokens: 6 } });
			frames.unshift(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "need to write the file" } }] })}\n\n`);
			return { sse: frames };
		});
		cleanup.push(modelServer.close);
		writeConfig(home, modelServer.baseUrl);

		const client = new AcpTestClient(process.execPath, [path.resolve("apps/acp/src/main.ts")], {
			cwd: path.resolve("."),
			env: { YANHUO_CODER_HOME: home },
			permissionOption: "allow_once",
		});
		cleanup.push(() => client.close());

		const initialize = await client.request("initialize", {
			protocolVersion: 2,
			clientCapabilities: { elicitation: { form: true }, fs: { readTextFile: false, writeTextFile: false }, terminal: false },
		}) as { protocolVersion: number; agentInfo?: { name?: string } };
		expect(initialize.protocolVersion).toBe(2);
		expect(initialize.agentInfo?.name).toBe("Yanhuo Coder");

		const created = await client.request("session/new", { cwd, mcpServers: [] }) as {
			sessionId: string;
			configOptions?: Array<{ configId?: string; currentValue?: string }>;
		};
		expect(created.sessionId).toMatch(/^yc-/);
		expect(created.configOptions?.find((option) => option.configId === "model")?.currentValue).toBe("mock::m");

		const promptMessageId = await promptAndWaitIdle(client, created.sessionId, "create target.txt", 20000);
		const echoIndex = client.frameIndexOf((frame) => frame.method === "session/update"
			&& (frame.params as { update?: { messageId?: unknown } } | undefined)?.update?.messageId === promptMessageId);
		const responseIndex = client.frameIndexOf((frame) => frame.id !== undefined && !frame.method
			&& (frame.result as { messageId?: unknown } | undefined)?.messageId === promptMessageId);
		expect(echoIndex).toBeGreaterThanOrEqual(0);
		expect(responseIndex).toBeGreaterThan(echoIndex);
		expect(fs.readFileSync(path.join(cwd, "target.txt"), "utf8")).toBe("acp runtime\n");
		expect(modelServer.requests.length).toBe(2);

		expect(client.updatesOfKind("agent_thought_chunk").length).toBeGreaterThan(0);
		expect(client.updatesOfKind("agent_message_chunk").length).toBeGreaterThan(0);
		expect(client.updatesOfKind("tool_call").some((update) => update.status === "in_progress")).toBe(true);
		expect(client.updatesOfKind("tool_call_update").some((update) => update.status === "completed")).toBe(true);
		const liveUsageUpdates = client.updatesOfKind("usage_update");
		expect(liveUsageUpdates.length).toBeGreaterThan(0);
		expect(liveUsageUpdates.some((update) => update.used === 38)).toBe(true);
		expect(liveUsageUpdates.some((update) => update.used === 64)).toBe(false);

		const resumed = await client.request("session/resume", { sessionId: created.sessionId, cwd }) as { sessionId: string };
		expect(resumed.sessionId).toBe(created.sessionId);
		expect(client.updatesOfKind("user_message").length).toBeGreaterThan(0);
		client.validateCleanStdout();

		await client.close();
		const restarted = new AcpTestClient(process.execPath, [path.resolve("apps/acp/src/main.ts")], {
			cwd: path.resolve("."),
			env: { YANHUO_CODER_HOME: home },
			permissionOption: "allow_once",
		});
		cleanup.push(() => restarted.close());
		await restarted.request("initialize", {
			protocolVersion: 2,
			clientCapabilities: { elicitation: { form: true }, fs: { readTextFile: false, writeTextFile: false }, terminal: false },
		});
		const afterRestart = await restarted.request("session/resume", { sessionId: created.sessionId, cwd }, 10000) as { sessionId: string };
		expect(afterRestart.sessionId).toBe(created.sessionId);
		expect(restarted.updatesOfKind("user_message").length).toBeGreaterThan(0);
		expect(restarted.updatesOfKind("tool_call").some((update) => update.status === "completed")).toBe(true);
		restarted.validateCleanStdout();
	});

	test("forks at an AIR message point without carrying later turns", async () => {
		const cwd = tempDir("yc-acp-fork-cwd-");
		const home = tempDir("yc-acp-fork-home-");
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
		writeConfig(home, modelServer.baseUrl);

		const client = new AcpTestClient(process.execPath, [path.resolve("apps/acp/src/main.ts")], {
			cwd: path.resolve("."),
			env: { YANHUO_CODER_HOME: home },
			permissionOption: "allow_once",
		});
		cleanup.push(() => client.close());
		await client.request("initialize", {
			protocolVersion: 2,
			clientCapabilities: { elicitation: { form: true }, fs: { readTextFile: false, writeTextFile: false }, terminal: false },
		});
		const created = await client.request("session/new", { cwd, mcpServers: [] }) as { sessionId: string };
		await promptAndWaitIdle(client, created.sessionId, "create target.txt", 20000);
		const firstMessageId = client.updatesOfKind("agent_message_chunk").at(-1)?.messageId;
		expect(typeof firstMessageId).toBe("string");

		await promptAndWaitIdle(client, created.sessionId, "second instruction after fork", 20000);
		const forked = await client.request("session/fork", {
			sessionId: created.sessionId,
			cwd,
			_meta: { jetbrains: { air: { fork: { version: 1, messageId: firstMessageId } } } },
		}, 10000) as { sessionId: string };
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

	test("uses client-injected stdio MCP tools only in the session that declared them", async () => {
		const cwd = tempDir("yc-acp-mcp-cwd-");
		const home = tempDir("yc-acp-mcp-home-");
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
		writeConfig(home, modelServer.baseUrl);

		const client = new AcpTestClient(process.execPath, [path.resolve("apps/acp/src/main.ts")], {
			cwd: path.resolve("."),
			env: { YANHUO_CODER_HOME: home },
			permissionOption: "allow_once",
		});
		cleanup.push(() => client.close());
		await client.request("initialize", {
			protocolVersion: 2,
			clientCapabilities: { elicitation: { form: true }, fs: { readTextFile: false, writeTextFile: false }, terminal: false },
		});
		const created = await client.request("session/new", {
			cwd,
			mcpServers: [{
				name: "mock",
				type: "stdio",
				command: process.execPath,
				args: [path.resolve("tests/helpers/mockMcpServer.ts")],
				env: [{ name: "YANHUO_TEST_ENV", value: "present" }],
			}],
		}, 10000) as { sessionId: string };
		await promptAndWaitIdle(client, created.sessionId, "use the echo tool", 20000);
		const firstBody = modelServer.requests[0]?.body as { tools?: Array<{ function?: { name?: string } }> };
		const firstRequestTools = firstBody.tools ?? [];
		expect(firstRequestTools.some((tool) => tool.function?.name === "mcp__mock__echo")).toBe(true);
		expect(client.updatesOfKind("tool_call").length).toBeGreaterThan(0);
		expect(JSON.stringify(client.updatesOfKind("tool_call_update"))).toContain("echo:wire");

		const second = await client.request("session/new", { cwd, mcpServers: [] }, 10000) as { sessionId: string };
		await promptAndWaitIdle(client, second.sessionId, "second session", 20000);
		const secondRequest = modelServer.requests.at(-1)?.body as { tools?: Array<{ function?: { name?: string } }> };
		expect(secondRequest.tools?.some((tool) => tool.function?.name === "mcp__mock__echo")).not.toBe(true);
		client.validateCleanStdout();
	});

	test("accepts a client-injected streamable HTTP MCP server scoped to one ACP session", async () => {
		const cwd = tempDir("yc-acp-http-mcp-cwd-");
		const home = tempDir("yc-acp-http-mcp-home-");
		const mockMcp = await MockHttpMcpServer.start({ responseMode: "sse" });
		cleanup.push(() => mockMcp.close());
		const modelServer = await startMockModelServer((request) => {
			const body = request.body as { messages?: Array<{ role?: string }>; tools?: Array<{ function?: { name?: string } }> };
			if (body.messages?.some((message) => message.role === "tool")) {
				expect(JSON.stringify(body.messages)).toContain("echo:http-wire");
				return { sse: openAiChatTextSse("http mcp finished", { usage: { prompt_tokens: 12, completion_tokens: 4 } }) };
			}
			return {
				sse: openAiChatToolCallSse([
					{ id: "call-http-echo", name: "mcp__remote__echo", arguments: { text: "http-wire" }, argumentChunks: 2 },
				], { usage: { prompt_tokens: 10, completion_tokens: 4 } }),
			};
		});
		cleanup.push(modelServer.close);
		writeConfig(home, modelServer.baseUrl);

		const client = new AcpTestClient(process.execPath, [path.resolve("apps/acp/src/main.ts")], {
			cwd: path.resolve("."),
			env: { YANHUO_CODER_HOME: home },
			permissionOption: "allow_once",
		});
		cleanup.push(() => client.close());
		const initialized = await client.request("initialize", {
			protocolVersion: 2,
			clientCapabilities: { elicitation: { form: true }, fs: { readTextFile: false, writeTextFile: false }, terminal: false },
		}) as { capabilities?: { mcpCapabilities?: { http?: boolean } } };
		expect(initialized.capabilities?.mcpCapabilities?.http).toBe(true);
		const created = await client.request("session/new", {
			cwd,
			mcpServers: [{ name: "remote", type: "streamable-http", url: mockMcp.url }],
		}, 10000) as { sessionId: string };
		await promptAndWaitIdle(client, created.sessionId, "use the HTTP echo tool", 20000);
		const firstBody = modelServer.requests[0]?.body as { tools?: Array<{ function?: { name?: string } }> };
		expect(firstBody.tools?.some((tool) => tool.function?.name === "mcp__remote__echo")).toBe(true);
		expect(JSON.stringify(client.updatesOfKind("tool_call_update"))).toContain("echo:http-wire");
		client.validateCleanStdout();
	});

	test("forwards child subagent streaming updates under the child session id", async () => {
		const cwd = tempDir("yc-acp-subagent-cwd-");
		const home = tempDir("yc-acp-subagent-home-");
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
		writeConfig(home, modelServer.baseUrl);

		const client = new AcpTestClient(process.execPath, [path.resolve("apps/acp/src/main.ts")], {
			cwd: path.resolve("."),
			env: { YANHUO_CODER_HOME: home },
			permissionOption: "allow_once",
		});
		cleanup.push(() => client.close());
		await client.request("initialize", {
			protocolVersion: 2,
			clientCapabilities: { elicitation: { form: true }, fs: { readTextFile: false, writeTextFile: false }, terminal: false },
		});
		const created = await client.request("session/new", { cwd, mcpServers: [] }) as { sessionId: string };
		await promptAndWaitIdle(client, created.sessionId, "delegate exploration", 20000);
		const announcement = client.updatesOfKind("subagent_update")[0];
		expect(announcement).toBeTruthy();
		const capabilities = announcement?.capabilities as { cancel?: unknown; _meta?: { "sh.superset"?: { prompt?: unknown; background?: unknown } } } | undefined;
		expect(capabilities?.cancel).toBeTruthy();
		expect(capabilities?._meta?.["sh.superset"]?.prompt).toBeTruthy();
		expect(capabilities?._meta?.["sh.superset"]?.background).toBeTruthy();
		const childSessionId = String(announcement?.sessionId ?? "");
		expect(childSessionId).not.toBe("");
		const childTextUpdates = client.updates.filter((row) => row.sessionId === childSessionId && row.update.sessionUpdate === "agent_message_chunk");
		const childText = childTextUpdates.map((row) => String((row.update.content as { text?: unknown } | undefined)?.text ?? "")).join("");
		expect(childText).toBe("child findings over acp");
		client.validateCleanStdout();
	});

	test("queues a steering prompt behind the running turn and executes it after the first answer", async () => {
		const cwd = tempDir("yc-acp-steer-cwd-");
		const home = tempDir("yc-acp-steer-home-");
		let releaseFirst!: () => void;
		const firstGate = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		const modelServer = await startMockModelServer(async (request) => {
			if (request.count === 1) {
				await firstGate;
				return { sse: openAiChatTextSse("first answer", { usage: { prompt_tokens: 10, completion_tokens: 4 } }) };
			}
			return { sse: openAiChatTextSse("steered answer", { usage: { prompt_tokens: 12, completion_tokens: 4 } }) };
		});
		cleanup.push(modelServer.close);
		writeConfig(home, modelServer.baseUrl);

		const client = new AcpTestClient(process.execPath, [path.resolve("apps/acp/src/main.ts")], {
			cwd: path.resolve("."),
			env: { YANHUO_CODER_HOME: home },
			permissionOption: "allow_once",
		});
		cleanup.push(() => client.close());
		await client.request("initialize", {
			protocolVersion: 2,
			clientCapabilities: { elicitation: { form: true }, fs: { readTextFile: false, writeTextFile: false }, terminal: false },
		});
		const created = await client.request("session/new", { cwd, mcpServers: [] }) as { sessionId: string };

		const first = await client.request("session/prompt", {
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "first question" }],
		}, 15000) as { messageId?: string; stopReason?: string };
		expect(typeof first.messageId).toBe("string");
		expect(first.stopReason).toBeUndefined();
		const inFlightDeadline = Date.now() + 8000;
		while (modelServer.requests.length < 1) {
			if (Date.now() > inFlightDeadline) throw new Error("timed out waiting for the first model request");
			await new Promise((resolve) => setTimeout(resolve, 15));
		}

		const steered = await client.request("session/prompt", {
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "steering question" }],
		}, 15000) as { messageId?: string; stopReason?: string };
		expect(typeof steered.messageId).toBe("string");
		expect(steered.messageId).not.toBe(first.messageId);
		expect(steered.stopReason).toBeUndefined();
		expect(client.updatesOfKind("user_message").some((update) => update.messageId === steered.messageId)).toBe(true);

		await new Promise((resolve) => setTimeout(resolve, 250));
		expect(modelServer.requests.length).toBe(1);
		expect(client.updatesOfKind("state_update").some((update) => update.state === "idle")).toBe(false);

		releaseFirst();
		await client.waitForUpdateCount("state_update", 2, (update) => update.state === "idle" && update.stopReason === "end_turn", 15000);
		expect(modelServer.requests.length).toBe(2);
		const messageText = client.updatesOfKind("agent_message_chunk").map((update) => String((update.content as { text?: unknown } | undefined)?.text ?? "")).join("");
		expect(messageText.indexOf("first answer")).toBeGreaterThanOrEqual(0);
		expect(messageText.indexOf("steered answer")).toBeGreaterThan(messageText.indexOf("first answer"));
		client.validateCleanStdout();
	});

	test("session/new without cwd uses the CLI workspace and configured mode, model, and effort defaults", async () => {
		const cwd = tempDir("yc-acp-defaults-cwd-");
		const home = tempDir("yc-acp-defaults-home-");
		writeConfig(home, "http://127.0.0.1:9/v1");
		const configFile = path.join(home, "config.json");
		const config = JSON.parse(fs.readFileSync(configFile, "utf8")) as {
			active: { reasoningEffort: string };
			permissionDefaults: { mode: string };
		};
		config.active.reasoningEffort = "high";
		config.permissionDefaults.mode = "plan";
		fs.writeFileSync(configFile, JSON.stringify(config, null, 2), "utf8");

		const client = new AcpTestClient(process.execPath, [
			path.resolve("apps/cli/src/main.ts"), "acp", "--home", home, "--cwd", cwd,
		], {
			cwd: path.resolve("."),
			env: { YANHUO_CODER_HOME: home },
		});
		cleanup.push(() => client.close());
		await client.request("initialize", { protocolVersion: 2, clientCapabilities: {} });
		const created = await client.request("session/new", { mcpServers: [] }) as {
			sessionId: string;
			modes?: { currentModeId?: string };
			configOptions?: Array<{ configId?: string; currentValue?: string }>;
		};
		expect(created.modes?.currentModeId).toBe("plan");
		expect(created.configOptions?.find((option) => option.configId === "mode")?.currentValue).toBe("plan");
		expect(created.configOptions?.find((option) => option.configId === "model")?.currentValue).toBe("mock::m");
		expect(created.configOptions?.find((option) => option.configId === "reasoning_effort")?.currentValue).toBe("high");

		const listed = await client.request("session/list", {}) as { sessions: Array<{ sessionId: string; cwd: string }> };
		expect(listed.sessions).toHaveLength(1);
		expect(listed.sessions[0]).toMatchObject({ sessionId: created.sessionId, cwd });
		client.validateCleanStdout();
	});

	test("surfaces a failed model turn asynchronously in v2 but as a JSON-RPC error in v1", async () => {
		const cwd = tempDir("yc-acp-error-cwd-");
		const home = tempDir("yc-acp-error-home-");
		const modelServer = await startMockModelServer(() => ({ status: 500, json: { error: { message: "mock upstream failure" } } }));
		cleanup.push(modelServer.close);
		writeConfig(home, modelServer.baseUrl);

		const client = new AcpTestClient(process.execPath, [path.resolve("apps/acp/src/main.ts")], {
			cwd: path.resolve("."),
			env: { YANHUO_CODER_HOME: home },
			permissionOption: "allow_once",
		});
		cleanup.push(() => client.close());
		await client.request("initialize", {
			protocolVersion: 2,
			clientCapabilities: { elicitation: { form: true }, fs: { readTextFile: false, writeTextFile: false }, terminal: false },
		});
		const created = await client.request("session/new", { cwd, mcpServers: [] }) as { sessionId: string };
		await new Promise((resolve) => setImmediate(resolve));
		await expect(client.request("session/set_config_option", {
			sessionId: created.sessionId,
			configId: "does_not_exist",
			value: "x",
		})).rejects.toThrow("unknown config option");

		const prompt = await client.request("session/prompt", {
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "hello" }],
		}, 15000) as { messageId?: string; stopReason?: string };
		expect(typeof prompt.messageId).toBe("string");
		expect(prompt.stopReason).toBeUndefined();
		const failedIdle = await client.waitForIdle((update) => update.stopReason === "error", 15000);
		expect(JSON.stringify(failedIdle)).toContain("mock upstream failure");
		client.validateCleanStdout();

		const v1Home = tempDir("yc-acp-error-v1-home-");
		writeConfig(v1Home, modelServer.baseUrl);
		const v1 = new AcpTestClient(process.execPath, [path.resolve("apps/acp/src/main.ts")], {
			cwd: path.resolve("."),
			env: { YANHUO_CODER_HOME: v1Home },
			permissionOption: "allow_once",
		});
		cleanup.push(() => v1.close());
		await v1.request("initialize", {
			protocolVersion: 1,
			clientCapabilities: { elicitation: { form: true }, fs: { readTextFile: false, writeTextFile: false }, terminal: false },
		});
		const v1Session = await v1.request("session/new", { cwd, mcpServers: [] }) as { sessionId: string };
		const v1PromptError = await v1.request("session/prompt", {
			sessionId: v1Session.sessionId,
			prompt: [{ type: "text", text: "hello" }],
		}, 15000).then(
			() => null,
			(error: unknown) => error instanceof Error ? error : new Error(String(error)),
		);
		expect(v1PromptError?.message).toContain("mock upstream failure");
		expect(v1.updatesOfKind("user_message").length).toBe(0);
		v1.validateCleanStdout();
	});

	test("cancelling a pending ask_user elicitation via $/cancel_request returns a clean cancellation error", async () => {
		const cwd = tempDir("yc-acp-cancel-ask-cwd-");
		const home = tempDir("yc-acp-cancel-ask-home-");
		let toolErrorContent = "";
		const modelServer = await startMockModelServer((request) => {
			const body = request.body as { messages?: Array<{ role?: string; content?: string }> };
			const toolMessage = body.messages?.find((message) => message.role === "tool");
			if (toolMessage) {
				toolErrorContent = String(toolMessage.content ?? "");
				return { sse: openAiChatTextSse("handled cancelled question", { usage: { prompt_tokens: 18, completion_tokens: 5 } }) };
			}
			return {
				sse: openAiChatToolCallSse([
					{ id: "call-ask", name: "ask_user", arguments: { question: "Which target?" }, argumentChunks: 2 },
				], { usage: { prompt_tokens: 12, completion_tokens: 4 } }),
			};
		});
		cleanup.push(modelServer.close);
		writeConfig(home, modelServer.baseUrl);

		let markElicitationSeen!: (id: string | number) => void;
		const elicitationSeen = new Promise<string | number>((resolve) => {
			markElicitationSeen = resolve;
		});
		const client = new AcpTestClient(process.execPath, [path.resolve("apps/acp/src/main.ts")], {
			cwd: path.resolve("."),
			env: { YANHUO_CODER_HOME: home },
			manualElicitations: true,
			onServerRequest: (frame) => {
				if (frame.method === "elicitation/create" && frame.id != null) markElicitationSeen(frame.id);
			},
		});
		cleanup.push(() => client.close());
		await client.request("initialize", {
			protocolVersion: 2,
			clientCapabilities: { elicitation: { form: true }, fs: { readTextFile: false, writeTextFile: false }, terminal: false },
		});
		const created = await client.request("session/new", { cwd, mcpServers: [] }) as { sessionId: string };
		await client.request("session/prompt", {
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "ask me a question" }],
		}, 15000);
		const askRequestId = await elicitationSeen;
		client.notify("$/cancel_request", { requestId: askRequestId });
		const idle = await client.waitForIdle((update) => update.stopReason === "end_turn", 15000);
		expect(idle.state).toBe("idle");
		expect(toolErrorContent).toContain("user input cancelled");
		expect(toolErrorContent).not.toMatch(/null is not an object|TypeError/i);
		client.validateCleanStdout();
	});
});
