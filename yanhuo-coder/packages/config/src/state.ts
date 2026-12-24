import {
	REASONING_EFFORT_VALUES,
	type ModelMeta,
	type ProviderConfig,
	type ProvidersState,
	type ReasoningEffort,
} from "../../shared/src/types";
import { CONFIG_VERSION } from "./types";

export const trimSlashes = (value: string): string =>
	value.trim().replace(/\/+$/, "");

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
	return typeof value === "string" && value.trim().length > 0
		? value.trim()
		: null;
}

function finitePositiveNumber(value: unknown): number | null {
	const num = Number(value);
	return Number.isFinite(num) && num > 0 ? num : null;
}

function normalizeReasoningEffort(value: unknown): ReasoningEffort {
	return typeof value === "string" &&
		(REASONING_EFFORT_VALUES as readonly string[]).includes(value)
		? (value as ReasoningEffort)
		: "medium";
}

function normalizeReasoningVariants(value: unknown): ReasoningEffort[] | null {
	if (!Array.isArray(value)) return null;
	const allowed = new Set<string>(REASONING_EFFORT_VALUES);
	const variants: ReasoningEffort[] = [];
	for (const item of value) {
		if (typeof item !== "string" || !allowed.has(item)) continue;
		const effort = item as ReasoningEffort;
		if (!variants.includes(effort)) variants.push(effort);
	}
	return variants.length > 0 ? variants : null;
}

export function normalizeModelMeta(value: unknown): ModelMeta | null {
	if (typeof value === "string" && value.trim()) {
		return { id: value.trim() };
	}
	if (!isRecord(value)) return null;
	const id = nonEmptyString(value.id);
	if (!id) return null;

	const out: Record<string, unknown> = { ...value, id };
	if (typeof value.label === "string" && value.label.trim()) {
		out.label = value.label.trim();
	} else {
		delete out.label;
	}

	if (typeof value.contextWindow === "number" && Number.isFinite(value.contextWindow)) {
		out.contextWindow = Math.max(0, Math.floor(value.contextWindow));
	} else if (value.contextWindow === null) {
		out.contextWindow = null;
	} else {
		delete out.contextWindow;
	}

	if (typeof value.maxOutputTokens === "number" && Number.isFinite(value.maxOutputTokens)) {
		out.maxOutputTokens = Math.max(1, Math.floor(value.maxOutputTokens));
	} else if (value.maxOutputTokens === null) {
		out.maxOutputTokens = null;
	} else {
		delete out.maxOutputTokens;
	}

	for (const key of [
		"supportsReasoning",
		"supportsTools",
		"supportsParallelToolCalls",
		"supportsImages",
		"supportsStreaming",
	] as const) {
		if (typeof value[key] !== "boolean") delete out[key];
	}

	const variants = normalizeReasoningVariants(value.reasoningVariants);
	if (variants) out.reasoningVariants = variants;
	else delete out.reasoningVariants;

	return out as unknown as ModelMeta;
}

const PROVIDER_PROTOCOLS = new Set([
	"openai",
	"openai-chat",
	"openai-compatible",
	"openai-responses",
	"anthropic",
	"ollama",
]);

const PROVIDER_SOURCES = new Set([
	"manual",
	"llm-json",
	"zcode",
	"local-probe",
	"model-proxy",
	"config",
	"env",
]);

