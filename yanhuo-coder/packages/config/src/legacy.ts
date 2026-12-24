import path from "node:path";
import type {
	ModelMeta,
	ProviderConfig,
	ProvidersState,
	ReasoningEffort,
} from "../../shared/src/types";
import { readJsonFile, resolveLegacyHomeDir } from "../../shared/src/utils";
import {
	emptyProvidersState,
	normalizeProvidersStateLike,
	trimSlashes,
} from "./state";
import { CONFIG_VERSION } from "./types";

function mapZcodeEffort(value: string): ReasoningEffort | null {
	if (value === "disabled" || value === "none" || value === "off") return "off";
	if (value === "enabled") return "medium";
	if (
		value === "low" ||
		value === "medium" ||
		value === "high" ||
		value === "xhigh" ||
		value === "max"
	) {
		return value;
	}
	return null;
}

function zcodeHomeDir(): string {
	// resolveLegacyHomeDir is the single legacy-home authority. zcode lives
	// beside .yanhuo in the same user home.
	return path.dirname(resolveLegacyHomeDir());
}

function parseZcodeProviderConfigV2(): ProviderConfig[] {
	const file = path.join(zcodeHomeDir(), ".zcode", "v2", "provider_config.json");
	const raw = readJsonFile<{
		config?: {
			providerOrder?: string[];
			providerConfigRules?: {
				providerRules?: Array<{
					providerId?: string;
					providerName?: string;
					enabled?: boolean;
					config?: {
						access?: { apiKey?: string };
						api?: { type?: string; baseUrl?: string };
						personalModelIds?: string[];
						modelOrder?: string[];
					};
				}>;
			};
			modelConfigRules?: {
				providerModelRules?: Array<{
					providerId?: string;
					modelId?: string;
					config?: {
						enabled?: boolean;
						properties?: { contextWindow?: number };
						optionSpecs?: { reasoningLevel?: { values?: string[] } };
					};
				}>;
				manualProviderModelRules?: Array<{
					providerId?: string;
					modelId?: string;
					config?: {
						enabled?: boolean;
						properties?: { contextWindow?: number };
						optionSpecs?: { reasoningLevel?: { values?: string[] } };
					};
				}>;
			};
		};
	}>(file);

	const rules = raw?.config?.providerConfigRules?.providerRules;
	if (!Array.isArray(rules) || rules.length === 0) return [];

	const modelMetaByKey = new Map<string, ModelMeta & { disabled?: boolean }>();
	const allModelRules = [
		...(raw?.config?.modelConfigRules?.providerModelRules ?? []),
		...(raw?.config?.modelConfigRules?.manualProviderModelRules ?? []),
	];
	for (const rule of allModelRules) {
		if (!rule.providerId || !rule.modelId) continue;
		const rawValues = rule.config?.optionSpecs?.reasoningLevel?.values ?? [];
		const variants = [
			...new Set(
				rawValues
					.map(mapZcodeEffort)
					.filter((value): value is ReasoningEffort => value !== null),
			),
		];
		modelMetaByKey.set(`${rule.providerId}::${rule.modelId}`, {
			id: rule.modelId,
			contextWindow: rule.config?.properties?.contextWindow ?? null,
			supportsReasoning: variants.length > 0 || rawValues.length === 0,
			...(variants.length > 0 ? { reasoningVariants: variants } : {}),
			disabled: rule.config?.enabled === false,
		});
	}

	const order = raw?.config?.providerOrder ?? [];
	const orderIndex = new Map(order.map((id, index) => [id, index]));
	const sortedRules = [...rules].sort((a, b) => {
		const left = orderIndex.get(a.providerId ?? "") ?? 9999;
		const right = orderIndex.get(b.providerId ?? "") ?? 9999;
		return left - right;
	});

	const imported: ProviderConfig[] = [];
	for (const rule of sortedRules) {
		if (!rule.providerId || rule.enabled === false) continue;
		const baseUrl = trimSlashes(rule.config?.api?.baseUrl ?? "");
		const apiKey = rule.config?.access?.apiKey?.trim() ?? "";
		if (!baseUrl || !apiKey) continue;

		const apiType = rule.config?.api?.type ?? "";
		let protocol: ProviderConfig["protocol"] = "openai";
		if (apiType.includes("anthropic")) protocol = "anthropic";
		else if (apiType === "openai-responses") protocol = "openai-responses";

		const orderedIds = [
			...(rule.config?.modelOrder ?? []),
			...(rule.config?.personalModelIds ?? []),
		];
		const uniqueIds = [...new Set(orderedIds.filter(Boolean))];
		const models: ModelMeta[] = [];
		for (const modelId of uniqueIds) {
			const meta = modelMetaByKey.get(`${rule.providerId}::${modelId}`);
			if (meta?.disabled) continue;
			models.push({
				id: modelId,
				contextWindow: meta?.contextWindow ?? null,
				supportsReasoning: meta?.supportsReasoning ?? true,
				...(meta?.reasoningVariants
					? { reasoningVariants: meta.reasoningVariants }
					: {}),
			});
		}

		imported.push({
			id: `zcode-${rule.providerId}`,
			name: rule.providerName?.trim() || rule.providerId,
			protocol,
			baseUrl,
			apiKey,
			enabled: true,
			isLocal: false,
			...(models[0]?.id ? { defaultModel: models[0].id } : {}),
			models,
			source: "zcode",
		});
	}
	return imported;
}

