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
  /** 空 cwd 创建会话时 hostd 的回落目录(通常是宿主家目录),仅作 UI 提示。 */
  defaultCwd?: string;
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
  /** ACP 桥接器是否就绪(可能与 CLI 安装状态不同步,如 claude/codex)。 */
  acpInstalled?: boolean;
  acpPath?: string;
  /** 只有 launchable === true 的代理可以真实启动会话。 */
  launchable?: boolean;
  /** 不可启动时面向用户的原因/安装提示。 */
  unavailableReason?: string;
  /** 选中该代理时展示的简短说明(如 Islo 在远端沙箱执行,读写不到本机工作目录)。 */
  note?: string;
}

/** M1.1/M2 新增 RPC 方法常量,逐字镜像 internal/protocol/mobile_v2.go。 */
export const RPCMethodSessionsDebug = 'sessions.debug' as const;
export const RPCMethodSessionsKill = 'sessions.kill' as const;
export const RPCMethodSessionsUpdate = 'sessions.update' as const;
export const RPCMethodSessionsDelete = 'sessions.delete' as const;
export const RPCMethodApprovalsCancel = 'approvals.cancel' as const;
export const RPCMethodJournalBefore = 'journal.before' as const;
export const RPCMethodJournalBlob = 'journal.blob' as const;
export const RPCMethodWorkspacesList = 'workspaces.list' as const;
export const RPCMethodFSList = 'fs.list' as const;
export const RPCMethodWorkspaceGitStatus = 'workspace.gitStatus' as const;
export const RPCMethodWorkspaceGitDiff = 'workspace.gitDiff' as const;
export const RPCMethodStatsUsage = 'stats.usage' as const;
export const RPCMethodNotifyConfigGet = 'notify.config.get' as const;
export const RPCMethodNotifyConfigSave = 'notify.config.save' as const;
export const RPCMethodNotifyTest = 'notify.test' as const;

/** Go protocol.RPCMethodName 的 TS 对应别名;与既有 RpcMethod 完全同义。 */
export type RPCMethodName = RpcMethod;

/**
 * RPC 方法面。前段保留既有 M0/M1 方法字符串(具体实现状态以
 * internal/runtime/service.go 方法表为准);M1.1/M2 组与
 * internal/protocol/mobile_v2.go 的 RPCMethod* 常量逐字一致,其中 M2
 * 方法当前是 Wave 0 契约预留。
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
  // M1 会话运行时(设计 §5.1)
  | 'sessions.spawn'
  | 'sessions.prompt'
  | 'sessions.load'
  | 'sessions.config'
  | 'sessions.mode'
  | 'turns.cancel'
  | 'approvals.respond'
  | 'providers.list'
  | 'providers.save'
  | 'providers.delete'
  | 'subagents.roles.list'
  | 'subagents.roles.save'
  | 'subagents.roles.delete'
  | 'subagents.roles.reset'
  | 'subagents.fallback.save'
  | 'subagents.run'
  | 'subagents.list'
  | 'subagents.read'
  // M1.1/M2 手机端管理、历史分页、工作区、统计、通知与诊断契约
  | typeof RPCMethodSessionsDebug
  | typeof RPCMethodSessionsKill
  | typeof RPCMethodSessionsUpdate
  | typeof RPCMethodSessionsDelete
  | typeof RPCMethodApprovalsCancel
  | typeof RPCMethodJournalBefore
  | typeof RPCMethodJournalBlob
  | typeof RPCMethodWorkspacesList
  | typeof RPCMethodFSList
  | typeof RPCMethodWorkspaceGitStatus
  | typeof RPCMethodWorkspaceGitDiff
  | typeof RPCMethodStatsUsage
  | typeof RPCMethodNotifyConfigGet
  | typeof RPCMethodNotifyConfigSave
  | typeof RPCMethodNotifyTest
  // 云端 chat-v3 桌面附件存储桥(仅 cloud transport 实现)
  | 'attachments.read';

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
  /** 工作目录(镜像 store.Session.cwd);Windows 中文/空格/UNC 路径按不透明 JSON 字符串处理。 */
  cwd?: string;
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
  parentSessionId?: string;
  subagentRoleId?: string;
  /** 新 hostd 恒发送;可选仅为了保持既有 SessionRecord 对象字面量向后兼容。 */
  pinned?: boolean;
  archivedAt?: number;
}

export interface ProviderModel {
  id: string;
  name?: string;
}

export interface ProviderSummary {
  id: string;
  name: string;
  protocol: string;
  baseUrl: string;
  enabled: boolean;
  defaultModel?: string;
  models?: ProviderModel[];
  source?: string;
  readOnly?: boolean;
  hasApiKey: boolean;
  apiKeyHint?: string;
}

export interface SubagentRole {
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  defaultModel?: string;
  defaultEffort?: string;
  toolPolicy: string;
  allowedTools: string[];
  maxSteps: number;
  builtin: boolean;
  enabled: boolean;
  updatedAt: number;
}

export interface SubagentRolesResult {
  roles: SubagentRole[];
  fallbackDefaultModel?: string;
}

