import type { JournalEvent, NormalizedEvent, PermissionOption, UsageEvent } from './types';
import { parseJournalPayload } from './types';

/**
 * M1 聊天视图模型 — 把 journal 事件流折叠成 UI 可直接渲染的条目。
 * 聚合规则镜像 H5 演示(design/mobile-h5-demo.html §"事件→UI")与设计 §6.3-6:
 *   chunk→message 合并、tool_call 状态补丁、plan 步骤补丁、
 *   pending 审批表、usage/mode/config 会话态。
 * 纯函数、无副作用:buildChatViewModel(全量 entries) 每次轮询批后重算即可
 * (单批事件量小,重算成本可忽略;流式防抖由组件层负责)。
 * 流式增量路径走 ChatAggregator(见文件末尾):只折叠新事件、稳定未受影响条目引用。
 */

export interface ConfigOptionValue {
  id: string;
  label: string;
}

export interface UserMessageItem {
  type: 'user_message';
  key: string;
  messageId: string;
  text: string;
  ts: number;
}

export interface AgentMessageItem {
  type: 'agent_message';
  key: string;
  messageId: string;
  text: string;
  streaming: boolean;
  ts: number;
}

export interface ThoughtItem {
  type: 'thought';
  key: string;
  messageId: string;
  text: string;
  streaming: boolean;
  ts: number;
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
  ts: number;
}

export interface UnknownItem {
  type: 'unknown';
  key: string;
  variant: string;
  rawText: string;
  ts: number;
}

export interface ApprovalItem {
  type: 'approval';
  key: string;
  approvalId: string;
  requestId: string;
  title: string;
  description: string;
  options: PermissionOption[];
  state: 'pending' | 'answered' | 'stale';
  chosen?: { optionId: string; name: string };
  ts: number;
}

export type StreamItem = UserMessageItem | AgentMessageItem | ThoughtItem | ToolItem | PlanItem | NoticeItem | UnknownItem | ApprovalItem;

export interface ConfigOption {
  id: string;
  label: string;
  values: ConfigOptionValue[];
  currentId: string | null;
}

export interface ChatViewModel {
  items: StreamItem[];
  lastSeq: number;
  usage: UsageEvent | null;
  modeId: string | null;
  sessionTitle: string | null;
  availableCommands: string[];
  configOptions: ConfigOption[];
  pendingApproval: ApprovalItem | null;
  turnActive: boolean;
}

const NOTICE_LEVELS = ['info', 'warning', 'error'] as const;

