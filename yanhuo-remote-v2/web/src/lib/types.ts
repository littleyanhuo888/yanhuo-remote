export interface HostSummary {
  id: string;
  name: string;
  online: boolean;
  connectedAt?: string;
  lastSeen?: string;
}

export interface PairingCode {
  code: string;
  expiresAt: string;
}

export interface HostCredentials {
  hostId: string;
  deviceToken: string;
  relayUrl?: string;
}

export interface RPCErrorPayload {
  code: string;
  message: string;
}

export interface RPCResponse<T = unknown> {
  id: string;
  result?: T;
  error?: RPCErrorPayload | null;
}

export interface HostInfo {
  version: string;
  hostId?: string;
  name: string;
  startedAt: string;
  os: string;
  arch: string;
}

export interface AgentStatus {
  id: string;
  label: string;
  binary: string;
  path?: string;
  installed: boolean;
  driverTier: number;
  acpCommand?: string[];
  loginHint?: string;
}

/**
 * RPC 方法面。前 9 个是 M0 已实现(internal/runtime/service.go);
 * "M1-a 规划"组是 M1 设计 §5.1 的新方法,hostd 尚未实现,联调前仅作类型预留。
 */
export type RpcMethod =
  // M0 已实现
  | 'host.info'
  | 'agents.list'
  | 'sessions.list'
  | 'sessions.get'
  | 'sessions.create'
  | 'journal.append'
  | 'journal.since'
  | 'turns.start'
  | 'turns.finish'
  // M1-a 规划(设计 §5.1)
  | 'sessions.spawn'
  | 'sessions.prompt'
  | 'sessions.load'
  | 'sessions.config'
  | 'sessions.mode'
  | 'sessions.debug'
  | 'sessions.kill'
  | 'turns.cancel'
  | 'approvals.respond'
  | 'approvals.cancel';

export function isHostInfo(value: unknown): value is HostInfo {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const item = value as Record<string, unknown>;
  return (
    typeof item.version === 'string' &&
    typeof item.name === 'string' &&
    typeof item.startedAt === 'string' &&
    typeof item.os === 'string' &&
    typeof item.arch === 'string' &&
    (item.hostId === undefined || typeof item.hostId === 'string')
  );
}

export function isAgentStatusArray(value: unknown): value is AgentStatus[] {
  return Array.isArray(value) && value.every(isAgentStatus);
}

function isAgentStatus(value: unknown): value is AgentStatus {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const item = value as Record<string, unknown>;
  return (
    typeof item.id === 'string' &&
    typeof item.label === 'string' &&
    typeof item.binary === 'string' &&
    typeof item.installed === 'boolean' &&
    typeof item.driverTier === 'number' &&
    (item.path === undefined || typeof item.path === 'string') &&
    (item.loginHint === undefined || typeof item.loginHint === 'string') &&
    (item.acpCommand === undefined || (Array.isArray(item.acpCommand) && item.acpCommand.every((part) => typeof part === 'string')))
  );
}

/* ═══════════════════════════════════════════════════════════════════════
 * M1 手机端线格式类型 — 全部镜像 Go 侧结构体,字段名以 Go JSON tag 为准:
 *   JournalEvent / Session / Turn  → internal/store/{journal,session,turn}.go
 *   NormalizedEvent 及内嵌结构      → internal/drivers/acp/events.go、wire.go
 * 事件 eventType 命名 → 设计 §5.5(ACP 裸 kind + runtime 合成事件)。
 * ═══════════════════════════════════════════════════════════════════════ */

/** 会话记录(镜像 store.Session) */
export interface SessionRecord {
  id: string;
  workspaceId: string;
  profileId: string;
  nativeSessionId?: string;
  title?: string;
  status: string;
  activeModel?: string;
  activeMode?: string;
  activeEffort?: string;
  lastSeq: number;
  createdAt: number;
  updatedAt: number;
  closedAt?: number;
}

/** Turn 记录(镜像 store.Turn) */
export interface TurnRecord {
  id: string;
  sessionId: string;
  userPromptSummary?: string;
  status: string;
  stopReason?: string;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  startedAt: number;
  endedAt?: number;
}

