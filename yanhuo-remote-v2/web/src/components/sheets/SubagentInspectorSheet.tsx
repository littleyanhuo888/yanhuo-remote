import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { createCommandId } from '../../lib/api';
import { CloudProcedureMissingError, hostTrpc } from '../../lib/transport/cloud';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import './sheets.css';

/**
 * 子代理检查器(RFC §5.3)。
 *
 * 数据面使用 chat-v3 getOutline/getItemBodies 且显式 nestedSubagents:true;
 * getItemBodies 的 items 是 StoredItem 包装({item, turnId}),不是裸 item。
 * 介入/转后台使用 chat-v3 steerSubagent/backgroundSubagent,并按 item.canSteer /
 * item.canBackground 诚实 gated;旧 host 缺 procedure 时降级为“不支持”,不崩溃。
 */

export type SubagentUserContent =
  | { type: 'text'; text: string; hidden?: boolean }
  | { type: 'attachment'; attachmentId?: string; fileId?: string; name: string; mimeType: string; sizeBytes?: number };

export interface SubagentItem {
  id: string;
  kind: string;
  parentItemId?: string;
  startedAtMs?: number;
  completedAtMs?: number;
  title?: string;
  toolKind?: string;
  toolName?: string;
  status?: string;
  content?: Array<{
    type: string;
    text?: string;
    command?: string;
    output?: string;
    path?: string;
  }>;
  rawInput?: unknown;
  rawOutput?: unknown;
  text?: string;
  subagent?: boolean;
  subagentStatus?: 'running' | 'idle' | 'stopped' | 'failed' | string;
  canSteer?: boolean;
  canStop?: boolean;
  canBackground?: boolean;
  bodyOmitted?: boolean;
}

export interface SubagentStoredItem {
  item: SubagentItem;
  turnId: string;
}

export interface SubagentOutlineResult {
  ok: boolean;
  outline?: {
    items?: SubagentStoredItem[];
  };
  reset?: string;
}

export interface SubagentItemBodiesResult {
  ok: boolean;
  items?: SubagentStoredItem[];
  reset?: string;
}

export type SteerSubagentOutcome = 'steered' | 'finished' | 'unsupported';
export type BackgroundSubagentOutcome = 'moved' | 'refused' | 'unsupported';

export type StopSubagentOutcome = 'stopped' | 'refused' | 'unsupported';

export interface SubagentInspectorOperations {
  getOutline(input: { sessionId: string; nestedSubagents: true }): Promise<SubagentOutlineResult>;
  getItemBodies(input: { sessionId: string; itemIds: string[]; nestedSubagents: true }): Promise<SubagentItemBodiesResult>;
  steerSubagent(input: { sessionId: string; taskId: string; content: SubagentUserContent[] }): Promise<{ result: SteerSubagentOutcome }>;
  backgroundSubagent(input: { sessionId: string; taskId: string }): Promise<{ result: BackgroundSubagentOutcome }>;
  stopSubagent(input: { sessionId: string; taskId: string }): Promise<{ result: StopSubagentOutcome }>;
}

export interface SubagentInspectorSheetProps {
  open: boolean;
  onClose: () => void;
  hostId: string;
  sessionId: string;
  /** 测试可注入 fake;缺省使用 hostTrpc /chat-v3 的真实 procedure。 */
  operations?: SubagentInspectorOperations;
  /** outline 轮询;0 或负数关闭。 */
  refreshIntervalMs?: number;
  /** 单个子代理最多展示的嵌套条目。 */
  maxTimelineItems?: number;
}

const DEFAULT_REFRESH_MS = 4_000;
const DEFAULT_TIMELINE_ITEMS = 80;
const BODY_PREVIEW_CHARS = 4_000;

const closeIcon = (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M18 6 6 18" />
    <path d="m6 6 12 12" />
  </svg>
);

const refreshIcon = (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M21 12a9 9 0 0 1-15.5 6.2" />
    <path d="M3 12a9 9 0 0 1 15.5-6.2" />
    <path d="M18.5 2v4h-4" />
    <path d="M5.5 22v-4h4" />
  </svg>
);

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : '操作失败，请稍后重试。';
}

function isMissingProcedureError(error: unknown): boolean {
  // hostTrpc 已经把非 tRPC 404/501 与 tRPC NOT_IMPLEMENTED 归一成
  // CloudProcedureMissingError;兼容测试/注入客户端抛出的三种历史文本形态。
  if (error instanceof CloudProcedureMissingError) {
    return true;
  }
  const message = error instanceof Error ? error.message : '';
  return /no\s+(?:"(?:query|mutation)"-)?procedure\s+found\s+on\s+path|procedure\s+.*not\s+found\s+on\s+server|主机不支持该功能/i.test(message);
}

