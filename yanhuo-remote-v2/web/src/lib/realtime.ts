import type { ConnectionSettings } from './api';
import { normalizeRelayUrl } from './api';
import { JournalPoller, type ChatEventSource, type ChatSourceCallbacks } from './engine';
import type { EventStreamDelta, EventStreamFrame, EventStreamLiveSnapshot, JournalEvent } from './types';
import {
  EventsHeartbeatDefaultMs,
  EventStreamFrameTypeAuth,
  EventStreamFrameTypeAuthOK,
  EventStreamFrameTypeCatchUpDone,
  EventStreamFrameTypeDelta,
  EventStreamFrameTypeError,
  EventStreamFrameTypeHeartbeat,
  EventStreamFrameTypeJournal,
  EventStreamFrameTypeSnapshot,
} from './types';
import { saveCursor } from './storage';

/* ═══════════════════════════════════════════════════════════════════════
 * M1.5 实时事件源(RealtimeEventSource)
 *
 * 传输优先级:
 *   1. SSE —— fetch 流式读取 GET /api/hosts/{hostId}/events(唯一能携带
 *      Authorization header 的浏览器推送通道;token 绝不进 URL query/history);
 *   2. WSS —— fetch 流式不可用或明确失败时降级 WebSocket,首帧发送
 *      EventsWSSAuthFrame 认证帧,等待 authOk 后一帧一 JSON;
 *   3. JournalPoller —— 连续 3 次连接失败/pre-catchup 断线后自动降级现有
 *      journal.since 轮询继续供事件,后台低频(30s+jitter)探测实时恢复,
 *      恢复信号是探针连接收到 catchUpDone 屏障。
 *
 * 顺序与去重(核心不变式):
 *   所有事件 —— 无论来自 SSE/WSS 帧还是降级轮询 —— 都进入同一个 pending
 *   漏斗,flush 时按"seq > 已送达游标"过滤、排序、去重后单批投递。
 *   游标只在真实投递给 onEvents 后推进,因此轮询/实时切换(包括探针与
 *   轮询短暂并存)绝不乱序、绝不丢事件;聚合器自身的 seq 幂等丢弃是第二道防线。
 *   heartbeat/catchUpDone 不是业务事件:它们先触发 flush 再推进游标
 *   (流内有序保证先前 journal 帧已全部投递,推进无损),用于活性与看门狗。
 *
 * 终端错误帧语义:
 *   invalid_cursor  —— 服务端判定游标越界( durable journal 分歧),清空游标
 *                       全量重放重建;
 *   resync_required —— 服务端实时缓冲溢出,保持游标重订阅即可无损续传;
 *   其余 terminal   —— 统一按断线处理(退避重连,计入降级计数)。
 * ═══════════════════════════════════════════════════════════════════════ */

/** journal 帧批发射窗口:平衡流式鲜活度与 React 重渲染频率(对比轮询 1-2s)。 */
const BATCH_WINDOW_MS = 100;
/** pending 积压上限:超过立即 flush(catch-up 重放突发内存控制)。 */
const BATCH_FLUSH_MAX_EVENTS = 500;
/** 建立连接(SSE 收到响应头 / WSS 收到 authOk)的预算。 */
const ESTABLISH_TIMEOUT_MS = 15_000;
/** WSS 本地认证帧预算(与服务端 mobileEventsAuthTimeout 10s 对齐)。 */
const WSS_AUTH_TIMEOUT_MS = 10_000;
/** 断线指数退避:1s→2s→5s→10s,上限 20s(带 ±30% jitter)。 */
const BACKOFF_STEPS_MS = [1_000, 2_000, 5_000, 10_000];
const BACKOFF_MAX_MS = 20_000;
/** 连续失败达到该次数后降级 JournalPoller 兜底。 */
const MAX_STRIKES_BEFORE_POLLER = 3;
/** 降级期间实时恢复探测间隔(低频,带 jitter)。 */
const PROBE_INTERVAL_MS = 30_000;

