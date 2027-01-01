import type { EventKind, JournalEvent, NormalizedEvent, PermissionOption, ToolCallEvent, UsageEvent } from './types';
import { parseJournalPayload } from './types';

/**
 * M1 聊天视图模型 — 把 journal 事件流折叠成 UI 可直接渲染的条目。
 * 聚合规则镜像 H5 演示(design/mobile-h5-demo.html §"事件→UI")与设计 §6.3-6:
 *   chunk→message 合并、tool_call 状态补丁、plan 步骤补丁、
 *   pending 审批表、usage/mode/config 会话态。
 * 纯函数、无副作用:buildChatViewModel(全量 entries) 每次轮询批后重算即可
 * (单批事件量小,重算成本可忽略;流式防抖由组件层负责)。
 * 流式增量路径走 ChatAggregator(见文件末尾):只折叠新事件、稳定未受影响条目引用;
 * prepend 向上分页时按 bounded journal 历史全量重建并按 key reconcile。
 */

export interface ConfigOptionValue {
  id: string;
  label: string;
}

/**
 * 用户消息图片的最小 UI 形状。字段与 Wave 2 媒体附件模型结构兼容,
 * 但本文件刻意不依赖 media.ts,避免视图模型层反向依赖上传实现。
 * width/height 未知时编码为 0;size 未知时按 base64 长度估算,仍无法确定则为 0。
 */
export interface UserMessageImage {
  id: string;
  name: string;
  width: number;
  height: number;
  size: number;
  mimeType: string;
  base64?: string;
  previewUrl?: string;
  status?: string;
  error?: string;
}

/** 乐观发送状态预留:SA-22/26 可在本地消息上写入排队/发送/重试/成败状态。 */
export type UserMessageSendState = 'pending' | 'sending' | 'retrying' | 'sent' | 'failed';

export interface UserMessageItem {
  type: 'user_message';
  key: string;
  messageId: string;
  text: string;
  ts: number;
  /** 仅当 journal/本地乐观条目确实带图片时出现;无图片老事件保持原对象形状。 */
  images?: UserMessageImage[];
  /** 本地乐观发送/重试预留;journal 已落盘的普通消息不主动填。 */
  sendState?: UserMessageSendState;
  error?: string;
  /** chat-v3:true 表示该消息仍在 prompt 队列中等待发送,尚未进入 agent;消费后该标记消失。 */
  queued?: boolean;
}

export interface AgentMessageItem {
  type: 'agent_message';
  key: string;
  messageId: string;
  text: string;
  streaming: boolean;
  ts: number;
  /** chat-v3 嵌套子项链路:该消息归属的父工具项 id(子代理内部消息);顶层消息缺省。 */
  parentItemId?: string;
}

export interface ThoughtItem {
  type: 'thought';
  key: string;
  messageId: string;
  text: string;
  streaming: boolean;
  ts: number;
  /** chat-v3 嵌套子项链路:该思考归属的父工具项 id;顶层思考缺省。 */
  parentItemId?: string;
}

export interface ToolItem {
  type: 'tool';
  key: string;
  toolCallId: string;
  name: string;
  title: string;
  toolKind: string;
  status: string;
  rawInput: string;
  rawOutput: string;
  contentLines: string[];
  ts: number;
  /** journal 行盖戳的 turnId;旧 hostd 或孤儿事件可缺省。 */
  turnId?: string;
  /** 该工具任一事件为 blob-backed/placeholder 时为 true。 */
  hasBlob?: boolean;
  /** 最近一次 blob-backed journal 事件 seq,供按需 journal.blob 拉取。 */
  blobSeq?: number;
  /** turn_failed/turn_cancelled/process_exit 后仍未终态的工具为 true。 */
  interrupted?: boolean;
  /** chat-v3:true 表示该工具调用是子代理任务容器,子项经 parentItemId 挂在它下面。 */
  subagent?: boolean;
  /** 子代理生命周期状态(running/idle/stopped/failed);非子代理缺省。 */
  subagentStatus?: string;
  /** host 报告该子代理当前可 mid-turn steering。 */
  canSteer?: boolean;
  /** host 报告该任务/子代理当前可停止。 */
  canStop?: boolean;
  /** host 报告该子代理可转入后台运行。 */
  canBackground?: boolean;
  /** chat-v3 嵌套子项链路:该工具归属的父工具项 id(嵌套子代理工具);顶层工具缺省。 */
  parentItemId?: string;
}

/**
 * 同一 turn 中连续 3 个及以上工具卡折叠出的稳定引用组。
 * tools 保留原始顺序与原始 ToolItem 引用,UI 展开时无需再反解组。
 */
export interface ToolGroupItem {
  type: 'tool_group';
  key: string;
  turnId?: string;
  toolCount: number;
  /** 以工具原始 status 为 key 的计数汇总,例如 {completed:2,in_progress:1}。 */
  statusCounts: Record<string, number>;
  firstTs: number;
  lastTs: number;
  /** 与 StreamItem 的常规 ts 对齐,等于 firstTs。 */
  ts: number;
  tools: ToolItem[];
  steps?: (ToolItem | ThoughtItem)[];
}

export interface PlanStep {
  id: string;
  text: string;
  status: string;
}

export interface PlanItem {
  type: 'plan';
  key: string;
  planId: string;
  steps: PlanStep[];
  ts: number;
}

export interface NoticeItem {
  type: 'notice';
  key: string;
  level: 'info' | 'warning' | 'error';
  text: string;
  subagentSessionId?: string;
  ts: number;
}

export interface UnknownItem {
  type: 'unknown';
  key: string;
  variant: string;
  rawText: string;
  ts: number;
}

/** elicitation 结构化提问的单个字段(镜像 chat-v3 approval_request.form.fields 线格式)。 */
export interface ApprovalFormField {
  id: string;
  title?: string;
  description?: string;
  input: 'single' | 'multi' | 'text' | 'number' | 'integer' | 'boolean';
  required?: boolean;
  options?: Array<{ value: string; label: string; description?: string }>;
}

/**
 * elicitation 结构化提问载荷。chat-v3 里 elicitation 不是独立 item kind,
 * 而是带 form 的 approval_request;回答走 respondToApproval 的
 * {type:'form', values} decision,与 4-option 审批走同一审批 id。
 */
export interface ApprovalForm {
  message: string;
  fields: ApprovalFormField[];
}

export interface ApprovalItem {
  type: 'approval';
  key: string;
  /** 事件本身携带的契约级 opaque approvalId;无显式 approvalId 时为空,绝不从 requestId 合成。 */
  approvalId: string;
  /** true 表示事件本身携带契约级 approvalId;false/undefined 表示只能走 legacy requestId 关联。 */
  hasExplicitApprovalId?: boolean;
  /** legacy ACP JSON-RPC id;必须保留 JSON string/number 类型,缺省时为 undefined。 */
  requestId?: string | number;
  title: string;
  description: string;
  options: PermissionOption[];
  state: 'pending' | 'answered' | 'stale';
  chosen?: { optionId: string; name: string };
  ts: number;
  /** chat-v3 elicitation 结构化提问;存在时该审批不是简单 4-option 审批,需表单式回答。 */
  form?: ApprovalForm;
  /** chat-v3 审批目标工具项 id(host approvalPlacement);无目标时缺省。 */
  targetItemId?: string;
  /** chat-v3 嵌套子项链路:嵌套审批仍平铺渲染(与 desktop 一致),该字段仅供 inspector 分组。 */
  parentItemId?: string;
  /**
   * host 审批决策的透传投影(answered 时存在)。option 决策见 chosen;
   * 该字段主要服务 form 决策:ElicitationCard 据此如实回显已提交 values,
   * 缺失时组件降级为通用"已处理"提示,绝不伪造提交内容。
   */
  decision?: { type: string; optionId?: string; values?: Record<string, string | string[]> };
}

export type StreamItem = UserMessageItem | AgentMessageItem | ThoughtItem | ToolItem | ToolGroupItem | PlanItem | NoticeItem | UnknownItem | ApprovalItem;

export interface ConfigOption {
  id: string;
  label: string;
  values: ConfigOptionValue[];
  currentId: string | null;
}

/** chat-v3 排队 prompt 视图形状中附件 part 的结构化投影。 */
export interface QueuedPromptAttachment {
  type: 'attachment';
  name: string;
  mimeType: string;
  attachmentId?: string;
  fileId?: string;
}

/** chat-v3 排队 prompt 的视图形状(供 PromptQueueBar;源自 queued user_message 项的投影)。 */
export interface QueuedPromptView {
  itemId: string;
  clientId?: string;
  /** 全部 text part 拼接的预览文本;附件不计入。 */
  text: string;
  /**
   * 原始 content parts 的结构化投影(text + attachment),供 updateQueuedPrompt
   * 重组完整 UserContent[] —— 只用 text 重建会把附件静默丢弃或把 '📎 name'
   * 伪行当成用户输入写回。渲染侧仍应使用 text/附件展示字段,而非直接渲染 raw parts。
   */
  content: Array<{ type: 'text'; text: string } | QueuedPromptAttachment>;
  queuedAtMs: number;
}

