import type { ConnectionSettings } from './api';
import type { ChatEventSource, ChatSourceCallbacks } from './engine';
import {
  adaptChatV3DurableEnvelope,
  adaptChatV3Envelopes,
  adaptChatV3Session,
  isChatV3DurableEnvelope,
  isChatV3ResetEnvelope,
  parseChatV3Cursor,
  serializeChatV3Cursor,
  type ChatV3Cursor,
  type ChatV3DurableEnvelope,
  type ChatV3SessionListEntry,
  type ChatV3DeltaEnvelope,
} from './chatV3Adapter';
import { cloudControlFetch, cloudToken } from './controlCloud';
import type { HostSummary, JournalBlobResult, JournalEvent, SessionRecord } from './types';

/* ═══════════════════════════════════════════════════════════════════════
 * 云端 chat-v3 传输层
 *
 * 手机 → controld /hosts/{org:machine}/* → 桌面 host-service。
 * controld 是租户授权边界;本模块永远携带当前用户 Bearer token。聊天命令走
 * chat-v3 tRPC(无 transformer),工作区/文件系统/Agent 配置走桌面主 tRPC
 * (superjson transformer);两类 wire 格式严格分开。
 * ═══════════════════════════════════════════════════════════════════════ */

export class CloudTransportError extends Error {
  readonly status?: number;
  readonly code: string;

  constructor(code: string, message: string, status?: number) {
    super(message);
    this.name = 'CloudTransportError';
    this.code = code;
    this.status = status;
  }
}

type TrpcTransformer = 'plain' | 'superjson';
type TrpcKind = 'query' | 'mutation';

interface TrpcCallOptions {
  settings: ConnectionSettings;
  hostId: string;
  procedure: string;
  kind: TrpcKind;
  input?: unknown;
  transformer: TrpcTransformer;
  signal?: AbortSignal;
  timeoutMs?: number;
}

