import { createHash } from "node:crypto";
import type { ProviderConfig } from "../../shared/src/types";

/**
 * Number of Unicode code points from the joined system prompt that participate
 * in the routing key. Hashing a bounded prefix keeps the key stable when a
 * backend appends volatile instructions while still separating materially
 * different system prompts. The resulting SHA-256 hex string is exactly the
 * Responses API's current 64-character prompt_cache_key limit.
 */
export const OPENAI_PROMPT_CACHE_SYSTEM_PREFIX_CODEPOINTS = 2048;
const MAX_REMEMBERED_DOWNGRADES = 512;

const unsupportedPromptCacheEndpoints = new Map<string, true>();

function normalizeBaseUrl(baseUrl: string): string {
	const raw = baseUrl.trim().replace(/\/+$/, "");
	try {
		const url = new URL(raw);
		// URL normalizes scheme/host case while preserving the case of a
		// potentially case-sensitive path. Credentials are routing configuration,
		// not endpoint identity, and must not become part of in-memory keys.
		url.username = "";
		url.password = "";
		url.hash = "";
		return url.toString().replace(/\/+$/, "");
	} catch {
		return raw;
	}
}

/** LRU-style insertion refresh so long-running daemons do not grow without bound. */
function rememberUnsupported(key: string): void {
	unsupportedPromptCacheEndpoints.delete(key);
	unsupportedPromptCacheEndpoints.set(key, true);
	while (unsupportedPromptCacheEndpoints.size > MAX_REMEMBERED_DOWNGRADES) {
		const oldest = unsupportedPromptCacheEndpoints.keys().next().value as string | undefined;
		if (oldest === undefined) break;
		unsupportedPromptCacheEndpoints.delete(oldest);
	}
}

export function openAiPromptCacheSupportKey(provider: ProviderConfig, model: string): string {
	// Capability is a property of the remote endpoint deployment and model, not
	// of the local provider alias/credential entry that reached it.
	return JSON.stringify([normalizeBaseUrl(provider.baseUrl), model]);
}

export function isOpenAiPromptCacheRememberedUnsupported(provider: ProviderConfig, model: string): boolean {
	return unsupportedPromptCacheEndpoints.has(openAiPromptCacheSupportKey(provider, model));
}

export function rememberOpenAiPromptCacheUnsupported(provider: ProviderConfig, model: string): void {
	rememberUnsupported(openAiPromptCacheSupportKey(provider, model));
}

/** Test/embedding escape hatch; normal request flow manages this state itself. */
export function resetOpenAiPromptCacheState(): void {
	unsupportedPromptCacheEndpoints.clear();
}

export function isPromptCacheEnvDisabled(): boolean {
	const value = (process.env.YANHUO_DISABLE_PROMPT_CACHE ?? "").trim().toLowerCase();
	return value === "1" || value === "true" || value === "yes" || value === "on";
}

/**
 * Build the OpenAI Responses `prompt_cache_key` required by the v0.3 contract:
 * a stable SHA-256 hash of session id, provider identity/base URL, model and
 * the initial system-prompt prefix. It returns undefined when no real session
 * id is available; fabricating a process-wide fallback would incorrectly route
 * unrelated sessions into one cache bucket.
 */
export function buildOpenAiPromptCacheKey(input: {
	sessionId?: string | undefined;
	provider: ProviderConfig;
	model: string;
	systemPrompt: string;
}): string | undefined {
	const sessionId = input.sessionId?.trim();
	if (!sessionId) return undefined;
	const systemPrefix = [...input.systemPrompt.normalize("NFC")]
		.slice(0, OPENAI_PROMPT_CACHE_SYSTEM_PREFIX_CODEPOINTS)
		.join("");
	return createHash("sha256")
		.update(JSON.stringify([
			"yanhuo-openai-prompt-cache-v1",
			sessionId,
			input.provider.id,
			normalizeBaseUrl(input.provider.baseUrl),
			input.model,
			systemPrefix,
		]))
		.digest("hex");
}
