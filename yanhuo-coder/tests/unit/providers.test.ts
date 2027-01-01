import { afterEach, describe, expect, test } from "bun:test";
import {
	buildOpenAiPromptCacheKey,
	createProviderStreamer,
	openAiPromptCacheSupportKey,
	isProviderRequestError,
	ProviderHttpClient,
	resetOpenAiPromptCacheState,
} from "../../packages/providers/src/index";
import type { ProviderConfig } from "../../packages/shared/src/index";
import { anthropicAuthHeaders } from "../../packages/providers/src/anthropic";
import {
	anthropicTextSse,
	openAiChatTextSse,
	openAiChatToolCallSse,
	startMockModelServer,
} from "../helpers/mockModelServer";

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
	resetOpenAiPromptCacheState();
	delete process.env.YANHUO_DISABLE_PROMPT_CACHE;
	while (closers.length) await closers.pop()!();
});

function provider(baseUrl: string, protocol: ProviderConfig["protocol"] = "openai-chat", overrides: Partial<ProviderConfig> = {}): ProviderConfig {
	return {
		id: "p",
		name: "Mock Provider",
		protocol,
		baseUrl,
		apiKey: "sk-live-secret",
		timeoutMs: 3000,
		maxRetries: 0,
		models: [{
			id: "m",
			contextWindow: 128000,
			maxOutputTokens: 4096,
			supportsReasoning: true,
			supportsTools: true,
			supportsParallelToolCalls: true,
		}],
		...overrides,
	};
}

function streamOptions(target: ProviderConfig) {
	return {
		provider: target,
		model: "m",
		reasoningEffort: "medium" as const,
		messages: [
			{ role: "system" as const, content: "system" },
			{ role: "user" as const, content: "hello" },
		],
		tools: [{
			name: "read_file",
			description: "Read a file",
			inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
			readOnly: true,
		}],
		signal: new AbortController().signal,
	};
}

