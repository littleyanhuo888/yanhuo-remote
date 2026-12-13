import { describe, expect, it } from 'vitest';
import type { JournalEvent } from './types';
import {
  INLINE_PAYLOAD_CACHE_MAX_CHARS,
  MemorySessionCache,
  SESSION_BYTES_SOFT_CAP,
  SESSION_EVENTS_SOFT_CAP,
  mergeCacheEvents,
  normalizeEventForCache,
  openSessionCache,
} from './idbCache';

function makeEvent(seq: number, overrides?: Partial<JournalEvent>): JournalEvent {
  return {
    sessionId: 'sess-1',
    seq,
    eventType: 'agent_message',
    payloadJson: JSON.stringify({ kind: 'agent_message', text: `msg-${seq}` }),
    createdAt: 1_700_000_000_000 + seq,
    ...overrides,
  };
}

function makeEventRange(from: number, to: number, overrides?: Partial<JournalEvent>): JournalEvent[] {
  const events: JournalEvent[] = [];
  for (let seq = from; seq <= to; seq += 1) {
    events.push(makeEvent(seq, overrides));
  }
  return events;
}

describe('normalizeEventForCache', () => {
  it('剥离 legacy largeBlobPath,绝不许路径字段进缓存', () => {
    const event = makeEvent(1, { largeBlobPath: 'C:\\Users\\x\\secret\\blob.bin' });
    const normalized = normalizeEventForCache(event);
    expect(normalized).not.toBeNull();
    expect(normalized).not.toHaveProperty('largeBlobPath');
    expect(JSON.stringify(normalized)).not.toContain('C:\\');
  });

  it('hasBlob 事件剥离正文但保留元数据(hasBlob 标记不丢)', () => {
    const normalized = normalizeEventForCache(makeEvent(2, { hasBlob: true, payloadJson: '{"big":true}' }));
    expect(normalized).not.toBeNull();
    expect(normalized!.payloadJson).toBe('');
    expect(normalized!.hasBlob).toBe(true);
    expect(normalized!.seq).toBe(2);
    expect(normalized!.eventType).toBe('agent_message');
  });

  it('oversized inline payload 剥离并升级标记为 hasBlob=true(journal.blob 可取回)', () => {
    const big = 'x'.repeat(INLINE_PAYLOAD_CACHE_MAX_CHARS + 10);
    const normalized = normalizeEventForCache(makeEvent(3, { payloadJson: big }));
    expect(normalized).not.toBeNull();
    expect(normalized!.payloadJson).toBe('');
    expect(normalized!.hasBlob).toBe(true);
  });

  it('小 inline payload 原样保留', () => {
    const event = makeEvent(4);
    const normalized = normalizeEventForCache(event);
    expect(normalized!.payloadJson).toBe(event.payloadJson);
    expect(normalized!.hasBlob).toBeUndefined();
  });

  it('非法事件(缺 seq/eventType)返回 null', () => {
    expect(normalizeEventForCache({} as JournalEvent)).toBeNull();
    expect(normalizeEventForCache(makeEvent(0))).toBeNull();
    expect(normalizeEventForCache(makeEvent(-3))).toBeNull();
  });
});

