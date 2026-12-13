import type { JournalEvent } from './types';

/* ═══════════════════════════════════════════════════════════════════════
 * SA-12:IndexedDB 本地事件缓存(Wave 2)。
 *
 * 设计目标(手机 WebView 场景):
 *  - 进入会话 0ms 首屏:先渲染本地缓存的尾部事件,再按 lastSeq 增量追平;
 *  - 有界存储:最多缓存 50 个 host+session 维度会话;每个会话最多
 *    SESSION_EVENTS_SOFT_CAP 条事件且不超过 SESSION_BYTES_SOFT_CAP 字节,
 *    超界时丢弃最旧事件、保留尾部较新事件;
 *  - 大 blob 占位事件只缓存元数据(hasBlob 标记 + seq/类型/时间戳),
 *    绝不主动缓存 blob 正文;正文永远按需走 journal.blob 重新拉取
 *    (契约保证任意 seq 都可通过 journal.blob 物化,包括 legacy 超大 inline 行),
 *    因此把超大 inline payload 剥离并标记 hasBlob=true 是语义安全的;
 *  - 隐私模式 / IndexedDB 不可用 / 配额失败自动降级为内存 Map,
 *    接口完全一致;所有方法返回 Promise 且绝不抛出未处理异常 ——
 *    缓存是 best-effort 优化层,任何失败都不能破坏聊天主流程。
 *
 * 存储形状(DB 版本 1,升级时按 oldVersion 逐级迁移):
 *  - object store "sessions":键 sessionKey,存小型元数据(无事件正文);
 *    prune/clearAll 只需读它,避免反序列化全部事件正文;
 *  - object store "events":键 sessionKey,单记录存该会话事件数组
 *    (按 seq 升序、去重、已剥离 blob 正文、已按上界裁剪)。
 *   sessionKey = JSON.stringify([hostId, sessionId]),对任意 id 字符无碰撞。
 * ═══════════════════════════════════════════════════════════════════════ */

export const CACHE_DB_NAME = 'yanhuo-remote-v2-cache';
export const CACHE_DB_VERSION = 1;
/** host+session 维度会话缓存条数上限(LRU,按 updatedAt 裁)。 */
export const SESSION_CACHE_LIMIT = 50;
/** 单会话缓存事件条数上界(保留尾部较新事件)。 */
export const SESSION_EVENTS_SOFT_CAP = 500;
/** 单会话缓存字节上界(约 3MiB,位于设计建议的 2-4MiB 区间)。 */
export const SESSION_BYTES_SOFT_CAP = 3 * 1024 * 1024;
/**
 * inline payloadJson 可入缓存的最大字符数。更大的 legacy inline 行剥离正文并
 * 标记 hasBlob=true —— journal.blob 契约允许任意 seq 重新物化完整 payload。
 */
export const INLINE_PAYLOAD_CACHE_MAX_CHARS = 32 * 1024;

const STORE_META = 'sessions';
const STORE_EVENTS = 'events';
/** IndexedDB open 超时(例如其他标签页持旧版本连接长时间阻塞)后降级内存。 */
const OPEN_TIMEOUT_MS = 4_000;

/** 会话缓存元数据(写入 "sessions" store 的记录形状,也是对外只读视图)。 */
export interface SessionCacheMeta {
  hostId: string;
  sessionId: string;
  /** 缓存内最新(最大)seq;空缓存为 0。 */
  lastSeq: number;
  /** 缓存内最旧(最小)seq;空缓存为 0。 */
  oldestSeq: number;
  /**
   * best-effort 分页前沿:oldestSeq 之前宿主侧是否(大概率)还有更早事件。
   * 缓存裁剪丢弃最旧事件后恒为 true;oldestSeq<=1 时恒为 false;
   * 其余情况以最近一次 journal.before 回报为准,缺省按 seq 连续性推断 oldestSeq>1。
   */
  hasEarlier: boolean;
  eventCount: number;
  /** 事件记录字节数的近似估计(UTF-16 ×2 + 结构开销),用于裁剪记账。 */
  bytesEstimate: number;
  /** 最近一次写入/读取触碰时间(Unix 毫秒),LRU 裁剪依据。 */
  updatedAt: number;
}

/** 单个会话的完整缓存快照。events 永远按 seq 升序。 */
export interface SessionCacheSnapshot {
  meta: SessionCacheMeta;
  events: JournalEvent[];
}

