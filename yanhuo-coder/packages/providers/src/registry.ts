import {
	effortsForModel,
	type ModelMeta,
	type ProviderConfig,
	type ProvidersState,
} from "../../shared/src/types";
import { discoverModels } from "./discovery";
import type {
	ModelDiscoveryResult,
	ProviderModelOption,
	ProviderTransportOptions,
	ResolvedModel,
} from "./types";

export class ProviderRegistryError extends Error {
	readonly code: "provider_not_found" | "provider_disabled" | "model_required" | "invalid_qualified_model";

	constructor(code: ProviderRegistryError["code"], message: string) {
		super(message);
		this.name = "ProviderRegistryError";
		this.code = code;
	}
}

export interface ProviderRegistryOptions extends ProviderTransportOptions {}

export class ProviderRegistry {
	private readonly state: ProvidersState;
	private readonly transportOptions: ProviderTransportOptions;

	constructor(state: ProvidersState, options: ProviderRegistryOptions = {}) {
		this.state = state;
		this.transportOptions = { ...options };
	}

	usableProviders(): ProviderConfig[] {
		return this.state.providers.filter(
			(provider) => provider.enabled !== false && provider.baseUrl.trim().length > 0,
		);
	}

	modelOptions(): ProviderModelOption[] {
		const out: ProviderModelOption[] = [];
		for (const provider of this.usableProviders()) {
			const ids = new Set(provider.models.map((model) => model.id));
			if (provider.defaultModel && !ids.has(provider.defaultModel)) {
				ids.add(provider.defaultModel);
			}
			for (const modelId of ids) {
				const meta = provider.models.find((model) => model.id === modelId) ?? {
					id: modelId,
				};
				out.push({
					qualified: `${provider.id}::${modelId}`,
					providerId: provider.id,
					providerName: provider.name,
					model: modelId,
					label: meta.label ?? modelId,
					contextWindow: meta.contextWindow ?? null,
					maxOutputTokens: meta.maxOutputTokens ?? null,
					efforts: effortsForModel(meta),
					meta,
				});
			}
		}
		return out;
	}

	/**
	 * Resolves exactly the requested provider. A bare model is interpreted in
	 * the currently active provider only; this method deliberately never scans
	 * other providers or substitutes a fallback vendor.
	 */
	resolveModel(qualified?: string): ResolvedModel {
		let providerId: string;
		let model: string;
		if (qualified === undefined || qualified.trim() === "") {
			providerId = this.state.active.providerId;
			model = this.state.active.model;
		} else {
			const trimmed = qualified.trim();
			const separator = trimmed.indexOf("::");
			if (separator >= 0) {
				providerId = trimmed.slice(0, separator).trim();
				model = trimmed.slice(separator + 2).trim();
			} else {
				providerId = this.state.active.providerId;
				model = trimmed;
			}
		}

		if (!providerId) {
			throw new ProviderRegistryError(
				"provider_not_found",
				"No active provider is selected",
			);
		}
		const provider = this.state.providers.find((item) => item.id === providerId);
		if (!provider) {
			throw new ProviderRegistryError(
				"provider_not_found",
				`Provider not found: ${providerId}`,
			);
		}
		if (provider.enabled === false) {
			throw new ProviderRegistryError(
				"provider_disabled",
				`Provider is disabled: ${providerId}`,
			);
		}
		if (!model) {
			model = provider.defaultModel || provider.models[0]?.id || "";
		}
		if (!model) {
			throw new ProviderRegistryError(
				"model_required",
				`Provider ${providerId} has no selected or configured model`,
			);
		}

		const meta = provider.models.find((item) => item.id === model);
		return {
			provider,
			model,
			qualified: `${provider.id}::${model}`,
			contextWindow: meta?.contextWindow ?? null,
			meta,
			efforts: effortsForModel(meta),
		};
	}

	async discoverModels(
		provider: string | ProviderConfig,
		signal?: AbortSignal,
	): Promise<ModelDiscoveryResult> {
		const target = typeof provider === "string"
			? this.state.providers.find((item) => item.id === provider)
			: provider;
		if (!target) {
			throw new ProviderRegistryError(
				"provider_not_found",
				`Provider not found: ${provider}`,
			);
		}
		return discoverModels(target, signal, this.transportOptions);
	}

	async listModels(
		provider: string | ProviderConfig,
		signal?: AbortSignal,
	): Promise<ModelDiscoveryResult>;
	async listModels(
		provider?: undefined,
		signal?: AbortSignal,
	): Promise<ModelDiscoveryResult[]>;
	async listModels(
		provider?: string | ProviderConfig,
		signal?: AbortSignal,
	): Promise<ModelDiscoveryResult | ModelDiscoveryResult[]> {
		if (provider !== undefined) return this.discoverModels(provider, signal);
		return Promise.all(
			this.usableProviders().map((item) => discoverModels(item, signal, this.transportOptions)),
		);
	}
}
