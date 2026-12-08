import type { ConnectionSettings } from './api';
import { callHostRpc } from './api';
import type { JournalEvent } from './types';
import { isJournalEventArray } from './types';
import { loadCursor, saveCursor } from './storage';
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
  readonly kind: 'journal' | 'mock';
  start(): void;
  stop(): void;
}

const ACTIVE_DELAY_MS = 1_000;
const IDLE_DELAY_MS = 2_000;
const HIDDEN_DELAY_MS = 10_000;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
const POLL_LIMIT = 200;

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

  constructor(opts: { settings: ConnectionSettings; hostId: string; sessionId: string; callbacks: ChatSourceCallbacks }) {
    this.settings = opts.settings;
    this.hostId = opts.hostId;
    this.sessionId = opts.sessionId;
    this.callbacks = opts.callbacks;
    this.sinceSeq = loadCursor(opts.hostId, opts.sessionId);
  }

  start(): void {
    if (!this.stopped) {
      return;
    }
    this.stopped = false;
    this.backoffStep = 0;
    this.callbacks.onStatus?.('running');
    this.scheduleNext(0);
  }

  stop(): void {
    this.stopped = true;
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
      const result = await callHostRpc(this.settings, this.hostId, 'journal.since', {
        sessionId: this.sessionId,
        sinceSeq: this.sinceSeq,
        limit: POLL_LIMIT,
      });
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
      if (batch.length > 0) {
        this.sinceSeq = batch[batch.length - 1].seq;
        saveCursor(this.hostId, this.sessionId, this.sinceSeq);
        this.callbacks.onEvents(batch);
      }
      const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
      const delay = hidden ? HIDDEN_DELAY_MS : batch.length > 0 ? ACTIVE_DELAY_MS : IDLE_DELAY_MS;
      this.scheduleNext(delay);
    } catch (error) {
      if (this.stopped) {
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
      this.runScript(approvalScript(text));
    } else if (/报错|失败/.test(text)) {
      this.runScript(failureScript(text));
    } else {
      this.runScript(promptScript(text));
    }
  }

  /** 审批响应:继续审批分支剧本。 */
  resolveApproval(requestId: string, optionId: string): void {
    if (this.stopped) {
      return;
    }
    this.runScript(approvalContinueScript(requestId, optionId));
  }

  /** 审批撤回(模拟 $/cancel_request)。 */
  cancelRequest(requestId: string): void {
    if (this.stopped) {
      return;
    }
    this.emitNow({
      eventType: 'server_request_cancelled',
      payload: { kind: 'server_request_cancelled', sessionId: this.sessionId, cancelledRequestId: requestId },
    });
  }

  /** 模式切换(设置 sheet / 快捷条)。 */
  setMode(modeId: string): void {
    if (this.stopped) {
      return;
    }
    this.runScript(modeScript(modeId));
  }

  /** 配置项切换(聚合层合并进既有 option)。 */
  setConfig(optionId: string, valueId: string): void {
    if (this.stopped) {
      return;
    }
    this.runScript(configScript(optionId, valueId));
  }

  /** 停止当前 turn;有 pending 审批时一并撤回。 */
  cancelTurn(pendingRequestId: string | null): void {
    if (this.stopped) {
      return;
    }
    this.runScript(cancelTurnScript(pendingRequestId));
  }

  private runScript(steps: ScriptedStep[]): void {
    let elapsed = 0;
    for (const step of steps) {
      elapsed += step.delayMs;
      const timer = window.setTimeout(() => {
        this.emitNow(step);
      }, elapsed);
      this.timers.push(timer);
    }
  }

  private emitNow(step: { eventType: string; payload: unknown }): void {
    if (this.stopped) {
      return;
    }
    this.seq += 1;
    const entry: JournalEvent = {
      sessionId: this.sessionId,
      seq: this.seq,
      eventType: step.eventType,
      payloadJson: JSON.stringify(step.payload),
      createdAt: Date.now(),
    };
    this.callbacks.onEvents([entry]);
  }
}