/**
 * 会话缓存统一接口。所有方法绝不 reject 未处理异常:
 * 读失败返回 null,写失败静默降级(返回 null),实现内部自有日志。
 */
export interface SessionCache {
  /** 实际后端;IndexedDB 操作失败后会从 'indexeddb' 降级为内存代理。 */
  readonly backend: 'indexeddb' | 'memory';
  /** 读取单会话元数据(不含事件正文);不存在或失败返回 null。 */
  readMeta(hostId: string, sessionId: string): Promise<SessionCacheMeta | null>;
  /**
   * 读取单会话完整快照(事件按 seq 升序);不存在或失败返回 null。
   * 命中会 best-effort 触碰 updatedAt(LRU 语义:正在查看的会话不该被裁掉)。
   */
  readSession(hostId: string, sessionId: string): Promise<SessionCacheSnapshot | null>;
  /**
   * 合并写入一批事件(追加新事件或 prepend 更早页共用此入口):
   * 按 seq 去重,同 seq 优先保留 payloadJson 非空者;写入前剥离 blob 正文与
   * oversized inline payload;写后强制条数/字节上界(丢弃最旧)。
   * opts.hasEarlier 仅在调用方刚完成 journal.before 分页、确知分页前沿时传入。
   * 返回写入后的元数据;失败返回 null。
   */
  upsertEvents(hostId: string, sessionId: string, events: JournalEvent[], opts?: { hasEarlier?: boolean }): Promise<SessionCacheMeta | null>;
  /** 删除单会话缓存(元数据 + 事件)。 */
  clearSession(hostId: string, sessionId: string): Promise<void>;
  /** 清空全部会话缓存。 */
  clearAll(): Promise<void>;
  /** 按 updatedAt LRU 裁剪到 maxSessions 条(默认 SESSION_CACHE_LIMIT)。 */
  prune(maxSessions?: number): Promise<void>;
  /** 关闭底层连接(内存实现为 no-op);之后实例不可再用。 */
  close(): void;
}

/** host+session 维度的存储键:JSON 数组编码,任意 id 字符均无碰撞。 */
export function sessionCacheKey(hostId: string, sessionId: string): string {
  return JSON.stringify([hostId, sessionId]);
}

/** 事件字节数近似估计(UTF-16 每字符 2 字节 + 结构开销常量)。 */
export function estimateEventBytes(event: JournalEvent): number {
  return (
    96 +
    event.sessionId.length * 2 +
    event.eventType.length * 2 +
    event.payloadJson.length * 2 +
    (event.turnId ? event.turnId.length * 2 : 0)
  );
}

/**
 * 事件缓存写入归一化:
 *  - 形状非法(缺 seq/sessionId/eventType)返回 null;
 *  - 剥离 legacy largeBlobPath(宿主机绝对路径,绝不许进入缓存/UI);
 *  - hasBlob=true 或 payloadJson 超过 INLINE_PAYLOAD_CACHE_MAX_CHARS 的事件
 *    剥离正文并统一标记 hasBlob=true(正文按需走 journal.blob 物化,契约保证可取回)。
 * 返回全新对象,绝不修改入参。
 */
export function normalizeEventForCache(event: JournalEvent): JournalEvent | null {
  if (!event || typeof event !== 'object') {
    return null;
  }
  if (!Number.isFinite(event.seq) || event.seq <= 0) {
    return null;
  }
  if (typeof event.sessionId !== 'string' || typeof event.eventType !== 'string') {
    return null;
  }
  const payloadJson = typeof event.payloadJson === 'string' ? event.payloadJson : '';
  const stripBody = event.hasBlob === true || payloadJson.length > INLINE_PAYLOAD_CACHE_MAX_CHARS;
  const clean: JournalEvent = {
    sessionId: event.sessionId,
    seq: Math.floor(event.seq),
    eventType: event.eventType,
    payloadJson: stripBody ? '' : payloadJson,
    createdAt: Number.isFinite(event.createdAt) ? event.createdAt : 0,
  };
  if (typeof event.turnId === 'string' && event.turnId) {
    clean.turnId = event.turnId;
  }
  if (stripBody) {
    clean.hasBlob = true;
  }
  return clean;
}

export interface MergeCacheResult {
  events: JournalEvent[];
  bytesEstimate: number;
  /** 本次合并是否触发了上界裁剪(裁剪意味着被丢弃的更旧事件存在过)。 */
  trimmed: boolean;
}

