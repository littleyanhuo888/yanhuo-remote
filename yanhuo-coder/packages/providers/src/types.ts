import type {
	ConversationMessage,
	ModelMeta,
	ModelStepResult,
	ModelStreamDelta,
	ProviderConfig,
	ReasoningEffort,
	ToolDefinition,
} from "../../shared/src/types";

export interface StreamModelStepOptions {
	provider: ProviderConfig;
	model: string;
	reasoningEffort: ReasoningEffort;
	messages: ConversationMessage[];
	tools?: ToolDefinition[];
	signal?: AbortSignal;
	onDelta?: (delta: ModelStreamDelta) => void;
	/** Called whenever the provider stream receives SSE bytes, including heartbeats. */
	onActivity?: () => void;
	maxOutputTokens?: number;
	/**
	 * Real agent session id used only as hash input for OpenAI Responses
	 * `prompt_cache_key`. The raw id is never sent to the provider. If an
	 * embedding cannot supply a session id, no cache key is fabricated.
	 */
	sessionId?: string;
	/** Set to false to disable provider prompt caching for this call. */
	promptCache?: boolean;
	/** Reads a session-local image blob at request-encode time. Never journaled. */
	readImageBlob?: (blobRef: string) => Buffer;
}

export type FetchLike = typeof fetch;
export type SleepLike = (ms: number, signal?: AbortSignal) => Promise<void>;

export interface ProviderTransportOptions {
	fetch?: FetchLike;
	sleep?: SleepLike;
	random?: () => number;
	baseBackoffMs?: number;
	maxRetries?: number;
	maxRetryAfterMs?: number;
	timeoutMs?: number;
}

export interface StreamerResult extends ModelStepResult {
	transport?: "chat-completions" | "responses" | "anthropic-messages";
	reasoningDowngraded?: boolean;
}

export interface ModelDiscoveryResult {
	providerId: string;
	models: ModelMeta[];
	error?: string;
	status?: number;
}

export interface ProviderModelOption {
	qualified: string;
	providerId: string;
	providerName: string;
	model: string;
	label: string;
	contextWindow: number | null;
	maxOutputTokens: number | null;
	efforts: ReasoningEffort[];
	meta: ModelMeta;
}

export interface ResolvedModel {
	provider: ProviderConfig;
	model: string;
	qualified: string;
	contextWindow: number | null;
	meta: ModelMeta | undefined;
	efforts: ReasoningEffort[];
}
