import type { ImageAttachment } from '../media';

/**
 * Offline outbox(RFC v3 §5.2)。
 *
 * 语义契约:
 *  - 发送前先 durable write:enqueue 先把记录落进 IndexedDB(每 userId 一个
 *    独立 database,命名空间隔离),随后 flush 才真正投递。
 *  - 网络/流恢复后按 createdAt 顺序 replay,逐条串行。
 *  - 投递使用记录里原封不动的 commandId/clientId:host 侧 CommandDedupe
 *    (每会话 LRU-500)按 commandId 去重,prompt 另以 clientId 关联用户消息,
 *    因此"已送达但响应丢失"的重放不会重复生效。
 *  - 投递成功后删除记录;瞬时失败留在 queued 等网络/流恢复触发的 flush
 *    按 attempts 预算重放(RFC §5.2),永久性失败或预算耗尽停靠 failed,
 *    用户可 retry(清零 attempts)或 cancel。cancel 只在尚未发出前有效:
 *    本地正在投递(inflight)时拒绝。
 *  - logout/切换用户时清空该 user namespace(clearNamespace);模块级
 *    pruneOutboxNamespacesExcept 可清理其它用户残留的 database。
 *
 * 诚实边界:
 *  - IndexedDB 不可用(隐私模式/配额/多标签抢占打开失败)时退化为内存存储,
 *    本次页面生命周期内语义不变,但不再跨重启持久;persistence() 如实上报。
 *  - host CommandDedupe 容量有限(500/会话):极端情况下重放可能绕过服务端
 *    去重真正重复执行。这是服务端契约的上限,客户端无法进一步消除。
 *  - 多标签页同时 flush 可能并发投递同一记录;依赖同一 commandId 的服务端
 *    去重兜底,客户端不做跨标签锁。
 */

export const OUTBOX_DB_PREFIX = 'yanhuo-remote-outbox-v1';
export const OUTBOX_DB_VERSION = 1;
export const OUTBOX_DEFAULT_MAX_ATTEMPTS = 5;

/** 单次投递的超时护栏:半开连接下裸 await 会永久卡死 flush 链(见 flush 内注释)。 */
export const OUTBOX_SEND_TIMEOUT_MS = 30_000;
const STORE_ENTRIES = 'entries';
const OPEN_TIMEOUT_MS = 4_000;

export type OutboxEntryState = 'queued' | 'inflight' | 'failed';

/** RFC §5.2 记录形状。kind 当前只有 'prompt' 一种具体实现;机器本身是通用的。 */
export interface OutboxRecord {
  outboxId: string;
  userId: string;
  hostId: string;
  sessionId: string;
  /** prompt 的用户消息 client id;重放时原样回传,服务端按它落同一条 user_message。 */
  clientId: string;
  /** 发给 host 的 command id;重放必须原样回传以命中服务端幂等去重。 */
  commandId: string;
  kind: string;
  payload: unknown;
  createdAt: number;
  state: OutboxEntryState;
  attempts: number;
  lastError: string | null;
}

/** 离线图片的最小持久形状;previewUrl(blob:)不可持久,重放时也不需要。 */
export interface OutboxPromptImage {
  name: string;
  mimeType: string;
  size: number;
  base64: string;
  width?: number;
  height?: number;
}

export interface OutboxPromptPayload {
  text: string;
  images?: OutboxPromptImage[];
}

export interface EnqueuePromptInput {
  hostId: string;
  sessionId: string;
  text: string;
  images?: OutboxPromptImage[];
  /** 测试/集成可指定稳定 id;缺省 mint(与 commandId 同值,镜像 transport.prompt 现有行为)。 */
  clientId?: string;
}

/** 投递函数:按 record.kind 解释 payload 并调用对应 transport 方法。抛错即失败。 */
export type OutboxSender = (record: OutboxRecord) => Promise<void>;

/** transport.prompt 的最小结构签名(ControlCloudTransport 满足)。 */
export interface OutboxPromptTransport {
  prompt(hostId: string, sessionId: string, text: string, images?: ImageAttachment[], clientId?: string): Promise<void>;
}

