import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
	openAiChatTextSse,
	openAiChatToolCallSse,
	startMockModelServer,
} from "../helpers/mockModelServer";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";

const STEPS = 30;
const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
	while (cleanup.length) await cleanup.pop()!();
});

registerTempDirCleanup();

function writeWorkspaceFiles(cwd: string): void {
	for (let i = 1; i <= STEPS; i++) {
		const name = `file-${String(i).padStart(2, "0")}.txt`;
		const lines = Array.from(
			{ length: 24 },
			(_, idx) => `module_${i}_line_${idx + 1}: const value_${i}_${idx} = "${"x".repeat(32)}";`,
		);
		fs.writeFileSync(path.join(cwd, name), lines.join("\n") + "\n", "utf8");
	}
}

function writeConfig(
	home: string,
	protocol: "anthropic" | "openai-chat",
	baseUrl: string,
): void {
	fs.mkdirSync(home, { recursive: true });
	fs.writeFileSync(
		path.join(home, "config.json"),
		JSON.stringify(
			{
				version: 3,
				active: { providerId: "mock", model: "m", reasoningEffort: "off" },
				providers: [
					{
						id: "mock",
						name: "Mock Provider",
						protocol,
						baseUrl,
						apiKey: "test-key",
						defaultModel: "m",
						models: [
							{
								id: "m",
								label: "Mock Model",
								contextWindow: 200000,
								maxOutputTokens: 4096,
								supportsReasoning: false,
								supportsTools: true,
								supportsParallelToolCalls: false,
							},
						],
					},
				],
				mcpServers: {},
				permissionDefaults: { mode: "bypassPermissions", allow: [], deny: [], ask: [] },
				hooks: [],
				memory: { enabled: false, projectFiles: false },
				trustedProjects: [],
				ui: { theme: "system", showReasoning: false },
			},
			null,
			2,
		),
	);
}