function asRecord(value: unknown): Record<string, any> | undefined {
  return value && typeof value === 'object' ? (value as Record<string, any>) : undefined;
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
  const raw = asRecord(ev.raw);
  if (Array.isArray(raw?.content)) {
    return (raw.content as unknown[])
      .map((block) => (asRecord(block)?.type === 'text' ? String(asRecord(block)?.text ?? '') : ''))
      .join('');
  }
  const content = asRecord(raw?.content);
  return typeof content?.text === 'string' ? content.text : '';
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

/** server_request_cancelled / permission_resolved / permission_cancelled 的目标 id。 */
function targetRequestId(ev: NormalizedEvent): string {
  const raw = asRecord(ev.raw) ?? {};
  const candidate = ev.cancelledRequestId ?? raw.requestId ?? raw.cancelledRequestId ?? '';
  return String(candidate);
}

interface MessageAgg {
  key: string;
  type: 'agent_message' | 'thought' | 'user_message';
  messageId: string;
  text: string;
  streaming: boolean;
  ts: number;
}

/**
 * 把 journal 条目(按 seq 升序)折叠成聊天视图模型。
 * 条目乱序时先按 seq 排序;payloadJson 解析失败降级为 unknown_update。
 */
export function buildChatViewModel(entries: JournalEvent[]): ChatViewModel {
  const sorted = [...entries].sort((a, b) => a.seq - b.seq);

  const orderedKeys: string[] = [];
  const messages = new Map<string, MessageAgg>();
  const tools = new Map<string, ToolItem>();
  const plans = new Map<string, PlanItem>();
  const approvals = new Map<string, ApprovalItem>();
  const misc: StreamItem[] = [];

  let lastSeq = 0;
  let usage: UsageEvent | null = null;
  let modeId: string | null = null;
  let sessionTitle: string | null = null;
  let availableCommands: string[] = [];
  const configOptions = new Map<string, ConfigOption>();
  let turnActive = false;

  const track = (key: string): void => {
    if (!orderedKeys.includes(key)) {
      orderedKeys.push(key);
    }
  };

  for (const entry of sorted) {
    lastSeq = Math.max(lastSeq, entry.seq);
    const ev = parseJournalPayload(entry);
    const ts = entry.createdAt;

    switch (ev.kind) {
      case 'user_message_chunk':
      case 'user_message': {
        const messageId = ev.messageId ?? `u-${entry.seq}`;
        const key = `user:${messageId}`;
        const whole = ev.kind === 'user_message';
        const existing = messages.get(key);
        const text = whole ? wholeText(ev) : chunkText(ev);
        if (existing) {
          existing.text = whole ? text : existing.text + text;
          existing.streaming = !whole;
        } else {
          messages.set(key, { key, type: 'user_message', messageId, text, streaming: !whole, ts });
        }
        track(key);
        break;
      }
      case 'agent_message_chunk':
      case 'agent_message': {
        const messageId = ev.messageId ?? `a-${entry.seq}`;
        const key = `agent:${messageId}`;
        const whole = ev.kind === 'agent_message';
        const existing = messages.get(key);
        const text = whole ? wholeText(ev) : chunkText(ev);
        if (existing) {
          existing.text = whole ? text : existing.text + text;
          existing.streaming = !whole;
        } else {
          messages.set(key, { key, type: 'agent_message', messageId, text, streaming: !whole, ts });
        }
        track(key);
        break;
      }
      case 'agent_thought_chunk':
      case 'agent_thought': {
        const messageId = ev.messageId ?? `t-${entry.seq}`;
        const key = `thought:${messageId}`;
        const whole = ev.kind === 'agent_thought';
        const existing = messages.get(key);
        const text = whole ? wholeText(ev) : chunkText(ev);
        if (existing) {
          existing.text = whole ? text : existing.text + text;
          existing.streaming = !whole;
        } else {
          messages.set(key, { key, type: 'thought', messageId, text, streaming: !whole, ts });
        }
        track(key);
        break;
      }
      case 'tool_call':
      case 'tool_call_update': {
        const call = ev.toolCall;
        const toolCallId = call?.toolCallId ?? `tool-${entry.seq}`;
        const key = `tool:${toolCallId}`;
        const existing = tools.get(key);
        if (existing) {
          if (call?.title !== undefined) existing.title = call.title;
          if (call?.name !== undefined) existing.name = call.name;
          if (call?.status !== undefined && call.status !== '') existing.status = call.status;
          if (call?.rawInput !== undefined) existing.rawInput = condense(call.rawInput);
          if (call?.rawOutput !== undefined) existing.rawOutput = condense(call.rawOutput);
        } else {
          tools.set(key, {
            type: 'tool',
            key,
            toolCallId,
            name: call?.name ?? '',
            title: call?.title ?? call?.name ?? '工具调用',
            toolKind: call?.kind ?? '',
            status: call?.status ?? 'pending',
            rawInput: condense(call?.rawInput),
            rawOutput: condense(call?.rawOutput),
            contentLines: [],
            ts,
          });
          track(key);
        }
        break;
      }
      case 'tool_call_content_chunk': {
        const call = ev.toolCall;
        const toolCallId = call?.toolCallId ?? '';
        const key = `tool:${toolCallId}`;
        const delta = chunkText(ev);
        const existing = tools.get(key);
        if (existing) {
          if (delta) {
            existing.contentLines.push(delta);
          }
        } else {
          tools.set(key, {
            type: 'tool',
            key,
            toolCallId,
            name: '',
            title: '工具调用',
            toolKind: '',
            status: 'in_progress',
            rawInput: '',
            rawOutput: '',
            contentLines: delta ? [delta] : [],
            ts,
          });
          track(key);
        }
        break;
      }
      case 'plan':
      case 'plan_update': {
        const { planId, steps } = planPayload(ev);
        const key = `plan:${planId}`;
        const existing = plans.get(key);
        if (existing) {
          for (const step of steps) {
            const index = existing.steps.findIndex((item) => item.id === step.id);
            if (index >= 0) {
              existing.steps[index] = step;
            } else {
              existing.steps.push(step);
            }
          }
        } else {
          plans.set(key, { type: 'plan', key, planId, steps: [...steps], ts });
          track(key);
        }
        break;
      }
      case 'notice': {
        const { level, text } = noticePayload(ev);
        const item: NoticeItem = { type: 'notice', key: `notice:${entry.seq}`, level, text, ts };
        misc.push(item);
        track(item.key);
        break;
      }
      case 'unknown_update': {
        const raw = asRecord(ev.raw);
        const variant = typeof raw?.sessionUpdate === 'string' ? raw.sessionUpdate : entry.eventType;
        const item: UnknownItem = { type: 'unknown', key: `unknown:${entry.seq}`, variant, rawText: condense(ev.raw), ts };
        misc.push(item);
        track(item.key);
        break;
      }
      case 'permission_request': {
        const permission = ev.permission;
        const raw = asRecord(ev.raw);
        const requestId = String(permission?.requestId ?? raw?.requestId ?? entry.seq);
        const key = `approval:${requestId}`;
        if (!approvals.has(key)) {
          approvals.set(key, {
            type: 'approval',
            key,
            approvalId: ev.approvalId ?? requestId,
            requestId,
            title: permission?.title ?? String(raw?.title ?? '等待审批'),
            description: permission?.description ?? '',
            options: permission?.options ?? [],
            state: 'pending',
            ts,
          });
          track(key);
        }
        break;
      }
      case 'server_request_cancelled':
      case 'permission_cancelled': {
        const requestId = targetRequestId(ev);
        for (const item of approvals.values()) {
          if (String(item.requestId) === requestId) {
            item.state = 'stale';
          }
        }
        break;
      }
      case 'permission_resolved': {
        const raw = asRecord(ev.raw) ?? {};
        const requestId = targetRequestId(ev);
        const optionId = typeof raw.optionId === 'string' ? raw.optionId : '';
        for (const item of approvals.values()) {
          if (String(item.requestId) === requestId) {
            item.state = 'answered';
            const option = item.options.find((candidate) => candidate.optionId === optionId);
            item.chosen = { optionId, name: option?.name ?? optionId };
          }
        }
        break;
      }
      case 'usage_update': {
        if (ev.usage) {
          usage = ev.usage;
        }
        break;
      }
      case 'current_mode_update': {
        if (ev.modeId) {
          modeId = ev.modeId;
        }
        break;
      }
      case 'session_info_update': {
        if (ev.title) {
          sessionTitle = ev.title;
        }
        break;
      }
      case 'available_commands_update': {
        const raw = asRecord(ev.raw) ?? {};
        if (Array.isArray(raw.commands)) {
          availableCommands = (raw.commands as unknown[]).map((command) => String(command));
        }
        break;
      }
      case 'config_option_update': {
        const option = configPayload(ev);
        if (option) {
          const existing = configOptions.get(option.id);
          if (!existing) {
            configOptions.set(option.id, option);
          } else if (option.values.length > 0) {
            existing.values = option.values;
            existing.currentId = option.currentId;
            existing.label = option.label;
          } else if (option.currentId !== null) {
            // 部分更新:只带 current 时保留既有 values,仅切换当前值。
            existing.currentId = option.currentId;
          }
        }
        break;
      }
      case 'user_prompt': {
        turnActive = true;
        const raw = asRecord(ev.raw) ?? {};
        const text = typeof ev.text === 'string' && ev.text ? ev.text : typeof raw.text === 'string' ? raw.text : '';
        if (text) {
          const item: UserMessageItem = { type: 'user_message', key: `prompt:${entry.seq}`, messageId: `prompt-${entry.seq}`, text, ts };
          misc.push(item);
          track(item.key);
        }
        break;
      }
      case 'turn_completed':
      case 'turn_failed':
      case 'turn_cancelled':
      case 'process_exit': {
        turnActive = false;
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
          misc.push(item);
          track(item.key);
        }
        break;
      }
      case 'session_started':
      case 'session_resumed': {
        turnActive = false;
        break;
      }
      case 'spawn_failed': {
        const raw = asRecord(ev.raw) ?? {};
        const item: NoticeItem = {
          type: 'notice',
          key: `notice:${entry.seq}`,
          level: 'error',
          text: typeof raw.message === 'string' ? raw.message : '会话启动失败',
          ts,
        };
        misc.push(item);
        track(item.key);
        break;
      }
      default:
        break;
    }
  }

  const items: StreamItem[] = [];
  for (const key of orderedKeys) {
    const message = messages.get(key);
    if (message) {
      if (message.type === 'user_message') {
        items.push({ type: 'user_message', key: message.key, messageId: message.messageId, text: message.text, ts: message.ts });
      } else if (message.type === 'agent_message') {
        items.push({
          type: 'agent_message',
          key: message.key,
          messageId: message.messageId,
          text: message.text,
          streaming: message.streaming,
          ts: message.ts,
        });
      } else {
        items.push({ type: 'thought', key: message.key, messageId: message.messageId, text: message.text, streaming: message.streaming, ts: message.ts });
      }
      continue;
    }
    const tool = tools.get(key);
    if (tool) {
      items.push(tool);
      continue;
    }
    const plan = plans.get(key);
    if (plan) {
      items.push(plan);
      continue;
    }
    const approval = approvals.get(key);
    if (approval) {
      items.push(approval);
      continue;
    }
    const miscItem = misc.find((item) => item.key === key);
    if (miscItem) {
      items.push(miscItem);
    }
  }

  let pendingApproval: ApprovalItem | null = null;
  for (const item of approvals.values()) {
    if (item.state === 'pending') {
      pendingApproval = item;
      break;
    }
  }

  return {
    items,
    lastSeq,
    usage,
    modeId,
    sessionTitle,
    availableCommands,
    configOptions: [...configOptions.values()],
    pendingApproval,
    turnActive,
  };
}

