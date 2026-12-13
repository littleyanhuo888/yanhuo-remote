import type { JournalEvent, NormalizedEvent, PermissionOption, SessionRecord } from './types';

/* ═══════════════════════════════════════════════════════════════════════
 * chat-v3 → yanhuo legacy journal 适配层
 *
 * 手机端现有 ChatAggregator/HistoryLoader 是一套稳定、经过测试的 UI 折叠管线。
 * 本适配层不把 chat-v3 envelope 直接塞进 UI,而是无损转换成 legacy journal
 * 事件形态,从而保留:稳定 item key、乐观 echo、工具卡分组、审批状态机、
 * IndexedDB 首屏缓存与向上分页。转换只发生在内存中;controld 与浏览器都不
 * 把云端聊天正文写到服务端数据库。
 * ═══════════════════════════════════════════════════════════════════════ */

export interface ChatV3Cursor {
  epoch: string;
  seq: number;
}

export interface ChatV3UserContent {
  type: string;
  text?: string;
  hidden?: boolean;
  attachmentId?: string;
  fileId?: string;
  name?: string;
  mimeType?: string;
  sizeBytes?: number;
  width?: number;
  height?: number;
  [key: string]: unknown;
}

export interface ChatV3ToolContent {
  type: string;
  text?: string;
  path?: string;
  oldText?: string | null;
  newText?: string;
  deleted?: boolean;
  command?: string;
  output?: string;
  exitCode?: number;
  truncated?: boolean;
  [key: string]: unknown;
}

export interface ChatV3Item {
  id: string;
  parentItemId?: string;
  kind: string;
  startedAtMs?: number;
  completedAtMs?: number;
  content?: ChatV3UserContent[] | ChatV3ToolContent[];
  text?: string;
  title?: string;
  toolKind?: string;
  toolName?: string;
  status?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  bodyOmitted?: boolean;
  entries?: Array<{ text?: string; status?: string }>;
  targetItemId?: string | null;
  reason?: string;
  detail?: ChatV3ToolContent[];
  options?: Array<{ optionId?: string; label?: string; kind?: string }>;
  decision?: { type?: string; optionId?: string };
  noticeKind?: string;
  [key: string]: unknown;
}

export interface ChatV3Turn {
  id: string;
  status: 'running' | 'completed' | 'failed' | 'interrupted' | string;
  error?: { message?: string; kind?: string; detail?: string; loginCommand?: string };
  usage?: {
    inputTokens?: number;
    cachedInputTokens?: number;
    outputTokens?: number;
    contextUsed?: number;
    contextSize?: number;
    costUsd?: number;
  };
  sessionUsage?: { contextUsed?: number; contextSize?: number; costUsd?: number };
  startedAtMs?: number;
  completedAtMs?: number;
  [key: string]: unknown;
}

export interface ChatV3SessionState {
  status: string;
  harness: string;
  title?: string;
  modeId?: string;
  modelId?: string;
  availableModes?: Array<{ id: string; label: string }>;
  availableModels?: Array<{ id: string; label: string }>;
  availableCommands?: Array<{ name: string; description?: string; hint?: string; category?: string }>;
  configOptions?: Array<{
    id: string;
    label?: string;
    currentValue?: string;
    options?: Array<{ id: string; label?: string; description?: string }>;
  }>;
  harnessSessionId?: string;
  queuePaused?: boolean;
  usageLimit?: { message?: string; [key: string]: unknown };
  backgroundTasks?: unknown[];
  [key: string]: unknown;
}

export type ChatV3DurableEvent =
  | { type: 'item'; item: ChatV3Item; turnId: string }
  | { type: 'turn'; turn: ChatV3Turn }
  | { type: 'session'; session: ChatV3SessionState };

export interface ChatV3DurableEnvelope {
  v: 1;
  sessionId: string;
  ts: number;
  cursor: ChatV3Cursor;
  event: ChatV3DurableEvent;
}

export interface ChatV3ResetEnvelope {
  v: 1;
  sessionId: string;
  ts: number;
  reset: { reason: string };
}

export interface ChatV3DeltaEnvelope {
  v: 1;
  sessionId: string;
  ts: number;
  delta: { type: string; itemId: string; append: string; parentItemId?: string };
}

export type ChatV3Envelope = ChatV3DurableEnvelope | ChatV3ResetEnvelope | ChatV3DeltaEnvelope;

export function isChatV3DurableEnvelope(value: unknown): value is ChatV3DurableEnvelope {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const envelope = value as Partial<ChatV3DurableEnvelope>;
  return (
    envelope.v === 1 &&
    typeof envelope.sessionId === 'string' &&
    typeof envelope.ts === 'number' &&
    Boolean(envelope.cursor) &&
    typeof envelope.cursor?.epoch === 'string' &&
    typeof envelope.cursor?.seq === 'number' &&
    Boolean(envelope.event) &&
    typeof envelope.event?.type === 'string'
  );
}

