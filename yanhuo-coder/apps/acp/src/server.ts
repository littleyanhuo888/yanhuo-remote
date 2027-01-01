import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import {
  YANHUO_VERSION,
  clampEffortForModel,
  errorMessage,
  nowIso,
  randomId,
  realpathSafe,
  safeJsonParse,
  truncate,
  type AgentEvent,
  type ConversationMessage,
  type PermissionMode,
  type ReasoningEffort,
  type SessionRecord,
  type UserContentPart,
  userContentText,
} from "../../../packages/shared/src/index";
import { parseAcpPromptContent, PromptImageError } from "./promptImages";
import type { AgentCore, PermissionDecision, PermissionRequestInput } from "../../../packages/core/src/index";
import { estimateMessageTokens } from "../../../packages/context/src/index";
import type { McpDiscoveryResult, McpServerConfig as McpClientServerConfig } from "../../../packages/mcp/src/index";
import type { StoredSessionEvent } from "../../../packages/sessions/src/index";

export interface SelectOption {
  value: string;
  name: string;
  description?: string;
  options?: SelectOption[];
}

export interface AcpModelGroup {
  name: string;
  options: Array<{ value: string; name: string; description?: string }>;
}

type MaybePromise<T> = T | Promise<T>;

/** AgentCore-compatible surface used by ACP. Daemon-backed facades may perform
 * durable/control-plane operations over async RPC, while the embedded direct
 * core remains synchronous. */
export interface AcpCoreRuntime {
  onEvent: AgentCore["onEvent"];
  cancel(sessionId: string): MaybePromise<ReturnType<AgentCore["cancel"]>>;
  close(): void;
  closeAsync?(): Promise<void>;
  loadSession(...args: Parameters<AgentCore["loadSession"]>): MaybePromise<ReturnType<AgentCore["loadSession"]>>;
  journalLastSeq(...args: Parameters<AgentCore["journalLastSeq"]>): MaybePromise<ReturnType<AgentCore["journalLastSeq"]>>;
  readEventsSince(...args: Parameters<AgentCore["readEventsSince"]>): MaybePromise<ReturnType<AgentCore["readEventsSince"]>>;
  listSessions(...args: Parameters<AgentCore["listSessions"]>): MaybePromise<ReturnType<AgentCore["listSessions"]>>;
  getSession(...args: Parameters<AgentCore["getSession"]>): ReturnType<AgentCore["getSession"]>;
  forkSession(...args: Parameters<AgentCore["forkSession"]>): MaybePromise<ReturnType<AgentCore["forkSession"]>>;
  prompt(...args: Parameters<AgentCore["prompt"]>): ReturnType<AgentCore["prompt"]>;
  sessionDir?(sessionId: string): string;
  steer(...args: Parameters<AgentCore["steer"]>): MaybePromise<ReturnType<AgentCore["steer"]>>;
  setMode(...args: Parameters<AgentCore["setMode"]>): MaybePromise<ReturnType<AgentCore["setMode"]>>;
  setModel(...args: Parameters<AgentCore["setModel"]>): MaybePromise<ReturnType<AgentCore["setModel"]>>;
  setEffort(...args: Parameters<AgentCore["setEffort"]>): MaybePromise<ReturnType<AgentCore["setEffort"]>>;
}

export interface AcpRuntimeAdapter {
  core: AcpCoreRuntime;
  defaultCwd?: string;
  createSession(input: { cwd: string }): SessionRecord | Promise<SessionRecord>;
  modelOptions(): AcpModelGroup[];
  effortsForSession(session: SessionRecord): ReasoningEffort[];
  prepareTools?: () => Promise<void>;
  registerSessionMcpServers?(sessionId: string, configs: McpClientServerConfig[]): Promise<McpDiscoveryResult>;
  sessionMcpServerConfigs?(sessionId: string): McpClientServerConfig[] | Promise<McpClientServerConfig[]>;
  close?: () => Promise<void>;
  protocolVersion?: number;
  agentName?: string;
  agentVersion?: string;
  /** True when this stdio server is a thin client of the persistent yanhuo daemon. */
  daemonBacked?: boolean;
  sessionDir?(sessionId: string): string;
}

type JsonRpcId = string | number | null;

interface PendingServerRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const MODE_OPTIONS = [
  { value: "plan", name: "Plan (read-only)" },
  { value: "default", name: "Ask for approval" },
  { value: "acceptEdits", name: "Approve edits" },
  { value: "bypassPermissions", name: "Full access" },
];

function normalizeCwd(input?: string): string {
  const resolved = path.resolve(input || process.cwd());
  return realpathSafe(resolved) ?? resolved;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isJsonRpcId(value: unknown): value is JsonRpcId {
  return value === null || typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

function contentText(prompt: unknown): string {
  if (!Array.isArray(prompt)) return "";
  const parts: string[] = [];
  for (const block of prompt) {
    if (!block || typeof block !== "object") continue;
    const row = block as Record<string, unknown>;
    if (row.type === "text") parts.push(String(row.text ?? ""));
    else if (row.type === "resource" && row.resource && typeof row.resource === "object") {
      const resource = row.resource as Record<string, unknown>;
      if (typeof resource.text === "string") parts.push(resource.text);
    } else if (row.type === "resource_link") {
      parts.push(`[resource link] ${String(row.uri ?? row.url ?? row.name ?? "")}`);
    }
  }
  return parts.join("\n").trim();
}

function toolKind(name: string, input: Record<string, unknown>): string {
  if (name === "run_command") return "execute";
  if (name === "write_file" || name === "edit_file" || name === "apply_patch") return "edit";
  if (name === "grep" || name === "glob" || name === "list_directory" || name === "git_inspect") return "search";
  if (name === "delegate_subagent" || name === "read_subagent") return "think";
  if (input.delete === true) return "delete";
  return "read";
}

function usageForAcp(usage: { inputTokens: number; outputTokens: number; totalTokens?: number; cachedReadTokens?: number; cachedWriteTokens?: number }) {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens ?? usage.inputTokens + usage.outputTokens,
    ...(usage.cachedReadTokens ? { cachedReadTokens: usage.cachedReadTokens } : {}),
    ...(usage.cachedWriteTokens ? { cachedWriteTokens: usage.cachedWriteTokens } : {}),
    granularity: "turn",
  };
}

function acpStringMap(value: unknown): Record<string, string> {
  const output: Record<string, string> = {};
  if (Array.isArray(value)) {
    for (const item of value) {
      if (!item || typeof item !== "object") continue;
      const pair = item as Record<string, unknown>;
      if (typeof pair.name === "string" && typeof pair.value === "string") output[pair.name] = pair.value;
    }
  } else if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (typeof item === "string") output[key] = item;
    }
  }
  return output;
}