/** 会话命中的额度限制(chat-v3 session.usageLimit 投影)。 */
export interface UsageLimitView {
  hitAtMs: number;
  resetsAtMs?: number;
  resumeAtReset?: boolean;
  resumesAtMs?: number;
  window?: string;
  model?: string;
}

/** 后台任务/子代理条目(chat-v3 session.backgroundTasks[] 投影)。 */
export interface BackgroundTaskView {
  id: string;
  kind: 'process' | 'subagent';
  name: string;
  detail?: string;
  parentId?: string;
  canStop: boolean;
  canSteer?: boolean;
  canBackground?: boolean;
  subagentStatus?: string;
  startedAtMs: number;
}

/** turn 失败详情(chat-v3 turn.error 投影)。 */
export interface TurnErrorView {
  message: string;
  kind?: string;
  detail?: string;
  loginCommand?: string;
}

export interface ChatViewModel {
  items: StreamItem[];
  lastSeq: number;
  usage: UsageEvent | null;
  modeId: string | null;
  sessionTitle: string | null;
  availableCommands: string[];
  configOptions: ConfigOption[];
  /** 所有仍处于 pending 的审批,按 createdAt/seq 稳定升序;空时恒为 []。 */
  pendingApprovals: ApprovalItem[];
  /** 兼容别名:始终等于 pendingApprovals[0] ?? null。 */
  pendingApproval: ApprovalItem | null;
  turnActive: boolean;

  // ── chat-v3 Wave 3 附加投影(全部可选;legacy v2-hostd 投影不填) ──────────

  /** 仍在队列等待发送的 prompt(queued user_message;discarded 从不出现)。 */
  queuedPrompts?: QueuedPromptView[];
  /** true 时 prompt 队列暂停。 */
  queuePaused?: boolean;
  /** true 时 host 允许队列增删改/暂停恢复操作。 */
  queueControls?: boolean;
  /** 会话当前命中的额度限制;未命中缺省。 */
  usageLimit?: UsageLimitView;
  queuePausedByLimit?: boolean;
  queuePausedByShutdown?: boolean;
  /** 存活的后台任务/子代理。 */
  backgroundTasks?: BackgroundTaskView[];
  /** true 时 turn 已完成但仍有后台任务运行。 */
  awaitingBackground?: boolean;
  /** chat-v3 会话状态原文(starting/running/awaiting_input/idle/not_loaded/offline/dead)。 */
  sessionStatus?: string;
  /** 最近一个 turn 的状态(running/completed/failed/interrupted)。 */
  turnStatus?: string;
  /** 最近一个 turn 的失败详情;非失败 turn 缺省。 */
  turnError?: TurnErrorView;
}

const NOTICE_LEVELS = ['info', 'warning', 'error'] as const;
const KNOWN_EVENT_KINDS = new Set<string>([
  'agent_message_chunk',
  'agent_thought_chunk',
  'user_message_chunk',
  'agent_message',
  'agent_thought',
  'user_message',
  'tool_call',
  'tool_call_update',
  'tool_call_content_chunk',
  'plan',
  'plan_update',
  'usage_update',
  'current_mode_update',
  'config_option_update',
  'available_commands_update',
  'session_info_update',
  'notice',
  'permission_request',
  'server_request_cancelled',
  'unknown_update',
  'user_prompt',
  'turn_completed',
  'turn_failed',
  'turn_cancelled',
  'permission_resolved',
  'permission_cancelled',
  'process_exit',
  'session_started',
  'session_resumed',
  'spawn_failed',
]);
const NO_COMMANDS: string[] = [];
const NO_APPROVALS: ApprovalItem[] = [];
const NO_IMAGES: UserMessageImage[] = [];

/** prepend 全量重建保留的 journal 事件上限;普通分页窗口远小于该值。 */
export const ChatAggregatorDefaultHistoryLimit = 5000;

function asRecord(value: unknown): Record<string, any> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, any>) : undefined;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  const aArray = Array.isArray(a);
  const bArray = Array.isArray(b);
  if (aArray !== bArray) {
    return false;
  }
  if (aArray && bArray) {
    if (a.length !== b.length) {
      return false;
    }
    for (let index = 0; index < a.length; index += 1) {
      if (!deepEqual(a[index], b[index])) {
        return false;
      }
    }
    return true;
  }
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const aKeys = Object.keys(aRecord);
  const bKeys = Object.keys(bRecord);
  if (aKeys.length !== bKeys.length) {
    return false;
  }
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bRecord, key) || !deepEqual(aRecord[key], bRecord[key])) {
      return false;
    }
  }
  return true;
}

function shallowArrayEqual<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) {
    return true;
  }
  if (a.length !== b.length) {
    return false;
  }
  for (let index = 0; index < a.length; index += 1) {
    if (!Object.is(a[index], b[index])) {
      return false;
    }
  }
  return true;
}

