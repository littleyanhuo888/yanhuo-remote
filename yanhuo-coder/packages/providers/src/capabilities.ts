import {
	clampEffortForModel,
	effortsForModel,
	type ModelMeta,
	type ProviderConfig,
	type ReasoningEffort,
} from "../../shared/src/types";

export interface ModelCapabilities {
	meta: ModelMeta | undefined;
	effectiveEffort: ReasoningEffort;
	sendReasoning: boolean;
	sendTools: boolean;
	maxOutputTokens: number | undefined;
}

export function modelMetaFor(provider: ProviderConfig, model: string): ModelMeta | undefined {
	return provider.models.find((item) => item.id === model);
}

export function capabilitiesFor(
	provider: ProviderConfig,
	model: string,
	reasoningEffort: ReasoningEffort,
	maxOutputTokens?: number,
): ModelCapabilities {
	const meta = modelMetaFor(provider, model);
	const allowedEfforts = effortsForModel(meta);
	const effectiveEffort = clampEffortForModel(reasoningEffort, allowedEfforts);
	const metaLimit =
		typeof meta?.maxOutputTokens === "number" && Number.isFinite(meta.maxOutputTokens)
			? Math.max(1, Math.floor(meta.maxOutputTokens))
			: undefined;
	const requested =
		typeof maxOutputTokens === "number" && Number.isFinite(maxOutputTokens)
			? Math.max(1, Math.floor(maxOutputTokens))
			: undefined;
	return {
		meta,
		effectiveEffort,
		sendReasoning: meta?.supportsReasoning !== false && effectiveEffort !== "off",
		sendTools: meta?.supportsTools !== false,
		maxOutputTokens:
			requested !== undefined && metaLimit !== undefined
				? Math.min(requested, metaLimit)
				: (requested ?? metaLimit),
	};
}
