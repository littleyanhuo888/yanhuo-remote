import type { JournalEvent, NormalizedEvent, PermissionOption, UsageEvent } from './types';
import { parseJournalPayload } from './types';

/**
 * M1 聊天视图模型 — 把 journal 事件流折叠成 UI 可直接渲染的条目。
 * 聚合规则镜像 H5 演示(design/mobile-h5-demo.html §"事件→UI")与设计 §6.3-6:
 *   chunk→message 合并、tool_call 状态补丁、plan 步骤补丁、
 *   pending 审批表、usage/mode/config 会话态。
 * 纯函数、无副作用:buildChatViewModel(全量 entries) 每次轮询批后重算即可
 * (单批事件量小,重算成本可忽略;流式防抖由组件层负责)。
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
