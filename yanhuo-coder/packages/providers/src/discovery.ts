import type { ModelMeta, ProviderConfig } from "../../shared/src/types";
import { anthropicAuthHeaders } from "./anthropic";
import { sanitizeErrorText } from "./errors";
import {
	mergeProviderHeaders,
	ProviderHttpClient,
	resolveAnthropicEndpoint,
	resolveOpenAiEndpoint,
	trimUrlSlashes,
} from "./http";
import type { ModelDiscoveryResult, ProviderTransportOptions } from "./types";
import { finiteNumber, isRecord } from "./wire-utils";

function discoveredModelMeta(item: unknown, provider: ProviderConfig): ModelMeta | null {
	if (!isRecord(item)) return null;
	const idValue = item.id ?? item.name ?? item.model;
	if (typeof idValue !== "string" || !idValue.trim()) return null;
	const id = idValue.trim();
	const configured = provider.models.find((model) => model.id === id);
	const labelValue = item.display_name ?? item.label ?? item.description;
	const contextValue =
		item.context_window ??
		item.contextWindow ??
		item.context_length ??
		item.max_context_tokens ??
		item.max_input_tokens;
	const maxOutputValue = item.max_output_tokens ?? item.maxOutputTokens;
	const contextNumber = finiteNumber(contextValue);
	const maxOutputNumber = finiteNumber(maxOutputValue);

	const merged: ModelMeta = {
		...(configured ?? {}),
		id,
		...(typeof labelValue === "string" && labelValue.trim()
			? { label: labelValue.trim() }
			: configured?.label
				? { label: configured.label }
				: {}),
		contextWindow:
			contextNumber !== undefined
				? Math.max(0, Math.floor(contextNumber))
				: configured?.contextWindow ?? null,
		...(maxOutputNumber !== undefined
			? { maxOutputTokens: Math.max(1, Math.floor(maxOutputNumber)) }
			: configured?.maxOutputTokens !== undefined
				? { maxOutputTokens: configured.maxOutputTokens }
				: {}),
	};
	return merged;
}

function parseModelsPayload(payload: unknown, provider: ProviderConfig): ModelMeta[] {
	if (!isRecord(payload)) return [];
	const list = Array.isArray(payload.data)
		? payload.data
		: Array.isArray(payload.models)
			? payload.models
			: [];
	const byId = new Map<string, ModelMeta>();
	for (const item of list) {
		const meta = discoveredModelMeta(item, provider);
		if (meta) byId.set(meta.id, meta);
	}
	return [...byId.values()];
}

function anthropicHeaders(provider: ProviderConfig): Record<string, string> {
	return mergeProviderHeaders(
		provider,
		{ accept: "application/json", "anthropic-version": "2023-06-01" },
		anthropicAuthHeaders(provider),
	);
}

function openAiHeaders(provider: ProviderConfig): Record<string, string> {
	return mergeProviderHeaders(
		provider,
		{ accept: "application/json" },
		provider.apiKey ? { authorization: `Bearer ${provider.apiKey}` } : {},
	);
}

function ollamaNativeTagsUrl(baseUrl: string): string {
	const clean = trimUrlSlashes(baseUrl).replace(/\/v\d+(?:beta)?$/i, "");
	return `${clean}/api/tags`;
}

export async function discoverModels(
	provider: ProviderConfig,
	signal?: AbortSignal,
	transportOptions: ProviderTransportOptions = {},
): Promise<ModelDiscoveryResult> {
	const http = new ProviderHttpClient(transportOptions);
	const isAnthropic = provider.protocol === "anthropic";
	const primaryUrl = isAnthropic
		? resolveAnthropicEndpoint(provider.baseUrl, "models")
		: resolveOpenAiEndpoint(provider.baseUrl, "/models");
	try {
		const response = await http.request({
			provider,
			url: primaryUrl,
			method: "GET",
			headers: isAnthropic ? anthropicHeaders(provider) : openAiHeaders(provider),
			...(signal !== undefined ? { signal } : {}),
		});
		return {
			providerId: provider.id,
			models: parseModelsPayload(await response.json(), provider),
		};
	} catch (primaryError) {
		if (provider.protocol === "ollama" && !signal?.aborted) {
			try {
				const fallback = await http.request({
					provider,
					url: ollamaNativeTagsUrl(provider.baseUrl),
					method: "GET",
					headers: openAiHeaders(provider),
					...(signal !== undefined ? { signal } : {}),
				});
				return {
					providerId: provider.id,
					models: parseModelsPayload(await fallback.json(), provider),
				};
			} catch {
				// Keep the primary OpenAI-compatible failure below; it is the
				// documented protocol path even when the native probe also fails.
			}
		}
		const status =
			typeof (primaryError as { status?: unknown }).status === "number"
				? (primaryError as { status: number }).status
				: undefined;
		return {
			providerId: provider.id,
			models: [],
			error: sanitizeErrorText(primaryError),
			...(status !== undefined ? { status } : {}),
		};
	}
}