function condense(value: unknown): string {
  if (value === undefined || value === null) {
    return '';
  }
  if (typeof value === 'string') {
    return value;
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function idString(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  return '';
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return undefined;
}

/**
 * blob-backed 行在 journal.before 中是空 payload 元数据。此时 eventType 仍是
 * 可信分类,不能按未知 JSON 把工具补丁丢掉;其它畸形 inline payload 仍走旧 unknown 兜底。
 */
function parseViewJournalPayload(entry: JournalEvent): NormalizedEvent {
  const parsed = parseJournalPayload(entry);
  if (parsed.kind === 'unknown_update' && entry.payloadJson.trim() === '' && entry.hasBlob === true && KNOWN_EVENT_KINDS.has(entry.eventType)) {
    return { kind: entry.eventType as EventKind, raw: {} };
  }
  return parsed;
}

function payloadRecord(ev: NormalizedEvent): Record<string, any> | undefined {
  return asRecord(ev);
}

function isBlobBackedEvent(entry: JournalEvent, ev: NormalizedEvent): boolean {
  const own = payloadRecord(ev);
  return entry.hasBlob === true || own?.hasBlob === true || own?.blobPlaceholder === true;
}

function blobPreview(ev: NormalizedEvent): string {
  const preview = payloadRecord(ev)?.preview;
  return typeof preview === 'string' ? preview : '';
}

/** journal.since 大 blob placeholder 的 preview 是原始 payload 前缀,尽量恢复早期短字符串字段。 */
function minedPreviewString(preview: string, field: string): string {
  if (!preview) {
    return '';
  }
  const pattern = new RegExp(`"${field}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`);
  const match = pattern.exec(preview);
  if (!match) {
    return '';
  }
  try {
    const decoded: unknown = JSON.parse(`"${match[1]}"`);
    return typeof decoded === 'string' ? decoded : '';
  } catch {
    return match[1];
  }
}

/**
 * blob placeholder 没有结构化 toolCall 对象,但 preview 是原 payload 前缀;
 * toolCallId/title/name/kind/status 这类早出现且通常很短的字段可以安全恢复。
 * rawInput/rawOutput 可能是被截断的大字段,刻意不做半截解析。
 */
function toolCallView(ev: NormalizedEvent): ToolCallEvent | undefined {
  if (ev.toolCall) {
    return ev.toolCall;
  }
  const preview = blobPreview(ev);
  if (!preview) {
    return undefined;
  }
  const nestedStart = preview.indexOf('"toolCall"');
  const scopedPreview = nestedStart >= 0 ? preview.slice(nestedStart) : preview;
  const call: ToolCallEvent = { toolCallId: minedPreviewString(scopedPreview, 'toolCallId') };
  const title = minedPreviewString(scopedPreview, 'title');
  const name = minedPreviewString(scopedPreview, 'name');
  const kind = minedPreviewString(scopedPreview, 'kind');
  const status = minedPreviewString(scopedPreview, 'status');
  if (title) {
    call.title = title;
  }
  if (name) {
    call.name = name;
  }
  if (kind) {
    call.kind = kind;
  }
  if (status) {
    call.status = status;
  }
  return call;
}

/** 内容块数组:user_prompt 在 payload 顶层,user_message 在 normalized raw.content。单个 content 对象也按一块处理。 */
function contentBlocks(ev: NormalizedEvent): unknown[] {
  const own = payloadRecord(ev);
  const raw = asRecord(ev.raw);
  const content = own?.content !== undefined ? own.content : raw?.content;
  if (Array.isArray(content)) {
    return content;
  }
  if (content && typeof content === 'object') {
    return [content];
  }
  return [];
}

function textFromContentBlocks(blocks: unknown[]): string {
  return blocks.map((block) => (asRecord(block)?.type === 'text' ? String(asRecord(block)?.text ?? '') : '')).join('');
}

/** chunk 变体的增量文本:content 只进 raw(镜像 demo normalize 注释)。 */
function chunkText(ev: NormalizedEvent): string {
  if (typeof ev.text === 'string') {
    return ev.text;
  }
  const raw = asRecord(ev.raw);
  const content = asRecord(raw?.content);
  return typeof content?.text === 'string' ? content.text : '';
}

/** 整条消息的文本:content 块数组过滤 text 块拼接。 */
function wholeText(ev: NormalizedEvent): string {
  if (typeof ev.text === 'string' && ev.text) {
    return ev.text;
  }
  const blocks = contentBlocks(ev);
  if (blocks.length > 0) {
    return textFromContentBlocks(blocks);
  }
  const raw = asRecord(ev.raw);
  const content = asRecord(raw?.content);
  return typeof content?.text === 'string' ? content.text : '';
}

function estimateBase64Bytes(value: string | undefined): number {
  if (!value) {
    return 0;
  }
  const compact = value.replace(/\s+/g, '');
  if (!compact) {
    return 0;
  }
  const padding = compact.endsWith('==') ? 2 : compact.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((compact.length * 3) / 4) - padding);
}

/**
 * 提取 ACP image content block。线格式标准字段是 {mimeType,data},
 * 本地上传预览模型常用 base64/previewUrl/name/width/height/size,两者都宽松接受。
 */
function extractImageBlocks(ev: NormalizedEvent, fallbackId: string): UserMessageImage[] {
  const blocks = contentBlocks(ev);
  if (blocks.length === 0) {
    return [];
  }
  const images: UserMessageImage[] = [];
  let imageIndex = 0;
  for (const block of blocks) {
    const record = asRecord(block);
    if (!record) {
      continue;
    }
    const type = typeof record.type === 'string' ? record.type : '';
    const base64 = typeof record.base64 === 'string' ? record.base64 : typeof record.data === 'string' ? record.data : undefined;
    const mimeType = typeof record.mimeType === 'string' && record.mimeType ? record.mimeType : typeof record.mediaType === 'string' ? record.mediaType : '';
    const implicitImage = type === '' && base64 !== undefined && mimeType.startsWith('image/');
    if (type !== 'image' && !implicitImage) {
      continue;
    }
    const width = finiteNumber(record.width) ?? 0;
    const height = finiteNumber(record.height) ?? 0;
    const size = finiteNumber(record.size) ?? finiteNumber(record.sizeBytes) ?? estimateBase64Bytes(base64);
    const image: UserMessageImage = {
      id: idString(record.id) || `${fallbackId}:image:${imageIndex}`,
      name: idString(record.name) || idString(record.fileName) || `image-${imageIndex + 1}`,
      width,
      height,
      size,
      mimeType: mimeType || 'image/*',
    };
    if (base64 !== undefined) {
      image.base64 = base64;
    }
    const previewUrl = idString(record.previewUrl) || idString(record.url) || idString(record.uri);
    if (previewUrl) {
      image.previewUrl = previewUrl;
    }
    if (typeof record.status === 'string' && record.status) {
      image.status = record.status;
    }
    if (typeof record.error === 'string' && record.error) {
      image.error = record.error;
    }
    images.push(image);
    imageIndex += 1;
  }
  return images;
}

function mergeImageLists(base: UserMessageImage[], incoming: UserMessageImage[]): UserMessageImage[] {
  if (incoming.length === 0) {
    return base;
  }
  let changed = false;
  const merged = [...base];
  for (const image of incoming) {
    const index = merged.findIndex((candidate) => candidate.id === image.id);
    if (index < 0) {
      merged.push(image);
      changed = true;
    } else if (!deepEqual(merged[index], image)) {
      merged[index] = image;
      changed = true;
    }
  }
  return changed ? merged : base;
}

/** plan 载荷宽松解析:{plan:{id,entries:[{id,content,status}]}} 或平铺。 */
function planPayload(ev: NormalizedEvent): { planId: string; steps: PlanStep[] } {
  const raw = asRecord(ev.raw);
  const plan = asRecord(raw?.plan) ?? raw;
  const planId = typeof plan?.id === 'string' ? plan.id : ev.messageId ?? 'plan';
  const entries = Array.isArray(plan?.entries) ? plan.entries : Array.isArray(plan?.steps) ? plan.steps : [];
  const steps: PlanStep[] = entries.map((entry: unknown, index: number) => {
    const record = asRecord(entry) ?? {};
    return {
      id: typeof record.id === 'string' ? record.id : String(index),
      text: typeof record.content === 'string' ? record.content : typeof record.text === 'string' ? record.text : '',
      status: typeof record.status === 'string' ? record.status : 'pending',
    };
  });
  return { planId, steps };
}

/** config_option_update 宽松解析:{optionId,label,values,current}。 */
function configPayload(ev: NormalizedEvent): ConfigOption | null {
  const raw = asRecord(ev.raw) ?? {};
  const id = typeof raw.optionId === 'string' ? raw.optionId : typeof ev.modeId === 'string' ? ev.modeId : '';
  if (!id) {
    return null;
  }
  const values: ConfigOptionValue[] = Array.isArray(raw.values)
    ? (raw.values as unknown[]).map((value: unknown) => {
        const record = asRecord(value) ?? {};
        return {
          id: typeof record.id === 'string' ? record.id : String(record.value ?? ''),
          label: typeof record.label === 'string' ? record.label : String(record.id ?? record.value ?? ''),
        };
      })
    : [];
  const currentId =
    typeof raw.current === 'string'
      ? raw.current
      : typeof raw.currentId === 'string'
        ? raw.currentId
        : typeof raw.currentValue === 'string'
          ? raw.currentValue
          : null;
  return {
    id,
    label: typeof raw.label === 'string' ? raw.label : id,
    values,
    currentId,
  };
}

function noticePayload(ev: NormalizedEvent): { level: 'info' | 'warning' | 'error'; text: string } {
  const raw = asRecord(ev.raw) ?? {};
  const candidate = raw.level ?? raw.noticeKind ?? raw.severity ?? raw.kind;
  const level = NOTICE_LEVELS.includes(candidate as (typeof NOTICE_LEVELS)[number]) ? (candidate as 'info' | 'warning' | 'error') : 'info';
  const text = typeof ev.text === 'string' && ev.text ? ev.text : typeof raw.text === 'string' ? raw.text : typeof raw.message === 'string' ? raw.message : '';
  return { level, text };
}

/**
 * available_commands_update 宽松解析(P1-7):真实 ACP(opencode 等)上报的是
 * raw.availableCommands: [{name, description?}],旧 mock 是 raw.commands: string[];
 * 两种形态都要识别,裸命令名补前导 `/`。
 */
function commandsPayload(ev: NormalizedEvent): string[] | null {
  const raw = asRecord(ev.raw) ?? {};
  const withSlash = (name: string): string => (name.startsWith('/') ? name : `/${name}`);
  if (Array.isArray(raw.availableCommands)) {
    return (raw.availableCommands as unknown[])
      .map((entry) => {
        if (typeof entry === 'string') {
          return entry ? withSlash(entry) : '';
        }
        const record = asRecord(entry) ?? {};
        const name = typeof record.name === 'string' ? record.name : '';
        return name ? withSlash(name) : '';
      })
      .filter((name) => name !== '');
  }
  if (Array.isArray(raw.commands)) {
    return (raw.commands as unknown[])
      .map((command) => String(command))
      .filter((name) => name !== '');
  }
  return null;
}

/**
 * 工具输出解包(P2-3):rawOutput 可能是纯文本、JSON 字符串化文本,或
 * {output, error} 包装对象;统一拆成可换行渲染的纯文本,不再展示转义 JSON。
 */
function condenseToolOutput(value: unknown): string {
  if (value === undefined || value === null) {
    return '';
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
      try {
        const unwrapped: unknown = JSON.parse(trimmed);
        if (typeof unwrapped === 'string') {
          return unwrapped;
        }
      } catch {
        /* 不是 JSON 字符串字面量,按原文展示 */
      }
    }
    return value;
  }
  const record = asRecord(value);
  if (record) {
    const output = typeof record.output === 'string' ? record.output : '';
    const error = typeof record.error === 'string' ? record.error : '';
    if (output || error) {
      if (output && error) {
        return `${output}\nERROR: ${error}`;
      }
      return output || `ERROR: ${error}`;
    }
  }
  return condense(value);
}

interface ApprovalIds {
  approvalId: string;
  requestId?: string | number;
  hasExplicitApprovalId?: boolean;
}

function approvalIdValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function firstApprovalId(...values: unknown[]): string {
  for (const value of values) {
    const id = approvalIdValue(value);
    if (id !== '') {
      return id;
    }
  }
  return '';
}