export interface RealtimeEventSourceOptions {
  settings: ConnectionSettings;
  hostId: string;
  sessionId: string;
  callbacks: ChatSourceCallbacks;
  /**
   * 起始 durable 游标;缺省/非正数为 0(全量重放,与 JournalPoller 语义一致 ——
   * 新事件源总是与重置后的聚合器配对)。断线重连始终使用内存已送达游标。
   */
  initialSinceSeq?: number;
  /** 请求瞬态 live 覆盖层(snapshot 帧);不含 HTML,契约见 EventsSubscribeHead。 */
  includeSnapshot?: boolean;
  /** 心跳间隔请求值(毫秒);缺省由服务端按 EventsHeartbeatDefaultMs 处理。 */
  heartbeatIntervalMs?: number;
  /** 瞬态文本/思考增量(无 seq,绝不推进游标);Wave 2 传输层预留,供 SA-26 接线。 */
  onDelta?: (delta: EventStreamDelta) => void;
  /** 瞬态 live 覆盖层快照(includeSnapshot=true 时服务端下发)。 */
  onLive?: (live: EventStreamLiveSnapshot) => void;
  /** terminal error 帧观测钩子(如 invalid_cursor/session_not_found),仅诊断用。 */
  onTerminalError?: (code: string, message: string) => void;
}

interface TransportHandlers {
  /** SSE 收到 2xx 响应头 / WSS 收到 authOk —— 连接确立(尚未必然 catchUp)。 */
  onEstablished: () => void;
  /** 一枚解析完毕的 EventStreamFrame。 */
  onFrame: (frame: EventStreamFrame) => void;
  /** 连接终结:error 缺省表示干净 EOF/关闭。onEnd 至多触发一次。 */
  onEnd: (error?: Error) => void;
}

/** 传输句柄的关闭函数:静默 close —— 不再触发任何 handlers 回调。 */
type TransportClose = () => void;

/**
 * SSE 解析器:按 `event:<type>\ndata:<json>\n\n` 切帧。
 * 兼容 CRLF、并行 data 行(以 \n 连接)与 `:` 注释行;不含完整空行结尾的
 * 尾部残帧在连接结束时丢弃(SSE 语义)。data JSON 内的 type 是权威类型,
 * event 字段仅作兜底 —— 与 relayd mobileWriteSSEFrame 的产出严格对齐。
 */
function createSSEFrameParser(onData: (data: string, eventType: string) => void): { push: (text: string) => void } {
  let buffer = '';
  let dataLines: string[] = [];
  let eventType = '';

  const dispatch = (): void => {
    if (dataLines.length > 0) {
      onData(dataLines.join('\n'), eventType);
    }
    dataLines = [];
    eventType = '';
  };

  const processLine = (rawLine: string): void => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      dispatch();
      return;
    }
    if (line.startsWith(':')) {
      return;
    }
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }
    if (field === 'event') {
      eventType = value;
    } else if (field === 'data') {
      dataLines.push(value);
    }
    // id/retry 与未知字段按 SSE 规范忽略。
  };

  return {
    push(text: string): void {
      buffer += text;
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        processLine(line);
        newline = buffer.indexOf('\n');
      }
    },
  };
}

function backoffDelayMs(strikes: number): number {
  const index = Math.min(Math.max(strikes - 1, 0), BACKOFF_STEPS_MS.length - 1);
  const base = strikes > BACKOFF_STEPS_MS.length ? BACKOFF_MAX_MS : BACKOFF_STEPS_MS[index];
  // ±30% jitter,避免多客户端断线重连齐步走。
  return Math.round(base * (0.7 + Math.random() * 0.6));
}

function probeDelayMs(): number {
  return Math.round(PROBE_INTERVAL_MS * (0.75 + Math.random() * 0.5));
}

function isValidJournalEvent(value: unknown): value is JournalEvent {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const item = value as Record<string, unknown>;
  return typeof item.sessionId === 'string' && typeof item.seq === 'number' && typeof item.eventType === 'string';
}

function isValidFrame(value: unknown): value is EventStreamFrame {
  return Boolean(value) && typeof value === 'object' && typeof (value as EventStreamFrame).type === 'string';
}