function parseZcodeConfigJson(): ProviderConfig[] {
	const file = path.join(zcodeHomeDir(), ".zcode", "v2", "config.json");
	const raw = readJsonFile<{
		provider?: Record<
			string,
			{
				name?: string;
				kind?: string;
				enabled?: boolean;
				options?: { apiKey?: string; baseURL?: string };
				models?: Record<
					string,
					{
						limit?: { context?: number };
						reasoning?: { enabled?: boolean; variants?: string[] };
					}
				>;
			}
		>;
	}>(file);
	if (!raw?.provider || typeof raw.provider !== "object") return [];

	const validEfforts = new Set(["off", "low", "medium", "high", "xhigh", "max"]);
	const imported: ProviderConfig[] = [];
	for (const [rawId, entry] of Object.entries(raw.provider)) {
		if (!entry || entry.enabled === false) continue;
		const baseUrl = trimSlashes(entry.options?.baseURL ?? "");
		const apiKey = entry.options?.apiKey?.trim() ?? "";
		if (!baseUrl || !apiKey) continue;

		let protocol: ProviderConfig["protocol"] = "openai";
		if (entry.kind === "anthropic") protocol = "anthropic";
		else if (entry.kind === "openai") protocol = "openai-responses";

		const models: ModelMeta[] = Object.entries(entry.models ?? {}).map(
			([modelId, meta]) => {
				const variants = (meta?.reasoning?.variants ?? []).filter(
					(value): value is ReasoningEffort => validEfforts.has(value),
				);
				return {
					id: modelId,
					contextWindow: meta?.limit?.context ?? null,
					supportsReasoning: Boolean(meta?.reasoning?.enabled ?? true),
					...(variants.length > 0 ? { reasoningVariants: variants } : {}),
				};
			},
		);

		imported.push({
			id: `zcode-${rawId.slice(0, 24)}`,
			name: entry.name?.trim() || rawId,
			protocol,
			baseUrl,
			apiKey,
			enabled: true,
			isLocal: false,
			...(models[0]?.id ? { defaultModel: models[0].id } : {}),
			models,
			source: "zcode",
		});
	}
	return imported;
}

export function importZcodeProviders(): ProviderConfig[] {
	const v2 = parseZcodeProviderConfigV2();
	return v2.length > 0 ? v2 : parseZcodeConfigJson();
}

export function loadLegacyProvidersState(): ProvidersState | null {
	const file = path.join(resolveLegacyHomeDir(), "providers.json");
	const raw = readJsonFile<unknown>(file);
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const version = Number((raw as { version?: unknown }).version);
	if (!Number.isFinite(version) || version < 3) return null;
	const normalized = normalizeProvidersStateLike(raw, {
		allowEmpty: false,
		fallbackActiveProvider: true,
	});
	if (!normalized || normalized.providers.length === 0) return null;
	return normalized;
}

export function loadLegacyLlmState(): ProvidersState | null {
	const file = path.join(resolveLegacyHomeDir(), "llm.json");
	const legacy = readJsonFile<{
		baseUrl?: string;
		apiKey?: string;
		model?: string;
		label?: string;
		protocol?: string;
		reasoningEffort?: ReasoningEffort;
	}>(file);
	if (!legacy?.baseUrl?.trim()) return null;

	const model = legacy.model?.trim() ?? "";
	const protocol = legacy.protocol === "anthropic" || legacy.protocol === "openai-responses"
		? legacy.protocol
		: "openai";
	const provider: ProviderConfig = {
		id: "yanhuo-legacy-llm",
		name: legacy.label?.trim() || "Legacy model gateway",
		protocol,
		baseUrl: trimSlashes(legacy.baseUrl),
		...(legacy.apiKey?.trim() ? { apiKey: legacy.apiKey.trim() } : {}),
		enabled: true,
		isLocal: false,
		...(model ? { defaultModel: model } : {}),
		models: model ? [{ id: model, supportsReasoning: true }] : [],
		source: "llm-json",
	};
	return {
		version: CONFIG_VERSION,
		active: {
			providerId: provider.id,
			model,
			reasoningEffort: legacy.reasoningEffort ?? "medium",
		},
		providers: [provider],
	};
}

export function zcodeProvidersState(): ProvidersState | null {
	const providers = importZcodeProviders();
	if (providers.length === 0) return null;
	const preferred =
		providers.find((provider) => provider.enabled !== false && provider.apiKey && provider.models.length > 0) ??
		providers.find((provider) => provider.enabled !== false) ??
		providers[0];
	return {
		...emptyProvidersState(),
		active: preferred
			? {
				providerId: preferred.id,
				model: preferred.defaultModel || preferred.models[0]?.id || "",
				reasoningEffort: "medium",
			}
			: emptyProvidersState().active,
		providers,
	};
}
