/** Shared wire types for the two remote transports (relayd/hostd and cloud controld). */

export interface CloudUser {
  id: string;
  name: string;
  email?: string;
  image?: string | null;
}

export interface CloudSession {
  token: string;
  jwt: string;
  expiresAt: string;
  user: CloudUser;
}

export interface CloudHost {
  hostId: string;
  id: string;
  name: string;
  online: boolean;
  organizationId: string;
  version?: string | null;
  platform?: string | null;
}

export interface CloudSessionRecord {
  sessionId: string;
  scopeId: string;
  harness: string;
  status: string;
  title?: string | null;
  updatedAt: number;
  live: boolean;
  closedAt?: number | null;
  /** chat-v3 会话行附加列:等待中的排队 prompt 数(host 投影维护)。 */
  queuedCount?: number;
  /** 会话绑定的 agent 侧原生 session id;恢复/锚定场景使用。 */
  harnessSessionId?: string | null;
  /** 启动会话的 host agent config id。 */
  agentConfigId?: string | null;
  /** journal epoch;会话每次重启/恢复会更换。 */
  epoch?: string;
  /** 用户主动关闭标记(host closedByUser 列)。 */
  closedByUser?: boolean;
}

export interface CloudWorkspace {
  id: string;
  name: string;
  projectId?: string | null;
  branch?: string | null;
  worktreePath?: string | null;
}

/** Additive installedChatAgents row used by cloud new-session UI. */
export interface CloudChatAgent {
  id: string;
  label: string;
  harness: string;
  agentConfigId?: string;
  custom?: boolean;
  available?: boolean;
  unavailableReason?: string;
}

export interface CloudCursor {
  epoch: string;
  seq: number;
}

export interface CloudItemBase {
  id: string;
  kind: string;
  startedAtMs: number;
  completedAtMs?: number;
  parentItemId?: string;
}

export interface CloudTextPart {
  type: 'text';
  text: string;
}

export interface CloudAttachmentPart {
  type: 'attachment';
  name: string;
  mimeType: string;
  attachmentId?: string;
  fileId?: string;
}

export interface CloudUserMessage extends CloudItemBase {
  kind: 'user_message';
  clientId?: string;
  content: Array<CloudTextPart | CloudAttachmentPart>;
  /** true 时该消息仍在 prompt 队列中等待发送(desktop 把它从平铺时间线排除,只在队列条中出现)。 */
  queued?: boolean;
  /** true 时该排队消息在发出前被用户移除;永不进入 agent,也不进时间线。 */
  discarded?: boolean;
  /** 'parent' 表示该消息由父会话代理转发而来(子代理会话场景)。 */
  from?: 'parent';
}

export interface CloudAgentMessage extends CloudItemBase {
  kind: 'agent_message';
  text: string;
}

export interface CloudReasoning extends CloudItemBase {
  kind: 'reasoning';
  text: string;
  summary?: string;
}

export interface CloudToolContent {
  type: 'text' | 'diff' | 'terminal';
  text?: string;
  path?: string;
  oldText?: string | null;
  newText?: string;
  deleted?: boolean;
  command?: string;
  output?: string;
  exitCode?: number;
}

export type CloudSubagentStatus = 'running' | 'idle' | 'stopped' | 'failed';

export interface CloudToolCall extends CloudItemBase {
  kind: 'tool_call';
  bodyOmitted?: boolean;
  title: string;
  toolKind: string;
  toolName: string;
  status: string;
  content: CloudToolContent[];
  rawInput?: unknown;
  rawOutput?: unknown;
  /** true 时该工具调用是一个子代理任务容器;子项经 parentItemId 链挂在它下面。 */
  subagent?: boolean;
  /** 子代理生命周期状态(running/idle/stopped/failed);非子代理缺省。 */
  subagentStatus?: CloudSubagentStatus;
  /** host 报告该子代理当前可 mid-turn steering。 */
  canSteer?: boolean;
  /** host 报告该后台任务/子代理当前可停止。 */
  canStop?: boolean;
  /** host 报告该子代理可转入后台运行。 */
  canBackground?: boolean;
}