function approvalRequestIdValue(value: unknown): string | number | undefined {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  return undefined;
}

function firstApprovalRequestId(...values: unknown[]): string | number | undefined {
  for (const value of values) {
    const id = approvalRequestIdValue(value);
    if (id !== undefined) {
      return id;
    }
  }
  return undefined;
}

function legacyApprovalKey(requestId: string | number): string {
  return `approval:legacy:${typeof requestId}:${JSON.stringify(requestId)}`;
}

/** permission_request 的标识:approvalId 优先,requestId 仅为 legacy 关联,且保留 JSON 类型。 */
function permissionRequestIds(ev: NormalizedEvent, seq: number): ApprovalIds & { key: string } {
  const raw = asRecord(ev.raw) ?? {};
  const own = payloadRecord(ev) ?? {};
  const nested = asRecord(raw.permission) ?? {};
  const approvalId = firstApprovalId(ev.approvalId, ev.permission?.approvalId, raw.approvalId, nested.approvalId);
  const requestId = firstApprovalRequestId(ev.permission?.requestId, raw.requestId, nested.requestId, own.requestId);
  const key = approvalId !== '' ? `approval:opaque:${approvalId}` : requestId !== undefined ? legacyApprovalKey(requestId) : `approval:seq:${seq}`;
  return {
    approvalId,
    requestId,
    hasExplicitApprovalId: approvalId !== '',
    key,
  };
}

/** resolved/cancelled/cancel_request 的目标标识;返回值保持 approvalId/requestId 两个命名空间分离。 */
function approvalTargetIds(ev: NormalizedEvent): ApprovalIds {
  const raw = asRecord(ev.raw) ?? {};
  const own = payloadRecord(ev) ?? {};
  const nested = asRecord(raw.permission) ?? {};
  return {
    approvalId: firstApprovalId(ev.approvalId, raw.approvalId, nested.approvalId, own.approvalId),
    requestId: firstApprovalRequestId(ev.cancelledRequestId, raw.cancelledRequestId, raw.requestId, nested.requestId, own.requestId),
  };
}

function matchingApprovalKeys(approvals: Map<string, ApprovalItem>, target: ApprovalIds): string[] {
  const exactApproval: string[] = [];
  if (target.approvalId !== '') {
    for (const [key, item] of approvals) {
      if (item.state === 'pending' && item.hasExplicitApprovalId === true && item.approvalId === target.approvalId) {
        exactApproval.push(key);
      }
    }
    if (exactApproval.length > 0) {
      return exactApproval;
    }
  }

  const legacyMatches: string[] = [];
  if (target.requestId !== undefined) {
    for (const [key, item] of approvals) {
      if (item.state === 'pending' && item.requestId !== undefined && typeof item.requestId === typeof target.requestId && item.requestId === target.requestId) {
        legacyMatches.push(key);
      }
    }
  }
  return legacyMatches;
}

function permissionOptionsFrom(ev: NormalizedEvent): PermissionOption[] {
  if (ev.permission?.options) {
    return ev.permission.options;
  }
  const raw = asRecord(ev.raw) ?? {};
  return Array.isArray(raw.options) ? (raw.options as PermissionOption[]) : [];
}

function normalizedStatus(status: string): string {
  return status.trim().toLowerCase();
}

function isInterruptedStatus(status: string): boolean {
  const normalized = normalizedStatus(status);
  return normalized === 'interrupted' || normalized === 'cancelled' || normalized === 'canceled';
}

function isFinalToolStatus(status: string): boolean {
  const normalized = normalizedStatus(status);
  return (
    normalized === 'completed' ||
    normalized === 'complete' ||
    normalized === 'success' ||
    normalized === 'succeeded' ||
    normalized === 'done' ||
    normalized === 'failed' ||
    normalized === 'failure' ||
    normalized === 'error' ||
    normalized === 'cancelled' ||
    normalized === 'canceled' ||
    normalized === 'interrupted' ||
    normalized === 'declined' ||
    normalized === 'rejected' ||
    normalized === 'denied' ||
    normalized === 'skipped'
  );
}

/** 消息槽:内部折叠态(text/streaming/images 可变)+ 对外暴露的最终条目。 */
interface MessageSlot {
  turnKey: string;
  key: string;
  kind: 'user_message' | 'agent_message' | 'thought';
  messageId: string;
  text: string;
  streaming: boolean;
  ts: number;
  images: UserMessageImage[];
  item: UserMessageItem | AgentMessageItem | ThoughtItem;
}

/** 内部折叠状态。build 全量路径与 ChatAggregator 增量路径共用,避免双份语义漂移。 */
interface FoldState {
  orderedKeys: string[];
  orderedKeySet: Set<string>;
  messages: Map<string, MessageSlot>;
  tools: Map<string, ToolItem>;
  plans: Map<string, PlanItem>;
  approvals: Map<string, ApprovalItem>;
  approvalSeqs: Map<string, number>;
  misc: Map<string, StreamItem>;
  configOptions: Map<string, ConfigOption>;
  lastSeq: number;
  usage: UsageEvent | null;
  modeId: string | null;
  sessionTitle: string | null;
  availableCommands: string[];
  turnActive: boolean;
  activeTurnKey: string | null;
  /** 无 turnId 的 legacy 事件也按 turn 边界分段,避免跨轮工具被误并组。 */
  untrackedTurnSegment: number;
  toolTurnKeys: Map<string, string>;
}

function createFoldState(): FoldState {
  return {
    orderedKeys: [],
    orderedKeySet: new Set<string>(),
    messages: new Map<string, MessageSlot>(),
    tools: new Map<string, ToolItem>(),
    plans: new Map<string, PlanItem>(),
    approvals: new Map<string, ApprovalItem>(),
    approvalSeqs: new Map<string, number>(),
    misc: new Map<string, StreamItem>(),
    configOptions: new Map<string, ConfigOption>(),
    lastSeq: 0,
    usage: null,
    modeId: null,
    sessionTitle: null,
    availableCommands: NO_COMMANDS,
    turnActive: false,
    activeTurnKey: null,
    untrackedTurnSegment: 0,
    toolTurnKeys: new Map<string, string>(),
  };
}

function track(state: FoldState, key: string): void {
  if (!state.orderedKeySet.has(key)) {
    state.orderedKeySet.add(key);
    state.orderedKeys.push(key);
  }
}

/** 由消息槽重建最终条目:字段形状与历史 buildChatViewModel 产出兼容。 */
function buildMessageItem(slot: Omit<MessageSlot, 'item'>): UserMessageItem | AgentMessageItem | ThoughtItem {
  if (slot.kind === 'user_message') {
    const item: UserMessageItem = { type: 'user_message', key: slot.key, messageId: slot.messageId, text: slot.text, ts: slot.ts };
    if (slot.images.length > 0) {
      item.images = slot.images;
    }
    return item;
  }
  if (slot.kind === 'agent_message') {
    return { type: 'agent_message', key: slot.key, messageId: slot.messageId, text: slot.text, streaming: slot.streaming, ts: slot.ts };
  }
  return { type: 'thought', key: slot.key, messageId: slot.messageId, text: slot.text, streaming: slot.streaming, ts: slot.ts };
}

/**
 * P1-2 流式收口:正文/工具出现先收思考,轮次终止事件收全部。
 * 只有真实仍 streaming 的消息才重建 item 引用。
 */
function closeStreamingMessages(state: FoldState, onlyThoughts: boolean): void {
  for (const slot of state.messages.values()) {
    if (!slot.streaming) {
      continue;
    }
    if (onlyThoughts && slot.kind !== 'thought') {
      continue;
    }
    slot.streaming = false;
    slot.item = buildMessageItem(slot);
  }
}

/** 消息折叠:chunk 追加 / whole 覆盖;user_message 的 image block 与文本摘要并行保留。 */
function foldMessage(state: FoldState, kind: 'user_message' | 'agent_message' | 'thought', ev: NormalizedEvent, whole: boolean, entry: JournalEvent, ts: number): void {
  const { seq } = entry;
  if (kind === 'agent_message') {
    closeStreamingMessages(state, true);
  }
  const prefix = kind === 'user_message' ? 'user:' : kind === 'agent_message' ? 'agent:' : 'thought:';
  const fallbackId = kind === 'user_message' ? `u-${seq}` : kind === 'agent_message' ? `a-${seq}` : `t-${seq}`;
  const messageId = ev.messageId ?? fallbackId;
  const turnKey = turnTokenForEntry(state, entry);
  const base = prefix + messageId;
  const first = state.messages.get(base);
  const key = first && first.turnKey !== turnKey ? JSON.stringify([prefix, turnKey, messageId]) : base;
  const text = whole ? wholeText(ev) : chunkText(ev);
  const extractedImages = kind === 'user_message' ? extractImageBlocks(ev, `user-${messageId}`) : [];
  const slot = state.messages.get(key);
  if (slot) {
    slot.text = whole ? text : slot.text + text;
    slot.streaming = !whole;
    slot.images = mergeImageLists(slot.images, extractedImages);
    slot.item = buildMessageItem(slot);
  } else {
    const fresh: Omit<MessageSlot, 'item'> = {
      turnKey,
      key,
      kind,
      messageId,
      text,
      streaming: !whole,
      ts,
      images: extractedImages.length > 0 ? extractedImages : NO_IMAGES,
    };
    state.messages.set(key, { ...fresh, item: buildMessageItem(fresh) });
    track(state, key);
  }
}