/* ═══════════════════════════════════════════════════════════════════════
 * 增量聚合器(M1-b 流式优化):
 * buildChatViewModel 每批全量重算会重建所有 item 引用,导致整列表重渲染;
 * ChatAggregator 把折叠状态缓存在 Map 里,append 只折叠新到的批次:
 *   - 未受影响的 item 对象引用保持不变(React.memo 可直接跳过重渲染);
 *   - 受影响的(流式中的消息、被补丁的工具/计划/审批)才建新对象;
 *   - items 每次是新数组,元素引用稳定;两次 append 之间 snapshot 同引用。
 * 折叠语义与 buildChatViewModel 严格一致(聚合一致性由冒烟测试 deep-equal 保证)。
 * 前提:批次按 seq 升序到达(JournalPoller 游标 / MockEventSource 计数器均保证)。
 * ═══════════════════════════════════════════════════════════════════════ */

/** 空命令数组共享常量:无命令更新时跨快照保持同一引用。 */
const NO_COMMANDS: string[] = [];

/** 空视图模型:聚合器 reset 后、任何事件到达前的快照基线。 */
export function emptyChatViewModel(): ChatViewModel {
  return {
    items: [],
    lastSeq: 0,
    usage: null,
    modeId: null,
    sessionTitle: null,
    availableCommands: [],
    configOptions: [],
    pendingApproval: null,
    turnActive: false,
  };
}

