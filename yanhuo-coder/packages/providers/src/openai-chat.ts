import {
	toOpenAiReasoningEffort,
	type ConversationMessage,
	type TokenUsage,
} from "../../shared/src/types";
import type { ModelCapabilities } from "./capabilities";
import {
	isUnsupportedParameterError,
	ProviderRequestError,
	sanitizeErrorText,
} from "./errors";
import {
	invalidResponseError,
	mergeProviderHeaders,
	ProviderHttpClient,
	resolveOpenAiEndpoint,
} from "./http";
import { parseSseEvents } from "./sse";
import { ThinkTagParser } from "./think";
import { ToolCallAccumulator } from "./tool-accumulator";
import type { StreamerResult, StreamModelStepOptions } from "./types";
import {
	emitDelta,
	emptyUsage,
	extractTextLike,
	isRecord,
	openAiUsage,
} from "./wire-utils";
import { encodeOpenAiChatUserContent } from "./image-content";

export interface OpenAiChatStreamOptions extends StreamModelStepOptions {
	http: ProviderHttpClient;
	capabilities: ModelCapabilities;
}

function convertMessages(messages: ConversationMessage[], readImageBlob?: (blobRef: string) => Buffer): Array<Record<string, unknown>> {
	return messages.map((message) => {
		if (message.role === "system") {
			return { role: message.role, content: message.content };
		}
		if (message.role === "user") {
			return { role: message.role, content: encodeOpenAiChatUserContent(message.content, readImageBlob) };
		}
		if (message.role === "assistant") {
			return {
				role: "assistant",
				content: message.content || null,
				...(message.toolCalls && message.toolCalls.length > 0
					? {
						tool_calls: message.toolCalls.map((toolCall) => ({
							id: toolCall.id,
							type: "function",
							function: {
								name: toolCall.name,
								arguments: toolCall.argumentsJson || "{}",
							},
						})),
					}
					: {}),
			};
		}
		return {
			role: "tool",
			tool_call_id: message.toolCallId,
			content: message.content,
		};
	});
}

function streamParseError(providerId: string, value: unknown): ProviderRequestError {
	return new ProviderRequestError(
		`Provider ${providerId} returned a stream error: ${sanitizeErrorText(JSON.stringify(value))}`,
		{ kind: "upstream", providerId, retryable: false },
	);
}

function parseNonStreamingCompletion(
	value: unknown,
	onDelta: StreamModelStepOptions["onDelta"],
): StreamerResult {
	const root = isRecord(value) ? value : {};
	const choice = Array.isArray(root.choices) && isRecord(root.choices[0]) ? root.choices[0] : {};
	const message = isRecord(choice.message) ? choice.message : {};
	const content = extractTextLike(message.content);
	const parser = new ThinkTagParser();
	const extracted = parser.feed(content);
	const tail = parser.flush();
	const text = extracted.text + tail.text;
	const directReasoning =
		extractTextLike(message.reasoning_content) ||
		extractTextLike(message.reasoning) ||
		extractTextLike(message.thinking);
	const reasoning = directReasoning + extracted.reasoning + tail.reasoning;
	emitDelta(onDelta, text, reasoning);

	const tools = new ToolCallAccumulator();
	const rawToolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
	rawToolCalls.forEach((rawToolCall, index) => {
		if (!isRecord(rawToolCall)) return;
		const fn = isRecord(rawToolCall.function) ? rawToolCall.function : {};
		tools.complete(String(rawToolCall.index ?? index), {
			id: typeof rawToolCall.id === "string" ? rawToolCall.id : undefined,
			name: typeof fn.name === "string" ? fn.name : undefined,
			argumentsJson: typeof fn.arguments === "string" ? fn.arguments : "{}",
		});
	});

	const finishReason = typeof choice.finish_reason === "string"
		? choice.finish_reason === "length" ? "max_tokens" : choice.finish_reason
		: undefined;
	return {
		text,
		reasoning,
		toolCalls: finishReason === "max_tokens" ? [] : tools.list(),
		usage: openAiUsage(root.usage),
		...(finishReason !== undefined ? { finishReason } : {}),
		transport: "chat-completions",
	};
}

