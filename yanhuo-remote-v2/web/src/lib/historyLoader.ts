import type { ConnectionSettings } from './api';
import { callHostRpc } from './api';
import type { SessionCache } from './idbCache';
import { getSharedSessionCache } from './idbCache';
import type { JournalBlobResult, JournalBeforeResult, JournalEvent, RpcMethod } from './types';
import { JournalBeforeDefaultLimit, JournalBeforeMaxLimit, JournalBlobDefaultChunkBytes, JournalBlobMaxBytes } from './types';

/* ═══════════════════════════════════════════════════════════════════════
 * SA-12:会话历史两阶段加载器(Wave 2)。
 *
 * 进入会话的加载模型:
 *   阶段一(0ms 首屏):openSessionHistory() 只读本地 IndexedDB/内存缓存,
 *     不等待任何网络请求;返回的 snapshot.events 可直接喂给聚合器渲染,
 *     snapshot.lastSeq 作为 realtime/poller 的 sinceSeq 游标增量追平。
 *   阶段二(增量追平):realtime/poller 拿到的每一批事件通过 ingestEvents()
 *     合并 —— 按 seq 去重、升序输出 freshEvents,绝不把乱序/重复事件交给
 *     聚合器;同时后台 best-effort 写回缓存(不阻塞渲染路径)。
 *   向上翻页:loadEarlier() 调 journal.before(beforeSeq 开区间、limit 默认
 *     50/最大 200),返回升序 freshEvents 供 prepend;空页/无前进/重叠页
 *     全部按到底处理,杜绝死循环。
 *   blob 正文:fetchBlobPayload() 调 journal.blob 按 nextOffset 循环拼接
 *     UTF-8 安全片段后 JSON.parse;只在 UI 需要正文时调用。
 *
 * 安全约束:
 *  - 所有读写只走 JSON RPC(callHostRpc 形态),token 只在 Authorization
 *    header,绝不进 URL;不直接访问 relay 内部路径。
 *  - legacy largeBlobPath 是宿主机绝对路径,任何进入时间线的事件一律剥离,
 *    绝不允许路径字段进入 UI。
 *  - hasBlob:true 且 payloadJson 为空的事件是合法的占位元数据,
 *    绝不误当损坏丢弃 —— UI 应渲染"按需加载"按钮并调 fetchBlobPayload。
 * ═══════════════════════════════════════════════════════════════════════ */