function turnTokenForEntry(state: FoldState, entry: JournalEvent): string {
  if (entry.turnId) {
    return `journal:${entry.turnId}`;
  }
  return state.activeTurnKey ?? `turn:untracked:${state.untrackedTurnSegment}`;
}

/**
 * 大 blob 元数据不带 toolCall payload。tool_call_update/content_chunk 语义上一定补丁既有
 * 调用,因此优先取同 turn 最近工具;找不到才落 seq 占位,等待 prepend/水化后全量重建纠正。
 */
function inferToolKeyForPatch(state: FoldState, entry: JournalEvent): string | null {
  const targetTurnKey = entry.turnId ? `journal:${entry.turnId}` : state.activeTurnKey;
  if (targetTurnKey) {
    for (let index = state.orderedKeys.length - 1; index >= 0; index -= 1) {
      const key = state.orderedKeys[index];
      if (state.tools.has(key) && state.toolTurnKeys.get(key) === targetTurnKey) {
        return key;
      }
    }
  }

  // hostd 未给补丁行盖 turnId、或旧页缺少 user_prompt 上下文时,内部 token 不足以
  // 判定归属;退回 legacy 启发式,优先最近的无显式 turnId 工具。
  let latestWithoutTurn: string | null = null;
  let latestAny: string | null = null;
  for (let index = state.orderedKeys.length - 1; index >= 0; index -= 1) {
    const key = state.orderedKeys[index];
    const tool = state.tools.get(key);
    if (!tool) {
      continue;
    }
    if (latestAny === null) {
      latestAny = key;
    }
    if (entry.turnId) {
      if (tool.turnId === entry.turnId) {
        return key;
      }
      if (!tool.turnId && latestWithoutTurn === null) {
        latestWithoutTurn = key;
      }
    } else if (!tool.turnId) {
      return key;
    }
  }
  return entry.turnId ? latestWithoutTurn : latestAny;
}

function toolCallIdForEvent(state: FoldState, ev: NormalizedEvent, entry: JournalEvent): string {
  const explicit = idString(toolCallView(ev)?.toolCallId);
  if (explicit) {
    return explicit;
  }
  const mined = minedPreviewString(blobPreview(ev), 'toolCallId');
  if (mined) {
    return mined;
  }
  if (ev.kind === 'tool_call_update' || ev.kind === 'tool_call_content_chunk') {
    const existingKey = inferToolKeyForPatch(state, entry);
    const existing = existingKey ? state.tools.get(existingKey) : undefined;
    if (existing) {
      return existing.toolCallId;
    }
  }
  return `tool-${entry.seq}`;
}

function rememberToolTurn(state: FoldState, key: string, entry: JournalEvent): void {
  const current = state.toolTurnKeys.get(key);
  if (entry.turnId) {
    const actual = `journal:${entry.turnId}`;
    // 占位补丁可能先按推断段归组;一旦发现真实 turnId 就升级。已有一个不同的
    // journal turn 时保留原值,避免无 id blob 元数据误补丁后污染分组。
    if (!current || (!current.startsWith('journal:') && current !== actual)) {
      state.toolTurnKeys.set(key, actual);
    }
    return;
  }
  if (!current) {
    state.toolTurnKeys.set(key, turnTokenForEntry(state, entry));
  }
}

function applyBlobFields(next: ToolItem, entry: JournalEvent, blobBacked: boolean): boolean {
  if (!blobBacked) {
    return false;
  }
  let changed = false;
  if (next.hasBlob !== true) {
    next.hasBlob = true;
    changed = true;
  }
  if (next.blobSeq !== entry.seq) {
    next.blobSeq = entry.seq;
    changed = true;
  }
  return changed;
}

function makeToolItem(
  key: string,
  toolCallId: string,
  ev: NormalizedEvent,
  entry: JournalEvent,
  ts: number,
  statusFallback: string,
  contentLines: string[],
): ToolItem {
  const call = toolCallView(ev);
  const status = call?.status ?? statusFallback;
  const item: ToolItem = {
    type: 'tool',
    key,
    toolCallId,
    name: call?.name ?? '',
    title: call?.title ?? call?.name ?? '工具调用',
    toolKind: call?.kind ?? '',
    status,
    rawInput: condense(call?.rawInput),
    rawOutput: condenseToolOutput(call?.rawOutput),
    contentLines,
    ts,
  };
  if (entry.turnId) {
    item.turnId = entry.turnId;
  }
  if (isBlobBackedEvent(entry, ev)) {
    item.hasBlob = true;
    item.blobSeq = entry.seq;
  }
  if (isInterruptedStatus(status)) {
    item.interrupted = true;
  }
  return item;
}

/** tool_call / tool_call_update:按补丁字段合并;payload 为空的 blob 元数据也保留 blob 标记。 */
function foldToolCall(state: FoldState, ev: NormalizedEvent, entry: JournalEvent, ts: number): void {
  closeStreamingMessages(state, true);
  const call = toolCallView(ev);
  const toolCallId = toolCallIdForEvent(state, ev, entry);
  const key = `tool:${toolCallId}`;
  const blobBacked = isBlobBackedEvent(entry, ev);
  const existing = state.tools.get(key);
  rememberToolTurn(state, key, entry);
  if (!existing) {
    state.tools.set(key, makeToolItem(key, toolCallId, ev, entry, ts, 'pending', []));
    track(state, key);
    return;
  }

  const next: ToolItem = { ...existing };
  let changed = false;
  if (call?.title !== undefined && next.title !== call.title) {
    next.title = call.title;
    changed = true;
  }
  if (call?.name !== undefined && next.name !== call.name) {
    next.name = call.name;
    changed = true;
  }
  if (call?.kind !== undefined && next.toolKind !== call.kind) {
    next.toolKind = call.kind;
    changed = true;
  }
  if (call?.status !== undefined && call.status !== '' && next.status !== call.status) {
    next.status = call.status;
    changed = true;
  }
  if (call?.rawInput !== undefined) {
    const rawInput = condense(call.rawInput);
    if (next.rawInput !== rawInput) {
      next.rawInput = rawInput;
      changed = true;
    }
  }
  if (call?.rawOutput !== undefined) {
    const rawOutput = condenseToolOutput(call.rawOutput);
    if (next.rawOutput !== rawOutput) {
      next.rawOutput = rawOutput;
      changed = true;
    }
  }
  if (!next.turnId && entry.turnId) {
    next.turnId = entry.turnId;
    changed = true;
  }
  if (applyBlobFields(next, entry, blobBacked)) {
    changed = true;
  }
  if (isInterruptedStatus(next.status) && next.interrupted !== true) {
    next.interrupted = true;
    changed = true;
  }
  if (changed) {
    state.tools.set(key, next);
  }
}

/** tool_call_content_chunk:实时输出按行追加;blob 元数据同样更新 hasBlob/blobSeq。 */
function foldToolContent(state: FoldState, ev: NormalizedEvent, entry: JournalEvent, ts: number): void {
  const toolCallId = toolCallIdForEvent(state, ev, entry);
  const key = `tool:${toolCallId}`;
  const delta = chunkText(ev);
  const blobBacked = isBlobBackedEvent(entry, ev);
  const existing = state.tools.get(key);
  rememberToolTurn(state, key, entry);
  if (!existing) {
    state.tools.set(key, makeToolItem(key, toolCallId, ev, entry, ts, 'in_progress', delta ? [delta] : []));
    track(state, key);
    return;
  }
  const next: ToolItem = { ...existing };
  let changed = false;
  if (delta) {
    next.contentLines = [...existing.contentLines, delta];
    changed = true;
  }
  if (!next.turnId && entry.turnId) {
    next.turnId = entry.turnId;
    changed = true;
  }
  if (applyBlobFields(next, entry, blobBacked)) {
    changed = true;
  }
  if (changed) {
    state.tools.set(key, next);
  }
}