export interface CloudPlan extends CloudItemBase {
  kind: 'plan';
  entries: Array<{ text: string; status: string }>;
}

/** elicitation 表单字段(host approval_request.form.fields 元素;schema 对齐 @superset/chat/protocol formFieldSchema)。 */
export interface CloudApprovalFormField {
  id: string;
  title?: string;
  description?: string;
  input: 'single' | 'multi' | 'text' | 'number' | 'integer' | 'boolean';
  required?: boolean;
  options?: Array<{ value: string; label: string; description?: string }>;
}

/**
 * elicitation 结构化提问载荷。agent 的 AskUserQuestion/elicitation.create
 * 经 host 落成 approval_request + form(此时不再携带 options);
 * 回答走 respondToApproval 的 {type:'form', values} decision。
 */
export interface CloudApprovalForm {
  message: string;
  fields: CloudApprovalFormField[];
}

export interface CloudApproval extends CloudItemBase {
  kind: 'approval_request';
  title: string;
  reason?: string;
  detail?: CloudToolContent[];
  status: 'pending' | 'answered' | 'stale';
  options?: Array<{ optionId: string; label: string; kind?: string }>;
  decision?: { type: string; optionId?: string; values?: Record<string, string | string[]> };
  /** 审批目标工具项 id(host approvalPlacement;无目标时为 null)。 */
  targetItemId?: string | null;
  /** elicitation 结构化提问;存在时该审批不是 4-option 简单审批。 */
  form?: CloudApprovalForm;
}

export interface CloudNotice extends CloudItemBase {
  kind: 'notice';
  noticeKind: string;
  text?: string;
}

export type CloudItem =
  | CloudUserMessage
  | CloudAgentMessage
  | CloudReasoning
  | CloudToolCall
  | CloudPlan
  | CloudApproval
  | CloudNotice
  | CloudItemBase;

/** turn 失败分类(host TURN_FAILURE_KINDS 枚举;未知/缺失时按 undefined 处理)。 */
export type CloudTurnFailureKind =
  | 'crashed'
  | 'timeout'
  | 'auth'
  | 'network'
  | 'model_unavailable'
  | 'context_too_long'
  | 'refused'
  | 'usage_limit'
  | 'session_lost'
  | 'host_stopped'
  | 'unknown';

export interface CloudTurnError {
  /** agent 自己的失败描述。 */
  message: string;
  kind?: CloudTurnFailureKind;
  /** turn 运行期间 agent 的 stderr 输出。 */
  detail?: string;
  /** auth 失败时重新登录该 agent 的终端命令。 */
  loginCommand?: string;
}

export interface CloudTurn {
  id: string;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  startedAtMs: number;
  completedAtMs?: number;
  /** failed/interrupted turn 的失败详情;running/completed 缺省。 */
  error?: CloudTurnError;
  usage?: {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    costUsd?: number;
    contextUsed?: number;
    contextSize?: number;
  };
  sessionUsage?: { contextUsed: number; contextSize: number; costUsd?: number };
}

/** 会话额度限制状态(host usageLimit 列;命中限额时整条记录存在,否则缺省)。 */
export interface CloudUsageLimit {
  hitAtMs: number;
  resetsAtMs?: number;
  /** true 时 host 会在额度重置时自动恢复会话。 */
  resumeAtReset?: boolean;
  /** resumeAtReset 生效时的自动恢复时间戳。 */
  resumesAtMs?: number;
  /** 命中的额度窗口标签(如 '5h' / 'weekly')。 */
  window?: string;
  /** 命中限额时的模型 id。 */
  model?: string;
}

export type CloudUsageLimitAction = 'resume' | 'dismiss' | 'resume_at_reset' | 'cancel_resume_at_reset';