/** journal 事件条目(镜像 store.JournalEvent;payloadJson 是内嵌 JSON 字符串) */
export interface JournalEvent {
  sessionId: string;
  seq: number;
  turnId?: string;
  eventType: string;
  payloadJson: string;
  largeBlobPath?: string;
  createdAt: number;
}

/** journal.since 参数 */
export interface JournalSinceParams {
  sessionId: string;
  sinceSeq: number;
  limit?: number;
}

/** ACP 裸事件 kind(events.go 的 20 种) */
export type AcpEventKind =
  | 'agent_message_chunk'
  | 'agent_thought_chunk'
  | 'user_message_chunk'
  | 'agent_message'
  | 'agent_thought'
  | 'user_message'
  | 'tool_call'
  | 'tool_call_update'
  | 'tool_call_content_chunk'
  | 'plan'
  | 'plan_update'
  | 'usage_update'
  | 'current_mode_update'
  | 'config_option_update'
  | 'available_commands_update'
  | 'session_info_update'
  | 'notice'
  | 'permission_request'
  | 'server_request_cancelled'
  | 'unknown_update';

/** runtime 合成事件(设计 §5.5) */
export type SyntheticEventKind =
  | 'user_prompt'
  | 'turn_completed'
  | 'turn_failed'
  | 'turn_cancelled'
  | 'permission_resolved'
  | 'permission_cancelled'
  | 'process_exit'
  | 'session_started'
  | 'session_resumed'
  | 'spawn_failed';

export type EventKind = AcpEventKind | SyntheticEventKind;

/** 审批选项(镜像 wire.PermissionOption) */
export interface PermissionOption {
  optionId: string;
  name: string;
  kind: string;
}

/** permission_request 载荷(镜像 events.PermissionEvent;requestId 原样回传) */
export interface PermissionEvent {
  requestId: string | number;
  sessionId: string;
  title: string;
  description?: string;
  options: PermissionOption[];
}

/** 工具调用载荷(镜像 events.ToolCallEvent;chunk 变体只有 toolCallId+content) */
export interface ToolCallEvent {
  toolCallId: string;
  title?: string;
  name?: string;
  kind?: string;
  status?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: unknown;
}

/** usage_update 载荷(镜像 events.UsageEvent) */
export interface UsageEvent {
  used: number;
  size: number;
  cost?: number;
}

/**
 * 归一化事件(镜像 events.NormalizedEvent 的 JSON 形状)。
 * journal 条目的 payloadJson 反序列化产物;字段全部宽松可选,
 * 兜底信息永远在 raw 里。
 */
export interface NormalizedEvent {
  kind: EventKind;
  sessionId?: string;
  messageId?: string;
  text?: string;
  toolCall?: ToolCallEvent;
  permission?: PermissionEvent;
  approvalId?: string;
  cancelledRequestId?: string | number;
  modeId?: string;
  title?: string;
  usage?: UsageEvent;
  raw?: unknown;
}

export function isSessionRecordArray(value: unknown): value is SessionRecord[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        item && typeof item === 'object' && typeof (item as SessionRecord).id === 'string' && typeof (item as SessionRecord).lastSeq === 'number',
    )
  );
}

export function isJournalEventArray(value: unknown): value is JournalEvent[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        item &&
        typeof item === 'object' &&
        typeof (item as JournalEvent).sessionId === 'string' &&
        typeof (item as JournalEvent).seq === 'number' &&
        typeof (item as JournalEvent).eventType === 'string',
    )
  );
}

/** 解析 journal 条目的 payloadJson;解析失败时返回兜底的 unknown_update 事件。 */
export function parseJournalPayload(entry: JournalEvent): NormalizedEvent {
  let payload: unknown;
  try {
    payload = JSON.parse(entry.payloadJson);
  } catch {
    payload = undefined;
  }
  if (!payload || typeof payload !== 'object') {
    return { kind: 'unknown_update', raw: entry.payloadJson };
  }
  const ev = payload as NormalizedEvent;
  if (!ev.kind) {
    ev.kind = (entry.eventType as EventKind) ?? 'unknown_update';
  }
  return ev;
}