/** 防御性过滤:只保留属于目标会话的事件,防止调用方 bug 串会话污染缓存。 */
function filterSessionEvents(events: JournalEvent[], sessionId: string): JournalEvent[] {
  return events.filter((event) => event && typeof event === 'object' && event.sessionId === sessionId);
}

/**
 * 缓存合并纯函数(IndexedDB 与内存实现共用,保证两后端语义完全一致):
 * 按 seq 去重(优先保留 payloadJson 非空者)、升序、强制条数/字节上界(弃最旧)。
 * incoming 会先经过 normalizeEventForCache;existing 假定已是归一化数据。
 */
export function mergeCacheEvents(existing: JournalEvent[], incoming: JournalEvent[]): MergeCacheResult {
  const bySeq = new Map<number, JournalEvent>();
  for (const event of existing) {
    if (event && Number.isFinite(event.seq)) {
      bySeq.set(event.seq, event);
    }
  }
  for (const raw of incoming) {
    const event = normalizeEventForCache(raw);
    if (!event) {
      continue;
    }
    const prior = bySeq.get(event.seq);
    // 同 seq 事件内容不可变;唯一差异是正文是否被剥离 —— 保留信息更全者。
    if (!prior || (!prior.payloadJson && event.payloadJson)) {
      bySeq.set(event.seq, event);
    }
  }
  let events = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  let trimmed = false;
  if (events.length > SESSION_EVENTS_SOFT_CAP) {
    events = events.slice(events.length - SESSION_EVENTS_SOFT_CAP);
    trimmed = true;
  }
  let bytesEstimate = 0;
  for (const event of events) {
    bytesEstimate += estimateEventBytes(event);
  }
  if (bytesEstimate > SESSION_BYTES_SOFT_CAP) {
    let drop = 0;
    while (drop < events.length && bytesEstimate > SESSION_BYTES_SOFT_CAP) {
      bytesEstimate -= estimateEventBytes(events[drop]);
      drop += 1;
    }
    if (drop > 0) {
      events = events.slice(drop);
      trimmed = true;
    }
  }
  return { events, bytesEstimate, trimmed };
}

/**
 * 由合并结果推导元数据。hasEarlier 优先级:
 *   裁剪发生过 → true(被丢弃的更旧事件确实存在);
 *   oldestSeq<=1 → false(seq 从 1 开始连续,之前不可能有事件);
 *   调用方显式指定(journal.before 分页权威)→ 采用;
 *   沿用旧元数据 → 采用;
 *   缺省按 seq 连续性推断 oldestSeq>1。
 */
export function deriveMeta(
  hostId: string,
  sessionId: string,
  merged: MergeCacheResult,
  previous: SessionCacheMeta | null,
  hasEarlierHint: boolean | undefined,
  now: number,
): SessionCacheMeta {
  const events = merged.events;
  const oldestSeq = events.length > 0 ? events[0].seq : 0;
  const lastSeq = events.length > 0 ? events[events.length - 1].seq : 0;
  let hasEarlier: boolean;
  if (merged.trimmed) {
    hasEarlier = true;
  } else if (oldestSeq > 0 && oldestSeq <= 1) {
    hasEarlier = false;
  } else if (hasEarlierHint !== undefined) {
    hasEarlier = hasEarlierHint;
  } else if (previous) {
    hasEarlier = previous.hasEarlier;
  } else {
    hasEarlier = oldestSeq > 1;
  }
  if (events.length === 0) {
    hasEarlier = false;
  }
  return {
    hostId,
    sessionId,
    lastSeq,
    oldestSeq,
    hasEarlier,
    eventCount: events.length,
    bytesEstimate: merged.bytesEstimate,
    updatedAt: now,
  };
}

/* ═══════════════════════════════════════════════════════════════════════
 * 内存实现:隐私模式 / IndexedDB 不可用 / 运行期失败降级时使用。
 * 接口与 IndexedDB 实现完全一致;数据随页面生命周期消失。
 * ═══════════════════════════════════════════════════════════════════════ */

interface MemoryRecord {
  meta: SessionCacheMeta;
  events: JournalEvent[];
}

export class MemorySessionCache implements SessionCache {
  readonly backend = 'memory' as const;

  private readonly records = new Map<string, MemoryRecord>();

  readMeta(hostId: string, sessionId: string): Promise<SessionCacheMeta | null> {
    try {
      const record = this.records.get(sessionCacheKey(hostId, sessionId));
      return Promise.resolve(record ? { ...record.meta } : null);
    } catch {
      return Promise.resolve(null);
    }
  }