function createChatV3SubagentOperations(hostId: string): SubagentInspectorOperations {
  return {
    getOutline(input) {
      return hostTrpc<SubagentOutlineResult>(hostId, '/chat-v3', 'getOutline', input, { query: true });
    },

    getItemBodies(input) {
      return hostTrpc<SubagentItemBodiesResult>(hostId, '/chat-v3', 'getItemBodies', input, { query: true });
    },

    async steerSubagent(input) {
      try {
        return await hostTrpc<{ result: 'steered' | 'finished' }>(hostId, '/chat-v3', 'steerSubagent', {
          commandId: createCommandId(),
          ...input,
        }, { query: false });
      } catch (error) {
        if (isMissingProcedureError(error)) {
          return { result: 'unsupported' };
        }
        throw error;
      }
    },

    async backgroundSubagent(input) {
      try {
        return await hostTrpc<{ result: 'moved' | 'refused' }>(hostId, '/chat-v3', 'backgroundSubagent', {
          commandId: createCommandId(),
          ...input,
        }, { query: false });
      } catch (error) {
        if (isMissingProcedureError(error)) {
          return { result: 'unsupported' };
        }
        throw error;
      }
    },

    async stopSubagent(input) {
      // host 无独立 stopSubagent 过程,但 stopBackgroundTask 的实现
      // (chat-runtime acpAdapter)对子代理 taskId 同样生效:命中子代理时
      // 走 session/cancel 取消。UI 侧以 item.canStop 门控,与 host 的
      // run.item.canStop 检查同一来源,语义一致。
      try {
        const stopped = await hostTrpc<boolean>(hostId, '/chat-v3', 'stopBackgroundTask', {
          commandId: createCommandId(),
          ...input,
        }, { query: false });
        return { result: stopped ? 'stopped' : 'refused' };
      } catch (error) {
        if (isMissingProcedureError(error)) {
          return { result: 'unsupported' };
        }
        throw error;
      }
    },
  };
}

function isSubagentItem(item: SubagentItem): boolean {
  return item.kind === 'tool_call' && item.subagent === true;
}

function itemStartedAt(stored: SubagentStoredItem): number {
  return stored.item.startedAtMs ?? 0;
}

function buildItemMap(items: SubagentStoredItem[]): Map<string, SubagentStoredItem> {
  return new Map(items.map((stored) => [stored.item.id, stored]));
}

function buildChildrenMap(items: SubagentStoredItem[]): Map<string, SubagentStoredItem[]> {
  const children = new Map<string, SubagentStoredItem[]>();
  for (const stored of items) {
    const parent = stored.item.parentItemId;
    if (!parent) {
      continue;
    }
    const list = children.get(parent) ?? [];
    list.push(stored);
    children.set(parent, list);
  }
  for (const list of children.values()) {
    list.sort((a, b) => itemStartedAt(a) - itemStartedAt(b));
  }
  return children;
}

function collectDescendants(rootId: string, children: Map<string, SubagentStoredItem[]>): SubagentStoredItem[] {
  const output: SubagentStoredItem[] = [];
  const seen = new Set<string>([rootId]);
  const walk = (id: string) => {
    for (const child of children.get(id) ?? []) {
      if (seen.has(child.item.id)) {
        continue;
      }
      seen.add(child.item.id);
      output.push(child);
      walk(child.item.id);
    }
  };
  walk(rootId);
  return output;
}

function hasSubagentAncestor(stored: SubagentStoredItem, itemMap: Map<string, SubagentStoredItem>): boolean {
  const seen = new Set<string>();
  let parent = stored.item.parentItemId;
  while (parent && !seen.has(parent)) {
    seen.add(parent);
    const owner = itemMap.get(parent);
    if (!owner) {
      return false;
    }
    if (isSubagentItem(owner.item)) {
      return true;
    }
    parent = owner.item.parentItemId;
  }
  return false;
}

function depthWithin(rootId: string, stored: SubagentStoredItem, itemMap: Map<string, SubagentStoredItem>): number {
  let depth = 0;
  const seen = new Set<string>([stored.item.id]);
  let parent = stored.item.parentItemId;
  while (parent && parent !== rootId && !seen.has(parent)) {
    seen.add(parent);
    depth += 1;
    parent = itemMap.get(parent)?.item.parentItemId;
  }
  return parent === rootId ? depth : depth + 1;
}