export function isChatV3ResetEnvelope(value: unknown): value is ChatV3ResetEnvelope {
  return Boolean(value) && typeof value === 'object' && Boolean((value as ChatV3ResetEnvelope).reset) && typeof (value as ChatV3ResetEnvelope).reset?.reason === 'string';
}

export function serializeChatV3Cursor(cursor: ChatV3Cursor): string {
  return `${cursor.epoch}:${cursor.seq}`;
}

export function parseChatV3Cursor(value: string): ChatV3Cursor | null {
  const splitAt = value.lastIndexOf(':');
  if (splitAt <= 0) {
    return null;
  }
  const epoch = value.slice(0, splitAt);
  const seq = Number(value.slice(splitAt + 1));
  if (!epoch || !Number.isInteger(seq) || seq < 0) {
    return null;
  }
  return { epoch, seq };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function isHiddenSupersetText(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.startsWith('<superset-context>') && trimmed.endsWith('</superset-context>');
}

function visibleUserContent(content: ChatV3UserContent[] | undefined): ChatV3UserContent[] {
  if (!Array.isArray(content)) {
    return [];
  }
  return content.filter((part) => {
    if (!part || typeof part !== 'object') {
      return false;
    }
    if (part.hidden === true) {
      return false;
    }
    return !(part.type === 'text' && typeof part.text === 'string' && isHiddenSupersetText(part.text));
  });
}

function userText(content: ChatV3UserContent[]): string {
  return content.map((part) => (part.type === 'text' && typeof part.text === 'string' ? part.text : '')).join('');
}

function userBlocks(content: ChatV3UserContent[]): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [];
  for (const part of content) {
    if (part.type === 'text') {
      blocks.push({ type: 'text', text: part.text ?? '' });
      continue;
    }
    if (part.type === 'attachment' && typeof part.mimeType === 'string' && part.mimeType.startsWith('image/')) {
      const block: Record<string, unknown> = {
        type: 'image',
        name: part.name ?? 'image',
        mimeType: part.mimeType,
        size: part.sizeBytes ?? 0,
        width: part.width ?? 0,
        height: part.height ?? 0,
      };
      // chat-v3 的图片字节在桌面附件存储中,item 只携带 attachmentId/fileId。
      // 这里不伪造 base64;占位元数据让 UI 知道有图片,字节桥接在联调清单中。
      if (typeof part.attachmentId === 'string') {
        block.attachmentId = part.attachmentId;
      }
      if (typeof part.fileId === 'string') {
        block.fileId = part.fileId;
      }
      blocks.push(block);
    }
  }
  return blocks;
}

function toolContentText(content: ChatV3ToolContent[] | undefined): string {
  if (!Array.isArray(content)) {
    return '';
  }
  const chunks: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') {
      continue;
    }
    if (part.type === 'text' && typeof part.text === 'string') {
      chunks.push(part.text);
    } else if (part.type === 'terminal') {
      const command = typeof part.command === 'string' && part.command ? `$ ${part.command}\n` : '';
      const output = typeof part.output === 'string' ? part.output : '';
      const exit = typeof part.exitCode === 'number' ? `\n[exit ${part.exitCode}]` : '';
      chunks.push(`${command}${output}${exit}`);
    } else if (part.type === 'diff') {
      const path = typeof part.path === 'string' ? part.path : '';
      const next = typeof part.newText === 'string' ? part.newText : '';
      chunks.push(`${path ? `# ${path}\n` : ''}${next}`);
    }
  }
  return chunks.filter((chunk) => chunk !== '').join('\n');
}

function normalizedToolStatus(status: string | undefined): string {
  switch ((status ?? '').trim().toLowerCase()) {
    case 'running':
      return 'in_progress';
    case 'canceled':
      return 'cancelled';
    case 'complete':
      return 'completed';
    default:
      return status ?? 'pending';
  }
}

function approvalOptions(item: ChatV3Item): PermissionOption[] {
  if (!Array.isArray(item.options)) {
    return [];
  }
  return item.options.flatMap((option) => {
    const optionId = typeof option.optionId === 'string' ? option.optionId : '';
    if (!optionId) {
      return [];
    }
    return [{
      optionId,
      name: typeof option.label === 'string' && option.label ? option.label : optionId,
      kind: typeof option.kind === 'string' ? option.kind : '',
    }];
  });
}

function payload(kind: NormalizedEvent['kind'], fields: Record<string, unknown>): string {
  return JSON.stringify({ kind, ...fields });
}