export async function streamOpenAiChatStep(
	options: OpenAiChatStreamOptions,
): Promise<StreamerResult> {
	const { provider, model, capabilities } = options;
	const effort = capabilities.sendReasoning
		? toOpenAiReasoningEffort(capabilities.effectiveEffort)
		: undefined;
	const includeTools =
		capabilities.sendTools && options.tools !== undefined && options.tools.length > 0;

	const payload: Record<string, unknown> = {
		model,
		messages: convertMessages(options.messages, options.readImageBlob),
		stream: true,
		stream_options: { include_usage: true },
	};
	if (effort) payload.reasoning_effort = effort;
	if (capabilities.maxOutputTokens !== undefined) {
		payload.max_tokens = capabilities.maxOutputTokens;
	}
	if (includeTools) {
		payload.tools = (options.tools ?? []).map((tool) => ({
			type: "function",
			function: {
				name: tool.name,
				description: tool.description,
				parameters: tool.inputSchema,
			},
		}));
		if (typeof capabilities.meta?.supportsParallelToolCalls === "boolean") {
			payload.parallel_tool_calls = capabilities.meta.supportsParallelToolCalls;
		}
	}

	const authHeaders = provider.apiKey ? { authorization: `Bearer ${provider.apiKey}` } : {};
	const headers = mergeProviderHeaders(
		provider,
		{ "content-type": "application/json" },
		authHeaders,
	);
	const url = resolveOpenAiEndpoint(provider.baseUrl, "/chat/completions");
	const post = (wirePayload: Record<string, unknown>) => options.http.request({
		provider,
		url,
		method: "POST",
		headers,
		body: JSON.stringify(wirePayload),
		...(options.signal !== undefined ? { signal: options.signal } : {}),
	});
	let response: Response;
	let effectivePayload = { ...payload };
	const removableUnsupportedParameters: Array<[RegExp, string]> = [
		[/stream_options/i, "stream_options"],
		[/parallel_tool_calls/i, "parallel_tool_calls"],
		[/max_tokens/i, "max_tokens"],
	];
	for (;;) {
		try {
			response = await post(effectivePayload);
			break;
		} catch (error) {
			const removable = removableUnsupportedParameters.find(([pattern, key]) => key in effectivePayload && isUnsupportedParameterError(error, pattern));
			if (!removable) throw error;
			const { [removable[1]]: _removed, ...withoutUnsupported } = effectivePayload;
			effectivePayload = withoutUnsupported;
		}
	}

	const contentType = response.headers.get("content-type") ?? "";
	if (!contentType.includes("text/event-stream") && contentType.includes("application/json")) {
		return parseNonStreamingCompletion(await response.json(), options.onDelta);
	}
	if (!response.body) {
		throw new ProviderRequestError(`Provider ${provider.id} returned no response body`, {
			kind: "invalid_response",
			providerId: provider.id,
			retryable: false,
		});
	}

	let text = "";
	let reasoning = "";
	let finishReason: string | undefined;
	let sawTerminalFrame = false;
	let usage: TokenUsage = emptyUsage();
	const thinkParser = new ThinkTagParser();
	const toolCalls = new ToolCallAccumulator();
	let lastImplicitToolKey: string | null = null;

	for await (const event of parseSseEvents(response.body, options.signal, options.onActivity)) {
		if (event.data === "[DONE]") {
			sawTerminalFrame = true;
			break;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(event.data);
		} catch {
			throw invalidResponseError(options.provider, "malformed JSON in chat completions SSE stream");
		}
		if (!isRecord(parsed)) continue;
		if (parsed.error) throw streamParseError(provider.id, parsed.error);
		if (isRecord(parsed.usage)) usage = openAiUsage(parsed.usage);

		const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
		const choice = choices.length > 0 && isRecord(choices[0]) ? choices[0] : undefined;
		if (!choice) continue;
		if (typeof choice.finish_reason === "string" && choice.finish_reason) {
			finishReason = choice.finish_reason === "length" ? "max_tokens" : choice.finish_reason;
		}
		const delta = isRecord(choice.delta) ? choice.delta : undefined;
		if (!delta) continue;

		const directReasoning =
			extractTextLike(delta.reasoning_content) ||
			extractTextLike(delta.reasoning) ||
			extractTextLike(delta.reasoning_details) ||
			extractTextLike(delta.thinking);
		const content = extractTextLike(delta.content);
		const extracted = thinkParser.feed(content);
		const textDelta = extracted.text;
		const reasoningDelta = directReasoning + extracted.reasoning;
		if (textDelta) text += textDelta;
		if (reasoningDelta) reasoning += reasoningDelta;
		emitDelta(options.onDelta, textDelta, reasoningDelta);

		const rawToolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
		for (const rawToolCall of rawToolCalls) {
			if (!isRecord(rawToolCall)) continue;
			const fn = isRecord(rawToolCall.function) ? rawToolCall.function : {};
			let key: string;
			if (typeof rawToolCall.index === "number") {
				key = `index:${rawToolCall.index}`;
			} else if (typeof rawToolCall.id === "string" && rawToolCall.id) {
				key = `id:${rawToolCall.id}`;
				lastImplicitToolKey = key;
			} else {
				key = lastImplicitToolKey ?? "implicit:0";
				lastImplicitToolKey = key;
			}
			toolCalls.append(key, {
				id: typeof rawToolCall.id === "string" ? rawToolCall.id : undefined,
				name: typeof fn.name === "string" ? fn.name : undefined,
				argumentsJson: typeof fn.arguments === "string" ? fn.arguments : undefined,
			});
		}
	}

		if (!sawTerminalFrame && finishReason === undefined) {
			throw invalidResponseError(options.provider, "chat completions SSE stream ended before a finish reason or [DONE]");
		}

		const tail = thinkParser.flush();
		if (tail.text) text += tail.text;
	if (tail.reasoning) reasoning += tail.reasoning;
	emitDelta(options.onDelta, tail.text, tail.reasoning);

	return {
		text,
		reasoning,
			toolCalls: finishReason === "max_tokens" ? [] : toolCalls.list(),
		usage,
		...(finishReason !== undefined ? { finishReason } : {}),
		transport: "chat-completions",
	};
}