  readSession(hostId: string, sessionId: string): Promise<SessionCacheSnapshot | null> {
    try {
      const key = sessionCacheKey(hostId, sessionId);
      const record = this.records.get(key);
      if (!record) {
        return Promise.resolve(null);
      }
      // LRU 触碰:查看中的会话不应被裁掉。
      record.meta = { ...record.meta, updatedAt: Date.now() };
      return Promise.resolve({ meta: { ...record.meta }, events: [...record.events] });
    } catch {
      return Promise.resolve(null);
    }
  }

  upsertEvents(hostId: string, sessionId: string, events: JournalEvent[], opts?: { hasEarlier?: boolean }): Promise<SessionCacheMeta | null> {
    try {
      const key = sessionCacheKey(hostId, sessionId);
      const existing = this.records.get(key);
      const merged = mergeCacheEvents(existing?.events ?? [], filterSessionEvents(events, sessionId));
      const meta = deriveMeta(hostId, sessionId, merged, existing?.meta ?? null, opts?.hasEarlier, Date.now());
      this.records.set(key, { meta, events: merged.events });
      return Promise.resolve({ ...meta });
    } catch {
      return Promise.resolve(null);
    }
  }

  clearSession(hostId: string, sessionId: string): Promise<void> {
    try {
      this.records.delete(sessionCacheKey(hostId, sessionId));
    } catch {
      // best-effort
    }
    return Promise.resolve();
  }

  clearAll(): Promise<void> {
    try {
      this.records.clear();
    } catch {
      // best-effort
    }
    return Promise.resolve();
  }

  prune(maxSessions: number = SESSION_CACHE_LIMIT): Promise<void> {
    try {
      if (this.records.size <= maxSessions) {
        return Promise.resolve();
      }
      const ordered = [...this.records.values()].sort((a, b) => b.meta.updatedAt - a.meta.updatedAt);
      const keep = new Set(ordered.slice(0, Math.max(0, maxSessions)).map((record) => sessionCacheKey(record.meta.hostId, record.meta.sessionId)));
      for (const key of [...this.records.keys()]) {
        if (!keep.has(key)) {
          this.records.delete(key);
        }
      }
    } catch {
      // best-effort
    }
    return Promise.resolve();
  }

  close(): void {
    // 内存实现无连接可关。
  }
}

/* ═══════════════════════════════════════════════════════════════════════
 * IndexedDB 实现。任何操作失败自动降级到内存代理实例,接口保持一致。
 * 注意:IDB transaction 内只允许 await IDB request 的 promise
 * (现代浏览器保证 request 回调的微任务延续期内事务仍存活),
 * 严禁在事务中await非 IDB 异步,否则事务提前提交/中止。
 * ═══════════════════════════════════════════════════════════════════════ */

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB 请求失败'));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB 事务失败'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB 事务被中止'));
  });
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(CACHE_DB_NAME, CACHE_DB_VERSION);
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    request.onupgradeneeded = () => {
      // 版本升级迁移点:旧版本按 oldVersion 逐级迁移。v1 直接建表。
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META);
      }
      if (!db.objectStoreNames.contains(STORE_EVENTS)) {
        db.createObjectStore(STORE_EVENTS);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB 打开失败'));
    request.onblocked = () => reject(new Error('IndexedDB 升级被其他标签页阻塞'));
  });
}

function isStoredMeta(value: unknown): value is SessionCacheMeta {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const item = value as Record<string, unknown>;
  return typeof item.hostId === 'string' && typeof item.sessionId === 'string' && typeof item.updatedAt === 'number';
}

class IdbSessionCache implements SessionCache {
  readonly backend = 'indexeddb' as const;

  private db: IDBDatabase | null;
  /** 运行期操作失败后的内存代理:一旦激活,后续操作全部委托(数据不再持久,但接口可用)。 */
  private memoryDelegate: MemorySessionCache | null = null;

  constructor(db: IDBDatabase) {
    this.db = db;
    db.onversionchange = () => {
      // 其他标签页请求升级:立刻关闭连接放行,后续操作会失败并降级内存。
      this.close();
    };
  }

  async readMeta(hostId: string, sessionId: string): Promise<SessionCacheMeta | null> {
    if (this.memoryDelegate) {
      return this.memoryDelegate.readMeta(hostId, sessionId);
    }
    try {
      return await this.readMetaInIdb(hostId, sessionId);
    } catch {
      this.activateMemoryFallback();
      return this.memoryDelegate!.readMeta(hostId, sessionId);
    }
  }

