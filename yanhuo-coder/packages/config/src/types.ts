import type {
	ModelMeta,
	PermissionMode,
	ProviderConfig,
	ProviderProtocol,
	ProvidersState,
	ReasoningEffort,
} from "../../shared/src/types";

export interface ActiveSelection {
	providerId: string;
	model: string;
	reasoningEffort: ReasoningEffort;
}

export interface McpServerConfig {
	type?: "stdio" | "sse" | "http" | "streamable-http";
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	cwd?: string;
	url?: string;
	headers?: Record<string, string>;
	enabled?: boolean;
	timeoutMs?: number;
	[key: string]: unknown;
}

export interface PermissionDefaults {
	mode: PermissionMode;
	allow: string[];
	deny: string[];
	ask: string[];
	[key: string]: unknown;
}

export interface HookDefinition {
	event: string;
	command: string;
	args?: string[];
	enabled?: boolean;
	timeoutMs?: number;
	matcher?: string;
	[key: string]: unknown;
}

export interface MemorySettings {
	enabled: boolean;
	projectFiles: boolean;
	globalFile?: string;
	maxBytes?: number;
	[key: string]: unknown;
}

export interface UiSettings {
	theme: "system" | "light" | "dark";
	showReasoning: boolean;
	language?: string;
	[key: string]: unknown;
}

/**
 * Product configuration. The active/providers fields intentionally have the
 * same shape as ProvidersState so the provider registry can consume a narrow
 * copy without understanding the rest of the product configuration.
 */
export interface YanhuoCoderConfig extends ProvidersState {
	mcpServers: Record<string, McpServerConfig>;
	permissionDefaults: PermissionDefaults;
	hooks: HookDefinition[];
	memory: MemorySettings;
	trustedProjects: string[];
	ui: UiSettings;
	[key: string]: unknown;
}

export interface ProviderUpsertInput {
	id?: string;
	name: string;
	protocol: ProviderProtocol;
	baseUrl: string;
	apiKey?: string | null;
	enabled?: boolean;
	isLocal?: boolean;
	defaultModel?: string;
	models?: ModelMeta[];
	headers?: Record<string, string>;
	source?: ProviderConfig["source"];
	timeoutMs?: number;
	maxRetries?: number;
	[key: string]: unknown;
}

export interface PublicProviderConfig
	extends Omit<ProviderConfig, "apiKey" | "headers"> {
	hasKey: boolean;
	headers?: Record<string, string>;
}

export interface PublicProvidersState {
	version: number;
	active: ActiveSelection;
	providers: PublicProviderConfig[];
}

export interface ConfigPaths {
	homeDir: string;
	configFile: string;
	sessionsDir: string;
	logsDir: string;
	cacheDir: string;
	memoryDir: string;
}

export interface ConfigManagerOptions {
	homeDir?: string;
	env?: Record<string, string | undefined>;
}

export const MODEL_PROXY_PROVIDERS_ENV = "YANHUO_MODEL_PROXY_PROVIDERS";
export const MODEL_PROXY_PROVIDERS_PATH_ENV =
	"YANHUO_MODEL_PROXY_PROVIDERS_PATH";
export const YANHUO_CODER_PROVIDERS_ENV = "YANHUO_CODER_PROVIDERS";
export const YANHUO_CODER_PROVIDERS_PATH_ENV =
	"YANHUO_CODER_PROVIDERS_PATH";

export const CONFIG_VERSION = 3;
