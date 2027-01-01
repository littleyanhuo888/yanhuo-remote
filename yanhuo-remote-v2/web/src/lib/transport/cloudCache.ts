import type { CloudCursor, CloudEnvelope } from './types';

export const CLOUD_CACHE_DB_NAME = 'yanhuo-remote-cloud-cache-v1';
export const CLOUD_CACHE_DB_VERSION = 1;
export const CLOUD_SESSION_CACHE_LIMIT = 50;
export const CLOUD_SESSION_BYTES_SOFT_CAP = 3 * 1024 * 1024;

const STORE_META = 'sessions';
const STORE_ENVELOPES = 'envelopes';
const OPEN_TIMEOUT_MS = 4_000;

export interface CloudCacheMeta {
  key: string;
  userId: string;
  hostId: string;
  sessionId: string;
  updatedAt: number;
  byteSize: number;
  envelopeCount: number;
  nextBefore: CloudCursor | null;
}

export interface CloudCacheSnapshot {
  userId: string;
  hostId: string;
  sessionId: string;
  updatedAt: number;
  envelopes: CloudEnvelope[];
  nextBefore: CloudCursor | null;
}

export interface CloudSessionCache {
  read(hostId: string, sessionId: string, userId: string): Promise<CloudCacheSnapshot | null>;
  write(
    hostId: string,
    sessionId: string,
    userId: string,
    envelopes: CloudEnvelope[],
    nextBefore: CloudCursor | null,
    updatedAt?: number,
  ): Promise<void>;
  remove(hostId: string, sessionId: string): Promise<void>;
  pruneOtherUsers(userId: string): Promise<void>;
  clearAll(): Promise<void>;
  close(): void;
}

export interface CreateCloudCacheOptions {
  dbName?: string;
  sessionLimit?: number;
  byteCap?: number;
  disableIndexedDB?: boolean;
}

const textEncoder = new TextEncoder();

function cacheKey(hostId: string, sessionId: string): string {
  return JSON.stringify([hostId, sessionId]);
}