function acpMcpServerConfigs(input: unknown): McpClientServerConfig[] {
  if (!Array.isArray(input)) return [];
  return input.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`invalid MCP server entry at index ${index}`);
    const row = entry as Record<string, unknown>;
    const rawType = typeof row.type === "string" ? row.type : "";
    const hasUrl = typeof row.url === "string" && Boolean(row.url.trim());
    const type = rawType || (hasUrl ? "http" : "stdio");
    const name = String(row.name ?? "").trim();
    if (!name) throw new Error(`MCP server entry at index ${index} has no name`);
    if (type === "http" || type === "streamable-http" || type === "sse") {
      if (!hasUrl) throw new Error(`${type === "sse" ? "legacy SSE" : "HTTP"} MCP server ${name} has no url`);
      const headers = acpStringMap(row.headers);
      return {
        name,
        type: type === "streamable-http" ? "streamable-http" : type === "sse" ? "sse" : "http",
        url: String(row.url),
        ...(Object.keys(headers).length ? { headers } : {}),
        clientInfo: { name: "yanhuo-coder", version: YANHUO_VERSION },
      };
    }
    if (type !== "stdio") throw new Error(`unsupported MCP transport for ${name}: ${type}`);
    const command = String(row.command ?? "").trim();
    if (!command) throw new Error(`MCP server ${name} has no command`);
    const args = Array.isArray(row.args) ? row.args.map(String) : [];
    const env = acpStringMap(row.env);
    return {
      name,
      type: "stdio",
      command,
      args,
      ...(Object.keys(env).length ? { env } : {}),
      ...(typeof row.cwd === "string" && row.cwd.trim() ? { cwd: row.cwd } : {}),
      clientInfo: { name: "yanhuo-coder", version: YANHUO_VERSION },
    };
  });
}

const VALID_EFFORTS = new Set<ReasoningEffort>(["off", "low", "medium", "high", "xhigh", "max"]);

interface ResumeCursor {
  provided: boolean;
  valid: boolean;
  afterSeq?: number;
}