/** plan / plan_update:步骤按 id 合并;仅命中的计划卡换引用。 */
function foldPlan(state: FoldState, ev: NormalizedEvent, ts: number): void {
  const { planId, steps } = planPayload(ev);
  const key = `plan:${planId}`;
  const existing = state.plans.get(key);
  if (existing) {
    const nextSteps = [...existing.steps];
    for (const step of steps) {
      const index = nextSteps.findIndex((item) => item.id === step.id);
      if (index >= 0) {
        nextSteps[index] = step;
      } else {
        nextSteps.push(step);
      }
    }
    state.plans.set(key, { ...existing, steps: nextSteps });
  } else {
    state.plans.set(key, { type: 'plan', key, planId, steps: [...steps], ts });
    track(state, key);
  }
}

/** 轮次中断/进程退出后,未达终态的工具保留原状态但打 interrupted 标记。 */
function markInterruptedTools(state: FoldState, turnId: string | undefined, allTools: boolean): void {
  for (const [key, tool] of state.tools) {
    if (!allTools && turnId && tool.turnId && tool.turnId !== turnId) {
      continue;
    }
    if (isFinalToolStatus(tool.status) || tool.interrupted === true) {
      continue;
    }
    state.tools.set(key, { ...tool, interrupted: true });
  }
}

function promptText(ev: NormalizedEvent): string {
  if (typeof ev.text === 'string' && ev.text) {
    return ev.text;
  }
  const raw = asRecord(ev.raw);
  if (typeof raw?.text === 'string' && raw.text) {
    return raw.text;
  }
  const blockText = textFromContentBlocks(contentBlocks(ev));
  if (blockText) {
    return blockText;
  }
  return minedPreviewString(blobPreview(ev), 'text');
}

function clearActiveTurn(state: FoldState): void {
  state.activeTurnKey = null;
  state.untrackedTurnSegment += 1;
}

function foldEntry(state: FoldState, entry: JournalEvent): void {
  state.lastSeq = Math.max(state.lastSeq, entry.seq);
  const ev = parseViewJournalPayload(entry);
  const ts = entry.createdAt;

  switch (ev.kind) {
    case 'user_message_chunk':
    case 'user_message':
      foldMessage(state, 'user_message', ev, ev.kind === 'user_message', entry, ts);
      break;
    case 'agent_message_chunk':
    case 'agent_message':
      foldMessage(state, 'agent_message', ev, ev.kind === 'agent_message', entry, ts);
      break;
    case 'agent_thought_chunk':
    case 'agent_thought':
      foldMessage(state, 'thought', ev, ev.kind === 'agent_thought', entry, ts);
      break;
    case 'tool_call':
    case 'tool_call_update':
      foldToolCall(state, ev, entry, ts);
      break;
    case 'tool_call_content_chunk':
      foldToolContent(state, ev, entry, ts);
      break;
    case 'plan':
    case 'plan_update':
      foldPlan(state, ev, ts);
      break;
    case 'notice': {
      const { level, text } = noticePayload(ev);
      const rawRecord = asRecord(ev.raw) ?? {};
      const subagentSessionId = typeof rawRecord.subagentSessionId === 'string' ? rawRecord.subagentSessionId : undefined;
      const item: NoticeItem = { type: 'notice', key: `notice:${entry.seq}`, level, text, ts };
      if (subagentSessionId) {
        item.subagentSessionId = subagentSessionId;
      }
      state.misc.set(item.key, item);
      track(state, item.key);
      break;
    }
    case 'unknown_update': {
      const raw = asRecord(ev.raw);
      const variant = typeof raw?.sessionUpdate === 'string' ? raw.sessionUpdate : entry.eventType;
      const item: UnknownItem = { type: 'unknown', key: `unknown:${entry.seq}`, variant, rawText: condense(ev.raw), ts };
      state.misc.set(item.key, item);
      track(state, item.key);
      break;
    }
    case 'permission_request': {
      closeStreamingMessages(state, true);
      const permission = ev.permission;
      const raw = asRecord(ev.raw) ?? {};
      const ids = permissionRequestIds(ev, entry.seq);
      let key = ids.key;
      const existing = state.approvals.get(key);
      if (existing && existing.state === 'pending') {
        break;
      }
      if (existing) {
        // legacy JSON-RPC id 可以在不同进程/审批世代中复用;已终态的同 id 卡片不能吞掉新审批。
        key = `${ids.key}:generation:${entry.seq}`;
      }
      if (!state.approvals.has(key)) {
        state.approvals.set(key, {
          type: 'approval',
          key,
          approvalId: ids.approvalId,
          hasExplicitApprovalId: ids.hasExplicitApprovalId,
          requestId: ids.requestId,
          title: permission?.title ?? String(raw.title ?? ev.title ?? '等待审批'),
          description: permission?.description ?? (typeof raw.description === 'string' ? raw.description : ''),
          options: permissionOptionsFrom(ev),
          state: 'pending',
          ts,
        });
        state.approvalSeqs.set(key, entry.seq);
        track(state, key);
      }
      break;
    }
    case 'server_request_cancelled':
    case 'permission_cancelled': {
      const target = approvalTargetIds(ev);
      for (const key of matchingApprovalKeys(state.approvals, target)) {
        const item = state.approvals.get(key);
        if (item && item.state !== 'stale') {
          state.approvals.set(key, { ...item, state: 'stale' });
        }
      }
      break;
    }
    case 'permission_resolved': {
      const raw = asRecord(ev.raw) ?? {};
      const own = payloadRecord(ev) ?? {};
      const target = approvalTargetIds(ev);
      const optionId = typeof raw.optionId === 'string' ? raw.optionId : typeof own.optionId === 'string' ? own.optionId : '';
      for (const key of matchingApprovalKeys(state.approvals, target)) {
        const item = state.approvals.get(key);
        if (!item) {
          continue;
        }
        if (item.state === 'answered' && item.chosen?.optionId === optionId) {
          continue;
        }
        const option = item.options.find((candidate) => candidate.optionId === optionId);
        state.approvals.set(key, {
          ...item,
          state: 'answered',
          chosen: { optionId, name: option?.name ?? optionId },
        });
      }
      break;
    }
    case 'usage_update':
      if (ev.usage) {
        state.usage = ev.usage;
      }
      break;
    case 'current_mode_update':
      if (ev.modeId) {
        state.modeId = ev.modeId;
      }
      break;
    case 'session_info_update':
      if (ev.title) {
        state.sessionTitle = ev.title;
      }
      break;
    case 'available_commands_update': {
      const commands = commandsPayload(ev);
      if (commands !== null && !shallowArrayEqual(state.availableCommands, commands)) {
        state.availableCommands = commands;
      }
      break;
    }
    case 'config_option_update': {
      const option = configPayload(ev);
      if (option) {
        const existing = state.configOptions.get(option.id);
        if (!existing) {
          state.configOptions.set(option.id, option);
        } else if (option.values.length > 0) {
          state.configOptions.set(option.id, {
            ...existing,
            values: option.values,
            currentId: option.currentId,
            label: option.label,
          });
        } else if (option.currentId !== null) {
          state.configOptions.set(option.id, { ...existing, currentId: option.currentId });
        }
      }
      break;
    }
    case 'user_prompt': {
      state.turnActive = true;
      state.activeTurnKey = entry.turnId ? `journal:${entry.turnId}` : `inferred:${entry.seq}`;
      const text = promptText(ev);
      const images = extractImageBlocks(ev, `prompt-${entry.seq}`);
      if (text || images.length > 0) {
        const item: UserMessageItem = { type: 'user_message', key: `prompt:${entry.seq}`, messageId: `prompt-${entry.seq}`, text, ts };
        if (images.length > 0) {
          item.images = images;
        }
        state.misc.set(item.key, item);
        track(state, item.key);
      }
      break;
    }
    case 'turn_completed':
      state.turnActive = false;
      closeStreamingMessages(state, false);
      clearActiveTurn(state);
      break;
    case 'turn_failed':
    case 'turn_cancelled': {
      state.turnActive = false;
      closeStreamingMessages(state, false);
      markInterruptedTools(state, entry.turnId, false);
      clearActiveTurn(state);
      if (ev.kind === 'turn_failed') {
        const raw = asRecord(ev.raw) ?? {};
        const reason = typeof raw.stopReason === 'string' ? raw.stopReason : 'error';
        const item: NoticeItem = {
          type: 'notice',
          key: `notice:${entry.seq}`,
          level: 'error',
          text: `本轮已中断:${reason}`,
          ts,
        };
        state.misc.set(item.key, item);
        track(state, item.key);
      }
      break;
    }
    case 'process_exit':
      state.turnActive = false;
      closeStreamingMessages(state, false);
      markInterruptedTools(state, entry.turnId, true);
      clearActiveTurn(state);
      break;
    case 'session_started':
    case 'session_resumed':
      state.turnActive = false;
      closeStreamingMessages(state, false);
      markInterruptedTools(state, entry.turnId, true);
      clearActiveTurn(state);
      break;
    case 'spawn_failed': {
      const raw = asRecord(ev.raw) ?? {};
      const item: NoticeItem = {
        type: 'notice',
        key: `notice:${entry.seq}`,
        level: 'error',
        text: typeof raw.message === 'string' ? raw.message : '会话启动失败',
        ts,
      };
      state.misc.set(item.key, item);
      track(state, item.key);
      break;
    }
    default:
      break;
  }
}

