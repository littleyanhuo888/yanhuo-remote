import path from "node:path";
import {
	createAgentRuntime,
	type AgentRuntime,
} from "../../../packages/runtime/src/index";
import {
	YANHUO_VERSION,
	errorMessage,
	resolveHomeDir,
	type PermissionMode,
	type ReasoningEffort,
	type SessionRecord,
} from "../../../packages/shared/src/index";
import { connectOrStartDaemon, createDaemonAcpRuntimeAdapter } from "./daemonRuntime";
import { AcpServer, type AcpModelGroup, type AcpRuntimeAdapter } from "./server";

export interface AcpStdioOptions {
	homeDir?: string;
	cwd?: string;
	agentVersion?: string;
	model?: string;
	providerId?: string;
	effort?: ReasoningEffort;
	permissionMode?: PermissionMode;
	maxSteps?: number;
	maxTotalTokens?: number;
}

function positiveIntFromEnv(name: string): number | undefined {
	const raw = process.env[name]?.trim();
	if (!raw) return undefined;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : undefined;
}

function modelGroups(runtime: AgentRuntime): AcpModelGroup[] {
	const groups = new Map<string, AcpModelGroup>();
	for (const option of runtime.modelOptions()) {
		let group = groups.get(option.providerId);
		if (!group) {
			group = { name: option.providerName, options: [] };
			groups.set(option.providerId, group);
		}
		const details: string[] = [];
		if (option.contextWindow) details.push(`${Math.round(option.contextWindow / 1000)}k context`);
		if (option.maxOutputTokens) details.push(`${option.maxOutputTokens} max output`);
		group.options.push({
			value: option.qualified,
			name: option.label,
			...(details.length ? { description: details.join(", ") } : {}),
		});
	}
	return [...groups.values()];
}

function effortsForSession(runtime: AgentRuntime, session: SessionRecord): ReasoningEffort[] {
	try {
		return runtime.providerRegistry().resolveModel(session.model).efforts;
	} catch {
		return [];
	}
}

export function createAcpRuntimeAdapter(
	runtime: AgentRuntime,
	agentVersion = YANHUO_VERSION,
	defaultCwd?: string,
	sessionDefaults: {
		model?: string;
		providerId?: string;
		effort?: ReasoningEffort;
		permissionMode?: PermissionMode;
	} = {},
): AcpRuntimeAdapter {
	let preparePromise: Promise<void> | null = null;
	return {
		core: runtime.core,
		sessionDir: (sessionId) => runtime.store.sessionDir(sessionId),
		...(defaultCwd ? { defaultCwd } : {}),
		createSession: ({ cwd }) => runtime.createSession({
			cwd,
			...(sessionDefaults.model ? { model: sessionDefaults.model } : {}),
			...(sessionDefaults.providerId ? { providerId: sessionDefaults.providerId } : {}),
			...(sessionDefaults.effort ? { effort: sessionDefaults.effort } : {}),
			...(sessionDefaults.permissionMode ? { mode: sessionDefaults.permissionMode } : {}),
		}),
		modelOptions: () => modelGroups(runtime),
		effortsForSession: (session) => effortsForSession(runtime, session),
		prepareTools: () => {
			if (!preparePromise) {
				preparePromise = runtime.refreshMcpTools().then((discovery) => {
					for (const error of discovery.errors) process.stderr.write(`[yanhuo-acp] MCP ${error.serverName}: ${error.error}\n`);
				}).catch((error) => {
					process.stderr.write(`[yanhuo-acp] MCP discovery failed: ${errorMessage(error)}\n`);
				});
			}
			return preparePromise;
		},
		registerSessionMcpServers: (sessionId, configs) => runtime.registerSessionMcpServers(sessionId, configs),
		sessionMcpServerConfigs: (sessionId) => runtime.sessionMcpServerConfigs(sessionId),
		close: () => runtime.closeAsync(),
		protocolVersion: 2,
		agentName: "Yanhuo Coder",
		agentVersion,
	};
}