/** 与 callHostRpc 完全同形的 RPC 调用签名;注入替身便于测试。 */
export type HistoryRpcCaller = (
  settings: ConnectionSettings,
  hostId: string,
  method: RpcMethod,
  params?: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<unknown>;

export interface HistoryLoaderOptions {
  settings: ConnectionSettings;
  hostId: string;
  sessionId: string;
  /**
   * 缓存实例或其 Promise;缺省用应用级共享单例(getSharedSessionCache)。
   * 测试可注入 new MemorySessionCache() 获得隔离环境。
   */
  cache?: SessionCache | Promise<SessionCache>;
  /** RPC 调用替身;缺省真实 callHostRpc。 */
  rpc?: HistoryRpcCaller;
  /** journal.before 分页大小;缺省 50,硬钳到 [1, 200]。 */
  pageSize?: number;
  /** journal.blob 单次拉取字节数;缺省 256KiB(契约默认)。 */
  blobChunkBytes?: number;
}

/** 会话历史快照。events 永远按 seq 升序、按 seq 去重。 */
export interface HistorySnapshot {
  /** 当前时间线全部事件,按 seq 升序;可直接折叠喂给聚合器。 */
  events: JournalEvent[];
  eventCount: number;
  /** 时间线最旧 seq;空时间线为 0。 */
  oldestSeq: number;
  /**
   * 供 realtime/poller 使用的 sinceSeq 游标:
   * 时间线从 oldestSeq 连续到最新时等于最大 seq(补发零浪费);
   * 若检测到空洞(理论上不会发生:宿主 journal seq 连续),保守回退到
   * 空洞之前最后一个连续 seq,保证补发不跳空 —— 重复事件由 ingest 去重吸收。
   * 空时间线为 0(realtime 从头补发)。
   */
  lastSeq: number;
  /** oldestSeq 之前是否还有更早历史(翻页按钮依据)。 */
  hasMore: boolean;
  /** openSessionHistory 是否确实命中过本地缓存(区别于全量网络追平)。 */
  fromCache: boolean;
}

/** ingestEvents 的返回:交给聚合器的安全批次 + 最新快照。 */
export interface IngestResult {
  /**
   * 本批真正新增(seq 首次出现)的事件,按 seq 升序、无重复 ——
   * 只有它们应该交给聚合器 append。
   */
  freshEvents: JournalEvent[];
  /**
   * seq 已存在、但本次拿到更完整 payload(空→非空)的升级事件;
   * 通常是 blob 占位事件的正文被物化。聚合器已折叠对应条目时 UI 需局部刷新。
   */
  upgradedEvents: JournalEvent[];
  snapshot: HistorySnapshot;
}

/** loadEarlier 单页结果。 */
export interface EarlierPage {
  /** 本页新增(已去重)的事件,按 seq 升序;UI 直接 prepend。 */
  events: JournalEvent[];
  /** 翻页后 oldestSeq 之前是否还有更早历史。 */
  hasMore: boolean;
  /** 翻页后的时间线最旧 seq。 */
  oldestSeq: number;
  /**
   * true 表示已到顶/空页/无前进,UI 必须停止再翻(防死循环);
   * 等价于 hasMore===false,单独保留便于调用方直读。
   */
  exhausted: boolean;
}

/** fetchBlobPayload 的物化结果。 */
export interface BlobPayload {
  /** 带完整 payloadJson 的整条事件(不含任何路径字段),可替换时间线中的占位事件。 */
  event: JournalEvent;
  /** 拼接完成的完整 payload JSON 文本。 */
  payloadJson: string;
  /** JSON.parse 产物(通常是 NormalizedEvent 形状)。 */
  payload: unknown;
  /** 完整 payload 的 UTF-8 字节数(契约权威值,与分页无关)。 */
  sizeBytes: number;
}

/**
 * 事件安全归一化:剥离 legacy largeBlobPath(宿主机绝对路径,绝不许进入 UI),
 * 校验必要字段;形状非法返回 null。payloadJson 缺失/非字符串按空串兜底 ——
 * 空 payload 不等于损坏(可能是 hasBlob 占位),由上层按 hasBlob 语义处理。
 * 返回全新对象,绝不修改入参。
 */
export function sanitizeJournalEvent(event: JournalEvent): JournalEvent | null {
  if (!event || typeof event !== 'object') {
    return null;
  }
  if (!Number.isFinite(event.seq) || event.seq <= 0) {
    return null;
  }
  if (typeof event.sessionId !== 'string' || typeof event.eventType !== 'string') {
    return null;
  }
  const clean: JournalEvent = {
    sessionId: event.sessionId,
    seq: Math.floor(event.seq),
    eventType: event.eventType,
    payloadJson: typeof event.payloadJson === 'string' ? event.payloadJson : '',
    createdAt: Number.isFinite(event.createdAt) ? event.createdAt : 0,
  };
  if (typeof event.turnId === 'string' && event.turnId) {
    clean.turnId = event.turnId;
  }
  if (event.hasBlob === true) {
    clean.hasBlob = true;
  }
  // 刻意不复制 largeBlobPath:宿主机绝对路径绝不允许穿过本层进入 UI。
  return clean;
}

function isBlobResultShape(value: unknown): value is JournalBlobResult {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const item = value as Record<string, unknown>;
  return (
    typeof item.payloadJson === 'string' &&
    typeof item.eventType === 'string' &&
    typeof item.sizeBytes === 'number' &&
    typeof item.offset === 'number' &&
    typeof item.nextOffset === 'number' &&
    typeof item.hasMore === 'boolean'
  );
}

/**
 * 会话历史加载器。每个会话挂载点(ChatView)持有一个实例,卸载时 dispose()。
 *
 * SA-26 接线示例:
 *   const loader = new HistoryLoader({ settings, hostId, sessionId });
 *   const snapshot = await loader.openSessionHistory();  // 0ms 首屏(无网络等待)
 *   aggregator.append(snapshot.events);                   // 首屏渲染缓存尾部
 *   poller/stream 以 snapshot.lastSeq 为 sinceSeq 启动;
 *   每批到达:eventSource.onEvents = (batch) => {
 *     const { freshEvents } = await loader.ingestEvents(batch);
 *     aggregator.append(freshEvents);                     // 绝无乱序/重复
 *   };
 *   翻页按钮:const page = await loader.loadEarlier();    // prepend page.events
 *   blob 正文:const blob = await loader.fetchBlobPayload(seq);
 */
export class HistoryLoader {
  private readonly settings: ConnectionSettings;
  private readonly hostId: string;
  private readonly sessionId: string;
  private readonly rpc: HistoryRpcCaller;
  private readonly pageSize: number;
  private readonly blobChunkBytes: number;
  private readonly cacheInput: SessionCache | Promise<SessionCache> | undefined;

  private cachePromise: Promise<SessionCache> | null = null;
  /** 时间线:seq → 事件。只增不删;同 seq 升级时整体替换为信息更全者。 */
  private readonly timeline = new Map<number, JournalEvent>();
  private oldestSeq = 0;
  private newestSeq = 0;
  private hasMore = true;
  private fromCache = false;
  private opened = false;
  /** 游标缓存:timeline 变更时置脏,下次 snapshot 重算。 */
  private cursorDirty = true;
  private cursorCache = 0;
  /** 后台缓存写串行链:ingest 不阻塞渲染,flush() 可等待全部落盘(测试/退出前)。 */
  private persistChain: Promise<unknown> = Promise.resolve();
  /** loadEarlier 串行链:防止并发翻页交错造成 beforeSeq 错乱。 */
  private earlierChain: Promise<unknown> = Promise.resolve();
  private readonly blobInflight = new Map<number, Promise<BlobPayload>>();
  private readonly abortController = new AbortController();

  constructor(options: HistoryLoaderOptions) {
    this.settings = options.settings;
    this.hostId = options.hostId;
    this.sessionId = options.sessionId;
    this.rpc = options.rpc ?? (callHostRpc as HistoryRpcCaller);
    this.cacheInput = options.cache;
    const rawPageSize = options.pageSize ?? JournalBeforeDefaultLimit;
    this.pageSize = Math.min(JournalBeforeMaxLimit, Math.max(1, Math.floor(rawPageSize)));
    this.blobChunkBytes = options.blobChunkBytes ?? JournalBlobDefaultChunkBytes;
  }

  /**
   * 阶段一:打开会话历史。只读本地缓存、绝不等待网络,因此可以 0ms 首屏。
   * 幂等:重复调用直接返回当前快照。缓存不可用/为空时返回空快照
   * (lastSeq=0,realtime 从头补发),绝不抛异常。
   */
  async openSessionHistory(): Promise<HistorySnapshot> {
    if (this.opened) {
      return this.snapshot();
    }
    this.opened = true;
    try {
      const cache = await this.cache();
      const cached = await cache.readSession(this.hostId, this.sessionId);
      if (cached && cached.events.length > 0) {
        // 缓存写路径已做过归一化,此处再 sanitize 是防御性双保险:
        // 遗留/损坏缓存中的 largeBlobPath 等路径字段绝不许复活进 UI。
        const events: JournalEvent[] = [];
        for (const raw of cached.events) {
          const event = sanitizeJournalEvent(raw);
          if (event && event.sessionId === this.sessionId) {
            events.push(event);
          }
        }
        this.mergeIntoTimeline(events);
        this.fromCache = this.timeline.size > 0;
        // hasEarlier 以缓存元数据为准(已编码裁剪/分页前沿语义);
        // 再用 seq 连续性兜底校正:oldestSeq<=1 之前不可能还有事件。
        this.hasMore = cached.meta.hasEarlier;
      } else {
        this.hasMore = true;
      }
      this.enforceHasMoreInvariant();
    } catch {
      // 缓存是 best-effort 优化层;任何失败退化为空快照 + 全量网络追平。
      this.hasMore = true;
    }
    return this.snapshot();
  }

  /** 当前快照(同步)。events 是新数组,调用方可安全持有/排序语义不变。 */
  snapshot(): HistorySnapshot {
    const events = [...this.timeline.values()].sort((a, b) => a.seq - b.seq);
    return {
      events,
      eventCount: events.length,
      oldestSeq: this.oldestSeq,
      lastSeq: this.computeCursor(),
      hasMore: this.hasMore,
      fromCache: this.fromCache,
    };
  }

  /**
   * 合并一批网络追平/实时事件(journal.since 批次或事件流 journal 帧)。
   * 按 seq 去重、升序输出 freshEvents;后台 best-effort 写回缓存。
   * 只有 freshEvents 应该交给聚合器 —— 重复/乱序事件在本层被吸收。
   * 本方法不因缓存写失败而 reject;RPC 不在本方法内发生。
   */
  ingestEvents(incoming: JournalEvent[]): Promise<IngestResult> {
    const usable: JournalEvent[] = [];
    for (const raw of incoming) {
      const event = sanitizeJournalEvent(raw);
      if (event && event.sessionId === this.sessionId) {
        usable.push(event);
      }
    }
    const merged = this.mergeIntoTimeline(usable);
    this.enforceHasMoreInvariant();
    if (merged.fresh.length > 0 || merged.upgraded.length > 0) {
      this.persistSoon([...merged.fresh, ...merged.upgraded]);
    }
    return Promise.resolve({
      freshEvents: merged.fresh,
      upgradedEvents: merged.upgraded,
      snapshot: this.snapshot(),
    });
  }

  /**
   * 向上翻一页历史。beforeSeq 取当前 oldestSeq(开区间);时间线为空时
   * 缺省 beforeSeq 表示从最新一页开始(契约语义),因此本方法也可用于
   * 不走事件流场景的纯分页加载。内部串行化,并发调用排队执行。
   * RPC 错误会 reject(UI 可提示重试);协议性停滞(空页/重叠/无前进)
   * 不抛错,而是返回 exhausted=true 终止翻页。
   */
  loadEarlier(limit?: number): Promise<EarlierPage> {
    const run = this.earlierChain.then(() => this.doLoadEarlier(limit));
    this.earlierChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * 按需物化 blob 正文:按 nextOffset 循环拼接 UTF-8 安全片段后 JSON.parse。
   * 只在 UI 需要正文时调用;同 seq 并发调用自动去重共享同一 Promise。
   * 契约或数据异常(分页不前进/超过 32MiB 硬上限/JSON 无法解析)会 reject,
   * 错误消息绝不包含路径;UI 应提示重试而不是静默丢弃事件。
   */
  fetchBlobPayload(seq: number): Promise<BlobPayload> {
    const inflight = this.blobInflight.get(seq);
    if (inflight) {
      return inflight;
    }
    const promise = this.doFetchBlobPayload(seq).finally(() => {
      this.blobInflight.delete(seq);
    });
    this.blobInflight.set(seq, promise);
    return promise;
  }

  /** 等待全部后台缓存写完成(测试与卸载前使用)。绝不 reject。 */
  async flush(): Promise<void> {
    try {
      await this.persistChain;
    } catch {
      // persistChain 内部已吞错,此处仅为双保险。
    }
  }

  /** 中止在途 RPC 并释放资源;实例之后不可再用。 */
  dispose(): void {
    this.abortController.abort();
  }

  /* ────────────────────────── 内部实现 ────────────────────────── */

  private cache(): Promise<SessionCache> {
    if (!this.cachePromise) {
      const input = this.cacheInput;
      if (input && typeof (input as Promise<SessionCache>).then === 'function') {
        this.cachePromise = input as Promise<SessionCache>;
      } else if (input) {
        this.cachePromise = Promise.resolve(input as SessionCache);
      } else {
        this.cachePromise = getSharedSessionCache();
      }
    }
    return this.cachePromise;
  }

  /**
   * 时间线合并核心:同 seq 事件内容不可变,唯一差异是正文完整度。
   * fresh = seq 首次出现;upgraded = 已存在但新副本 payload 更全(空→非空)。
   */
  private mergeIntoTimeline(events: JournalEvent[]): { fresh: JournalEvent[]; upgraded: JournalEvent[] } {
    const fresh: JournalEvent[] = [];
    const upgraded: JournalEvent[] = [];
    for (const event of events) {
      const prior = this.timeline.get(event.seq);
      if (!prior) {
        this.timeline.set(event.seq, event);
        fresh.push(event);
      } else if (!prior.payloadJson && event.payloadJson) {
        this.timeline.set(event.seq, event);
        upgraded.push(event);
      }
    }
    if (fresh.length > 0 || upgraded.length > 0) {
      fresh.sort((a, b) => a.seq - b.seq);
      upgraded.sort((a, b) => a.seq - b.seq);
      this.cursorDirty = true;
      let minSeq = Number.POSITIVE_INFINITY;
      let maxSeq = 0;
      for (const event of [...fresh, ...upgraded]) {
        if (event.seq < minSeq) {
          minSeq = event.seq;
        }
        if (event.seq > maxSeq) {
          maxSeq = event.seq;
        }
      }
      if (this.timeline.size > 0) {
        this.oldestSeq = this.oldestSeq === 0 ? minSeq : Math.min(this.oldestSeq, minSeq);
        this.newestSeq = Math.max(this.newestSeq, maxSeq);
      }
    }
    return { fresh, upgraded };
  }

  /**
   * sinceSeq 游标计算:正常情况(oldestSeq→newestSeq 连续)等于 newestSeq,补发零浪费;
   * 检测到空洞时从 oldestSeq 起扫描第一个缺失 seq,回退到它前一个 ——
   * 保证补发不跳空,重复事件由 ingest 去重吸收。结果缓存,仅在时间线变更时重算。
   */
  private computeCursor(): number {
    if (!this.cursorDirty) {
      return this.cursorCache;
    }
    this.cursorDirty = false;
    if (this.timeline.size === 0) {
      this.cursorCache = 0;
      return this.cursorCache;
    }
    const expected = this.newestSeq - this.oldestSeq + 1;
    if (this.timeline.size === expected) {
      this.cursorCache = this.newestSeq;
      return this.cursorCache;
    }
    for (let seq = this.oldestSeq; seq <= this.newestSeq; seq += 1) {
      if (!this.timeline.has(seq)) {
        this.cursorCache = Math.max(0, seq - 1);
        return this.cursorCache;
      }
    }
    this.cursorCache = this.newestSeq;
    return this.cursorCache;
  }

  /** seq 连续性不变量:oldestSeq<=1 之前不可能还有事件。 */
  private enforceHasMoreInvariant(): void {
    if (this.timeline.size === 0) {
      return;
    }
    if (this.oldestSeq <= 1) {
      this.hasMore = false;
    }
  }

  /** 后台 best-effort 缓存写:串行链追加,任何失败静默吸收,绝不阻塞渲染。 */
  private persistSoon(events: JournalEvent[], opts?: { hasEarlier?: boolean }): void {
    if (events.length === 0) {
      return;
    }
    this.persistChain = this.persistChain.then(async () => {
      try {
        const cache = await this.cache();
        await cache.upsertEvents(this.hostId, this.sessionId, events, opts);
      } catch {
        // 缓存写失败不影响主流程;下一批事件会再次尝试。
      }
    });
  }

  private async doLoadEarlier(limit?: number): Promise<EarlierPage> {
    if (this.abortController.signal.aborted) {
      return { events: [], hasMore: this.hasMore, oldestSeq: this.oldestSeq, exhausted: true };
    }
    if (!this.hasMore && this.timeline.size > 0) {
      return { events: [], hasMore: false, oldestSeq: this.oldestSeq, exhausted: true };
    }
    const previousOldest = this.oldestSeq;
    const beforeSeq = previousOldest > 0 ? previousOldest : undefined;
    const clamped = Math.min(JournalBeforeMaxLimit, Math.max(1, Math.floor(limit ?? this.pageSize)));
    const params: Record<string, unknown> = { sessionId: this.sessionId, limit: clamped };
    if (beforeSeq !== undefined) {
      params.beforeSeq = beforeSeq;
    }
    const result = (await this.rpc(this.settings, this.hostId, 'journal.before', params, this.abortController.signal)) as JournalBeforeResult;
    const rawEvents = result && typeof result === 'object' && Array.isArray(result.events) ? result.events : [];
    // 过滤:本会话、形状合法、严格落在开区间 seq<beforeSeq(防御宿主实现瑕疵)。
    const usable: JournalEvent[] = [];
    for (const raw of rawEvents) {
      const event = sanitizeJournalEvent(raw);
      if (!event || event.sessionId !== this.sessionId) {
        continue;
      }
      if (beforeSeq !== undefined && event.seq >= beforeSeq) {
        continue;
      }
      usable.push(event);
    }
    usable.sort((a, b) => a.seq - b.seq);

    // 空页防死循环:契约禁止 events=[] 且 hasMore=true 的停滞页;防御性按到底处理。
    if (usable.length === 0) {
      this.hasMore = false;
      return { events: [], hasMore: false, oldestSeq: this.oldestSeq, exhausted: true };
    }

    const merged = this.mergeIntoTimeline(usable);
    // 无前进防死循环:页非空但 oldestSeq 没变小(全部重叠/异常页),同样到底。
    const progressed = previousOldest === 0 ? this.oldestSeq > 0 : this.oldestSeq < previousOldest;
    this.hasMore = result.hasMore === true && progressed;
    this.enforceHasMoreInvariant();

    const persistable = [...merged.fresh, ...merged.upgraded];
    if (persistable.length > 0) {
      this.persistSoon(persistable, { hasEarlier: this.hasMore });
    }
    return {
      events: merged.fresh,
      hasMore: this.hasMore,
      oldestSeq: this.oldestSeq,
      exhausted: !this.hasMore,
    };
  }

  private async doFetchBlobPayload(seq: number): Promise<BlobPayload> {
    if (!Number.isFinite(seq) || seq <= 0) {
      throw new Error(`无效的 blob seq:${String(seq)}`);
    }
    const parts: string[] = [];
    let offset = 0;
    let sizeBytes = 0;
    let eventType = '';
    let createdAt = 0;
    let turnId: string | undefined;
    let hasBlob = false;
    let iterations = 0;
    const maxIterations = Math.ceil(JournalBlobMaxBytes / 1024) + 8;

    for (;;) {
      iterations += 1;
      if (iterations > maxIterations) {
        throw new Error('journal.blob 分页次数异常,已中止(防死循环)。');
      }
      const chunk = (await this.rpc(
        this.settings,
        this.hostId,
        'journal.blob',
        { sessionId: this.sessionId, seq, offset, limit: this.blobChunkBytes },
        this.abortController.signal,
      )) as JournalBlobResult;
      if (!isBlobResultShape(chunk)) {
        throw new Error('journal.blob 返回格式不正确。');
      }
      if (iterations === 1) {
        sizeBytes = chunk.sizeBytes;
        if (sizeBytes > JournalBlobMaxBytes) {
          throw new Error('blob 超过 32MiB 物化硬上限,无法在手机上安全展开。');
        }
        eventType = chunk.eventType;
        createdAt = Number.isFinite(chunk.createdAt) ? chunk.createdAt : 0;
        turnId = typeof chunk.turnId === 'string' && chunk.turnId ? chunk.turnId : undefined;
        hasBlob = chunk.hasBlob === true;
      }
      if (chunk.offset !== offset) {
        throw new Error('journal.blob 返回的 offset 与请求不一致,无法安全拼接。');
      }
      parts.push(chunk.payloadJson);
      if (!chunk.hasMore) {
        break;
      }
      // 分页必须严格前进(契约:host 保证;此处防御)。
      if (!Number.isFinite(chunk.nextOffset) || chunk.nextOffset <= offset) {
        throw new Error('journal.blob 分页没有前进,已中止(防死循环)。');
      }
      if (chunk.nextOffset > sizeBytes) {
        throw new Error('journal.blob nextOffset 越过 sizeBytes,数据异常。');
      }
      offset = chunk.nextOffset;
    }

    const payloadJson = parts.join('');
    let payload: unknown;
    try {
      payload = JSON.parse(payloadJson) as unknown;
    } catch {
      throw new Error('blob 正文拼接后不是合法 JSON,可能已损坏。');
    }
    const event: JournalEvent = {
      sessionId: this.sessionId,
      seq,
      eventType: eventType || 'unknown_update',
      payloadJson,
      createdAt,
    };
    if (turnId) {
      event.turnId = turnId;
    }
    if (hasBlob) {
      event.hasBlob = true;
    }
    // 时间线原位升级(占位事件 → 完整事件);不写缓存 —— 缓存刻意只存元数据。
    this.mergeIntoTimeline([event]);
    return { event, payloadJson, payload, sizeBytes };
  }
}

/**
 * 便捷工厂:与直接 new HistoryLoader 等价,供习惯函数式 API 的调用方使用。
 */
export function createHistoryLoader(options: HistoryLoaderOptions): HistoryLoader {
  return new HistoryLoader(options);
}
