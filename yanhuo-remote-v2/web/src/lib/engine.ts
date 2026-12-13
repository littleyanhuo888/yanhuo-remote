import type { ConnectionSettings } from './api';
import { callHostRpc } from './api';
import type { JournalEvent } from './types';
import { isJournalEventArray } from './types';
import { saveCursor } from './storage';
import { approvalContinueScript, approvalScript, cancelTurnScript, configScript, failureScript, modeScript, openingScript, promptScript, type ScriptedStep } from './mockScript';

/**
 * 事件源状态:
 *  - running:轮询/回放正常进行
 *  - backoff :连续失败退避中(设计 §6.3-2:断网退避,恢复后从 lastSeq 续传)
 *  - stopped :已停止
 */
export type SourceStatus = 'running' | 'backoff' | 'stopped';

export interface ChatSourceCallbacks {
  onEvents: (events: JournalEvent[]) => void;
  onStatus?: (status: SourceStatus, error?: string) => void;
}

export interface ChatEventSource {
  /** realtime:M1.5 事件流推送源(SSE/WSS),断线自动降级 journal 轮询(realtime.ts)。 */
  readonly kind: 'journal' | 'mock' | 'realtime';
  start(): void;
  stop(): void;
}

const ACTIVE_DELAY_MS = 1_000;
const IDLE_DELAY_MS = 2_000;
const HIDDEN_DELAY_MS = 10_000;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
const POLL_LIMIT = 200;
/** Mock 批发射窗口:对齐 JournalPoller 活跃轮询间隔,让 mock 的节奏贴近真实轮询(设计 §6.3-2)。 */
const MOCK_BATCH_WINDOW_MS = ACTIVE_DELAY_MS;

/**
 * journal.since 轮询引擎(M1 设计 §6.3-2)。
 * 自适应间隔:活跃(有新事件)1s / 空闲 2s / 页面隐藏 10s;
 * 失败指数退避 1s→30s,成功即复位;游标持久化到 localStorage,
 * 断网重连后从 lastSeq 续传。
 */
export class JournalPoller implements ChatEventSource {
  readonly kind = 'journal' as const;

  private readonly settings: ConnectionSettings;
  private readonly hostId: string;
  private readonly sessionId: string;
  private readonly callbacks: ChatSourceCallbacks;

  private sinceSeq: number;
  private stopped = true;
  private timer: number | undefined;
  private backoffStep = 0;
  private abortController: AbortController | undefined;
  private polling = false;
  private pollAgainAfterCurrent = false;
  private readonly wake = () => {
    if (this.stopped) {
      return;
    }
    this.backoffStep = 0;
    if (this.timer !== undefined) {
      window.clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.polling) {
      // Do not abort a healthy in-flight request just because the page woke:
      // that synthetic cancellation would otherwise be indistinguishable from a
      // network failure and send the poller into backoff. Mark it instead and
      // start the fresh catch-up iteration as soon as this one settles.
      this.pollAgainAfterCurrent = true;
      return;
    }
    void this.poll();
  };
  private readonly visibilityWake = () => {
    if (document.visibilityState === 'visible') {
      this.wake();
    }
  };

  constructor(opts: { settings: ConnectionSettings; hostId: string; sessionId: string; callbacks: ChatSourceCallbacks; initialSinceSeq?: number }) {
    this.settings = opts.settings;
    this.hostId = opts.hostId;
    this.sessionId = opts.sessionId;
    this.callbacks = opts.callbacks;
    // A new poller pairs with a freshly reset aggregator, so replay from zero;
    // this instance's in-memory cursor is what reconnects continue from.
    // RealtimeEventSource 的轮询兜底是个例外:它把已送达游标经 initialSinceSeq
    // 传入,避免降级时全量重放;显式缺省/非正数行为与旧版完全一致(从 0 重放)。
    const initial = opts.initialSinceSeq;
    this.sinceSeq = typeof initial === 'number' && Number.isFinite(initial) && initial > 0 ? Math.floor(initial) : 0;
  }

  start(): void {
    if (!this.stopped) {
      return;
    }
    this.stopped = false;
    this.backoffStep = 0;
    this.callbacks.onStatus?.('running');
    document.addEventListener('visibilitychange', this.visibilityWake);
    window.addEventListener('online', this.wake);
    this.scheduleNext(0);
  }

