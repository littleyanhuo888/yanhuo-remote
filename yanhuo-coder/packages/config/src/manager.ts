import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
	clampEffortForModel,
	effortsForModel,
	type ModelMeta,
	type PermissionMode,
	type ProviderConfig,
	type ProvidersState,
} from "../../shared/src/types";
import {
	ensureSecureDirectory,
	ensureSecureFilePermissions,
	pathWithin,
	pathsEqual,
	readJsonFile,
	readJsonFileStrict,
	realpathSafe,
	redactSecrets,
	resolveHomeDir,
	resolveLegacyHomeDir,
	withFileTransactionLock,
	writeFileAtomic,
	writeJsonAtomic,
} from "../../shared/src/utils";
import {
	loadLegacyLlmState,
	loadLegacyProvidersState,
	zcodeProvidersState,
} from "./legacy";
import {
	emptyProvidersState,
	isRecord,
	normalizeModelMeta,
	normalizeProviderConfig,
	normalizeProvidersStateLike,
	trimSlashes,
} from "./state";
import {
	CONFIG_VERSION,
	MODEL_PROXY_PROVIDERS_ENV,
	MODEL_PROXY_PROVIDERS_PATH_ENV,
	YANHUO_CODER_PROVIDERS_ENV,
	YANHUO_CODER_PROVIDERS_PATH_ENV,
	type ActiveSelection,
	type ConfigManagerOptions,
	type ConfigPaths,
	type HookDefinition,
	type McpServerConfig,
	type MemorySettings,
	type PermissionDefaults,
	type ProviderUpsertInput,
	type PublicProviderConfig,
	type PublicProvidersState,
	type UiSettings,
	type YanhuoCoderConfig,
} from "./types";

const PERMISSION_MODES = new Set<PermissionMode>([
	"plan",
	"default",
	"acceptEdits",
	"bypassPermissions",
]);

export function createDefaultConfig(): YanhuoCoderConfig {
	return {
		version: CONFIG_VERSION,
		active: { providerId: "", model: "", reasoningEffort: "medium" },
		providers: [],
		mcpServers: {},
		permissionDefaults: {
			mode: "default",
			allow: [],
			deny: [],
			ask: [],
		},
		hooks: [],
		memory: { enabled: true, projectFiles: true },
		trustedProjects: [],
		ui: { theme: "system", showReasoning: true },
	};
}

function stringArray(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((item): item is string => typeof item === "string")
		: [];
}

function normalizeMcpServers(value: unknown): Record<string, McpServerConfig> {
	if (!isRecord(value)) return {};
	const out: Record<string, McpServerConfig> = {};
	for (const [name, server] of Object.entries(value)) {
		if (isRecord(server)) out[name] = { ...(server as McpServerConfig) };
	}
	return out;
}

function normalizePermissionDefaults(value: unknown): PermissionDefaults {
	const raw = isRecord(value) ? value : {};
	const mode = typeof raw.mode === "string" && PERMISSION_MODES.has(raw.mode as PermissionMode)
		? (raw.mode as PermissionMode)
		: "default";
	return {
		...raw,
		mode,
		allow: stringArray(raw.allow),
		deny: stringArray(raw.deny),
		ask: stringArray(raw.ask),
	} as PermissionDefaults;
}

function normalizeHooks(value: unknown): HookDefinition[] {
	if (!Array.isArray(value)) return [];
	return value
		.filter(isRecord)
		.filter((hook) => typeof hook.event === "string" && typeof hook.command === "string")
		.map((hook) => ({ ...(hook as HookDefinition) }));
}

function normalizeMemorySettings(value: unknown): MemorySettings {
	const raw = isRecord(value) ? value : {};
	const out: MemorySettings = {
		...raw,
		enabled: typeof raw.enabled === "boolean" ? raw.enabled : true,
		projectFiles: typeof raw.projectFiles === "boolean" ? raw.projectFiles : true,
	} as MemorySettings;
	if (typeof raw.globalFile === "string" && raw.globalFile.trim()) {
		out.globalFile = raw.globalFile;
	} else {
		delete out.globalFile;
	}
	if (typeof raw.maxBytes === "number" && Number.isFinite(raw.maxBytes) && raw.maxBytes > 0) {
		out.maxBytes = Math.floor(raw.maxBytes);
	} else {
		delete out.maxBytes;
	}
	return out;
}