/**
 * storage 适配层:IndexedDB 与内存实现共用同一接口,测试可注入 fake。
 * 实现必须保证 put 持久化完整记录(含 state/attempts/lastError 更新)。
 */
export interface OutboxStore {
  loadAll(): Promise<OutboxRecord[]>;
  put(record: OutboxRecord): Promise<void>;
  remove(outboxId: string): Promise<void>;
  clear(): Promise<void>;
  close?(): void;
}

function cloneRecord<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value)) as T;
  }
}

export function createMemoryOutboxStore(): OutboxStore {
  const rows = new Map<string, OutboxRecord>();
  return {
    async loadAll() {
      return [...rows.values()].map(cloneRecord);
    },
    async put(record) {
      rows.set(record.outboxId, cloneRecord(record));
    },
    async remove(outboxId) {
      rows.delete(outboxId);
    },
    async clear() {
      rows.clear();
    },
  };
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
  });
}

export function outboxDbName(userId: string): string {
  return `${OUTBOX_DB_PREFIX}:${userId}`;
}

export interface IndexedOutboxStore extends OutboxStore {
  /** 'indexeddb' 表示真正持久;'memory' 表示打开失败后已退化。 */
  mode(): 'indexeddb' | 'memory';
}

/**
 * 每 userId 一个 IndexedDB database(keyed namespace)。打开失败/超时/blocked
 * 一律退化内存实现,语义与 cloudCache 的降级路径一致。
 */
export function createIndexedOutboxStore(userId: string, options: { dbName?: string; disableIndexedDB?: boolean } = {}): IndexedOutboxStore {
  const dbName = options.dbName ?? outboxDbName(userId);
  const memory = createMemoryOutboxStore();
  const allowIDB = !options.disableIndexedDB && typeof indexedDB !== 'undefined';
  let useMemory = !allowIDB;
  let dbPromise: Promise<IDBDatabase | null> | null = null;
  let closed = false;

  const openDb = async (): Promise<IDBDatabase | null> => {
    if (useMemory || closed) {
      return null;
    }
    if (dbPromise) {
      return dbPromise;
    }
    dbPromise = new Promise<IDBDatabase | null>((resolve) => {
      let settled = false;
      const finish = (db: IDBDatabase | null) => {
        if (settled) {
          return;
        }
        settled = true;
        if (!db) {
          useMemory = true;
        }
        resolve(db);
      };
      const timer = window.setTimeout(() => finish(null), OPEN_TIMEOUT_MS);
      try {
        const req = indexedDB.open(dbName, OUTBOX_DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_ENTRIES)) {
            db.createObjectStore(STORE_ENTRIES, { keyPath: 'outboxId' });
          }
        };
        req.onsuccess = () => {
          window.clearTimeout(timer);
          const db = req.result;
          if (closed) {
            db.close();
            finish(null);
            return;
          }
          db.onversionchange = () => {
            db.close();
            dbPromise = null;
          };
          finish(db);
        };
        req.onerror = () => {
          window.clearTimeout(timer);
          finish(null);
        };
        req.onblocked = () => {
          window.clearTimeout(timer);
          finish(null);
        };
      } catch {
        window.clearTimeout(timer);
        finish(null);
      }
    });
    return dbPromise;
  };

  const withStores = async <T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => Promise<T>, fallback: () => Promise<T>): Promise<T> => {
    const db = await openDb();
    if (!db) {
      return fallback();
    }
    try {
      const tx = db.transaction([STORE_ENTRIES], mode);
      const result = await run(tx.objectStore(STORE_ENTRIES));
      await txDone(tx);
      return result;
    } catch {
      useMemory = true;
      return fallback();
    }
  };

  return {
    mode() {
      return useMemory ? 'memory' : 'indexeddb';
    },
    async loadAll() {
      return withStores(
        'readonly',
        async (store) => {
          const rows = (await requestToPromise(store.getAll())) as OutboxRecord[];
          const list = Array.isArray(rows) ? rows : [];
          // 保持内存镜像与持久层一致:一旦 IndexedDB 在会话中途故障,
          // 退化路径仍能看到 reload 前就存在的记录,而不只是本次写入。
          await memory.clear();
          for (const row of list) {
            await memory.put(row);
          }
          return list;
        },
        () => memory.loadAll(),
      );
    },
    async put(record) {
      // 镜像写:内存副本始终更新,保证 IndexedDB 中途失败时不丢已接受的数据。
      await memory.put(record);
      await withStores(
        'readwrite',
        async (store) => {
          store.put(record);
        },
        async () => undefined,
      );
    },
    async remove(outboxId) {
      await memory.remove(outboxId);
      await withStores(
        'readwrite',
        async (store) => {
          store.delete(outboxId);
        },
        async () => undefined,
      );
    },
    async clear() {
      await memory.clear();
      await withStores(
        'readwrite',
        async (store) => {
          store.clear();
        },
        async () => undefined,
      );
    },
    close() {
      closed = true;
      if (dbPromise) {
        void dbPromise.then((db) => db?.close());
        dbPromise = null;
      }
    },
  };
}

