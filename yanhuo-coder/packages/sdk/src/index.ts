import {
	createAgentRuntime,
	type AgentRuntime,
	type AgentRuntimeOptions,
	type RuntimeSessionInput,
} from "../../runtime/src/index";
import {
	YANHUO_PACKAGE_NAME,
	YANHUO_VERSION,
	type AgentEvent,
	type EventListener,
	type PermissionMode,
	type ReasoningEffort,
	type SessionRecord,
	type TurnResult,
} from "../../shared/src/index";

export const SDK_VERSION = YANHUO_VERSION;
export const SDK_METADATA = {
	name: YANHUO_PACKAGE_NAME,
	version: YANHUO_VERSION,
} as const;

export interface YanhuoCoderClientOptions extends AgentRuntimeOptions {}

export interface CreateSessionOptions extends RuntimeSessionInput {}

export class YanhuoCoderClient {
	readonly runtime: AgentRuntime;

	constructor(options: YanhuoCoderClientOptions = {}) {
		this.runtime = createAgentRuntime(options);
	}

	onEvent(listener: EventListener): () => void {
		return this.runtime.core.onEvent(listener);
	}

	createSession(options: CreateSessionOptions = {}): SessionRecord {
		return this.runtime.createSession(options);
	}

	loadSession(sessionId: string, options: { cwd?: string } = {}): SessionRecord | null {
		return this.runtime.core.loadSession(sessionId, options);
	}

	listSessions(cwd?: string) {
		return this.runtime.core.listSessions(cwd);
	}

	forkSession(sessionId: string, options: { cwd?: string; upToSeq?: number } = {}): SessionRecord {
		return this.runtime.core.forkSession(sessionId, options);
	}

	exportSession(sessionId: string) {
		return this.runtime.core.exportSession(sessionId);
	}

	prompt(sessionId: string, text: string, options: { signal?: AbortSignal } = {}): Promise<TurnResult> {
		return this.runtime.core.prompt(sessionId, text, options);
	}

	cancel(sessionId: string): boolean {
		return this.runtime.core.cancel(sessionId);
	}

	compact(sessionId: string): Promise<boolean> {
		return this.runtime.core.compact(sessionId);
	}

	setMode(sessionId: string, mode: PermissionMode): SessionRecord {
		return this.runtime.core.setMode(sessionId, mode);
	}

	setModel(sessionId: string, qualifiedModel: string): SessionRecord {
		return this.runtime.core.setModel(sessionId, qualifiedModel);
	}

	setEffort(sessionId: string, effort: ReasoningEffort): SessionRecord {
		return this.runtime.core.setEffort(sessionId, effort);
	}

	validateSessionIntegrity(sessionId: string) {
		return this.runtime.core.validateSessionIntegrity(sessionId);
	}

	close(): void {
		this.runtime.close();
	}

	closeAsync(): Promise<void> {
		return this.runtime.closeAsync();
	}
}

export function createYanhuoCoder(options: YanhuoCoderClientOptions = {}): YanhuoCoderClient {
	return new YanhuoCoderClient(options);
}

export type { AgentEvent, EventListener, SessionRecord, TurnResult };