function normalizeUiSettings(value: unknown): UiSettings {
	const raw = isRecord(value) ? value : {};
	const theme = raw.theme === "light" || raw.theme === "dark" || raw.theme === "system"
		? raw.theme
		: "system";
	const out: UiSettings = {
		...raw,
		theme,
		showReasoning: typeof raw.showReasoning === "boolean" ? raw.showReasoning : true,
	} as UiSettings;
	if (typeof raw.language === "string" && raw.language.trim()) out.language = raw.language;
	else delete out.language;
	return out;
}

export function normalizeConfig(value: unknown): YanhuoCoderConfig {
	const raw = isRecord(value) ? value : {};
	const state = normalizeProvidersStateLike(
		{ active: raw.active, providers: raw.providers },
		{ defaultSource: "config", allowEmpty: true },
	) ?? emptyProvidersState();

	return {
		...raw,
		version: CONFIG_VERSION,
		active: state.active,
		providers: state.providers,
		mcpServers: normalizeMcpServers(raw.mcpServers),
		permissionDefaults: normalizePermissionDefaults(raw.permissionDefaults),
		hooks: normalizeHooks(raw.hooks),
		memory: normalizeMemorySettings(raw.memory),
		trustedProjects: stringArray(raw.trustedProjects),
		ui: normalizeUiSettings(raw.ui),
	} as YanhuoCoderConfig;
}

function mergePlainRecords(
	base: Record<string, unknown>,
	patch: Record<string, unknown>,
): Record<string, unknown> {
	const out: Record<string, unknown> = { ...base };
	for (const [key, value] of Object.entries(patch)) {
		const existing = out[key];
		if (isRecord(existing) && isRecord(value)) {
			out[key] = mergePlainRecords(existing, value);
		} else if (value !== undefined) {
			out[key] = value;
		}
	}
	return out;
}

function cloneJsonLike<T>(value: T): T {
	return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

function safeFileComponent(value: string): string {
	const cleaned = value.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+$/, "_");
	return cleaned || "item";
}

function canonicalProjectPath(projectPath: string): string {
	const absolute = path.resolve(projectPath);
	return realpathSafe(absolute) ?? absolute;
}

function redactedHeaderValue(name: string, value: string): string {
	if (/key|token|secret|password|authorization|cookie|ticket/i.test(name)) return "[redacted]";
	const redacted = redactSecrets(value);
	return typeof redacted === "string" ? redacted : "[redacted]";
}

function publicModelMeta(model: ModelMeta): ModelMeta {
	const out: ModelMeta = { id: model.id };
	if (model.label !== undefined) out.label = model.label;
	if (model.contextWindow !== undefined) out.contextWindow = model.contextWindow;
	if (model.maxOutputTokens !== undefined) out.maxOutputTokens = model.maxOutputTokens;
	if (model.supportsReasoning !== undefined) out.supportsReasoning = model.supportsReasoning;
	if (model.reasoningVariants !== undefined) out.reasoningVariants = [...model.reasoningVariants];
	if (model.supportsTools !== undefined) out.supportsTools = model.supportsTools;
	if (model.supportsParallelToolCalls !== undefined) {
		out.supportsParallelToolCalls = model.supportsParallelToolCalls;
	}
	if (model.supportsImages !== undefined) out.supportsImages = model.supportsImages;
	if (model.supportsStreaming !== undefined) out.supportsStreaming = model.supportsStreaming;
	return out;
}

const SENSITIVE_QUERY_PARAM = /^(api[-_]?key|key|token|access[-_]?token|secret|password|authorization|auth|signature|sig|credential)$/i;