export class RealtimeEventSource implements ChatEventSource {
  readonly kind = 'realtime' as const;

  private readonly settings: ConnectionSettings;
  private readonly hostId: string;
  private readonly sessionId: string;
  private readonly callbacks: ChatSourceCallbacks;
  private readonly includeSnapshot: boolean;
  private readonly requestedHeartbeatMs: number;
  private readonly onDelta?: (delta: EventStreamDelta) => void;
  private readonly onLive?: (live: EventStreamLiveSnapshot) => void;
  private readonly onTerminalError?: (code: string, message: string) => void;

  /** 已送达游标:只在 flush 真实投递后推进(控制帧在 flush 之后推进)。 */
  private cursor: number;
  private pending: JournalEvent[] = [];
  private flushTimer: number | undefined;

  private stopped = true;
  /** 连接世代号:openConnection 递增;过期传输链的全部回调据此失效。 */
  private epoch = 0;

  private transportClose: TransportClose | null = null;
  private transportTimer: number | undefined;
  private watchdogTimer: number | undefined;
  private heartbeatMs = EventsHeartbeatDefaultMs;
  private preferWss = false;

  private strikes = 0;
  private reconnectTimer: number | undefined;
  private probeTimer: number | undefined;
  private degraded = false;
  private poller: JournalPoller | null = null;
  private lastError: string | undefined;

  private readonly wake = (): void => {
    if (this.stopped) {
      return;
    }
    // 无活跃连接(退避等待或探测等待中)时立即重连;连接健康时无需动作。
    if (this.transportClose === null) {
      this.openConnection();
    }
  };

