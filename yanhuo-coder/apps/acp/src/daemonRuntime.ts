import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConfigManager } from "../../../packages/config/src/index";
import type { PermissionDecision, PermissionRequestInput, SteeringResult } from "../../../packages/core/src/index";
import {
	DaemonClient,
	DaemonClientError,
	daemonEndpointForHome,
	ensureDaemonToken,
	probeDaemon,
} from "../../../packages/daemon/src/index";
import type { McpDiscoveryResult, McpServerConfig as McpClientServerConfig } from "../../../packages/mcp/src/index";
import { ProviderRegistry } from "../../../packages/providers/src/index";
import type { SessionSummary, StoredSessionEvent } from "../../../packages/sessions/src/index";
import {
	YANHUO_VERSION,
	errorMessage,
	nowIso,
	randomId,
	type AgentEvent,
	type PermissionMode,
	type ReasoningEffort,
	type SessionRecord,
	type TokenUsage,
	type TurnResult,
} from "../../../packages/shared/src/index";
import type { AcpModelGroup, AcpRuntimeAdapter } from "./server";

type CoreEventListener = (event: AgentEvent) => void;
type PermissionHandler = (session: SessionRecord, input: PermissionRequestInput) => Promise<PermissionDecision>;
type InputHandler = (session: SessionRecord, question: string, schema?: Record<string, unknown>) => Promise<string>;

// Far beyond any legitimate queue wait (predecessor turns can run for hours);
// exists only to surface a completely deadlocked daemon rather than hang the
// client process for the full socket lifetime. Daemon death itself propagates
// through the socket without needing this timer.
const DAEMON_PROMPT_SANITY_TIMEOUT_MS = 24 * 60 * 60 * 1000;

interface DaemonEventsResult {
	events: StoredSessionEvent[];
	latestSeq: number;
	contiguous: boolean;
}

interface DaemonStreamCursor {
	journalSeq: number;
	streamSeq: number;
	daemonInstanceId?: string;
}

interface PendingTurnWaiter {
	sessionId: string;
	turnId: string;
	resolve: (result: TurnResult) => void;
	reject: (error: Error) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" && value ? value : undefined;
}

function zeroUsage(): TokenUsage {
	return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
}

function usageFromUnknown(value: unknown): TokenUsage {
	if (!isRecord(value)) return zeroUsage();
	const inputTokens = typeof value.inputTokens === "number" && Number.isFinite(value.inputTokens) ? Math.max(0, Math.floor(value.inputTokens)) : 0;
	const outputTokens = typeof value.outputTokens === "number" && Number.isFinite(value.outputTokens) ? Math.max(0, Math.floor(value.outputTokens)) : 0;
	const totalTokens = typeof value.totalTokens === "number" && Number.isFinite(value.totalTokens)
		? Math.max(0, Math.floor(value.totalTokens))
		: inputTokens + outputTokens;
	const cachedReadTokens = typeof value.cachedReadTokens === "number" && Number.isFinite(value.cachedReadTokens) ? Math.max(0, Math.floor(value.cachedReadTokens)) : undefined;
	const cachedWriteTokens = typeof value.cachedWriteTokens === "number" && Number.isFinite(value.cachedWriteTokens) ? Math.max(0, Math.floor(value.cachedWriteTokens)) : undefined;
	return {
		inputTokens,
		outputTokens,
		totalTokens,
		...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
		...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
	};
}

function asSessionRecord(value: unknown): SessionRecord | null {
	if (!isRecord(value) || typeof value.id !== "string" || typeof value.cwd !== "string") return null;
	return value as unknown as SessionRecord;
}

function asSessionSummary(value: unknown): SessionSummary | null {
	if (!isRecord(value) || typeof value.sessionId !== "string" || typeof value.cwd !== "string") return null;
	return value as unknown as SessionSummary;
}

function terminalStopReason(kind: string, value: unknown): TurnResult["stopReason"] {
	if (kind === "turn.cancelled") return "cancelled";
	if (kind === "turn.failed") return "error";
	return value === "max_tokens" || value === "max_turn_requests" || value === "refusal" ? value : "end_turn";
}