/**
 * best-effort 清理除 userId 之外的所有 outbox database(logout/切换用户场景)。
 * indexedDB.databases() 不可用的宿主静默跳过——各 namespace 仍会在对应用户
 * 下次登录并 clearNamespace 时清掉。
 */
export async function pruneOutboxNamespacesExcept(userId: string): Promise<void> {
  if (typeof indexedDB === 'undefined' || typeof indexedDB.databases !== 'function') {
    return;
  }
  const keep = outboxDbName(userId);
  let dbs: Array<{ name?: string }> = [];
  try {
    dbs = (await indexedDB.databases()) as Array<{ name?: string }>;
  } catch {
    return;
  }
  const victims = dbs
    .map((entry) => entry.name)
    .filter((name): name is string => typeof name === 'string' && name.startsWith(`${OUTBOX_DB_PREFIX}:`) && name !== keep);
  await Promise.all(
    victims.map(
      (name) =>
        new Promise<void>((resolve) => {
          const req = indexedDB.deleteDatabase(name);
          req.onsuccess = () => resolve();
          req.onerror = () => resolve();
          req.onblocked = () => resolve();
        }),
    ),
  );
}

export interface CreateOfflineOutboxOptions {
  userId: string;
  /** 注入存储(测试/自定义持久层);缺省为每用户 IndexedDB。 */
  store?: OutboxStore;
  maxAttempts?: number;
  mintId?: () => string;
  now?: () => number;
  /** 强制内存存储(无 IndexedDB 宿主/测试);persistence 如实报 memory。 */
  disableIndexedDB?: boolean;
  /** 测试用 database 名覆盖;缺省 outboxDbName(userId)。 */
  dbName?: string;
  /** 单次投递超时护栏;缺省 OUTBOX_SEND_TIMEOUT_MS(30s)。测试可注入小值。 */
  sendTimeoutMs?: number;
}

export interface OfflineOutbox {
  /** 通用 enqueue:先 durable write,再返回记录(调用方通常随后 flush)。 */
  enqueue(kind: string, ids: { hostId: string; sessionId: string; clientId?: string; commandId?: string }, payload: unknown): Promise<OutboxRecord>;
  /** prompt 便利封装:clientId 与 commandId 同值,镜像 transport.prompt 现有线格式。 */
  enqueuePrompt(input: EnqueuePromptInput): Promise<OutboxRecord>;
  /** 按 createdAt 升序的全部记录快照(含 failed/inflight)。 */
  list(): Promise<OutboxRecord[]>;
  /**
   * 按 createdAt 顺序串行重放。每条:标记 inflight 并 attempts+1 → send →
   * 成功删除;失败落 failed+lastError 并继续下一条(后续记录不因此被阻塞,
   * 与 desktop Outbox 语义一致)。attempts 达到上限的记录跳过,等用户 retry。
   * 同一实例内不可重入;并发调用返回同一个进行中的 promise。
   */
  flush(send: OutboxSender): Promise<void>;
  /** failed → queued 并清零 attempts;其它状态返回 false。 */
  retry(outboxId: string): Promise<boolean>;
  /** 尚未发出前取消(删除记录);本实例正在投递中的记录返回 false。 */
  cancel(outboxId: string): Promise<boolean>;
  /** 清空当前 user namespace(logout/切换用户)。 */
  clearNamespace(): Promise<void>;
  /** 'indexeddb' 持久 / 'memory' 退化 / 'custom' 注入存储。 */
  persistence(): Promise<'indexeddb' | 'memory' | 'custom'>;
  subscribe(listener: () => void): () => void;
  close(): void;
}