/** 后台任务/子代理条目(host session state backgroundTasks[])。 */
export interface CloudBackgroundTask {
  id: string;
  kind: 'process' | 'subagent';
  name: string;
  detail?: string;
  parentId?: string;
  canStop: boolean;
  canSteer?: boolean;
  canBackground?: boolean;
  subagentStatus?: CloudSubagentStatus;
  startedAtMs: number;
}

export interface CloudSessionState {
  status: string;
  harness: string;
  title?: string;
  modeId?: string;
  modelId?: string;
  availableModes?: Array<{ id: string; label: string }>;
  availableCommands?: Array<{ name: string; description?: string }>;
  configOptions?: Array<{
    id: string;
    label: string;
    category?: string;
    currentValue?: string;
    options: Array<{ id: string; label: string; description?: string }>;
  }>;
  availableModels?: Array<{ id: string; label: string; description?: string }>;
  /** true 时 prompt 队列暂停(可能由限额或关机暂停引起,见 queuePausedBy*)。 */
  queuePaused?: boolean;
  /** true 时 host 允许对队列做增删改/暂停恢复操作。 */
  queueControls?: boolean;
  /** 会话当前命中的额度限制;未命中缺省。 */
  usageLimit?: CloudUsageLimit;
  queuePausedByLimit?: boolean;
  queuePausedByShutdown?: boolean;
  /** 存活的后台任务/子代理列表。 */
  backgroundTasks?: CloudBackgroundTask[];
  /** true 时 turn 已完成但仍有后台任务在运行(等待用户处理)。 */
  awaitingBackground?: boolean;
  /** 会话绑定的 agent 原生 session id(可能与请求恢复的 id 不同;加载失败会回退到新 session)。 */
  harnessSessionId?: string;
  /** host 上 agent 版本。 */
  agentVersion?: string;
}

export interface CloudDurableEvent {
  type: 'item';
  item: CloudItem;
  turnId: string;
}

export interface CloudTurnEvent {
  type: 'turn';
  turn: CloudTurn;
}

export interface CloudSessionEvent {
  type: 'session';
  session: CloudSessionState;
}

export type CloudEvent = CloudDurableEvent | CloudTurnEvent | CloudSessionEvent;

export interface CloudEnvelope {
  v: 1;
  sessionId: string;
  ts: number;
  cursor?: CloudCursor;
  event?: CloudEvent;
  /** 流式增量。type 通道:text / tool_input / terminal / background;text 通道可带 parentItemId(子代理内嵌文本)。 */
  delta?: { type: string; itemId: string; append: string; parentItemId?: string };
  reset?: { reason: string };
}

export interface CloudPageResult {
  ok: boolean;
  envelopes?: CloudEnvelope[];
  nextBefore?: CloudCursor | null;
  reset?: string;
}

export interface CloudUserEvent {
  type: string;
  [key: string]: unknown;
}

/** getQueue 返回的单条排队 prompt(host QueueState.prompts 元素)。 */
export interface CloudQueuePrompt {
  itemId: string;
  clientId?: string;
  /** 发送时将实际发给 agent 的内容(可能被 steer/update 修改)。 */
  content: Array<CloudTextPart | CloudAttachmentPart>;
  /** 用户最初输入的完整内容。 */
  fullContent: Array<CloudTextPart | CloudAttachmentPart>;
  queuedAtMs: number;
}

/** getQueue 查询结果(host GetQueueResult = QueueState & {live})。 */
export interface CloudQueueState {
  paused: boolean;
  prompts: CloudQueuePrompt[];
  /** true 时该会话当前有活跃 host 进程,队列操作实时生效。 */
  live: boolean;
}

/** getTurnChanges 单文件变更条目。 */
export interface CloudTurnChangedFile {
  path: string;
  status: 'added' | 'modified' | 'deleted';
  additions: number | null;
  deletions: number | null;
}

/** getTurnChanges 查询结果(host TurnChanges;turn 不存在时 host 返回 null)。 */
export interface CloudTurnChanges {
  root: string;
  before: string;
  after: string;
  files: CloudTurnChangedFile[];
  /** true 时该 turn 的改动与其它 turn 共享工作区文件(undo 可能被拒)。 */
  shared: boolean;
  live: boolean;
  undone: boolean;
  undoSkipped?: string[];
  committed: string[];
}