/**
 * AgentCore-shaped facade backed by the daemon RPC transport.
 *
 * The facade deliberately does not imitate a local SessionStore. Durable reads
 * (session state and journal tails) are explicit RPCs, while live model noise is
 * taken only from transient daemon envelopes. Durable envelopes are replayed by
 * the ACP server through readEventsSince(); forwarding them here as well would
 * duplicate every journaled tool/turn event.
 */
export class DaemonAcpCoreFacade {
	private readonly listeners = new Set<CoreEventListener>();
	private readonly sessionCache = new Map<string, SessionRecord>();
	private readonly subscriptions = new Map<string, string>();
	private readonly attachPromises = new Map<string, Promise<void>>();
	private readonly turnWaiters = new Map<string, PendingTurnWaiter[]>();
	private readonly terminalTurns = new Map<string, TurnResult>();
	private readonly turnMessageIds = new Map<string, string>();
	private readonly inflightApprovals = new Set<string>();
	private readonly inflightInputs = new Set<string>();
	private permissionHandler: PermissionHandler | null = null;
	private inputHandler: InputHandler | null = null;
	private closed = false;

	constructor(readonly client: DaemonClient) {
		client.onEvent((envelope) => {
			void this.handleDaemonEvent(envelope).catch((error) => {
				process.stderr.write(`[yanhuo-acp-daemon] event handling failed: ${errorMessage(error)}\n`);
			});
		});
		client.onClose((error) => {
			const failure = error ?? new Error("daemon connection closed");
			for (const waiters of this.turnWaiters.values()) {
				for (const waiter of waiters) waiter.reject(failure);
			}
			this.turnWaiters.clear();
		});
	}

	setPermissionHandler(handler: PermissionHandler): void {
		this.permissionHandler = handler;
	}

	setInputHandler(handler: InputHandler): void {
		this.inputHandler = handler;
	}