function validSeq(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function cursorFromValue(value: unknown): ResumeCursor | null {
  if (value === undefined) return null;
  const direct = validSeq(value);
  if (direct !== null) return { provided: true, valid: true, afterSeq: direct };
  if (isObjectRecord(value)) {
    const candidate = validSeq(value.afterSeq) ?? validSeq(value.seq) ?? validSeq(value.lastSeq) ?? validSeq(value.journalSeq);
    if (candidate !== null) return { provided: true, valid: true, afterSeq: candidate };
    return { provided: true, valid: false };
  }
  return { provided: true, valid: false };
}

function extractResumeCursor(params: Record<string, unknown>): ResumeCursor {
  const direct = cursorFromValue(params.afterSeq);
  if (direct) return direct;
  const topLevel = cursorFromValue(params.cursor);
  if (topLevel) return topLevel;
  const meta = isObjectRecord(params._meta) ? params._meta : {};
  const yanhuo = isObjectRecord(meta.yanhuo) ? meta.yanhuo : {};
  const metaCursor = cursorFromValue(yanhuo.cursor) ?? cursorFromValue(meta.cursor);
  if (metaCursor) return metaCursor;
  return { provided: false, valid: false };
}

function idempotencyKeyFromParams(params: Record<string, unknown>): string | undefined {
  if (typeof params.idempotencyKey === "string" && params.idempotencyKey.trim()) return params.idempotencyKey;
  const meta = isObjectRecord(params._meta) ? params._meta : {};
  const yanhuo = isObjectRecord(meta.yanhuo) ? meta.yanhuo : {};
  if (typeof yanhuo.idempotencyKey === "string" && yanhuo.idempotencyKey.trim()) return yanhuo.idempotencyKey;
  if (typeof meta.idempotencyKey === "string" && meta.idempotencyKey.trim()) return meta.idempotencyKey;
  return undefined;
}

function steeringMetaFromParams(params: Record<string, unknown>): Record<string, unknown> {
  const meta = isObjectRecord(params._meta) ? params._meta : {};
  const yanhuo = isObjectRecord(meta.yanhuo) ? meta.yanhuo : {};
  const metaSteering = meta.steering === true ? { midTurn: true } : isObjectRecord(meta.steering) ? meta.steering : {};
  const yanhuoSteering = yanhuo.steering === true ? { midTurn: true } : isObjectRecord(yanhuo.steering) ? yanhuo.steering : {};
  const topSteering = params.steering === true ? { midTurn: true } : isObjectRecord(params.steering) ? params.steering : {};
  const steer = params.steer === true ? { midTurn: true } : isObjectRecord(params.steer) ? params.steer : {};
  return { ...metaSteering, ...yanhuoSteering, ...topSteering, ...steer };
}

function expectedTurnIdFromParams(params: Record<string, unknown>): string | undefined {
  if (typeof params.expectedTurnId === "string" && params.expectedTurnId) return params.expectedTurnId;
  const steering = steeringMetaFromParams(params);
  for (const key of ["expectedTurnId", "turnId", "steerTurnId"]) {
    if (typeof steering[key] === "string" && steering[key]) return steering[key] as string;
  }
  return undefined;
}

function explicitSteeringRequested(params: Record<string, unknown>): boolean {
  if (params.steer === true || params.steering === true || isObjectRecord(params.steer) || isObjectRecord(params.steering)) return true;
  const meta = isObjectRecord(params._meta) ? params._meta : {};
  const yanhuo = isObjectRecord(meta.yanhuo) ? meta.yanhuo : {};
  // The presence of a steering object in either supported metadata namespace is
  // itself explicit intent; do not require one particular boolean spelling.
  if (meta.steering === true || isObjectRecord(meta.steering) || yanhuo.steering === true || isObjectRecord(yanhuo.steering)) return true;
  const steering = steeringMetaFromParams(params);
  return steering.midTurn === true || steering.midTurnInjection === true || steering.inject === true || steering.injection === true || steering.injectMidTurn === true
    || typeof steering.expectedTurnId === "string" || typeof steering.turnId === "string" || typeof steering.steerTurnId === "string";
}

export class AcpServer {
  private readonly runtime: AcpRuntimeAdapter;
  private readonly pending = new Map<JsonRpcId, PendingServerRequest>();
  private readonly sessions = new Set<string>();
  private readonly queuedMessageIds = new Map<string, string[]>();
  private readonly activeMessageIds = new Map<string, string>();
  private readonly echoedSteeringInjectionIds = new Set<string>();
  // Terminal state_updates already emitted per logical prompt echo, keyed by
  // `sessionId:messageId`. A turn failure can otherwise surface twice for the
  // same echo: once from the forwarded turn.failed event and once from the
  // insertion path catching the prompt promise rejection. The set is pruned on
  // every insertion so it cannot grow unboundedly across a long-lived session.
  private readonly terminalUpdatesEmitted = new Set<string>();
  private nextRequestId = 1;
  private initialized = false;
  private clientCapabilities: Record<string, unknown> = {};
  private negotiatedVersion = 1;
  private closed = false;
  private unsubscribe?: () => void;

  constructor(runtime: AcpRuntimeAdapter) {
    this.runtime = runtime;
  }

  start(): void {
    this.unsubscribe = this.runtime.core.onEvent((event) => this.forwardEvent(event));
    const outputError = (error: unknown) => {
      if ((error as { code?: unknown } | null)?.code === "EPIPE") {
        void this.shutdown(0);
        return;
      }
      throw error;
    };
    process.stdout.on("error", outputError);
    process.stderr.on("error", outputError);
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on("line", (line) => this.handleLine(line));
    rl.on("close", () => void this.shutdown(0));
    process.once("SIGINT", () => void this.shutdown(130));
    process.once("SIGTERM", () => void this.shutdown(143));
    process.stderr.write(`[yanhuo-acp] ready pid=${process.pid}\n`);
  }

  private shutdownStarted = false;

  private async shutdown(exitCode: number): Promise<void> {
    if (this.shutdownStarted) return;
    this.shutdownStarted = true;
    this.closed = true;
    this.unsubscribe?.();
    // Direct ACP owns the embedded core and must cancel work before process exit.
    // Daemon-backed ACP is only an attach client: its stdio lifecycle must not
    // interrupt turns owned by the persistent daemon.
    if (!this.runtime.daemonBacked) {
      for (const sessionId of this.sessions) void this.runtime.core.cancel(sessionId);
    }
    try {
      if (this.runtime.close) {
        await Promise.race([
          this.runtime.close(),
          new Promise<void>((resolve) => setTimeout(resolve, 2500)),
        ]);
      } else {
        this.runtime.core.close();
      }
    } catch (error) {
      process.stderr.write(`[yanhuo-acp] shutdown cleanup failed: ${errorMessage(error)}\n`);
      this.runtime.core.close();
    }
    process.exit(exitCode);
  }

  private send(frame: unknown): void {
    if (this.closed) return;
    process.stdout.write(`${JSON.stringify(frame)}\n`);
  }

  private notify(method: string, params: unknown): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  private result(id: JsonRpcId, value: unknown): void {
    this.send({ jsonrpc: "2.0", id, result: value });
  }

  private rpcError(id: JsonRpcId, error: unknown, code = -32603): void {
    this.send({ jsonrpc: "2.0", id, error: { code, message: errorMessage(error) } });
  }

  private emitSessionUpdate(sessionId: string, update: Record<string, unknown>): void {
    this.notify("session/update", { sessionId, update });
  }

  /**
   * Emit a terminal (idle) state_update at most once per logical prompt echo.
   * Returns true when this call was the emitter; false when a terminal update
   * for the same messageId already went out, in which case nothing is sent.
   */
  private emitTerminalStateUpdateOnce(sessionId: string, messageId: string | undefined, update: Record<string, unknown>): boolean {
    if (!messageId) {
      this.emitSessionUpdate(sessionId, update);
      return true;
    }
    const key = `${sessionId}:${messageId}`;
    if (this.terminalUpdatesEmitted.has(key)) return false;
    this.terminalUpdatesEmitted.add(key);
    // Bound the set: terminals for ancient echoes never need re-suppression.
    if (this.terminalUpdatesEmitted.size > 512) {
      const oldest = this.terminalUpdatesEmitted.values().next().value;
      if (oldest !== undefined) this.terminalUpdatesEmitted.delete(oldest);
    }
    this.emitSessionUpdate(sessionId, update);
    return true;
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch (error) {
      this.rpcError(null, new Error(`Parse error: ${errorMessage(error)}`), -32700);
      return;
    }
    if (!isObjectRecord(parsed)) {
      this.rpcError(null, new Error("Invalid Request: each frame must be a non-null, non-array JSON object"), -32600);
      return;
    }
    const frame = parsed;
    const responseId = isJsonRpcId(frame.id) ? frame.id : null;
    if (frame.jsonrpc !== "2.0") {
      this.rpcError(responseId, new Error('Invalid Request: jsonrpc must be "2.0"'), -32600);
      return;
    }
    const hasId = Object.prototype.hasOwnProperty.call(frame, "id");
    if (hasId && !isJsonRpcId(frame.id)) {
      this.rpcError(null, new Error("Invalid Request: id must be a string, finite number, or null"), -32600);
      return;
    }
    const id = hasId ? frame.id as JsonRpcId : undefined;
    const hasMethod = Object.prototype.hasOwnProperty.call(frame, "method");
    if (!hasMethod && id !== undefined && this.pending.has(id)) {
      const pending = this.pending.get(id)!;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      if (frame.error !== undefined) {
        if (!isObjectRecord(frame.error)) pending.reject(new Error("client returned an invalid JSON-RPC error response"));
        else pending.reject(new Error(String(frame.error.message ?? "client rejected request")));
      } else pending.resolve(frame.result);
      return;
    }
    if (!hasMethod || typeof frame.method !== "string" || !frame.method.trim()) {
      this.rpcError(id ?? null, new Error("Invalid Request: method must be a non-empty string"), -32600);
      return;
    }
    const method = frame.method;
    if (frame.params !== undefined && !isObjectRecord(frame.params)) {
      this.rpcError(id ?? null, new Error("Invalid Request: params must be a non-null, non-array object when present"), -32600);
      return;
    }
    const params = frame.params ?? {};
    if (!this.initialized && method !== "initialize") {
      if (id !== undefined) this.rpcError(id, new Error("initialize must be the first request"), -32600);
      return;
    }
    const pendingAfterSend: Array<() => void> = [];
    const execute = async () => this.handleRequest(method, params, pendingAfterSend);
    if (id === undefined) {
      if (method === "$/cancel_request") {
        const requestId = params.requestId ?? params.id;
        const pending = typeof requestId === "string" || typeof requestId === "number" ? this.pending.get(requestId) : undefined;
        if (pending) {
          this.pending.delete(requestId as JsonRpcId);
          clearTimeout(pending.timer);
          pending.resolve(null);
        }
        return;
      }
      if (method === "session/cancel") void execute().catch(() => undefined);
      return;
    }
    void execute()
      .then((value) => {
        this.result(id, value);
        for (const callback of pendingAfterSend) callback();
      })
      .catch((error) => this.rpcError(id, error, typeof (error as { code?: unknown } | null)?.code === "number" ? (error as { code: number }).code : -32603));
  }

  private async handleRequest(
    method: string,
    params: Record<string, unknown>,
    afterSend: Array<() => void> = [],
  ): Promise<unknown> {
    switch (method) {
      case "initialize":
        return this.initialize(params);
      case "session/new":
        return this.sessionNew(params);
      case "session/load":
        return this.sessionLoad(params, true);
      case "session/resume":
        return this.sessionLoad(params, false);
      case "session/list":
        return this.sessionList(params);
      case "session/options":
        return this.sessionOptions(params);
      case "session/fork":
        return this.sessionFork(params, afterSend);
      case "session/prompt":
        return this.sessionPrompt(params);
      case "_session/steering":
        return this.sessionSteering(params);
      case "session/cancel": {
        const sessionId = String(params.sessionId ?? "");
        await this.runtime.core.cancel(sessionId);
        return {};
      }
      case "session/set_mode":
        return this.setMode(params);
      case "session/set_config_option":
        return this.setConfigOption(params);
      default:
        throw Object.assign(new Error(`method not found: ${method}`), { code: -32601 });
    }
  }

  private initialize(params: Record<string, unknown>) {
    const requested = Number(params.protocolVersion ?? 1);
    this.negotiatedVersion = Math.min(Math.max(Number.isFinite(requested) ? requested : 1, 1), this.runtime.protocolVersion ?? 2);
    this.clientCapabilities = {
      ...(params.clientCapabilities && typeof params.clientCapabilities === "object" ? params.clientCapabilities as Record<string, unknown> : {}),
      ...(params.capabilities && typeof params.capabilities === "object" ? params.capabilities as Record<string, unknown> : {}),
    };
    this.initialized = true;
    const capabilities = {
      loadSession: true,
      promptCapabilities: { image: true, audio: false, embeddedContext: true },
      mcpCapabilities: { http: true, sse: true },
      session: {
        list: {},
        resume: {},
        fork: {},
        compaction: {},
        configOptions: {},
      },
      sessionCapabilities: {
        list: {},
        resume: {},
        fork: {},
      },
    };
    return {
      protocolVersion: this.negotiatedVersion,
      agentInfo: { name: this.runtime.agentName ?? "Yanhuo Coder", version: this.runtime.agentVersion ?? YANHUO_VERSION },
      info: { name: this.runtime.agentName ?? "Yanhuo Coder", version: this.runtime.agentVersion ?? YANHUO_VERSION },
      capabilities,
      agentCapabilities: capabilities,
      authMethods: [],
      _meta: {
        steering: {
          supported: true,
          midTurnInjection: true,
          queuedTurnBoundary: true,
        },
        prompt: {
          insertion: this.negotiatedVersion >= 2,
          queuedSteering: true,
        },
        yanhuo: {
          implementation: "native-agent-core",
          incrementalResume: { afterSeq: true, cursor: true },
          daemon: { available: this.runtime.daemonBacked === true, version: YANHUO_VERSION },
        },
      },
    };
  }

  private configOptions(session: SessionRecord) {
    const modelGroups = this.runtime.modelOptions();
    const efforts = this.runtime.effortsForSession(session);
    session.effort = clampEffortForModel(session.effort, efforts);
    return [
      {
        configId: "model",
        id: "model",
        name: "Model",
        type: "select",
        category: "model",
        currentValue: session.model,
        options: modelGroups,
      },
      ...(efforts.length ? [{
        configId: "reasoning_effort",
        id: "reasoning_effort",
        name: "Reasoning effort",
        type: "select",
        category: "thought_level",
        currentValue: session.effort,
        options: efforts.map((value) => ({ value, name: value === "xhigh" ? "Extra high" : value[0]!.toUpperCase() + value.slice(1) })),
      }] : []),
      {
        configId: "mode",
        id: "mode",
        name: "Permission mode",
        type: "select",
        category: "mode",
        currentValue: session.mode,
        options: MODE_OPTIONS,
      },
    ];
  }

  private sessionResult(session: SessionRecord) {
    return {
      sessionId: session.id,
      modes: {
        currentModeId: session.mode,
        availableModes: MODE_OPTIONS.map((option) => ({ id: option.value, name: option.name.replace(/ \(.*\)/, "") })),
      },
      configOptions: this.configOptions(session),
    };
  }

  private async installSessionMcp(sessionId: string, configs: McpClientServerConfig[]): Promise<void> {
    if (!this.runtime.registerSessionMcpServers) return;
    const discovery = await this.runtime.registerSessionMcpServers(sessionId, configs);
    for (const error of discovery.errors) {
      process.stderr.write(`[yanhuo-acp] MCP ${error.serverName}: ${error.error}\n`);
    }
  }

  private async sessionNew(params: Record<string, unknown>) {
    const cwd = normalizeCwd(typeof params.cwd === "string" ? params.cwd : this.runtime.defaultCwd);
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error(`working directory does not exist: ${cwd}`);
    const mcpConfigs = acpMcpServerConfigs(params.mcpServers);
    const session = await this.runtime.createSession({ cwd });
    this.sessions.add(session.id);
    await this.installSessionMcp(session.id, mcpConfigs);
    return this.sessionResult(session);
  }

  private async sessionLoad(
    params: Record<string, unknown>,
    legacyLoad: boolean,
  ) {
    const sessionId = String(params.sessionId ?? "");
    const cwd = normalizeCwd(typeof params.cwd === "string" ? params.cwd : this.runtime.defaultCwd);
    const mcpConfigs = acpMcpServerConfigs(params.mcpServers);
    const session = await this.runtime.core.loadSession(sessionId, { cwd });
    if (!session) throw Object.assign(new Error("session not found"), { code: -32002 });
    this.sessions.add(session.id);
    await this.installSessionMcp(session.id, mcpConfigs);

    const requestedCursor = extractResumeCursor(params);
    // Daemon-backed facades may implement these methods asynchronously, while
    // the direct embedded AgentCore is synchronous. Only yield for a real
    // thenable: an unnecessary await in the direct path can interleave new turn
    // events between the high-water read and replay and make the returned cursor
    // skip events the client has not seen.
    const latestSeqValue = this.runtime.core.journalLastSeq(session.id) as number | Promise<number>;
    const latestSeq = typeof (latestSeqValue as Promise<number>)?.then === "function" ? await latestSeqValue : latestSeqValue as number;
    let incremental = false;
    let events: StoredSessionEvent[] = [];
    let cursorSeq = latestSeq;
    if (requestedCursor.provided && requestedCursor.valid && requestedCursor.afterSeq !== undefined && requestedCursor.afterSeq <= latestSeq) {
      const tailValue = this.runtime.core.readEventsSince(session.id, requestedCursor.afterSeq) as ReturnType<AgentCore["readEventsSince"]> | Promise<ReturnType<AgentCore["readEventsSince"]>>;
      const tail = typeof (tailValue as Promise<ReturnType<AgentCore["readEventsSince"]>>)?.then === "function" ? await tailValue : tailValue as ReturnType<AgentCore["readEventsSince"]>;
      if (tail.contiguous) {
        incremental = true;
        events = tail.events;
        cursorSeq = tail.latestSeq;
      }
    }

    // Keep replay BEFORE the response for session/load and session/resume:
    // clients (including Paradev AcpAdapter: acpAdapter.ts:1319-1384) hold
    // `replaying = true` only while the request is in flight and finalize/flush
    // replay state in `finally` as soon as the response arrives.
    if (incremental) this.replayEvents(session, events);
    else this.replay(session);

    if (legacyLoad && this.negotiatedVersion < 2) return null;
    const base = this.sessionResult(session) as Record<string, unknown>;
    const baseMeta = isObjectRecord(base._meta) ? base._meta : {};
    const baseYanhuo = isObjectRecord(baseMeta.yanhuo) ? baseMeta.yanhuo : {};
    return {
      ...base,
      _meta: {
        ...baseMeta,
        yanhuo: {
          ...baseYanhuo,
          cursor: incremental
            ? { lastSeq: cursorSeq, incremental: true }
            : { lastSeq: latestSeq, incremental: false, fallback: "full_replay" },
        },
      },
    };
  }

  private async sessionList(params: Record<string, unknown>) {
    const cwd = normalizeCwd(typeof params.cwd === "string" ? params.cwd : this.runtime.defaultCwd);
    const rows = await this.runtime.core.listSessions(cwd);
    const sessions = rows.map((session) => ({
      sessionId: session.sessionId,
      cwd: session.cwd,
      title: session.title || null,
      updatedAt: session.updatedAt || null,
    }));
    return { sessions, nextCursor: null };
  }

  private async sessionOptions(params: Record<string, unknown>) {
    const sessionId = String(params.sessionId ?? "");
    const session = await this.runtime.core.getSession(sessionId);
    if (!session) throw Object.assign(new Error("session not found"), { code: -32002 });
    return { configOptions: this.configOptions(session) };
  }

  private async sessionFork(
    params: Record<string, unknown>,
    afterSend: Array<() => void> = [],
  ) {
    const sessionId = String(params.sessionId ?? "");
    const cwd = normalizeCwd(typeof params.cwd === "string" ? params.cwd : this.runtime.defaultCwd);
    const meta = params._meta && typeof params._meta === "object" ? params._meta as Record<string, unknown> : {};
    const jetbrains = meta.jetbrains && typeof meta.jetbrains === "object" ? meta.jetbrains as Record<string, unknown> : {};
    const air = jetbrains.air && typeof jetbrains.air === "object" ? jetbrains.air as Record<string, unknown> : {};
    const forkPoint = air.fork && typeof air.fork === "object" ? air.fork as Record<string, unknown> : {};
    const upToMessageId = typeof forkPoint.messageId === "string" && forkPoint.messageId ? forkPoint.messageId : undefined;
    const mcpConfigs = Array.isArray(params.mcpServers)
      ? acpMcpServerConfigs(params.mcpServers)
      : this.runtime.sessionMcpServerConfigs
        ? await this.runtime.sessionMcpServerConfigs(sessionId)
        : [];
    const fork = await this.runtime.core.forkSession(sessionId, {
      cwd,
      ...(upToMessageId ? { upToMessageId } : {}),
    });
    this.sessions.add(fork.id);
    await this.installSessionMcp(fork.id, mcpConfigs);
    afterSend.push(() => this.replay(fork));
    return this.sessionResult(fork);
  }

  private async sessionPrompt(params: Record<string, unknown>) {
    const sessionId = String(params.sessionId ?? "");
    const session = await this.runtime.core.getSession(sessionId);
    if (!session) throw Object.assign(new Error("unknown session"), { code: -32002 });
    const parsed = this.parsePromptOrThrow(session, params.prompt);
    if (!parsed.text && !parsed.hasImages) return { stopReason: "end_turn" };
    const idempotencyKey = idempotencyKeyFromParams(params);
    if (this.negotiatedVersion >= 2) {
      if (explicitSteeringRequested(params)) return this.sessionPromptSteering(sessionId, parsed.text, params, idempotencyKey);
      return this.sessionPromptInsertion(sessionId, parsed.text, idempotencyKey, parsed);
    }
    await this.runtime.prepareTools?.();
    const result = await this.runtime.core.prompt(sessionId, parsed.text, {
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ...(parsed.hasImages ? { contentParts: parsed.parts } : {}),
    });
    if (result.stopReason === "error") {
      throw Object.assign(new Error(result.error || "agent turn failed"), { code: -32603 });
    }
    return {
      stopReason: result.stopReason,
      messageId: result.messageId,
      usage: usageForAcp(result.usage),
      ...(result.error ? { error: result.error } : {}),
    };
  }

  private async sessionSteering(params: Record<string, unknown>) {
    const sessionId = String(params.sessionId ?? "");
    const session = await this.runtime.core.getSession(sessionId);
    if (!session) throw Object.assign(new Error("unknown session"), { code: -32002 });
    const text = contentText(params.prompt) || (typeof params.text === "string" ? params.text.trim() : "");
    if (!text) throw Object.assign(new Error("steering prompt text is required"), { code: -32602 });
    const expectedTurnId = expectedTurnIdFromParams(params);
    const steered = await this.runtime.core.steer(sessionId, text, {
      ...(expectedTurnId ? { expectedTurnId } : {}),
      queueWhenIdle: false,
    });
    if (steered.status === "stale_turn") {
      return {
        outcome: "staleTurn",
        status: steered.status,
        injectionId: steered.injectionId,
        ...(steered.activeTurnId ? { turnId: steered.activeTurnId } : {}),
      };
    }
    if (steered.status === "no_active_turn") {
      return { outcome: "promptRequired", status: steered.status };
    }
    return {
      outcome: "injected",
      status: steered.status,
      injectionId: steered.injectionId,
      ...(steered.activeTurnId ? { turnId: steered.activeTurnId } : {}),
    };
  }

  private async sessionPromptSteering(sessionId: string, text: string, params: Record<string, unknown>, idempotencyKey?: string) {
    const expectedTurnId = expectedTurnIdFromParams(params);
    const steered = await this.runtime.core.steer(sessionId, text, {
      ...(expectedTurnId ? { expectedTurnId } : {}),
      queueWhenIdle: false,
    });
    if (steered.status === "stale_turn") {
      return {
        outcome: "staleTurn",
        status: steered.status,
        injectionId: steered.injectionId,
        ...(steered.activeTurnId ? { turnId: steered.activeTurnId } : {}),
      };
    }
    if (steered.status === "no_active_turn") {
      // v2 clients historically use session/prompt as a queued insertion API.
      // If an explicitly steered request loses the idle race, preserve that
      // backward-compatible behavior instead of dropping the user's text.
      const queued = this.sessionPromptInsertion(sessionId, text, idempotencyKey) as { messageId?: string };
      return {
        ...queued,
        outcome: "queuedTurnBoundary",
        // core.steer(queueWhenIdle:false) deliberately did not accept or persist
        // the steering injection in this idle race. Do not expose its unused
        // injectionId as if a durable steering item existed; the fallback is a
        // normal queued user prompt for v2 backward compatibility.
        _meta: { steering: { status: "queued_for_next_turn" } },
      };
    }
    const messageId = randomId("user", 6);
    this.echoedSteeringInjectionIds.add(steered.injectionId);
    this.emitSessionUpdate(sessionId, {
      sessionUpdate: "user_message",
      messageId,
      content: [{ type: "text", text }],
      _meta: {
        steering: true,
        injectionId: steered.injectionId,
        ...(steered.activeTurnId ? { turnId: steered.activeTurnId } : {}),
      },
    });
    return {
      messageId,
      outcome: "injected",
      _meta: {
        steering: {
          status: steered.status,
          injectionId: steered.injectionId,
          ...(steered.activeTurnId ? { turnId: steered.activeTurnId } : {}),
        },
      },
    };
  }

  private parsePromptOrThrow(session: SessionRecord, prompt: unknown) {
    const sessionDir = this.runtime.sessionDir?.(session.id) ?? this.runtime.core.sessionDir?.(session.id);
    if (!sessionDir) {
      const text = contentText(prompt);
      return { text, parts: [] as UserContentPart[], hasImages: false, echoContent: text ? [{ type: "text", text }] : [] };
    }
    try {
      return parseAcpPromptContent(prompt, { cwd: session.cwd, sessionDir });
    } catch (error) {
      if (error instanceof PromptImageError) throw error;
      throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), { code: -32602 });
    }
  }

  private sessionPromptInsertion(sessionId: string, text: string, idempotencyKey?: string, parsed?: { parts: UserContentPart[]; hasImages: boolean; echoContent: Array<Record<string, unknown>> }) {
    const messageId = randomId("user", 6);
    const queue = this.queuedMessageIds.get(sessionId) ?? [];
    queue.push(messageId);
    this.queuedMessageIds.set(sessionId, queue);
    this.emitSessionUpdate(sessionId, {
      sessionUpdate: "user_message",
      messageId,
      content: parsed?.echoContent?.length ? parsed.echoContent : [{ type: "text", text }],
    });
    const turn = (async () => {
      const cleanupMessageTracking = () => {
        const pendingQueue = this.queuedMessageIds.get(sessionId);
        if (pendingQueue) {
          const idx = pendingQueue.indexOf(messageId);
          if (idx >= 0) pendingQueue.splice(idx, 1);
          if (!pendingQueue.length) this.queuedMessageIds.delete(sessionId);
        }
        if (this.activeMessageIds.get(sessionId) === messageId) this.activeMessageIds.delete(sessionId);
      };
      try {
        await this.runtime.prepareTools?.();
        const result = await this.runtime.core.prompt(sessionId, text, {
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(parsed?.hasImages ? { contentParts: parsed.parts } : {}),
        });
        if ((result as { deduplicated?: unknown } | undefined)?.deduplicated === true) {
          // The idempotency key hit a prior execution: no new turn.started will
          // ever pair this retry's queued message id. Releasing it here keeps the
          // echo queue aligned with real turns; the terminal state_update closes
          // the loop for clients tracking this message id, mirroring the original
          // turn's outcome instead of re-running it.
          if (this.closed) return;
          cleanupMessageTracking();
          this.emitTerminalStateUpdateOnce(sessionId, messageId, {
            sessionUpdate: "state_update",
            state: "idle",
            stopReason: result.stopReason,
            ...(result.error ? { error: { message: result.error } } : {}),
            _meta: {
              messageId,
              deduplicated: true,
              ...((result as { turnId?: unknown }).turnId ? { turnId: (result as { turnId?: string }).turnId } : {}),
            },
          });
        }
      } catch (error) {
        if (this.closed) return;
        cleanupMessageTracking();
        process.stderr.write(`[yanhuo-acp] background turn failed: ${errorMessage(error)}\n`);
        this.emitTerminalStateUpdateOnce(sessionId, messageId, {
          sessionUpdate: "state_update",
          state: "idle",
          stopReason: "error",
          error: { message: errorMessage(error) },
          _meta: { messageId },
        });
      }
    })();
    void turn.catch((error) => {
      process.stderr.write(`[yanhuo-acp] background turn failure escaped handler: ${errorMessage(error)}\n`);
    });
    return { messageId };
  }

  private async setMode(params: Record<string, unknown>) {
    const sessionId = String(params.sessionId ?? "");
    const mode = String(params.modeId ?? "") as PermissionMode;
    if (!["plan", "default", "acceptEdits", "bypassPermissions"].includes(mode)) throw new Error(`invalid mode: ${mode}`);
    const session = await this.runtime.core.setMode(sessionId, mode);
    return { configOptions: this.configOptions(session) };
  }

  private async setConfigOption(params: Record<string, unknown>) {
    const sessionId = String(params.sessionId ?? "");
    const configId = String(params.configId ?? params.id ?? "");
    const rawValue = params.value;
    const value = (typeof rawValue === "string" ? rawValue : String((rawValue as { value?: unknown })?.value ?? rawValue ?? "")).trim();
    const existing = await this.runtime.core.getSession(sessionId);
    if (!existing) throw Object.assign(new Error("session not found"), { code: -32002 });
    if (configId === "model") {
      if (!value) throw Object.assign(new Error("model value is required"), { code: -32602 });
      const groups = this.runtime.modelOptions();
      const allKnown = groups.flatMap((group) => group.options.map((option) => option.value));
      const candidateQualified = value.includes("::")
        ? value
        : existing.model.includes("::")
          ? `${existing.model.slice(0, existing.model.indexOf("::"))}::${value}`
          : value;
      const sep = candidateQualified.indexOf("::");
      if (sep > 0) {
        const providerPrefix = candidateQualified.slice(0, sep + 2);
        const providerCatalog = allKnown.filter((item) => item.startsWith(providerPrefix));
        if (providerCatalog.length > 0 && !providerCatalog.includes(candidateQualified)) {
          throw Object.assign(new Error(`model not found in provider catalog: ${candidateQualified}`), { code: -32602 });
        }
      }
      try {
        await this.runtime.core.setModel(sessionId, value);
      } catch (error) {
        const message = errorMessage(error);
        if (/provider.*(?:not found|disabled)|unknown provider|model.*not found/i.test(message)) {
          throw Object.assign(new Error(message), { code: -32602 });
        }
        throw error;
      }
    } else if (configId === "reasoning_effort" || configId === "thought_level") {
      if (!VALID_EFFORTS.has(value as ReasoningEffort)) {
        throw Object.assign(new Error(`invalid reasoning effort: ${value}`), { code: -32602 });
      }
      const supported = this.runtime.effortsForSession(existing);
      if (supported.length === 0 && value !== "off") {
        throw Object.assign(new Error(`reasoning effort "${value}" is not supported by model ${existing.model}`), { code: -32602 });
      }
      if (supported.length > 0 && !supported.includes(value as ReasoningEffort)) {
        throw Object.assign(new Error(`unsupported reasoning effort "${value}" for model ${existing.model}; supported: ${supported.join(", ")}`), { code: -32602 });
      }
      await this.runtime.core.setEffort(sessionId, value as ReasoningEffort);
    } else if (configId === "mode") {
      if (!["plan", "default", "acceptEdits", "bypassPermissions"].includes(value)) throw new Error(`invalid mode: ${value}`);
      await this.runtime.core.setMode(sessionId, value as PermissionMode);
    } else {
      throw Object.assign(new Error(`unknown config option: ${configId}`), { code: -32602 });
    }
    const session = await this.runtime.core.getSession(sessionId);
    if (!session) throw Object.assign(new Error("session not found"), { code: -32002 });
    return { configOptions: this.configOptions(session) };
  }

  async requestPermission(session: SessionRecord, input: PermissionRequestInput): Promise<PermissionDecision> {
    const requestId = `perm-${this.nextRequestId++}`;
    const options = [
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      { optionId: "allow_always", name: "Allow for this session", kind: "allow_always" },
      { optionId: "reject_once", name: "Deny", kind: "reject_once" },
      { optionId: "reject_always", name: "Always deny", kind: "reject_always" },
    ];
    const response = await this.serverRequest(requestId, "session/request_permission", {
      sessionId: session.id,
      title: input.title,
      description: input.description,
      toolCall: {
        toolCallId: input.toolCallId,
        title: input.title,
        kind: toolKind(input.toolName, input.input),
        rawInput: input.input,
      },
      options,
    }, 10 * 60 * 1000);
    const outcome = (response as { outcome?: { outcome?: string; optionId?: string } })?.outcome;
    if (outcome?.outcome !== "selected") return { allowed: false, scope: "cancelled", reason: "permission request cancelled" };
    if (outcome.optionId === "allow_once") return { allowed: true, scope: "once" };
    if (outcome.optionId === "allow_always") return { allowed: true, scope: "session" };
    return { allowed: false, scope: outcome.optionId === "reject_always" ? "session" : "rejected", reason: "denied by user" };
  }

  async askUser(session: SessionRecord, question: string, schema?: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    const clientHasForm = Boolean((this.clientCapabilities.elicitation as { form?: unknown } | undefined)?.form || (this.clientCapabilities as Record<string, unknown>).elicitation);
    if (!clientHasForm) throw new Error("client does not support elicitation forms");
    const requestId = `ask-${this.nextRequestId++}`;
    const response = await this.serverRequest(requestId, "elicitation/create", {
      sessionId: session.id,
      mode: "form",
      message: question,
      requestedSchema: schema ?? { properties: { answer: { type: "string", title: "Answer" } }, required: ["answer"] },
    }, 10 * 60 * 1000, signal);
    const row = response && typeof response === "object"
      ? (response as { action?: string; content?: Record<string, unknown> })
      : null;
    if (!row || row.action !== "accept") throw new Error(`user input ${row?.action ?? "cancelled"}`);
    const answer = row.content?.answer ?? Object.values(row.content ?? {})[0];
    return typeof answer === "string" ? answer : JSON.stringify(answer ?? "");
  }

  private serverRequest(id: JsonRpcId, method: string, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) return Promise.reject(new Error(`${method} cancelled`));
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        this.pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const finishResolve = (value: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const finishReject = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const onAbort = () => finishReject(new Error(`${method} cancelled`));
      const timer = setTimeout(() => {
        finishReject(new Error(`${method} timed out`));
      }, timeoutMs);
      if (timer.unref) timer.unref();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, { resolve: finishResolve, reject: finishReject, timer });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  private replay(session: SessionRecord): void {
    this.replayMessages(session, session.messages, "history");
    this.emitReplayTrailer(session);
  }

  private replayEvents(session: SessionRecord, events: StoredSessionEvent[]): void {
    const messages: ConversationMessage[] = [];
    const replaceMessages = (rows: ConversationMessage[]) => {
      messages.splice(0, messages.length, ...rows.map((row) => JSON.parse(JSON.stringify(row)) as ConversationMessage));
    };
    for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
      if (event.kind === "message.user" || event.kind === "message.assistant" || event.kind === "message.tool") {
        const message = event.data.message as ConversationMessage | undefined;
        if (message) messages.push(JSON.parse(JSON.stringify(message)) as ConversationMessage);
      } else if (event.kind === "compaction" && Array.isArray(event.data.messages)) {
        replaceMessages(event.data.messages as ConversationMessage[]);
      } else if (event.kind === "session.updated") {
        const patch = event.data.patch as { messages?: ConversationMessage[] } | undefined;
        if (Array.isArray(patch?.messages)) replaceMessages(patch.messages);
      }
    }
    this.replayMessages(session, messages, "incremental");
    this.emitReplayTrailer(session);
  }

  private replayMessages(session: SessionRecord, messages: ConversationMessage[], idPrefix: "history" | "incremental"): void {
    const toolMessages = new Map<string, Extract<ConversationMessage, { role: "tool" }>>();
    const pairedToolCalls = new Set<string>();
    for (const item of messages) {
      if (item.role === "tool") toolMessages.set(item.toolCallId, item);
    }
    for (const item of messages) {
      if (item.role !== "assistant") continue;
      for (const call of item.toolCalls ?? []) {
        if (toolMessages.has(call.id)) pairedToolCalls.add(call.id);
      }
    }
    messages.forEach((message, index) => {
      if (message.role === "user") {
        const steering = message.metadata?.steering === true;
        this.emitSessionUpdate(session.id, {
          sessionUpdate: "user_message",
          messageId: `${idPrefix}-user-${index}`,
          content: Array.isArray(message.content)
            ? message.content.map((part) => part.type === "text"
              ? { type: "text", text: part.text }
              : { type: "image", mimeType: part.mimeType, sha256: part.sha256, byteLength: part.byteLength })
            : [{ type: "text", text: userContentText(message.content) }],
          ...(steering ? { _meta: { steering: true, turnId: message.metadata?.turnId, injectionId: message.metadata?.injectionId } } : {}),
        });
      } else if (message.role === "assistant") {
        const storedMessageId = typeof message.metadata?.messageId === "string" && message.metadata.messageId ? message.metadata.messageId : `${idPrefix}-message-${index}`;
        if (message.reasoning) this.emitSessionUpdate(session.id, { sessionUpdate: "agent_thought_chunk", messageId: `${storedMessageId}:thought`, content: { type: "text", text: message.reasoning } });
        if (message.content) this.emitSessionUpdate(session.id, { sessionUpdate: "agent_message_chunk", messageId: storedMessageId, content: { type: "text", text: message.content } });
        for (const call of message.toolCalls ?? []) {
          const toolMessage = toolMessages.get(call.id);
          this.emitSessionUpdate(session.id, {
            sessionUpdate: "tool_call",
            toolCallId: call.id,
            name: call.name,
            title: call.name,
            kind: toolKind(call.name, safeJsonParse<Record<string, unknown>>(call.argumentsJson || "{}", {})),
            status: toolMessage?.isError ? "failed" : "completed",
            rawInput: safeJsonParse(call.argumentsJson || "{}", {}),
            rawOutput: toolMessage?.content ?? "",
          });
        }
      } else if (message.role === "tool" && idPrefix === "incremental" && !pairedToolCalls.has(message.toolCallId)) {
        // A client cursor can legitimately land after the assistant tool-call
        // message but before its durable tool result. In that case the tool-call
        // itself is not part of the incremental tail, but the completion still
        // must not be dropped merely because there is no assistant message in
        // this partial replay batch to pair it with.
        this.emitSessionUpdate(session.id, {
          sessionUpdate: "tool_call_update",
          toolCallId: message.toolCallId,
          name: message.name,
          status: message.isError ? "failed" : "completed",
          rawOutput: message.content,
        });
      }
    });
  }

  private emitReplayTrailer(session: SessionRecord): void {
    if (session.todos.length) this.emitSessionUpdate(session.id, { sessionUpdate: "plan_update", plan: { type: "todo", planId: `plan-${session.id}`, entries: session.todos } });
    this.emitSessionUpdate(session.id, {
      sessionUpdate: "usage_update",
      used: estimateMessageTokens(session.messages),
      ...(session.contextWindow ? { size: session.contextWindow } : {}),
      _meta: { inputTokens: session.usage.inputTokens, outputTokens: session.usage.outputTokens, cumulative: true, estimate: true },
    });
  }

  private forwardEvent(event: AgentEvent): void {
    if (!this.initialized) return;
    if (event.sessionId && !this.sessions.has(event.sessionId)) return;
    if ((event as { type: string }).type === "turn.steered") {
      const steered = event as unknown as { sessionId: string; turnId: string; injectionId: string; text: string; step: number };
      if (this.echoedSteeringInjectionIds.delete(steered.injectionId)) return;
      this.emitSessionUpdate(steered.sessionId, {
        sessionUpdate: "user_message",
        messageId: `steering-${steered.injectionId}`,
        content: [{ type: "text", text: steered.text }],
        _meta: { steering: true, turnId: steered.turnId, injectionId: steered.injectionId, step: steered.step },
      });
      return;
    }
    switch (event.type) {
      case "message.delta":
        this.emitSessionUpdate(event.sessionId, {
          sessionUpdate: event.kind === "reasoning" ? "agent_thought_chunk" : "agent_message_chunk",
          messageId: event.kind === "reasoning" ? `${event.messageId}:thought` : event.messageId,
          content: { type: "text", text: event.delta },
        });
        break;
      case "tool.started":
        this.emitSessionUpdate(event.sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: event.toolCallId,
          name: event.name,
          title: event.name,
          kind: toolKind(event.name, event.input && typeof event.input === "object" ? event.input as Record<string, unknown> : {}),
          status: "in_progress",
          rawInput: event.input,
        });
        break;
      case "tool.progress":
        this.emitSessionUpdate(event.sessionId, {
          sessionUpdate: "tool_call_content_chunk",
          toolCallId: event.toolCallId,
          content: { type: "content", content: { type: "text", text: event.output } },
        });
        break;
      case "tool.completed": {
        const input = event.input && typeof event.input === "object" ? event.input as Record<string, unknown> : {};
        const content: unknown[] = [{ type: "content", content: { type: "text", text: truncate(event.output, 8000) } }];
        if (event.diff && typeof input.path === "string") {
          content.unshift({
            type: "diff",
            path: input.path,
            patch: { format: "unified-diff", text: event.diff },
            changes: [{ path: input.path, operation: "modify" }],
          });
        }
        this.emitSessionUpdate(event.sessionId, {
          sessionUpdate: "tool_call_update",
          toolCallId: event.toolCallId,
          name: event.name,
          status: event.isError ? "failed" : "completed",
          rawOutput: event.output,
          content,
        });
        break;
      }
      case "plan.updated":
        this.emitSessionUpdate(event.sessionId, { sessionUpdate: "plan_update", plan: { type: "todo", planId: `plan-${event.sessionId}`, entries: event.entries } });
        break;
      case "context.compacted":
        this.emitSessionUpdate(event.sessionId, {
          sessionUpdate: "compaction_update",
          compactionId: event.compactionId,
          status: event.status,
          ...(event.error ? { error: event.error } : {}),
          _meta: { beforeTokens: event.beforeTokens, afterTokens: event.afterTokens },
        });
        break;
      case "usage.updated":
        this.emitSessionUpdate(event.sessionId, {
          sessionUpdate: "usage_update",
          used: event.contextTokens ?? event.usage.inputTokens + event.usage.outputTokens,
          ...(event.contextWindow ? { size: event.contextWindow } : {}),
          _meta: {
            inputTokens: event.usage.inputTokens,
            outputTokens: event.usage.outputTokens,
            cumulative: true,
            ...(event.stepUsage ? { step: event.stepUsage } : {}),
          },
        });
        break;
      case "subagent.updated":
        this.sessions.add(event.subagentSessionId);
        this.emitSessionUpdate(event.sessionId, {
          sessionUpdate: "subagent_update",
          sessionId: event.subagentSessionId,
          title: event.title,
          state: { state: event.state === "idle" ? "idle" : event.state },
          capabilities: { cancel: {}, _meta: { "sh.superset": { prompt: {}, background: {} } } },
          _meta: { "sh.superset": { toolCallId: event.parentToolCallId, model: event.model, status: event.state === "cancelled" ? "stopped" : event.state } },
        });
        break;
      case "turn.started": {
        const queue = this.queuedMessageIds.get(event.sessionId);
        const messageId = queue?.shift();
        if (queue && !queue.length) this.queuedMessageIds.delete(event.sessionId);
        if (messageId) this.activeMessageIds.set(event.sessionId, messageId);
        const sessionModel = this.runtime.core.getSession(event.sessionId)?.model;
        this.emitSessionUpdate(event.sessionId, {
          sessionUpdate: "state_update",
          state: "running",
          _meta: {
            turnId: event.turnId,
            ...(messageId ? { messageId } : {}),
            ...(sessionModel ? { model: sessionModel } : {}),
          },
        });
        break;
      }
      case "turn.completed": {
        const messageId = this.activeMessageIds.get(event.sessionId);
        this.activeMessageIds.delete(event.sessionId);
        const sessionModel = this.runtime.core.getSession(event.sessionId)?.model;
        this.emitTerminalStateUpdateOnce(event.sessionId, messageId, {
          sessionUpdate: "state_update",
          state: "idle",
          stopReason: event.stopReason,
          usage: usageForAcp(event.usage),
          _meta: {
            turnId: event.turnId,
            ...(messageId ? { messageId } : {}),
            ...(sessionModel ? { model: sessionModel } : {}),
          },
        });
        break;
      }
      case "turn.cancelled": {
        const messageId = this.activeMessageIds.get(event.sessionId);
        this.activeMessageIds.delete(event.sessionId);
        const sessionModel = this.runtime.core.getSession(event.sessionId)?.model;
        this.emitTerminalStateUpdateOnce(event.sessionId, messageId, {
          sessionUpdate: "state_update",
          state: "idle",
          stopReason: "cancelled",
          _meta: {
            turnId: event.turnId,
            ...(messageId ? { messageId } : {}),
            ...(sessionModel ? { model: sessionModel } : {}),
          },
        });
        break;
      }
      case "turn.failed": {
        const messageId = this.activeMessageIds.get(event.sessionId);
        this.activeMessageIds.delete(event.sessionId);
        const sessionModel = this.runtime.core.getSession(event.sessionId)?.model;
        this.emitTerminalStateUpdateOnce(event.sessionId, messageId, {
          sessionUpdate: "state_update",
          state: "idle",
          stopReason: "error",
          error: { message: event.error },
          _meta: {
            turnId: event.turnId,
            ...(messageId ? { messageId } : {}),
            ...(sessionModel ? { model: sessionModel } : {}),
          },
        });
        break;
      }
      case "session.updated":
        if (typeof event.data?.title === "string") this.emitSessionUpdate(event.sessionId, { sessionUpdate: "session_info_update", title: event.data.title });
        if (event.data?.mode || event.data?.model || event.data?.effort) {
          const session = this.runtime.core.getSession(event.sessionId);
          if (session) this.emitSessionUpdate(event.sessionId, { sessionUpdate: "config_option_update", configOptions: this.configOptions(session) });
        }
        break;
      default:
        break;
    }
  }
}
