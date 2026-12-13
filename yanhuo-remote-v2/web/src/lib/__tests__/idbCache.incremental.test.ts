import { describe, expect, it } from 'vitest';
import type { JournalEvent } from '../types';
import {
  INLINE_PAYLOAD_CACHE_MAX_CHARS,
  MemorySessionCache,
  mergeCacheEvents,
  normalizeEventForCache,
  sessionCacheKey,
} from '../idbCache';

function makeEvent(seq: number, overrides?: Partial<JournalEvent>): JournalEvent {
  return {
    sessionId: 'sess-target',
    seq,
    eventType: 'agent_message',
    payloadJson: JSON.stringify({ kind: 'agent_message', text: `msg-${seq}` }),
    createdAt: 1_700_000_000_000 + seq,
    ...overrides,
  };
}

function makeRange(from: number, to: number, sessionId = 'sess-target'): JournalEvent[] {
  const events: JournalEvent[] = [];
  for (let seq = from; seq <= to; seq += 1) {
    events.push(makeEvent(seq, { sessionId }));
  }
  return events;
}

describe('idbCache 增量契约 · normalize/merge 边界', () => {
  it('sessionCacheKey 使用 JSON 数组编码:含引号/逗号的 host/session 组合无拼接碰撞', () => {
    const first = sessionCacheKey('a","b', 'c');
    const second = sessionCacheKey('a', 'b","c');
    expect(first).toBe(JSON.stringify(['a","b', 'c']));
    expect(second).toBe(JSON.stringify(['a', 'b","c']));
    expect(first).not.toBe(second);
  });

  it('normalizeEventForCache 返回全新对象且不改入参;turnId 保留、非法 createdAt 归零', () => {
    const original = makeEvent(7, {
      turnId: 'turn-1',
      createdAt: Number.NaN,
      largeBlobPath: 'D:\\secret\\blob.bin',
    });
    const before = JSON.stringify(original);
    const normalized = normalizeEventForCache(original);
    expect(JSON.stringify(original)).toBe(before);
    expect(normalized).not.toBe(original);
    expect(normalized?.turnId).toBe('turn-1');
    expect(normalized?.createdAt).toBe(0);
    expect(normalized).not.toHaveProperty('largeBlobPath');
    expect(original.largeBlobPath).toBe('D:\\secret\\blob.bin');
  });

  it('inline payload 长度边界精确:等于上限保留,超过上限剥离为 blob 占位', () => {
    const exact = normalizeEventForCache(makeEvent(1, { payloadJson: 'x'.repeat(INLINE_PAYLOAD_CACHE_MAX_CHARS) }));
    expect(exact?.payloadJson).toHaveLength(INLINE_PAYLOAD_CACHE_MAX_CHARS);
    expect(exact?.hasBlob).toBeUndefined();

    const over = normalizeEventForCache(makeEvent(2, { payloadJson: 'x'.repeat(INLINE_PAYLOAD_CACHE_MAX_CHARS + 1) }));
    expect(over?.payloadJson).toBe('');
    expect(over?.hasBlob).toBe(true);
  });

  it('同 seq 水化优先级是对称的:已有完整正文不会被后来的空占位覆盖', () => {
    const full = makeEvent(9, { payloadJson: '{"full":true}' });
    const emptyBlob = makeEvent(9, { payloadJson: '', hasBlob: true });
    const merged = mergeCacheEvents([full], [emptyBlob]);
    expect(merged.events).toHaveLength(1);
    expect(merged.events[0].payloadJson).toBe('{"full":true}');
    expect(merged.events[0].hasBlob).toBeUndefined();
  });

  it('同 seq 两边都有正文时保持先来不可变语义,不用后到内容覆盖历史', () => {
    const first = makeEvent(10, { payloadJson: '{"v":1}' });
    const second = makeEvent(10, { payloadJson: '{"v":2}' });
    const merged = mergeCacheEvents([first], [second]);
    expect(merged.events).toHaveLength(1);
    expect(merged.events[0].payloadJson).toBe('{"v":1}');
  });
});

describe('idbCache 增量契约 · MemorySessionCache 隔离与前沿语义', () => {
  it('upsert 防御性过滤其他 sessionId 的事件,避免调用方串会话污染缓存', async () => {
    const cache = new MemorySessionCache();
    await cache.upsertEvents('host-a', 'sess-target', [
      makeEvent(1),
      makeEvent(2, { sessionId: 'sess-other' }),
      makeEvent(3),
    ]);
    const target = await cache.readSession('host-a', 'sess-target');
    const other = await cache.readSession('host-a', 'sess-other');
    expect(target?.events.map((event) => event.seq)).toEqual([1, 3]);
    expect(other).toBeNull();
  });

  it('含特殊字符的 host/session 键真实隔离,不发生 JSON 拼接碰撞', async () => {
    const cache = new MemorySessionCache();
    const hostA = 'a","b';
    const hostB = 'a';
    const sessionA = 'c';
    const sessionB = 'b","c';
    await cache.upsertEvents(hostA, sessionA, makeRange(1, 2, sessionA));
    await cache.upsertEvents(hostB, sessionB, makeRange(8, 9, sessionB));
    expect((await cache.readSession(hostA, sessionA))?.events.map((event) => event.seq)).toEqual([1, 2]);
    expect((await cache.readSession(hostB, sessionB))?.events.map((event) => event.seq)).toEqual([8, 9]);
  });

  it('无新提示时沿用旧 hasEarlier 权威状态;显式 false 不会被后续追加误改', async () => {
    const cache = new MemorySessionCache();
    await cache.upsertEvents('host-a', 'sess-target', makeRange(50, 60), { hasEarlier: false });
    expect((await cache.readMeta('host-a', 'sess-target'))?.hasEarlier).toBe(false);
    await cache.upsertEvents('host-a', 'sess-target', makeRange(61, 62));
    const meta = await cache.readMeta('host-a', 'sess-target');
    expect(meta?.oldestSeq).toBe(50);
    expect(meta?.lastSeq).toBe(62);
    expect(meta?.hasEarlier).toBe(false);
  });

  it('无新提示时沿用 true;但一旦缓存覆盖到 seq=1,物理前沿归零为 false', async () => {
    const cache = new MemorySessionCache();
    await cache.upsertEvents('host-a', 'sess-target', makeRange(40, 50), { hasEarlier: true });
    await cache.upsertEvents('host-a', 'sess-target', makeRange(30, 39));
    expect((await cache.readMeta('host-a', 'sess-target'))?.hasEarlier).toBe(true);
    await cache.upsertEvents('host-a', 'sess-target', makeRange(1, 29));
    const meta = await cache.readMeta('host-a', 'sess-target');
    expect(meta?.oldestSeq).toBe(1);
    expect(meta?.hasEarlier).toBe(false);
  });

  it('空批次仍返回一致元数据形状且不抛错', async () => {
    const cache = new MemorySessionCache();
    const meta = await cache.upsertEvents('host-a', 'sess-target', []);
    expect(meta).not.toBeNull();
    expect(meta?.eventCount).toBe(0);
    expect(meta?.oldestSeq).toBe(0);
    expect(meta?.lastSeq).toBe(0);
    expect(meta?.hasEarlier).toBe(false);
    expect((await cache.readSession('host-a', 'sess-target'))?.events).toEqual([]);
  });
});