function redactUrlCredentials(value: string): string {
	try {
		const url = new URL(value);
		const hadCredentials = Boolean(url.username || url.password);
		let mutated = hadCredentials;
		url.username = "";
		url.password = "";
		for (const name of [...url.searchParams.keys()]) {
			const values = url.searchParams.getAll(name);
			if (values.some((item) => SENSITIVE_QUERY_PARAM.test(name) || /^sk-[A-Za-z0-9_-]{8,}/.test(item))) {
				url.searchParams.set(name, "[redacted]");
				mutated = true;
			}
		}
		return mutated ? url.toString() : value;
	} catch {
		const stripped = value
			.replace(/\/\/[^\s/@]+@/, "//")
			.replace(
				/([?&](?:api[-_]?key|key|token|access[-_]?token|secret|password|authorization|auth|signature|sig|credential)=)[^&\s]+/gi,
				"$1[redacted]",
			);
		const redacted = redactSecrets(stripped);
		return typeof redacted === "string" ? redacted : stripped;
	}
}

function publicProviderConfig(provider: ProviderConfig): PublicProviderConfig {
	const out: PublicProviderConfig = {
		id: provider.id,
		name: provider.name,
		protocol: provider.protocol,
		baseUrl: redactUrlCredentials(provider.baseUrl),
		models: provider.models.map(publicModelMeta),
		hasKey: Boolean(provider.apiKey),
	};
	if (provider.enabled !== undefined) out.enabled = provider.enabled;
	if (provider.isLocal !== undefined) out.isLocal = provider.isLocal;
	if (provider.defaultModel !== undefined) out.defaultModel = provider.defaultModel;
	if (provider.authType !== undefined) out.authType = provider.authType;
	if (provider.source !== undefined) out.source = provider.source;
	if (provider.timeoutMs !== undefined) out.timeoutMs = provider.timeoutMs;
	if (provider.maxRetries !== undefined) out.maxRetries = provider.maxRetries;
	if (provider.headers && Object.keys(provider.headers).length > 0) {
		out.headers = Object.fromEntries(
			Object.entries(provider.headers).map(([name, value]) => [name, redactedHeaderValue(name, value)]),
		);
	}
	return out;
}

export class ConfigManager {
	readonly homeDir: string;
	private readonly env: Record<string, string | undefined>;
	private lastLegacyProviderPath: string | null = null;

	constructor(homeDirOrOptions?: string | ConfigManagerOptions) {
		const options: ConfigManagerOptions =
			typeof homeDirOrOptions === "string"
				? { homeDir: homeDirOrOptions }
				: (homeDirOrOptions ?? {});
		this.homeDir = path.resolve(options.homeDir?.trim() || resolveHomeDir());
		this.env = options.env ?? process.env;
	}

	get legacyProviderSource(): string | null {
		return this.lastLegacyProviderPath;
	}

	get paths(): ConfigPaths {
		return {
			homeDir: this.homeDir,
			configFile: path.join(this.homeDir, "config.json"),
			sessionsDir: path.join(this.homeDir, "sessions"),
			logsDir: path.join(this.homeDir, "logs"),
			cacheDir: path.join(this.homeDir, "cache"),
			memoryDir: path.join(this.homeDir, "memory"),
		};
	}

	ensureDirectories(): ConfigPaths {
		const paths = this.paths;
		for (const dir of [
			paths.homeDir,
			paths.sessionsDir,
			paths.logsDir,
			paths.cacheDir,
			paths.memoryDir,
		]) {
			ensureSecureDirectory(dir);
		}
		return paths;
	}

	ensureDirectory(kind: keyof Omit<ConfigPaths, "homeDir" | "configFile">): string {
		const dir = this.paths[kind];
		ensureSecureDirectory(dir);
		return dir;
	}

	loadConfig(): YanhuoCoderConfig {
		const raw = readJsonFileStrict<unknown>(this.paths.configFile);
		return raw === null ? createDefaultConfig() : normalizeConfig(raw);
	}

	private writeConfig(config: YanhuoCoderConfig): void {
		ensureSecureDirectory(this.homeDir);
		writeJsonAtomic(this.paths.configFile, config, {
			mode: 0o600,
			privateConfig: true,
		});
	}

	private configTransaction<T>(operation: () => T): T {
		ensureSecureDirectory(this.homeDir);
		return withFileTransactionLock(this.paths.configFile, operation);
	}

	saveConfig(config: YanhuoCoderConfig): void {
		const normalized = normalizeConfig(config);
		this.configTransaction(() => this.writeConfig(normalized));
	}

