import {
	reasoningBudgetTokens,
	type ConversationMessage,
	type ProviderConfig,
	type TokenUsage,
} from "../../shared/src/types";
import type { ModelCapabilities } from "./capabilities";
import { ProviderRequestError, sanitizeErrorText } from "./errors";
import {
	invalidResponseError,
	mergeProviderHeaders,
	ProviderHttpClient,
	resolveAnthropicEndpoint,
} from "./http";
import { parseSseEvents } from "./sse";
import { ToolCallAccumulator } from "./tool-accumulator";
import type { StreamerResult, StreamModelStepOptions } from "./types";
import {
	anthropicUsage,
	emitDelta,
	emptyUsage,
	isRecord,
	jsonObjectOrEmpty,
} from "./wire-utils";
import { encodeAnthropicUserBlocks } from "./image-content";
import { userContentText } from "../../shared/src/index";

export interface AnthropicStreamOptions extends StreamModelStepOptions {
	http: ProviderHttpClient;
	capabilities: ModelCapabilities;
	/** Set to false to disable ephemeral prompt caching on this call. */
	promptCache?: boolean;
}

const EPHEMERAL_CACHE_CONTROL = { type: "ephemeral" } as const;
const promptCacheUnsupportedProviders = new Set<string>();

function promptCacheKey(provider: ProviderConfig): string {
	return `${provider.id}\0${provider.baseUrl.replace(/\/+$/, "")}`;
}

function isPromptCacheEnvDisabled(): boolean {
	const value = (process.env.YANHUO_DISABLE_PROMPT_CACHE ?? "").trim().toLowerCase();
	return value === "1" || value === "true" || value === "yes" || value === "on";
}

function shouldUsePromptCache(options: AnthropicStreamOptions): boolean {
	if (options.promptCache === false) return false;
	if (options.provider.promptCache === false) return false;
	if (isPromptCacheEnvDisabled()) return false;
	if (promptCacheUnsupportedProviders.has(promptCacheKey(options.provider))) return false;
	return true;
}

export function resetAnthropicPromptCacheState(): void {
	promptCacheUnsupportedProviders.clear();
}

function applyPromptCacheToMessages(
	messages: AnthropicWireMessage[],
	taskStateBlocks: WeakSet<Record<string, unknown>>,
): { messages: AnthropicWireMessage[]; applied: boolean } {
	let targetMsgIdx = -1;
	let targetBlockIdx = -1;
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const message = messages[i];
		if (!message || message.role !== "user" || message.content.length === 0) continue;
		for (let b = message.content.length - 1; b >= 0; b -= 1) {
			const block = message.content[b];
			if (block && !taskStateBlocks.has(block)) {
				targetMsgIdx = i;
				targetBlockIdx = b;
				break;
			}
		}
		if (targetMsgIdx >= 0) break;
	}
	if (targetMsgIdx < 0 || targetBlockIdx < 0) return { messages, applied: false };
	const cloned = messages.map((message, idx) => {
		if (idx !== targetMsgIdx) return message;
		const content = message.content.map((block, blockIdx) =>
			blockIdx === targetBlockIdx
				? { ...block, cache_control: { ...EPHEMERAL_CACHE_CONTROL } }
				: block,
		);
		return { ...message, content };
	});
	return { messages: cloned, applied: true };
}

export function anthropicAuthHeaders(provider: ProviderConfig): Record<string, string> {
	if (!provider.apiKey) return {};
	const key = provider.apiKey;
	const bearer = { authorization: `Bearer ${key}` };
	const apiKeyHeader = { "x-api-key": key };
	const authType = provider.authType ?? "auto";
	if (authType === "x-api-key") return apiKeyHeader;
	if (authType === "bearer") return bearer;
	if (authType === "both") return { ...apiKeyHeader, ...bearer };
	if (key.startsWith("sk-ant-oat")) return bearer;
	let hostname = "";
	try {
		hostname = new URL(provider.baseUrl).hostname.toLowerCase();
	} catch {}
	if (hostname === "api.anthropic.com") return apiKeyHeader;
	return { ...apiKeyHeader, ...bearer };
}

interface AnthropicWireMessage {
	role: "user" | "assistant";
	content: Array<Record<string, unknown>>;
}