export interface ProvidersResult {
  providers: ProviderSummary[];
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

/** journal 事件条目(镜像 store.JournalEvent 的安全线格式;payloadJson 是内嵌 JSON 字符串)。seq 是从 1 开始按会话连续严格递增的持久序号;缺整数应视为损坏/需重同步而不是可跳过事件。 */
export interface JournalEvent {
  sessionId: string;
  seq: number;
  turnId?: string;
  eventType: string;
  payloadJson: string;
  /**
   * 历史遗留兼容字段。现代 hostd 绝不发送它:large_blob_path 是宿主机绝对路径,
   * 禁止穿过 relayd 或进入浏览器;请改用 hasBlob + journal.blob。保留声明只为
   * 不破坏早期类型消费者,实现中不得依赖或请求该字段。
   */
  largeBlobPath?: string;
  /** true 表示完整 payload 在 hostd blob 中,需用 journal.blob 按 seq 拉取。 */
  hasBlob?: boolean;
  createdAt: number;
}

/** journal.since 参数(legacy 实时补发接口;可能水化大 blob。手机端历史/补发优先使用 journal.before+journal.blob 与 StreamKindEvents。) */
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
  | 'spawn_failed'
  | 'session_snapshot'
  | 'sync_marker';

export type EventKind = AcpEventKind | SyntheticEventKind;

/** 审批选项(镜像 wire.PermissionOption) */
export interface PermissionOption {
  optionId: string;
  name: string;
  kind: string;
}

/** permission_request 载荷(镜像 events.PermissionEvent;requestId 是早期 ACP 原始 id 兼容字段) */
export interface PermissionEvent {
  requestId: string | number;
  /** 新 hostd 生成的不透明审批 id;存在时优先用于 approvals.respond/cancel。 */
  approvalId?: string;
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
  clientId?: string;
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

/* ═══════════════════════════════════════════════════════════════════════
 * M1.1/M2 手机端管理契约 — 逐字段镜像 internal/protocol/mobile_v2.go。
 * 除特殊说明外,时间戳全部是 Unix 毫秒 number;Windows 路径一律作为不透明
 * JSON 字符串传输(可含盘符、UNC、空格与中文),不得拼进 shell 命令或 URL query。
 * 接收方必须忽略未知对象字段以兼容 additive 演进;发送方不得依赖对端已识别未知新字段。
 * ═══════════════════════════════════════════════════════════════════════ */

/** 幂等写操作元数据;PWA 每次新用户操作生成 UUID,网络结果不确定时用同一 commandId 重试;hostd 内部应按 method+session 隔离去重键。 */
export interface CommandMeta {
  commandId?: string;
}

/** sessions.debug stderrTail 最大 rune 数(不是字节数)。 */
export const SessionStderrTailMaxRunes = 4000;

export const SessionStatusActive = 'active' as const;
export const SessionStatusClosed = 'closed' as const;
export type SessionStatus = typeof SessionStatusActive | typeof SessionStatusClosed;

export interface SessionsDebugParams {
  sessionId: string;
}

/** host 运行时生命周期(非 store session status):not_started=未知成功启动,starting=启动/握手中,running=活跃,exited=曾启动但已终止。 */
export const SessionProcessStateNotStarted = 'not_started' as const;
export const SessionProcessStateStarting = 'starting' as const;
export const SessionProcessStateRunning = 'running' as const;
export const SessionProcessStateExited = 'exited' as const;
export type SessionProcessState =
  | typeof SessionProcessStateNotStarted
  | typeof SessionProcessStateStarting
  | typeof SessionProcessStateRunning
  | typeof SessionProcessStateExited;

/** sessions.debug 的挂起审批安全视图;approvalId 优先且新 hostd 对每个待审批必须下发,在生命周期内稳定、同会话不复用。其生成算法是 host 私有实现,客户端不得解析/转换/伪造;requestId 仅为初代 ACP 兼容。 */
export interface SessionDebugPendingApproval {
  approvalId?: string;
  requestId?: string | number;
  sessionId: string;
  title: string;
  description?: string;
  options: PermissionOption[];
  turnId?: string;
  createdAt: number;
}

export interface SessionsDebugResult {
  sessionId: string;
  running: boolean;
  processState: SessionProcessState;
  pid?: number;
  agentId?: string;
  agentName: string;
  protocolVersion: number;
  startedAt?: number;
  /** 至多 4000 个 Unicode rune 的尾部;绝不包含宿主机 blob 路径。 */
  stderrTail: string;
  activeTurnId?: string;
  /** 空时必须编码为 [];按 createdAt 升序(并列按 approvalId)排列,避免轮询闪烁。 */
  pendingApprovals: SessionDebugPendingApproval[];
}

/** sessions.kill 杀进程树但保留会话行与 journal;无本地 PID 的受管/子代理运行时走其取消路径;本就不在时仍以 wasRunning=false 成功。 */
export interface SessionsKillParams extends CommandMeta {
  sessionId: string;
  /** 优雅关闭预算;0/缺省由 hostd 决定,负数为 bad_params,超时后走 Windows Job Object 等平台强杀。 */
  timeoutMs?: number;
}

export interface SessionsKillResult {
  ok: boolean;
  sessionId: string;
  wasRunning: boolean;
  pid?: number;
  terminatedAt: number;
}

/**
 * sessions.update 仅编辑移动列表元数据。缺省字段保持不动;title 传空字符串清除标题,
 * pinned:false 取消置顶,archived:false 取消归档;重复归档保留首个 archivedAt。
 * title/pinned/archived 至少一个必须出现,空 patch 是 bad_params;model/mode/effort 不走此方法,
 * live 配置仍属 sessions.config / sessions.mode。
 */
export interface SessionsUpdateParams extends CommandMeta {
  sessionId: string;
  title?: string;
  pinned?: boolean;
  archived?: boolean;
}

export interface SessionsUpdateResult {
  ok: boolean;
  session: SessionRecord;
}

/** sessions.delete 删除会话及其 journal/turn(旧 session 域 dedupe 可清);实现必须先停活跃运行时/进程树,且本次 delete 的 commandId 去重记录须幸存以重放原成功;host 本地 blob 清理由实现负责且不暴露路径。 */
export interface SessionsDeleteParams extends CommandMeta {
  sessionId: string;
}

export interface SessionsDeleteResult {
  ok: boolean;
  sessionId: string;
  deletedAt: number;
}

/**
 * 既有 approvals.respond 的 M1.1 兼容形态:approvalId 优先,legacy requestId 仅为旧客户端保留;
 * 二者必须且只能提供一个,optionId 必填;requestId 只能是 JSON string/number,其他 JSON 值为 bad_params。hostd 内部把 approvalId 还原为 ACP raw id。
 */
export interface ApprovalsRespondParams extends CommandMeta {
  sessionId: string;
  approvalId?: string;
  requestId?: string | number;
  optionId: string;
}

/** 保持 M1 原始最小响应形状;标识符回显以 permission_resolved journal 事件为准。该事件必须在已知时携带同一不透明 approvalId 与 optionId,requestId 仅作 legacy 兼容数据。 */
export interface ApprovalsRespondResult {
  ok: boolean;
}

/** approvals.cancel:approvalId 与 legacy requestId 必须且只能提供一个,requestId 只能是 JSON string/number。取消与 respond/turn-cancel/process-exit 共用 pending 表收敛,先移除者获胜,后续尝试返回 approval_not_found(审批已消失这一终态)。 */
export interface ApprovalsCancelParams extends CommandMeta {
  sessionId: string;
  approvalId?: string;
  requestId?: string | number;
  reason?: string;
}

export interface ApprovalsCancelResult {
  ok: boolean;
  sessionId: string;
  approvalId?: string;
  requestId?: string | number;
}

/** permission_cancelled journal 事件遵循同一标识规则:已知时 approvalId 为主关联字段并带 reason,requestId 仅作 legacy 兼容数据。 */

export const JournalBeforeDefaultLimit = 50;
export const JournalBeforeMaxLimit = 200;

/**
 * journal.before 向历史方向分页。beforeSeq 为开区间;<=0/缺省表示从最新一页开始;limit<=0 默认 50、最大钳 200。
 * limit 是上限而非保证:为保证序列化 RPC 帧低于传输上限,host 可返回更短的“最新连续后缀”,并通过 hasMore/oldestSeq 确保下次回翻不跳空。
 * 若请求范围内存在事件,host 至少返回一条或直接报错;不得返回 events=[] 且 hasMore=true 的停滞页。
 * blob 事件只返回元数据(payloadJson 为空 + hasBlob=true),需要正文时另调 journal.blob。
 */
export interface JournalBeforeParams {
  sessionId: string;
  beforeSeq?: number;
  limit?: number;
}

/** events 永远按 seq 升序返回,方便前端直接 prepend;hasMore 表示 oldestSeq 之前还有历史。 */
export interface JournalBeforeResult {
  sessionId: string;
  events: JournalEvent[];
  hasMore: boolean;
  oldestSeq?: number;
  newestSeq?: number;
}

export const JournalBlobDefaultChunkBytes = 256 * 1024;
/** 512KiB 即使遇 JSON 字符串最坏转义仍低于现有 4MiB JSONL 行上限。 */
export const JournalBlobMaxChunkBytes = 512 * 1024;
/** host 通过 journal.blob 物化的总 payload 硬上限(32MiB);更大 blob 返回无路径 journal_blob_too_large,绝不静默截断。 */
export const JournalBlobMaxBytes = 32 << 20;

/**
 * journal.blob 按 seq 拉取不可变 payload 的 UTF-8 字节区间。offset 是字节位置(不是 rune 下标),
 * 必须是 0、完整 payload 内的 rune 边界或 EOF(sizeBytes);首包通常 offset=0,之后按 nextOffset 续拉。
 * limit<=0/缺省默认 256KiB,host 最大钳到 512KiB,服务端绝不按 rune 中间切开;若正数 limit 小于下一个多字节 rune,
 * host 可至多超 3 字节返回该完整 rune,以保证分页永远前进。
 */
export interface JournalBlobParams {
  sessionId: string;
  seq: number;
  offset?: number;
  limit?: number;
}

/**
 * journal.blob 安全结果,绝不包含宿主机 blob 路径,错误消息也必须无路径。仅当 offset=0 且 hasMore=false 时
 * payloadJson 才是完整 JSON;否则它只是 UTF-8 安全片段,必须按 offset 顺序拼接后再 JSON.parse。
 * sizeBytes 永远是完整不可变 payload 字节数(与分页无关)。小 inline 事件也可通过同一接口取回(hasBlob=false);
 * legacy 超大 inline 行与文件 blob 一样受 JournalBlobMaxBytes 总硬上限约束。
 */
export interface JournalBlobResult {
  sessionId: string;
  seq: number;
  turnId?: string;
  eventType: string;
  payloadJson: string;
  hasBlob: boolean;
  createdAt: number;
  sizeBytes: number;
  offset: number;
  nextOffset: number;
  hasMore: boolean;
}

export const WorkspacePolicyReadOnly = 'ReadOnly' as const;
export const WorkspacePolicyWorkspaceAuto = 'WorkspaceAuto' as const;
export const WorkspacePolicyFullTrust = 'FullTrust' as const;
export type WorkspacePolicyMode = typeof WorkspacePolicyReadOnly | typeof WorkspacePolicyWorkspaceAuto | typeof WorkspacePolicyFullTrust;

/** workspaces.list 的工作区摘要;cwdPath 是用户可见工作目录,不是可执行命令片段。 */
export interface WorkspaceSummary {
  id: string;
  projectId: string;
  name: string;
  cwdPath: string;
  gitBranch?: string;
  isWorktree: boolean;
  policyMode: WorkspacePolicyMode;
  archivedAt?: number;
  /** 最新会话 updatedAt;工作区表自身没有 updated_at。 */
  lastActiveAt?: number;
  /** hostd 从未删除 session 行派生(总数含归档;active 仅 status="active");无会话时也必须编码为 0。 */
  sessionCount: number;
  activeSessionCount: number;
}

export const WorkspacesListDefaultLimit = 200;
export const WorkspacesListMaxLimit = 1000;

/**
 * query 是 id/name/cwdPath 的大小写不敏感子串匹配并在排序前应用;limit<=0/缺省默认 200、最大钳 1000。
 * 服务端顺序:未归档且有任何会话活动的按最近活动、未归档无活动的按名称、已归档按 archivedAt 倒序;并列按名称(先大小写不敏感后精确)再按 id 确定。
 */
export interface WorkspacesListParams {
  includeArchived?: boolean;
  query?: string;
  /** 过滤+排序后的零基偏移;负数按 0。列表每次重读,并发创建时偏移分页仍有界且可重试。 */
  offset?: number;
  limit?: number;
}

export interface WorkspacesListResult {
  workspaces: WorkspaceSummary[];
  /** true 表示 offset+len(workspaces) 之后还有匹配项(不是仅看第一个 limit);客户端把 len(workspaces) 加到 offset 续拉。 */
  hasMore: boolean;
}

export const FSEntryKindDirectory = 'directory' as const;
export const FSEntryKindFile = 'file' as const;
export const FSEntryKindSymlink = 'symlink' as const;
export const FSEntryKindOther = 'other' as const;
export type FSEntryKind = typeof FSEntryKindDirectory | typeof FSEntryKindFile | typeof FSEntryKindSymlink | typeof FSEntryKindOther;

export const FSListDefaultLimit = 200;
export const FSListMaxLimit = 1000;

/** fs.list:path 为绝对宿主机路径或空(用户家目录);D:\\、UNC、中文与空格都必须原样往返。裸盘符 D: 是盘符选择器根别名(等价 D:\\),绝不是卷相对当前目录。showHidden 缺省 false,limit 缺省 200/最大 1000,条目目录优先再按名称排序。 */
export interface FSListParams {
  path?: string;
  showHidden?: boolean;
  directoriesOnly?: boolean;
  /** 过滤排序后的零基偏移;目录内容可能在分页间变化,offset 仅供浏览不充当一致性令牌。 */
  offset?: number;
  limit?: number;
}

export interface FSEntry {
  name: string;
  path: string;
  kind: FSEntryKind;
  sizeBytes?: number;
  modifiedAt?: number;
  hidden?: boolean;
  readOnly?: boolean;
}

export interface FSListResult {
  /** 实际列出的规范化目录;parentPath 在根目录缺省;roots 在 Windows 上用于盘符切换。 */
  path: string;
  parentPath?: string;
  entries: FSEntry[];
  roots?: FSEntry[];
  /** 在同时应用 offset 与本次页长后判定;offset 越界时 entries=[] 且 hasMore=false。 */
  hasMore: boolean;
  generatedAt: number;
}

/** Git 定位器:workspaceId/cwd 至少一个必填,通常二选一;两者同时提供时必须解析到同一目录。 */
export interface WorkspaceGitLocator {
  workspaceId?: string;
  cwd?: string;
}

export const WorkspaceGitStatusDefaultMaxEntries = 500;
export const WorkspaceGitStatusMaxEntries = 5000;

export interface WorkspaceGitStatusParams extends WorkspaceGitLocator {
  /** 缺省为 true;maxEntries<=0/缺省默认 500、最大钳 5000;entries 的 path 使用仓库相对路径并以 '/' 分隔,非 ASCII 名称必须保持 UTF-8 而非八进制转义;只读查询不得执行仓库控制的 hook/filter/fsmonitor helper。 */
  includeUntracked?: boolean;
  maxEntries?: number;
}

export const GitStatusKindAdded = 'added' as const;
export const GitStatusKindModified = 'modified' as const;
export const GitStatusKindDeleted = 'deleted' as const;
export const GitStatusKindRenamed = 'renamed' as const;
export const GitStatusKindCopied = 'copied' as const;
export const GitStatusKindUntracked = 'untracked' as const;
export const GitStatusKindConflicted = 'conflicted' as const;
export const GitStatusKindTypeChange = 'typechange' as const;
export const GitStatusKindUnknown = 'unknown' as const;
export type GitStatusKind =
  | typeof GitStatusKindAdded
  | typeof GitStatusKindModified
  | typeof GitStatusKindDeleted
  | typeof GitStatusKindRenamed
  | typeof GitStatusKindCopied
  | typeof GitStatusKindUntracked
  | typeof GitStatusKindConflicted
  | typeof GitStatusKindTypeChange
  | typeof GitStatusKindUnknown;

export interface WorkspaceGitStatusEntry {
  path: string;
  previousPath?: string;
  status: GitStatusKind;
  indexStatus?: string;
  worktreeStatus?: string;
  staged: boolean;
  untracked: boolean;
  conflicted: boolean;
}

export interface GitCommitSummary {
  hash: string;
  shortHash: string;
  subject: string;
  authorName?: string;
  committedAt?: number;
}

/** isRepo=false 仍是成功结果;此时 root/branch/head 缺省且 counts/entries 为空。仓库内 counts 是全仓库总数(即使 entries 截断);clean 表示按 includeUntracked 选择后无任何匹配条目。 */
export interface WorkspaceGitStatusResult {
  workspaceId?: string;
  cwd: string;
  isRepo: boolean;
  root?: string;
  branch?: string;
  upstream?: string;
  detached: boolean;
  ahead: number;
  behind: number;
  clean: boolean;
  stagedCount: number;
  modifiedCount: number;
  untrackedCount: number;
  conflictedCount: number;
  entries: WorkspaceGitStatusEntry[];
  truncated: boolean;
  head?: GitCommitSummary;
  generatedAt: number;
}

export const GitDiffFormatUnified = 'unified' as const;
export type GitDiffFormat = typeof GitDiffFormatUnified;
export const GitDiffDefaultContextLines = 3;
export const GitDiffDefaultMaxBytes = 256 * 1024;
/** 512KiB 即使遇 JSON 字符串最坏转义仍低于现有 4MiB JSONL 行上限。 */
export const GitDiffMaxBytes = 512 * 1024;

/** workspace.gitDiff:path 是可选仓库相对路径('/' 分隔),不是 glob;绝对路径/盘符/UNC/'..' 均为 bad_params。实现必须以 argv/库方式调用 git,启用 literal pathspec 模式(如 --literal-pathspecs),用 `--` 分隔精确 pathspec,并关闭 git 八进制路径 quoting,保证中文、空格或连字符开头路径无歧义且保持 UTF-8;只读 diff 不得执行仓库控制的 external-diff/textconv/filter/hook/fsmonitor helper。非 git 仓库必须 RPC 报错,空 diff 专用于无变更;contextLines 缺省 3,maxBytes 缺省 256KiB/最大 512KiB。 */
export interface WorkspaceGitDiffParams extends WorkspaceGitLocator {
  path?: string;
  staged?: boolean;
  contextLines?: number;
  maxBytes?: number;
}

/** diff 的机读文件摘要;路径均为仓库相对 '/' 分隔,二进制条目行增删可为 0。 */
export interface GitDiffFileSummary {
  oldPath?: string;
  newPath: string;
  status: GitStatusKind;
  additions: number;
  deletions: number;
  binary: boolean;
}

/**
 * 纯文本 unified diff 契约。刻意不提供 HTML/highlighted 字段:前端必须用 textContent 或结构化行组件渲染,
 * 严禁 innerHTML / dangerouslySetInnerHTML。截断必须在 UTF-8 rune 边界(最好行边界),不得产生半个字符。
 * diffBytes 是截断前完整“已脱敏/修复为合法 UTF-8 的 diff 文本”的实测 UTF-8 字节数;truncated=true 时可大于返回 diff 长度,未截断时二者相等。
 * 返回 diff 必须是合法 UTF-8;legacy/binary 源文件中的非法字节必须确定性替换或转义,不得产生非法 JSON 文本。
 */
export interface WorkspaceGitDiffResult {
  workspaceId?: string;
  cwd: string;
  root?: string;
  path?: string;
  staged: boolean;
  format: GitDiffFormat;
  diff: string;
  diffBytes: number;
  truncated: boolean;
  files: GitDiffFileSummary[];
  generatedAt: number;
}

export const StatsUsageDefaultDays = 14;
export const StatsUsageMaxDays = 90;
export const StatsUsageModelUnknown = 'unknown' as const;

/** stats.usage 选择滚动 UTC 日窗口;endDay 是当前 UTC 日,startDay/endDay 均为闭区间;days<=0/缺省为 14,host 最大钳到 90。 */
export interface StatsUsageParams {
  days?: number;
}

export interface UsageMetrics {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  turnCount: number;
}

/** 按会话当前 activeModel 归因;历史 turn 没有不可变 model 列,空模型归入 unknown。 */
export interface UsageModelStats {
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  turnCount: number;
}

/** day/startDay/endDay 是 YYYY-MM-DD 日历桶键;generatedAt 仍是 Unix 毫秒。 */
export interface UsageDayStats {
  day: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  turnCount: number;
  models: UsageModelStats[];
}

/** 每天(包括零用量日)都返回,移动端图表无需补 gap;daily 按 startDay→endDay 升序,models 按 model 字符串排序。turn 按 startedAt 的 UTC 日归属,运行中 turn 计入 turnCount 但 NULL token/cost 按 0 聚合。 */
export interface StatsUsageResult {
  days: number;
  startDay: string;
  endDay: string;
  timezone: string;
  totals: UsageMetrics;
  daily: UsageDayStats[];
  generatedAt: number;
}

export const NotifyProviderBark = 'bark' as const;
export const NotifyProviderFeishu = 'feishu' as const;
export const NotifyProviderDingTalk = 'dingtalk' as const;
export const NotifyProviderTelegram = 'telegram' as const;
export const NotifyProviderWeCom = 'wecom' as const;
export const NotifyProviderWebPush = 'webpush' as const;
export const NotifyProviderWebhook = 'webhook' as const;
export type NotifyProvider =
  | typeof NotifyProviderBark
  | typeof NotifyProviderFeishu
  | typeof NotifyProviderDingTalk
  | typeof NotifyProviderTelegram
  | typeof NotifyProviderWeCom
  | typeof NotifyProviderWebPush
  | typeof NotifyProviderWebhook;

export interface NotifyEvents {
  approvalRequested: boolean;
  turnCompleted: boolean;
  turnFailed: boolean;
  /** 用户主动取消独立于失败,可单独静音;旧解码器可安全忽略该新增布尔。 */
  turnCancelled: boolean;
  processExit: boolean;
  hostReconnected: boolean;
}

/** 通知事件部分更新:字段缺省=保持,false=显式关闭。 */
export interface NotifyEventsPatch {
  approvalRequested?: boolean;
  turnCompleted?: boolean;
  turnFailed?: boolean;
  turnCancelled?: boolean;
  processExit?: boolean;
  hostReconnected?: boolean;
}

/**
 * notify.config.save 的写入补丁。秘密字段只随加密/认证 RPC body 传输:
 * 字段缺省=保留已存秘密,空字符串=显式清除;切到另一非空 provider 不隐式擦除秘密,仅 provider:"" 清除全部 provider 秘密;
 * provider:"" 的清空先于同一 patch 其他字段应用,因此同请求显式秘密仍会被设置。
 * 任何实现都不得记录、落 relayd 或回显,也不得放入 relay/浏览器端点 URL/历史;provider webhookUrl 本身是不透明外发配置,
 * 可能含服务商要求的 key material,因此仍必须按脱敏规则处理。
 * includePreview 默认 false,避免把 Prompt/聊天正文发送给第三方推送服务。
 * bark/feishu/dingtalk/wecom/webhook 需要 webhookUrl;telegram 需要 botToken+chatId;
 * webpush 需要 endpoint/auth/p256dh 以及 hostd 生成并通过脱敏配置公开的 VAPID key pair;实现 webpush 时 hostd 必须自动生成/持久化 key pair,本 RPC 不接收私钥。
 * minTurnDurationMs 负数属于 bad_params。
 */
export interface NotifyConfigPatch {
  enabled?: boolean;
  /** 空字符串表示显式清除 provider 及其 provider-specific 秘密。 */
  provider?: NotifyProvider | '';
  webhookUrl?: string;
  /** 钉钉/飞书等启用签名验证时的可选 HMAC secret;独立于 webhookUrl 内嵌 secret。 */
  signingSecret?: string;
  botToken?: string;
  chatId?: string;
  webPushEndpoint?: string;
  webPushAuth?: string;
  webPushP256dh?: string;
  events?: NotifyEventsPatch;
  minTurnDurationMs?: number;
  /** 通知深链使用的公开 PWA base URL(规范字段);必须绝对 http/https 且无 userinfo/query/fragment/token,空字符串清除覆盖。 */
  deepLinkBaseUrl?: string;
  /** 弃用兼容别名;新客户端必须改用 deepLinkBaseUrl,二者同现且 trim 后不一致为 bad_params。 */
  publicBaseUrl?: string;
  includePreview?: boolean;
}

/**
 * notify.config.get/save 的脱敏视图。秘密输入只用布尔/hint 表示;明确非秘密的 events、公开深链 base 与 VAPID 公钥可完整返回。
 * configured 表示所选 provider 必需字段齐全(与 enabled 无关)。URL hint 仅 scheme+host(绝不带 path/query),token/chat/signingSecret hint 至多末四位;lastTestError 也必须按同规则脱敏。
 */
export interface NotifyConfig {
  enabled: boolean;
  /** 未配置时缺省;configured=true 时必然存在。 */
  provider?: NotifyProvider;
  configured: boolean;
  hasWebhookUrl: boolean;
  webhookUrlHint?: string;
  hasSigningSecret: boolean;
  signingSecretHint?: string;
  hasBotToken: boolean;
  botTokenHint?: string;
  hasChatId: boolean;
  chatIdHint?: string;
  hasWebPushEndpoint: boolean;
  webPushEndpointHint?: string;
  hasWebPushAuth: boolean;
  hasWebPushP256dh: boolean;
  /** VAPID 公钥不是秘密;hostd 本地生成并保管私钥,PWA 用公钥创建当前单一 push subscription。 */
  webPushVapidPublicKey?: string;
  hasWebPushVapidKeyPair: boolean;
  events: NotifyEvents;
  minTurnDurationMs: number;
  includePreview: boolean;
  /** 非秘密且校验禁止凭据/query/fragment,因此可回读;仅为公开 PWA origin/path。 */
  deepLinkBaseUrl?: string;
  /** 弃用兼容回显,始终与 deepLinkBaseUrl 同值(或同空),供第一波 notify 客户端兼容。 */
  publicBaseUrl: string;
  updatedAt?: number;
  lastTestAt?: number;
  lastTestOk: boolean;
  lastTestError?: string;
}

export type NotifyConfigGetParams = Record<string, never>;

export interface NotifyConfigGetResult {
  config: NotifyConfig;
}

export interface NotifyConfigSaveParams extends CommandMeta {
  /** 必填且至少一个补丁字段;空对象属于 bad_params 而不是成功 no-op。 */
  config: NotifyConfigPatch;
}

export interface NotifyConfigSaveResult {
  ok: boolean;
  config: NotifyConfig;
}

/** notify.test 使用已保存配置发送固定测试文案;刻意不提供自由 message,避免成为内容隐蔽通道。 */
export type NotifyTestParams = CommandMeta;

export interface NotifyTestResult {
  ok: boolean;
  provider: NotifyProvider;
  /** 投递尝试完成时间(失败也有);latencyMs 为钳到非负的时钟耗时。 */
  sentAt: number;
  latencyMs: number;
  /** 脱敏投递错误,不含 endpoint path/query、signingSecret、token、chatId 或 push key。 */
  error?: string;
}

/** 事件流心跳 host 安全范围(毫秒);正数请求按闭区间钳制,0/缺省用默认值。 */
export const EventsHeartbeatDefaultMs = 20000;
export const EventsHeartbeatMinMs = 1000;
export const EventsHeartbeatMaxMs = 60000;

/** auth/authOk 是 relay 面向 WSS 的控制帧,subscribe 是浏览器上行重复控制帧;hostd yamux 已在认证隧道内,既不收 auth 也不发 authOk。 */
export const EventStreamFrameTypeAuth = 'auth' as const;
export const EventStreamFrameTypeAuthOK = 'authOk' as const;
export const EventStreamFrameTypeSubscribe = 'subscribe' as const;
export const EventStreamFrameTypeJournal = 'journal' as const;
export const EventStreamFrameTypeDelta = 'delta' as const;
export const EventStreamFrameTypeSnapshot = 'snapshot' as const;
export const EventStreamFrameTypeCatchUpDone = 'catchUpDone' as const;
export const EventStreamFrameTypeHeartbeat = 'heartbeat' as const;
export const EventStreamFrameTypeError = 'error' as const;
export type EventStreamFrameType =
  | typeof EventStreamFrameTypeAuth
  | typeof EventStreamFrameTypeAuthOK
  | typeof EventStreamFrameTypeSubscribe
  | typeof EventStreamFrameTypeJournal
  | typeof EventStreamFrameTypeDelta
  | typeof EventStreamFrameTypeSnapshot
  | typeof EventStreamFrameTypeCatchUpDone
  | typeof EventStreamFrameTypeHeartbeat
  | typeof EventStreamFrameTypeError;

export const EventStreamLiveMessageKindAgentMessage = 'agent_message' as const;
export const EventStreamLiveMessageKindAgentThought = 'agent_thought' as const;
export type EventStreamLiveMessageKind =
  | typeof EventStreamLiveMessageKindAgentMessage
  | typeof EventStreamLiveMessageKindAgentThought;

/**
 * 正在进行消息的瞬态合并前缀。它不是 durable journal、没有 seq;text 是 messageId 当前完整前缀,
 * 后续 delta 按流序续写、后续持久完成消息替换覆盖层;同 messageId 新 snapshot 必须替换而不是追加。
 */
export interface EventStreamLiveMessage {
  kind: EventStreamLiveMessageKind;
  messageId: string;
  text: string;
  updatedAt: number;
}

/**
 * 瞬态 coalesced 文本/思考增量。它在 durable journal 之外、没有 seq、绝不推进游标;
 * textDelta 按流序追加到 messageId 当前前缀且永远是纯文本。完成消息随后以同一稳定 messageId
 * 出现在 durable journal payload 中时,客户端用持久渲染替换瞬态覆盖层。
 */
export interface EventStreamDelta {
  turnId?: string;
  kind: EventStreamLiveMessageKind;
  messageId: string;
  textDelta: string;
  createdAt: number;
}

/** M1.5 重连设计的瞬态覆盖层:未来 coalesced 文本/思考增量可能尚未落 journal;绝不推进 sinceSeq 游标。 */
export interface EventStreamLiveSnapshot {
  activeTurnId?: string;
  messages: EventStreamLiveMessage[];
  generatedAt: number;
}

/**
 * 逻辑订阅头:始终是 relayd 打开 hostd yamux StreamKindEvents 后写入的首行 JSONL。
 * 浏览器 SSE/WSS 端点都是幂等 GET,因此标量订阅字段由 URL query 承载并作为权威输入;sessionId/sinceSeq 不是凭据,而 token 键明确禁止入 URL。
 * WSS 客户端可在 auth 后追加 subscribe 帧以前向兼容,但 relayd 只在每个字段与 URL 完全一致时接受;subscribe 帧不覆盖权威订阅。
 * sessionId 必填,sinceSeq 是客户端已应用的最后一个持久 seq,补发为开区间 seq>sinceSeq;<=0 表示从头完整补发,host 只能分页发送、不得按固定行数静默截断;
 * sinceSeq 超过当前 durable lastSeq 时无法无损服务,必须返回 terminal invalid_cursor 让客户端重建游标,而不是静默跳空;
 * heartbeatIntervalMs 为 0/缺省用 EventsHeartbeatDefaultMs,负数 bad_params,正数钳到 [EventsHeartbeatMinMs,EventsHeartbeatMaxMs];
 * includeSnapshot 请求存在的瞬态 live 覆盖层,绝不请求 HTML;主机级多会话订阅是未来扩展。
 */
export interface EventsSubscribeHead {
  kind: 'events';
  type?: typeof EventStreamFrameTypeSubscribe;
  sessionId: string;
  sinceSeq?: number;
  includeSnapshot?: boolean;
  heartbeatIntervalMs?: number;
}

/**
 * 浏览器 WSS 首帧认证。它的存在就是为了避免把 owner/device token 放入 query string、
 * URL 历史或日志;token 是 write-only 传输输入,relayd 不得落盘/记录,认证成功前不得打开/转发 host 事件流,
 * 首帧不是有效 auth 时必须关闭;hostd 收不到此帧。SSE 客户端应优先用 streaming fetch + Authorization header。
 */
export interface EventsWSSAuthFrame {
  type: typeof EventStreamFrameTypeAuth;
  token: string;
}

/**
 * 事件帧是服务端到客户端的统一 JSON 形状:hostd yamux JSONL 每行一个;WSS 服务端 text message 每个一个;
 * SSE 使用 `event:<type>` + `data:<同一 JSON>`。浏览器上行 auth/subscribe 使用专用类型而非本帧。journal 帧单发持久 event 且 lastSeq 必须等于 event.seq;
 * delta 帧单发瞬态文本增量;持久补发永远使用 journal 帧,不会被 snapshot 静默替代;订阅 includeSnapshot 时,
 * snapshot 用 live 承载瞬态覆盖层;这些形式都不是 HTML。
 * 同会话 durable seq 不回退;live snapshot 只是流中当前位置的覆盖层,绝不推进 durable 游标。
 * catchUpDone 是追平屏障,sinceSeq 是实际使用的非负游标,lastSeq 是补发开始选定的持久高水位;屏障前已发完 <=lastSeq 的全部订阅事件,之后 journal 是屏障后事件;
 * 新订阅的 delta 不得早于屏障,补发期间增量须折叠进 snapshot 或缓冲到屏障后;
 * 重连 snapshot(若存在)必须紧跟屏障且先于首个屏障后 journal/delta;heartbeat 的 lastSeq 是本流已发出的最新 durable seq,heartbeat 绝不改变游标。
 * error.message 必须是不含事件 payload、秘密或宿主机路径的固定诊断文本。
 * relayd 只能瞬时转发这些帧,严禁落盘/记录 Prompt、代码、Diff、图片或聊天正文。
 */
export interface EventStreamFrame {
  type: EventStreamFrameType;
  sessionId?: string;
  event?: JournalEvent;
  delta?: EventStreamDelta;
  live?: EventStreamLiveSnapshot;
  sinceSeq?: number;
  lastSeq?: number;
  serverTime: number;
  heartbeatIntervalMs?: number;
  code?: string;
  message?: string;
  terminal?: boolean;
}