describe('mergeCacheEvents', () => {
  it('按 seq 去重、升序,同 seq 优先保留 payload 非空者', () => {
    const existing = [makeEvent(1), makeEvent(2, { hasBlob: true, payloadJson: '' })];
    const incoming = [makeEvent(2, { payloadJson: '{"full":true}' }), makeEvent(3)];
    const merged = mergeCacheEvents(existing, incoming);
    expect(merged.events.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(merged.events[1].payloadJson).toBe('{"full":true}');
  });

  it('条数上界:超出后保留尾部较新事件并标记 trimmed', () => {
    const incoming = makeEventRange(1, SESSION_EVENTS_SOFT_CAP + 100);
    const merged = mergeCacheEvents([], incoming);
    expect(merged.events.length).toBe(SESSION_EVENTS_SOFT_CAP);
    expect(merged.events[0].seq).toBe(101);
    expect(merged.events[merged.events.length - 1].seq).toBe(SESSION_EVENTS_SOFT_CAP + 100);
    expect(merged.trimmed).toBe(true);
  });

  it('字节上界:超大事件集合按字节裁到上限内,保留尾部', () => {
    // 每个事件 payload 30KiB 字符 ≈ 60KiB 字节,100 个 ≈ 6MiB,必然触发字节裁剪。
    const bigPayload = 'y'.repeat(30 * 1024);
    const incoming = makeEventRange(1, 100, { payloadJson: bigPayload });
    const merged = mergeCacheEvents([], incoming);
    expect(merged.bytesEstimate).toBeLessThanOrEqual(SESSION_BYTES_SOFT_CAP);
    expect(merged.events.length).toBeLessThan(100);
    expect(merged.events.length).toBeGreaterThan(0);
    // 保留的必须是尾部连续较新事件。
    expect(merged.events[merged.events.length - 1].seq).toBe(100);
    for (let index = 1; index < merged.events.length; index += 1) {
      expect(merged.events[index].seq).toBe(merged.events[index - 1].seq + 1);
    }
    expect(merged.trimmed).toBe(true);
  });
});

describe('MemorySessionCache', () => {
  it('upsert/read 往返:事件升序、meta 字段正确', async () => {
    const cache = new MemorySessionCache();
    await cache.upsertEvents('host-a', 'sess-1', [makeEvent(3), makeEvent(1), makeEvent(2)]);
    const snapshot = await cache.readSession('host-a', 'sess-1');
    expect(snapshot).not.toBeNull();
    expect(snapshot!.events.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(snapshot!.meta.oldestSeq).toBe(1);
    expect(snapshot!.meta.lastSeq).toBe(3);
    expect(snapshot!.meta.eventCount).toBe(3);
    // oldestSeq=1 → 之前不可能再有事件。
    expect(snapshot!.meta.hasEarlier).toBe(false);
  });

  it('oldestSeq>1 且无权威分页信息时默认 hasEarlier=true(seq 连续性推断)', async () => {
    const cache = new MemorySessionCache();
    await cache.upsertEvents('host-a', 'sess-1', makeEventRange(50, 60));
    const meta = await cache.readMeta('host-a', 'sess-1');
    expect(meta!.hasEarlier).toBe(true);
  });

  it('显式 hasEarlier 提示优先(journal.before 权威分页前沿)', async () => {
    const cache = new MemorySessionCache();
    await cache.upsertEvents('host-a', 'sess-1', makeEventRange(50, 60), { hasEarlier: false });
    const meta = await cache.readMeta('host-a', 'sess-1');
    expect(meta!.hasEarlier).toBe(false);
  });

  it('裁剪发生后 hasEarlier 恒为 true(被丢弃的更旧事件确实存在)', async () => {
    const cache = new MemorySessionCache();
    await cache.upsertEvents('host-a', 'sess-1', makeEventRange(1, SESSION_EVENTS_SOFT_CAP + 50), { hasEarlier: false });
    const meta = await cache.readMeta('host-a', 'sess-1');
    expect(meta!.hasEarlier).toBe(true);
    expect(meta!.eventCount).toBe(SESSION_EVENTS_SOFT_CAP);
    expect(meta!.oldestSeq).toBe(51);
  });

  it('host+session 维度隔离:同 sessionId 不同 host 互不干扰', async () => {
    const cache = new MemorySessionCache();
    await cache.upsertEvents('host-a', 'sess-1', makeEventRange(1, 5));
    await cache.upsertEvents('host-b', 'sess-1', makeEventRange(10, 12));
    const a = await cache.readSession('host-a', 'sess-1');
    const b = await cache.readSession('host-b', 'sess-1');
    expect(a!.events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(b!.events.map((event) => event.seq)).toEqual([10, 11, 12]);
  });

  it('clearSession 只删目标会话,clearAll 清空全部', async () => {
    const cache = new MemorySessionCache();
    await cache.upsertEvents('host-a', 'sess-1', makeEventRange(1, 3));
    await cache.upsertEvents('host-a', 'sess-2', makeEventRange(1, 3, { sessionId: 'sess-2' }));
    await cache.clearSession('host-a', 'sess-1');
    expect(await cache.readSession('host-a', 'sess-1')).toBeNull();
    expect(await cache.readSession('host-a', 'sess-2')).not.toBeNull();
    await cache.clearAll();
    expect(await cache.readSession('host-a', 'sess-2')).toBeNull();
  });

  it('prune 按 updatedAt LRU 裁剪到上限,保留最近触碰的会话', async () => {
    const cache = new MemorySessionCache();
    for (let index = 0; index < 55; index += 1) {
      // 顺序写入,updatedAt 单调;最老的 5 个应被裁掉。
      // eslint-disable-next-line no-await-in-loop
      await cache.upsertEvents('host-a', `sess-${index}`, makeEventRange(1, 2, { sessionId: `sess-${index}` }));
      // 保证 updatedAt 严格递增。
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    await cache.prune(50);
    expect(await cache.readSession('host-a', 'sess-0')).toBeNull();
    expect(await cache.readSession('host-a', 'sess-4')).toBeNull();
    expect(await cache.readSession('host-a', 'sess-5')).not.toBeNull();
    expect(await cache.readSession('host-a', 'sess-54')).not.toBeNull();
  });

  it('readSession 触碰 updatedAt:正在查看的会话 LRU 优先级提升', async () => {
    const cache = new MemorySessionCache();
    await cache.upsertEvents('host-a', 'sess-old', makeEventRange(1, 2));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await cache.upsertEvents('host-a', 'sess-new', makeEventRange(1, 2));
    const before = (await cache.readMeta('host-a', 'sess-old'))!.updatedAt;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await cache.readSession('host-a', 'sess-old');
    const after = (await cache.readMeta('host-a', 'sess-old'))!.updatedAt;
    expect(after).toBeGreaterThan(before);
  });

  it('所有 API 返回 Promise 且不抛异常(空读/重复清理)', async () => {
    const cache = new MemorySessionCache();
    await expect(cache.readSession('nope', 'nope')).resolves.toBeNull();
    await expect(cache.readMeta('nope', 'nope')).resolves.toBeNull();
    await expect(cache.clearSession('nope', 'nope')).resolves.toBeUndefined();
    await expect(cache.clearAll()).resolves.toBeUndefined();
    await expect(cache.prune()).resolves.toBeUndefined();
    await expect(cache.upsertEvents('h', 's', [])).resolves.not.toBeNull();
  });
});

describe('openSessionCache', () => {
  it('jsdom 无 IndexedDB 时自动降级内存后端,接口一致', async () => {
    const cache = await openSessionCache();
    expect(cache.backend).toBe('memory');
    await cache.upsertEvents('host-a', 'sess-1', makeEventRange(1, 3));
    const snapshot = await cache.readSession('host-a', 'sess-1');
    expect(snapshot!.events.length).toBe(3);
    cache.close();
  });
});