	updateConfig(
		patch:
			| Partial<YanhuoCoderConfig>
			| ((config: YanhuoCoderConfig) => YanhuoCoderConfig | void),
	): YanhuoCoderConfig {
		return this.configTransaction(() => {
			const current = this.loadConfig();
			let next: YanhuoCoderConfig;
			if (typeof patch === "function") {
				const draft = cloneJsonLike(current);
				next = patch(draft) ?? draft;
			} else {
				next = mergePlainRecords(
					current as unknown as Record<string, unknown>,
					patch as Record<string, unknown>,
				) as unknown as YanhuoCoderConfig;
			}
			const normalized = normalizeConfig(next);
			this.writeConfig(normalized);
			return normalized;
		});
	}

	private parseEnvProvidersState(
		inlineEnvName: string,
		pathEnvName: string,
		defaultSource: ProviderConfig["source"],
	): ProvidersState | null {
		let parsed: unknown;
		let found = false;
		const inline = this.env[inlineEnvName]?.trim();
		if (inline) {
			found = true;
			try {
				parsed = JSON.parse(inline);
			} catch {
				parsed = undefined;
			}
		}
		if (!found || parsed === undefined) {
			const filePath = this.env[pathEnvName]?.trim();
			if (filePath) {
				found = true;
				parsed = readJsonFile<unknown>(filePath) ?? undefined;
			}
		}
		if (!found) return null;
		return normalizeProvidersStateLike(parsed, {
			defaultSource,
			allowEmpty: true,
			fallbackActiveProvider: true,
		});
	}

	/**
	 * Provider state precedence:
	 * product-native injection, model-proxy ticket injection, product config,
	 * then an explicit empty state. Legacy/ZCode imports are considered only
	 * when no product config exists, and are never used to conceal a missing,
	 * malformed, or unreadable authoritative config.
	 */
	loadProvidersState(): ProvidersState {
		// Read authoritatively before any fallback. A bad config must stay in place
		// and surface its error rather than silently activating unrelated old keys.
		const rawConfig = readJsonFileStrict<unknown>(this.paths.configFile);

		this.lastLegacyProviderPath = null;
		const injected = this.parseEnvProvidersState(
			YANHUO_CODER_PROVIDERS_ENV,
			YANHUO_CODER_PROVIDERS_PATH_ENV,
			"env",
		);
		if (injected) return injected;

		const proxy = this.parseEnvProvidersState(
			MODEL_PROXY_PROVIDERS_ENV,
			MODEL_PROXY_PROVIDERS_PATH_ENV,
			"model-proxy",
		);
		if (proxy) return proxy;

		if (rawConfig !== null) {
			if (isRecord(rawConfig) && Array.isArray(rawConfig.providers)) {
				const configured = normalizeProvidersStateLike(rawConfig, {
					defaultSource: "config",
					allowEmpty: true,
				});
				if (configured) return configured;
			}
			return emptyProvidersState();
		}

		const legacyProviders = loadLegacyProvidersState();
		if (legacyProviders) {
			this.lastLegacyProviderPath = path.join(resolveLegacyHomeDir(), "providers.json");
			return legacyProviders;
		}

		const legacyLlm = loadLegacyLlmState();
		if (legacyLlm) {
			this.lastLegacyProviderPath = path.join(resolveLegacyHomeDir(), "llm.json");
			return legacyLlm;
		}

		const zcode = zcodeProvidersState();
		if (zcode) {
			this.lastLegacyProviderPath = path.join(path.dirname(resolveLegacyHomeDir()), ".zcode", "v2");
			return zcode;
		}

		return emptyProvidersState();
	}

	saveProvidersState(state: ProvidersState): ProvidersState {
		const normalized = normalizeProvidersStateLike(state, {
			defaultSource: "config",
			allowEmpty: true,
		});
		if (!normalized) throw new Error("Invalid providers state");
		return this.configTransaction(() => {
			const config = this.loadConfig();
			const next: YanhuoCoderConfig = {
				...config,
				version: CONFIG_VERSION,
				active: normalized.active,
				providers: normalized.providers,
			};
			this.writeConfig(next);
			return normalized;
		});
	}