function convertMessages(messages: ConversationMessage[], readImageBlob?: (blobRef: string) => Buffer): {
	system: string;
	messages: AnthropicWireMessage[];
	taskStateBlocks: WeakSet<Record<string, unknown>>;
} {
	const systemParts: string[] = [];
	const wire: AnthropicWireMessage[] = [];
	const taskStateBlocks = new WeakSet<Record<string, unknown>>();
	const appendUserBlocks = (blocks: Array<Record<string, unknown>>) => {
		if (blocks.length === 0) return;
		const last = wire[wire.length - 1];
		if (last?.role === "user") last.content.push(...blocks);
		else wire.push({ role: "user", content: blocks });
	};

	for (const message of messages) {
		if (message.role === "system") {
			if (message.content) systemParts.push(message.content);
			continue;
		}
		if (message.role === "user") {
			if (message.content) {
				// Merged ephemeral task state (core guarantee against consecutive
				// user-role wire messages) must not become cacheable as one opaque
				// block: the volatile state would either poison the breakpoint or be
				// needlessly re-cached every step. Anthropic user messages are
				// multi-block, so the wire can carry the exact same semantics as the
				// unmerged form — the real content as a cacheable text block and the
				// trailing runtime state as a separate non-cacheable block — while
				// still presenting a single user-role message. The split point is
				// the last marker occurrence because the merged format guarantees
				// the state is trailing.
				if (typeof message.content === "string" && message.metadata?.taskStateMerged === true) {
					const marker = "\n\n[Yanhuo task state";
					const splitAt = message.content.lastIndexOf(marker);
					if (splitAt >= 0) {
						const realText = message.content.slice(0, splitAt);
						const stateText = message.content.slice(splitAt + 2);
						const blocks: Array<Record<string, unknown>> = [];
						if (realText) blocks.push({ type: "text", text: realText });
						const stateBlock: Record<string, unknown> = { type: "text", text: stateText };
						taskStateBlocks.add(stateBlock);
						blocks.push(stateBlock);
						appendUserBlocks(blocks);
						continue;
					}
				}
				const blocks = encodeAnthropicUserBlocks(message.content, readImageBlob);
				if (Array.isArray(message.content) && message.metadata?.taskStateMerged === true && blocks.length) {
					const last = blocks[blocks.length - 1];
					if (last?.type === "text") taskStateBlocks.add(last);
				} else if (message.metadata?.taskState === true) {
					for (const block of blocks) taskStateBlocks.add(block);
				}
				if (blocks.length) appendUserBlocks(blocks);
				else if (userContentText(message.content)) appendUserBlocks([{ type: "text", text: userContentText(message.content) }]);
			}
			continue;
		}
		if (message.role === "tool") {
			appendUserBlocks([
				{
					type: "tool_result",
					tool_use_id: message.toolCallId,
					content: message.content,
					...(message.isError === true ? { is_error: true } : {}),
				},
			]);
			continue;
		}

		const blocks: Array<Record<string, unknown>> = [];
		if (message.reasoning && message.thinkingSignature) {
			blocks.push({
				type: "thinking",
				thinking: message.reasoning,
				signature: message.thinkingSignature,
			});
		}
		if (message.content) blocks.push({ type: "text", text: message.content });
		for (const toolCall of message.toolCalls ?? []) {
			blocks.push({
				type: "tool_use",
				id: toolCall.id,
				name: toolCall.name,
				input: jsonObjectOrEmpty(toolCall.argumentsJson),
			});
		}
		if (blocks.length > 0) wire.push({ role: "assistant", content: blocks });
	}
	return { system: systemParts.join("\n\n"), messages: wire, taskStateBlocks };
}

function streamError(providerId: string, value: unknown): ProviderRequestError {
	return new ProviderRequestError(
		`Provider ${providerId} returned an Anthropic stream error: ${sanitizeErrorText(JSON.stringify(value))}`,
		{ kind: "upstream", providerId, retryable: false },
	);
}

function parseNonStreamingMessage(
	value: unknown,
	onDelta: StreamModelStepOptions["onDelta"],
): StreamerResult {
	const root = isRecord(value) ? value : {};
	let text = "";
	let reasoning = "";
	let thinkingSignature = "";
	const toolCalls = new ToolCallAccumulator();
	const content = Array.isArray(root.content) ? root.content : [];
	for (const [index, rawBlock] of content.entries()) {
		if (!isRecord(rawBlock)) continue;
		if (rawBlock.type === "text" && typeof rawBlock.text === "string") {
			text += rawBlock.text;
		} else if (rawBlock.type === "thinking") {
			if (typeof rawBlock.thinking === "string") reasoning += rawBlock.thinking;
			if (typeof rawBlock.signature === "string") thinkingSignature += rawBlock.signature;
		} else if (rawBlock.type === "tool_use") {
			toolCalls.complete(`index:${index}`, {
				id: typeof rawBlock.id === "string" ? rawBlock.id : undefined,
				name: typeof rawBlock.name === "string" ? rawBlock.name : undefined,
				argumentsJson: JSON.stringify(isRecord(rawBlock.input) ? rawBlock.input : {}),
			});
		}
	}
	emitDelta(onDelta, text, reasoning);
	const finishReason = typeof root.stop_reason === "string" ? root.stop_reason : undefined;
	return {
		text,
		reasoning,
		toolCalls: finishReason === "max_tokens" ? [] : toolCalls.list("toolu"),
		usage: anthropicUsage(root.usage),
		...(finishReason !== undefined ? { finishReason } : {}),
		...(thinkingSignature ? { thinkingSignature } : {}),
		transport: "anthropic-messages",
	};
}