  private readonly visibilityWake = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      this.wake();
    }
  };

  constructor(opts: RealtimeEventSourceOptions) {
    this.settings = opts.settings;
    this.hostId = opts.hostId;
    this.sessionId = opts.sessionId;
    this.callbacks = opts.callbacks;
    this.includeSnapshot = opts.includeSnapshot === true;
    this.requestedHeartbeatMs = typeof opts.heartbeatIntervalMs === 'number' && opts.heartbeatIntervalMs > 0 ? Math.floor(opts.heartbeatIntervalMs) : 0;
    this.onDelta = opts.onDelta;
    this.onLive = opts.onLive;
    this.onTerminalError = opts.onTerminalError;
    const initial = opts.initialSinceSeq;
    this.cursor = typeof initial === 'number' && Number.isFinite(initial) && initial > 0 ? Math.floor(initial) : 0;
  }

  start(): void {
    if (!this.stopped) {
      return;
    }
    this.stopped = false;
    this.callbacks.onStatus?.('running');
    document.addEventListener('visibilitychange', this.visibilityWake);
    window.addEventListener('online', this.wake);
    this.openConnection();
  }

  /** 幂等停止:关闭传输、停兜底轮询、清全部定时器,之后不再重连。 */
  stop(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.epoch += 1;
    document.removeEventListener('visibilitychange', this.visibilityWake);
    window.removeEventListener('online', this.wake);
    this.closeTransport();
    this.clearWatchdog();
    this.clearReconnectTimer();
    this.clearProbeTimer();
    this.clearFlushTimer();
    this.stopPollerFallback();
    this.pending = [];
    this.callbacks.onStatus?.('stopped');
  }

  /** stop 的别名(幂等),对齐"close() 幂等且不再重连"的传输层语义。 */
  close(): void {
    this.stop();
  }

  /** 当前已送达游标(诊断/测试用;不代表任何持久化承诺)。 */
  get currentSeq(): number {
    return this.cursor;
  }

  /** 是否已降级到轮询兜底(诊断/测试用)。 */
  get isDegraded(): boolean {
    return this.degraded;
  }

  /* ═══════════════════ 事件投递漏斗(唯一送达路径) ═══════════════════ */

  private enqueueEvent(event: JournalEvent): void {
    if (this.stopped) {
      return;
    }
    if (event.sessionId !== this.sessionId) {
      return;
    }
    if (!Number.isFinite(event.seq) || event.seq <= this.cursor) {
      return;
    }
    this.pending.push(event);
    if (this.pending.length >= BATCH_FLUSH_MAX_EVENTS) {
      this.flushPending();
      return;
    }
    if (this.flushTimer === undefined) {
      this.flushTimer = window.setTimeout(() => {
        this.flushTimer = undefined;
        this.flushPending();
      }, BATCH_WINDOW_MS);
    }
  }

  /**
   * flush 不变式:过滤 seq > 已送达游标(以 flush 时刻的游标为准,而不是
   * 入队时刻 —— 这是轮询/实时并存切换期不乱序的关键)、按 seq 排序去重,
   * 游标只在投递后推进。序列连续性由服务端契约保证(见 types.ts JournalEvent)。
   */
  private flushPending(): void {
    this.clearFlushTimer();
    if (this.pending.length === 0) {
      return;
    }
    const batch = this.pending;
    this.pending = [];
    if (this.stopped) {
      return;
    }
    const seen = new Set<number>();
    const deliverable: JournalEvent[] = [];
    for (const event of batch) {
      if (event.sessionId !== this.sessionId) {
        continue;
      }
      if (!Number.isFinite(event.seq) || event.seq <= this.cursor) {
        continue;
      }
      if (seen.has(event.seq)) {
        continue;
      }
      seen.add(event.seq);
      deliverable.push(event);
    }
    if (deliverable.length === 0) {
      return;
    }
    deliverable.sort((a, b) => a.seq - b.seq);
    this.cursor = deliverable[deliverable.length - 1].seq;
    saveCursor(this.hostId, this.sessionId, this.cursor);
    this.callbacks.onEvents(deliverable);
  }

  private clearFlushTimer(): void {
    if (this.flushTimer !== undefined) {
      window.clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
  }

  /**
   * 控制帧游标推进:调用前必须先 flushPending —— 流内有序保证 lastSeq 之前
   * 的 journal 帧已全部进入漏斗,flush 后它们即已送达,此时推进无损。
   * 实际意义主要在于跳过损坏帧(无法在流内解析的 seq 不再反复重取)。
   */
  private advanceCursorFromControl(lastSeq: unknown): void {
    if (typeof lastSeq !== 'number' || !Number.isFinite(lastSeq)) {
      return;
    }
    const seq = Math.floor(lastSeq);
    if (seq > this.cursor) {
      this.cursor = seq;
      saveCursor(this.hostId, this.sessionId, this.cursor);
    }
  }

  /* ═══════════════════ 帧分发 ═══════════════════ */

  private handleFrame(frame: EventStreamFrame): void {
    if (this.stopped) {
      return;
    }
    if (frame.sessionId && frame.sessionId !== this.sessionId) {
      return;
    }
    switch (frame.type) {
      case EventStreamFrameTypeJournal: {
        if (isValidJournalEvent(frame.event)) {
          this.enqueueEvent(frame.event);
        }
        break;
      }
      case EventStreamFrameTypeDelta: {
        if (frame.delta && typeof frame.delta === 'object') {
          this.onDelta?.(frame.delta);
        }
        break;
      }
      case EventStreamFrameTypeSnapshot: {
        if (frame.live && typeof frame.live === 'object') {
          this.onLive?.(frame.live);
        }
        break;
      }
      case EventStreamFrameTypeCatchUpDone: {
        // 追平屏障:屏障前 <=lastSeq 的订阅事件已全部发出,先 flush 再推进。
        this.flushPending();
        this.advanceCursorFromControl(frame.lastSeq);
        this.noteHeartbeatInterval(frame.heartbeatIntervalMs);
        this.strikes = 0;
        if (this.degraded) {
          // 探针追平 = 实时恢复确认:停轮询兜底,实时重新成为主供事件路径。
          this.exitDegraded();
        }
        this.callbacks.onStatus?.('running');
        break;
      }
      case EventStreamFrameTypeHeartbeat: {
        // 心跳不是业务事件:不进漏斗,只在 flush 后推进游标并刷新活性。
        this.flushPending();
        this.advanceCursorFromControl(frame.lastSeq);
        this.noteHeartbeatInterval(frame.heartbeatIntervalMs);
        break;
      }
      case EventStreamFrameTypeError: {
        if (frame.terminal) {
          this.handleTerminalError(frame);
        }
        break;
      }
      default:
        // 未知帧类型:additive 演进前向兼容,忽略。
        break;
    }
    // 帧处理完毕后重臂看门狗(此时 heartbeatIntervalMs 已应用最新值)。
    // 终端错误帧会拆除连接(handleTermination → closeTransport),
    // 因此仅当传输仍存活时才重臂,避免给死连接续命。
    if (!this.stopped && this.transportClose !== null) {
      this.armWatchdog();
    }
  }

  private noteHeartbeatInterval(value: unknown): void {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      this.heartbeatMs = Math.floor(value);
    }
  }

  private handleTerminalError(frame: EventStreamFrame): void {
    const code = typeof frame.code === 'string' && frame.code ? frame.code : 'stream_error';
    const message = typeof frame.message === 'string' && frame.message ? frame.message : 'event stream terminated';
    // 已收到的 journal 帧是有效的 durable 事件,拆除连接前先送达。
    this.flushPending();
    this.onTerminalError?.(code, message);
    if (code === 'invalid_cursor') {
      // 服务端判定游标越界(durable journal 分歧/重建):清空游标全量重放。
      // 注意:已投递事件无法回收,聚合器层的分叉修复超出传输层职责。
      this.pending = [];
      this.cursor = 0;
      saveCursor(this.hostId, this.sessionId, 0);
      if (this.poller) {
        // 兜底轮询的内部 sinceSeq 同样已失效:以归零游标重建,保持两条路径一致。
        this.stopPollerFallback();
        this.startPollerFallback();
      }
    }
    // resync_required 保持游标即可无损续传;其余 terminal 统一按断线处理。
    this.handleTermination(`事件流终端错误（${code}）：${message}`);
  }

  /* ═══════════════════ 连接编排 ═══════════════════ */

  private openConnection(): void {
    if (this.stopped) {
      return;
    }
    this.closeTransport();
    this.clearWatchdog();
    this.clearReconnectTimer();
    this.clearProbeTimer();
    this.epoch += 1;
    const epoch = this.epoch;
    const isCurrent = (): boolean => !this.stopped && this.epoch === epoch;

    const order: Array<'sse' | 'wss'> = this.preferWss ? ['wss', 'sse'] : ['sse', 'wss'];
    const attempt = (index: number): void => {
      if (!isCurrent()) {
        return;
      }
      if (index >= order.length) {
        this.handleTermination(this.lastError ?? '事件流连接失败：SSE 与 WebSocket 均不可用。');
        return;
      }
      const kind = order[index];
      let established = false;
      this.clearTransportTimer();
      this.transportTimer = window.setTimeout(() => {
        if (!isCurrent() || established) {
          return;
        }
        // 建立超时:按未建立失败处理,立即尝试下一传输。
        this.closeTransport();
        this.lastError = kind === 'sse' ? '事件流 SSE 建立超时。' : '事件流 WebSocket 建立超时。';
        attempt(index + 1);
      }, ESTABLISH_TIMEOUT_MS);

      const handlers: TransportHandlers = {
        onEstablished: () => {
          if (!isCurrent()) {
            return;
          }
          established = true;
          this.clearTransportTimer();
          this.preferWss = kind === 'wss';
          this.armWatchdog();
          this.callbacks.onStatus?.('running');
        },
        onFrame: (frame) => {
          if (isCurrent()) {
            this.handleFrame(frame);
          }
        },
        onEnd: (error) => {
          if (!isCurrent()) {
            return;
          }
          this.clearTransportTimer();
          this.transportClose = null;
          if (!established) {
            // 未建立失败:记住原因,立刻尝试下一传输(不计 strike ——
            // 只有两种传输都失败才算一次完整连接失败,见 attempt 尽头)。
            if (error) {
              this.lastError = error.message;
            }
            attempt(index + 1);
            return;
          }
          this.handleTermination(error?.message ?? '事件流连接中断。');
        },
      };

      this.transportClose = kind === 'sse' ? this.openSSETransport(handlers) : this.openWSSTransport(handlers);
    };
    attempt(0);
  }

  /**
   * 统一终结处理:建立失败(两种传输尽墨)、建立后断线、终端错误帧共用。
   * strike 计数;catchUpDone 复位;3 次连续失败降级轮询兜底 + 低频探测。
   */
  private handleTermination(errorMessage: string | undefined): void {
    if (this.stopped) {
      return;
    }
    this.closeTransport();
    this.clearWatchdog();
    this.strikes += 1;
    if (errorMessage) {
      this.lastError = errorMessage;
    }

    if (this.degraded) {
      // 降级中:轮询兜底仍在供事件,实时恢复按低频节奏重新排探测。
      this.scheduleProbe();
      return;
    }
    if (this.strikes >= MAX_STRIKES_BEFORE_POLLER) {
      this.enterDegraded();
      return;
    }
    this.callbacks.onStatus?.('backoff', this.lastError);
    this.clearReconnectTimer();
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = undefined;
      this.openConnection();
    }, backoffDelayMs(this.strikes));
  }

  private closeTransport(): void {
    this.clearTransportTimer();
    const close = this.transportClose;
    this.transportClose = null;
    if (close) {
      close();
    }
  }

  private clearTransportTimer(): void {
    if (this.transportTimer !== undefined) {
      window.clearTimeout(this.transportTimer);
      this.transportTimer = undefined;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== undefined) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private clearProbeTimer(): void {
    if (this.probeTimer !== undefined) {
      window.clearTimeout(this.probeTimer);
      this.probeTimer = undefined;
    }
  }

  /* ═══════════════════ 活性看门狗 ═══════════════════ */

  /**
   * 看门狗:建立连接后,任何帧(含 heartbeat)都重置计时;超过 心跳×2+5s
   * 无任何帧判定半开连接死亡。heartbeatIntervalMs 以 catchUpDone/heartbeat
   * 帧自报值为准,缺省 EventsHeartbeatDefaultMs。
   */
  private armWatchdog(): void {
    this.clearWatchdog();
    if (this.stopped) {
      return;
    }
    const timeout = this.heartbeatMs * 2 + 5_000;
    this.watchdogTimer = window.setTimeout(() => {
      this.watchdogTimer = undefined;
      if (this.stopped) {
        return;
      }
      this.handleTermination('事件流心跳超时：连接疑似半开,主动重连。');
    }, timeout);
  }

  private clearWatchdog(): void {
    if (this.watchdogTimer !== undefined) {
      window.clearTimeout(this.watchdogTimer);
      this.watchdogTimer = undefined;
    }
  }

  /* ═══════════════════ 降级轮询与恢复探测 ═══════════════════ */

  private enterDegraded(): void {
    if (this.degraded || this.stopped) {
      return;
    }
    this.degraded = true;
    this.closeTransport();
    this.clearReconnectTimer();
    this.startPollerFallback();
    this.scheduleProbe();
  }

  private exitDegraded(): void {
    if (!this.degraded) {
      return;
    }
    this.degraded = false;
    this.clearProbeTimer();
    this.stopPollerFallback();
    this.strikes = 0;
  }

  private startPollerFallback(): void {
    if (this.poller) {
      return;
    }
    // initialSinceSeq 传入已送达游标:降级不重放全量 journal;
    // 轮询批次仍走同一 pending 漏斗,seq 过滤保证与实时路径切换时不乱序。
    this.poller = new JournalPoller({
      settings: this.settings,
      hostId: this.hostId,
      sessionId: this.sessionId,
      initialSinceSeq: this.cursor,
      callbacks: {
        onEvents: (events) => {
          if (this.stopped) {
            return;
          }
          for (const event of events) {
            this.enqueueEvent(event);
          }
          this.flushPending();
        },
        onStatus: (status, error) => {
          if (this.stopped || !this.degraded) {
            return;
          }
          // 降级期间用户可见状态跟随轮询(恢复后 realtime 自行回报 running)。
          this.callbacks.onStatus?.(status, error);
        },
      },
    });
    this.poller.start();
  }

  private stopPollerFallback(): void {
    if (this.poller) {
      this.poller.stop();
      this.poller = null;
    }
  }

  private scheduleProbe(): void {
    if (this.stopped || !this.degraded) {
      return;
    }
    this.clearProbeTimer();
    this.probeTimer = window.setTimeout(() => {
      this.probeTimer = undefined;
      if (this.stopped || !this.degraded) {
        return;
      }
      // 探针就是一次常规实时连接:catchUpDone 触发 exitDegraded,
      // 失败/中断走 handleTermination → 降级中重排下一次探测。
      this.openConnection();
    }, probeDelayMs());
  }

  /* ═══════════════════ 传输实现:URL ═══════════════════ */

  /**
   * 订阅 URL 只含非敏感参数(sessionId/sinceSeq/includeSnapshot/heartbeatIntervalMs);
   * token 永不进 query —— relayd 对含 token 键的 query 直接 400。
   */
  private buildEventsUrl(webSocket: boolean): string {
    const base = normalizeRelayUrl(this.settings.relayUrl);
    const query = new URLSearchParams();
    query.set('sessionId', this.sessionId);
    query.set('sinceSeq', String(this.cursor));
    if (this.includeSnapshot) {
      query.set('includeSnapshot', 'true');
    }
    if (this.requestedHeartbeatMs > 0) {
      query.set('heartbeatIntervalMs', String(this.requestedHeartbeatMs));
    }
    const path = `/api/hosts/${encodeURIComponent(this.hostId)}/events?${query.toString()}`;
    if (!webSocket) {
      return `${base}${path}`;
    }
    const wsBase = base.replace(/^http(s?):/i, 'ws$1:');
    return `${wsBase}${path}`;
  }

  /* ═══════════════════ 传输实现:SSE(fetch 流式) ═══════════════════ */

  private openSSETransport(handlers: TransportHandlers): TransportClose {
    const controller = new AbortController();
    let closed = false;
    let endNotified = false;
    const finish = (error?: Error): void => {
      if (closed || endNotified) {
        return;
      }
      endNotified = true;
      handlers.onEnd(error);
    };

    const url = this.buildEventsUrl(false);
    const run = async (): Promise<void> => {
      try {
        const response = await fetch(url, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${this.settings.ownerToken}`,
            Accept: 'text/event-stream',
          },
          signal: controller.signal,
        });
        if (closed) {
          return;
        }
        if (!response.ok) {
          let detail = '';
          try {
            detail = (await response.text()).trim().slice(0, 200);
          } catch {
            detail = '';
          }
          finish(new Error(`事件流请求失败（HTTP ${response.status}）${detail ? `：${detail}` : ''}`));
          return;
        }
        const body = response.body;
        if (!body || typeof body.getReader !== 'function') {
          finish(new Error('当前环境不支持 fetch 流式读取（ReadableStream 缺失）。'));
          return;
        }
        if (closed) {
          return;
        }
        handlers.onEstablished();

        const reader = body.getReader();
        const decoder = new TextDecoder();
        const parser = createSSEFrameParser((data, eventType) => {
          if (closed || endNotified) {
            return;
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(data);
          } catch {
            finish(new Error('事件流 SSE 帧不是合法 JSON。'));
            return;
          }
          // 契约上 data JSON 的 type 是权威;缺失时以 SSE event 字段兜底。
          if (
            parsed &&
            typeof parsed === 'object' &&
            typeof (parsed as EventStreamFrame).type !== 'string' &&
            eventType
          ) {
            (parsed as { type?: string }).type = eventType;
          }
          if (!isValidFrame(parsed)) {
            finish(new Error('事件流 SSE 帧缺少 type 字段。'));
            return;
          }
          handlers.onFrame(parsed);
        });

        for (;;) {
          const { done, value } = await reader.read();
          if (closed) {
            return;
          }
          if (done) {
            // 干净 EOF:长驻订阅意外终结,按断线处理。
            finish();
            return;
          }
          if (value) {
            parser.push(decoder.decode(value, { stream: true }));
            if (endNotified) {
              return;
            }
          }
        }
      } catch (error) {
        if (closed) {
          return;
        }
        if (error instanceof DOMException && error.name === 'AbortError') {
          // AbortController 只在本端 close() 时触发 —— closed 已过滤;
          // 走到这里说明是环境性中止,按断线处理。
          finish(new Error('事件流 SSE 读取被中止。'));
          return;
        }
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    };
    void run();

    return () => {
      closed = true;
      controller.abort();
    };
  }

  /* ═══════════════════ 传输实现:WSS(auth 帧) ═══════════════════ */

  private openWSSTransport(handlers: TransportHandlers): TransportClose {
    let closed = false;
    let endNotified = false;
    let established = false;
    let authTimer: number | undefined;

    const finish = (error?: Error): void => {
      if (authTimer !== undefined) {
        window.clearTimeout(authTimer);
        authTimer = undefined;
      }
      if (closed || endNotified) {
        return;
      }
      endNotified = true;
      handlers.onEnd(error);
    };

    const url = this.buildEventsUrl(true);
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (error) {
      // 构造同步抛错(如 URL 非法):异步化,避免在 openConnection 栈内重入。
      const failure = error instanceof Error ? error : new Error(String(error));
      window.setTimeout(() => finish(failure), 0);
      return () => {
        closed = true;
      };
    }

    const closeSocket = (): void => {
      try {
        ws.close();
      } catch {
        // 已关闭:忽略。
      }
    };

    authTimer = window.setTimeout(() => {
      if (!established) {
        closeSocket();
        finish(new Error('事件流 WebSocket 认证超时。'));
      }
    }, WSS_AUTH_TIMEOUT_MS);

    ws.onopen = () => {
      if (closed) {
        return;
      }
      try {
        // 首帧认证:token 只存在于这条 write-only 帧,不进 URL/history/日志。
        const authFrame = JSON.stringify({ type: EventStreamFrameTypeAuth, token: this.settings.ownerToken });
        ws.send(authFrame);
      } catch {
        finish(new Error('事件流 WebSocket 认证帧发送失败。'));
      }
    };

    ws.onmessage = (event: MessageEvent) => {
      if (closed || endNotified) {
        return;
      }
      if (typeof event.data !== 'string') {
        closeSocket();
        finish(new Error('事件流 WebSocket 收到非文本帧。'));
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(event.data);
      } catch {
        closeSocket();
        finish(new Error('事件流 WebSocket 帧不是合法 JSON。'));
        return;
      }
      if (!isValidFrame(parsed)) {
        closeSocket();
        finish(new Error('事件流 WebSocket 帧缺少 type 字段。'));
        return;
      }
      if (!established) {
        if (parsed.type === EventStreamFrameTypeAuthOK) {
          established = true;
          if (authTimer !== undefined) {
            window.clearTimeout(authTimer);
            authTimer = undefined;
          }
          handlers.onEstablished();
          return;
        }
        closeSocket();
        finish(new Error('事件流 WebSocket 首帧不是 authOk(协议违规)。'));
        return;
      }
      handlers.onFrame(parsed);
    };

    ws.onerror = () => {
      finish(new Error('事件流 WebSocket 连接错误。'));
    };

    ws.onclose = (event: CloseEvent) => {
      if (closed || endNotified) {
        return;
      }
      const reason = typeof event.reason === 'string' && event.reason ? `：${event.reason}` : '';
      finish(new Error(`事件流 WebSocket 已关闭（代码 ${event.code}）${reason}`));
    };

    return () => {
      closed = true;
      if (authTimer !== undefined) {
        window.clearTimeout(authTimer);
        authTimer = undefined;
      }
      closeSocket();
    };
  }
}
