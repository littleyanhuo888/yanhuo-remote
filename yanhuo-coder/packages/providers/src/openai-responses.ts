import {
	toOpenAiReasoningEffort,
	type ConversationMessage,
	type TokenUsage,
} from "../../shared/src/types";
import type { ModelCapabilities } from "./capabilities";
import { isUnsupportedParameterError, ProviderRequestError, sanitizeErrorText } from "./errors";
import {
	invalidResponseError,
	mergeProviderHeaders,
	ProviderHttpClient,
	resolveOpenAiEndpoint,
} from "./http";
import {
	buildOpenAiPromptCacheKey,
	isOpenAiPromptCacheRememberedUnsupported,
	isPromptCacheEnvDisabled,
	rememberOpenAiPromptCacheUnsupported,
} from "./openai-prompt-cache";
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
import { encodeOpenAiResponsesUserContent } from "./image-content";
import { userContentText } from "../../shared/src/index";

export interface OpenAiResponsesStreamOptions extends StreamModelStepOptions {
	http: ProviderHttpClient;
	capabilities: ModelCapabilities;
}

function convertInput(messages: ConversationMessage[], readImageBlob?: (blobRef: string) => Buffer): {
	instructions: string;
	input: Array<Record<string, unknown>>;
} {
	const instructions: string[] = [];
	const input: Array<Record<string, unknown>> = [];
	for (const message of messages) {
		if (message.role === "system") {
			if (message.content) instructions.push(message.content);
			continue;
		}
		if (message.role === "user") {
			const encoded = encodeOpenAiResponsesUserContent(message.content, readImageBlob);
			if (typeof encoded === "string") {
				if (encoded) input.push({ role: "user", content: encoded });
			} else if (encoded.length) {
				input.push({ role: "user", content: encoded });
			} else if (userContentText(message.content)) {
				input.push({ role: "user", content: userContentText(message.content) });
			}
			continue;
		}
		if (message.role === "assistant") {
			if (message.content) input.push({ role: "assistant", content: message.content });
			for (const toolCall of message.toolCalls ?? []) {
				input.push({
					type: "function_call",
					call_id: toolCall.id,
					name: toolCall.name,
					arguments: toolCall.argumentsJson || "{}",
				});
			}
			continue;
		}
		input.push({
			type: "function_call_output",
			call_id: message.toolCallId,
			output: message.content,
		});
	}
	return { instructions: instructions.join("\n\n"), input };
}

class ResponsesToolKeyer {
	private readonly aliases = new Map<string, string>();
	private anonymous = 0;

	register(item: Record<string, unknown>, outputIndex?: unknown): string {
		const itemId = typeof item.id === "string" && item.id ? item.id : undefined;
		const callId = typeof item.call_id === "string" && item.call_id ? item.call_id : undefined;
		const outputKey =
			typeof outputIndex === "number" ? `output:${outputIndex}` : undefined;
		const canonical =
			(itemId ? this.aliases.get(`item:${itemId}`) : undefined) ??
			(callId ? this.aliases.get(`call:${callId}`) : undefined) ??
			(outputKey ? this.aliases.get(outputKey) : undefined) ??
			(itemId ? `item:${itemId}` : callId ? `call:${callId}` : outputKey ?? `anonymous:${this.anonymous++}`);
		if (itemId) this.aliases.set(`item:${itemId}`, canonical);
		if (callId) this.aliases.set(`call:${callId}`, canonical);
		if (outputKey) this.aliases.set(outputKey, canonical);
		return canonical;
	}

	keyFor(event: Record<string, unknown>): string {
		const itemId = typeof event.item_id === "string" && event.item_id ? `item:${event.item_id}` : undefined;
		const outputKey =
			typeof event.output_index === "number" ? `output:${event.output_index}` : undefined;
		if (itemId) {
			const aliased = this.aliases.get(itemId);
			if (aliased) return aliased;
			if (outputKey) {
				const canonical = this.aliases.get(outputKey) ?? outputKey;
				this.aliases.set(itemId, canonical);
				return canonical;
			}
			return itemId;
		}
		if (outputKey) return this.aliases.get(outputKey) ?? outputKey;
		return `anonymous:${this.anonymous++}`;
	}
}