/** 消息槽:内部折叠态(text/streaming 可变)+ 对外暴露的最终条目(item 只在受影响时重建)。 */
interface MessageSlot {
  key: string;
  kind: 'user_message' | 'agent_message' | 'thought';
  messageId: string;
  text: string;
  streaming: boolean;
  ts: number;
  item: UserMessageItem | AgentMessageItem | ThoughtItem;
}

/** 由消息槽重建最终条目:字段形状与 buildChatViewModel 的产出完全一致。 */
function buildMessageItem(slot: Omit<MessageSlot, 'item'>): UserMessageItem | AgentMessageItem | ThoughtItem {
  const { key, kind, messageId, text, streaming, ts } = slot;
  if (kind === 'user_message') {
    return { type: 'user_message', key, messageId, text, ts };
  }
  if (kind === 'agent_message') {
    return { type: 'agent_message', key, messageId, text, streaming, ts };
  }
  return { type: 'thought', key, messageId, text, streaming, ts };
}

/**
 * 增量聊天聚合器:与 buildChatViewModel 语义等价,但状态跨批保留。
 * 用法(App 数据流):
 *   const agg = new ChatAggregator();
 *   agg.reset(); agg.snapshot();            // 事件源启动:置空快照
 *   const vm = agg.append(batch);            // 每批 journal 事件
 *   agg.snapshot();                          // 渲染层随时取当前快照(同引用)
 */