function journalEvent(envelope: ChatV3DurableEnvelope, eventType: string, payloadJson: string, turnId?: string, hasBlob?: boolean): JournalEvent {
  const event: JournalEvent = {
    sessionId: envelope.sessionId,
    seq: envelope.cursor.seq,
    eventType,
    payloadJson,
    createdAt: envelope.ts,
  };
  if (turnId) {
    event.turnId = turnId;
  }
  if (hasBlob) {
    event.hasBlob = true;
  }
  return event;
}

function adaptItem(envelope: ChatV3DurableEnvelope, item: ChatV3Item, turnId: string): JournalEvent | null {
  switch (item.kind) {
    case 'user_message': {
      const content = visibleUserContent(item.content as ChatV3UserContent[] | undefined);
      if (item.discarded === true) {
        return journalEvent(envelope, 'sync_marker', payload('sync_marker', { raw: { reason: 'discarded_user_message', itemId: item.id } }), turnId);
      }
      return journalEvent(
        envelope,
        'user_message',
        payload('user_message', {
          messageId: item.id,
          text: userText(content),
          content: userBlocks(content),
          clientId: item.clientId,
          queued: item.queued === true ? true : undefined,
        }),
        turnId,
        item.bodyOmitted === true,
      );
    }
    case 'agent_message':
      return journalEvent(envelope, 'agent_message', payload('agent_message', {
        messageId: item.id,
        text: typeof item.text === 'string' ? item.text : '',
        raw: { model: item.model, attachments: item.attachments },
      }), turnId, item.bodyOmitted === true);
    case 'reasoning':
      return journalEvent(envelope, 'agent_thought', payload('agent_thought', {
        messageId: item.id,
        text: typeof item.text === 'string' ? item.text : typeof item.summary === 'string' ? item.summary : '',
      }), turnId, item.bodyOmitted === true);
    case 'tool_call': {
      const output = item.rawOutput !== undefined ? item.rawOutput : toolContentText(item.content as ChatV3ToolContent[] | undefined);
      return journalEvent(envelope, 'tool_call', payload('tool_call', {
        toolCall: {
          toolCallId: item.id,
          title: typeof item.title === 'string' ? item.title : typeof item.toolName === 'string' ? item.toolName : '工具调用',
          name: typeof item.toolName === 'string' ? item.toolName : '',
          kind: typeof item.toolKind === 'string' ? item.toolKind : '',
          status: normalizedToolStatus(item.status),
          rawInput: item.rawInput,
          rawOutput: output,
        },
      }), turnId, item.bodyOmitted === true);
    }
    case 'plan':
      return journalEvent(envelope, 'plan', payload('plan', {
        messageId: item.id,
        raw: {
          plan: {
            id: item.id,
            entries: (Array.isArray(item.entries) ? item.entries : []).map((entry, index) => ({
              id: String(index),
              content: typeof entry.text === 'string' ? entry.text : '',
              status: typeof entry.status === 'string' ? entry.status : 'pending',
            })),
          },
        },
      }), turnId, item.bodyOmitted === true);
    case 'approval_request': {
      const status = typeof item.status === 'string' ? item.status : 'pending';
      if (status === 'answered') {
        const decision = asRecord(item.decision);
        const optionId = typeof decision?.optionId === 'string' ? decision.optionId : typeof decision?.type === 'string' ? decision.type : '';
        return journalEvent(envelope, 'permission_resolved', payload('permission_resolved', {
          approvalId: item.id,
          optionId,
          raw: { approvalId: item.id, optionId, decision: item.decision },
        }), turnId);
      }
      if (status === 'stale') {
        return journalEvent(envelope, 'permission_cancelled', payload('permission_cancelled', {
          approvalId: item.id,
          raw: { approvalId: item.id, reason: 'stale' },
        }), turnId);
      }
      return journalEvent(envelope, 'permission_request', payload('permission_request', {
        approvalId: item.id,
        sessionId: envelope.sessionId,
        permission: {
          approvalId: item.id,
          requestId: item.id,
          sessionId: envelope.sessionId,
          title: typeof item.title === 'string' ? item.title : '等待审批',
          description: typeof item.reason === 'string' ? item.reason : toolContentText(item.detail),
          options: approvalOptions(item),
        },
      }), turnId);
    }
    case 'notice':
      return journalEvent(envelope, 'notice', payload('notice', {
        text: typeof item.text === 'string' ? item.text : '',
        raw: { level: item.noticeKind === 'error' ? 'error' : 'info', noticeKind: item.noticeKind, text: item.text },
      }), turnId);
    default:
      return journalEvent(envelope, 'unknown_update', payload('unknown_update', {
        raw: { sessionUpdate: item.kind, item },
      }), turnId);
  }
}