	publicProvidersState(state: ProvidersState = this.loadProvidersState()): PublicProvidersState {
		return {
			version: state.version,
			active: { ...state.active },
			providers: state.providers.map(publicProviderConfig),
		};
	}

	setActiveSelection(selection: Partial<ActiveSelection>): ProvidersState {
		const next = this.updateConfig((config) => {
			const providerId = selection.providerId?.trim() || config.active.providerId;
			if (!providerId) throw new Error("Cannot select a model before selecting a provider");
			const provider = config.providers.find((item) => item.id === providerId);
			if (!provider) throw new Error(`Provider not found: ${providerId}`);

			const changingProvider = providerId !== config.active.providerId;
			const explicitModel = selection.model?.trim();
			const model =
				explicitModel ||
				(changingProvider ? "" : config.active.model) ||
				provider.defaultModel ||
				provider.models[0]?.id ||
				"";
			if (!model) throw new Error(`No model is available for provider: ${providerId}`);

			let meta = provider.models.find((item) => item.id === model);
			if (!meta) {
				meta = { id: model, supportsReasoning: true };
				provider.models.push(meta);
			}
			const allowedEfforts = effortsForModel(meta);
			const reasoningEffort = clampEffortForModel(
				selection.reasoningEffort ?? config.active.reasoningEffort,
				allowedEfforts,
			);
			config.providers = config.providers.map((item) => (item.id === provider.id ? provider : item));
			config.active = { providerId, model, reasoningEffort };
			return config;
		});
		return { version: next.version, active: next.active, providers: next.providers };
	}

	upsertProvider(input: ProviderUpsertInput): { state: ProvidersState; provider: ProviderConfig } {
		if (!input.name?.trim()) throw new Error("Provider name is required");
		if (!input.baseUrl?.trim()) throw new Error("Provider baseUrl is required");
		const id = input.id?.trim() || `prov-${crypto.randomUUID().slice(0, 8)}`;
		let candidate: ProviderConfig | undefined;
		const next = this.updateConfig((config) => {
			const existingIndex = config.providers.findIndex((provider) => provider.id === id);
			const existing = existingIndex >= 0 ? config.providers[existingIndex] : undefined;
			const models = input.models !== undefined
				? input.models
					.map(normalizeModelMeta)
					.filter((model): model is ModelMeta => model !== null)
				: (existing?.models ?? []);
			const defaultModel = input.defaultModel?.trim() || existing?.defaultModel || models[0]?.id || "";
			if (defaultModel && !models.some((model) => model.id === defaultModel)) {
				models.unshift({ id: defaultModel, supportsReasoning: true });
			}

			let apiKey: string | undefined;
			if (input.apiKey === null) apiKey = undefined;
			else if (typeof input.apiKey === "string" && input.apiKey.trim()) apiKey = input.apiKey.trim();
			else apiKey = existing?.apiKey;

			candidate = normalizeProviderConfig(
				{
					...input,
					id,
					name: input.name.trim(),
					baseUrl: trimSlashes(input.baseUrl),
					enabled: input.enabled ?? existing?.enabled ?? true,
					isLocal: input.isLocal ?? existing?.isLocal ?? false,
					...(apiKey !== undefined ? { apiKey } : {}),
					...(defaultModel ? { defaultModel } : {}),
					models,
					source: input.source ?? existing?.source ?? "manual",
				},
				"manual",
			) ?? undefined;
			if (!candidate) throw new Error("Invalid provider configuration");
			if (existingIndex >= 0) config.providers[existingIndex] = candidate;
			else config.providers.push(candidate);
			if (!config.active.providerId) {
				config.active = {
					providerId: candidate.id,
					model: candidate.defaultModel || candidate.models[0]?.id || "",
					reasoningEffort: config.active.reasoningEffort,
				};
			}
			return config;
		});
		if (!candidate) throw new Error("Invalid provider configuration");
		return { state: { version: next.version, active: next.active, providers: next.providers }, provider: candidate };
	}

