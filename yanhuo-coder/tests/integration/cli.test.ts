import { afterEach, describe, expect, test } from "bun:test";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { YANHUO_VERSION } from "../../packages/shared/src/index";
import { openAiChatTextSse, openAiChatToolCallSse, startMockModelServer } from "../helpers/mockModelServer";

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
	while (cleanup.length) await cleanup.pop()!();
});

registerTempDirCleanup();

function tempDir(prefix: string): string {
	return makeTempDir(prefix);
}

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
			defaultModel: "m",
			models: [{
				id: "m",
				label: "Mock Model",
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

async function runCli(args: string[], options: { input?: string; timeoutMs?: number; env?: Record<string, string | undefined> } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
	const baseEnv: Record<string, string | undefined> = { ...process.env };
	delete baseEnv.YANHUO_CODER_PROVIDERS;
	delete baseEnv.YANHUO_CODER_PROVIDERS_PATH;
	delete baseEnv.YANHUO_MODEL_PROXY_PROVIDERS;
	delete baseEnv.YANHUO_MODEL_PROXY_PROVIDERS_PATH;
	const child = spawn(process.execPath, [path.resolve("apps/cli/src/main.ts"), ...args], {
		cwd: path.resolve("."),
		env: { ...baseEnv, NO_COLOR: "1", ...(options.env ?? {}) } as NodeJS.ProcessEnv,
		stdio: ["pipe", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stdout.on("data", (chunk) => { stdout += chunk; });
	child.stderr.on("data", (chunk) => { stderr += chunk; });
	if (options.input !== undefined) {
		child.stdin.write(options.input);
	}
	child.stdin.end();
	const timeoutMs = options.timeoutMs ?? 15000;
	return await new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			child.kill();
			reject(new Error(`CLI timed out. stdout=${stdout}\nstderr=${stderr}`));
		}, timeoutMs);
		if (timer.unref) timer.unref();
		child.once("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.once("close", (code) => {
			clearTimeout(timer);
			resolve({ code: code ?? 1, stdout, stderr });
		});
	});
}