  stop(): void {
    this.stopped = true;
    document.removeEventListener('visibilitychange', this.visibilityWake);
    window.removeEventListener('online', this.wake);
    this.abortController?.abort();
    if (this.timer !== undefined) {
      window.clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.callbacks.onStatus?.('stopped');
  }

  private scheduleNext(delayMs: number): void {
    if (this.stopped) {
      return;
    }
    this.timer = window.setTimeout(() => {
      void this.poll();
    }, delayMs);
  }

  private async poll(): Promise<void> {
    if (this.stopped) {
      return;
    }
    try {
      this.polling = true;
      this.abortController = new AbortController();
      const result = await callHostRpc(this.settings, this.hostId, 'journal.since', {
        sessionId: this.sessionId,
        sinceSeq: this.sinceSeq,
        limit: POLL_LIMIT,
      }, this.abortController.signal);
      if (!isJournalEventArray(result)) {
        throw new Error('journal.since 返回格式不正确:预期为数组。');
      }
      const batch = result
        .filter((event) => event.sessionId === this.sessionId && event.seq > this.sinceSeq)
        .sort((a, b) => a.seq - b.seq);
      this.backoffStep = 0;
      if (this.callbacks.onStatus && this.stopped === false) {
        this.callbacks.onStatus('running');
      }
      if (this.stopped) {
        return;
      }
      if (batch.length > 0) {
        this.sinceSeq = batch[batch.length - 1].seq;
        saveCursor(this.hostId, this.sessionId, this.sinceSeq);
        this.callbacks.onEvents(batch);
      }
      const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
      const catchingUp = batch.length >= POLL_LIMIT;
      const immediate = this.pollAgainAfterCurrent;
      this.pollAgainAfterCurrent = false;
      const delay = immediate || catchingUp ? 0 : hidden ? HIDDEN_DELAY_MS : batch.length > 0 ? ACTIVE_DELAY_MS : IDLE_DELAY_MS;
      this.scheduleNext(delay);
      this.polling = false;
    } catch (error) {
      this.polling = false;
      if (this.stopped) {
        return;
      }
      if (this.pollAgainAfterCurrent) {
        // A foreground/online wake happened while this request was in flight.
        // Even if that request failed on its own, the wake is an explicit hint
        // that connectivity is expected back, so retry now rather than entering
        // a visible backoff state because of a stale in-flight failure.
        this.pollAgainAfterCurrent = false;
        this.backoffStep = 0;
        this.callbacks.onStatus?.('running');
        this.scheduleNext(0);
        return;
      }
      this.backoffStep = Math.min(this.backoffStep + 1, 5);
      const delay = Math.min(BACKOFF_BASE_MS * 2 ** this.backoffStep, BACKOFF_MAX_MS);
      this.callbacks.onStatus?.('backoff', error instanceof Error ? error.message : String(error));
      this.scheduleNext(delay);
    }
  }
}

/**
 * 开发用 mock 事件源:M1-a 后端未就绪时驱动完整 UI。
 * 脚本节奏镜像 demo 的剧本(§"演示控制台"),事件仍走 JournalEvent 线格式,
 * 视图层与真实源完全一致。App 在 mock 模式下把 composer/审批回调转接进来。
 */
export class MockEventSource implements ChatEventSource {
  readonly kind = 'mock' as const;

  private readonly sessionId: string;
  private readonly callbacks: ChatSourceCallbacks;

  private stopped = true;
  private seq = 0;
  private timers: number[] = [];
  /** P2-3:当前 pending 审批对应的工具行 id —— 审批后续剧本必须更新同一行。 */
  private pendingApprovalToolCallId: string | null = null;

  constructor(opts: { sessionId: string; callbacks: ChatSourceCallbacks }) {
    this.sessionId = opts.sessionId;
    this.callbacks = opts.callbacks;
  }

  start(): void {
    if (!this.stopped) {
      return;
    }
    this.stopped = false;
    this.callbacks.onStatus?.('running');
    this.runScript(openingScript());
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.timers) {
      window.clearTimeout(timer);
    }
    this.timers = [];
    this.callbacks.onStatus?.('stopped');
  }

  /** 用户发送 prompt:按关键词分流剧本(镜像 demo 关键词)。 */
  sendPrompt(text: string): void {
    if (this.stopped) {
      return;
    }
    if (/删|危险|测试/.test(text)) {
      // P2-3:审批剧本的工具 id 由事件源持有,审批后续剧本更新同一行。
      const toolCallId = `tool-${Date.now()}`;
      this.pendingApprovalToolCallId = toolCallId;
      this.runScript(approvalScript(text, toolCallId));
    } else if (/报错|失败/.test(text)) {
      this.runScript(failureScript(text));
    } else {
      this.runScript(promptScript(text));
    }
  }