function streamError(providerId: string, value: unknown): ProviderRequestError {
	return new ProviderRequestError(
		`Provider ${providerId} returned a Responses stream error: ${sanitizeErrorText(JSON.stringify(value))}`,
		{ kind: "upstream", providerId, retryable: false },
	);
}

function functionCallParts(item: Record<string, unknown>): {
	id?: string;
	name?: string;
	argumentsJson?: string;
} {
	return {
		...(typeof item.call_id === "string" && item.call_id ? { id: item.call_id } : {}),
		...(typeof item.name === "string" && item.name ? { name: item.name } : {}),
		...(typeof item.arguments === "string" ? { argumentsJson: item.arguments || "{}" } : {}),
	};
}

function extractMessageText(item: Record<string, unknown>): string {
	if (typeof item.text === "string") return item.text;
	return extractTextLike(item.content);
}

function extractReasoningText(item: Record<string, unknown>): string {
	return (
		extractTextLike(item.summary) ||
		extractTextLike(item.content) ||
		extractTextLike(item.text)
	);
}

function dedupeToolCalls(calls: Array<{ id: string; name: string; argumentsJson: string }>) {
	const seen = new Set<string>();
	return calls.filter((call) => {
		const key = `${call.id}\0${call.name}\0${call.argumentsJson}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

interface ResponsesParseState {
	text: string;
	reasoning: string;
	usage: TokenUsage;
	finishReason?: string;
	sawTextDelta: boolean;
	sawReasoningDelta: boolean;
}

function applyResponsesObject(
	response: unknown,
	state: ResponsesParseState,
	keyer: ResponsesToolKeyer,
	toolCalls: ToolCallAccumulator,
): void {
	if (!isRecord(response)) return;
	if (isRecord(response.usage)) state.usage = openAiUsage(response.usage);
	if (typeof response.status === "string" && response.status === "incomplete") {
		const details = isRecord(response.incomplete_details) ? response.incomplete_details : {};
		state.finishReason =
			typeof details.reason === "string"
				? details.reason === "max_output_tokens"
					? "max_tokens"
					: details.reason
				: "incomplete";
	}
	const output = Array.isArray(response.output) ? response.output : [];
	for (const rawItem of output) {
		if (!isRecord(rawItem)) continue;
		if (rawItem.type === "function_call") {
			const key = keyer.register(rawItem);
			toolCalls.complete(key, functionCallParts(rawItem));
		} else if (rawItem.type === "message" && !state.sawTextDelta) {
			const outputText = extractMessageText(rawItem);
			if (outputText) {
				state.text += outputText;
				state.sawTextDelta = true;
			}
		} else if (rawItem.type === "reasoning" && !state.sawReasoningDelta) {
			const reasoningText = extractReasoningText(rawItem);
			if (reasoningText) {
				state.reasoning += reasoningText;
				state.sawReasoningDelta = true;
			}
		}
	}
}

export async function streamOpenAiResponsesStep(
	options: OpenAiResponsesStreamOptions,
): Promise<StreamerResult> {
	const { provider, model, capabilities } = options;
	const converted = convertInput(options.messages, options.readImageBlob);
	const effort = capabilities.sendReasoning
		? toOpenAiReasoningEffort(capabilities.effectiveEffort)
		: undefined;
	const includeTools =
		capabilities.sendTools && options.tools !== undefined && options.tools.length > 0;

	const payload: Record<string, unknown> = {
		model,
		input: converted.input,
		stream: true,
	};
	if (converted.instructions) payload.instructions = converted.instructions;
	if (effort) payload.reasoning = { effort, summary: "auto" };
	if (capabilities.maxOutputTokens !== undefined) {
		payload.max_output_tokens = capabilities.maxOutputTokens;
	}
	if (includeTools) {
		payload.tools = (options.tools ?? []).map((tool) => ({
			type: "function",
			name: tool.name,
			description: tool.description,
			parameters: tool.inputSchema,
		}));
		if (typeof capabilities.meta?.supportsParallelToolCalls === "boolean") {
			payload.parallel_tool_calls = capabilities.meta.supportsParallelToolCalls;
		}
	}

	const promptCacheKey =
		options.promptCache === false ||
		provider.promptCache === false ||
		isPromptCacheEnvDisabled() ||
		isOpenAiPromptCacheRememberedUnsupported(provider, model)
			? undefined
			: buildOpenAiPromptCacheKey({
				sessionId: options.sessionId,
				provider,
				model,
				systemPrompt: converted.instructions,
			});
	if (promptCacheKey) payload.prompt_cache_key = promptCacheKey;

	const authHeaders = provider.apiKey ? { authorization: `Bearer ${provider.apiKey}` } : {};
	const url = resolveOpenAiEndpoint(provider.baseUrl, "/responses");
	const post = (wirePayload: Record<string, unknown>) => options.http.request({
		provider,
		url,
		method: "POST",
		headers: mergeProviderHeaders(
			provider,
			{ "content-type": "application/json" },
			authHeaders,
		),
		body: JSON.stringify(wirePayload),
		...(options.signal !== undefined ? { signal: options.signal } : {}),
	});
	let response: Response;
	let effectivePayload = { ...payload };
	let removedUnsupportedPromptCacheKey = false;
	const removableUnsupportedParameters: Array<[RegExp, string]> = [
		[/parallel_tool_calls/i, "parallel_tool_calls"],
		[/max_output_tokens/i, "max_output_tokens"],
	];
	for (;;) {
		try {
			response = await post(effectivePayload);
			// The endpoint accepted the cache-free retry, so future requests to the
			// same provider/model need not pay for a known-failing first attempt.
			if (removedUnsupportedPromptCacheKey) rememberOpenAiPromptCacheUnsupported(provider, model);
			break;
		} catch (error) {
			if ("prompt_cache_key" in effectivePayload && isUnsupportedParameterError(error, /prompt_cache_key/i)) {
				const { prompt_cache_key: _removedCacheKey, ...withoutCacheKey } = effectivePayload;
				effectivePayload = withoutCacheKey;
				removedUnsupportedPromptCacheKey = true;
				continue;
			}
			const removable = removableUnsupportedParameters.find(([pattern, key]) => key in effectivePayload && isUnsupportedParameterError(error, pattern));
			if (!removable) throw error;
			const { [removable[1]]: _removed, ...withoutUnsupported } = effectivePayload;
			effectivePayload = withoutUnsupported;
		}
	}

	const keyer = new ResponsesToolKeyer();
	const toolCalls = new ToolCallAccumulator();
	const state: ResponsesParseState = {
		text: "",
		reasoning: "",
		usage: emptyUsage(),
		sawTextDelta: false,
		sawReasoningDelta: false,
	};
	const contentType = response.headers.get("content-type") ?? "";
	if (!contentType.includes("text/event-stream") && contentType.includes("application/json")) {
		const rawResponse = await response.json();
		applyResponsesObject(rawResponse, state, keyer, toolCalls);
		const isIncomplete = isRecord(rawResponse) && rawResponse.status === "incomplete";
		emitDelta(options.onDelta, state.text, state.reasoning);
		return {
			text: state.text,
			reasoning: state.reasoning,
			toolCalls: isIncomplete ? [] : dedupeToolCalls(toolCalls.list()),
			usage: state.usage,
			...(state.finishReason !== undefined ? { finishReason: state.finishReason } : {}),
			transport: "responses",
		};
	}
	if (!response.body) {
		throw new ProviderRequestError(`Provider ${provider.id} returned no response body`, {
			kind: "invalid_response",
			providerId: provider.id,
			retryable: false,
		});
	}

	const thinkParser = new ThinkTagParser();
	let terminalType: "response.completed" | "response.incomplete" | null = null;
	for await (const event of parseSseEvents(response.body, options.signal, options.onActivity)) {
		if (event.data === "[DONE]") break;
		let parsed: unknown;
		try {
			parsed = JSON.parse(event.data);
		} catch {
			throw invalidResponseError(options.provider, "malformed JSON in Responses SSE stream");
		}
		if (!isRecord(parsed)) continue;
		const type = typeof parsed.type === "string" ? parsed.type : "";

		if (type === "response.output_text.delta" && typeof parsed.delta === "string") {
			const extracted = thinkParser.feed(parsed.delta);
			state.text += extracted.text;
			state.reasoning += extracted.reasoning;
			state.sawTextDelta = true;
			if (extracted.reasoning) state.sawReasoningDelta = true;
			emitDelta(options.onDelta, extracted.text, extracted.reasoning);
			continue;
		}
		if (
			(type === "response.reasoning_summary_text.delta" ||
				type === "response.reasoning_text.delta" ||
				type === "response.reasoning.delta") &&
			typeof parsed.delta === "string"
		) {
			state.reasoning += parsed.delta;
			state.sawReasoningDelta = true;
			emitDelta(options.onDelta, "", parsed.delta);
			continue;
		}
		if (type === "response.output_text.done" && typeof parsed.text === "string") {
			if (!state.sawTextDelta) {
				const extracted = thinkParser.feed(parsed.text);
				state.text += extracted.text;
				state.reasoning += extracted.reasoning;
				state.sawTextDelta = true;
				if (extracted.reasoning) state.sawReasoningDelta = true;
				emitDelta(options.onDelta, extracted.text, extracted.reasoning);
			}
			continue;
		}
		if (type === "response.output_item.added" && isRecord(parsed.item)) {
			if (parsed.item.type === "function_call") {
				const key = keyer.register(parsed.item, parsed.output_index);
				toolCalls.append(key, functionCallParts(parsed.item));
			}
			continue;
		}
		if (
			type === "response.function_call_arguments.delta" &&
			typeof parsed.delta === "string"
		) {
			toolCalls.append(keyer.keyFor(parsed), { argumentsJson: parsed.delta });
			continue;
		}
		if (type === "response.function_call_arguments.done") {
			toolCalls.complete(keyer.keyFor(parsed), {
				argumentsJson: typeof parsed.arguments === "string" ? parsed.arguments : "{}",
			});
			continue;
		}
		if (type === "response.output_item.done" && isRecord(parsed.item)) {
			if (parsed.item.type === "function_call") {
				const key = keyer.register(parsed.item, parsed.output_index);
				toolCalls.complete(key, functionCallParts(parsed.item));
			} else if (parsed.item.type === "message" && !state.sawTextDelta) {
				const outputText = extractMessageText(parsed.item);
				if (outputText) {
					const extracted = thinkParser.feed(outputText);
					state.text += extracted.text;
					state.reasoning += extracted.reasoning;
					state.sawTextDelta = true;
					if (extracted.reasoning) state.sawReasoningDelta = true;
					emitDelta(options.onDelta, extracted.text, extracted.reasoning);
				}
			} else if (parsed.item.type === "reasoning" && !state.sawReasoningDelta) {
				const reasoningText = extractReasoningText(parsed.item);
				if (reasoningText) {
					state.reasoning += reasoningText;
					state.sawReasoningDelta = true;
					emitDelta(options.onDelta, "", reasoningText);
				}
			}
			continue;
		}
		if (type === "response.completed" || type === "response.incomplete") {
			applyResponsesObject(parsed.response, state, keyer, toolCalls);
			terminalType = type;
			break;
		}
		if (type === "response.failed") {
			throw streamError(provider.id, parsed.response ?? parsed);
		}
		if (type === "error" || parsed.error) {
			throw streamError(provider.id, parsed.error ?? parsed);
		}
	}

	if (!terminalType) {
		throw invalidResponseError(options.provider, "Responses SSE stream ended before response.completed or response.incomplete");
	}

	const tail = thinkParser.flush();
	state.text += tail.text;
	state.reasoning += tail.reasoning;
	emitDelta(options.onDelta, tail.text, tail.reasoning);

	return {
		text: state.text,
		reasoning: state.reasoning,
		toolCalls: terminalType === "response.incomplete" ? [] : dedupeToolCalls(toolCalls.list()),
		usage: state.usage,
		...(state.finishReason !== undefined ? { finishReason: state.finishReason } : {}),
		transport: "responses",
	};
}