function subagentStatusLabel(item: SubagentItem): string {
  const status = item.subagentStatus ?? item.status ?? 'running';
  switch (status) {
    case 'running':
      return '运行中';
    case 'idle':
      return '等待输入';
    case 'stopped':
    case 'completed':
      return '已结束';
    case 'failed':
      return '失败';
    case 'canceled':
    case 'cancelled':
      return '已取消';
    default:
      return status;
  }
}

function itemKindLabel(item: SubagentItem): string {
  if (isSubagentItem(item)) {
    return '子代理';
  }
  switch (item.kind) {
    case 'agent_message':
      return '回复';
    case 'reasoning':
      return '思考';
    case 'tool_call':
      return item.toolName || item.toolKind || '工具';
    case 'approval_request':
      return '待确认';
    case 'user_message':
      return '介入';
    default:
      return item.kind;
  }
}

function itemSummary(item: SubagentItem): string {
  if (item.title) {
    return item.title;
  }
  if (item.text) {
    return item.text;
  }
  const terminal = item.content?.find((part) => part.type === 'terminal' && part.command);
  if (terminal?.command) {
    return terminal.command;
  }
  const text = item.content?.find((part) => part.type === 'text' && part.text)?.text;
  return text || item.id;
}

function formatDuration(startedAtMs: number | undefined, completedAtMs: number | undefined): string {
  if (!startedAtMs) {
    return '—';
  }
  const end = completedAtMs ?? Date.now();
  const seconds = Math.max(0, Math.round((end - startedAtMs) / 1000));
  if (seconds < 60) {
    return `${seconds}s`;
  }
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return `${minutes}m ${seconds % 60}s`;
  }
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function condenseUnknown(value: unknown): string {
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

function capPreview(text: string): { text: string; truncated: boolean } {
  if (text.length <= BODY_PREVIEW_CHARS) {
    return { text, truncated: false };
  }
  return { text: `${text.slice(0, BODY_PREVIEW_CHARS)}\n…(正文已按移动端上限截断)`, truncated: true };
}

function bodyPreview(item: SubagentItem): { text: string; truncated: boolean } {
  const sections: string[] = [];
  if (item.text) {
    sections.push(item.text);
  }
  for (const part of item.content ?? []) {
    if (part.type === 'terminal') {
      sections.push(`$ ${part.command ?? ''}`.trim());
      if (part.output) {
        sections.push(part.output);
      }
    } else if (part.type === 'text' && part.text) {
      sections.push(part.text);
    } else if (part.type === 'diff' && part.path) {
      sections.push(`diff ${part.path}`);
    }
  }
  const input = condenseUnknown(item.rawInput);
  const output = condenseUnknown(item.rawOutput);
  if (input) {
    sections.push(`输入:\n${input}`);
  }
  if (output) {
    sections.push(`输出:\n${output}`);
  }
  return capPreview(sections.join('\n\n').trim());
}

const rootStripStyle: CSSProperties = {
  display: 'flex',
  gap: 6,
  overflowX: 'auto',
  overflowY: 'hidden',
  padding: '2px 0 6px',
  scrollbarWidth: 'none',
};

const detailCardStyle: CSSProperties = {
  border: '1px solid var(--border)',
  borderRadius: 12,
  background: 'var(--card)',
  padding: 11,
  marginTop: 10,
};

const timelineRowStyle: CSSProperties = {
  width: '100%',
  minHeight: 44,
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  padding: '8px 9px',
  borderBottom: '1px solid var(--hairline)',
  color: 'var(--fg)',
  textAlign: 'left',
};

const preStyle: CSSProperties = {
  maxHeight: 220,
  overflow: 'auto',
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  userSelect: 'text',
  borderRadius: 9,
  border: '1px solid var(--hairline)',
  background: 'var(--bg-deep)',
  color: 'var(--muted)',
  padding: 10,
  fontFamily: 'var(--mono)',
  fontSize: 11,
  lineHeight: 1.55,
};

export function SubagentInspectorSheet({
  open,
  onClose,
  hostId,
  sessionId,
  operations,
  refreshIntervalMs = DEFAULT_REFRESH_MS,
  maxTimelineItems = DEFAULT_TIMELINE_ITEMS,
}: SubagentInspectorSheetProps) {
  const ops = useMemo(() => operations ?? createChatV3SubagentOperations(hostId), [operations, hostId]);
  const focusTrap = useFocusTrap<HTMLElement>({ active: open, onClose });

  const [items, setItems] = useState<SubagentStoredItem[]>([]);
  const [bodies, setBodies] = useState<Map<string, SubagentStoredItem>>(new Map());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const [selectedRootId, setSelectedRootId] = useState('');
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [steerDraft, setSteerDraft] = useState({ rootId: '', text: '' });
  const [steerDraftSelection, setSteerDraftSelection] = useState('');
  const [expandedItemId, setExpandedItemId] = useState('');
  const [actionBusy, setActionBusy] = useState<'steer' | 'background' | 'stop' | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const generationRef = useRef(0);
  const listSeqRef = useRef(0);
  const detailGenerationRef = useRef(0);
  const detailSeqRef = useRef(0);
  const unsupportedRef = useRef(false);
  const bodiesUnsupportedRef = useRef(false);

  const mergedItems = useMemo(() => items.map((stored) => bodies.get(stored.item.id) ?? stored), [items, bodies]);
  const outlineItemMap = useMemo(() => buildItemMap(items), [items]);
  const outlineChildrenMap = useMemo(() => buildChildrenMap(items), [items]);
  const itemMap = useMemo(() => buildItemMap(mergedItems), [mergedItems]);
  const childrenMap = useMemo(() => buildChildrenMap(mergedItems), [mergedItems]);
  const roots = useMemo(() => mergedItems
    .filter((stored) => isSubagentItem(stored.item) && !hasSubagentAncestor(stored, itemMap))
    .sort((a, b) => itemStartedAt(a) - itemStartedAt(b)), [mergedItems, itemMap]);
  const selectedRoot = selectedRootId ? itemMap.get(selectedRootId) ?? null : null;
  const descendants = useMemo(
    () => (selectedRoot ? collectDescendants(selectedRoot.item.id, childrenMap) : []),
    [selectedRoot, childrenMap],
  );
  const visibleTimeline = descendants.slice(0, Math.max(1, maxTimelineItems));
  const hiddenTimelineCount = Math.max(0, descendants.length - visibleTimeline.length);

  /* 草稿按 selection 派生重置。不要用 passive effect 清空文本:测试/极快输入
   * 可能在 effect 前进入新 selection,effect 会误删用户刚敲下的指令。 */
  if (steerDraftSelection !== selectedRootId) {
    setSteerDraftSelection(selectedRootId);
    setSteerDraft({ rootId: selectedRootId, text: '' });
  }
  const steerText = steerDraft.rootId === selectedRootId ? steerDraft.text : '';

  const loadOutline = useCallback(async (generation: number, quiet = false) => {
    const seq = ++listSeqRef.current;
    if (!quiet) {
      setLoading(true);
    }
    try {
      const result = await ops.getOutline({ sessionId, nestedSubagents: true });
      if (generationRef.current !== generation || seq !== listSeqRef.current) {
        return;
      }
      if (!result.ok) {
        throw new Error(result.reset === 'session_not_found' ? '会话不存在或尚未恢复。' : `会话历史需要重同步(${result.reset || '未知原因'})。`);
      }
      const nextItems = result.outline?.items ?? [];
      setItems(nextItems);
      setError(null);
      unsupportedRef.current = false;
      setUnsupported(false);
      setSelectedRootId((current) => {
        if (current && nextItems.some((stored) => stored.item.id === current && isSubagentItem(stored.item))) {
          return current;
        }
        const nextMap = buildItemMap(nextItems);
        const first = nextItems
          .filter((stored) => isSubagentItem(stored.item) && !hasSubagentAncestor(stored, nextMap))
          .sort((a, b) => itemStartedAt(a) - itemStartedAt(b))[0];
        return first?.item.id ?? '';
      });
    } catch (cause) {
      if (generationRef.current === generation && seq === listSeqRef.current) {
        if (isMissingProcedureError(cause)) {
          unsupportedRef.current = true;
          setUnsupported(true);
          setError(null);
        } else {
          setError(errorText(cause));
        }
      }
    } finally {
      if (generationRef.current === generation && seq === listSeqRef.current) {
        setLoading(false);
      }
    }
  }, [ops, sessionId]);

  useEffect(() => {
    if (!open) {
      return undefined;
    }
    const generation = ++generationRef.current;
    setItems([]);
    setBodies(new Map());
    setSelectedRootId('');
    setError(null);
    unsupportedRef.current = false;
    bodiesUnsupportedRef.current = false;
    setUnsupported(false);
    setActionMessage(null);
    setActionError(null);
    void loadOutline(generation);
    let timer: number | undefined;
    if (refreshIntervalMs > 0) {
      timer = window.setInterval(() => {
        // 老 host 缺 getOutline 时停止后台重试;用户仍可点「刷新」显式重试。
        if (!unsupportedRef.current) {
          void loadOutline(generation, true);
        }
      }, refreshIntervalMs);
    }
    return () => {
      if (generationRef.current === generation) {
        generationRef.current += 1;
      }
      listSeqRef.current += 1;
      if (timer !== undefined) {
        window.clearInterval(timer);
      }
    };
  }, [open, loadOutline, refreshIntervalMs]);

  useEffect(() => {
    setActionMessage(null);
    setActionError(null);
    setBodies(new Map());
    setExpandedItemId('');
  }, [selectedRootId]);

  /* 按需补齐 StoredItem body。outline 中 tool_call.rawInput/rawOutput/content 被省略,
   * 这里必须传 nestedSubagents:true,否则嵌套工具正文会被 host 正确过滤掉。
   * 重要:请求计划只看原始 outline(items),不看 mergedItems;否则正文写入 bodies
   * 后会改变依赖并触发“清空/重取”的无限循环。 */
  useEffect(() => {
    if (!open || !selectedRootId || bodiesUnsupportedRef.current) {
      return undefined;
    }
    const outlineRoot = outlineItemMap.get(selectedRootId);
    if (!outlineRoot) {
      return undefined;
    }
    const generation = ++detailGenerationRef.current;
    setDetailError(null);
    const outlineDescendants = collectDescendants(outlineRoot.item.id, outlineChildrenMap);
    const allIds = [outlineRoot.item.id, ...outlineDescendants.map((stored) => stored.item.id)]
      .filter((id, index, array) => array.indexOf(id) === index);
    const ids = allIds.slice(0, 100);
    const capped = allIds.length > ids.length;
    const needsBodies = ids.some((id) => outlineItemMap.get(id)?.item.bodyOmitted === true);
    if (!needsBodies) {
      setDetailLoading(false);
      return undefined;
    }

    const seq = ++detailSeqRef.current;
    setDetailLoading(true);
    void ops.getItemBodies({ sessionId, itemIds: ids, nestedSubagents: true }).then((result) => {
      if (detailGenerationRef.current !== generation || seq !== detailSeqRef.current) {
        return;
      }
      if (!result.ok) {
        setDetailError(`完整正文暂不可读(${result.reset || '未知原因'}),仍显示概要。`);
        return;
      }
      bodiesUnsupportedRef.current = false;
      setBodies((previous) => {
        const next = new Map(previous);
        for (const stored of result.items ?? []) {
          next.set(stored.item.id, stored);
        }
        return next;
      });
      setDetailError(capped ? '嵌套条目超过 chat-v3 单次 100 条正文上限,仅补齐前 100 条。' : null);
    }).catch((cause) => {
      if (detailGenerationRef.current === generation && seq === detailSeqRef.current) {
        if (isMissingProcedureError(cause)) {
          // getItemBodies 是新增 chat-v3 过程;缺 procedure 不会因 4s outline 轮询而出现,
          // 必须锁存能力缺失,否则会对旧 host 形成永久性失败请求风暴。
          bodiesUnsupportedRef.current = true;
          setDetailError('此主机不支持读取嵌套工具正文,仍显示概要;已停止自动补齐,升级主机后点“刷新”重试。');
        } else {
          setDetailError(errorText(cause));
        }
      }
    }).finally(() => {
      if (detailGenerationRef.current === generation && seq === detailSeqRef.current) {
        setDetailLoading(false);
      }
    });

    return () => {
      if (detailGenerationRef.current === generation) {
        detailGenerationRef.current += 1;
      }
      detailSeqRef.current += 1;
    };
  }, [open, selectedRootId, outlineItemMap, outlineChildrenMap, ops, sessionId]);

  const handleRefresh = useCallback(() => {
    // 手动刷新同时重探正文能力;自动轮询不会反复打缺失的 getItemBodies。
    bodiesUnsupportedRef.current = false;
    void loadOutline(generationRef.current);
  }, [loadOutline]);

  const handleSteer = useCallback(async () => {
    const root = selectedRoot?.item;
    const text = steerText.trim();
    if (!root || !text || actionBusy) {
      return;
    }
    setActionBusy('steer');
    setActionError(null);
    setActionMessage(null);
    try {
      const result = await ops.steerSubagent({
        sessionId,
        taskId: root.id,
        content: [{ type: 'text', text }],
      });
      if (result.result === 'steered') {
        setSteerDraft({ rootId: selectedRootId, text: '' });
        setActionMessage('介入指令已发送给子代理。');
      } else if (result.result === 'finished') {
        setActionMessage('子代理已经结束,介入指令未被接受。');
      } else {
        setActionError('此主机不支持 steerSubagent,已安全降级。');
      }
      void loadOutline(generationRef.current, true);
    } catch (cause) {
      setActionError(isMissingProcedureError(cause) ? '此主机不支持 steerSubagent,已安全降级。' : errorText(cause));
    } finally {
      setActionBusy(null);
    }
  }, [selectedRoot, steerText, actionBusy, ops, sessionId, loadOutline]);

  const handleBackground = useCallback(async () => {
    const root = selectedRoot?.item;
    if (!root || actionBusy) {
      return;
    }
    setActionBusy('background');
    setActionError(null);
    setActionMessage(null);
    try {
      const result = await ops.backgroundSubagent({ sessionId, taskId: root.id });
      if (result.result === 'moved') {
        setActionMessage('子代理已转为后台运行。');
      } else if (result.result === 'refused') {
        setActionMessage('代理拒绝转后台(可能已经结束或不支持)。');
      } else {
        setActionError('此主机不支持 backgroundSubagent,已安全降级。');
      }
      void loadOutline(generationRef.current, true);
    } catch (cause) {
      setActionError(isMissingProcedureError(cause) ? '此主机不支持 backgroundSubagent,已安全降级。' : errorText(cause));
    } finally {
      setActionBusy(null);
    }
  }, [selectedRoot, actionBusy, ops, sessionId, loadOutline]);

  const handleStop = useCallback(async () => {
    const root = selectedRoot?.item;
    if (!root || actionBusy) {
      return;
    }
    setActionBusy('stop');
    setActionError(null);
    setActionMessage(null);
    try {
      const result = await ops.stopSubagent({ sessionId, taskId: root.id });
      if (result.result === 'stopped') {
        setActionMessage('已请求停止该子代理。');
      } else if (result.result === 'refused') {
        setActionMessage('停止被拒绝(代理可能已结束或不再可停止)。');
      } else {
        setActionError('此主机不支持停止子代理,已安全降级。');
      }
      void loadOutline(generationRef.current, true);
    } catch (cause) {
      setActionError(isMissingProcedureError(cause) ? '此主机不支持停止子代理,已安全降级。' : errorText(cause));
    } finally {
      setActionBusy(null);
    }
  }, [selectedRoot, actionBusy, ops, sessionId, loadOutline]);

  if (!open) {
    return null;
  }

  const rootItem = selectedRoot?.item ?? null;
  const rootPreview = rootItem ? bodyPreview(rootItem) : { text: '', truncated: false };
  const canSteer = rootItem?.canSteer === true;
  const canBackground = rootItem?.canBackground === true;
  const canStop = rootItem?.canStop === true;
  const activeStatus = rootItem ? subagentStatusLabel(rootItem) : '';

  return (
    <>
      <div className="sheet-backdrop" onClick={onClose} aria-hidden="true" />
      <section
        className="sheet-root sheet-root-wide"
        role="dialog"
        aria-modal="true"
        aria-label="子代理检查器"
        ref={focusTrap.ref}
        tabIndex={-1}
      >
        {loading || actionBusy ? <div className="sheet-busy" role="progressbar" aria-label="加载中" /> : null}
        <div className="sheet-grab" aria-hidden="true" />
        <div className="sheet-head">
          <div className="sheet-title">子代理检查器</div>
          <button type="button" className="sheet-close" onClick={onClose} aria-label="关闭子代理检查器" title="关闭">
            {closeIcon}
          </button>
        </div>

        <div className="sheet-body" style={{ paddingBottom: 'calc(16px + env(safe-area-inset-bottom))' }}>
          <div className="sheet-toolbar">
            <div className="sheet-muted">会话:<span className="mono">{sessionId}</span></div>
            <button type="button" className="sheet-icon-button" onClick={handleRefresh} disabled={loading} aria-label="刷新子代理" title="刷新">
              <span className={loading ? 'sheet-spinning' : undefined} aria-hidden="true">{refreshIcon}</span>
              <span>刷新</span>
            </button>
          </div>

          {error ? <div className="sheet-error" role="alert">{error}</div> : null}
          {unsupported ? (
            <div className="sheet-hint-inline" role="status">此主机缺少 chat-v3 getOutline 支持,无法检查嵌套子代理;不会反复重试或崩溃。</div>
          ) : null}
          {actionError ? <div className="sheet-error" role="alert">{actionError}</div> : null}
          {actionMessage ? <div className="sheet-inline-success" role="status">{actionMessage}</div> : null}

          {loading && items.length === 0 ? (
            <div className="sheet-loading-placeholder">
              <span className="sheet-loading-dot" aria-hidden="true" />
              正在读取嵌套子代理…
            </div>
          ) : null}

          {!loading && roots.length === 0 && !error && !unsupported ? (
            <div className="empty-state sheet-empty-inline">
              <div className="big">暂无子代理</div>
              当前会话还没有嵌套子代理记录。
            </div>
          ) : null}

          {roots.length > 0 ? (
            <>
              <div className="sheet-section">
                <div className="sheet-section-title">子代理</div>
                <div style={rootStripStyle} role="listbox" aria-label="子代理列表">
                  {roots.map((stored) => {
                    const item = stored.item;
                    const selected = item.id === selectedRootId;
                    return (
                      <button
                        type="button"
                        role="option"
                        aria-selected={selected}
                        key={item.id}
                        className={selected ? 'sheet-segment active' : 'sheet-segment'}
                        style={{ flex: '0 0 auto', maxWidth: 210 }}
                        onClick={() => setSelectedRootId(item.id)}
                        title={itemSummary(item)}
                      >
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {itemSummary(item)}
                        </span>
                        <span style={{ color: 'var(--faint)', fontSize: 11 }}>{subagentStatusLabel(item)}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {rootItem ? (
                <div style={detailCardStyle}>
                  <div className="sheet-section-head" style={{ marginBottom: 7 }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 14, fontWeight: 650, overflowWrap: 'anywhere' }}>{rootItem.title || rootItem.toolName || '子代理'}</div>
                      <div className="sheet-muted mono" style={{ fontSize: 11, overflowWrap: 'anywhere' }}>{rootItem.id}</div>
                    </div>
                    <span className={`sheet-debug-state ${rootItem.subagentStatus === 'running' ? 'running' : rootItem.subagentStatus === 'failed' ? 'stopped' : ''}`}>{activeStatus}</span>
                  </div>

                  <div className="sheet-debug-grid">
                    <div className="sheet-debug-item">
                      <span className="sheet-debug-label">耗时</span>
                      <span className="sheet-debug-value">{formatDuration(rootItem.startedAtMs, rootItem.completedAtMs)}</span>
                    </div>
                    <div className="sheet-debug-item">
                      <span className="sheet-debug-label">嵌套条目</span>
                      <span className="sheet-debug-value">{descendants.length}</span>
                    </div>
                    <div className="sheet-debug-item">
                      <span className="sheet-debug-label">可介入</span>
                      <span className="sheet-debug-value">{rootItem.canSteer === true ? '是' : '否 / 未声明'}</span>
                    </div>
                    <div className="sheet-debug-item">
                      <span className="sheet-debug-label">可转后台</span>
                      <span className="sheet-debug-value">{rootItem.canBackground === true ? '是' : '否 / 未声明'}</span>
                    </div>
                  </div>

                  {detailLoading ? <div className="sheet-muted" style={{ marginTop: 8 }}>正在补齐完整正文…</div> : null}
                  {detailError ? <div className="sheet-hint-inline">{detailError}</div> : null}
                  {rootPreview.text ? (
                    <>
                      <div className="sheet-section-title" style={{ marginTop: 10 }}>输入 / 输出摘要</div>
                      <pre style={preStyle}>{rootPreview.text}</pre>
                      {rootPreview.truncated ? <div className="sheet-muted" style={{ marginTop: 4 }}>正文过长,移动端仅显示前 {BODY_PREVIEW_CHARS.toLocaleString('zh-CN')} 字符。</div> : null}
                    </>
                  ) : null}

                  <div className="sheet-section">
                    <div className="sheet-section-title">嵌套时间线</div>
                    {visibleTimeline.length === 0 ? (
                      <div className="sheet-faint-note">尚无嵌套工具或消息。</div>
                    ) : (
                      <div style={{ border: '1px solid var(--border)', borderRadius: 12, overflow: 'hidden', background: 'var(--card)' }}>
                        {visibleTimeline.map((stored, index) => {
                          const item = stored.item;
                          const depth = depthWithin(rootItem.id, stored, itemMap);
                          const nested = isSubagentItem(item);
                          const expanded = expandedItemId === item.id;
                          const preview = expanded && !nested ? bodyPreview(item) : { text: '', truncated: false };
                          const content = (
                            <>
                              <span style={{ flex: '0 0 auto', color: nested ? 'var(--violet)' : 'var(--muted)', fontSize: 12 }}>{itemKindLabel(item)}</span>
                              <span style={{ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12.5 }}>{itemSummary(item)}</span>
                              <span style={{ flex: '0 0 auto', color: 'var(--faint)', fontSize: 11 }}>{item.status ? subagentStatusLabel(item) : ''}</span>
                              {!nested ? <span aria-hidden="true" style={{ flex: '0 0 auto', color: 'var(--faint)', transform: expanded ? 'rotate(180deg)' : 'none' }}>⌄</span> : null}
                            </>
                          );
                          const style = {
                            ...timelineRowStyle,
                            borderBottom: 0,
                            paddingLeft: 9 + Math.min(depth * 12, 48),
                          };
                          return (
                            <div key={item.id} style={{ borderBottom: index === visibleTimeline.length - 1 ? 0 : '1px solid var(--hairline)' }}>
                              <button
                                type="button"
                                style={style}
                                aria-expanded={nested ? undefined : expanded}
                                aria-label={nested ? `检查嵌套子代理 ${itemSummary(item)}` : `${expanded ? '收起' : '展开'}嵌套条目 ${itemSummary(item)}`}
                                onClick={() => {
                                  if (nested) {
                                    setSelectedRootId(item.id);
                                  } else {
                                    setExpandedItemId((current) => (current === item.id ? '' : item.id));
                                  }
                                }}
                              >
                                {content}
                              </button>
                              {expanded && !nested ? (
                                <div style={{ padding: '0 10px 10px', paddingLeft: 10 + Math.min(depth * 12, 48) }}>
                                  {preview.text ? <pre style={{ ...preStyle, maxHeight: 150 }}>{preview.text}</pre> : <div className="sheet-faint-note">此条目没有可展示的完整正文。</div>}
                                  {preview.truncated ? <div className="sheet-muted" style={{ marginTop: 4 }}>正文过长,已截断。</div> : null}
                                </div>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    )}
                    {hiddenTimelineCount > 0 ? <div className="sheet-muted" style={{ marginTop: 6 }}>还有 {hiddenTimelineCount} 条嵌套条目未显示。</div> : null}
                  </div>

                  <div className="sheet-section">
                    <div className="sheet-section-title">介入子代理</div>
                    {canSteer ? (
                      <>
                        <label className="sheet-field-label" htmlFor="subagent-steer-text">发送给这个子代理的指令</label>
                        <textarea
                          id="subagent-steer-text"
                          className="sheet-input sheet-textarea"
                          value={steerText}
                          onChange={(event) => setSteerDraft({ rootId: selectedRootId, text: event.target.value })}
                          placeholder="例如:请优先检查测试失败原因"
                          rows={3}
                          disabled={actionBusy !== null}
                        />
                        <button
                          type="button"
                          className="sheet-primary"
                          style={{ marginTop: 8 }}
                          onClick={() => void handleSteer()}
                          disabled={!steerText.trim() || actionBusy !== null}
                        >
                          {actionBusy === 'steer' ? '正在介入…' : '发送介入指令'}
                        </button>
                      </>
                    ) : (
                      <div className="sheet-hint-inline">该子代理未声明 canSteer;为避免伪造能力,移动端不开放介入输入。</div>
                    )}
                    {canBackground ? (
                      <button
                        type="button"
                        className="sheet-secondary sheet-action-button"
                        style={{ marginTop: 8 }}
                        onClick={() => void handleBackground()}
                        disabled={actionBusy !== null}
                      >
                        {actionBusy === 'background' ? '正在转后台…' : '转为后台运行'}
                      </button>
                    ) : null}
                    {canStop ? (
                      <button
                        type="button"
                        className="sheet-secondary sheet-action-button"
                        style={{ marginTop: 8 }}
                        onClick={() => void handleStop()}
                        disabled={actionBusy !== null}
                      >
                        {actionBusy === 'stop' ? '正在停止…' : '停止子代理'}
                      </button>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      </section>
    </>
  );
}

export default SubagentInspectorSheet;