function byteLengthOf(value: unknown): number {
  try {
    return textEncoder.encode(JSON.stringify(value)).length;
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

function trimEnvelopesToByteCap(
  envelopes: CloudEnvelope[],
  byteCap: number,
): { envelopes: CloudEnvelope[]; byteSize: number } {
  const fullSize = byteLengthOf(envelopes);
  if (fullSize <= byteCap) {
    return { envelopes, byteSize: fullSize };
  }
  if (envelopes.length === 0) {
    return { envelopes: [], byteSize: 2 };
  }
  // Binary search the smallest start index whose tail fits within byteCap.
  let low = 0;
  let high = envelopes.length;
  let best: CloudEnvelope[] = [];
  let bestSize = 2;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const slice = envelopes.slice(mid);
    const size = byteLengthOf(slice);
    if (size <= byteCap) {
      best = slice;
      bestSize = size;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  return { envelopes: best, byteSize: bestSize };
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

export function createCloudCache(options: CreateCloudCacheOptions = {}): CloudSessionCache {
  const dbName = options.dbName ?? CLOUD_CACHE_DB_NAME;
  const sessionLimit = options.sessionLimit ?? CLOUD_SESSION_CACHE_LIMIT;
  const byteCap = options.byteCap ?? CLOUD_SESSION_BYTES_SOFT_CAP;
  const allowIDB = !options.disableIndexedDB && typeof indexedDB !== 'undefined';

  const memMeta = new Map<string, CloudCacheMeta>();
  const memEnvelopes = new Map<string, CloudEnvelope[]>();
  let dbPromise: Promise<IDBDatabase | null> | null = null;
  let closed = false;
  let useMemory = !allowIDB;
  let mutationEpoch = 0;

  const pruneMemory = (): void => {
    if (memMeta.size <= sessionLimit) {
      return;
    }
    const sorted = Array.from(memMeta.values()).sort((a, b) => a.updatedAt - b.updatedAt);
    const excess = sorted.length - sessionLimit;
    for (let i = 0; i < excess; i += 1) {
      const target = sorted[i].key;
      memMeta.delete(target);
      memEnvelopes.delete(target);
    }
  };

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
        const req = indexedDB.open(dbName, CLOUD_CACHE_DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_META)) {
            db.createObjectStore(STORE_META, { keyPath: 'key' });
          }
          if (!db.objectStoreNames.contains(STORE_ENVELOPES)) {
            db.createObjectStore(STORE_ENVELOPES, { keyPath: 'key' });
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

  return {
    async read(hostId, sessionId, userId) {
      const key = cacheKey(hostId, sessionId);
      const db = await openDb();
      if (!db) {
        const meta = memMeta.get(key);
        if (!meta || meta.userId !== userId) {
          return null;
        }
        return {
          userId: meta.userId,
          hostId: meta.hostId,
          sessionId: meta.sessionId,
          updatedAt: meta.updatedAt,
          nextBefore: meta.nextBefore,
          envelopes: [...(memEnvelopes.get(key) ?? [])],
        };
      }
      try {
        const tx = db.transaction([STORE_META, STORE_ENVELOPES], 'readonly');
        const meta = (await requestToPromise(tx.objectStore(STORE_META).get(key))) as CloudCacheMeta | undefined;
        if (!meta || meta.userId !== userId) {
          return null;
        }
        const payload = (await requestToPromise(tx.objectStore(STORE_ENVELOPES).get(key))) as
          | { key: string; envelopes: CloudEnvelope[] }
          | undefined;
        return {
          userId: meta.userId,
          hostId: meta.hostId,
          sessionId: meta.sessionId,
          updatedAt: meta.updatedAt,
          nextBefore: meta.nextBefore ?? null,
          envelopes: Array.isArray(payload?.envelopes) ? payload.envelopes : [],
        };
      } catch {
        return null;
      }
    },

    async write(hostId, sessionId, userId, envelopes, nextBefore, updatedAt = Date.now()) {
      const myEpoch = mutationEpoch;
      const key = cacheKey(hostId, sessionId);
      const trimmed = trimEnvelopesToByteCap(envelopes, byteCap);
      const meta: CloudCacheMeta = {
        key,
        userId,
        hostId,
        sessionId,
        updatedAt,
        byteSize: trimmed.byteSize,
        envelopeCount: trimmed.envelopes.length,
        nextBefore,
      };
      const db = await openDb();
      if (myEpoch !== mutationEpoch) {
        return;
      }
      if (!db) {
        memMeta.set(key, meta);
        memEnvelopes.set(key, [...trimmed.envelopes]);
        pruneMemory();
        return;
      }
      try {
        const tx = db.transaction([STORE_META, STORE_ENVELOPES], 'readwrite');
        const metaStore = tx.objectStore(STORE_META);
        const envStore = tx.objectStore(STORE_ENVELOPES);
        metaStore.put(meta);
        envStore.put({ key, envelopes: trimmed.envelopes });
        const allMetas = (await requestToPromise(metaStore.getAll())) as CloudCacheMeta[];
        if (allMetas.length > sessionLimit) {
          allMetas.sort((a, b) => a.updatedAt - b.updatedAt);
          const excess = allMetas.length - sessionLimit;
          for (let i = 0; i < excess; i += 1) {
            metaStore.delete(allMetas[i].key);
            envStore.delete(allMetas[i].key);
          }
        }
        await txDone(tx);
      } catch {
        if (myEpoch !== mutationEpoch) {
          return;
        }
        useMemory = true;
        memMeta.set(key, meta);
        memEnvelopes.set(key, [...trimmed.envelopes]);
        pruneMemory();
      }
    },

    async remove(hostId, sessionId) {
      const key = cacheKey(hostId, sessionId);
      memMeta.delete(key);
      memEnvelopes.delete(key);
      const db = await openDb();
      if (!db) {
        return;
      }
      try {
        const tx = db.transaction([STORE_META, STORE_ENVELOPES], 'readwrite');
        tx.objectStore(STORE_META).delete(key);
        tx.objectStore(STORE_ENVELOPES).delete(key);
        await txDone(tx);
      } catch {
        // best-effort
      }
    },

    async pruneOtherUsers(userId) {
      mutationEpoch += 1;
      for (const [key, meta] of memMeta.entries()) {
        if (meta.userId !== userId) {
          memMeta.delete(key);
          memEnvelopes.delete(key);
        }
      }
      const db = await openDb();
      if (!db) {
        return;
      }
      try {
        const tx = db.transaction([STORE_META, STORE_ENVELOPES], 'readwrite');
        const metaStore = tx.objectStore(STORE_META);
        const envStore = tx.objectStore(STORE_ENVELOPES);
        const allMetas = (await requestToPromise(metaStore.getAll())) as CloudCacheMeta[];
        for (const meta of allMetas) {
          if (meta.userId !== userId) {
            metaStore.delete(meta.key);
            envStore.delete(meta.key);
          }
        }
        await txDone(tx);
      } catch {
        // best-effort
      }
    },

    async clearAll() {
      mutationEpoch += 1;
      memMeta.clear();
      memEnvelopes.clear();
      const db = await openDb();
      if (!db) {
        return;
      }
      try {
        const tx = db.transaction([STORE_META, STORE_ENVELOPES], 'readwrite');
        tx.objectStore(STORE_META).clear();
        tx.objectStore(STORE_ENVELOPES).clear();
        await txDone(tx);
      } catch {
        // best-effort
      }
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

export const cloudCache = createCloudCache();