function defaultMintId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `outbox-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }
}

export function createOfflineOutbox(options: CreateOfflineOutboxOptions): OfflineOutbox {
  const userId = options.userId;
  const maxAttempts = options.maxAttempts ?? OUTBOX_DEFAULT_MAX_ATTEMPTS;
  const sendTimeoutMs = options.sendTimeoutMs ?? OUTBOX_SEND_TIMEOUT_MS;
  const mintId = options.mintId ?? defaultMintId;
  const now = options.now ?? (() => Date.now());
  const customStore = options.store;
  const indexedStore = customStore
    ? null
    : createIndexedOutboxStore(userId, {
        disableIndexedDB: options.disableIndexedDB,
        ...(options.dbName ? { dbName: options.dbName } : {}),
      });
  const store: OutboxStore = customStore ?? (indexedStore as IndexedOutboxStore);

  const listeners = new Set<() => void>();
  const activeSendIds = new Set<string>();
  /** 实例级同步取消标记:cancel 成功即入集,flush 在 send 前的同步段检查——
   * 关闭 pending 批次物化后的取消竞态(见 flush 内注释)。 */
  const cancelledIds = new Set<string>();
  let flushPromise: Promise<void> | null = null;

  const notify = (): void => {
    for (const listener of listeners) {
      listener();
    }
  };

  const sortedRecords = (rows: OutboxRecord[]): OutboxRecord[] =>
    rows
      // 防御:per-user database 内不应出现其它用户的记录;出现即丢弃而非投递。
      .filter((row) => row.userId === userId)
      .sort((a, b) => (a.createdAt !== b.createdAt ? a.createdAt - b.createdAt : a.outboxId < b.outboxId ? -1 : 1));

  const put = async (record: OutboxRecord): Promise<void> => {
    await store.put(record);
    notify();
  };

  const enqueue = async (kind: string, ids: { hostId: string; sessionId: string; clientId?: string; commandId?: string }, payload: unknown): Promise<OutboxRecord> => {
    if (!kind) {
      throw new Error('outbox kind 不能为空。');
    }
    const commandId = ids.commandId ?? mintId();
    const record: OutboxRecord = {
      outboxId: mintId(),
      userId,
      hostId: ids.hostId,
      sessionId: ids.sessionId,
      clientId: ids.clientId ?? '',
      commandId,
      kind,
      payload: cloneRecord(payload ?? null),
      createdAt: now(),
      state: 'queued',
      attempts: 0,
      lastError: null,
    };
    // durable write 先于任何投递尝试;put 失败(极端存储故障)则 enqueue
    // 整体失败,调用方不得在本地误以为已排队。
    await store.put(record);
    notify();
    return cloneRecord(record);
  };

  return {
    enqueue,

    async enqueuePrompt(input) {
      const clientId = input.clientId ?? mintId();
      const payload: OutboxPromptPayload = {
        text: input.text,
        ...(input.images?.length ? { images: input.images.map((image) => ({ ...image })) } : {}),
      };
      return enqueue(
        'prompt',
        // transport.prompt 以 clientId 同时充当 commandId 与 clientId;
        // 重放走同一条路径,因此两个 id 必须同值才能命中服务端去重。
        { hostId: input.hostId, sessionId: input.sessionId, clientId, commandId: clientId },
        payload,
      );
    },

    async list() {
      return sortedRecords(await store.loadAll());
    },

    async flush(send) {
      if (flushPromise) {
        return flushPromise;
      }
      flushPromise = (async () => {
        try {
          // 循环直至没有 queued 记录:flush 进行中新 enqueue 的记录会在下一
          // 轮被同一批送出,调用方不必担心 enqueue 与 flush 竞速。
          // attemptedThisFlush 保证同一记录在单次 flush 内最多尝试一次——
          // 瞬时失败留在 queued 等恢复触发重放,绝不在同一 flush 内打 tight loop,
          // 循环必然终止。
          const attemptedThisFlush = new Set<string>();
          for (;;) {
            const pending = sortedRecords(await store.loadAll()).filter(
              (record) =>
                (record.state === 'queued' || record.state === 'inflight') &&
                record.attempts < maxAttempts &&
                !attemptedThisFlush.has(record.outboxId),
            );
            if (pending.length === 0) {
              break;
            }
            for (const record of pending) {
              // inflight 标记先落盘:此刻崩溃,下次加载会按投递失败重放,
              // 服务端 commandId 去重保证不会重复生效。
              const inflight: OutboxRecord = {
                ...record,
                state: 'inflight',
                attempts: record.attempts + 1,
              };
              await store.put(inflight);
              notify();
              // cancel 竞态关闭:pending 批次在 for(;;) 轮头一次性物化,
              // 轮到本记录前(可能在先序记录投递中等了数秒)用户可能已 cancel。
              // cancelledIds 是实例级同步标记:此检查与下方 send 调用之间
              // 无任何 await,JS 单线程保证 cancel 无法夹入—— cancel 成功
              // 即绝不投递,绝不让"已取消"成为假象。真正 inflight 中的记录
              // 仍由 activeSendIds 拒绝取消(见 cancel())。
              if (cancelledIds.has(record.outboxId)) {
                // put(inflight) 会把已取消删除的记录重新物化进存储(僵尸):
                // 跳过投递的同时必须再删除一次,否则它永远留在库里被后续
                // flush 反复拾起(虽每次都被标记拦截,但存储与 UI 被污染)。
                await store.remove(record.outboxId);
                notify();
                attemptedThisFlush.add(record.outboxId);
                continue;
              }
              activeSendIds.add(record.outboxId);
              try {
                // 投递超时护栏:半开连接(TCP 存活但数据不流动)下裸 await 会
                // 永久卡住 flushPromise——此后所有 flush 复用同一挂死 promise,
                // 整个 outbox 瘫痪到页面刷新。超时按瞬时失败处理(留 queued);
                // 迟到的真实投递副作用由服务端 commandId 幂等吸收(重放同 id)。
                let timeoutId: number | undefined;
                try {
                  await Promise.race([
                    send(cloneRecord(inflight)),
                    new Promise<never>((_resolve, reject) => {
                      timeoutId = window.setTimeout(
                        () => reject(new Error('outbox send 超时,按瞬时失败重试')),
                        sendTimeoutMs,
                      );
                    }),
                  ]);
                } finally {
                  window.clearTimeout(timeoutId);
                }
                // 成功即删除:记录使命完成,确认信号由 journal 流里的
                // user_message/结果回传承担(与 desktop confirm 语义一致)。
                await store.remove(record.outboxId);
                notify();
              } catch (error) {
                const failure = error instanceof Error ? error : new Error(String(error));
                // RFC §5.2「网络/流恢复后按 createdAt order replay」:瞬时错误
                // (网络/5xx/auth 过期后待重登)不退出队列——留在 queued,下一个
                // 恢复触发的 flush 按预算重放,attempts 已随本次投递消耗。
                // 永久性失败(procedure 不存在 / host 无权限)重试也无意义,
                // 与 attempts 预算耗尽的记录一起停靠为终态 failed,等用户
                // cancel 或显式 retry(清零 attempts 重投)。
                const permanent = failure.name === 'CloudProcedureMissingError' || failure.name === 'CloudHostForbiddenError';
                // auth 过期是全局传输条件而非本记录的投递失败:10s 重投闭环
                // 会在登录过期期间连烧预算(5×10s 内全部停靠),重登后每条都需
                // 手动 retry——预算语义失真。auth 失败回退 attempts 消耗,
                // 记录以原预算留在 queued 等待重登后的恢复重放。
                const authExpired = failure.name === 'CloudAuthError';
                const effectiveAttempts = authExpired ? record.attempts : inflight.attempts;
                const exhausted = effectiveAttempts >= maxAttempts;
                if (permanent || exhausted) {
                  const failed: OutboxRecord = {
                    ...inflight,
                    state: 'failed',
                    attempts: permanent ? maxAttempts : effectiveAttempts,
                    lastError: failure.message,
                  };
                  await store.put(failed);
                } else {
                  await store.put({
                    ...inflight,
                    state: 'queued',
                    attempts: effectiveAttempts,
                    lastError: failure.message,
                  });
                }
                notify();
              } finally {
                activeSendIds.delete(record.outboxId);
              }
              attemptedThisFlush.add(record.outboxId);
            }
          }
        } finally {
          flushPromise = null;
        }
      })();
      return flushPromise;
    },

    async retry(outboxId) {
      const rows = await store.loadAll();
      const record = rows.find((row) => row.outboxId === outboxId && row.userId === userId);
      if (!record || record.state !== 'failed') {
        return false;
      }
      await put({ ...record, state: 'queued', attempts: 0, lastError: null });
      return true;
    },

    async cancel(outboxId) {
      if (activeSendIds.has(outboxId)) {
        // 字节可能已到达服务端;此时取消无法保证不生效,如实拒绝。
        return false;
      }
      const rows = await store.loadAll();
      const record = rows.find((row) => row.outboxId === outboxId && row.userId === userId);
      if (!record) {
        return false;
      }
      // 对称竞态关闭:loadAll 的 await 期间 flush 可能已越过检查段开始投递——
      // 提交删除前必须同步复查 activeSendIds。JS 单线程保证:flush 的检查/标记/
      // 调用段是同步连续的,要么先于此复查(检出→如实拒绝),要么后于 cancelledIds
      // 落标记(flush 跳过),不存在第三态。
      if (activeSendIds.has(outboxId)) {
        return false;
      }
      cancelledIds.add(outboxId);
      await store.remove(outboxId);
      notify();
      return true;
    },

    async clearNamespace() {
      await store.clear();
      notify();
    },

    async persistence() {
      if (customStore) {
        return 'custom';
      }
      // 触发一次真实打开再如实上报;结果在实例生命周期内稳定。
      await store.loadAll();
      return indexedStore?.mode() === 'memory' ? 'memory' : 'indexeddb';
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    close() {
      store.close?.();
      listeners.clear();
    },
  };
}

/**
 * prompt 种类的标准投递器:重放时以记录的 clientId 调 transport.prompt
 * (clientId 同时充当 commandId,与原始发送逐字节同值,命中服务端去重)。
 * 图片按最小持久形状还原;upload 只读 base64/mimeType/name/size,
 * id/width/height/previewUrl 为类型占位,不参与线格式。
 */
export function createPromptOutboxSender(transport: OutboxPromptTransport): OutboxSender {
  return async (record) => {
    if (record.kind !== 'prompt') {
      throw new Error(`未知 outbox 类型:${record.kind}`);
    }
    const payload = record.payload as OutboxPromptPayload | null;
    if (!payload || typeof payload.text !== 'string') {
      throw new Error('outbox prompt 载荷损坏。');
    }
    if (!record.clientId) {
      // host 侧 commandId 要求非空 uuid;空 clientId 是入队方编程错误,
      // 就地诚实报错而不是让服务端 400 承担诊断成本。
      throw new Error('outbox prompt 缺少 clientId。');
    }
    const images: ImageAttachment[] = (payload.images ?? []).map((image, index) => ({
      id: `${record.outboxId}:${index}`,
      name: image.name,
      width: image.width ?? 0,
      height: image.height ?? 0,
      size: image.size,
      mimeType: image.mimeType as ImageAttachment['mimeType'],
      base64: image.base64,
      previewUrl: '',
    }));
    await transport.prompt(record.hostId, record.sessionId, payload.text, images, record.clientId);
  };
}