export function runAcpStdio(options: AcpStdioOptions = {}): { runtime: AgentRuntime; server: AcpServer } {
	let server: AcpServer | null = null;
	const maxSteps = options.maxSteps ?? positiveIntFromEnv("YANHUO_CODER_MAX_STEPS");
	const maxTotalTokens = options.maxTotalTokens ?? positiveIntFromEnv("YANHUO_CODER_MAX_TOTAL_TOKENS");
	const runtime = createAgentRuntime({
		...(options.homeDir ? { homeDir: options.homeDir } : {}),
		...(options.cwd ? { cwd: options.cwd } : {}),
		...(maxSteps !== undefined ? { maxSteps } : {}),
		...(maxTotalTokens !== undefined ? { maxTotalTokens } : {}),
		permissionRequest: async (session, request) => {
			if (!server) return { allowed: false, scope: "rejected" };
			return server.requestPermission(session, {
				toolName: request.toolName,
				input: request.input,
				action: request.action,
				...(request.toolCallId ? { toolCallId: request.toolCallId } : {}),
				...(request.path ? { path: request.path } : {}),
				...(request.command ? { command: request.command } : {}),
				title: request.title,
				description: request.description,
			});
		},
		askUser: async ({ session, question, schema, signal }) => {
			if (!server) throw new Error("ACP server is not ready");
			return server.askUser(session, question, schema, signal);
		},
	});
	server = new AcpServer(createAcpRuntimeAdapter(runtime, options.agentVersion ?? YANHUO_VERSION, options.cwd, {
		...(options.model ? { model: options.model } : {}),
		...(options.providerId ? { providerId: options.providerId } : {}),
		...(options.effort ? { effort: options.effort } : {}),
		...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
	}));
	server.start();
	return { runtime, server };
}

export async function runAcpStdioDaemon(options: AcpStdioOptions = {}): Promise<{ server: AcpServer; adapter: AcpRuntimeAdapter }> {
	if (options.maxSteps !== undefined || options.maxTotalTokens !== undefined) {
		throw new Error("--max-steps and --max-total-tokens are runtime-scoped and are not supported by yanhuo acp --daemon; use direct ACP mode for those limits");
	}
	let server: AcpServer | null = null;
	const homeDir = path.resolve(options.homeDir ?? resolveHomeDir());
	const cwd = path.resolve(options.cwd ?? process.cwd());
	const client = await connectOrStartDaemon({
		homeDir,
		cwd,
		clientName: "yanhuo-acp",
	});
	const adapter = createDaemonAcpRuntimeAdapter({
		homeDir,
		defaultCwd: cwd,
		agentVersion: options.agentVersion ?? YANHUO_VERSION,
		client,
		sessionDefaults: {
			...(options.model ? { model: options.model } : {}),
			...(options.providerId ? { providerId: options.providerId } : {}),
			...(options.effort ? { effort: options.effort } : {}),
			...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
		},
	});
	adapter.setPermissionHandler(async (session, request) => {
		if (!server) return { allowed: false, scope: "rejected" };
		return server.requestPermission(session, {
			toolName: request.toolName,
			input: request.input,
			action: request.action,
			...(request.toolCallId ? { toolCallId: request.toolCallId } : {}),
			...(request.path ? { path: request.path } : {}),
			...(request.command ? { command: request.command } : {}),
			title: request.title,
			description: request.description,
		});
	});
	adapter.setInputHandler(async (session, question, schema) => {
		if (!server) throw new Error("ACP server is not ready");
		return server.askUser(session, question, schema);
	});
	server = new AcpServer(adapter);
	server.start();
	return { server, adapter };
}

function parseDirectAcpArgs(argv: string[]): AcpStdioOptions {
	const options: AcpStdioOptions = {};
	for (let index = 0; index < argv.length; index++) {
		const token = argv[index]!;
		const next = () => argv[++index];
		if (token === "--home") {
			const val = next();
			if (val) options.homeDir = val;
		} else if (token === "--cwd") {
			const val = next();
			if (val) options.cwd = val;
		} else if (token === "--model") {
			const val = next();
			if (val) options.model = val;
		} else if (token === "--provider") {
			const val = next();
			if (val) options.providerId = val;
		} else if (token === "--effort") {
			const val = next();
			if (val) options.effort = val as ReasoningEffort;
		} else if (token === "--permission-mode") {
			const val = next();
			if (val) options.permissionMode = val as PermissionMode;
		} else if (token === "--max-steps") {
			const val = Number(next());
			if (Number.isFinite(val) && val >= 1) options.maxSteps = Math.floor(val);
		} else if (token === "--max-total-tokens") {
			const val = Number(next());
			if (Number.isFinite(val) && val >= 1) options.maxTotalTokens = Math.floor(val);
		}
	}
	return options;
}

if (import.meta.main) {
	runAcpStdio(parseDirectAcpArgs(process.argv.slice(2)));
}
