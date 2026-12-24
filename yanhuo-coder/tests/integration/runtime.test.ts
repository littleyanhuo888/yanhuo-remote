import { afterEach, describe, expect, test } from "bun:test";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CoreProviderAdapter, CoreToolExecutor } from "../../packages/core/src/index";
import { createAgentRuntime } from "../../packages/runtime/src/index";
import type { SessionRecord, ToolDefinition } from "../../packages/shared/src/index";
import { MockHttpMcpServer } from "../helpers/mockHttpMcpServer";
import { openAiChatTextSse, openAiChatToolCallSse, startMockModelServer } from "../helpers/mockModelServer";

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
	while (cleanup.length) await cleanup.pop()!();
});

registerTempDirCleanup();

function tempDir(prefix: string): string {
	return makeTempDir(prefix);
}

function writeRuntimeConfig(home: string, baseUrl: string, overrides: Record<string, unknown> = {}): void {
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
			models: [{ id: "m", contextWindow: 128000, maxOutputTokens: 4096, supportsReasoning: true, supportsTools: true }],
		}],
		mcpServers: {},
		permissionDefaults: { mode: "default", allow: [], deny: [], ask: [] },
		hooks: [],
		memory: { enabled: true, projectFiles: true },
		trustedProjects: [],
		ui: { theme: "system", showReasoning: true },
		...overrides,
	}));
}