export class ChatAggregator {
  private orderedKeys: string[] = [];
  private messages = new Map<string, MessageSlot>();
  private tools = new Map<string, ToolItem>();
  private plans = new Map<string, PlanItem>();
  private approvals = new Map<string, ApprovalItem>();
  private misc = new Map<string, StreamItem>();
  private configOptions = new Map<string, ConfigOption>();
  private configOptionsCache: ConfigOption[] = [];
  private configOptionsDirty = true;
  private lastSeq = 0;
  private usage: UsageEvent | null = null;
  private modeId: string | null = null;
  private sessionTitle: string | null = null;
  private availableCommands: string[] = NO_COMMANDS;
  private turnActive = false;
  private vm: ChatViewModel = emptyChatViewModel();

  constructor() {
    this.reset();
  }

  /** 清空全部折叠状态;下一次 append 从零聚合。 */
  reset(): void {
    this.orderedKeys = [];
    this.messages.clear();
    this.tools.clear();
    this.plans.clear();
    this.approvals.clear();
    this.misc.clear();
    this.configOptions.clear();
    this.configOptionsCache = [];
    this.configOptionsDirty = true;
    this.lastSeq = 0;
    this.usage = null;
    this.modeId = null;
    this.sessionTitle = null;
    this.availableCommands = NO_COMMANDS;
    this.turnActive = false;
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
      if (this.lastSeq > 0 && entry.seq <= this.lastSeq) {
        continue;
      }
      this.foldEntry(entry);
      folded += 1;
    }
    if (folded === 0) {
      return this.vm;
    }
    return this.rebuild();
  }

  /** 当前快照:两次 append 之间返回同一引用。 */
  snapshot(): ChatViewModel {
    return this.vm;
  }

  private track(key: string): void {
    if (!this.orderedKeys.includes(key)) {
      this.orderedKeys.push(key);
    }
  }

  private foldEntry(entry: JournalEvent): void {
    this.lastSeq = Math.max(this.lastSeq, entry.seq);
    const ev = parseJournalPayload(entry);
    const ts = entry.createdAt;

    switch (ev.kind) {
      case 'user_message_chunk':
      case 'user_message':
        this.foldMessage('user_message', ev, ev.kind === 'user_message', entry.seq, ts);
        break;
      case 'agent_message_chunk':
      case 'agent_message':
        this.foldMessage('agent_message', ev, ev.kind === 'agent_message', entry.seq, ts);
        break;
      case 'agent_thought_chunk':
      case 'agent_thought':
        this.foldMessage('thought', ev, ev.kind === 'agent_thought', entry.seq, ts);
        break;
      case 'tool_call':
      case 'tool_call_update':
        this.foldToolCall(ev, entry.seq, ts);
        break;
      case 'tool_call_content_chunk':
        this.foldToolContent(ev, ts);
        break;
      case 'plan':
      case 'plan_update':
        this.foldPlan(ev, ts);
        break;
      case 'notice': {
        const { level, text } = noticePayload(ev);
        const item: NoticeItem = { type: 'notice', key: `notice:${entry.seq}`, level, text, ts };
        this.misc.set(item.key, item);
        this.track(item.key);
        break;
      }
      case 'unknown_update': {
        const raw = asRecord(ev.raw);
        const variant = typeof raw?.sessionUpdate === 'string' ? raw.sessionUpdate : entry.eventType;
        const item: UnknownItem = { type: 'unknown', key: `unknown:${entry.seq}`, variant, rawText: condense(ev.raw), ts };
        this.misc.set(item.key, item);
        this.track(item.key);
        break;
      }
      case 'permission_request': {
        const permission = ev.permission;
        const raw = asRecord(ev.raw);
        const requestId = String(permission?.requestId ?? raw?.requestId ?? entry.seq);
        const key = `approval:${requestId}`;
        if (!this.approvals.has(key)) {
          this.approvals.set(key, {
            type: 'approval',
            key,
            approvalId: ev.approvalId ?? requestId,
            requestId,
            title: permission?.title ?? String(raw?.title ?? '等待审批'),
            description: permission?.description ?? '',
            options: permission?.options ?? [],
            state: 'pending',
            ts,
          });
          this.track(key);
        }
        break;
      }
      case 'server_request_cancelled':
      case 'permission_cancelled': {
        const requestId = targetRequestId(ev);
        for (const [key, item] of this.approvals) {
          if (String(item.requestId) === requestId && item.state !== 'stale') {
            this.approvals.set(key, { ...item, state: 'stale' });
          }
        }
        break;
      }
      case 'permission_resolved': {
        const raw = asRecord(ev.raw) ?? {};
        const requestId = targetRequestId(ev);
        const optionId = typeof raw.optionId === 'string' ? raw.optionId : '';
        for (const [key, item] of this.approvals) {
          if (String(item.requestId) !== requestId) {
            continue;
          }
          if (item.state === 'answered' && item.chosen?.optionId === optionId) {
            continue; // 重复决议:状态未变,保留引用
          }
          const option = item.options.find((candidate) => candidate.optionId === optionId);
          this.approvals.set(key, {
            ...item,
            state: 'answered',
            chosen: { optionId, name: option?.name ?? optionId },
          });
        }
        break;
      }
      case 'usage_update':
        if (ev.usage) {
          this.usage = ev.usage;
        }
        break;
      case 'current_mode_update':
        if (ev.modeId) {
          this.modeId = ev.modeId;
        }
        break;
      case 'session_info_update':
        if (ev.title) {
          this.sessionTitle = ev.title;
        }
        break;
      case 'available_commands_update': {
        const raw = asRecord(ev.raw) ?? {};
        if (Array.isArray(raw.commands)) {
          this.availableCommands = (raw.commands as unknown[]).map((command) => String(command));
        }
        break;
      }
      case 'config_option_update': {
        const option = configPayload(ev);
        if (option) {
          const existing = this.configOptions.get(option.id);
          if (!existing) {
            this.configOptions.set(option.id, option);
          } else if (option.values.length > 0) {
            this.configOptions.set(option.id, {
              ...existing,
              values: option.values,
              currentId: option.currentId,
              label: option.label,
            });
          } else if (option.currentId !== null) {
            // 部分更新:只带 current 时保留既有 values,仅切换当前值。
            this.configOptions.set(option.id, { ...existing, currentId: option.currentId });
          }
          this.configOptionsDirty = true;
        }
        break;
      }
      case 'user_prompt': {
        this.turnActive = true;
        const raw = asRecord(ev.raw) ?? {};
        const text = typeof ev.text === 'string' && ev.text ? ev.text : typeof raw.text === 'string' ? raw.text : '';
        if (text) {
          const item: UserMessageItem = { type: 'user_message', key: `prompt:${entry.seq}`, messageId: `prompt-${entry.seq}`, text, ts };
          this.misc.set(item.key, item);
          this.track(item.key);
        }
        break;
      }
      case 'turn_completed':
      case 'turn_failed':
      case 'turn_cancelled':
      case 'process_exit': {
        this.turnActive = false;
        if (ev.kind === 'turn_failed') {
          const raw = asRecord(ev.raw) ?? {};
          const reason = typeof raw.stopReason === 'string' ? raw.stopReason : 'error';
          const item: NoticeItem = { type: 'notice', key: `notice:${entry.seq}`, level: 'error', text: `本轮已中断:${reason}`, ts };
          this.misc.set(item.key, item);
          this.track(item.key);
        }
        break;
      }
      case 'session_started':
      case 'session_resumed':
        this.turnActive = false;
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
        this.misc.set(item.key, item);
        this.track(item.key);
        break;
      }
      default:
        break;
    }
  }

  /** 消息折叠:chunk 追加 / whole 覆盖;仅命中的消息重建 item 引用,其余不动。 */
  private foldMessage(kind: 'user_message' | 'agent_message' | 'thought', ev: NormalizedEvent, whole: boolean, seq: number, ts: number): void {
    const prefix = kind === 'user_message' ? 'user:' : kind === 'agent_message' ? 'agent:' : 'thought:';
    const fallbackId = kind === 'user_message' ? `u-${seq}` : kind === 'agent_message' ? `a-${seq}` : `t-${seq}`;
    const messageId = ev.messageId ?? fallbackId;
    const key = `${prefix}${messageId}`;
    const text = whole ? wholeText(ev) : chunkText(ev);
    const slot = this.messages.get(key);
    if (slot) {
      slot.text = whole ? text : slot.text + text;
      slot.streaming = !whole;
      slot.item = buildMessageItem(slot);
    } else {
      const fresh: Omit<MessageSlot, 'item'> = { key, kind, messageId, text, streaming: !whole, ts };
      this.messages.set(key, { ...fresh, item: buildMessageItem(fresh) });
      this.track(key);
    }
  }

  /** tool_call / tool_call_update:按补丁字段合并;仅命中的工具卡换引用。 */
  private foldToolCall(ev: NormalizedEvent, seq: number, ts: number): void {
    const call = ev.toolCall;
    const toolCallId = call?.toolCallId ?? `tool-${seq}`;
    const key = `tool:${toolCallId}`;
    const existing = this.tools.get(key);
    if (existing) {
      const next: ToolItem = { ...existing };
      let changed = false;
      if (call?.title !== undefined) {
        next.title = call.title;
        changed = true;
      }
      if (call?.name !== undefined) {
        next.name = call.name;
        changed = true;
      }
      if (call?.status !== undefined && call.status !== '') {
        next.status = call.status;
        changed = true;
      }
      if (call?.rawInput !== undefined) {
        next.rawInput = condense(call.rawInput);
        changed = true;
      }
      if (call?.rawOutput !== undefined) {
        next.rawOutput = condense(call.rawOutput);
        changed = true;
      }
      if (changed) {
        this.tools.set(key, next);
      }
    } else {
      this.tools.set(key, {
        type: 'tool',
        key,
        toolCallId,
        name: call?.name ?? '',
        title: call?.title ?? call?.name ?? '工具调用',
        toolKind: call?.kind ?? '',
        status: call?.status ?? 'pending',
        rawInput: condense(call?.rawInput),
        rawOutput: condense(call?.rawOutput),
        contentLines: [],
        ts,
      });
      this.track(key);
    }
  }

  /** tool_call_content_chunk:实时输出按行追加(数组重建,命中才换引用)。 */
  private foldToolContent(ev: NormalizedEvent, ts: number): void {
    const call = ev.toolCall;
    const toolCallId = call?.toolCallId ?? '';
    const key = `tool:${toolCallId}`;
    const delta = chunkText(ev);
    const existing = this.tools.get(key);
    if (existing) {
      if (delta) {
        this.tools.set(key, { ...existing, contentLines: [...existing.contentLines, delta] });
      }
    } else {
      this.tools.set(key, {
        type: 'tool',
        key,
        toolCallId,
        name: '',
        title: '工具调用',
        toolKind: '',
        status: 'in_progress',
        rawInput: '',
        rawOutput: '',
        contentLines: delta ? [delta] : [],
        ts,
      });
      this.track(key);
    }
  }

  /** plan / plan_update:步骤按 id 合并;仅命中的计划卡换引用,未变步骤对象引用保持。 */
  private foldPlan(ev: NormalizedEvent, ts: number): void {
    const { planId, steps } = planPayload(ev);
    const key = `plan:${planId}`;
    const existing = this.plans.get(key);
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
      this.plans.set(key, { ...existing, steps: nextSteps });
    } else {
      this.plans.set(key, { type: 'plan', key, planId, steps: [...steps], ts });
      this.track(key);
    }
  }

  /** 重建快照:items 是新数组,元素引用来自各 Map(未受影响的不换引用)。 */
  private rebuild(): ChatViewModel {
    const items: StreamItem[] = [];
    for (const key of this.orderedKeys) {
      const slot = this.messages.get(key);
      if (slot) {
        items.push(slot.item);
        continue;
      }
      const tool = this.tools.get(key);
      if (tool) {
        items.push(tool);
        continue;
      }
      const plan = this.plans.get(key);
      if (plan) {
        items.push(plan);
        continue;
      }
      const approval = this.approvals.get(key);
      if (approval) {
        items.push(approval);
        continue;
      }
      const miscItem = this.misc.get(key);
      if (miscItem) {
        items.push(miscItem);
      }
    }

    let pendingApproval: ApprovalItem | null = null;
    for (const item of this.approvals.values()) {
      if (item.state === 'pending') {
        pendingApproval = item;
        break;
      }
    }

    if (this.configOptionsDirty) {
      this.configOptionsCache = [...this.configOptions.values()];
      this.configOptionsDirty = false;
    }

    this.vm = {
      items,
      lastSeq: this.lastSeq,
      usage: this.usage,
      modeId: this.modeId,
      sessionTitle: this.sessionTitle,
      availableCommands: this.availableCommands,
      configOptions: this.configOptionsCache,
      pendingApproval,
      turnActive: this.turnActive,
    };
    return this.vm;
  }
}
