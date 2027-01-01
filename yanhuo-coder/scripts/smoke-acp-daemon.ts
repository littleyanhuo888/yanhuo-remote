import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DaemonClient, daemonEndpointForHome, ensureDaemonToken, probeDaemon } from "../packages/daemon/src/index";
import { AcpTestClient } from "../tests/helpers/acpClient";
import { openAiChatTextSse, startMockModelServer } from "../tests/helpers/mockModelServer";

function writeMockProviderConfig(home: string, baseUrl: string): void {
	fs.mkdirSync(home, { recursive: true });
	fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
		version: 3,
		active: { providerId: "mock", model: "m", reasoningEffort: "medium" },
		providers: [{
			id: "mock",
			name: "Compiled artifact deterministic mock",
			protocol: "openai-chat",
			baseUrl,
			apiKey: "local-test-key",
			maxRetries: 0,
			models: [{
				id: "m",
				contextWindow: 128000,
				maxOutputTokens: 4096,
				supportsReasoning: true,
				supportsTools: true,
				supportsParallelToolCalls: false,
			}],
		}],
		mcpServers: {},
		permissionDefaults: { mode: "default", allow: [], deny: [], ask: [] },
		hooks: [],
		memory: { enabled: false, projectFiles: false },
		trustedProjects: [],
		ui: { theme: "system", showReasoning: true },
	}, null, 2), "utf8");
}

async function shutdownDaemon(home: string): Promise<void> {
	try {
		const endpoint = daemonEndpointForHome(home);
		const token = ensureDaemonToken(home);
		if (!await probeDaemon(endpoint, token, 300)) return;
		const client = await DaemonClient.connect({ endpoint, token, clientName: "compiled-acp-smoke-cleanup", timeoutMs: 1000 });
		try {
			await client.request("daemon/shutdown", { mode: "now" }, 2000).catch(() => undefined);
		} finally {
			client.close();
		}
		const deadline = Date.now() + 5000;
		while (Date.now() < deadline) {
			if (!await probeDaemon(endpoint, token, 200)) return;
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	} catch {
		// The smoke assertions below are authoritative; cleanup must not mask them.
	}
}

async function removeIsolatedTree(target: string): Promise<void> {
	let lastError: unknown = null;
	for (let attempt = 0; attempt < 20; attempt += 1) {
		try {
			fs.rmSync(target, { recursive: true, force: true });
			return;
		} catch (error) {
			lastError = error;
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
	}
	throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

async function main(): Promise<void> {
	const binary = process.argv[2];
	if (!binary) throw new Error("usage: bun scripts/smoke-acp-daemon.ts <path-to-yanhuo-binary>");
	const binaryPath = path.resolve(binary);
	if (!fs.existsSync(binaryPath)) throw new Error(`compiled binary does not exist: ${binaryPath}`);
	const isolated = fs.mkdtempSync(path.join(os.tmpdir(), "yanhuo-acp-daemon-smoke-"));
	const home = path.join(isolated, "home");
	const cwd = path.join(isolated, "workspace");
	fs.mkdirSync(cwd, { recursive: true });
	let client: AcpTestClient | null = null;
	let modelServer: Awaited<ReturnType<typeof startMockModelServer>> | null = null;
	try {
		modelServer = await startMockModelServer(() => ({
			sse: openAiChatTextSse("compiled daemon ACP smoke ok", { usage: { prompt_tokens: 11, completion_tokens: 4 }, chunks: 2 }),
		}));
		writeMockProviderConfig(home, modelServer.baseUrl);
		client = new AcpTestClient(binaryPath, ["acp", "--daemon"], {
			cwd,
			env: { YANHUO_CODER_HOME: home, NO_COLOR: "1" },
		});
		const initialize = await client.request("initialize", { protocolVersion: 2, clientCapabilities: {} }, 20000) as {
			protocolVersion?: number;
			_meta?: { yanhuo?: { daemon?: { available?: boolean } } };
		};
		if (initialize.protocolVersion !== 2) throw new Error(`expected protocol v2, got ${String(initialize.protocolVersion)}`);
		if (initialize._meta?.yanhuo?.daemon?.available !== true) throw new Error("compiled daemon-backed ACP did not advertise daemon availability");
		const created = await client.request("session/new", { cwd, mcpServers: [] }, 15000) as { sessionId?: string };
		if (!created.sessionId) throw new Error("session/new did not return sessionId");
		const prompt = await client.request("session/prompt", {
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "answer through the compiled daemon-backed ACP binary" }],
		}, 15000) as { messageId?: string };
		if (!prompt.messageId) throw new Error("v2 session/prompt did not return an insertion messageId");
		await client.waitForIdle((update) => update.stopReason === "end_turn", 20000);
		const assistantText = client.updatesOfKind("agent_message_chunk")
			.map((update) => String((update.content as { text?: unknown } | undefined)?.text ?? ""))
			.join("");
		if (!assistantText.includes("compiled daemon ACP smoke ok")) {
			throw new Error(`assistant output missing expected mock text; got ${JSON.stringify(assistantText)}`);
		}
		if (modelServer.requests.length !== 1) throw new Error(`expected exactly one model request, got ${modelServer.requests.length}`);
		client.validateCleanStdout();
		console.log(JSON.stringify({ ok: true, sessionId: created.sessionId, modelRequests: modelServer.requests.length }));
	} finally {
		if (client) await client.close().catch(() => undefined);
		await shutdownDaemon(home);
		if (modelServer) await modelServer.close().catch(() => undefined);
		await removeIsolatedTree(isolated);
	}
}

main().then(
	() => { process.exitCode = 0; },
	(error) => {
		console.error(error instanceof Error ? error.stack ?? error.message : String(error));
		process.exitCode = 1;
	},
);