	onEvent(listener: CoreEventListener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private emit(event: AgentEvent): void {
		for (const listener of [...this.listeners]) {
			try {
				listener(event);
			} catch {
				// ACP forwarding is isolated from the daemon protocol reader.
			}
		}
	}

	private async request(method: string, params: Record<string, unknown> = {}, timeoutMs = 30000): Promise<unknown> {
		if (this.closed) throw new DaemonClientError("daemon ACP facade is closed", "CONNECTION_CLOSED");
		return this.client.request(method, params, timeoutMs);
	}

	private async sessionEventsPage(sessionId: string, afterSeq: number, maxEvents = 128): Promise<DaemonEventsResult & { complete: boolean; nextAfterSeq: number; cursor?: DaemonStreamCursor }> {
		const result = await this.request("session/events", { sessionId, afterSeq, maxEvents });
		if (!isRecord(result) || !Array.isArray(result.events)) throw new Error("daemon returned an invalid session/events result");
		const events = result.events as StoredSessionEvent[];
		const cursorValue = isRecord(result.cursor) ? result.cursor : null;
		const cursor = cursorValue && typeof cursorValue.journalSeq === "number" && typeof cursorValue.streamSeq === "number"
			? {
				journalSeq: cursorValue.journalSeq,
				streamSeq: cursorValue.streamSeq,
				...(typeof cursorValue.daemonInstanceId === "string" ? { daemonInstanceId: cursorValue.daemonInstanceId } : {}),
			}
			: undefined;
		return {
			events,
			latestSeq: typeof result.latestSeq === "number" ? result.latestSeq : 0,
			contiguous: result.contiguous === true,
			complete: result.complete !== false,
			nextAfterSeq: typeof result.nextAfterSeq === "number" ? result.nextAfterSeq : events.length ? events[events.length - 1]!.seq : afterSeq,
			...(cursor ? { cursor } : {}),
		};
	}

	private async sessionEvents(sessionId: string, afterSeq: number): Promise<DaemonEventsResult> {
		const events: StoredSessionEvent[] = [];
		let cursor = afterSeq;
		let latestSeq = afterSeq;
		let contiguous = true;
		for (let pages = 0; pages < 10000; pages += 1) {
			const page = await this.sessionEventsPage(sessionId, cursor);
			events.push(...page.events);
			latestSeq = page.latestSeq;
			if (!page.contiguous) contiguous = false;
			if (page.complete) return { events, latestSeq, contiguous };
			if (page.nextAfterSeq <= cursor) throw new Error("daemon session/events pagination did not advance");
			cursor = page.nextAfterSeq;
		}
		throw new Error("daemon session/events pagination exceeded the safety limit");
	}

	private cacheSession(session: SessionRecord | null): SessionRecord | null {
		if (session) this.sessionCache.set(session.id, session);
		return session;
	}

	async ensureAttached(sessionId: string): Promise<void> {
		if (this.subscriptions.has(sessionId)) return;
		const existing = this.attachPromises.get(sessionId);
		if (existing) return existing;
		const attachPromise = (async () => {
			// Obtain a joint journal/live-stream cursor before subscribing. Unlike a
			// numeric afterSeq (which cannot encode the transient stream position),
			// this lets the daemon replay exactly the events that raced between the
			// cursor read and attach without replaying a long journal into a client
			// that can read durable history through session/events itself.
			const tail = await this.sessionEventsPage(sessionId, 0, 1);
			const result = await this.request("session/attach", {
				sessionId,
				...(tail.cursor ? { cursor: tail.cursor } : { afterSeq: tail.latestSeq }),
				includeLive: true,
			});
			if (!isRecord(result) || typeof result.subscriptionId !== "string") throw new Error("daemon returned an invalid session/attach result");
			this.subscriptions.set(sessionId, result.subscriptionId);
			this.cacheSession(asSessionRecord(result.session));
		})().finally(() => {
			this.attachPromises.delete(sessionId);
		});
		this.attachPromises.set(sessionId, attachPromise);
		return attachPromise;
	}

	async createSession(input: Record<string, unknown>): Promise<SessionRecord> {
		const result = await this.request("session/create", input);
		const session = asSessionRecord(isRecord(result) ? result.session : null);
		if (!session) throw new Error("daemon returned an invalid session/create result");
		this.cacheSession(session);
		await this.ensureAttached(session.id);
		return session;
	}

	async loadSession(sessionId: string, options: { cwd?: string } = {}): Promise<SessionRecord | null> {
		const params: Record<string, unknown> = { sessionId };
		if (options.cwd) params.cwd = options.cwd;
		let result: unknown;
		try {
			result = await this.request("session/get", params);
		} catch (error) {
			if (error instanceof DaemonClientError && error.code === "SESSION_NOT_FOUND") return null;
			throw error;
		}
		const session = asSessionRecord(isRecord(result) ? result.session : null);
		if (!session) return null;
		this.cacheSession(session);
		await this.ensureAttached(session.id);
		return session;
	}

	getSession(sessionId: string): SessionRecord | null {
		return this.sessionCache.get(sessionId) ?? null;
	}

	async listSessions(cwd?: string): Promise<SessionSummary[]> {
		const result = await this.request("session/list", cwd ? { cwd } : {});
		const rows = isRecord(result) && Array.isArray(result.sessions) ? result.sessions : [];
		return rows.map(asSessionSummary).filter((row): row is SessionSummary => row !== null);
	}

	async journalLastSeq(sessionId: string): Promise<number> {
		return (await this.sessionEventsPage(sessionId, 0, 1)).latestSeq;
	}

	async readEventsSince(sessionId: string, afterSeq: number): Promise<DaemonEventsResult> {
		return this.sessionEvents(sessionId, afterSeq);
	}

	async forkSession(sessionId: string, options: { cwd?: string; upToMessageId?: string } = {}): Promise<SessionRecord> {
		const params: Record<string, unknown> = { sessionId };
		if (options.cwd) params.cwd = options.cwd;
		if (options.upToMessageId) params.upToMessageId = options.upToMessageId;
		const result = await this.request("session/fork", params);
		const session = asSessionRecord(isRecord(result) ? result.session : null);
		if (!session) throw new Error("daemon returned an invalid session/fork result");
		this.cacheSession(session);
		await this.ensureAttached(session.id);
		return session;
	}

	private async updateSession(sessionId: string, patch: Record<string, unknown>): Promise<SessionRecord> {
		const result = await this.request("session/update", { sessionId, ...patch });
		const session = asSessionRecord(isRecord(result) ? result.session : null);
		if (!session) throw new Error("daemon returned an invalid session/update result");
		this.cacheSession(session);
		return session;
	}

	async setMode(sessionId: string, mode: PermissionMode): Promise<SessionRecord> {
		return this.updateSession(sessionId, { mode });
	}

	async setModel(sessionId: string, model: string): Promise<SessionRecord> {
		return this.updateSession(sessionId, { model });
	}

	async setEffort(sessionId: string, effort: ReasoningEffort): Promise<SessionRecord> {
		return this.updateSession(sessionId, { effort });
	}

	async steer(sessionId: string, text: string, options: { expectedTurnId?: string; queueWhenIdle?: boolean } = {}): Promise<SteeringResult> {
		try {
			const result = await this.request("session/steer", {
				sessionId,
				text,
				...(options.expectedTurnId ? { expectedTurnId: options.expectedTurnId } : {}),
				...(options.queueWhenIdle !== undefined ? { queueWhenIdle: options.queueWhenIdle } : {}),
			});
			if (!isRecord(result) || typeof result.injectionId !== "string") throw new Error("daemon returned an invalid session/steer result");
			const activeTurnId = optionalString(result.activeTurnId);
			return {
				status: typeof result.status === "string" ? result.status as SteeringResult["status"] : "queued",
				injectionId: result.injectionId,
				...(activeTurnId ? { activeTurnId } : {}),
				queueLength: typeof result.queueLength === "number" ? result.queueLength : 0,
			};
		} catch (error) {
			if (error instanceof DaemonClientError && error.code === "STALE_TURN") {
				return { status: "stale_turn", injectionId: "", queueLength: 0 };
			}
			throw error;
		}
	}

	async prompt(sessionId: string, text: string, options: { signal?: AbortSignal; idempotencyKey?: string; contentParts?: unknown } = {}): Promise<TurnResult> {
		await this.ensureAttached(sessionId);
		// Idempotency keys are mandatory for daemon-mode prompts, not optional:
		// session/prompt blocks server-side until the turn starts, so any retry of
		// this logical prompt (transport re-issue, caller retry after a facade
		// restart, daemon resubmission) must dedupe against the first acceptance
		// rather than double-execute side effects. The generated key is random per
		// facade prompt invocation — one per user intent — and stable for every
		// re-attempt made to fulfil this invocation, because it is minted once here
		// rather than inside any retry loop. A caller-supplied key always wins.
		const idempotencyKey = options.idempotencyKey?.trim() ? options.idempotencyKey : `acp-${process.pid}-${randomId("ik", 10)}`;
		const params: Record<string, unknown> = {
			sessionId,
			text,
			clientId: `acp-${process.pid}`,
			idempotencyKey,
			...(Array.isArray(options.contentParts) ? { contentParts: options.contentParts } : {}),
		};
		// session/prompt is unbounded by design: the daemon answers only once the
		// turn has durably started, which may be after an arbitrary long-running
		// predecessor turn drains the session queue. ANY fixed operational timeout
		// here is a false failure — the turn keeps executing daemon-side while the
		// caller is told it failed, and a blind retry duplicates side effects even
		// though each invocation mints a fresh key. Daemon death does not need a
		// timeout: the socket closing rejects this pending request naturally. The
		// only residual purpose of a cap is detecting a completely deadlocked
		// daemon, so it is set far beyond any legitimate queue wait instead of at
		// an operational timescale.
		const started = await this.request("session/prompt", params, DAEMON_PROMPT_SANITY_TIMEOUT_MS);
		if (!isRecord(started) || typeof started.turnId !== "string") throw new Error("daemon returned an invalid session/prompt result");
		if (started.deduplicated === true) {
			// A deduplicated turn may have completed before this client ever attached
			// (the canonical idempotency retry after a restart). Its terminal event
			// will never be broadcast live again, so resolve it from the durable
			// journal instead of waiting forever. When the original turn is still
			// running, attaching to its live completion is the same logical dedupe:
			// either way this invocation did not start a new execution, and the
			// additive deduplicated/turnId markers let the ACP insertion path retire
			// the retry's echo bookkeeping instead of corrupting the next turn.
			const terminal = await this.terminalTurnFromJournal(sessionId, started.turnId);
			if (terminal) return { ...terminal, deduplicated: true, turnId: started.turnId } as TurnResult;
			const waited = await this.waitForTurn(sessionId, started.turnId, options.signal);
			return { ...waited, deduplicated: true, turnId: started.turnId } as TurnResult;
		}
		return this.waitForTurn(sessionId, started.turnId, options.signal);
	}

	private async terminalTurnFromJournal(sessionId: string, turnId: string): Promise<TurnResult | null> {
		// Reconstruct the terminal outcome from durable journal content rather than
		// fabricating it: the text and messageId of a dedup-resolved turn must be
		// the real ones, because clients use messageId as an AIR fork/rewind point
		// and a fabricated id would point at a message that does not exist.
		let insideTurn = false;
		let text = "";
		let messageId: string | undefined;
		let afterSeq = 0;
		for (let pages = 0; pages < 10000; pages += 1) {
			const page = await this.sessionEventsPage(sessionId, afterSeq, 1024);
			for (const event of page.events) {
				const data = isRecord(event.data) ? event.data : {};
				if (event.kind === "turn.started" && optionalString(data.turnId) === turnId) {
					insideTurn = true;
					continue;
				}
				if (!insideTurn) continue;
				if (event.kind === "state" && data.status === "interrupted") {
					// Crash recovery closes orphaned turns with a session-level
					// interrupted marker rather than a turn.completed event. Without
					// this branch a dedupe retry of such a turn would fall through to
					// waitForTurn and hang forever, because the dead turn can never
					// produce a terminal event. The durable idempotency contract is
					// the loud non-execution answer instead: the key stays consumed
					// and the caller learns that side effects are unknowable.
					return {
						stopReason: "error",
						text,
						usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
						messageId: messageId ?? randomId("msg", 6),
						error: `idempotency key is already consumed by turn ${turnId}, which was interrupted before completion; its side effects are unknowable, so it was not re-executed — retry with a new idempotency key if a fresh run is intended`,
					};
				}
				if (event.kind === "message.assistant") {
					const message = isRecord(data.message) ? data.message : {};
					const storedId = isRecord(message.metadata) && typeof message.metadata.messageId === "string" && message.metadata.messageId
						? message.metadata.messageId
						: undefined;
					if (storedId) messageId = storedId;
					if (typeof message.content === "string" && message.content) text = message.content;
					continue;
				}
				if (event.kind !== "turn.completed") continue;
				if (optionalString(data.turnId) !== turnId) continue;
				const error = optionalString(data.error);
				const stopReason = typeof data.stopReason === "string" ? data.stopReason : "end_turn";
				return {
					stopReason: stopReason as TurnResult["stopReason"],
					text,
					usage: usageFromUnknown(data.usage),
					messageId: messageId ?? randomId("msg", 6),
					...(error ? { error } : {}),
				};
			}
			if (page.complete) return null;
			if (page.nextAfterSeq <= afterSeq) return null;
			afterSeq = page.nextAfterSeq;
		}
		return null;
	}

	private waitForTurn(sessionId: string, turnId: string, signal?: AbortSignal): Promise<TurnResult> {
		const terminal = this.terminalTurns.get(turnId);
		if (terminal) {
			this.terminalTurns.delete(turnId);
			return Promise.resolve(terminal);
		}
		return new Promise<TurnResult>((resolve, reject) => {
			const waiter: PendingTurnWaiter = { sessionId, turnId, resolve, reject };
			const waiters = this.turnWaiters.get(turnId) ?? [];
			waiters.push(waiter);
			this.turnWaiters.set(turnId, waiters);
			if (signal) {
				if (signal.aborted) {
					void this.cancel(sessionId).catch(() => undefined);
				} else {
					signal.addEventListener("abort", () => {
						void this.cancel(sessionId).catch(() => undefined);
					}, { once: true });
				}
			}
		});
	}

	private finishTurn(sessionId: string, turnId: string, result: TurnResult): void {
		const waiters = this.turnWaiters.get(turnId) ?? [];
		this.turnWaiters.delete(turnId);
		for (const waiter of waiters) waiter.resolve(result);
		if (!waiters.length) {
			this.terminalTurns.set(turnId, result);
			while (this.terminalTurns.size > 256) {
				const oldest = this.terminalTurns.keys().next().value as string | undefined;
				if (oldest === undefined) break;
				this.terminalTurns.delete(oldest);
			}
		}
		this.turnMessageIds.delete(turnId);
		void sessionId;
	}

	async cancel(sessionId: string): Promise<boolean> {
		try {
			const result = await this.request("session/cancel", { sessionId }, 10000);
			return !isRecord(result) || result.cancelled !== false;
		} catch {
			return false;
		}
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		for (const waiters of this.turnWaiters.values()) {
			for (const waiter of waiters) waiter.reject(new Error("daemon ACP facade closed"));
		}
		this.turnWaiters.clear();
		this.client.close();
	}

	async closeAsync(): Promise<void> {
		this.close();
	}

	async registerSessionMcpServers(sessionId: string, configs: McpClientServerConfig[]): Promise<McpDiscoveryResult> {
		const result = await this.request("session/mcp/register", { sessionId, configs }, 120000);
		if (isRecord(result) && isRecord(result.discovery)) return result.discovery as unknown as McpDiscoveryResult;
		throw new Error("daemon returned an invalid session/mcp/register result");
	}

	async sessionMcpServerConfigs(sessionId: string): Promise<McpClientServerConfig[]> {
		const result = await this.request("session/mcp/list", { sessionId });
		return isRecord(result) && Array.isArray(result.configs) ? result.configs as McpClientServerConfig[] : [];
	}

	private async handleDaemonEvent(envelope: Record<string, unknown>): Promise<void> {
		const sessionId = optionalString(envelope.sessionId);
		const kind = optionalString(envelope.kind);
		if (!sessionId || !kind) return;
		const data = isRecord(envelope.data) ? envelope.data : {};
		if (kind === "approval.requested") {
			await this.handleApprovalRequest(sessionId, data);
			return;
		}
		if (kind === "input.requested") {
			await this.handleInputRequest(sessionId, data);
			return;
		}
		if (envelope.transient !== true) return;

		if (kind === "session.updated") {
			const cached = this.sessionCache.get(sessionId);
			if (cached) {
				if (typeof data.mode === "string") cached.mode = data.mode as PermissionMode;
				if (typeof data.model === "string") cached.model = data.model;
				if (typeof data.effort === "string") cached.effort = data.effort as ReasoningEffort;
				if (typeof data.title === "string") cached.title = data.title;
			}
		}

		const turnId = optionalString(data.turnId);
		if (kind === "message.completed" && turnId && optionalString(data.messageId)) {
			this.turnMessageIds.set(turnId, optionalString(data.messageId)!);
		}
		if ((kind === "turn.completed" || kind === "turn.cancelled" || kind === "turn.failed") && turnId) {
			const error = optionalString(data.error);
			const result: TurnResult = {
				stopReason: terminalStopReason(kind, data.stopReason),
				text: typeof data.text === "string" ? data.text : "",
				usage: usageFromUnknown(data.usage),
				messageId: this.turnMessageIds.get(turnId) ?? randomId("msg", 6),
				...(error ? { error } : {}),
			};
			this.finishTurn(sessionId, turnId, result);
		}

		const event = {
			type: kind,
			sessionId,
			at: optionalString(envelope.at) ?? nowIso(),
			...data,
		} as unknown as AgentEvent;
		this.emit(event);
	}

	private async handleApprovalRequest(sessionId: string, data: Record<string, unknown>): Promise<void> {
		const requestId = optionalString(data.requestId);
		if (!requestId || this.inflightApprovals.has(requestId)) return;
		this.inflightApprovals.add(requestId);
		try {
			if (!this.permissionHandler) {
				process.stderr.write(`[yanhuo-acp-daemon] approval ${requestId} cannot be bridged before the ACP permission handler is ready\n`);
				return;
			}
			const session = this.sessionCache.get(sessionId) ?? asSessionRecord(data.session) ?? null;
			if (!session) {
				process.stderr.write(`[yanhuo-acp-daemon] approval ${requestId} cannot be bridged without cached session ${sessionId}\n`);
				return;
			}
			const request = isRecord(data.request) ? data.request : {};
			const toolCallId = optionalString(request.toolCallId);
			const requestPath = optionalString(request.path);
			const command = optionalString(request.command);
			const input: PermissionRequestInput = {
				toolName: typeof request.toolName === "string" ? request.toolName : "unknown_tool",
				input: isRecord(request.input) ? request.input : {},
				action: typeof request.action === "string" ? request.action : "unknown",
				...(toolCallId ? { toolCallId } : {}),
				...(requestPath ? { path: requestPath } : {}),
				...(command ? { command } : {}),
				title: typeof request.title === "string" ? request.title : "Permission requested",
				description: typeof request.description === "string" ? request.description : "The agent requested permission.",
			};
			const decision = await this.permissionHandler(session, input);
			await this.request("approval/respond", {
				requestId,
				decision: {
					allowed: decision.allowed,
					scope: decision.scope,
					...(decision.reason ? { reason: decision.reason } : {}),
				},
			}, 10000);
		} catch (error) {
			process.stderr.write(`[yanhuo-acp-daemon] approval ${requestId} response failed: ${errorMessage(error)}\n`);
		} finally {
			this.inflightApprovals.delete(requestId);
		}
	}

	/**
	 * Bridge a daemon input.requested control event to this ACP client's user and
	 * answer it through input/respond, mirroring the approval bridge. Contract
	 * notes:
	 * - Events are deduped by requestId: the daemon replays still-pending control
	 *   events on every attach, so the same request can arrive more than once.
	 * - Sessions this client has no record of are ignored: the question belongs to
	 *   a session another client drives, and that client will answer it.
	 * - Concurrent answers from several attached clients are safe because the
	 *   daemon resolves input requests with first-writer-wins CAS semantics; an
	 *   "already_resolved" response is a normal outcome, not an error.
	 * - If this client disconnects mid-question the elicitation simply never
	 *   resolves here; the daemon times the request out fail-closed.
	 * - The handler is optional wiring: when no input handler is registered (or
	 *   the daemon never fans out input events) nothing crashes — the request just
	 *   expires daemon-side as if no client were attached.
	 */
	private async handleInputRequest(sessionId: string, data: Record<string, unknown>): Promise<void> {
		const requestId = optionalString(data.requestId);
		if (!requestId || this.inflightInputs.has(requestId)) return;
		this.inflightInputs.add(requestId);
		try {
			const session = this.sessionCache.get(sessionId) ?? asSessionRecord(data.session) ?? null;
			if (!session) {
				process.stderr.write(`[yanhuo-acp-daemon] input ${requestId} ignored: session ${sessionId} is not driven by this client\n`);
				return;
			}
			if (!this.inputHandler) {
				process.stderr.write(`[yanhuo-acp-daemon] input ${requestId} cannot be bridged before the ACP input handler is ready\n`);
				return;
			}
			const question = typeof data.question === "string" ? data.question : "";
			if (!question.trim()) {
				process.stderr.write(`[yanhuo-acp-daemon] input ${requestId} ignored: empty question\n`);
				return;
			}
			const schema = isRecord(data.schema) ? data.schema : undefined;
			const answer = await this.inputHandler(session, question, schema);
			await this.request("input/respond", { requestId, answer }, 10000);
		} catch (error) {
			process.stderr.write(`[yanhuo-acp-daemon] input ${requestId} response failed: ${errorMessage(error)}\n`);
		} finally {
			this.inflightInputs.delete(requestId);
		}
	}
}

export interface DaemonAcpRuntimeAdapter extends AcpRuntimeAdapter {
	facade: DaemonAcpCoreFacade;
	daemonClient: DaemonClient;
	setPermissionHandler(handler: PermissionHandler): void;
	setInputHandler(handler: InputHandler): void;
}

function modelGroups(registry: ProviderRegistry): AcpModelGroup[] {
	const groups = new Map<string, AcpModelGroup>();
	for (const option of registry.modelOptions()) {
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

export interface DaemonAcpAdapterOptions {
	homeDir?: string;
	defaultCwd?: string;
	agentVersion?: string;
	client: DaemonClient;
	sessionDefaults?: {
		model?: string;
		providerId?: string;
		effort?: ReasoningEffort;
		permissionMode?: PermissionMode;
	};
}

export function createDaemonAcpRuntimeAdapter(options: DaemonAcpAdapterOptions): DaemonAcpRuntimeAdapter {
	const facade = new DaemonAcpCoreFacade(options.client);
	const configManager = new ConfigManager({ ...(options.homeDir ? { homeDir: options.homeDir } : {}) });
	const providerState = configManager.loadProvidersState();
	const registry = new ProviderRegistry(providerState);
	const groups = modelGroups(registry);
	const defaults = options.sessionDefaults ?? {};
	const adapter: DaemonAcpRuntimeAdapter = {
		core: facade,
		sessionDir: (sessionId) => path.join(configManager.paths.sessionsDir, sessionId),
		...(options.defaultCwd ? { defaultCwd: options.defaultCwd } : {}),
		createSession: ({ cwd }) => facade.createSession({
			cwd,
			...(defaults.model ? { model: defaults.model } : {}),
			...(defaults.providerId ? { providerId: defaults.providerId } : {}),
			...(defaults.effort ? { effort: defaults.effort } : {}),
			...(defaults.permissionMode ? { mode: defaults.permissionMode } : {}),
		}),
		modelOptions: () => groups,
		effortsForSession: (session) => {
			try {
				return registry.resolveModel(session.model).efforts;
			} catch {
				return [];
			}
		},
		prepareTools: () => Promise.resolve(),
		registerSessionMcpServers: (sessionId, configs) => facade.registerSessionMcpServers(sessionId, configs),
		sessionMcpServerConfigs: (sessionId) => facade.sessionMcpServerConfigs(sessionId),
		close: () => facade.closeAsync(),
		protocolVersion: 2,
		agentName: "Yanhuo Coder",
		agentVersion: options.agentVersion ?? YANHUO_VERSION,
		daemonBacked: true,
		facade,
		daemonClient: options.client,
		setPermissionHandler: (handler) => facade.setPermissionHandler(handler),
		setInputHandler: (handler) => facade.setInputHandler(handler),
	};
	return adapter;
}

function selfCommandPrefix(): string[] {
	const executable = path.basename(process.execPath).toLowerCase();
	if (/^yanhuo(?:\.exe)?$/.test(executable)) return [];
	const script = process.argv[1];
	if (!script) return [];
	if (/[\\/](?:~BUN|\$bunfs)[\\/]/i.test(script)) return [];
	return [path.resolve(script)];
}

function daemonSpawnPrefix(): string[] {
	// Source-tree test/development execution may enter through bun or a test
	// runner rather than the CLI script. Prefer the real CLI entry when it exists;
	// bundled/compiled execution falls back to the current executable/argv shape.
	const sourceCli = path.resolve(import.meta.dirname, "..", "..", "cli", "src", "main.ts");
	if (fs.existsSync(sourceCli) && !/^yanhuo(?:\.exe)?$/i.test(path.basename(process.execPath))) return [sourceCli];
	return selfCommandPrefix();
}

function spawnDaemonProcess(homeDir: string, cwd: string): number {
	const args = [
		...daemonSpawnPrefix(),
		"--home", homeDir,
		"--cwd", cwd,
		"daemon", "start", "--foreground",
	];
	const child = spawn(process.execPath, args, {
		detached: true,
		stdio: "ignore",
		// The daemon receives the workspace explicitly through --cwd. Do not also
		// use it as the process cwd: on Windows a long-lived daemon would otherwise
		// pin the user's workspace directory and prevent later moves/deletes.
		cwd: os.tmpdir(),
		env: { ...process.env, YANHUO_CODER_HOME: homeDir },
		windowsHide: true,
	});
	child.unref();
	if (!child.pid) throw new Error("failed to spawn yanhuo daemon");
	return child.pid;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface ConnectOrStartDaemonOptions {
	homeDir: string;
	cwd: string;
	clientName?: string;
	startTimeoutMs?: number;
}

export async function connectOrStartDaemon(options: ConnectOrStartDaemonOptions): Promise<DaemonClient> {
	const homeDir = path.resolve(options.homeDir);
	const cwd = path.resolve(options.cwd);
	const endpoint = daemonEndpointForHome(homeDir);
	const token = ensureDaemonToken(homeDir);
	const clientName = options.clientName ?? "yanhuo-acp";
	try {
		return await DaemonClient.connect({ endpoint, token, clientName, timeoutMs: 1000 });
	} catch {
		// The daemon is optional infrastructure for this command; start it lazily.
	}
	spawnDaemonProcess(homeDir, cwd);
	const deadline = Date.now() + Math.max(1000, options.startTimeoutMs ?? 8000);
	let lastError: unknown = null;
	while (Date.now() < deadline) {
		if (await probeDaemon(endpoint, token, 650)) {
			try {
				return await DaemonClient.connect({ endpoint, token, clientName, timeoutMs: 1000 });
			} catch (error) {
				lastError = error;
			}
		}
		await sleep(120);
	}
	throw new Error(`timed out waiting for yanhuo daemon to start${lastError ? `: ${errorMessage(lastError)}` : ""}`);
}