/** undoTurnFiles 结果(host TurnUndoResult union)。 */
export type CloudTurnUndoResult =
  | { status: 'undone'; restored: string[]; skipped: string[] }
  | { status: 'refused'; reason: 'busy' | 'head-moved' | 'missing' | 'shared' | 'unsupported' };

/** getOutline 单条 outline 条目(host 投影的 StoredItem 包装;tool_call 项缺省 body,置 bodyOmitted)。 */
export interface CloudOutlineItem {
  item: CloudItem;
  turnId: string;
}

/** SessionOutline:轻量全量会话快照(tool_call 不带 body,体经 getItemBodies 按需取)。 */
export interface CloudOutline {
  session: CloudSessionState | null;
  turns: CloudTurn[];
  items: CloudOutlineItem[];
  cursor: CloudCursor | null;
}

/** getOutline 查询结果(host OutlineResult union;reset 时客户端需按 reset 语义重读)。 */
export type CloudOutlineResult =
  | { ok: true; outline: CloudOutline }
  | { ok: false; reset: string };

/** forkSession/rewindSession 的 host 返回({sessionId, epoch};fork 可能返回 null 表示拒绝)。 */
export interface CloudForkResult {
  sessionId: string;
  epoch: string;
}

/** host decisionSchema 全 union(对齐 @superset/chat/protocol)。 */
export type CloudApprovalDecision =
  | { type: 'accept' }
  | { type: 'accept_for_session' }
  | { type: 'decline' }
  | { type: 'cancel' }
  | { type: 'option'; optionId: string }
  | { type: 'form'; values: Record<string, string | string[]> };

export interface RemoteTransport {
  readonly kind: 'control-cloud' | 'v2-hostd';
  listHosts(): Promise<CloudHost[]>;
  listSessions(hostId: string, limit?: number): Promise<CloudSessionRecord[]>;
  getSession(hostId: string, sessionId: string): Promise<{ session: CloudSessionRecord | null; cursor?: CloudCursor | null; live: boolean; lastError?: string }>;
  getItems(hostId: string, sessionId: string): Promise<CloudPageResult>;
  listWorkspaces(hostId: string): Promise<CloudWorkspace[]>;
  createSession(hostId: string, workspaceId: string, harness?: string, agentConfigId?: string): Promise<{ sessionId: string }>;
  prompt(hostId: string, sessionId: string, text: string): Promise<void>;
  cancelTurn(hostId: string, sessionId: string, turnId: string): Promise<void>;
  respondToApproval(hostId: string, sessionId: string, approvalId: string, optionId: string, optionKind?: string): Promise<void>;
  setMode(hostId: string, sessionId: string, modeId: string): Promise<void>;
  setConfigOption(hostId: string, sessionId: string, configId: string, value: string): Promise<void>;
  closeSession(hostId: string, sessionId: string): Promise<void>;
  renameHost(hostId: string, name: string): Promise<void>;
  deleteHost(hostId: string): Promise<void>;
  openStream(hostId: string, sessionId: string, since: CloudCursor | null, onEnvelope: (envelope: CloudEnvelope) => void, onError?: (error: string) => void): () => void;
  subscribeUserEvents(onEvent: (event: CloudUserEvent) => void): () => void;

  // ── chat-v3 Wave 3 补全:队列 / 限额 / 后台任务 / fork-rewind / undo / outline ──
  // commandId 入参可选:缺省由实现方生成 UUID;outbox 重放时必须传入原 commandId 以命中服务端幂等去重。