describe("provider streaming", () => {
	test("streams OpenAI chat text, reasoning, usage, and sends capability-aware parameters", async () => {
		const server = await startMockModelServer((request) => {
			const body = request.body as Record<string, unknown>;
			expect(request.url).toBe("/v1/chat/completions");
			expect(request.headers.authorization).toBe("Bearer sk-live-secret");
			expect(body.stream).toBe(true);
			expect(body.reasoning_effort).toBe("medium");
			expect(body.max_tokens).toBe(4096);
			expect(Array.isArray(body.tools)).toBe(true);
			expect(body.parallel_tool_calls).toBe(true);
			return { sse: openAiChatTextSse("hello world", { reasoning: "thinking", usage: { prompt_tokens: 12, completion_tokens: 5 }, chunks: 3 }) };
		});
		closers.push(server.close);
		const deltas: string[] = [];
		const result = await createProviderStreamer().streamModelStep({
			...streamOptions(provider(server.baseUrl)),
			onDelta: (delta) => {
				if (delta.textDelta) deltas.push(delta.textDelta);
			},
		});
		expect(result.text).toBe("hello world");
		expect(result.reasoning).toBe("thinking");
		expect(result.usage.inputTokens).toBe(12);
		expect(result.usage.outputTokens).toBe(5);
		expect(deltas.join("")).toBe("hello world");
		expect(result.transport).toBe("chat-completions");
	});

	test("response-header timeout does not abort a slow streaming body", async () => {
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				setTimeout(() => {
					controller.enqueue(new TextEncoder().encode("late body"));
					controller.close();
				}, 45);
			},
		});
		const client = new ProviderHttpClient({
			timeoutMs: 10,
			maxRetries: 0,
			fetch: (async () => new Response(body, { status: 200, headers: { "content-type": "text/plain" } })) as unknown as typeof fetch,
		});
		const response = await client.request({
			provider: provider("http://provider.invalid/v1"),
			url: "http://provider.invalid/v1/chat/completions",
			method: "POST",
			headers: {},
			body: "{}",
		});
		expect(await response.text()).toBe("late body");
	});

	test("accumulates fragmented OpenAI tool calls across multiple indexes", async () => {
		const server = await startMockModelServer(() => ({
			sse: openAiChatToolCallSse([
				{ id: "call-a", name: "read_file", arguments: { path: "src/a.ts" }, argumentChunks: 4 },
				{ id: "call-b", name: "glob", arguments: { pattern: "**/*.ts" }, argumentChunks: 2 },
			], { usage: { prompt_tokens: 20, completion_tokens: 8 } }),
		}));
		closers.push(server.close);
		const result = await createProviderStreamer().streamModelStep(streamOptions(provider(server.baseUrl)));
		expect(result.toolCalls).toHaveLength(2);
		expect(result.toolCalls[0]).toMatchObject({ id: "call-a", name: "read_file" });
		expect(JSON.parse(result.toolCalls[0]!.argumentsJson)).toEqual({ path: "src/a.ts" });
		expect(result.toolCalls[1]).toMatchObject({ id: "call-b", name: "glob" });
		expect(JSON.parse(result.toolCalls[1]!.argumentsJson)).toEqual({ pattern: "**/*.ts" });
	});

	test("keeps implicit-index OpenAI tool argument fragments in one tool call", async () => {
		const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
		const server = await startMockModelServer(() => ({
			sse: [
				frame({ choices: [{ delta: { tool_calls: [{ id: "call-implicit", function: { name: "read_file" } }] } }] }),
				frame({ choices: [{ delta: { tool_calls: [{ function: { arguments: "{\"path\":" } }] } }] }),
				frame({ choices: [{ delta: { tool_calls: [{ function: { arguments: "\"implicit.ts\"}" } }] } }] }),
				"data: [DONE]\n\n",
			],
		}));
		closers.push(server.close);
		const result = await createProviderStreamer().streamModelStep(streamOptions(provider(server.baseUrl)));
		expect(result.toolCalls).toHaveLength(1);
		expect(result.toolCalls[0]).toMatchObject({ id: "call-implicit", name: "read_file" });
		expect(JSON.parse(result.toolCalls[0]!.argumentsJson)).toEqual({ path: "implicit.ts" });
	});

	test("omits reasoning and tool parameters for models that do not support them", async () => {
		const server = await startMockModelServer((request) => {
			const body = request.body as Record<string, unknown>;
			expect("reasoning_effort" in body).toBe(false);
			expect("tools" in body).toBe(false);
			expect("parallel_tool_calls" in body).toBe(false);
			return { sse: openAiChatTextSse("plain") };
		});
		closers.push(server.close);
		const target = provider(server.baseUrl, "openai-compatible", {
			models: [{ id: "m", supportsReasoning: false, supportsTools: false }],
		});
		const result = await createProviderStreamer().streamModelStep(streamOptions(target));
		expect(result.text).toBe("plain");
	});

	test("retries a retryable 429 and honors retry-after through transport options", async () => {
		const server = await startMockModelServer((request) => {
			if (request.count === 1) {
				return { status: 429, headers: { "retry-after": "0" }, json: { error: { message: "slow down" } } };
			}
			return { sse: openAiChatTextSse("recovered") };
		});
		closers.push(server.close);
		const target = provider(server.baseUrl, "openai-chat", { maxRetries: 1 });
		const result = await createProviderStreamer({ baseBackoffMs: 1, maxRetryAfterMs: 1, random: () => 0 }).streamModelStep(streamOptions(target));
		expect(result.text).toBe("recovered");
		expect(server.requests).toHaveLength(2);
	});

	test("classifies authentication errors and redacts secrets from upstream details", async () => {
		const server = await startMockModelServer(() => ({
			status: 401,
			json: { error: { message: "bad key sk-live-secret in authorization" } },
		}));
		closers.push(server.close);
		try {
			await createProviderStreamer().streamModelStep(streamOptions(provider(server.baseUrl)));
			throw new Error("expected provider request to fail");
		} catch (error) {
			expect(isProviderRequestError(error)).toBe(true);
			if (!isProviderRequestError(error)) throw error;
			expect(error.kind).toBe("auth");
			expect(error.status).toBe(401);
			expect(error.message).not.toContain("sk-live-secret");
		}
	});

	test("downgrades reasoning once when the selected model rejects that parameter", async () => {
		const server = await startMockModelServer((request) => {
			if (request.count === 1) {
				expect((request.body as Record<string, unknown>).reasoning_effort).toBe("medium");
				return { status: 400, json: { error: { message: "unknown parameter reasoning_effort" } } };
			}
			expect("reasoning_effort" in (request.body as Record<string, unknown>)).toBe(false);
			return { sse: openAiChatTextSse("without reasoning") };
		});
		closers.push(server.close);
		const result = await createProviderStreamer().streamModelStep(streamOptions(provider(server.baseUrl)));
		expect(result.text).toBe("without reasoning");
		expect(result.reasoningDowngraded).toBe(true);
		expect(server.requests).toHaveLength(2);
	});

	test("adapts OpenAI chat payloads when a compatible gateway rejects optional parameters", async () => {
		const server = await startMockModelServer((request) => {
			const body = request.body as Record<string, unknown>;
			if (request.count === 1) {
				expect(body.parallel_tool_calls).toBe(true);
				return { status: 400, json: { error: { message: "unknown parameter parallel_tool_calls" } } };
			}
			if (request.count === 2) {
				expect("parallel_tool_calls" in body).toBe(false);
				expect(body.max_tokens).toBe(4096);
				return { status: 400, json: { error: { message: "unsupported parameter max_tokens" } } };
			}
			expect("parallel_tool_calls" in body).toBe(false);
			expect("max_tokens" in body).toBe(false);
			expect(body.stream_options).toBeTruthy();
			return { sse: openAiChatTextSse("gateway adapted") };
		});
		closers.push(server.close);
		const result = await createProviderStreamer().streamModelStep(streamOptions(provider(server.baseUrl, "openai-compatible")));
		expect(result.text).toBe("gateway adapted");
		expect(server.requests).toHaveLength(3);
	});

	test("adapts OpenAI Responses payloads when a compatible gateway rejects optional parameters", async () => {
		const server = await startMockModelServer((request) => {
			const body = request.body as Record<string, unknown>;
			if (request.count === 1) {
				expect(body.parallel_tool_calls).toBe(true);
				return { status: 400, json: { error: { message: "unsupported parameter parallel_tool_calls" } } };
			}
			expect("parallel_tool_calls" in body).toBe(false);
			expect(body.max_output_tokens).toBe(4096);
			return { json: { status: "completed", output: [{ type: "message", content: "responses adapted" }] } };
		});
		closers.push(server.close);
		const result = await createProviderStreamer().streamModelStep(streamOptions(provider(server.baseUrl, "openai-responses")));
		expect(result.text).toBe("responses adapted");
		expect(server.requests).toHaveLength(2);
	});

	test("streams OpenAI Responses output and fragmented function calls", async () => {
		const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
		const server = await startMockModelServer((request) => {
			const body = request.body as Record<string, unknown>;
			expect(request.url).toBe("/v1/responses");
			expect(body.instructions).toBe("system");
			expect((body.reasoning as { effort?: string }).effort).toBe("medium");
			expect(body.max_output_tokens).toBe(4096);
			expect((body.tools as Array<Record<string, unknown>>)[0]).toMatchObject({ type: "function", name: "read_file" });
			return {
				sse: [
					frame({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc-1", call_id: "call-r", name: "read_file", arguments: "" } }),
					frame({ type: "response.function_call_arguments.delta", item_id: "fc-1", output_index: 0, delta: "{\"path\":" }),
					frame({ type: "response.function_call_arguments.delta", item_id: "fc-1", output_index: 0, delta: "\"src/a.ts\"}" }),
					frame({ type: "response.output_text.delta", delta: "responses answer" }),
					frame({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 15, output_tokens: 6 }, output: [{ type: "function_call", id: "fc-1", call_id: "call-r", name: "read_file", arguments: "{\"path\":\"src/a.ts\"}" }] } }),
				],
			};
		});
		closers.push(server.close);
		const result = await createProviderStreamer().streamModelStep(streamOptions(provider(server.baseUrl, "openai-responses")));
		expect(result.text).toBe("responses answer");
		expect(result.toolCalls).toHaveLength(1);
		expect(result.toolCalls[0]).toMatchObject({ id: "call-r", name: "read_file" });
		expect(JSON.parse(result.toolCalls[0]!.argumentsJson)).toEqual({ path: "src/a.ts" });
		expect(result.usage.inputTokens).toBe(15);
		expect(result.transport).toBe("responses");
	});

	test("builds bounded deterministic OpenAI prompt cache keys from the real routing inputs", () => {
		const target = provider("http://provider.invalid/v1", "openai-responses");
		const base = {
			sessionId: "session-a",
			provider: target,
			model: "m",
			systemPrompt: "system prompt",
		};
		const key = buildOpenAiPromptCacheKey(base);
		if (!key) throw new Error("expected a prompt cache key for a real session id");
		expect(key).toMatch(/^[0-9a-f]{64}$/);
		expect(buildOpenAiPromptCacheKey(base)).toBe(key);
		expect(buildOpenAiPromptCacheKey({ ...base, sessionId: "session-b" })).not.toBe(key);
		expect(buildOpenAiPromptCacheKey({ ...base, model: "other-model" })).not.toBe(key);
		expect(buildOpenAiPromptCacheKey({ ...base, systemPrompt: "different system" })).not.toBe(key);
		expect(buildOpenAiPromptCacheKey({ ...base, sessionId: undefined })).toBeUndefined();
	});

	test("normalizes prompt-cache downgrade endpoint keys without leaking credentials or case-folding paths", () => {
		const withCredentials = provider("https://user:secret@EXAMPLE.com/API/", "openai-responses");
		const normalized = provider("https://example.com/API", "openai-responses");
		expect(openAiPromptCacheSupportKey(withCredentials, "m")).toBe(openAiPromptCacheSupportKey(normalized, "m"));
		expect(openAiPromptCacheSupportKey(withCredentials, "m")).not.toContain("secret");
		expect(openAiPromptCacheSupportKey({ ...normalized, id: "another-local-alias" }, "m")).toBe(openAiPromptCacheSupportKey(normalized, "m"));
		const caseChangedPath = provider("https://example.com/api", "openai-responses");
		expect(openAiPromptCacheSupportKey(caseChangedPath, "m")).not.toBe(openAiPromptCacheSupportKey(normalized, "m"));
	});

	test("sends prompt_cache_key only for OpenAI Responses requests with a real session id", async () => {
		const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
		const server = await startMockModelServer((request) => ({
			sse: [
				frame({ type: "response.output_text.delta", delta: "cached routing" }),
				frame({ type: "response.completed", response: { status: "completed", output: [] } }),
			],
		}));
		closers.push(server.close);
		const target = provider(server.baseUrl, "openai-responses");
		const result = await createProviderStreamer().streamModelStep({
			...streamOptions(target),
			sessionId: "session-a",
		});
		expect(result.text).toBe("cached routing");
		const body = server.requests[0]?.body as Record<string, unknown>;
		expect(body.prompt_cache_key).toBe(buildOpenAiPromptCacheKey({
			sessionId: "session-a",
			provider: target,
			model: "m",
			systemPrompt: "system",
		}));
		expect(typeof body.prompt_cache_key).toBe("string");
		expect((body.prompt_cache_key as string).length).toBe(64);
	});

	test("omits prompt_cache_key without session id or when caching is explicitly disabled", async () => {
		const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
		const server = await startMockModelServer(() => ({
			sse: [
				frame({ type: "response.output_text.delta", delta: "no key" }),
				frame({ type: "response.completed", response: { status: "completed", output: [] } }),
			],
		}));
		closers.push(server.close);
		const target = provider(server.baseUrl, "openai-responses");
		await createProviderStreamer().streamModelStep(streamOptions(target));
		expect("prompt_cache_key" in (server.requests[0]?.body as Record<string, unknown>)).toBe(false);

		process.env.YANHUO_DISABLE_PROMPT_CACHE = "1";
		await createProviderStreamer().streamModelStep({ ...streamOptions(target), sessionId: "session-a" });
		expect("prompt_cache_key" in (server.requests[1]?.body as Record<string, unknown>)).toBe(false);
	});

	test("drops unsupported prompt_cache_key once, remembers the downgrade, and preserves cached usage", async () => {
		const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
		const server = await startMockModelServer((request) => {
			const body = request.body as Record<string, unknown>;
			if (request.count === 1) {
				expect(typeof body.prompt_cache_key).toBe("string");
				return { status: 400, json: { error: { message: "unsupported parameter: prompt_cache_key" } } };
			}
			expect("prompt_cache_key" in body).toBe(false);
			return {
				sse: [
					frame({ type: "response.output_text.delta", delta: "cache-free" }),
					frame({
						type: "response.completed",
						response: {
							status: "completed",
							usage: { input_tokens: 90, output_tokens: 7, input_tokens_details: { cached_tokens: 41 } },
							output: [],
						},
					}),
				],
			};
		});
		closers.push(server.close);
		const target = provider(server.baseUrl, "openai-responses");
		const first = await createProviderStreamer().streamModelStep({ ...streamOptions(target), sessionId: "session-a" });
		expect(first.text).toBe("cache-free");
		expect(first.usage.cachedReadTokens).toBe(41);
		expect(server.requests).toHaveLength(2);

		const second = await createProviderStreamer().streamModelStep({ ...streamOptions(target), sessionId: "session-a" });
		expect(second.text).toBe("cache-free");
		expect(server.requests).toHaveLength(3);
		expect(server.requests.map((request) => "prompt_cache_key" in (request.body as Record<string, unknown>))).toEqual([true, false, false]);
	});

	test("does not downgrade or remember prompt-cache failure for unrelated HTTP 400 errors", async () => {
		const server = await startMockModelServer(() => ({
			status: 400,
			json: { error: { message: "input messages are malformed" } },
		}));
		closers.push(server.close);
		const target = provider(server.baseUrl, "openai-responses");
		await expect(createProviderStreamer().streamModelStep({ ...streamOptions(target), sessionId: "session-a" })).rejects.toThrow("input messages are malformed");
		expect(server.requests).toHaveLength(1);
		expect("prompt_cache_key" in (server.requests[0]?.body as Record<string, unknown>)).toBe(true);
		await expect(createProviderStreamer().streamModelStep({ ...streamOptions(target), sessionId: "session-a" })).rejects.toThrow("input messages are malformed");
		expect(server.requests).toHaveLength(2);
		expect("prompt_cache_key" in (server.requests[1]?.body as Record<string, unknown>)).toBe(true);
	});

	test("does not treat a malformed prompt_cache_key value as evidence the parameter is unsupported", async () => {
		const server = await startMockModelServer(() => ({
			status: 400,
			json: { error: { message: "invalid value for prompt_cache_key" } },
		}));
		closers.push(server.close);
		const target = provider(server.baseUrl, "openai-responses");
		await expect(createProviderStreamer().streamModelStep({ ...streamOptions(target), sessionId: "session-a" })).rejects.toThrow("invalid value for prompt_cache_key");
		expect(server.requests).toHaveLength(1);
		await expect(createProviderStreamer().streamModelStep({ ...streamOptions(target), sessionId: "session-a" })).rejects.toThrow("invalid value for prompt_cache_key");
		expect(server.requests).toHaveLength(2);
		expect(server.requests.map((request) => "prompt_cache_key" in (request.body as Record<string, unknown>))).toEqual([true, true]);
	});

	test("passes cached token details through OpenAI chat usage", async () => {
		const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
		const server = await startMockModelServer(() => ({
			sse: [
				frame({ choices: [{ delta: { content: "chat cached" } }] }),
				frame({
					choices: [{ delta: {} }],
					usage: {
						prompt_tokens: 77,
						completion_tokens: 6,
						prompt_tokens_details: { cached_tokens: 33 },
					},
				}),
				"data: [DONE]\n\n",
			],
		}));
		closers.push(server.close);
		const result = await createProviderStreamer().streamModelStep(streamOptions(provider(server.baseUrl, "openai-chat")));
		expect(result.text).toBe("chat cached");
		expect(result.usage).toMatchObject({ inputTokens: 77, outputTokens: 6, cachedReadTokens: 33 });
	});

	test("falls back from Responses to chat completions only for the same provider on 404/405", async () => {
		const server = await startMockModelServer((request) => {
			if (request.count === 1) {
				expect(request.url).toBe("/v1/responses");
				return { status: 404, json: { error: { message: "responses endpoint not found" } } };
			}
			expect(request.url).toBe("/v1/chat/completions");
			return { sse: openAiChatTextSse("chat fallback") };
		});
		closers.push(server.close);
		const result = await createProviderStreamer().streamModelStep(streamOptions(provider(server.baseUrl, "openai-responses")));
		expect(result.text).toBe("chat fallback");
		expect(result.transport).toBe("chat-completions");
		expect(server.requests.map((request) => request.url)).toEqual(["/v1/responses", "/v1/chat/completions"]);
	});

	test("selects Anthropic authentication headers by endpoint, token type, and explicit override", () => {
		const official = anthropicAuthHeaders(provider("https://api.anthropic.com", "anthropic"));
		expect(official["x-api-key"]).toBe("sk-live-secret");
		expect(official.authorization).toBeUndefined();

		const oauth = anthropicAuthHeaders(provider("https://api.anthropic.com", "anthropic", { apiKey: "sk-ant-oat-token" }));
		expect(oauth.authorization).toBe("Bearer sk-ant-oat-token");
		expect(oauth["x-api-key"]).toBeUndefined();

		const gateway = anthropicAuthHeaders(provider("https://gateway.example.test", "anthropic"));
		expect(gateway["x-api-key"]).toBe("sk-live-secret");
		expect(gateway.authorization).toBe("Bearer sk-live-secret");

		const explicitBearer = anthropicAuthHeaders(provider("https://gateway.example.test", "anthropic", { authType: "bearer" }));
		expect(explicitBearer.authorization).toBe("Bearer sk-live-secret");
		expect(explicitBearer["x-api-key"]).toBeUndefined();
	});

	test("streams Anthropic messages with system prompt, thinking budget, usage, and tool schema conversion", async () => {
		const server = await startMockModelServer((request) => {
			const body = request.body as Record<string, unknown>;
			expect(request.url).toBe("/v1/messages");
			expect(request.headers["x-api-key"]).toBe("sk-live-secret");
			expect(request.headers["anthropic-version"]).toBe("2023-06-01");
			expect(body.system).toEqual([{ type: "text", text: "system", cache_control: { type: "ephemeral" } }]);
			expect((body.thinking as { budget_tokens?: number }).budget_tokens).toBeGreaterThan(0);
			expect(Array.isArray(body.tools)).toBe(true);
			expect((body.tools as Array<Record<string, unknown>>)[0]?.input_schema).toBeTruthy();
			return { sse: anthropicTextSse("anthropic answer", { inputTokens: 30, outputTokens: 7 }) };
		});
		closers.push(server.close);
		const result = await createProviderStreamer().streamModelStep(streamOptions(provider(server.baseUrl, "anthropic")));
		expect(result.text).toBe("anthropic answer");
		expect(result.usage.inputTokens).toBe(30);
		expect(result.usage.outputTokens).toBe(7);
		expect(result.transport).toBe("anthropic-messages");
	});
});