interface BlockState {
	type?: string;
	toolKey: string;
}

export async function streamAnthropicStep(
	options: AnthropicStreamOptions,
): Promise<StreamerResult> {
	const { provider, model, capabilities } = options;
	const converted = convertMessages(options.messages, options.readImageBlob);
	let thinkingBudget = capabilities.sendReasoning
		? reasoningBudgetTokens(capabilities.effectiveEffort)
		: 0;
	const configuredMaxTokens = capabilities.maxOutputTokens;
	let maxTokens = configuredMaxTokens ?? 8192;
	if (thinkingBudget > 0 && maxTokens <= thinkingBudget) {
		if (configuredMaxTokens !== undefined) {
			// Keep the configured cap hard, but preserve the largest valid
			// thinking budget underneath it. Anthropic requires at least 1024.
			thinkingBudget = configuredMaxTokens > 1024 ? configuredMaxTokens - 1 : 0;
		} else {
			maxTokens = thinkingBudget + 1024;
		}
	}
	const includeTools =
		capabilities.sendTools && options.tools !== undefined && options.tools.length > 0;

	const buildPayload = (useCache: boolean): { payload: Record<string, unknown>; applied: boolean } => {
		let applied = false;
		let wireMessages = converted.messages;
		if (useCache) {
			const cached = applyPromptCacheToMessages(converted.messages, converted.taskStateBlocks);
			wireMessages = cached.messages;
			if (cached.applied) applied = true;
		}
		const payload: Record<string, unknown> = {
			model,
			max_tokens: Math.max(1, Math.floor(maxTokens)),
			messages: wireMessages,
			stream: true,
		};
		if (converted.system) {
			if (useCache) {
				payload.system = [
					{
						type: "text",
						text: converted.system,
						cache_control: { ...EPHEMERAL_CACHE_CONTROL },
					},
				];
				applied = true;
			} else {
				payload.system = converted.system;
			}
		}
		if (thinkingBudget > 0) {
			payload.thinking = { type: "enabled", budget_tokens: thinkingBudget };
		}
		if (includeTools) {
			const toolList = (options.tools ?? []).map((tool) => ({
				name: tool.name,
				description: tool.description,
				input_schema: tool.inputSchema,
			})) as Array<Record<string, unknown>>;
			if (useCache && toolList.length > 0) {
				const lastIdx = toolList.length - 1;
				toolList[lastIdx] = {
					...toolList[lastIdx],
					cache_control: { ...EPHEMERAL_CACHE_CONTROL },
				};
				applied = true;
			}
			payload.tools = toolList;
		}
		return { payload, applied };
	};

	const authHeaders = anthropicAuthHeaders(provider);
	const requestHeaders = mergeProviderHeaders(
		provider,
		{
			"content-type": "application/json",
			"anthropic-version": "2023-06-01",
		},
		authHeaders,
	);
	const endpoint = resolveAnthropicEndpoint(provider.baseUrl, "messages");
	const sendRequest = (bodyPayload: Record<string, unknown>) =>
		options.http.request({
			provider,
			url: endpoint,
			method: "POST",
			headers: requestHeaders,
			body: JSON.stringify(bodyPayload),
			...(options.signal !== undefined ? { signal: options.signal } : {}),
		});

	const wantCache = shouldUsePromptCache(options);
	const first = buildPayload(wantCache);
	let response: Response;
	try {
		response = await sendRequest(first.payload);
	} catch (error) {
		if (
			first.applied &&
			error instanceof ProviderRequestError &&
			error.status === 400
		) {
			const fallback = buildPayload(false);
			response = await sendRequest(fallback.payload);
			// Remember only after the cache-free retry succeeds, so unrelated
			// HTTP 400 errors never permanently disable prompt caching.
			promptCacheUnsupportedProviders.add(promptCacheKey(provider));
		} else {
			throw error;
		}
	}

	const contentType = response.headers.get("content-type") ?? "";
	if (!contentType.includes("text/event-stream") && contentType.includes("application/json")) {
		return parseNonStreamingMessage(await response.json(), options.onDelta);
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
	let thinkingSignature = "";
	let finishReason: string | undefined;
	let sawTerminalFrame = false;
	let usage: TokenUsage = emptyUsage();
	const blocks = new Map<number, BlockState>();
	const toolCalls = new ToolCallAccumulator();

	for await (const event of parseSseEvents(response.body, options.signal, options.onActivity)) {
		if (event.data === "[DONE]") break;
		let parsed: unknown;
		try {
			parsed = JSON.parse(event.data);
		} catch {
			throw invalidResponseError(options.provider, "malformed JSON in Anthropic SSE stream");
		}
		if (!isRecord(parsed)) continue;
		const type = typeof parsed.type === "string" ? parsed.type : "";

		if (type === "message_start") {
			const message = isRecord(parsed.message) ? parsed.message : {};
			if (isRecord(message.usage)) usage = anthropicUsage(message.usage, usage);
			continue;
		}
		if (type === "content_block_start") {
			const index = typeof parsed.index === "number" ? parsed.index : 0;
			const block = isRecord(parsed.content_block) ? parsed.content_block : {};
			const state: BlockState = {
				toolKey: `index:${index}`,
				...(typeof block.type === "string" ? { type: block.type } : {}),
			};
			blocks.set(index, state);
			if (block.type === "text" && typeof block.text === "string" && block.text) {
				text += block.text;
				emitDelta(options.onDelta, block.text, "");
			} else if (block.type === "thinking") {
				const thinking = typeof block.thinking === "string" ? block.thinking : "";
				if (thinking) {
					reasoning += thinking;
					emitDelta(options.onDelta, "", thinking);
				}
				if (typeof block.signature === "string") thinkingSignature += block.signature;
			} else if (block.type === "tool_use") {
				toolCalls.append(state.toolKey, {
					id: typeof block.id === "string" ? block.id : undefined,
					name: typeof block.name === "string" ? block.name : undefined,
				});
				if (typeof block.input === "string") {
					toolCalls.append(state.toolKey, { argumentsJson: block.input });
				} else if (isRecord(block.input) && Object.keys(block.input).length > 0) {
					toolCalls.complete(state.toolKey, { argumentsJson: JSON.stringify(block.input) });
				}
			}
			continue;
		}
		if (type === "content_block_delta") {
			const index = typeof parsed.index === "number" ? parsed.index : 0;
			const delta = isRecord(parsed.delta) ? parsed.delta : {};
			const state = blocks.get(index) ?? { toolKey: `index:${index}` };
			blocks.set(index, state);
			if (delta.type === "text_delta" && typeof delta.text === "string" && delta.text) {
				text += delta.text;
				emitDelta(options.onDelta, delta.text, "");
			} else if (
				delta.type === "thinking_delta" &&
				typeof delta.thinking === "string" &&
				delta.thinking
			) {
				reasoning += delta.thinking;
				emitDelta(options.onDelta, "", delta.thinking);
			} else if (delta.type === "signature_delta" && typeof delta.signature === "string") {
				thinkingSignature += delta.signature;
			} else if (
				delta.type === "input_json_delta" &&
				typeof delta.partial_json === "string"
			) {
				toolCalls.append(state.toolKey, { argumentsJson: delta.partial_json });
			}
			continue;
		}
		if (type === "message_delta") {
			if (isRecord(parsed.usage)) usage = anthropicUsage(parsed.usage, usage);
			const delta = isRecord(parsed.delta) ? parsed.delta : {};
			if (typeof delta.stop_reason === "string" && delta.stop_reason) {
				finishReason = delta.stop_reason;
			}
			continue;
		}
		if (type === "message_stop") {
			sawTerminalFrame = true;
			break;
		}
		if (type === "error" || parsed.error) {
			throw streamError(provider.id, parsed.error ?? parsed);
		}
	}

	if (!sawTerminalFrame && finishReason === undefined) {
		throw invalidResponseError(options.provider, "Anthropic SSE stream ended before message_stop or a stop reason");
	}

	return {
		text,
		reasoning,
		toolCalls: finishReason === "max_tokens" ? [] : toolCalls.list("toolu"),
		usage,
		...(finishReason !== undefined ? { finishReason } : {}),
		...(thinkingSignature ? { thinkingSignature } : {}),
		transport: "anthropic-messages",
	};
}