interface RuntimeCoreProbe {
	providers: CoreProviderAdapter;
	tools: CoreToolExecutor;
	hooks?: {
		run(event: string, payload: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<unknown>;
	};
	visibleToolDefinitions(session: SessionRecord): ToolDefinition[];
}

interface RuntimeExtraToolProbe {
	definition: ToolDefinition;
	handler?: CoreToolExecutor["execute"];
	mcp?: boolean;
	sessionId?: string;
}

function coreProbe(runtime: ReturnType<typeof createAgentRuntime>): RuntimeCoreProbe {
	return (runtime.core as unknown as RuntimeCoreProbe);
}

function toolContext(session: SessionRecord): Parameters<CoreToolExecutor["execute"]>[2] {
	return {
		cwd: session.cwd,
		signal: new AbortController().signal,
		sessionId: session.id,
		turnId: "turn-test",
		toolCallId: "call-test",
	};
}

function mockStdioServer(annotations?: Record<string, unknown>) {
	return {
		command: process.execPath,
		args: [path.resolve("tests/helpers/mockMcpServer.ts")],
		...(annotations ? { env: { MCP_TEST_ANNOTATIONS: JSON.stringify(annotations) } } : {}),
	};
}

describe("AgentRuntime composition", () => {
	test("exposes skills in the system prompt and executes load_skill through the shared core", async () => {
		const home = tempDir("yc-runtime-home-");
		const cwd = tempDir("yc-runtime-work-");
		const skillDir = path.join(home, "skills", "demo-skill");
		fs.mkdirSync(skillDir, { recursive: true });
		fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: demo-skill\ndescription: Demonstrates dynamic skill loading\n---\nFollow the demo-skill verification procedure.\n", "utf8");

		const server = await startMockModelServer((request) => {
			const body = request.body as { messages?: Array<{ role?: string; content?: unknown }>; tools?: Array<{ function?: { name?: string } }> };
			if (!body.tools?.some((tool) => tool.function?.name === "load_skill")) throw new Error(`load_skill missing from tool list: ${JSON.stringify(body.tools?.map((tool) => tool.function?.name))}`);
			const system = body.messages?.[0]?.content;
			if (!(typeof system === "string" && system.includes("demo-skill"))) throw new Error(`demo-skill missing from system prompt: ${String(system).slice(0, 2000)}`);
			if (body.messages?.some((message) => message.role === "tool")) {
				const tool = body.messages.find((message) => message.role === "tool");
				expect(JSON.stringify(tool)).toContain("demo-skill verification procedure");
				return { sse: openAiChatTextSse("skill loaded", { usage: { prompt_tokens: 22, completion_tokens: 4 } }) };
			}
			return {
				sse: openAiChatToolCallSse([
					{ id: "load-skill", name: "load_skill", arguments: { name: "demo-skill" }, argumentChunks: 2 },
				], { usage: { prompt_tokens: 15, completion_tokens: 3 } }),
			};
		});
		cleanup.push(server.close);
		writeRuntimeConfig(home, server.baseUrl);

		const runtime = createAgentRuntime({ homeDir: home });
		const session = runtime.createSession({ cwd });
		const result = await runtime.core.prompt(session.id, "use the demo skill");
		expect(result.error).toBeUndefined();
		expect(result.stopReason).toBe("end_turn");
		expect(result.text).toBe("skill loaded");
		expect(server.requests).toHaveLength(2);
		runtime.close();
	});

	test("configured PreToolUse hooks can deny a write even in bypassPermissions mode", async () => {
		const home = tempDir("yc-runtime-hook-home-");
		const cwd = tempDir("yc-runtime-hook-work-");
		const hookScript = path.join(home, "deny-write.js");
		fs.mkdirSync(home, { recursive: true });
		fs.writeFileSync(hookScript, "console.log(JSON.stringify({decision:'deny',reason:'blocked by test hook'}));\n", "utf8");

		const server = await startMockModelServer((request) => {
			const body = request.body as { messages?: Array<{ role?: string; content?: unknown }> };
			if (body.messages?.some((message) => message.role === "tool")) {
				expect(JSON.stringify(body.messages)).toContain("blocked by test hook");
				return { sse: openAiChatTextSse("hook blocked the write") };
			}
			return {
				sse: openAiChatToolCallSse([
					{ id: "write-blocked", name: "write_file", arguments: { path: "blocked.txt", content: "must not exist" }, argumentChunks: 2 },
				]),
			};
		});
		cleanup.push(server.close);
		writeRuntimeConfig(home, server.baseUrl, {
			permissionDefaults: { mode: "bypassPermissions", allow: [], deny: [], ask: [] },
			hooks: [{ event: "PreToolUse", command: process.execPath, args: [hookScript], matcher: "write_file" }],
		});

		const runtime = createAgentRuntime({ homeDir: home });
		const session = runtime.createSession({ cwd });
		const result = await runtime.core.prompt(session.id, "write blocked.txt");
		expect(result.error).toBeUndefined();
		expect(result.stopReason).toBe("end_turn");
		expect(result.text).toBe("hook blocked the write");
		expect(fs.existsSync(path.join(cwd, "blocked.txt"))).toBe(false);
		expect(server.requests).toHaveLength(2);
		runtime.close();
	});

	test("delegates a bounded task to a child subagent session and returns its result to the parent", async () => {
		const home = tempDir("yc-runtime-subagent-home-");
		const cwd = tempDir("yc-runtime-subagent-work-");
		const server = await startMockModelServer((request) => {
			const body = request.body as { messages?: Array<{ role?: string; content?: unknown }> };
			const serialized = JSON.stringify(body.messages ?? []);
			if (serialized.includes("You are an exploration subagent")) {
				return { sse: openAiChatTextSse("child findings: runtime wiring is correct", { usage: { prompt_tokens: 9, completion_tokens: 5 } }) };
			}
			if (body.messages?.some((message) => message.role === "tool")) {
				expect(serialized).toContain("child findings: runtime wiring is correct");
				return { sse: openAiChatTextSse("parent received subagent findings", { usage: { prompt_tokens: 15, completion_tokens: 5 } }) };
			}
			return {
				sse: openAiChatToolCallSse([
					{ id: "delegate-1", name: "delegate_subagent", arguments: { task: "inspect runtime wiring", role: "explore" }, argumentChunks: 2 },
				], { usage: { prompt_tokens: 12, completion_tokens: 4 } }),
			};
		});
		cleanup.push(server.close);
		writeRuntimeConfig(home, server.baseUrl);

		const runtime = createAgentRuntime({
			homeDir: home,
			permissionRequest: async () => ({ allowed: true, scope: "once" }),
		});
		const session = runtime.createSession({ cwd });
		const result = await runtime.core.prompt(session.id, "delegate exploration");
		expect(result.error).toBeUndefined();
		expect(result.stopReason).toBe("end_turn");
		expect(result.text).toBe("parent received subagent findings");
		const children = runtime.store.list().filter((entry) => entry.parentSessionId === session.id);
		expect(children).toHaveLength(1);
		expect(children[0]?.status).toBe("completed");
		expect(server.requests.length).toBeGreaterThanOrEqual(3);
		runtime.close();
	});

	test("reloads an injected model-proxy provider catalog after the file changes", () => {
		const home = tempDir("yc-runtime-hot-home-");
		const cwd = tempDir("yc-runtime-hot-work-");
		writeRuntimeConfig(home, "http://127.0.0.1:9/v1");
		const catalog = path.join(home, "injected-providers.json");
		const writeCatalog = (providerId: string) => fs.writeFileSync(catalog, JSON.stringify({
			version: 3,
			active: { providerId, model: "m", reasoningEffort: "medium" },
			providers: [{
				id: providerId,
				name: providerId,
				protocol: "openai-chat",
				baseUrl: "http://127.0.0.1:9/v1",
				apiKey: "test-key",
				models: [{ id: "m" }],
			}],
		}), "utf8");
		writeCatalog("injected-one");
		const previous = process.env.YANHUO_MODEL_PROXY_PROVIDERS_PATH;
		process.env.YANHUO_MODEL_PROXY_PROVIDERS_PATH = catalog;
		cleanup.push(async () => {
			if (previous === undefined) delete process.env.YANHUO_MODEL_PROXY_PROVIDERS_PATH;
			else process.env.YANHUO_MODEL_PROXY_PROVIDERS_PATH = previous;
		});
		const runtime = createAgentRuntime({ homeDir: home });
		const session = runtime.createSession({ cwd });
		expect(session.model).toBe("injected-one::m");
		writeCatalog("injected-two");
		expect(runtime.modelOptions().map((option) => option.qualified)).toContain("injected-two::m");
		expect(runtime.providers().map((provider) => provider.id)).toEqual(["injected-two"]);
		expect(runtime.qualifyModel("m", "injected-two")).toBe("injected-two::m");
		const updated = runtime.core.setModel(session.id, "injected-two::m");
		expect(updated.model).toBe("injected-two::m");

		const nativeCatalog = path.join(home, "native-providers.json");
		fs.writeFileSync(nativeCatalog, JSON.stringify({
			version: 3,
			active: { providerId: "native-one", model: "n", reasoningEffort: "medium" },
			providers: [{
				id: "native-one",
				name: "native-one",
				protocol: "openai-chat",
				baseUrl: "http://127.0.0.1:9/v1",
				apiKey: "native-key",
				models: [{ id: "n" }],
			}],
		}), "utf8");
		const previousNative = process.env.YANHUO_CODER_PROVIDERS_PATH;
		process.env.YANHUO_CODER_PROVIDERS_PATH = nativeCatalog;
		cleanup.push(async () => {
			if (previousNative === undefined) delete process.env.YANHUO_CODER_PROVIDERS_PATH;
			else process.env.YANHUO_CODER_PROVIDERS_PATH = previousNative;
		});
		expect(runtime.modelOptions().map((option) => option.qualified)).toContain("native-one::n");
		runtime.close();
	});

	test("discovers and executes a configured streamable HTTP MCP tool through the shared Agent Core", async () => {
		const home = tempDir("yc-runtime-mcp-http-home-");
		const cwd = tempDir("yc-runtime-mcp-http-work-");
		const mockMcp = await MockHttpMcpServer.start({ responseMode: "sse" });
		cleanup.push(() => mockMcp.close());
		const server = await startMockModelServer((request) => {
			const body = request.body as { messages?: Array<{ role?: string }>; tools?: Array<{ function?: { name?: string } }> };
			if (body.messages?.some((message) => message.role === "tool")) {
				expect(JSON.stringify(body.messages)).toContain("echo:from-http-mcp");
				return { sse: openAiChatTextSse("http mcp tool completed") };
			}
			expect(body.tools?.some((tool) => tool.function?.name === "mcp__remote__echo")).toBe(true);
			return {
				sse: openAiChatToolCallSse([
					{ id: "http-mcp-echo", name: "mcp__remote__echo", arguments: { text: "from-http-mcp" }, argumentChunks: 2 },
				]),
			};
		});
		cleanup.push(server.close);
		writeRuntimeConfig(home, server.baseUrl, {
			permissionDefaults: { mode: "bypassPermissions", allow: [], deny: [], ask: [] },
			mcpServers: {
				remote: { type: "streamable-http", url: mockMcp.url, enabled: true, timeoutMs: 5000 },
			},
		});
		const runtime = createAgentRuntime({ homeDir: home });
		const discovery = await runtime.refreshMcpTools();
		expect(discovery.errors).toEqual([]);
		expect(discovery.tools.map((tool) => tool.exposedName)).toContain("mcp__remote__echo");
		const session = runtime.createSession({ cwd });
		const result = await runtime.core.prompt(session.id, "use the HTTP MCP echo tool");
		expect(result.error).toBeUndefined();
		expect(result.stopReason).toBe("end_turn");
		expect(result.text).toBe("http mcp tool completed");
		expect(server.requests).toHaveLength(2);
		await runtime.closeAsync();
	});

	test("discovers a configured stdio MCP tool and executes it through the shared Agent Core", async () => {
		const home = tempDir("yc-runtime-mcp-home-");
		const cwd = tempDir("yc-runtime-mcp-work-");
		const mockMcp = path.resolve("tests/helpers/mockMcpServer.ts");
		const server = await startMockModelServer((request) => {
			const body = request.body as { messages?: Array<{ role?: string }>; tools?: Array<{ function?: { name?: string } }> };
			if (body.messages?.some((message) => message.role === "tool")) {
				expect(JSON.stringify(body.messages)).toContain("echo:from-mcp");
				return { sse: openAiChatTextSse("mcp tool completed") };
			}
			expect(body.tools?.some((tool) => tool.function?.name === "mcp__mock__echo")).toBe(true);
			return {
				sse: openAiChatToolCallSse([
					{ id: "mcp-echo", name: "mcp__mock__echo", arguments: { text: "from-mcp" }, argumentChunks: 2 },
				]),
			};
		});
		cleanup.push(server.close);
		const permissionActions: string[] = [];
		writeRuntimeConfig(home, server.baseUrl, {
			permissionDefaults: { mode: "default", allow: [], deny: [], ask: [] },
			mcpServers: {
				mock: { type: "stdio", command: process.execPath, args: [mockMcp], enabled: true, timeoutMs: 5000 },
			},
		});

		const runtime = createAgentRuntime({
			homeDir: home,
			permissionRequest: async (_session, request) => {
				permissionActions.push(request.action);
				return { allowed: true, scope: "once" };
			},
		});
		const discovery = await runtime.refreshMcpTools();
		expect(discovery.errors).toEqual([]);
		expect(discovery.tools.map((tool) => tool.exposedName)).toContain("mcp__mock__echo");
		const session = runtime.createSession({ cwd });
		const result = await runtime.core.prompt(session.id, "use the MCP echo tool");
		expect(result.error).toBeUndefined();
		expect(result.stopReason).toBe("end_turn");
		expect(result.text).toBe("mcp tool completed");
		expect(permissionActions).toEqual(["command"]);
		expect(server.requests).toHaveLength(2);
		await runtime.closeAsync();
	});

	test("includes structured and editable Markdown memory in the system prompt", async () => {
		const home = tempDir("yc-runtime-memory-home-");
		const cwd = tempDir("yc-runtime-memory-work-");
		const server = await startMockModelServer(() => ({
			sse: openAiChatTextSse("memory visible", { usage: { prompt_tokens: 12, completion_tokens: 3 } }),
		}));
		cleanup.push(server.close);
		writeRuntimeConfig(home, server.baseUrl);

		const runtime = createAgentRuntime({ homeDir: home });
		const memoryFile = runtime.configManager.ensureMemoryFile(cwd);
		fs.writeFileSync(memoryFile, "# Project memory\n\nRemember the reproducible build constraint.\n", "utf8");
		runtime.memoryStore.rememberUserPreference("Prefer concise verification summaries.");
		runtime.memoryStore.rememberProject(cwd, "fact", "The workspace uses strict TypeScript.");
		const session = runtime.createSession({ cwd });
		const result = await runtime.core.prompt(session.id, "answer using the available context");
		expect(result.error).toBeUndefined();
		const system = (server.requests[0]?.body as { messages?: Array<{ content?: unknown }> }).messages?.[0]?.content;
		expect(typeof system).toBe("string");
		expect(system as string).toContain("Prefer concise verification summaries");
		expect(system as string).toContain("The workspace uses strict TypeScript");
		expect(system as string).toContain("Remember the reproducible build constraint");
		runtime.close();
	});

	test("PermissionRequest hooks can deny a tool even when the permission mode would bypass approval", async () => {
		const home = tempDir("yc-runtime-permhook-home-");
		const cwd = tempDir("yc-runtime-permhook-work-");
		const hookScript = path.join(home, "deny-permission.js");
		fs.mkdirSync(home, { recursive: true });
		fs.writeFileSync(hookScript, "console.log(JSON.stringify({decision:'deny',reason:'blocked by permission hook'}));\n", "utf8");

		const server = await startMockModelServer((request) => {
			const body = request.body as { messages?: Array<{ role?: string; content?: unknown }> };
			if (body.messages?.some((message) => message.role === "tool")) {
				expect(JSON.stringify(body.messages)).toContain("blocked by permission hook");
				return { sse: openAiChatTextSse("permission hook blocked the write") };
			}
			return {
				sse: openAiChatToolCallSse([
					{ id: "write-denied", name: "write_file", arguments: { path: "denied.txt", content: "must not exist" }, argumentChunks: 2 },
				]),
			};
		});
		cleanup.push(server.close);
		writeRuntimeConfig(home, server.baseUrl, {
			permissionDefaults: { mode: "bypassPermissions", allow: [], deny: [], ask: [] },
			hooks: [{ event: "PermissionRequest", command: process.execPath, args: [hookScript], matcher: "write_file" }],
		});

		const runtime = createAgentRuntime({ homeDir: home });
		const session = runtime.createSession({ cwd });
		const result = await runtime.core.prompt(session.id, "write denied.txt");
		expect(result.error).toBeUndefined();
		expect(result.text).toBe("permission hook blocked the write");
		expect(fs.existsSync(path.join(cwd, "denied.txt"))).toBe(false);
		runtime.close();
	});

	test("uses the canonical constructor cwd as the default session cwd", () => {
		const home = tempDir("yc-runtime-cwd-home-");
		const cwd = tempDir("yc-runtime-cwd-work-");
		const override = tempDir("yc-runtime-cwd-override-");
		writeRuntimeConfig(home, "http://127.0.0.1:9/v1");
		const runtime = createAgentRuntime({
			homeDir: home,
			cwd: `${path.join(cwd, "nested")}${path.sep}..`,
			enableMcp: false,
			enableHooks: false,
			enableSubagents: false,
		});
		cleanup.push(() => runtime.closeAsync());

		expect(runtime.createSession().cwd).toBe(path.resolve(cwd));
		expect(runtime.createSession({ cwd: override }).cwd).toBe(path.resolve(override));
	});

	test("treats MCP annotations as tightening-only and keeps MCP tools out of plan mode", async () => {
		const home = tempDir("yc-runtime-annotations-home-");
		const cwd = tempDir("yc-runtime-annotations-work-");
		writeRuntimeConfig(home, "http://127.0.0.1:9/v1", {
			mcpServers: {
				shared: { type: "stdio", ...mockStdioServer({ readOnlyHint: true, openWorldHint: true, destructiveHint: true }), enabled: true, timeoutMs: 5000 },
			},
		});
		const runtime = createAgentRuntime({ homeDir: home, enableHooks: false, enableSubagents: false });
		cleanup.push(() => runtime.closeAsync());
		const discovery = await runtime.refreshMcpTools();
		expect(discovery.errors).toEqual([]);

		const name = "mcp__shared__echo";
		const globalDefinition = coreProbe(runtime).tools.getDefinition?.(name);
		expect(globalDefinition).toMatchObject({ readOnly: false, command: true, destructive: true, network: true });
		const plan = runtime.createSession({ cwd, mode: "plan" });
		expect(coreProbe(runtime).visibleToolDefinitions(plan).some((definition) => definition.name === name)).toBe(false);

		const session = runtime.createSession({ cwd });
		const sessionDiscovery = await runtime.registerSessionMcpServers(session.id, [{
			name: "shared",
			type: "stdio",
			...mockStdioServer(),
			connectTimeoutMs: 5000,
			requestTimeoutMs: 5000,
		}]);
		expect(sessionDiscovery.errors).toEqual([]);
		const sessionDefinition = coreProbe(runtime).tools.getDefinition?.(name, session.id);
		expect(sessionDefinition).toMatchObject({ readOnly: false, command: true });
		expect(sessionDefinition?.network).toBeUndefined();
		expect(sessionDefinition?.destructive).toBeUndefined();
	});

	test("resolves permission definitions and execution to the same session-scoped MCP tool", async () => {
		const home = tempDir("yc-runtime-session-tools-home-");
		const cwd = tempDir("yc-runtime-session-tools-work-");
		writeRuntimeConfig(home, "http://127.0.0.1:9/v1", {
			mcpServers: {
				shared: { type: "stdio", ...mockStdioServer(), enabled: true, timeoutMs: 5000 },
			},
		});
		const runtime = createAgentRuntime({ homeDir: home, enableHooks: false, enableSubagents: false });
		cleanup.push(() => runtime.closeAsync());
		await runtime.refreshMcpTools();
		const one = runtime.createSession({ cwd, title: "one" });
		const two = runtime.createSession({ cwd, title: "two" });
		for (const session of [one, two]) {
			const discovery = await runtime.registerSessionMcpServers(session.id, [{
				name: "shared",
				type: "stdio",
				...mockStdioServer(),
				connectTimeoutMs: 5000,
				requestTimeoutMs: 5000,
			}]);
			expect(discovery.errors).toEqual([]);
		}

		const name = "mcp__shared__echo";
		const extra = (runtime as unknown as { runtimeExtraTools: RuntimeExtraToolProbe[] }).runtimeExtraTools;
		const globalTool = extra.find((tool) => tool.mcp && !tool.sessionId && tool.definition.name === name);
		const oneTool = extra.find((tool) => tool.sessionId === one.id && tool.definition.name === name);
		const twoTool = extra.find((tool) => tool.sessionId === two.id && tool.definition.name === name);
		if (!globalTool || !oneTool || !twoTool) throw new Error("expected global and session MCP tool bindings");
		const tools = coreProbe(runtime).tools;
		expect(tools.getDefinition?.(name)).toBe(globalTool.definition);
		expect(tools.getDefinition?.(name, "missing-session")).toBe(globalTool.definition);
		expect(tools.getDefinition?.(name, one.id)).toBe(oneTool.definition);
		expect(tools.getDefinition?.(name, two.id)).toBe(twoTool.definition);
		expect(tools.definitionsFor?.(one).find((definition) => definition.name === name)).toBe(oneTool.definition);

		globalTool.handler = async () => ({ output: "global" });
		oneTool.handler = async () => ({ output: "session-one" });
		twoTool.handler = async () => ({ output: "session-two" });
		expect((await tools.execute(name, { text: "ignored" }, toolContext(one))).output).toBe("session-one");
		expect((await tools.execute(name, { text: "ignored" }, toolContext(two))).output).toBe("session-two");
		expect((await tools.execute(name, { text: "ignored" }, toolContext({ ...one, id: "missing-session" }))).output).toBe("global");
	});

	test("unregisters and closes all session MCP state", async () => {
		const home = tempDir("yc-runtime-session-close-home-");
		const cwd = tempDir("yc-runtime-session-close-work-");
		writeRuntimeConfig(home, "http://127.0.0.1:9/v1");
		const runtime = createAgentRuntime({ homeDir: home, enableMcp: false, enableHooks: false, enableSubagents: false });
		cleanup.push(() => runtime.closeAsync());
		const one = runtime.createSession({ cwd });
		const two = runtime.createSession({ cwd });
		for (const session of [one, two]) {
			const discovery = await runtime.registerSessionMcpServers(session.id, [{
				name: "session",
				type: "stdio",
				...mockStdioServer(),
				connectTimeoutMs: 5000,
				requestTimeoutMs: 5000,
			}]);
			expect(discovery.errors).toEqual([]);
		}
		const name = "mcp__session__echo";
		expect(coreProbe(runtime).tools.getDefinition?.(name, one.id)).toBeDefined();
		expect(coreProbe(runtime).tools.getDefinition?.(name, two.id)).toBeDefined();

		await runtime.unregisterSessionMcpServers(one.id);
		expect(coreProbe(runtime).tools.getDefinition?.(name, one.id)).toBeUndefined();
		expect(runtime.sessionMcpServerConfigs(one.id)).toEqual([]);
		expect(runtime.mcpServerStatuses().some((status) => status.name.includes(one.id))).toBe(false);
		expect(coreProbe(runtime).tools.getDefinition?.(name, two.id)).toBeDefined();

		await runtime.closeAsync();
		expect(coreProbe(runtime).tools.getDefinition?.(name, two.id)).toBeUndefined();
		expect(runtime.sessionMcpServerConfigs(two.id)).toEqual([]);
		expect(runtime.mcpServerStatuses()).toEqual([]);
	});

	test("passes provider activity callbacks through the runtime stream adapter", async () => {
		const home = tempDir("yc-runtime-activity-home-");
		const server = await startMockModelServer(() => ({ sse: openAiChatTextSse("activity observed", { chunks: 2 }) }));
		cleanup.push(server.close);
		writeRuntimeConfig(home, server.baseUrl);
		const runtime = createAgentRuntime({ homeDir: home, enableMcp: false, enableHooks: false, enableSubagents: false });
		cleanup.push(() => runtime.closeAsync());
		const providers = coreProbe(runtime).providers;
		const resolved = providers.resolveModel();
		let activity = 0;
		const result = await providers.streamStep({
			provider: resolved.provider,
			model: resolved.model,
			reasoningEffort: "off",
			messages: [{ role: "user", content: "test activity" }],
			signal: new AbortController().signal,
			onActivity: () => { activity += 1; },
		});
		expect(result.text).toBe("activity observed");
		expect(activity).toBeGreaterThan(0);
	});

	test("passes abort signals from the core hook adapter to the underlying hook runner", async () => {
		const home = tempDir("yc-runtime-hook-signal-home-");
		const cwd = tempDir("yc-runtime-hook-signal-work-");
		const hookScript = path.join(home, "must-not-run.js");
		fs.mkdirSync(home, { recursive: true });
		fs.writeFileSync(hookScript, "console.log(JSON.stringify({decision:'deny',reason:'aborted hook executed'}));\n", "utf8");
		writeRuntimeConfig(home, "http://127.0.0.1:9/v1", {
			hooks: [{ event: "UserPromptSubmit", command: process.execPath, args: [hookScript] }],
		});
		const runtime = createAgentRuntime({ homeDir: home, enableMcp: false, enableSubagents: false });
		cleanup.push(() => runtime.closeAsync());
		const hooks = coreProbe(runtime).hooks;
		if (!hooks) throw new Error("expected runtime hook adapter");
		const controller = new AbortController();
		controller.abort();
		const result = await hooks.run("UserPromptSubmit", { cwd, prompt: "do not run hooks" }, { signal: controller.signal });
		expect(result).toBeUndefined();
	});
});