  /** 查询会话 prompt 队列快照(getSession 同输入;query)。 */
  getQueue(hostId: string, sessionId: string): Promise<CloudQueueState>;
  /** 移除排队 prompt(item 落成 discarded,不再进时间线)。 */
  removeQueuedPrompt(hostId: string, sessionId: string, itemId: string, commandId?: string): Promise<void>;
  /** 把排队 prompt 立即插入当前 turn(steer;原 queued 标记移除)。 */
  steerQueuedPrompt(hostId: string, sessionId: string, itemId: string, commandId?: string): Promise<void>;
  /** 编辑排队 prompt 内容(至少需要 1 个 content part)。 */
  updateQueuedPrompt(hostId: string, sessionId: string, itemId: string, content: Array<CloudTextPart | CloudAttachmentPart>, commandId?: string): Promise<void>;
  /** 恢复暂停的 prompt 队列。 */
  resumeQueue(hostId: string, sessionId: string, commandId?: string): Promise<void>;
  /** 响应额度限制:resume 立即继续 / dismiss 消除通知 / resume_at_reset 预约重置后自动恢复 / cancel_resume_at_reset 取消预约。 */
  respondToUsageLimit(hostId: string, sessionId: string, action: CloudUsageLimitAction, commandId?: string): Promise<void>;
  /** 停止后台任务/子代理;返回 true 表示停止成功(host 直返 boolean)。 */
  stopBackgroundTask(hostId: string, sessionId: string, taskId: string, commandId?: string): Promise<boolean>;
  /** 向运行中的子代理注入 mid-turn steering;result 'finished' 表示子代理已结束、steer 未生效。 */
  steerSubagent(hostId: string, sessionId: string, taskId: string, content: Array<CloudTextPart | CloudAttachmentPart>, commandId?: string): Promise<{ result: 'steered' | 'finished' }>;
  /** 把前台子代理转入后台运行;result 'refused' 表示 host 拒绝(如已完成)。 */
  backgroundSubagent(hostId: string, sessionId: string, taskId: string, commandId?: string): Promise<{ result: 'moved' | 'refused' }>;
  /** elicitation/表单审批回答(decision {type:'form', values});4-option 审批仍走 respondToApproval。 */
  respondToApprovalForm(hostId: string, sessionId: string, approvalId: string, values: Record<string, string | string[]>, commandId?: string): Promise<void>;
  /**
   * 通用审批 decision 原语(host decisionSchema 全 union:accept/accept_for_session/
   * decline/cancel/option/form)。窄化方法(respondToApproval/cancelApproval/
   * respondToApprovalForm)覆盖不到的形态(如表单审批的 decline)走这里。
   */
  respondToApprovalDecision(hostId: string, sessionId: string, approvalId: string, decision: CloudApprovalDecision, commandId?: string): Promise<void>;
  /** 派生新会话(fork);host 拒绝(如不可 fork)时返回 null。 */
  forkSession(hostId: string, sessionId: string, workspaceId: string, options?: { fromItemId?: string; harness?: string }, commandId?: string): Promise<CloudForkResult | null>;
  /** 回溯会话:新会话持有 itemId 之前的对话并发送 prompt。 */
  rewindSession(hostId: string, sessionId: string, workspaceId: string, input: { itemId: string; prompt: string; handoffPrompt?: string; modeId?: string; modelId?: string }, commandId?: string): Promise<CloudForkResult>;
  /** 撤销 turn 改动的文件(paths 至少 1 条)。 */
  undoTurnFiles(hostId: string, sessionId: string, workspaceId: string, turnId: string, paths: string[], options?: { anchorItemIds?: string[] }, commandId?: string): Promise<CloudTurnUndoResult>;
  /** 查询 turn 的文件改动;turn 不存在或 workspace 不属于该会话时返回 null。 */
  getTurnChanges(hostId: string, sessionId: string, workspaceId: string, turnId: string, options?: { live?: boolean; anchorItemIds?: string[] }): Promise<CloudTurnChanges | null>;
  /** 轻量全量会话快照(tool_call 无 body);供 attention inbox / 跨会话扫描使用。 */
  getOutline(hostId: string, sessionId: string, options?: { nestedSubagents?: boolean }): Promise<CloudOutlineResult>;
}