	removeProvider(providerId: string): ProvidersState {
		const next = this.updateConfig((config) => {
			config.providers = config.providers.filter((provider) => provider.id !== providerId);
			if (config.active.providerId === providerId) {
				config.active = { providerId: "", model: "", reasoningEffort: config.active.reasoningEffort };
			}
			return config;
		});
		return { version: next.version, active: next.active, providers: next.providers };
	}

	addMcpServer(name: string, server: McpServerConfig): YanhuoCoderConfig;
	addMcpServer(server: McpServerConfig & { name: string }): YanhuoCoderConfig;
	addMcpServer(
		nameOrServer: string | (McpServerConfig & { name: string }),
		maybeServer?: McpServerConfig,
	): YanhuoCoderConfig {
		const name = typeof nameOrServer === "string" ? nameOrServer.trim() : nameOrServer.name.trim();
		const server = typeof nameOrServer === "string" ? maybeServer : nameOrServer;
		if (!name) throw new Error("MCP server name is required");
		if (!server) throw new Error("MCP server configuration is required");
		return this.updateConfig((config) => {
			const { name: _name, ...serverConfig } = server as McpServerConfig & { name?: string };
			config.mcpServers[name] = cloneJsonLike(serverConfig);
			return config;
		});
	}

	removeMcpServer(name: string): YanhuoCoderConfig {
		return this.updateConfig((config) => {
			delete config.mcpServers[name];
			return config;
		});
	}

	trustProject(projectPath: string): YanhuoCoderConfig {
		const canonical = canonicalProjectPath(projectPath);
		return this.updateConfig((config) => {
			if (!config.trustedProjects.some((trusted) => pathsEqual(trusted, canonical))) {
				config.trustedProjects.push(canonical);
			}
			return config;
		});
	}

	untrustProject(projectPath: string): YanhuoCoderConfig {
		const canonical = canonicalProjectPath(projectPath);
		return this.updateConfig((config) => {
			config.trustedProjects = config.trustedProjects.filter(
				(trusted) => !pathsEqual(trusted, canonical),
			);
			return config;
		});
	}

	isProjectTrusted(projectPath: string): boolean {
		const canonical = canonicalProjectPath(projectPath);
		return this.loadConfig().trustedProjects.some((trustedPath) => {
			const trusted = canonicalProjectPath(trustedPath);
			return pathsEqual(trusted, canonical) || pathWithin(trusted, canonical);
		});
	}

	sessionFilePath(sessionId: string): string {
		return path.join(this.paths.sessionsDir, `${safeFileComponent(sessionId)}.json`);
	}

	logFilePath(name = "yanhuo-coder.log"): string {
		return path.join(this.paths.logsDir, safeFileComponent(name));
	}

	cacheFilePath(name: string): string {
		return path.join(this.paths.cacheDir, safeFileComponent(name));
	}

	globalMemoryFilePath(): string {
		const memory = this.loadConfig().memory;
		if (memory.globalFile) {
			return path.isAbsolute(memory.globalFile)
				? memory.globalFile
				: path.join(this.paths.memoryDir, memory.globalFile);
		}
		return path.join(this.paths.memoryDir, "MEMORY.md");
	}

	memoryFilePath(projectPath?: string): string {
		const memory = this.loadConfig().memory;
		if (!projectPath || !memory.projectFiles) return this.globalMemoryFilePath();
		const canonical = canonicalProjectPath(projectPath);
		const hashKey = process.platform === "win32" ? canonical.toLowerCase() : canonical;
		const hash = crypto.createHash("sha256").update(hashKey).digest("hex").slice(0, 24);
		return path.join(this.paths.memoryDir, "projects", `${hash}.md`);
	}

	ensureMemoryFile(projectPath?: string): string {
		const file = this.memoryFilePath(projectPath);
		ensureSecureDirectory(path.dirname(file));
		if (!fs.existsSync(file)) writeFileAtomic(file, "", { mode: 0o600 });
		else ensureSecureFilePermissions(file, 0o600);
		return file;
	}
}

export function createConfigManager(homeDirOrOptions?: string | ConfigManagerOptions): ConfigManager {
	return new ConfigManager(homeDirOrOptions);
}

export function legacyHomeDir(): string {
	return resolveLegacyHomeDir();
}