  /** 审批响应:继续审批分支剧本(沿用待审工具行的 id)。 */
  resolveApproval(requestId: string, optionId: string): void {
    if (this.stopped) {
      return;
    }
    const toolCallId = this.pendingApprovalToolCallId ?? `tool-${Date.now()}`;
    this.pendingApprovalToolCallId = null;
    this.runScript(approvalContinueScript(requestId, optionId, toolCallId));
  }

  /** 审批撤回(模拟 $/cancel_request):立即单条发射。 */
  cancelRequest(requestId: string): void {
    if (this.stopped) {
      return;
    }
    this.emitBatch([
      {
        eventType: 'server_request_cancelled',
        payload: { kind: 'server_request_cancelled', sessionId: this.sessionId, cancelledRequestId: requestId },
      },
    ]);
  }

  /** 模式切换(设置 sheet / 快捷条):控制类回执,绕过批窗口立即发射(P1-2)。 */
  setMode(modeId: string): void {
    if (this.stopped) {
      return;
    }
    this.runControlScript(modeScript(modeId));
  }

  /** 配置项切换(聚合层合并进既有 option):控制类回执,绕过批窗口立即发射(P1-2)。 */
  setConfig(optionId: string, valueId: string): void {
    if (this.stopped) {
      return;
    }
    this.runControlScript(configScript(optionId, valueId));
  }

  /** 停止当前 turn;有 pending 审批时一并撤回。 */
  cancelTurn(pendingRequestId: string | null): void {
    if (this.stopped) {
      return;
    }
    this.runScript(cancelTurnScript(pendingRequestId));
  }

  /**
   * 按批发射(替代旧版逐条 setTimeout × 逐条 onEvents):
   * 把剧本时间轴按 ~1s 固定窗口(对齐真实轮询的活跃间隔)切分,
   * 同一窗口内的步骤合并为一次 onEvents 批,在窗口末端一次发出 ——
   * 贴近真实 journal.since 轮询的批节奏;窗口切分保持剧本的相对时序与事件顺序。
   * 控制类回执(setMode/setConfig)不走这里:见 runControlScript(P1-2)。
   */
  private runScript(steps: ScriptedStep[]): void {
    if (steps.length === 0) {
      return;
    }
    let elapsed = 0;
    const timeline = steps.map((step) => {
      elapsed += step.delayMs;
      return { atMs: elapsed, step };
    });
    let windowEnd = MOCK_BATCH_WINDOW_MS;
    let index = 0;
    while (index < timeline.length) {
      const batch: ScriptedStep[] = [];
      while (index < timeline.length && timeline[index].atMs <= windowEnd) {
        batch.push(timeline[index].step);
        index += 1;
      }
      const emitAt = windowEnd;
      const timer = window.setTimeout(() => {
        this.emitBatch(batch);
      }, emitAt);
      this.timers.push(timer);
      windowEnd += MOCK_BATCH_WINDOW_MS;
    }
  }

  /**
   * 控制类回执专用通道(P1-2):setMode/setConfig 的回执绕过批窗口,
   * 按剧本自身延迟(~140ms,落在 120-150ms 体感阈值内)逐条立即发射,
   * 设置 sheet 的模式/配置高亮不再等 ~1s 批窗口,消除"点了没反应"的卡死感;
   * 流式内容仍走 runScript 的批窗口,ChatAggregator 的批次语义不变
   * (控制批与内容批只是不同时点到达的 onEvents 批,seq 单调递增、批内有序)。
   */
  private runControlScript(steps: ScriptedStep[]): void {
    if (steps.length === 0) {
      return;
    }
    let elapsed = 0;
    for (const step of steps) {
      elapsed += step.delayMs;
      const emitAt = elapsed;
      const entry = { eventType: step.eventType, payload: step.payload };
      const timer = window.setTimeout(() => {
        this.emitBatch([entry]);
      }, emitAt);
      this.timers.push(timer);
    }
  }

  /** 把一批剧本步骤作为单次 onEvents 批发出(seq 按剧本顺序递增)。 */
  private emitBatch(batch: { eventType: string; payload: unknown }[]): void {
    if (this.stopped || batch.length === 0) {
      return;
    }
    const entries: JournalEvent[] = batch.map((step) => {
      this.seq += 1;
      return {
        sessionId: this.sessionId,
        seq: this.seq,
        eventType: step.eventType,
        payloadJson: JSON.stringify(step.payload),
        createdAt: Date.now(),
      };
    });
    this.callbacks.onEvents(entries);
  }
}