  async readSession(hostId: string, sessionId: string): Promise<SessionCacheSnapshot | null> {
    if (this.memoryDelegate) {
      return this.memoryDelegate.readSession(hostId, sessionId);
    }
    try {
      return await this.readSessionInIdb(hostId, sessionId);
    } catch {
      this.activateMemoryFallback();
      return this.memoryDelegate!.readSession(hostId, sessionId);
    }
  }

  async upsertEvents(hostId: string, sessionId: string, events: JournalEvent[], opts?: { hasEarlier?: boolean }): Promise<SessionCacheMeta | null> {
    if (this.memoryDelegate) {
      return this.memoryDelegate.upsertEvents(hostId, sessionId, events, opts);
    }
    try {
      return await this.upsertInIdb(hostId, sessionId, events, opts);
    } catch {
      // 配额失败 / 事务中止 / 隐私模式写禁用等:统一降级内存代理,数据至少保住本会话生命周期。
      this.activateMemoryFallback();
      return this.memoryDelegate!.upsertEvents(hostId, sessionId, events, opts);
    }
  }

  async clearSession(hostId: string, sessionId: string): Promise<void> {
    if (this.memoryDelegate) {
      return this.memoryDelegate.clearSession(hostId, sessionId);
    }
    try {
      const db = this.requireDb();
      const key = sessionCacheKey(hostId, sessionId);
      const tx = db.transaction([STORE_META, STORE_EVENTS], 'readwrite');
      const done = transactionDone(tx);
      tx.objectStore(STORE_META).delete(key);
      tx.objectStore(STORE_EVENTS).delete(key);
      await done;
    } catch {
      this.activateMemoryFallback();
      await this.memoryDelegate!.clearSession(hostId, sessionId);
    }
  }

  async clearAll(): Promise<void> {
    if (this.memoryDelegate) {
      return this.memoryDelegate.clearAll();
    }
    try {
      const db = this.requireDb();
      const tx = db.transaction([STORE_META, STORE_EVENTS], 'readwrite');
      const done = transactionDone(tx);
      tx.objectStore(STORE_META).clear();
      tx.objectStore(STORE_EVENTS).clear();
      await done;
    } catch {
      this.activateMemoryFallback();
      await this.memoryDelegate!.clearAll();
    }
  }

  async prune(maxSessions: number = SESSION_CACHE_LIMIT): Promise<void> {
    if (this.memoryDelegate) {
      return this.memoryDelegate.prune(maxSessions);
    }
    try {
      const db = this.requireDb();
      const metas = await this.readAllMetas(db);
      if (metas.length <= maxSessions) {
        return;
      }
      const ordered = metas.sort((a, b) => b.updatedAt - a.updatedAt);
      const victims = ordered.slice(Math.max(0, maxSessions));
      if (victims.length === 0) {
        return;
      }
      const tx = db.transaction([STORE_META, STORE_EVENTS], 'readwrite');
      const done = transactionDone(tx);
      for (const meta of victims) {
        const key = sessionCacheKey(meta.hostId, meta.sessionId);
        tx.objectStore(STORE_META).delete(key);
        tx.objectStore(STORE_EVENTS).delete(key);
      }
      await done;
    } catch {
      this.activateMemoryFallback();
      await this.memoryDelegate!.prune(maxSessions);
    }
  }

  close(): void {
    const db = this.db;
    this.db = null;
    if (db) {
      try {
        db.close();
      } catch {
        // 关闭失败无影响。
      }
    }
  }

  private activateMemoryFallback(): void {
    if (!this.memoryDelegate) {
      this.memoryDelegate = new MemorySessionCache();
    }
    this.close();
  }

  private requireDb(): IDBDatabase {
    if (!this.db) {
      throw new Error('IndexedDB 连接已关闭');
    }
    return this.db;
  }

  private async readMetaInIdb(hostId: string, sessionId: string): Promise<SessionCacheMeta | null> {
    const db = this.requireDb();
    const tx = db.transaction(STORE_META, 'readonly');
    const value = await requestToPromise(tx.objectStore(STORE_META).get(sessionCacheKey(hostId, sessionId)));
    if (!isStoredMeta(value)) {
      return null;
    }
    return { ...value };
  }