function jsonLines(stdout: string): Array<Record<string, unknown>> {
	return stdout.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("yanhuo CLI", () => {
	test("provides help, version, usage errors, and machine-readable inspection commands", async () => {
		const home = tempDir("yc-cli-inspect-home-");
		const cwd = tempDir("yc-cli-inspect-cwd-");
		const server = await startMockModelServer((request) => {
			if (request.method === "GET" && request.url.includes("/models")) return { json: { data: [{ id: "m" }] } };
			return { sse: openAiChatTextSse("ok") };
		});
		cleanup.push(server.close);
		writeConfig(home, server.baseUrl);

		const help = await runCli(["--help"]);
		expect(help.code).toBe(0);
		expect(help.stdout).toContain("yanhuo run");
		expect(help.stdout).toContain("--permission-mode");

		const version = await runCli(["--version"]);
		expect(version).toMatchObject({ code: 0 });
		expect(version.stdout.trim()).toBe(`yanhuo ${YANHUO_VERSION}`);

		const unknown = await runCli(["not-a-command"]);
		expect(unknown.code).toBe(2);
		expect(unknown.stderr).toContain("unknown command");

		const base = ["--home", home, "--cwd", cwd, "--json"];
		const models = await runCli(["models", ...base]);
		expect(models.code).toBe(0);
		expect(JSON.parse(models.stdout)).toMatchObject({ type: "models", models: [{ qualified: "mock::m" }] });

		const providers = await runCli(["providers", ...base]);
		expect(providers.code).toBe(0);
		const providersJson = JSON.parse(providers.stdout) as { providers?: Array<{ apiKey?: string; hasKey?: boolean }> };
		expect(providersJson.providers?.[0]?.hasKey).toBe(true);
		expect(providersJson.providers?.[0]?.apiKey).toBeUndefined();

		const config = await runCli(["config", ...base]);
		expect(config.code).toBe(0);
		expect(config.stdout).not.toContain("test-key");
		expect(JSON.parse(config.stdout)).toMatchObject({ type: "config" });

		const doctor = await runCli(["doctor", ...base]);
		expect(doctor.code).toBe(0);
		expect(JSON.parse(doctor.stdout)).toMatchObject({ type: "doctor", ok: true });

		const badCwd = await runCli(["run", "task", "--home", home, "--cwd", path.join(cwd, "missing"), "--json"]);
		expect(badCwd.code).toBe(2);
		expect(badCwd.stderr).toContain("working directory does not exist");
	});

	test("closes cleanly when the downstream stdout pipe is gone", async () => {
		const child = spawn(process.execPath, [path.resolve("apps/cli/src/main.ts"), "--help"], {
			cwd: path.resolve("."),
			env: { ...process.env, NO_COLOR: "1" },
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stderr = "";
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk) => { stderr += chunk; });
		child.stdout.destroy();
		child.stdin.end();
		const code = await new Promise<number>((resolve, reject) => {
			const timer = setTimeout(() => {
				child.kill();
				reject(new Error(`CLI did not exit after its output pipe closed; stderr=${stderr}`));
			}, 10000);
			child.once("error", (error) => {
				clearTimeout(timer);
				reject(error);
			});
			child.once("close", (status) => {
				clearTimeout(timer);
				resolve(status ?? 1);
			});
		});
		expect(code).toBe(0);
		expect(stderr).not.toContain("EPIPE");
		expect(stderr).not.toContain("uncaught");
	});

	test("model discovery exits 1 with structured diagnostics when every provider fails", async () => {
		const home = tempDir("yc-cli-discover-fail-home-");
		const cwd = tempDir("yc-cli-discover-fail-cwd-");
		const server = await startMockModelServer(() => ({ status: 500, json: { error: { message: "catalog unavailable" } } }));
		cleanup.push(server.close);
		writeConfig(home, server.baseUrl);

		const result = await runCli(["models", "--discover", "--home", home, "--cwd", cwd, "--json"]);
		expect(result.code).toBe(1);
		const output = JSON.parse(result.stdout) as {
			ok?: boolean;
			error?: string;
			summary?: { succeeded?: number; failed?: number };
		};
		expect(output.ok).toBe(false);
		expect(output.summary).toMatchObject({ succeeded: 0, failed: 1 });
		expect(output.error).toContain("all 1 provider");
	});

	test("config show uses the effective injected provider state without exposing secrets", async () => {
		const home = tempDir("yc-cli-effective-home-");
		const cwd = tempDir("yc-cli-effective-cwd-");
		writeConfig(home, "http://127.0.0.1:9/v1");
		const injected = {
			version: 3,
			active: { providerId: "injected", model: "runtime-model", reasoningEffort: "high" },
			providers: [{
				id: "injected",
				name: "Injected provider",
				protocol: "openai-chat",
				baseUrl: "http://127.0.0.1:9/v1",
				apiKey: "injected-secret",
				models: [{ id: "runtime-model", contextWindow: 8192, supportsTools: true }],
			}],
		};
		const result = await runCli(["config", "show", "--home", home, "--cwd", cwd, "--json"], {
			env: { YANHUO_CODER_PROVIDERS: JSON.stringify(injected) },
		});
		expect(result.code).toBe(0);
		expect(result.stdout).not.toContain("injected-secret");
		expect(result.stdout).not.toContain("test-key");
		const output = JSON.parse(result.stdout) as {
			config?: {
				active?: { providerId?: string; model?: string; reasoningEffort?: string };
				providers?: Array<{ id?: string; source?: string }>;
			};
		};
		expect(output.config?.active).toMatchObject({ providerId: "injected", model: "runtime-model", reasoningEffort: "high" });
		expect(output.config?.providers?.map((provider) => provider.id)).toEqual(["injected"]);
	});

	test("an end-of-options marker before the command preserves option-like prompt words", async () => {
		const home = tempDir("yc-cli-leading-marker-home-");
		const cwd = tempDir("yc-cli-leading-marker-cwd-");
		const server = await startMockModelServer(() => ({ sse: openAiChatTextSse("literal prompt accepted") }));
		cleanup.push(server.close);
		writeConfig(home, server.baseUrl);

		const result = await runCli([
			"--home", home,
			"--cwd", cwd,
			"--permission-mode", "bypassPermissions",
			"--", "run", "--json", "--not-an-option",
		]);
		expect(result.code).toBe(0);
		expect(result.stdout).toContain("literal prompt accepted");
		expect(JSON.stringify(server.requests[0]?.body ?? {})).toContain("--json --not-an-option");
	});

	test("doctor reports malformed configuration as a structured failed check", async () => {
		const home = tempDir("yc-cli-doctor-bad-config-home-");
		const cwd = tempDir("yc-cli-doctor-bad-config-cwd-");
		fs.mkdirSync(home, { recursive: true });
		fs.writeFileSync(path.join(home, "config.json"), "{ definitely-not-json\n", "utf8");

		const result = await runCli(["doctor", "--home", home, "--cwd", cwd, "--json"]);
		expect(result.code).toBe(1);
		const output = JSON.parse(result.stdout) as {
			ok?: boolean;
			checks?: Array<{ name?: string; status?: string; message?: string }>;
		};
		expect(output.ok).toBe(false);
		const configCheck = output.checks?.find((check) => check.name === "config-file");
		expect(configCheck?.status).toBe("fail");
		expect(configCheck?.message).toContain("configuration could not be loaded");
	});

	test("runs a mock-model file-writing task as JSONL and resumes the same session with context", async () => {
		const home = tempDir("yc-cli-run-home-");
		const cwd = tempDir("yc-cli-run-cwd-");
		const server = await startMockModelServer((request) => {
			if (request.method === "GET" && request.url.includes("/models")) return { json: { data: [{ id: "m" }] } };
			const body = request.body as { messages?: Array<{ role?: string; content?: unknown }> };
			const serialized = JSON.stringify(body.messages ?? []);
			if (serialized.includes("continue after resume")) {
				expect(serialized).toContain("cli-target.txt");
				expect(serialized).toContain("created by cli");
				return { sse: openAiChatTextSse("resumed context visible", { usage: { prompt_tokens: 40, completion_tokens: 6 } }) };
			}
			if (body.messages?.some((message) => message.role === "tool")) {
				return { sse: openAiChatTextSse("created cli file", { usage: { prompt_tokens: 30, completion_tokens: 5 } }) };
			}
			return {
				sse: openAiChatToolCallSse([
					{ id: "write-cli", name: "write_file", arguments: { path: "cli-target.txt", content: "created by cli\n" }, argumentChunks: 3 },
				], { usage: { prompt_tokens: 18, completion_tokens: 4 } }),
			};
		});
		cleanup.push(server.close);
		writeConfig(home, server.baseUrl);

		const common = ["--home", home, "--cwd", cwd, "--permission-mode", "bypassPermissions", "--json"];
		const first = await runCli(["run", "create the cli target", ...common]);
		expect(first.code).toBe(0);
		expect(first.stderr).toBe("");
		const events = jsonLines(first.stdout);
		const result = events.find((entry) => entry.type === "result") as { stopReason?: string; text?: string; sessionId?: string } | undefined;
		expect(result?.stopReason).toBe("end_turn");
		expect(result?.text).toBe("created cli file");
		expect(result?.sessionId).toBeTruthy();
		const writeCompleted = events.some((entry) => entry.type === "tool.completed" && entry.name === "write_file");
		if (!writeCompleted) throw new Error(`missing write_file completion in CLI output:\n${first.stdout}\nstderr:\n${first.stderr}`);
		expect(fs.readFileSync(path.join(cwd, "cli-target.txt"), "utf8")).toBe("created by cli\n");

		const sessions = await runCli(["sessions", "--home", home, "--cwd", cwd, "--json"]);
		expect(sessions.code).toBe(0);
		const sessionList = JSON.parse(sessions.stdout) as { sessions?: Array<{ sessionId: string; messageCount: number }> };
		expect(sessionList.sessions?.some((session) => session.sessionId === result?.sessionId)).toBe(true);

		const resumed = await runCli(["run", "continue after resume", "--session", result!.sessionId!, ...common]);
		expect(resumed.code).toBe(0);
		const resumedResult = jsonLines(resumed.stdout).find((entry) => entry.type === "result") as { stopReason?: string; text?: string } | undefined;
		expect(resumedResult).toMatchObject({ stopReason: "end_turn", text: "resumed context visible" });
		expect(server.requests.length).toBe(3);
	});
});