async function runCli(
	args: string[],
	home: string,
	timeoutMs = 30000,
): Promise<{ code: number; stdout: string; stderr: string }> {
	const baseEnv: Record<string, string | undefined> = { ...process.env };
	delete baseEnv.YANHUO_CODER_PROVIDERS;
	delete baseEnv.YANHUO_CODER_PROVIDERS_PATH;
	delete baseEnv.YANHUO_MODEL_PROXY_PROVIDERS;
	delete baseEnv.YANHUO_MODEL_PROXY_PROVIDERS_PATH;
	delete baseEnv.YANHUO_DISABLE_PROMPT_CACHE;
	const child = spawn(
		process.execPath,
		[path.resolve("apps/cli/src/main.ts"), ...args],
		{
			cwd: path.resolve("."),
			env: {
				...baseEnv,
				HOME: home,
				USERPROFILE: home,
				NO_COLOR: "1",
			} as NodeJS.ProcessEnv,
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stdout.on("data", (chunk) => {
		stdout += chunk;
	});
	child.stderr.on("data", (chunk) => {
		stderr += chunk;
	});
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

function sseFrame(data: unknown): string {
	return `data: ${JSON.stringify(data)}\n\n`;
}

function anthropicToolUseSse(id: string, name: string, input: Record<string, unknown>): string[] {
	return [
		sseFrame({
			type: "message_start",
			message: { usage: { input_tokens: 100, output_tokens: 1 } },
		}),
		sseFrame({
			type: "content_block_start",
			index: 0,
			content_block: { type: "tool_use", id, name, input: {} },
		}),
		sseFrame({
			type: "content_block_delta",
			index: 0,
			delta: { type: "input_json_delta", partial_json: JSON.stringify(input) },
		}),
		sseFrame({ type: "content_block_stop", index: 0 }),
		sseFrame({
			type: "message_delta",
			delta: { stop_reason: "tool_use" },
			usage: { output_tokens: 16 },
		}),
		sseFrame({ type: "message_stop" }),
	];
}

function anthropicTextSse(text: string): string[] {
	return [
		sseFrame({
			type: "message_start",
			message: { usage: { input_tokens: 100, output_tokens: 1 } },
		}),
		sseFrame({
			type: "content_block_start",
			index: 0,
			content_block: { type: "text", text: "" },
		}),
		sseFrame({
			type: "content_block_delta",
			index: 0,
			delta: { type: "text_delta", text },
		}),
		sseFrame({ type: "content_block_stop", index: 0 }),
		sseFrame({
			type: "message_delta",
			delta: { stop_reason: "end_turn" },
			usage: { output_tokens: 8 },
		}),
		sseFrame({ type: "message_stop" }),
	];
}

function stripCacheControl(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(stripCacheControl);
	if (!value || typeof value !== "object") return value;
	const out: Record<string, unknown> = {};
	for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
		if (key === "cache_control") continue;
		out[key] = stripCacheControl(child);
	}
	return out;
}

function approxTokens(chars: number): number {
	return chars / 4;
}

interface CacheSegment {
	text: string;
	hasBreakpoint: boolean;
}

function flattenAnthropicSegments(body: Record<string, unknown>): {
	segments: CacheSegment[];
	taskStateHasCacheControl: boolean;
} {
	const segments: CacheSegment[] = [];
	let taskStateHasCacheControl = false;

	const pushArray = (items: unknown, prefix: string) => {
		if (!Array.isArray(items)) return;
		for (const item of items) {
			const record = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
			const hasBreakpoint = Boolean(record.cache_control);
			if (
				hasBreakpoint &&
				typeof record.text === "string" &&
				record.text.includes("[Yanhuo task state")
			) {
				taskStateHasCacheControl = true;
			}
			segments.push({
				text: `${prefix}:${JSON.stringify(stripCacheControl(item))}\n`,
				hasBreakpoint,
			});
		}
	};

	pushArray(body.tools, "tool");
	if (Array.isArray(body.system)) {
		pushArray(body.system, "system");
	} else if (typeof body.system === "string") {
		segments.push({ text: `system:${JSON.stringify(body.system)}\n`, hasBreakpoint: false });
	}
	if (Array.isArray(body.messages)) {
		for (const msg of body.messages) {
			const record = msg && typeof msg === "object" ? (msg as Record<string, unknown>) : {};
			const role = String(record.role ?? "");
			if (Array.isArray(record.content)) {
				pushArray(record.content, `msg:${role}`);
			} else {
				segments.push({
					text: `msg:${role}:${JSON.stringify(stripCacheControl(record.content))}\n`,
					hasBreakpoint: false,
				});
			}
		}
	}
	return { segments, taskStateHasCacheControl };
}

function commonPrefixLength(a: string, b: string): number {
	const len = Math.min(a.length, b.length);
	let i = 0;
	while (i < len && a.charCodeAt(i) === b.charCodeAt(i)) i++;
	return i;
}

describe("prompt cache 30-step CLI regression", () => {
	test("Anthropic input cost stays <= 30% of uncached across 30 file reads", async () => {
		const home = makeTempDir("yc-pc-anth-home-");
		const cwd = makeTempDir("yc-pc-anth-cwd-");
		writeWorkspaceFiles(cwd);

		const cachedPrefixes = new Set<string>();
		let totalCachedCost = 0;
		let totalUncachedCost = 0;
		let sawTaskStateCacheControl = false;
		let step = 0;

		const server = await startMockModelServer((req) => {
			const body = (req.body ?? {}) as Record<string, unknown>;
			const { segments, taskStateHasCacheControl } = flattenAnthropicSegments(body);
			if (taskStateHasCacheControl) sawTaskStateCacheControl = true;

			let acc = "";
			let matchedLen = 0;
			let highestBpLen = 0;
			const newPrefixes: string[] = [];
			for (const seg of segments) {
				acc += seg.text;
				// Real Anthropic prompt caching hits any previously cached prefix
				// regardless of whether the current request keeps a breakpoint on
				// that earlier block.
				if (cachedPrefixes.has(acc)) {
					matchedLen = acc.length;
				}
				if (seg.hasBreakpoint) {
					if (!cachedPrefixes.has(acc)) {
						newPrefixes.push(acc);
					}
					highestBpLen = acc.length;
				}
			}
			for (const p of newPrefixes) cachedPrefixes.add(p);

			const totalLen = acc.length;
			const cacheRead = approxTokens(matchedLen);
			const cacheWrite = approxTokens(Math.max(0, highestBpLen - matchedLen));
			const uncached = approxTokens(Math.max(0, totalLen - Math.max(highestBpLen, matchedLen)));
			totalCachedCost += cacheWrite * 1.25 + cacheRead * 0.1 + uncached;
			totalUncachedCost += approxTokens(totalLen);

			step += 1;
			if (step <= STEPS) {
				return {
					sse: anthropicToolUseSse(`call_${step}`, "read_file", {
						path: `file-${String(step).padStart(2, "0")}.txt`,
					}),
				};
			}
			return { sse: anthropicTextSse("done") };
		});
		cleanup.push(server.close);
		writeConfig(home, "anthropic", server.baseUrl);

		const result = await runCli(
			[
				"run",
				"Read all 30 files sequentially",
				"--home",
				home,
				"--cwd",
				cwd,
				"--permission-mode",
				"bypassPermissions",
				"--max-steps",
				"40",
				"--json",
			],
			home,
		);
		expect(result.code, `stdout=${result.stdout}\nstderr=${result.stderr}`).toBe(0);
		expect(server.requests.length).toBe(STEPS + 1);
		expect(sawTaskStateCacheControl).toBe(false);

		const ratio = totalCachedCost / totalUncachedCost;
		console.log(
			`[prompt-cache-regression] Anthropic cost ratio = ${(ratio * 100).toFixed(2)}% (cached=${totalCachedCost.toFixed(1)}, uncached=${totalUncachedCost.toFixed(1)})`,
		);
		expect(ratio).toBeLessThanOrEqual(0.3);
	}, 30000);

	test("OpenAI-compatible adjacent requests preserve >= 85% reusable prefix across 30 file reads", async () => {
		const home = makeTempDir("yc-pc-oai-home-");
		const cwd = makeTempDir("yc-pc-oai-cwd-");
		writeWorkspaceFiles(cwd);

		const serializedRequests: string[] = [];
		const taskStateAtEnd: boolean[] = [];
		let step = 0;

		const server = await startMockModelServer((req) => {
			const body = (req.body ?? {}) as Record<string, unknown>;
			const messages = Array.isArray(body.messages) ? body.messages : [];
			const last = messages[messages.length - 1] as Record<string, unknown> | undefined;
			taskStateAtEnd.push(
				typeof last?.content === "string" && last.content.includes("[Yanhuo task state"),
			);
			serializedRequests.push(
				JSON.stringify({ tools: body.tools ?? [], messages }),
			);

			step += 1;
			if (step <= STEPS) {
				return {
					sse: openAiChatToolCallSse([
						{
							id: `call_${step}`,
							name: "read_file",
							arguments: { path: `file-${String(step).padStart(2, "0")}.txt` },
						},
					]),
				};
			}
			return { sse: openAiChatTextSse("done") };
		});
		cleanup.push(server.close);
		writeConfig(home, "openai-chat", server.baseUrl);

		const result = await runCli(
			[
				"run",
				"Read all 30 files sequentially",
				"--home",
				home,
				"--cwd",
				cwd,
				"--permission-mode",
				"bypassPermissions",
				"--max-steps",
				"40",
				"--json",
			],
			home,
		);
		expect(result.code, `stdout=${result.stdout}\nstderr=${result.stderr}`).toBe(0);
		expect(server.requests.length).toBe(STEPS + 1);
		expect(taskStateAtEnd.every(Boolean)).toBe(true);

		let totalPrefix = 0;
		let totalPrev = 0;
		const ratios: number[] = [];
		for (let i = 1; i < serializedRequests.length; i++) {
			const prev = serializedRequests[i - 1]!;
			const curr = serializedRequests[i]!;
			const lcp = commonPrefixLength(prev, curr);
			totalPrefix += lcp;
			totalPrev += prev.length;
			ratios.push(lcp / prev.length);
		}
		const aggregateRatio = totalPrefix / totalPrev;
		const avgRatio = ratios.reduce((a, b) => a + b, 0) / ratios.length;
		const minRatio = Math.min(...ratios);
		console.log(
			`[prompt-cache-regression] OpenAI prefix reuse: aggregate=${(aggregateRatio * 100).toFixed(2)}% avg=${(avgRatio * 100).toFixed(2)}% min=${(minRatio * 100).toFixed(2)}%`,
		);
		expect(aggregateRatio).toBeGreaterThanOrEqual(0.85);
		expect(avgRatio).toBeGreaterThanOrEqual(0.85);
	}, 30000);
});