  private async readSessionInIdb(hostId: string, sessionId: string): Promise<SessionCacheSnapshot | null> {
    const db = this.requireDb();
    const key = sessionCacheKey(hostId, sessionId);
    const tx = db.transaction([STORE_META, STORE_EVENTS], 'readonly');
    const [metaValue, eventsValue] = await Promise.all([
      requestToPromise(tx.objectStore(STORE_META).get(key)),
      requestToPromise(tx.objectStore(STORE_EVENTS).get(key)),
    ]);
    if (!isStoredMeta(metaValue)) {
      return null;
    }
    const rawEvents = eventsValue && typeof eventsValue === 'object' ? (eventsValue as { events?: unknown }).events : undefined;
    const events = Array.isArray(rawEvents) ? (rawEvents as JournalEvent[]).filter((event) => event && Number.isFinite(event.seq)) : [];
    events.sort((a, b) => a.seq - b.seq);
    // LRU 触碰(fire-and-forget,绝不阻塞读取路径)。
    void this.touchMeta(key, metaValue).catch(() => undefined);
    return { meta: { ...metaValue, updatedAt: Date.now() }, events };
  }

  private async touchMeta(key: string, meta: SessionCacheMeta): Promise<void> {
    const db = this.db;
    if (!db) {
      return;
    }
    const tx = db.transaction(STORE_META, 'readwrite');
    const done = transactionDone(tx);
    tx.objectStore(STORE_META).put({ ...meta, updatedAt: Date.now() }, key);
    await done;
  }

  private async upsertInIdb(hostId: string, sessionId: string, events: JournalEvent[], opts?: { hasEarlier?: boolean }): Promise<SessionCacheMeta | null> {
    const db = this.requireDb();
    const key = sessionCacheKey(hostId, sessionId);
    const tx = db.transaction([STORE_META, STORE_EVENTS], 'readwrite');
    const done = transactionDone(tx);
    const metaStore = tx.objectStore(STORE_META);
    const eventsStore = tx.objectStore(STORE_EVENTS);
    const [metaValue, eventsValue] = await Promise.all([requestToPromise(metaStore.get(key)), requestToPromise(eventsStore.get(key))]);
    const rawExisting = eventsValue && typeof eventsValue === 'object' ? (eventsValue as { events?: unknown }).events : undefined;
    const existing = Array.isArray(rawExisting) ? (rawExisting as JournalEvent[]) : [];
    const merged = mergeCacheEvents(existing, filterSessionEvents(events, sessionId));
    const meta = deriveMeta(hostId, sessionId, merged, isStoredMeta(metaValue) ? metaValue : null, opts?.hasEarlier, Date.now());
    eventsStore.put({ events: merged.events }, key);
    metaStore.put(meta, key);
    await done;
    return { ...meta };
  }

  private async readAllMetas(db: IDBDatabase): Promise<SessionCacheMeta[]> {
    const tx = db.transaction(STORE_META, 'readonly');
    const all = await requestToPromise(tx.objectStore(STORE_META).getAll());
    if (!Array.isArray(all)) {
      return [];
    }
    return all.filter(isStoredMeta);
  }
}

/**
 * 打开会话缓存。绝不 reject:
 * IndexedDB 不存在(隐私模式/jsdom/旧 WebView)、打开失败、被阻塞或超时,
 * 统一降级为 MemorySessionCache,接口完全一致。
 */
export async function openSessionCache(): Promise<SessionCache> {
  try {
    if (typeof indexedDB === 'undefined') {
      return new MemorySessionCache();
    }
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const db = await Promise.race([
        openDatabase(),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => reject(new Error('IndexedDB 打开超时')), OPEN_TIMEOUT_MS);
        }),
      ]);
      return new IdbSessionCache(db);
    } finally {
      if (timeout !== undefined) {
        clearTimeout(timeout);
      }
    }
  } catch {
    return new MemorySessionCache();
  }
}

let sharedCachePromise: Promise<SessionCache> | null = null;

/**
 * 应用级共享缓存实例(惰性单例)。首次打开后 best-effort 触发一次 LRU prune,
 * 把会话条数收敛到 SESSION_CACHE_LIMIT;prune 失败不影响使用。
 */
export function getSharedSessionCache(): Promise<SessionCache> {
  if (!sharedCachePromise) {
    sharedCachePromise = openSessionCache().then((cache) => {
      void cache.prune().catch(() => undefined);
      return cache;
    });
  }
  return sharedCachePromise;
}