function toolTurnKey(state: FoldState, tool: ToolItem): string {
  return state.toolTurnKeys.get(tool.key) ?? (tool.turnId ? `journal:${tool.turnId}` : 'turn:untracked');
}

function sharedExplicitTurnId(tools: ToolItem[]): string | undefined {
  let shared: string | undefined;
  for (const tool of tools) {
    if (!tool.turnId) {
      continue;
    }
    if (!shared) {
      shared = tool.turnId;
    } else if (shared !== tool.turnId) {
      return undefined;
    }
  }
  return shared;
}

function makeToolGroup(key: string, sharedTurnId: string | undefined, tools: ToolItem[]): ToolGroupItem {
  const statusCounts: Record<string, number> = {};
  for (const tool of tools) {
    const status = tool.status || 'unknown';
    statusCounts[status] = (statusCounts[status] ?? 0) + 1;
  }
  const firstTs = tools[0]?.ts ?? 0;
  const lastTs = tools[tools.length - 1]?.ts ?? firstTs;
  const item: ToolGroupItem = {
    type: 'tool_group',
    key,
    toolCount: tools.length,
    statusCounts,
    firstTs,
    lastTs,
    ts: firstTs,
    tools: [...tools],
  };
  if (sharedTurnId) {
    item.turnId = sharedTurnId;
  }
  return item;
}

/**
 * 组 key 不因 turn 推断信息补全或向上翻页改变:同一工具 run 只要与既有组有
 * 任一 tool key 重叠,就继承旧 key;全新 run 则以首个工具为确定性锚点。
 */
function stableToolGroupKey(
  previousGroups: Map<string, ToolGroupItem> | undefined,
  run: ToolItem[],
  claimed: Set<string>,
): string {
  const fallback = `tool-group:${run[0]?.key ?? 'empty'}`;
  let inheritedKey: string | null = null;
  let bestOverlap = 0;
  if (previousGroups) {
    const runKeys = new Set(run.map((tool) => tool.key));
    for (const [key, group] of previousGroups) {
      if (claimed.has(key)) {
        continue;
      }
      const overlap = group.tools.reduce((count, tool) => count + (runKeys.has(tool.key) ? 1 : 0), 0);
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        inheritedKey = key;
      }
    }
  }
  let key = inheritedKey ?? fallback;
  if (claimed.has(key)) {
    let suffix = 2;
    while (claimed.has(`${key}:part${suffix}`)) {
      suffix += 1;
    }
    key = `${key}:part${suffix}`;
  }
  claimed.add(key);
  return key;
}

/** 把连续同 turn 的 3+ 工具折叠成组;组引用以 tools 浅相等为复用条件。 */
function applyToolGroups(
  leafItems: StreamItem[],
  state: FoldState,
  previousGroups: Map<string, ToolGroupItem> | undefined,
): { items: StreamItem[]; groups: Map<string, ToolGroupItem> } {
  const items: StreamItem[] = [];
  const groups = new Map<string, ToolGroupItem>();
  const claimedGroupKeys = new Set<string>();
  let run: ToolItem[] = [];
  let steps: (ToolItem | ThoughtItem)[] = [];
  const trailing: ThoughtItem[] = [];
  let runTurnKey: string | null = null;

  const flush = (): void => {
    if (run.length === 0) {
      return;
    }
    if (run.length < 3) {
      items.push(...steps);
    } else {
      const key = stableToolGroupKey(previousGroups, run, claimedGroupKeys);
      const turnId = sharedExplicitTurnId(run);
      const cached = previousGroups?.get(key);
      let group: ToolGroupItem;
      if (cached && shallowArrayEqual(cached.steps ?? cached.tools, steps)) {
        group = cached;
      } else {
        group = makeToolGroup(key, turnId, run);
        if (steps.length !== run.length) group.steps = steps;
      }
      groups.set(key, group);
      items.push(group);
    }
    items.push(...trailing);
    trailing.length = 0;
    steps = [];
    run = [];
    runTurnKey = null;
  };

  for (const item of leafItems) {
    if (run.length && item.type === 'thought' && !item.streaming) {
      trailing.push(item);
      continue;
    }
    if (item.type !== 'tool') {
      flush();
      items.push(item);
      continue;
    }
    const turnKey = toolTurnKey(state, item);
    if (run.length > 0 && turnKey !== runTurnKey) {
      flush();
    }
    if (run.length === 0) {
      runTurnKey = turnKey;
    }
    steps.push(...trailing, item);
    trailing.length = 0;
    run.push(item);
  }
  flush();
  return { items, groups };
}

