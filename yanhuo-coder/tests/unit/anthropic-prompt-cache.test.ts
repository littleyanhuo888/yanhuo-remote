import { afterEach, describe, expect, test } from "bun:test";
import { streamAnthropicStep } from "../../packages/providers/src/anthropic";
import { capabilitiesFor } from "../../packages/providers/src/capabilities";
import { ProviderHttpClient } from "../../packages/providers/src/http";
import type { ProviderConfig } from "../../packages/shared/src/types";

function sseDoneResponse(): Response {
	const body = [
		'event: message_start',
		'data: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":0}}}',
		'',
		'event: content_block_start',
		'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"ok"}}',
		'',
		'event: message_delta',
		'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}',
		'',
		'event: message_stop',
		'data: {"type":"message_stop"}',
		'',
	].join("\n");
	return new Response(body, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

function hasAnyCacheControl(value: unknown): boolean {
	if (!value || typeof value !== "object") return false;
	if ("cache_control" in (value as Record<string, unknown>)) return true;
	for (const child of Object.values(value as Record<string, unknown>)) {
		if (hasAnyCacheControl(child)) return true;
	}
	return false;
}

describe("Anthropic prompt caching (5.1)", () => {
	const servers: Array<ReturnType<typeof Bun.serve>> = [];
	const origDisable = process.env.YANHUO_DISABLE_PROMPT_CACHE;

	afterEach(() => {
		while (servers.length > 0) {
			servers.pop()?.stop(true);
		}
		if (origDisable === undefined) delete process.env.YANHUO_DISABLE_PROMPT_CACHE;
		else process.env.YANHUO_DISABLE_PROMPT_CACHE = origDisable;
	});

	test("adds cache_control to system end, tools end, and latest user message", async () => {
		const seen: Array<Record<string, unknown>> = [];
		const server = Bun.serve({
			port: 0,
			async fetch(req) {
				seen.push((await req.json()) as Record<string, unknown>);
				return sseDoneResponse();
			},
		});
		servers.push(server);

		const provider: ProviderConfig = {
			id: "cache-test-ok",
			name: "Cache OK",
			protocol: "anthropic",
			baseUrl: `http://127.0.0.1:${server.port}`,
			apiKey: "test-key",
			models: [{ id: "claude-test" }],
			maxRetries: 0,
		};
		const capabilities = capabilitiesFor(provider, "claude-test", "off");
		const http = new ProviderHttpClient({ maxRetries: 0 });

		const result = await streamAnthropicStep({
			http,
			provider,
			model: "claude-test",
			reasoningEffort: "off",
			capabilities,
			messages: [
				{ role: "system", content: "You are helpful." },
				{ role: "user", content: "first question" },
				{ role: "assistant", content: "first answer" },
				{ role: "user", content: "second question" },
			],
			tools: [
				{ name: "tool_a", description: "a", inputSchema: { type: "object" } },
				{ name: "tool_b", description: "b", inputSchema: { type: "object" } },
			],
		});

		expect(result.text).toBe("ok");
		expect(seen).toHaveLength(1);
		const body = seen[0]!;
		const system = body.system as Array<Record<string, unknown>>;
		expect(Array.isArray(system)).toBe(true);
		expect(system.at(-1)?.cache_control).toEqual({ type: "ephemeral" });

		const tools = body.tools as Array<Record<string, unknown>>;
		expect(tools[0]?.cache_control).toBeUndefined();
		expect(tools[1]?.cache_control).toEqual({ type: "ephemeral" });

		const msgs = body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
		expect(msgs[0]?.content.at(-1)?.cache_control).toBeUndefined();
		expect(msgs[2]?.content.at(-1)?.cache_control).toEqual({ type: "ephemeral" });
	});

	test("falls back once on HTTP 400 and remembers unsupported provider for this run", async () => {
		const seen: Array<Record<string, unknown>> = [];
		const server = Bun.serve({
			port: 0,
			async fetch(req) {
				const body = (await req.json()) as Record<string, unknown>;
				seen.push(body);
				if (hasAnyCacheControl(body)) {
					return new Response(JSON.stringify({ error: { message: "unknown field cache_control" } }), {
						status: 400,
						headers: { "content-type": "application/json" },
					});
				}
				return sseDoneResponse();
			},
		});
		servers.push(server);

		const provider: ProviderConfig = {
			id: "cache-test-fallback",
			name: "Compat Gateway",
			protocol: "anthropic",
			baseUrl: `http://127.0.0.1:${server.port}`,
			apiKey: "test-key",
			models: [{ id: "claude-test" }],
			maxRetries: 0,
		};
		const capabilities = capabilitiesFor(provider, "claude-test", "off");
		const http = new ProviderHttpClient({ maxRetries: 0 });
		const opts = {
			http,
			provider,
			model: "claude-test",
			reasoningEffort: "off" as const,
			capabilities,
			messages: [
				{ role: "system" as const, content: "sys" },
				{ role: "user" as const, content: "hi" },
			],
			tools: [{ name: "tool_a", description: "a", inputSchema: { type: "object" } }],
		};

		const r1 = await streamAnthropicStep(opts);
		expect(r1.text).toBe("ok");
		expect(seen).toHaveLength(2);
		expect(hasAnyCacheControl(seen[0])).toBe(true);
		expect(hasAnyCacheControl(seen[1])).toBe(false);

		// Second call must skip cache_control immediately (only 1 request).
		const r2 = await streamAnthropicStep(opts);
		expect(r2.text).toBe("ok");
		expect(seen).toHaveLength(3);
		expect(hasAnyCacheControl(seen[2])).toBe(false);
	});

	test("respects env switch to disable prompt caching", async () => {
		process.env.YANHUO_DISABLE_PROMPT_CACHE = "1";
		const seen: Array<Record<string, unknown>> = [];
		const server = Bun.serve({
			port: 0,
			async fetch(req) {
				seen.push((await req.json()) as Record<string, unknown>);
				return sseDoneResponse();
			},
		});
		servers.push(server);

		const provider: ProviderConfig = {
			id: "cache-test-disabled",
			name: "Disabled",
			protocol: "anthropic",
			baseUrl: `http://127.0.0.1:${server.port}`,
			apiKey: "test-key",
			models: [{ id: "claude-test" }],
			maxRetries: 0,
		};
		const capabilities = capabilitiesFor(provider, "claude-test", "off");
		const http = new ProviderHttpClient({ maxRetries: 0 });
		await streamAnthropicStep({
			http,
			provider,
			model: "claude-test",
			reasoningEffort: "off",
			capabilities,
			messages: [
				{ role: "system", content: "sys" },
				{ role: "user", content: "hi" },
			],
			tools: [{ name: "tool_a", description: "a", inputSchema: { type: "object" } }],
		});
		expect(seen).toHaveLength(1);
		expect(hasAnyCacheControl(seen[0])).toBe(false);
	});

	test("does not disable caching when cache-free retry also returns HTTP 400", async () => {
		const seen: Array<Record<string, unknown>> = [];
		const server = Bun.serve({
			port: 0,
			async fetch(req) {
				const body = (await req.json()) as Record<string, unknown>;
				seen.push(body);
				return new Response(JSON.stringify({ error: { message: "bad prompt" } }), {
					status: 400,
					headers: { "content-type": "application/json" },
				});
			},
		});
		servers.push(server);

		const provider: ProviderConfig = {
			id: "cache-test-real-400",
			name: "Real 400",
			protocol: "anthropic",
			baseUrl: `http://127.0.0.1:${server.port}`,
			apiKey: "test-key",
			models: [{ id: "claude-test" }],
			maxRetries: 0,
		};
		const capabilities = capabilitiesFor(provider, "claude-test", "off");
		const http = new ProviderHttpClient({ maxRetries: 0 });
		const opts = {
			http,
			provider,
			model: "claude-test",
			reasoningEffort: "off" as const,
			capabilities,
			messages: [
				{ role: "system" as const, content: "sys" },
				{ role: "user" as const, content: "hi" },
			],
		};

		await expect(streamAnthropicStep(opts)).rejects.toThrow();
		expect(seen).toHaveLength(2);
		expect(hasAnyCacheControl(seen[0])).toBe(true);
		expect(hasAnyCacheControl(seen[1])).toBe(false);

		// Next call still tries with cache_control because the retry did not succeed.
		await expect(streamAnthropicStep(opts)).rejects.toThrow();
		expect(seen).toHaveLength(4);
		expect(hasAnyCacheControl(seen[2])).toBe(true);
	});

	test("marks the last non-taskState block instead of ephemeral taskState", async () => {
		const seen: Array<Record<string, unknown>> = [];
		const server = Bun.serve({
			port: 0,
			async fetch(req) {
				seen.push((await req.json()) as Record<string, unknown>);
				return sseDoneResponse();
			},
		});
		servers.push(server);

		const provider: ProviderConfig = {
			id: "cache-test-taskstate",
			name: "Cache TaskState",
			protocol: "anthropic",
			baseUrl: `http://127.0.0.1:${server.port}`,
			apiKey: "test-key",
			models: [{ id: "claude-test" }],
			maxRetries: 0,
		};
		const capabilities = capabilitiesFor(provider, "claude-test", "off");
		const http = new ProviderHttpClient({ maxRetries: 0 });

		await streamAnthropicStep({
			http,
			provider,
			model: "claude-test",
			reasoningEffort: "off",
			capabilities,
			messages: [
				{ role: "system", content: "You are helpful." },
				{ role: "user", content: "read file" },
				{
					role: "assistant",
					content: "",
					toolCalls: [{ id: "c1", name: "read_file", argumentsJson: '{"path":"a.txt"}' }],
				},
				{ role: "tool", toolCallId: "c1", name: "read_file", content: "file content" },
				{
					role: "user",
					content: "[Yanhuo task state - ephemeral runtime context]\nruntime state",
					metadata: { ephemeral: true, taskState: true },
				},
			],
		});

		expect(seen).toHaveLength(1);
		const msgs = seen[0]!.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
		const lastUser = msgs[msgs.length - 1]!;
		expect(lastUser.role).toBe("user");
		expect(lastUser.content).toHaveLength(2);
		expect(lastUser.content[0]?.type).toBe("tool_result");
		expect(lastUser.content[0]?.cache_control).toEqual({ type: "ephemeral" });
		expect(lastUser.content[1]?.type).toBe("text");
		expect(lastUser.content[1]?.cache_control).toBeUndefined();
	});

	test("splits a merged task-state user message back into cacheable content and non-cached state blocks", async () => {
		const seen: Array<Record<string, unknown>> = [];
		const server = Bun.serve({
			port: 0,
			async fetch(req) {
				seen.push((await req.json()) as Record<string, unknown>);
				return sseDoneResponse();
			},
		});
		servers.push(server);

		const provider: ProviderConfig = {
			id: "cache-test-merged",
			name: "Cache Merged",
			protocol: "anthropic",
			baseUrl: `http://127.0.0.1:${server.port}`,
			apiKey: "test-key",
			models: [{ id: "claude-test" }],
			maxRetries: 0,
		};
		const capabilities = capabilitiesFor(provider, "claude-test", "off");
		const http = new ProviderHttpClient({ maxRetries: 0 });

		// The core merged wire format: real user content first, then the separator,
		// then the volatile runtime state trailing inside the same user message.
		const mergedContent = "please write the release notes\n\n[Yanhuo task state - ephemeral runtime context]\nvolatile runtime state";
		await streamAnthropicStep({
			http,
			provider,
			model: "claude-test",
			reasoningEffort: "off",
			capabilities,
			messages: [
				{ role: "system", content: "You are helpful." },
				{ role: "user", content: mergedContent, metadata: { taskStateMerged: true } },
			],
		});

		expect(seen).toHaveLength(1);
		const msgs = seen[0]!.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
		const lastUser = msgs[msgs.length - 1]!;
		expect(lastUser.role).toBe("user");
		// One user-role wire message (the alternation fix), but the volatile state is
		// a separate trailing block so cache placement can skip it.
		expect(lastUser.content).toHaveLength(2);
		expect(lastUser.content[0]?.type).toBe("text");
		expect(lastUser.content[0]?.text).toBe("please write the release notes");
		expect(lastUser.content[1]?.type).toBe("text");
		expect(String(lastUser.content[1]?.text ?? "")).toContain("[Yanhuo task state");
		// The cache breakpoint belongs on the stable real content, never on the
		// volatile state block.
		expect(lastUser.content[0]?.cache_control).toEqual({ type: "ephemeral" });
		expect(lastUser.content[1]?.cache_control).toBeUndefined();
	});
});