function usagePayload(turn: ChatV3Turn): Record<string, unknown> {
  const sessionUsage = turn.sessionUsage;
  if (sessionUsage && typeof sessionUsage.contextUsed === 'number' && typeof sessionUsage.contextSize === 'number') {
    return {
      used: sessionUsage.contextUsed,
      size: sessionUsage.contextSize,
      cost: typeof sessionUsage.costUsd === 'number' ? sessionUsage.costUsd : undefined,
    };
  }
  const usage = turn.usage;
  if (!usage) {
    return {};
  }
  const used = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
  if (!used && typeof usage.costUsd !== 'number') {
    return {};
  }
  return { used, size: typeof usage.contextSize === 'number' ? usage.contextSize : 0, cost: usage.costUsd };
}

function adaptTurn(envelope: ChatV3DurableEnvelope, turn: ChatV3Turn): JournalEvent | null {
  const usage = usagePayload(turn);
  if (turn.status === 'completed') {
    return journalEvent(envelope, 'turn_completed', payload('turn_completed', { usage, raw: { turn } }), turn.id);
  }
  if (turn.status === 'failed') {
    const reason = turn.error?.message || turn.error?.kind || 'error';
    return journalEvent(envelope, 'turn_failed', payload('turn_failed', { usage, raw: { stopReason: reason, turn } }), turn.id);
  }
  if (turn.status === 'interrupted') {
    return journalEvent(envelope, 'turn_cancelled', payload('turn_cancelled', { usage, raw: { turn } }), turn.id);
  }
  // running turn 不产生独立 UI 卡片,但必须保留 seq 连续性;journal 游标契约不允许空洞。
  return journalEvent(envelope, 'sync_marker', payload('sync_marker', { raw: { reason: 'turn_running', turnId: turn.id } }), turn.id);
}

function adaptSession(envelope: ChatV3DurableEnvelope, session: ChatV3SessionState): JournalEvent {
  return journalEvent(envelope, 'session_snapshot', payload('session_snapshot', {
    raw: {
      sessionSnapshot: {
        status: session.status,
        harness: session.harness,
        title: session.title,
        modeId: session.modeId,
        modelId: session.modelId,
        availableModes: session.availableModes,
        availableModels: session.availableModels,
        availableCommands: session.availableCommands,
        configOptions: session.configOptions,
        queuePaused: session.queuePaused,
      },
    },
  }));
}

/** 把一枚 durable envelope 转成 legacy journal 事件;running turn/丢弃消息等无 UI 语义时返回 null。 */
export function adaptChatV3DurableEnvelope(envelope: ChatV3DurableEnvelope): JournalEvent | null {
  if (!isChatV3DurableEnvelope(envelope) || envelope.cursor.seq <= 0) {
    return null;
  }
  if (envelope.event.type === 'item') {
    return adaptItem(envelope, envelope.event.item, envelope.event.turnId);
  }
  if (envelope.event.type === 'turn') {
    return adaptTurn(envelope, envelope.event.turn);
  }
  if (envelope.event.type === 'session') {
    return adaptSession(envelope, envelope.event.session);
  }
  return null;
}

export function adaptChatV3Envelopes(envelopes: ChatV3DurableEnvelope[]): JournalEvent[] {
  return envelopes.map(adaptChatV3DurableEnvelope).filter((event): event is JournalEvent => event !== null);
}

export interface ChatV3SessionListEntry {
  sessionId: string;
  scopeId: string;
  harness: string;
  harnessSessionId?: string | null;
  agentConfigId?: string | null;
  status?: string;
  title?: string | null;
  updatedAt?: number;
  closedAt?: number;
  live?: boolean;
  [key: string]: unknown;
}

/** chat-v3 列表行 → 手机端现有 SessionRecord;时间与状态保持桌面权威值。 */
export function adaptChatV3Session(row: ChatV3SessionListEntry): SessionRecord {
  const closed = typeof row.closedAt === 'number' && row.closedAt > 0;
  const updatedAt = typeof row.updatedAt === 'number' ? row.updatedAt : 0;
  const record: SessionRecord = {
    id: row.sessionId,
    workspaceId: row.scopeId,
    profileId: row.harness,
    status: closed || row.status === 'dead' ? 'closed' : 'active',
    lastSeq: 0,
    createdAt: updatedAt,
    updatedAt,
  };
  if (row.title) {
    record.title = row.title;
  }
  if (typeof row.harnessSessionId === 'string') {
    record.nativeSessionId = row.harnessSessionId;
  }
  if (closed) {
    record.closedAt = row.closedAt;
  }
  return record;
}