function normalizeBaseUrl(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new CloudTransportError('bad_url', '云端服务地址为空。');
  }
  const withScheme = /^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(trimmed) ? trimmed : `https://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new CloudTransportError('bad_url', '云端服务地址格式不正确。');
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

function encodeTransformerInput(input: unknown, transformer: TrpcTransformer): unknown {
  if (transformer === 'superjson') {
    return { json: input ?? null };
  }
  return input;
}

function decodeTransformerData(data: unknown, transformer: TrpcTransformer): unknown {
  if (transformer === 'superjson' && data && typeof data === 'object' && !Array.isArray(data) && Object.prototype.hasOwnProperty.call(data, 'json')) {
    return (data as { json?: unknown }).json;
  }
  return data;
}

function trpcErrorMessage(payload: unknown, status: number): string {
  const first = Array.isArray(payload) ? payload[0] : payload;
  const error = first && typeof first === 'object' ? (first as { error?: unknown }).error : undefined;
  if (error && typeof error === 'object') {
    const serialized = error as { json?: unknown };
    const unwrapped = serialized.json && typeof serialized.json === 'object' ? serialized.json : error;
    const record = unwrapped as { message?: unknown; data?: unknown };
    if (responseStatus(record) === 401 || status === 401) {
      return '云端登录已失效，请重新使用烟火账号登录。';
    }
    if (typeof record.message === 'string' && record.message.trim()) {
      const message = record.message.replace(/Bearer\s+[^\s,，;；]+/gi, 'Bearer ***').slice(0, 300);
      const data = record.data && typeof record.data === 'object' ? (record.data as { code?: unknown }).code : undefined;
      return typeof data === 'string' ? `${data}:${message}` : message;
    }
  }
  if (status === 401) {
    return '云端登录已失效，请重新使用烟火账号登录。';
  }
  if (status === 503) {
    return '桌面主机当前离线或隧道不可用。';
  }
  return `桌面主机请求失败(HTTP ${status})。`;
}

function responseStatus(record: { data?: unknown }): number | undefined {
  const data = record.data && typeof record.data === 'object' ? (record.data as { httpStatus?: unknown }).httpStatus : undefined;
  return typeof data === 'number' ? data : undefined;
}

async function callTrpc<T>(options: TrpcCallOptions): Promise<T> {
  const base = normalizeBaseUrl(options.settings.relayUrl);
  const root = options.transformer === 'plain' ? 'chat-v3/trpc' : 'trpc';
  const path = `/hosts/${encodeURIComponent(options.hostId)}/${root}/${options.procedure}`;
  const encodedInput = encodeTransformerInput(options.input, options.transformer);
  const timeoutMs = options.timeoutMs ?? 25_000;
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  if (options.signal) {
    if (options.signal.aborted) {
      controller.abort();
    } else {
      options.signal.addEventListener('abort', () => controller.abort(), { once: true });
    }
  }
  const url = new URL(`${base}${path}`);
  const init: RequestInit = {
    method: options.kind === 'query' ? 'GET' : 'POST',
    headers: {
      Authorization: `Bearer ${cloudToken(options.settings)}`,
      Accept: 'application/json',
    },
    cache: 'no-store',
    credentials: 'include',
    signal: controller.signal,
  };
  if (options.kind === 'query') {
    if (options.input !== undefined) {
      url.searchParams.set('input', JSON.stringify(encodedInput));
    }
  } else {
    (init.headers as Record<string, string>)['Content-Type'] = 'application/json';
    init.body = JSON.stringify(encodedInput);
  }

  let response: Response;
  try {
    response = await fetch(url.toString(), init);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new CloudTransportError('timeout', `桌面主机请求超时(${Math.round(timeoutMs / 1000)} 秒)。`);
    }
    throw new CloudTransportError('network', '无法连接云端中继或桌面主机。');
  } finally {
    window.clearTimeout(timer);
  }
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    throw new CloudTransportError(response.status === 401 ? 'unauthorized' : `http_${response.status}`, trpcErrorMessage(payload, response.status), response.status);
  }
  const first = Array.isArray(payload) ? payload[0] : payload;
  if (!first || typeof first !== 'object') {
    throw new CloudTransportError('bad_response', '桌面主机响应格式不正确。');
  }
  const record = first as { result?: unknown; error?: unknown };
  if (record.error) {
    throw new CloudTransportError('trpc_error', trpcErrorMessage(payload, response.status));
  }
  const result = record.result && typeof record.result === 'object' ? (record.result as { data?: unknown }).data : undefined;
  if (result === undefined) {
    throw new CloudTransportError('bad_response', '桌面主机响应缺少 result.data。');
  }
  return decodeTransformerData(result, options.transformer) as T;
}

function chatQuery<T>(settings: ConnectionSettings, hostId: string, procedure: string, input?: unknown, signal?: AbortSignal, timeoutMs?: number): Promise<T> {
  return callTrpc<T>({ settings, hostId, procedure, kind: 'query', input, transformer: 'plain', signal, timeoutMs });
}

function chatMutation<T>(settings: ConnectionSettings, hostId: string, procedure: string, input: unknown, signal?: AbortSignal, timeoutMs?: number): Promise<T> {
  return callTrpc<T>({ settings, hostId, procedure, kind: 'mutation', input, transformer: 'plain', signal, timeoutMs });
}

function hostQuery<T>(settings: ConnectionSettings, hostId: string, procedure: string, input?: unknown, signal?: AbortSignal, timeoutMs?: number): Promise<T> {
  return callTrpc<T>({ settings, hostId, procedure, kind: 'query', input, transformer: 'superjson', signal, timeoutMs });
}

function hostMutation<T>(settings: ConnectionSettings, hostId: string, procedure: string, input: unknown, signal?: AbortSignal, timeoutMs?: number): Promise<T> {
  return callTrpc<T>({ settings, hostId, procedure, kind: 'mutation', input, transformer: 'superjson', signal, timeoutMs });
}

function fnv1aHex(text: string, seed: number): string {
  let hash = (0x811c9dc5 ^ seed) >>> 0;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function deterministicCommandUUID(value: string): string {
  const a = fnv1aHex(value, 0);
  const b = fnv1aHex(value, 1);
  const c = fnv1aHex(value, 2);
  const d = fnv1aHex(value, 3);
  return `${a}-${b.slice(0, 4)}-4${b.slice(5, 8)}-8${c.slice(5, 8)}-${c}${d.slice(0, 4)}`.slice(0, 36);
}

function commandUUID(provided: unknown): string {
  if (typeof provided === 'string' && provided) {
    // chat-v3 zod 严格要求 UUID;legacy hostd 的 cmd-* id 不能原样透传。
    // 确定性映射保留重试幂等:同一 legacy commandId 永远映射到同一 UUID。
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(provided)) {
      return provided;
    }
    return deterministicCommandUUID(provided);
  }
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID();
  }
  return deterministicCommandUUID(`${Date.now()}:${Math.random()}`);
}

/* ═══════════════════════════ chat-v3 会话运行态索引 ═══════════════════════════ */

interface CloudChatSessionState {
  epoch?: string;
  latestSeq: number;
  activeTurnId?: string;
  itemIdBySeq: Map<number, string>;
  itemKindById: Map<string, string>;
  itemTextById: Map<string, string>;
}

const cloudChatStates = new Map<string, CloudChatSessionState>();

function cloudStateKey(settings: ConnectionSettings, hostId: string, sessionId: string): string {
  return `${settings.relayUrl}|${hostId}|${sessionId}`;
}

function cloudChatState(settings: ConnectionSettings, hostId: string, sessionId: string): CloudChatSessionState {
  const key = cloudStateKey(settings, hostId, sessionId);
  let state = cloudChatStates.get(key);
  if (!state) {
    state = { latestSeq: 0, itemIdBySeq: new Map(), itemKindById: new Map(), itemTextById: new Map() };
    cloudChatStates.set(key, state);
  }
  return state;
}

function noteDurableEnvelope(settings: ConnectionSettings, hostId: string, envelope: ChatV3DurableEnvelope): void {
  const state = cloudChatState(settings, hostId, envelope.sessionId);
  if (state.epoch !== undefined && state.epoch !== envelope.cursor.epoch) {
    state.itemIdBySeq.clear();
    state.itemKindById.clear();
    state.itemTextById.clear();
    state.activeTurnId = undefined;
  }
  state.epoch = envelope.cursor.epoch;
  state.latestSeq = Math.max(state.latestSeq, envelope.cursor.seq);
  if (envelope.event.type === 'item') {
    const item = envelope.event.item;
    state.itemIdBySeq.set(envelope.cursor.seq, item.id);
    state.itemKindById.set(item.id, item.kind);
    if ((item.kind === 'agent_message' || item.kind === 'reasoning') && typeof item.text === 'string') {
      state.itemTextById.set(item.id, item.text);
    }
    for (const map of [state.itemKindById, state.itemTextById] as const) {
      if (map.size > 2_000) {
        for (const key of [...map.keys()].slice(0, 1_000)) {
          map.delete(key);
        }
      }
    }
    if (state.itemIdBySeq.size > 2_000) {
      for (const seq of [...state.itemIdBySeq.keys()].sort((a, b) => a - b).slice(0, 1_000)) {
        state.itemIdBySeq.delete(seq);
      }
    }
  } else if (envelope.event.type === 'turn') {
    if (envelope.event.turn.status === 'running') {
      state.activeTurnId = envelope.event.turn.id;
    } else if (state.activeTurnId === envelope.event.turn.id) {
      state.activeTurnId = undefined;
    }
  }
}

const CLOUD_CURSOR_PREFIX = 'yanhuo-remote-v2.chatv3cursor.';

function cloudCursorStorageKey(hostId: string, sessionId: string): string {
  return `${CLOUD_CURSOR_PREFIX}${hostId}.${sessionId}`;
}

export function loadCloudChatCursor(hostId: string, sessionId: string): ChatV3Cursor | null {
  try {
    const raw = window.localStorage.getItem(cloudCursorStorageKey(hostId, sessionId));
    return raw ? parseChatV3Cursor(raw) : null;
  } catch {
    return null;
  }
}

function saveCloudChatCursor(hostId: string, sessionId: string, cursor: ChatV3Cursor): void {
  try {
    window.localStorage.setItem(cloudCursorStorageKey(hostId, sessionId), serializeChatV3Cursor(cursor));
  } catch {
    // 游标只是续传优化,写失败不阻断实时流。
  }
}

export function clearCloudChatCursor(hostId: string, sessionId: string): void {
  try {
    window.localStorage.removeItem(cloudCursorStorageKey(hostId, sessionId));
  } catch {
    // 同上。
  }
}

/* ═══════════════════════════ chat-v3 WebSocket 实时源 ═══════════════════════════ */

const CLOUD_BATCH_WINDOW_MS = 100;
const CLOUD_BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 20_000];

export interface CloudLiveTextUpdate {
  itemId: string;
  kind: 'agent_message' | 'thought';
  /** 绝对文本(不是 append 片段);clear=true 时 durable item 已接管渲染。 */
  text: string;
  clear?: boolean;
  ts: number;
}

export interface CloudChatEventSourceOptions {
  settings: ConnectionSettings;
  hostId: string;
  sessionId: string;
  callbacks: ChatSourceCallbacks;
  initialSinceSeq?: number;
  onTerminalError?: (code: string, message: string) => void;
  /** chat-v3 text delta 的瞬态覆盖层;绝不推进 durable seq/持久游标。 */
  onLiveText?: (update: CloudLiveTextUpdate) => void;
}

function websocketBase(settings: ConnectionSettings): string {
  const url = new URL(normalizeBaseUrl(settings.relayUrl));
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.origin + url.pathname.replace(/\/+$/, '');
}

/** chat-v3 stream 实时源。只消费 durable spine;delta 是瞬态增强,持久 item 快照足以收敛。 */
export class CloudChatEventSource implements ChatEventSource {
  readonly kind = 'realtime' as const;

  private readonly settings: ConnectionSettings;
  private readonly hostId: string;
  private readonly sessionId: string;
  private readonly callbacks: ChatSourceCallbacks;
  private readonly onTerminalError?: (code: string, message: string) => void;
  private readonly onLiveText?: (update: CloudLiveTextUpdate) => void;

  private ws: WebSocket | null = null;
  private stopped = true;
  private generation = 0;
  private attempts = 0;
  private reconnectTimer: number | undefined;
  private flushTimer: number | undefined;
  private pending: JournalEvent[] = [];
  private readonly pendingLive = new Map<string, CloudLiveTextUpdate>();
  private readonly liveText = new Map<string, string>();
  private deliveredSeq: number;
  private cursor: ChatV3Cursor | null = null;

  constructor(options: CloudChatEventSourceOptions) {
    this.settings = options.settings;
    this.hostId = options.hostId;
    this.sessionId = options.sessionId;
    this.callbacks = options.callbacks;
    this.onTerminalError = options.onTerminalError;
    this.onLiveText = options.onLiveText;
    this.deliveredSeq = typeof options.initialSinceSeq === 'number' && Number.isFinite(options.initialSinceSeq) && options.initialSinceSeq > 0 ? Math.floor(options.initialSinceSeq) : 0;
    const stored = loadCloudChatCursor(this.hostId, this.sessionId);
    if (stored && this.deliveredSeq > 0) {
      // IndexedDB 事件缓存是渲染真相,localStorage 游标只提供 epoch。若实时帧
      // 已写游标但缓存写尚未落盘,盲目使用 stored.seq 会跳过正文;永远把 seq
      // 钳回缓存连续游标,宁可重复补发(ingest 去重),绝不丢 durable event。
      this.cursor = { epoch: stored.epoch, seq: this.deliveredSeq };
    }
  }

  start(): void {
    if (!this.stopped) {
      return;
    }
    this.stopped = false;
    this.callbacks.onStatus?.('running');
    this.open();
  }

  stop(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.generation += 1;
    if (this.reconnectTimer !== undefined) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    if (this.flushTimer !== undefined) {
      window.clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.pending = [];
    this.pendingLive.clear();
    this.liveText.clear();
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close();
    } catch {
      // close 幂等。
    }
    this.callbacks.onStatus?.('stopped');
  }

  private open(): void {
    if (this.stopped) {
      return;
    }
    const generation = ++this.generation;
    const url = new URL(`${websocketBase(this.settings)}/hosts/${encodeURIComponent(this.hostId)}/chat-v3/sessions/${encodeURIComponent(this.sessionId)}/stream`);
    if (this.cursor) {
      // cursor.seq 只表示"已到达 socket";deliveredSeq 才表示已交给缓存 ingest
      // 管线。重连时钳回 deliveredSeq,关闭发生在批处理窗口中时也不会漏帧。
      url.searchParams.set('since', serializeChatV3Cursor({ epoch: this.cursor.epoch, seq: this.deliveredSeq }));
    }
    url.searchParams.set('deltas', 'text,tool_input');
    // 与 /v2/user/events 相同:同源优先 HttpOnly cookie,跨源调试才使用 query token。
    if (normalizeBaseUrl(this.settings.relayUrl) !== window.location.origin) {
      url.searchParams.set('token', cloudToken(this.settings));
    }
    let ws: WebSocket;
    try {
      ws = new WebSocket(url.toString());
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    const stale = () => this.stopped || generation !== this.generation || this.ws !== ws;
    ws.onopen = () => {
      if (stale()) return;
      this.attempts = 0;
      this.callbacks.onStatus?.('running');
    };
    ws.onmessage = (message) => {
      if (stale() || typeof message.data !== 'string') {
        return;
      }
      let frame: unknown;
      try {
        frame = JSON.parse(message.data);
      } catch {
        return;
      }
      if (isChatV3ResetEnvelope(frame)) {
        const reason = frame.reset.reason || 'invalid_cursor';
        this.onTerminalError?.(reason, `chat-v3 游标重置:${reason}`);
        return;
      }
      if ((frame as ChatV3DeltaEnvelope).delta && typeof (frame as ChatV3DeltaEnvelope).delta === 'object') {
        this.noteDelta(frame as ChatV3DeltaEnvelope);
        return;
      }
      if (!isChatV3DurableEnvelope(frame) || frame.sessionId !== this.sessionId) {
        return;
      }
      if (frame.event.type === 'item') {
        this.clearLiveText(frame.event.item.id, frame.ts);
      }
      noteDurableEnvelope(this.settings, this.hostId, frame);
      this.cursor = frame.cursor;
      saveCloudChatCursor(this.hostId, this.sessionId, frame.cursor);
      const event = adaptChatV3DurableEnvelope(frame);
      if (!event || event.seq <= this.deliveredSeq) {
        return;
      }
      this.pending.push(event);
      this.scheduleFlush();
    };
    ws.onclose = () => {
      if (stale()) return;
      this.ws = null;
      this.scheduleReconnect();
    };
    ws.onerror = () => {
      // onclose 统一处理退避。
    };
  }

  private noteDelta(frame: ChatV3DeltaEnvelope): void {
    if (frame.sessionId !== this.sessionId || frame.delta.type !== 'text') {
      return;
    }
    const state = cloudChatState(this.settings, this.hostId, this.sessionId);
    const itemKind = state.itemKindById.get(frame.delta.itemId);
    const kind = itemKind === 'reasoning' ? 'thought' : itemKind === 'agent_message' ? 'agent_message' : null;
    if (!kind) {
      return;
    }
    const existing = this.liveText.get(frame.delta.itemId);
    const base = existing ?? state.itemTextById.get(frame.delta.itemId) ?? '';
    const text = base + frame.delta.append;
    this.liveText.set(frame.delta.itemId, text);
    this.pendingLive.set(frame.delta.itemId, { itemId: frame.delta.itemId, kind, text, ts: frame.ts });
    this.scheduleFlush();
  }

  private clearLiveText(itemId: string, ts: number): void {
    const state = cloudChatState(this.settings, this.hostId, this.sessionId);
    const itemKind = state.itemKindById.get(itemId);
    const kind = itemKind === 'reasoning' ? 'thought' : itemKind === 'agent_message' ? 'agent_message' : null;
    if (!kind || (!this.liveText.has(itemId) && !this.pendingLive.has(itemId))) {
      return;
    }
    this.liveText.delete(itemId);
    this.pendingLive.set(itemId, { itemId, kind, text: '', clear: true, ts });
  }

  private scheduleFlush(): void {
    if (this.flushTimer === undefined) {
      this.flushTimer = window.setTimeout(() => {
        this.flushTimer = undefined;
        this.flushPending();
      }, CLOUD_BATCH_WINDOW_MS);
    }
  }

  private flushPending(): void {
    if (this.stopped) {
      this.pending = [];
      this.pendingLive.clear();
      return;
    }
    if (this.pendingLive.size > 0) {
      const updates = [...this.pendingLive.values()];
      this.pendingLive.clear();
      for (const update of updates) {
        this.onLiveText?.(update);
      }
    }
    if (this.pending.length === 0) {
      return;
    }
    const seen = new Set<number>();
    const batch = this.pending
      .filter((event) => event.seq > this.deliveredSeq && !seen.has(event.seq) && seen.add(event.seq))
      .sort((a, b) => a.seq - b.seq);
    this.pending = [];
    if (batch.length === 0) {
      return;
    }
    this.deliveredSeq = batch[batch.length - 1].seq;
    this.callbacks.onEvents(batch);
  }

  private scheduleReconnect(): void {
    if (this.stopped) {
      return;
    }
    this.attempts += 1;
    const step = CLOUD_BACKOFF_MS[Math.min(this.attempts - 1, CLOUD_BACKOFF_MS.length - 1)];
    const delay = Math.round(step * (0.7 + Math.random() * 0.6));
    this.callbacks.onStatus?.('backoff');
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = undefined;
      this.open();
    }, delay);
  }
}

/* ═══════════════════════════ 工作区 / Agent / 文件系统桥 ═══════════════════════════ */

interface HostWorkspaceRow {
  id: string;
  projectId?: string | null;
  name?: string | null;
  branch?: string | null;
  worktreePath?: string | null;
  archivedAt?: number | string | null;
  lastActivityAt?: number | string | null;
  [key: string]: unknown;
}

interface HostAgentConfigRow {
  id: string;
  presetId: string;
  label: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  [key: string]: unknown;
}

const workspaceCache = new Map<string, HostWorkspaceRow[]>();
const agentConfigCache = new Map<string, HostAgentConfigRow[]>();

function cacheKey(settings: ConnectionSettings, hostId: string): string {
  return `${settings.relayUrl}|${hostId}`;
}

function millis(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value) {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) {
      return numeric;
    }
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return undefined;
}

async function fetchWorkspaceRows(settings: ConnectionSettings, hostId: string, signal?: AbortSignal): Promise<HostWorkspaceRow[]> {
  const rows = await hostQuery<unknown>(settings, hostId, 'workspace.list', undefined, signal);
  if (!Array.isArray(rows)) {
    throw new CloudTransportError('bad_response', '桌面工作区列表响应格式不正确。');
  }
  const typed = rows.filter((row): row is HostWorkspaceRow => Boolean(row) && typeof row === 'object' && typeof (row as HostWorkspaceRow).id === 'string');
  workspaceCache.set(cacheKey(settings, hostId), typed);
  return typed;
}

function acpHarnessForPreset(presetId: string): string {
  switch (presetId) {
    case 'claude':
      return 'claude-acp';
    case 'codex':
      return 'codex-acp';
    case 'gemini':
      return 'gemini-acp';
    case 'agy':
      return 'agy-acp';
    case 'opencode':
      return 'opencode-acp';
    case 'pi':
      return 'pi-acp';
    case 'pdev':
    case 'paradev':
      return 'pdev-acp';
    default:
      return presetId.endsWith('-acp') ? presetId : `${presetId}-acp`;
  }
}

async function fetchAgentConfigRows(settings: ConnectionSettings, hostId: string, signal?: AbortSignal): Promise<HostAgentConfigRow[]> {
  const rows = await hostQuery<unknown>(settings, hostId, 'settings.agentConfigs.list', undefined, signal);
  if (!Array.isArray(rows)) {
    throw new CloudTransportError('bad_response', '桌面 Agent 配置响应格式不正确。');
  }
  const typed = rows.filter((row): row is HostAgentConfigRow => Boolean(row) && typeof row === 'object' && typeof (row as HostAgentConfigRow).id === 'string');
  agentConfigCache.set(cacheKey(settings, hostId), typed);
  return typed;
}

function normalizePathKey(path: string): string {
  return path.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function chooseWorkspace(rows: HostWorkspaceRow[], cwd: string): HostWorkspaceRow {
  const active = rows.filter((row) => row.archivedAt == null || row.archivedAt === 0);
  if (!cwd.trim()) {
    const first = active[0] ?? rows[0];
    if (!first) {
      throw new CloudTransportError('workspace_missing', '桌面端还没有可用工作区。请先在桌面 IDE 创建一个工作区。');
    }
    return first;
  }
  const wanted = normalizePathKey(cwd);
  const match = active.find((row) => typeof row.worktreePath === 'string' && normalizePathKey(row.worktreePath) === wanted);
  if (!match) {
    throw new CloudTransportError('workspace_missing', '云端 chat-v3 会话必须绑定桌面已有工作区;请输入/选择工作区路径,或先在桌面 IDE 创建该工作区。');
  }
  return match;
}

function sessionRecordFromCreated(sessionId: string, workspaceId: string, harness: string, title?: string): SessionRecord {
  const now = Date.now();
  return {
    id: sessionId,
    workspaceId,
    profileId: harness,
    title: title || undefined,
    status: 'active',
    lastSeq: 0,
    createdAt: now,
    updatedAt: now,
  };
}

/* ═══════════════════════════ legacy RPC → cloud 方法映射 ═══════════════════════════ */

function paramsRecord(params: Record<string, unknown> | undefined): Record<string, unknown> {
  return params ?? {};
}

function requiredString(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== 'string' || !value) {
    throw new CloudTransportError('bad_params', `缺少参数 ${key}。`);
  }
  return value;
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

function sliceUtf8ByByteLimit(text: string, offset: number, limit: number): { chunk: string; nextOffset: number } {
  if (offset <= 0) {
    offset = 0;
  }
  const encoder = new TextEncoder();
  const total = utf8Bytes(text);
  if (offset >= total) {
    return { chunk: '', nextOffset: total };
  }
  const points = Array.from(text);
  let byteOffset = 0;
  let startIndex = 0;
  while (startIndex < points.length && byteOffset < offset) {
    const size = encoder.encode(points[startIndex]).length;
    if (byteOffset + size > offset) {
      break;
    }
    byteOffset += size;
    startIndex += 1;
  }
  let endIndex = startIndex;
  let endOffset = byteOffset;
  while (endIndex < points.length) {
    const size = encoder.encode(points[endIndex]).length;
    if (endOffset - offset + size > limit && endIndex > startIndex) {
      break;
    }
    endOffset += size;
    endIndex += 1;
    if (endOffset - offset >= limit) {
      break;
    }
  }
  if (endIndex === startIndex && points.length > startIndex) {
    endIndex = startIndex + 1;
    endOffset = byteOffset + encoder.encode(points[startIndex]).length;
  }
  return { chunk: points.slice(startIndex, endIndex).join(''), nextOffset: endOffset };
}

function journalPageResult(envelopes: ChatV3DurableEnvelope[], sessionId: string, nextBefore: ChatV3Cursor | null): {
  sessionId: string;
  events: JournalEvent[];
  hasMore: boolean;
  oldestSeq?: number;
  newestSeq?: number;
} {
  const events = adaptChatV3Envelopes(envelopes);
  return {
    sessionId,
    events,
    hasMore: nextBefore !== null,
    oldestSeq: events.length > 0 ? events[0].seq : undefined,
    newestSeq: events.length > 0 ? events[events.length - 1].seq : undefined,
  };
}

async function cloudJournalBefore(settings: ConnectionSettings, hostId: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  const sessionId = requiredString(params, 'sessionId');
  const limit = typeof params.limit === 'number' && params.limit > 0 ? Math.min(200, Math.floor(params.limit)) : 50;
  const beforeSeq = typeof params.beforeSeq === 'number' && params.beforeSeq > 0 ? Math.floor(params.beforeSeq) : 0;
  const state = cloudChatState(settings, hostId, sessionId);
  const stored = loadCloudChatCursor(hostId, sessionId);
  const epoch = state.epoch ?? stored?.epoch;
  const before = beforeSeq > 0 && epoch ? { epoch, seq: beforeSeq } : undefined;
  const page = await chatQuery<{ ok?: boolean; envelopes?: unknown; nextBefore?: ChatV3Cursor | null; reset?: string }>(
    settings,
    hostId,
    'getItems',
    { sessionId, ...(before ? { before } : {}), limit },
    signal,
  );
  if (!page || page.ok !== true || !Array.isArray(page.envelopes)) {
    throw new CloudTransportError(typeof page?.reset === 'string' ? page.reset : 'journal_missing', '桌面聊天历史不存在或游标已失效。');
  }
  const envelopes = page.envelopes.filter(isChatV3DurableEnvelope);
  for (const envelope of envelopes) {
    noteDurableEnvelope(settings, hostId, envelope);
  }
  return journalPageResult(envelopes, sessionId, page.nextBefore ?? null);
}

async function cloudJournalSince(settings: ConnectionSettings, hostId: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<JournalEvent[]> {
  const sessionId = requiredString(params, 'sessionId');
  const sinceSeq = typeof params.sinceSeq === 'number' && Number.isFinite(params.sinceSeq) ? Math.max(0, Math.floor(params.sinceSeq)) : 0;
  const page = await chatQuery<{ ok?: boolean; envelopes?: unknown }>(settings, hostId, 'getItems', { sessionId, limit: 200 }, signal);
  if (!page || page.ok !== true || !Array.isArray(page.envelopes)) {
    return [];
  }
  const envelopes = page.envelopes.filter(isChatV3DurableEnvelope).filter((envelope) => envelope.cursor.seq > sinceSeq);
  for (const envelope of envelopes) {
    noteDurableEnvelope(settings, hostId, envelope);
  }
  return adaptChatV3Envelopes(envelopes);
}

async function cloudJournalBlob(settings: ConnectionSettings, hostId: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<JournalBlobResult> {
  const sessionId = requiredString(params, 'sessionId');
  const seq = typeof params.seq === 'number' && params.seq > 0 ? Math.floor(params.seq) : 0;
  if (!seq) {
    throw new CloudTransportError('bad_params', 'journal.blob 缺少有效 seq。');
  }
  const limit = typeof params.limit === 'number' && params.limit > 0 ? Math.min(512 * 1024, Math.floor(params.limit)) : 256 * 1024;
  const offset = typeof params.offset === 'number' && params.offset > 0 ? Math.floor(params.offset) : 0;
  const state = cloudChatState(settings, hostId, sessionId);
  const storedCursor = loadCloudChatCursor(hostId, sessionId);
  const epoch = state.epoch ?? storedCursor?.epoch;
  if (!epoch) {
    throw new CloudTransportError('invalid_cursor', '聊天游标尚未建立,无法加载完整内容。');
  }
  const page = await chatQuery<{ ok?: boolean; envelopes?: unknown }>(settings, hostId, 'getItems', {
    sessionId,
    before: { epoch, seq: seq + 1 },
    limit: 1,
  }, signal);
  const envelope = Array.isArray(page?.envelopes) ? page.envelopes.filter(isChatV3DurableEnvelope).find((item) => item.cursor.seq === seq) : undefined;
  if (!envelope || envelope.event.type !== 'item') {
    throw new CloudTransportError('not_found', '该消息内容不存在或已被压缩。');
  }
  let item = envelope.event.item;
  let turnId = envelope.event.turnId;
  if (item.bodyOmitted === true) {
    const bodies = await chatQuery<{ ok?: boolean; items?: Array<{ item?: typeof item; turnId?: string }> }>(settings, hostId, 'getItemBodies', {
      sessionId,
      itemIds: [item.id],
    }, signal);
    const stored = Array.isArray(bodies?.items) ? bodies.items[0] : undefined;
    if (!stored?.item) {
      throw new CloudTransportError('not_found', '桌面端没有返回该消息完整内容。');
    }
    item = stored.item;
    turnId = stored.turnId ?? turnId;
  }
  const fullEnvelope: ChatV3DurableEnvelope = { ...envelope, event: { type: 'item', item, turnId } };
  const event = adaptChatV3DurableEnvelope(fullEnvelope);
  if (!event) {
    throw new CloudTransportError('not_found', '该消息没有可加载的完整内容。');
  }
  const sizeBytes = utf8Bytes(event.payloadJson);
  const sliced = sliceUtf8ByByteLimit(event.payloadJson, offset, limit);
  return {
    sessionId,
    seq,
    turnId,
    eventType: event.eventType,
    payloadJson: sliced.chunk,
    hasBlob: false,
    createdAt: event.createdAt,
    sizeBytes,
    offset,
    nextOffset: sliced.nextOffset,
    hasMore: sliced.nextOffset < sizeBytes,
  };
}

function mapWorkspaceRows(rows: HostWorkspaceRow[], limit: number): { workspaces: unknown[]; hasMore: boolean } {
  const mapped = rows.slice(0, limit).map((row) => ({
    id: row.id,
    projectId: typeof row.projectId === 'string' ? row.projectId : '',
    name: row.name || row.branch || row.id,
    cwdPath: typeof row.worktreePath === 'string' ? row.worktreePath : '',
    gitBranch: typeof row.branch === 'string' ? row.branch : undefined,
    isWorktree: true,
    policyMode: 'WorkspaceAuto',
    archivedAt: millis(row.archivedAt),
    lastActiveAt: millis(row.lastActivityAt),
    sessionCount: 0,
    activeSessionCount: 0,
  }));
  return { workspaces: mapped, hasMore: rows.length > limit };
}

async function cloudAgentsList(settings: ConnectionSettings, hostId: string, signal?: AbortSignal): Promise<unknown> {
  const rows = await fetchAgentConfigRows(settings, hostId, signal);
  return rows.map((row) => ({
    id: row.id,
    label: row.label || row.presetId || row.id,
    binary: row.command || row.presetId || row.id,
    installed: true,
    driverTier: 1,
    launchable: true,
    note: '云端 chat-v3 会话',
  }));
}

async function cloudSessionsList(settings: ConnectionSettings, hostId: string, signal?: AbortSignal): Promise<SessionRecord[]> {
  const rows = await chatQuery<unknown>(settings, hostId, 'listSessions', { limit: 200 }, signal);
  if (!Array.isArray(rows)) {
    throw new CloudTransportError('bad_response', '桌面会话列表响应格式不正确。');
  }
  return rows
    .filter((row): row is ChatV3SessionListEntry => Boolean(row) && typeof row === 'object' && typeof (row as ChatV3SessionListEntry).sessionId === 'string')
    .map(adaptChatV3Session);
}

async function cloudSpawnSession(settings: ConnectionSettings, hostId: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  const agentId = requiredString(params, 'agentId');
  const cwd = typeof params.cwd === 'string' ? params.cwd : '';
  const title = typeof params.title === 'string' ? params.title : undefined;
  let agentRows = agentConfigCache.get(cacheKey(settings, hostId)) ?? [];
  if (!agentRows.some((row) => row.id === agentId)) {
    agentRows = await fetchAgentConfigRows(settings, hostId, signal);
  }
  const agent = agentRows.find((row) => row.id === agentId);
  if (!agent) {
    throw new CloudTransportError('agent_not_found', '桌面端没有找到所选 Agent 配置,请刷新后重试。');
  }
  const workspaceRows = await fetchWorkspaceRows(settings, hostId, signal);
  const workspace = chooseWorkspace(workspaceRows, cwd);
  const harness = acpHarnessForPreset(agent.presetId);
  const created = await chatMutation<{ sessionId?: unknown }>(settings, hostId, 'createSession', {
    commandId: commandUUID(params.commandId),
    workspaceId: workspace.id,
    harness,
    agentConfigId: agent.id,
    rememberSelections: true,
  }, signal, 90_000);
  const sessionId = typeof created?.sessionId === 'string' ? created.sessionId : '';
  if (!sessionId) {
    throw new CloudTransportError('bad_response', '桌面端创建会话后没有返回 sessionId。');
  }
  return { session: sessionRecordFromCreated(sessionId, workspace.id, harness, title), agent: { id: agent.id, label: agent.label } };
}

async function cloudPrompt(settings: ConnectionSettings, hostId: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  const sessionId = requiredString(params, 'sessionId');
  const prompt = typeof params.prompt === 'string' ? params.prompt : '';
  const contentInput = Array.isArray(params.content) ? params.content : [];
  const content: Array<Record<string, unknown>> = [];
  if (prompt.trim()) {
    content.push({ type: 'text', text: prompt });
  }
  for (const [index, value] of contentInput.entries()) {
    const part = value && typeof value === 'object' ? value as Record<string, unknown> : {};
    if (part.type !== 'image' || typeof part.data !== 'string' || !part.data) {
      throw new CloudTransportError('unsupported', '云端 chat-v3 仅支持压缩后的图片附件。');
    }
    const mimeType = typeof part.mimeType === 'string' && part.mimeType.startsWith('image/') ? part.mimeType : 'image/webp';
    const uploaded = await hostMutation<{ attachmentId?: unknown; sizeBytes?: unknown }>(settings, hostId, 'attachments.upload', {
      data: { kind: 'base64', data: part.data },
      mediaType: mimeType,
      originalFilename: typeof part.name === 'string' && part.name ? part.name : `image-${index + 1}`,
    }, signal, 90_000);
    if (typeof uploaded?.attachmentId !== 'string' || !uploaded.attachmentId) {
      throw new CloudTransportError('bad_response', '桌面端没有返回图片附件 ID。');
    }
    content.push({
      type: 'attachment',
      attachmentId: uploaded.attachmentId,
      name: typeof part.name === 'string' && part.name ? part.name : `image-${index + 1}`,
      mimeType,
      sizeBytes: typeof part.size === 'number' ? part.size : typeof uploaded.sizeBytes === 'number' ? uploaded.sizeBytes : undefined,
    });
  }
  if (content.length === 0) {
    throw new CloudTransportError('bad_params', '消息内容不能为空。');
  }
  const commandId = commandUUID(params.commandId);
  await chatMutation<unknown>(settings, hostId, 'prompt', {
    commandId,
    sessionId,
    clientId: commandId,
    content,
    snapshotWorktree: true,
  }, signal);
  return { ok: true };
}

async function cloudCancelTurn(settings: ConnectionSettings, hostId: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  const sessionId = requiredString(params, 'sessionId');
  const state = cloudChatState(settings, hostId, sessionId);
  if (!state.activeTurnId) {
    throw new CloudTransportError('turn_not_running', '当前没有正在运行的轮次。');
  }
  await chatMutation<unknown>(settings, hostId, 'cancelTurn', {
    commandId: commandUUID(params.commandId),
    sessionId,
    turnId: state.activeTurnId,
  }, signal);
  return { ok: true };
}

async function cloudRespondApproval(settings: ConnectionSettings, hostId: string, params: Record<string, unknown>, cancel: boolean, signal?: AbortSignal): Promise<unknown> {
  const sessionId = requiredString(params, 'sessionId');
  const approvalId = typeof params.approvalId === 'string' && params.approvalId ? params.approvalId : typeof params.requestId === 'string' ? params.requestId : '';
  if (!approvalId) {
    throw new CloudTransportError('bad_params', '缺少审批 ID。');
  }
  const decision = cancel
    ? { type: 'cancel' }
    : { type: 'option', optionId: requiredString(params, 'optionId') };
  await chatMutation<unknown>(settings, hostId, 'respondToApproval', {
    commandId: commandUUID(params.commandId),
    sessionId,
    approvalId,
    decision,
  }, signal);
  return cancel ? { ok: true, sessionId, approvalId } : { ok: true };
}

async function cloudSessionsDebug(settings: ConnectionSettings, hostId: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  const sessionId = requiredString(params, 'sessionId');
  const result = await chatQuery<{ session?: ChatV3SessionListEntry | null; live?: boolean }>(settings, hostId, 'getSession', { sessionId }, signal);
  const state = cloudChatState(settings, hostId, sessionId);
  return {
    sessionId,
    running: result?.live === true,
    processState: result?.live === true ? 'running' : 'exited',
    agentId: result?.session?.harness ?? '',
    agentName: result?.session?.harness ?? 'chat-v3',
    protocolVersion: 1,
    stderrTail: '',
    activeTurnId: state.activeTurnId,
    pendingApprovals: [],
  };
}

/* ═══════════════════════════ 用户级云端通知配置适配 ═══════════════════════════ */

type CloudNotifyChannel = {
  enabled?: boolean;
  url?: string;
  token?: string;
  chatId?: string;
  secret?: string;
};

type CloudNotifyConfig = {
  enabled?: boolean;
  events?: Record<string, boolean>;
  channels?: Record<string, CloudNotifyChannel>;
};

const CLOUD_NOTIFY_PROVIDERS = ['bark', 'feishu', 'dingtalk', 'telegram', 'wecom', 'webhook', 'webpush'] as const;
type CloudNotifyProvider = (typeof CLOUD_NOTIFY_PROVIDERS)[number];

function cloudNotifyEvent(config: CloudNotifyConfig, key: string): boolean {
  return config.events?.[key] !== false;
}

function pickCloudNotifyProvider(config: CloudNotifyConfig): CloudNotifyProvider | undefined {
  const channels = config.channels ?? {};
  return CLOUD_NOTIFY_PROVIDERS.find((provider) => channels[provider]?.enabled === true)
    ?? CLOUD_NOTIFY_PROVIDERS.find((provider) => channels[provider] !== undefined);
}

function cloudProviderConfigured(provider: CloudNotifyProvider | undefined, channel: CloudNotifyChannel | undefined): boolean {
  if (!provider || !channel) {
    return false;
  }
  if (provider === 'telegram') {
    return Boolean(channel.token && channel.chatId);
  }
  if (provider === 'webpush') {
    return true;
  }
  return Boolean(channel.url);
}

function legacyNotifyConfigFromCloud(config: CloudNotifyConfig): unknown {
  const channels = config.channels ?? {};
  const provider = pickCloudNotifyProvider(config);
  const channel = provider ? channels[provider] : undefined;
  return {
    config: {
      enabled: config.enabled === true,
      provider,
      configured: cloudProviderConfigured(provider, channel),
      hasWebhookUrl: Boolean(channel?.url),
      webhookUrlHint: channel?.url ? '已配置' : undefined,
      hasSigningSecret: Boolean(channel?.secret),
      signingSecretHint: channel?.secret ? '已配置' : undefined,
      hasBotToken: Boolean(channel?.token),
      botTokenHint: channel?.token ? '已配置' : undefined,
      hasChatId: Boolean(channel?.chatId),
      chatIdHint: channel?.chatId ? '已配置' : undefined,
      hasWebPushEndpoint: false,
      hasWebPushAuth: false,
      hasWebPushP256dh: false,
      hasWebPushVapidKeyPair: false,
      events: {
        approvalRequested: cloudNotifyEvent(config, 'approval.requested'),
        turnCompleted: cloudNotifyEvent(config, 'turn.completed'),
        turnFailed: cloudNotifyEvent(config, 'turn.failed'),
        turnCancelled: false,
        processExit: false,
        hostReconnected: false,
      },
      minTurnDurationMs: 0,
      includePreview: false,
      deepLinkBaseUrl: undefined,
      publicBaseUrl: '',
      lastTestOk: true,
    },
  };
}

async function readCloudNotifyConfig(settings: ConnectionSettings, signal?: AbortSignal): Promise<CloudNotifyConfig> {
  const payload = await cloudControlFetch<{ config?: CloudNotifyConfig }>(settings, '/api/mobile/notify/config', {
    token: cloudToken(settings),
    signal,
  });
  return payload?.config && typeof payload.config === 'object' ? payload.config : { enabled: false, events: {}, channels: {} };
}

function assignSecretPatch(target: CloudNotifyChannel, key: 'url' | 'token' | 'chatId' | 'secret', value: unknown): void {
  if (typeof value !== 'string') {
    return;
  }
  target[key] = value;
}

async function cloudNotifySave(settings: ConnectionSettings, patch: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  const current = await readCloudNotifyConfig(settings, signal);
  const next: CloudNotifyConfig = {
    enabled: current.enabled === true,
    events: { ...(current.events ?? {}) },
    channels: Object.fromEntries(Object.entries(current.channels ?? {}).map(([key, channel]) => [key, { ...channel }])),
  };
  if (typeof patch.enabled === 'boolean') {
    next.enabled = patch.enabled;
  }
  const eventsPatch = patch.events && typeof patch.events === 'object' ? patch.events as Record<string, unknown> : undefined;
  if (eventsPatch) {
    if (typeof eventsPatch.approvalRequested === 'boolean') next.events!['approval.requested'] = eventsPatch.approvalRequested;
    if (typeof eventsPatch.turnCompleted === 'boolean') next.events!['turn.completed'] = eventsPatch.turnCompleted;
    if (typeof eventsPatch.turnFailed === 'boolean') next.events!['turn.failed'] = eventsPatch.turnFailed;
  }

  const providerPatch = typeof patch.provider === 'string' ? patch.provider : undefined;
  if (providerPatch === '') {
    next.channels = {};
  } else {
    const provider = (providerPatch || pickCloudNotifyProvider(next) || 'webhook') as CloudNotifyProvider;
    if (!CLOUD_NOTIFY_PROVIDERS.includes(provider)) {
      throw new CloudTransportError('bad_params', '不支持的通知渠道。');
    }
    const channels = next.channels ?? {};
    const channel: CloudNotifyChannel = { ...(channels[provider] ?? {}) };
    // 明确选择 provider 即启用该渠道;其他已启用渠道保留(服务端支持多渠道)。
    channel.enabled = true;
    assignSecretPatch(channel, 'url', patch.webhookUrl);
    assignSecretPatch(channel, 'secret', patch.signingSecret);
    assignSecretPatch(channel, 'token', patch.botToken);
    assignSecretPatch(channel, 'chatId', patch.chatId);
    if (provider === 'webpush' && typeof patch.webPushEndpoint === 'string') {
      channel.url = patch.webPushEndpoint;
    }
    channels[provider] = channel;
    next.channels = channels;
  }

  await cloudControlFetch<unknown>(settings, '/api/mobile/notify/config', {
    method: 'PUT',
    token: cloudToken(settings),
    body: { config: next },
    signal,
  });
  return legacyNotifyConfigFromCloud(await readCloudNotifyConfig(settings, signal));
}

async function cloudNotifyTest(settings: ConnectionSettings, signal?: AbortSignal): Promise<unknown> {
  const payload = await cloudControlFetch<{ ok?: boolean; results?: Array<{ channel?: string; ok?: boolean; error?: string }> }>(settings, '/api/mobile/notify/test', {
    method: 'POST',
    token: cloudToken(settings),
    body: {},
    signal,
  });
  const results = Array.isArray(payload?.results) ? payload.results : [];
  const first = results[0];
  return {
    ok: payload?.ok === true && results.every((result) => result.ok === true),
    provider: first?.channel || 'webhook',
    sentAt: Date.now(),
    latencyMs: 0,
    error: first?.error ? '通知投递失败,请检查渠道配置。' : undefined,
  };
}

function unsupported(feature: string): never {
  throw new CloudTransportError('unsupported', `云端 chat-v3 暂不支持${feature};请使用桌面端完成该操作。`);
}

/** legacy callHostRpc 的 cloud 分支。只覆盖 chat-v3 可诚实映射的方法;其余明确报错,绝不静默失败。 */
export async function callCloudHostRpc(
  settings: ConnectionSettings,
  hostId: string,
  method: string,
  params?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  const input = paramsRecord(params);
  switch (method) {
    case 'host.info':
      return { version: 'chat-v3', hostId, name: hostId.split(':').slice(1).join(':') || hostId, startedAt: new Date(0).toISOString(), os: 'desktop', arch: 'unknown' };
    case 'agents.list':
      return cloudAgentsList(settings, hostId, signal);
    case 'sessions.list':
      return cloudSessionsList(settings, hostId, signal);
    case 'sessions.spawn':
      return cloudSpawnSession(settings, hostId, input, signal);
    case 'sessions.prompt':
      return cloudPrompt(settings, hostId, input, signal);
    case 'turns.cancel':
      return cloudCancelTurn(settings, hostId, input, signal);
    case 'approvals.respond':
      return cloudRespondApproval(settings, hostId, input, false, signal);
    case 'approvals.cancel':
      return cloudRespondApproval(settings, hostId, input, true, signal);
    case 'sessions.mode':
      await chatMutation<unknown>(settings, hostId, 'setMode', {
        commandId: commandUUID(input.commandId),
        sessionId: requiredString(input, 'sessionId'),
        modeId: requiredString(input, 'modeId'),
      }, signal);
      return { ok: true };
    case 'sessions.config':
      await chatMutation<unknown>(settings, hostId, 'setConfigOption', {
        commandId: commandUUID(input.commandId),
        sessionId: requiredString(input, 'sessionId'),
        configId: requiredString(input, 'optionId'),
        value: requiredString(input, 'valueId'),
        confirm: true,
      }, signal);
      return { ok: true };
    case 'journal.before':
      return cloudJournalBefore(settings, hostId, input, signal);
    case 'journal.since':
      return cloudJournalSince(settings, hostId, input, signal);
    case 'journal.blob':
      return cloudJournalBlob(settings, hostId, input, signal);
    case 'workspaces.list': {
      const limit = typeof input.limit === 'number' && input.limit > 0 ? Math.floor(input.limit) : 200;
      return mapWorkspaceRows(await fetchWorkspaceRows(settings, hostId, signal), limit);
    }
    case 'fs.list': {
      const result = await hostQuery<{ path?: unknown; parentPath?: unknown; entries?: unknown }>(settings, hostId, 'filesystem.browseHost', {
        path: typeof input.path === 'string' && input.path ? input.path : undefined,
        includeHidden: input.showHidden === true,
      }, signal);
      const entries = Array.isArray(result?.entries) ? result.entries : [];
      return {
        path: typeof result?.path === 'string' ? result.path : '',
        parentPath: typeof result?.parentPath === 'string' ? result.parentPath : undefined,
        entries: entries.flatMap((entry) => {
          if (!entry || typeof entry !== 'object') return [];
          const record = entry as { name?: unknown; isDirectory?: unknown; isSymlink?: unknown };
          if (typeof record.name !== 'string') return [];
          const base = typeof result?.path === 'string' ? result.path.replace(/[\\/]+$/, '') : '';
          return [{
            name: record.name,
            path: base ? `${base}/${record.name}` : record.name,
            kind: record.isSymlink === true ? 'symlink' : record.isDirectory === true ? 'directory' : 'file',
          }];
        }).filter((entry) => input.directoriesOnly !== true || entry.kind === 'directory'),
        hasMore: false,
        generatedAt: Date.now(),
      };
    }
    case 'sessions.debug':
      return cloudSessionsDebug(settings, hostId, input, signal);
    case 'attachments.read':
      return hostQuery<{ mediaType?: unknown; data?: unknown }>(settings, hostId, 'attachments.read', {
        attachmentId: requiredString(input, 'attachmentId'),
      }, signal);
    case 'sessions.kill': {
      await chatMutation<unknown>(settings, hostId, 'closeSession', { sessionId: requiredString(input, 'sessionId') }, signal);
      return { ok: true, sessionId: input.sessionId, wasRunning: true, terminatedAt: Date.now() };
    }
    case 'notify.config.get':
      return legacyNotifyConfigFromCloud(await readCloudNotifyConfig(settings, signal));
    case 'notify.config.save':
      return cloudNotifySave(settings, (input.config && typeof input.config === 'object' ? input.config : input) as Record<string, unknown>, signal);
    case 'notify.test':
      return cloudNotifyTest(settings, signal);
    case 'sessions.load':
      unsupported('会话进程恢复(桌面端需在会话列表中重新打开/恢复)');
      break;
    case 'sessions.update':
      unsupported('云端会话重命名/置顶元数据写回');
      break;
    case 'sessions.delete':
      unsupported('删除桌面 chat-v3 会话记录');
      break;
    case 'workspace.gitStatus':
    case 'workspace.gitDiff':
      unsupported('云端移动 Git 状态/Diff 桥接');
      break;
    case 'stats.usage':
      unsupported('云端移动用量统计桥接');
      break;
    default:
      if (method.startsWith('subagents.') || method.startsWith('providers.')) {
        unsupported('子代理/Provider 管理(这些能力不属于桌面 chat-v3 核心协议)');
      }
      unsupported(`RPC 方法 ${method}`);
  }
}

/** cloud 模式主机列表(/api/mobile/hosts) → 现有 HostSummary。 */
export async function listCloudHosts(settings: ConnectionSettings): Promise<HostSummary[]> {
  const payload = await cloudControlFetch<{ hosts?: unknown }>(settings, '/api/mobile/hosts', { token: cloudToken(settings) });
  const rows = Array.isArray(payload?.hosts) ? payload.hosts : [];
  return rows.flatMap((value) => {
    if (!value || typeof value !== 'object') return [];
    const row = value as Record<string, unknown>;
    if (typeof row.hostId !== 'string') return [];
    return [{
      id: row.hostId,
      name: typeof row.name === 'string' && row.name ? row.name : row.hostId,
      online: row.online === true,
      lastSeen: typeof row.lastSeenAt === 'number' ? new Date(row.lastSeenAt).toISOString() : undefined,
    }];
  });
}

export async function renameCloudHost(settings: ConnectionSettings, hostId: string, name: string): Promise<HostSummary> {
  await cloudControlFetch<unknown>(settings, `/api/mobile/hosts/${encodeURIComponent(hostId)}`, {
    method: 'PATCH',
    token: cloudToken(settings),
    body: { name },
  });
  return { id: hostId, name, online: true };
}

export async function deleteCloudHost(settings: ConnectionSettings, hostId: string): Promise<{ ok: boolean; hostId: string; deleted: boolean }> {
  await cloudControlFetch<unknown>(settings, `/api/mobile/hosts/${encodeURIComponent(hostId)}`, {
    method: 'DELETE',
    token: cloudToken(settings),
  });
  return { ok: true, hostId, deleted: true };
}