export function normalizeProviderConfig(
	value: unknown,
	defaultSource?: ProviderConfig["source"],
): ProviderConfig | null {
	if (!isRecord(value)) return null;
	const id = nonEmptyString(value.id);
	const baseUrlValue = nonEmptyString(value.baseUrl);
	const protocolValue = nonEmptyString(value.protocol) ?? "openai";
	if (!id || !baseUrlValue || !PROVIDER_PROTOCOLS.has(protocolValue)) {
		return null;
	}

	const rawModels = Array.isArray(value.models) ? value.models : [];
	const models = rawModels
		.map(normalizeModelMeta)
		.filter((model): model is ModelMeta => model !== null);

	const out: Record<string, unknown> = {
		...value,
		id,
		name: nonEmptyString(value.name) ?? id,
		protocol: protocolValue,
		baseUrl: trimSlashes(baseUrlValue),
		models,
	};

	if (typeof value.apiKey === "string" && value.apiKey.trim()) {
		out.apiKey = value.apiKey.trim();
	} else {
		delete out.apiKey;
	}
	if (typeof value.enabled === "boolean") out.enabled = value.enabled;
	else delete out.enabled;
	if (typeof value.isLocal === "boolean") out.isLocal = value.isLocal;
	else delete out.isLocal;
	if (typeof value.defaultModel === "string" && value.defaultModel.trim()) {
		out.defaultModel = value.defaultModel.trim();
	} else {
		delete out.defaultModel;
	}

	if (isRecord(value.headers)) {
		const headers: Record<string, string> = {};
		for (const [key, headerValue] of Object.entries(value.headers)) {
			if (typeof headerValue === "string") headers[key] = headerValue;
		}
		if (Object.keys(headers).length > 0) out.headers = headers;
		else delete out.headers;
	} else {
		delete out.headers;
	}

	const source = nonEmptyString(value.source);
	if (source && PROVIDER_SOURCES.has(source)) out.source = source;
	else if (defaultSource) out.source = defaultSource;
	else delete out.source;

	const timeoutMs = finitePositiveNumber(value.timeoutMs);
	if (timeoutMs !== null) out.timeoutMs = timeoutMs;
	else delete out.timeoutMs;
	const maxRetries = finitePositiveNumber(value.maxRetries);
	if (maxRetries !== null) out.maxRetries = Math.floor(maxRetries);
	else if (value.maxRetries === 0) out.maxRetries = 0;
	else delete out.maxRetries;

	return out as unknown as ProviderConfig;
}

export interface NormalizeProvidersStateOptions {
	defaultSource?: ProviderConfig["source"];
	allowEmpty?: boolean;
	fallbackActiveProvider?: boolean;
}

/**
 * Normalizes a persisted or environment-supplied ProvidersState. Unknown
 * provider/model fields are retained so ticket-based proxy catalogs remain
 * forward-compatible. Product-owned config keeps a missing active provider id
 * intact; only explicitly marked import/ticket compatibility paths may select
 * the first usable provider as their initial active selection.
 */
export function normalizeProvidersStateLike(
	value: unknown,
	options: NormalizeProvidersStateOptions = {},
): ProvidersState | null {
	const object = Array.isArray(value) ? { providers: value } : value;
	if (!isRecord(object) || !Array.isArray(object.providers)) return null;

	const providers = object.providers
		.map((provider) => normalizeProviderConfig(provider, options.defaultSource))
		.filter((provider): provider is ProviderConfig => provider !== null);
	if (providers.length === 0 && options.allowEmpty === false) return null;

	const rawActive = isRecord(object.active) ? object.active : {};
	const requestedProviderId =
		typeof rawActive.providerId === "string" ? rawActive.providerId.trim() : "";
	const matchingProvider = requestedProviderId
		? providers.find((provider) => provider.id === requestedProviderId)
		: undefined;
	const fallbackProvider = options.fallbackActiveProvider
		? (providers.find((provider) => provider.enabled !== false) ?? providers[0])
		: undefined;
	const activeProvider = matchingProvider ?? fallbackProvider;
	const providerId = activeProvider?.id ?? requestedProviderId;
	const explicitModel =
		typeof rawActive.model === "string" ? rawActive.model.trim() : "";
	const model =
		explicitModel ||
		activeProvider?.defaultModel ||
		activeProvider?.models[0]?.id ||
		"";

	return {
		version: CONFIG_VERSION,
		active: {
			providerId,
			model,
			reasoningEffort: normalizeReasoningEffort(rawActive.reasoningEffort),
		},
		providers,
	};
}

export function emptyProvidersState(): ProvidersState {
	return {
		version: CONFIG_VERSION,
		active: { providerId: "", model: "", reasoningEffort: "medium" },
		providers: [],
	};
}