function compareApprovals(a: ApprovalItem, b: ApprovalItem, seqs: Map<string, number>): number {
  if (a.ts !== b.ts) {
    return a.ts - b.ts;
  }
  const seqA = seqs.get(a.key) ?? 0;
  const seqB = seqs.get(b.key) ?? 0;
  if (seqA !== seqB) {
    return seqA - seqB;
  }
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

interface MaterializeReuse {
  groups?: Map<string, ToolGroupItem>;
  pendingApprovals?: ApprovalItem[];
  configOptions?: ConfigOption[];
}

interface MaterializedChat {
  vm: ChatViewModel;
  groups: Map<string, ToolGroupItem>;
  pendingApprovals: ApprovalItem[];
  configOptions: ConfigOption[];
}

function materializeChat(state: FoldState, reuse?: MaterializeReuse): MaterializedChat {
  const leafItems: StreamItem[] = [];
  for (const key of state.orderedKeys) {
    const slot = state.messages.get(key);
    if (slot) {
      leafItems.push(slot.item);
      continue;
    }
    const tool = state.tools.get(key);
    if (tool) {
      leafItems.push(tool);
      continue;
    }
    const plan = state.plans.get(key);
    if (plan) {
      leafItems.push(plan);
      continue;
    }
    const approval = state.approvals.get(key);
    if (approval) {
      leafItems.push(approval);
      continue;
    }
    const miscItem = state.misc.get(key);
    if (miscItem) {
      leafItems.push(miscItem);
    }
  }

  const grouped = applyToolGroups(leafItems, state, reuse?.groups);
  const computedPending = [...state.approvals.values()]
    .filter((item) => item.state === 'pending')
    .sort((a, b) => compareApprovals(a, b, state.approvalSeqs));
  const pendingApprovals = reuse?.pendingApprovals && shallowArrayEqual(reuse.pendingApprovals, computedPending) ? reuse.pendingApprovals : computedPending;
  const computedConfigOptions = [...state.configOptions.values()];
  const configOptions = reuse?.configOptions && shallowArrayEqual(reuse.configOptions, computedConfigOptions) ? reuse.configOptions : computedConfigOptions;

  return {
    vm: {
      items: grouped.items,
      lastSeq: state.lastSeq,
      usage: state.usage,
      modeId: state.modeId,
      sessionTitle: state.sessionTitle,
      availableCommands: state.availableCommands,
      configOptions,
      pendingApprovals,
      pendingApproval: pendingApprovals.length > 0 ? pendingApprovals[0] : null,
      turnActive: state.turnActive,
    },
    groups: grouped.groups,
    pendingApprovals,
    configOptions,
  };
}

function foldEventsIntoState(events: JournalEvent[]): FoldState {
  const state = createFoldState();
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  for (const entry of sorted) {
    foldEntry(state, entry);
  }
  return state;
}

function messageSlotsEquivalent(a: MessageSlot, b: MessageSlot): boolean {
  return (
    a.key === b.key &&
    a.kind === b.kind &&
    a.messageId === b.messageId &&
    a.text === b.text &&
    a.streaming === b.streaming &&
    a.ts === b.ts &&
    deepEqual(a.images, b.images)
  );
}

/** prepend 全量重建后按 key reconcile:语义未变的条目回收旧引用,供 React.memo 跳过重渲染。 */
function reconcileFoldState(previous: FoldState, next: FoldState): void {
  for (const [key, nextSlot] of next.messages) {
    const previousSlot = previous.messages.get(key);
    if (previousSlot && messageSlotsEquivalent(previousSlot, nextSlot)) {
      nextSlot.images = previousSlot.images;
      nextSlot.item = previousSlot.item;
    }
  }
  for (const [key, nextTool] of next.tools) {
    const previousTool = previous.tools.get(key);
    if (previousTool && deepEqual(previousTool, nextTool)) {
      next.tools.set(key, previousTool);
    }
  }
  for (const [key, nextPlan] of next.plans) {
    const previousPlan = previous.plans.get(key);
    if (previousPlan && deepEqual(previousPlan, nextPlan)) {
      next.plans.set(key, previousPlan);
    }
  }
  for (const [key, nextApproval] of next.approvals) {
    const previousApproval = previous.approvals.get(key);
    if (previousApproval && deepEqual(previousApproval, nextApproval)) {
      next.approvals.set(key, previousApproval);
    }
  }
  for (const [key, nextMisc] of next.misc) {
    const previousMisc = previous.misc.get(key);
    if (previousMisc && deepEqual(previousMisc, nextMisc)) {
      next.misc.set(key, previousMisc);
    }
  }
  for (const [key, nextOption] of next.configOptions) {
    const previousOption = previous.configOptions.get(key);
    if (previousOption && deepEqual(previousOption, nextOption)) {
      next.configOptions.set(key, previousOption);
    }
  }
  if (deepEqual(previous.usage, next.usage)) {
    next.usage = previous.usage;
  }
  if (shallowArrayEqual(previous.availableCommands, next.availableCommands)) {
    next.availableCommands = previous.availableCommands;
  }
}

/**
 * 把 journal 条目(按 seq 升序)折叠成聊天视图模型。
 * 条目乱序时先按 seq 排序;payloadJson 解析失败降级为 unknown_update。
 */
export function buildChatViewModel(entries: JournalEvent[]): ChatViewModel {
  const sorted = [...entries].sort((a, b) => a.seq - b.seq);
  const state = foldEventsIntoState(sorted);
  return materializeChat(state).vm;
}

/* ═══════════════════════════════════════════════════════════════════════
 * 增量聚合器(M1-b 流式优化 + Wave 2 向上分页):
 *   - append 保持原游标语义:批内升序,seq ≤ lastSeq 的迟到条目幂等丢弃;
 *   - 未受影响 item 引用保持不变,受影响条目才重建;
 *   - prepend 合并去重 olderEvents 后用 bounded 历史全量重建,再按 key reconcile;
 *     因此「tool_call 在旧页、tool_call_update 在当前页」能重新按顺序折叠;
 *   - snapshot 在两次变更之间保持同一引用。
 * ═══════════════════════════════════════════════════════════════════════ */

/** 空视图模型:聚合器 reset 后、任何事件到达前的快照基线。 */
export function emptyChatViewModel(): ChatViewModel {
  return {
    items: [],
    lastSeq: 0,
    usage: null,
    modeId: null,
    sessionTitle: null,
    availableCommands: NO_COMMANDS,
    configOptions: [],
    pendingApprovals: NO_APPROVALS,
    pendingApproval: null,
    turnActive: false,
  };
}

export interface ChatAggregatorOptions {
  /** 默认 5000;传入 Infinity 可关闭内部历史上限(仍受已加载分页窗口约束)。 */
  historyLimit?: number;
}

function journalEventFidelity(entry: JournalEvent): number {
  const payload = entry.payloadJson;
  if (!payload || payload.trim() === '') {
    return 0;
  }
  if (payload.includes('"blobPlaceholder"')) {
    try {
      const parsed = asRecord(JSON.parse(payload));
      if (parsed?.blobPlaceholder === true) {
        return 1;
      }
    } catch {
      /* 非 placeholder 时按完整 payload 处理 */
    }
  }
  return 2;
}

function shouldReplaceJournalEvent(incoming: JournalEvent, existing: JournalEvent): boolean {
  const incomingScore = journalEventFidelity(incoming) * 10 + (incoming.hasBlob ? 1 : 0);
  const existingScore = journalEventFidelity(existing) * 10 + (existing.hasBlob ? 1 : 0);
  return incomingScore > existingScore;
}

/**
 * 增量聊天聚合器:与 buildChatViewModel 语义等价,但状态跨批保留。
 * 用法(App 数据流):
 *   const agg = new ChatAggregator();
 *   agg.reset(); agg.snapshot();            // 事件源启动:置空快照
 *   const vm = agg.append(batch);            // 每批 journal 事件
 *   agg.prepend(olderPage);                  // journal.before 向上分页
 *   agg.snapshot();                          // 渲染层随时取当前快照(同引用)
 */
export class ChatAggregator {
  private state: FoldState = createFoldState();
  private historyEvents: JournalEvent[] = [];
  private historyBySeq = new Map<number, JournalEvent>();
  private readonly historyLimit: number;
  private groupCache = new Map<string, ToolGroupItem>();
  private pendingApprovalsCache: ApprovalItem[] = NO_APPROVALS;
  private configOptionsCache: ConfigOption[] = [];
  private vm: ChatViewModel = emptyChatViewModel();

  constructor(options: ChatAggregatorOptions = {}) {
    const requested = options.historyLimit ?? ChatAggregatorDefaultHistoryLimit;
    this.historyLimit = requested === Infinity ? Infinity : Math.max(1, Math.floor(requested));
    this.reset();
  }

  /** 清空全部折叠状态与内部分页历史;下一次 append/prepend 从零聚合。 */
  reset(): void {
    this.state = createFoldState();
    this.historyEvents = [];
    this.historyBySeq.clear();
    this.groupCache.clear();
    this.pendingApprovalsCache = NO_APPROVALS;
    this.configOptionsCache = [];
    this.vm = emptyChatViewModel();
  }

  /**
   * 折叠一批新事件并返回最新快照。
   * 批内按 seq 升序折叠;seq ≤ 游标的迟到条目按轮询游标语义丢弃(append 幂等)。
   * 空批/全为重复条目时返回上一次快照(同一引用)。
   */
  append(events: JournalEvent[]): ChatViewModel {
    if (events.length === 0) {
      return this.vm;
    }
    const batch = [...events].sort((a, b) => a.seq - b.seq);
    let folded = 0;
    for (const entry of batch) {
      if (this.state.lastSeq > 0 && entry.seq <= this.state.lastSeq) {
        continue;
      }
      if (this.historyBySeq.has(entry.seq)) {
        continue;
      }
      this.rememberAppendedEvent(entry);
      foldEntry(this.state, entry);
      folded += 1;
    }
    if (folded === 0) {
      return this.vm;
    }
    return this.rebuild();
  }

  /**
   * 向上合并一页更老事件(输入按 seq 升序;乱序输入会 defensive 排序)。
   * 同 seq 去重;若一侧是空 blob 元数据、另一侧是水化 payload,优先保留信息更完整者。
   * prepend 不把游标向回退:lastSeq 仍是已合并历史中的最大 seq。
   */
  prepend(olderEvents: JournalEvent[]): ChatViewModel {
    if (olderEvents.length === 0) {
      return this.vm;
    }
    if (!this.mergeOlderEvents(olderEvents)) {
      return this.vm;
    }
    const nextState = foldEventsIntoState(this.historyEvents);
    reconcileFoldState(this.state, nextState);
    this.state = nextState;
    return this.rebuild();
  }

  /** 当前快照:两次 append/prepend 之间返回同一引用。 */
  snapshot(): ChatViewModel {
    return this.vm;
  }

  private rememberAppendedEvent(entry: JournalEvent): void {
    this.historyBySeq.set(entry.seq, entry);
    this.historyEvents.push(entry);
    this.trimHistory();
  }

  private mergeOlderEvents(events: JournalEvent[]): boolean {
    const merged = new Map<number, JournalEvent>(this.historyBySeq);
    let changed = false;
    const sorted = [...events].sort((a, b) => a.seq - b.seq);
    for (const entry of sorted) {
      const existing = merged.get(entry.seq);
      if (!existing) {
        merged.set(entry.seq, entry);
        changed = true;
      } else if (existing !== entry && shouldReplaceJournalEvent(entry, existing)) {
        merged.set(entry.seq, entry);
        changed = true;
      }
    }
    if (!changed) {
      return false;
    }
    this.historyEvents = [...merged.values()].sort((a, b) => a.seq - b.seq);
    this.historyBySeq = merged;
    this.trimHistory();
    return true;
  }

  private trimHistory(): void {
    if (this.historyLimit === Infinity || this.historyEvents.length <= this.historyLimit) {
      return;
    }
    const overflow = this.historyEvents.length - this.historyLimit;
    const removed = this.historyEvents.splice(0, overflow);
    for (const entry of removed) {
      this.historyBySeq.delete(entry.seq);
    }
  }

  /** 重建快照:items 是新数组,元素引用来自折叠状态;工具组按 tools 浅相等复用。 */
  private rebuild(): ChatViewModel {
    const materialized = materializeChat(this.state, {
      groups: this.groupCache,
      pendingApprovals: this.pendingApprovalsCache,
      configOptions: this.configOptionsCache,
    });
    this.groupCache = materialized.groups;
    this.pendingApprovalsCache = materialized.pendingApprovals;
    this.configOptionsCache = materialized.configOptions;
    this.vm = materialized.vm;
    return this.vm;
  }
}
