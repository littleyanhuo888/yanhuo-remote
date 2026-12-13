import { describe, expect, it, vi } from 'vitest';
import type { ConnectionSettings } from './api';
import { MemorySessionCache } from './idbCache';
import type { HistoryRpcCaller } from './historyLoader';
import { HistoryLoader, sanitizeJournalEvent } from './historyLoader';
import type { JournalBlobResult, JournalBeforeResult, JournalEvent } from './types';

const settings: ConnectionSettings = { relayUrl: 'http://127.0.0.1:4735', ownerToken: 'test-token' };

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

interface MockRpcHandlers {
  journalBefore?: (params: Record<string, unknown>) => JournalBeforeResult;
  journalBlob?: (params: Record<string, unknown>) => JournalBlobResult;
}

function createMockRpc(handlers: MockRpcHandlers): { rpc: HistoryRpcCaller; calls: { method: string; params?: Record<string, unknown> }[] } {
  const calls: { method: string; params?: Record<string, unknown> }[] = [];
  const rpc: HistoryRpcCaller = vi.fn(async (_settings, _hostId, method, params) => {
    calls.push({ method, params });
    if (method === 'journal.before' && handlers.journalBefore) {
      return handlers.journalBefore(params ?? {});
    }
    if (method === 'journal.blob' && handlers.journalBlob) {
      return handlers.journalBlob(params ?? {});
    }
    throw new Error(`未 mock 的 RPC 方法:${method}`);
  }) as HistoryRpcCaller;
  return { rpc, calls };
}

function createLoader(options?: { cache?: MemorySessionCache; rpc?: HistoryRpcCaller; sessionId?: string }): HistoryLoader {
  return new HistoryLoader({
    settings,
    hostId: 'host-a',
    sessionId: options?.sessionId ?? 'sess-1',
    cache: options?.cache ?? new MemorySessionCache(),
    rpc: options?.rpc,
  });
}

describe('sanitizeJournalEvent', () => {
  it('剥离 largeBlobPath:路径字段绝不许进入 UI', () => {
    const dirty = makeEvent(1, { largeBlobPath: 'D:\\blobs\\secret.bin' });
    const clean = sanitizeJournalEvent(dirty);
    expect(clean).not.toBeNull();
    expect(clean).not.toHaveProperty('largeBlobPath');
    expect(JSON.stringify(clean)).not.toContain('blob');
  });

  it('hasBlob:true 且 payloadJson 为空的事件是合法占位,不得当损坏丢弃', () => {
    const placeholder = makeEvent(7, { hasBlob: true, payloadJson: '' });
    const clean = sanitizeJournalEvent(placeholder);
    expect(clean).not.toBeNull();
    expect(clean!.hasBlob).toBe(true);
    expect(clean!.payloadJson).toBe('');
  });

  it('非法形状返回 null', () => {
    expect(sanitizeJournalEvent({} as JournalEvent)).toBeNull();
    expect(sanitizeJournalEvent(makeEvent(0))).toBeNull();
  });
});

describe('HistoryLoader.openSessionHistory + ingestEvents', () => {
  it('空缓存打开:空快照,lastSeq=0(realtime 从头补发),不发任何 RPC', async () => {
    const { rpc, calls } = createMockRpc({});
    const loader = createLoader({ rpc });
    const snapshot = await loader.openSessionHistory();
    expect(snapshot.events).toEqual([]);
    expect(snapshot.lastSeq).toBe(0);
    expect(snapshot.fromCache).toBe(false);
    expect(calls).toEqual([]);
  });

  it('ingest 乱序/重复批次:freshEvents 严格升序去重,快照不乱', async () => {
    const loader = createLoader();
    await loader.openSessionHistory();
    const first = await loader.ingestEvents([makeEvent(3), makeEvent(1), makeEvent(2)]);
    expect(first.freshEvents.map((event) => event.seq)).toEqual([1, 2, 3]);
    // 重复 + 乱序混合:只有 4/5 是新的。
    const second = await loader.ingestEvents([makeEvent(2), makeEvent(5), makeEvent(4), makeEvent(1)]);
    expect(second.freshEvents.map((event) => event.seq)).toEqual([4, 5]);
    expect(second.upgradedEvents).toEqual([]);
    expect(second.snapshot.events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(second.snapshot.lastSeq).toBe(5);
    expect(second.snapshot.eventCount).toBe(5);
  });

  it('同 seq 占位→完整 payload 升级:计入 upgradedEvents 而非 freshEvents', async () => {
    const loader = createLoader();
    await loader.openSessionHistory();
    await loader.ingestEvents([makeEvent(1, { hasBlob: true, payloadJson: '' })]);
    const result = await loader.ingestEvents([makeEvent(1, { payloadJson: '{"full":true}' })]);
    expect(result.freshEvents).toEqual([]);
    expect(result.upgradedEvents.length).toBe(1);
    expect(result.snapshot.events[0].payloadJson).toBe('{"full":true}');
  });

  it('其他会话的事件被过滤,绝不混入时间线', async () => {
    const loader = createLoader();
    await loader.openSessionHistory();
    const result = await loader.ingestEvents([makeEvent(1), makeEvent(2, { sessionId: 'other-session' })]);
    expect(result.freshEvents.map((event) => event.seq)).toEqual([1]);
    expect(result.snapshot.eventCount).toBe(1);
  });

  it('缓存往返:ingest→flush→新实例 open 命中缓存,lastSeq/oldestSeq 正确', async () => {
    const cache = new MemorySessionCache();
    const loader = createLoader({ cache });
    await loader.openSessionHistory();
    await loader.ingestEvents(makeEventRange(50, 80));
    await loader.flush();

    const reopened = createLoader({ cache });
    const snapshot = await reopened.openSessionHistory();
    expect(snapshot.fromCache).toBe(true);
    expect(snapshot.events.map((event) => event.seq)).toEqual(makeEventRange(50, 80).map((event) => event.seq));
    expect(snapshot.lastSeq).toBe(80);
    expect(snapshot.oldestSeq).toBe(50);
    // oldestSeq=50>1 → seq 连续性推断还有更早历史。
    expect(snapshot.hasMore).toBe(true);
  });

  it('时间线从 seq 1 连续时 hasMore=false(之前不可能有事件)', async () => {
    const loader = createLoader();
    await loader.openSessionHistory();
    const result = await loader.ingestEvents(makeEventRange(1, 10));
    expect(result.snapshot.hasMore).toBe(false);
  });

  it('游标连续性:检测到空洞时回退到空洞前最后一个连续 seq(补发不跳空)', async () => {
    const loader = createLoader();
    await loader.openSessionHistory();
    // 手动构造空洞:1,2,3,5,6(缺 4)。
    await loader.ingestEvents([makeEvent(1), makeEvent(2), makeEvent(3), makeEvent(5), makeEvent(6)]);
    const snapshot = loader.snapshot();
    expect(snapshot.lastSeq).toBe(3);
    // 补上空洞后游标推进到最新。
    await loader.ingestEvents([makeEvent(4)]);
    expect(loader.snapshot().lastSeq).toBe(6);
  });

  it('ingest 的事件绝不带 largeBlobPath', async () => {
    const loader = createLoader();
    await loader.openSessionHistory();
    const result = await loader.ingestEvents([makeEvent(1, { largeBlobPath: 'C:\\x\\y.bin' })]);
    expect(result.freshEvents[0]).not.toHaveProperty('largeBlobPath');
    expect(result.snapshot.events[0]).not.toHaveProperty('largeBlobPath');
  });
});

describe('HistoryLoader.loadEarlier', () => {
  it('按 beforeSeq 开区间翻页:升序 freshEvents、hasMore/oldestSeq 正确推进', async () => {
    const { rpc, calls } = createMockRpc({
      journalBefore: (params) => {
        const beforeSeq = params.beforeSeq as number;
        if (beforeSeq === 30) {
          return { sessionId: 'sess-1', events: makeEventRange(10, 29), hasMore: true, oldestSeq: 10, newestSeq: 29 };
        }
        if (beforeSeq === 10) {
          return { sessionId: 'sess-1', events: makeEventRange(1, 9), hasMore: false, oldestSeq: 1, newestSeq: 9 };
        }
        throw new Error(`意外 beforeSeq:${String(beforeSeq)}`);
      },
    });
    const loader = createLoader({ rpc });
    await loader.openSessionHistory();
    await loader.ingestEvents(makeEventRange(30, 50));

    const page1 = await loader.loadEarlier();
    expect(page1.events.map((event) => event.seq)).toEqual(makeEventRange(10, 29).map((event) => event.seq));
    expect(page1.hasMore).toBe(true);
    expect(page1.oldestSeq).toBe(10);
    expect(page1.exhausted).toBe(false);
    // 默认 limit=50,beforeSeq 开区间。
    expect(calls[0].params).toEqual({ sessionId: 'sess-1', limit: 50, beforeSeq: 30 });

    const page2 = await loader.loadEarlier();
    expect(page2.events.map((event) => event.seq)).toEqual(makeEventRange(1, 9).map((event) => event.seq));
    expect(page2.hasMore).toBe(false);
    expect(page2.exhausted).toBe(true);
    expect(calls[1].params).toEqual({ sessionId: 'sess-1', limit: 50, beforeSeq: 10 });
    // 完整时间线 1..50,游标为 50。
    expect(loader.snapshot().lastSeq).toBe(50);
    expect(loader.snapshot().eventCount).toBe(50);
  });

  it('空时间线首次翻页省略 beforeSeq(契约:从最新一页开始)', async () => {
    const { rpc, calls } = createMockRpc({
      journalBefore: () => ({ sessionId: 'sess-1', events: makeEventRange(90, 100), hasMore: true, oldestSeq: 90 }),
    });
    const loader = createLoader({ rpc });
    await loader.openSessionHistory();
    const page = await loader.loadEarlier();
    expect(calls[0].params).toEqual({ sessionId: 'sess-1', limit: 50 });
    expect(calls[0].params).not.toHaveProperty('beforeSeq');
    expect(page.events.length).toBe(11);
    expect(loader.snapshot().oldestSeq).toBe(90);
  });

  it('空页防死循环:events=[] 且 hasMore=true 的停滞页按到底处理', async () => {
    const { rpc, calls } = createMockRpc({
      journalBefore: () => ({ sessionId: 'sess-1', events: [], hasMore: true }),
    });
    const loader = createLoader({ rpc });
    await loader.openSessionHistory();
    await loader.ingestEvents(makeEventRange(30, 50));
    const page = await loader.loadEarlier();
    expect(page.events).toEqual([]);
    expect(page.exhausted).toBe(true);
    expect(page.hasMore).toBe(false);
    // 再次调用不再发 RPC(已到顶)。
    const again = await loader.loadEarlier();
    expect(again.exhausted).toBe(true);
    expect(calls.length).toBe(1);
  });

  it('重叠页无前进防死循环:返回页完全落在已知区间时按到底处理', async () => {
    const { rpc } = createMockRpc({
      // 宿主瑕疵:返回的事件全部 seq>=beforeSeq(开区间外的重叠)。
      journalBefore: () => ({ sessionId: 'sess-1', events: makeEventRange(30, 40), hasMore: true }),
    });
    const loader = createLoader({ rpc });
    await loader.openSessionHistory();
    await loader.ingestEvents(makeEventRange(30, 50));
    const page = await loader.loadEarlier();
    expect(page.events).toEqual([]);
    expect(page.exhausted).toBe(true);
  });

  it('limit 钳制:自定义 pageSize 与上限 200', async () => {
    const { rpc, calls } = createMockRpc({
      journalBefore: () => ({ sessionId: 'sess-1', events: [], hasMore: false }),
    });
    const loader = new HistoryLoader({ settings, hostId: 'host-a', sessionId: 'sess-1', cache: new MemorySessionCache(), rpc, pageSize: 500 });
    await loader.openSessionHistory();
    await loader.ingestEvents(makeEventRange(10, 20));
    await loader.loadEarlier();
    expect(calls[0].params!.limit).toBe(200);
    await loader.loadEarlier(30);
    // 已到顶,不再调用;直接用第一次断言即可。
    expect(calls.length).toBe(1);
  });

  it('翻页结果写回缓存:重开实例可见更早历史', async () => {
    const cache = new MemorySessionCache();
    const { rpc } = createMockRpc({
      journalBefore: () => ({ sessionId: 'sess-1', events: makeEventRange(1, 29), hasMore: false, oldestSeq: 1 }),
    });
    const loader = createLoader({ cache, rpc });
    await loader.openSessionHistory();
    await loader.ingestEvents(makeEventRange(30, 50));
    await loader.loadEarlier();
    await loader.flush();

    const reopened = createLoader({ cache });
    const snapshot = await reopened.openSessionHistory();
    expect(snapshot.oldestSeq).toBe(1);
    expect(snapshot.eventCount).toBe(50);
    expect(snapshot.hasMore).toBe(false);
  });
});

describe('HistoryLoader.fetchBlobPayload', () => {
  function makeChunk(seq: number, offset: number, nextOffset: number, text: string, hasMore: boolean, sizeBytes: number): JournalBlobResult {
    return {
      sessionId: 'sess-1',
      seq,
      eventType: 'agent_message',
      payloadJson: text,
      hasBlob: true,
      createdAt: 1_700_000_000_000 + seq,
      sizeBytes,
      offset,
      nextOffset,
      hasMore,
    };
  }

  it('多片段按 nextOffset 循环拼接后 JSON.parse,并原位升级时间线', async () => {
    const full = JSON.stringify({ kind: 'agent_message', text: '完整正文-含中文与emoji🙂' });
    const cutA = Math.floor(full.length / 3);
    const cutB = Math.floor((full.length * 2) / 3);
    const parts = [full.slice(0, cutA), full.slice(cutA, cutB), full.slice(cutB)];
    const { rpc, calls } = createMockRpc({
      journalBlob: (params) => {
        const offset = (params.offset as number | undefined) ?? 0;
        if (offset === 0) {
          return makeChunk(9, 0, cutA, parts[0], true, full.length);
        }
        if (offset === cutA) {
          return makeChunk(9, cutA, cutB, parts[1], true, full.length);
        }
        return makeChunk(9, cutB, full.length, parts[2], false, full.length);
      },
    });
    const loader = createLoader({ rpc });
    await loader.openSessionHistory();
    await loader.ingestEvents([makeEvent(9, { hasBlob: true, payloadJson: '' })]);
    expect(loader.snapshot().events[0].payloadJson).toBe('');

    const blob = await loader.fetchBlobPayload(9);
    expect(blob.payloadJson).toBe(full);
    expect((blob.payload as { text?: string }).text).toBe('完整正文-含中文与emoji🙂');
    expect(blob.event.payloadJson).toBe(full);
    expect(blob.sizeBytes).toBe(full.length);
    // 三片三次调用,offset 链正确。
    expect(calls.map((call) => call.params?.offset ?? 0)).toEqual([0, cutA, cutB]);
    // 时间线原位升级为完整事件。
    expect(loader.snapshot().events[0].payloadJson).toBe(full);
  });

  it('分页不前进时 reject(防死循环),错误消息不含路径', async () => {
    const { rpc } = createMockRpc({
      journalBlob: () => makeChunk(9, 0, 0, '{}', true, 100),
    });
    const loader = createLoader({ rpc });
    await loader.openSessionHistory();
    await expect(loader.fetchBlobPayload(9)).rejects.toThrow('分页没有前进');
  });

  it('超过 32MiB 硬上限直接 reject,不做无谓拼接', async () => {
    const { rpc, calls } = createMockRpc({
      journalBlob: () => makeChunk(9, 0, 10, 'x'.repeat(10), true, 40 * 1024 * 1024),
    });
    const loader = createLoader({ rpc });
    await loader.openSessionHistory();
    await expect(loader.fetchBlobPayload(9)).rejects.toThrow('32MiB');
    expect(calls.length).toBe(1);
  });

  it('拼接结果非法 JSON 时 reject', async () => {
    const { rpc } = createMockRpc({
      journalBlob: () => makeChunk(9, 0, 5, 'not-json', false, 8),
    });
    const loader = createLoader({ rpc });
    await loader.openSessionHistory();
    await expect(loader.fetchBlobPayload(9)).rejects.toThrow('JSON');
  });

  it('同 seq 并发调用去重共享同一 Promise', async () => {
    let blobCalls = 0;
    const { rpc } = createMockRpc({
      journalBlob: () => {
        blobCalls += 1;
        return makeChunk(9, 0, 2, '{}', false, 2);
      },
    });
    const loader = createLoader({ rpc });
    await loader.openSessionHistory();
    const [a, b] = await Promise.all([loader.fetchBlobPayload(9), loader.fetchBlobPayload(9)]);
    expect(a).toBe(b);
    expect(blobCalls).toBe(1);
  });
});

describe('HistoryLoader 缓存剥离语义', () => {
  it('hasBlob 占位事件写缓存后重开仍是占位(正文不缓存),UI 可按需再拉', async () => {
    const cache = new MemorySessionCache();
    const loader = createLoader({ cache });
    await loader.openSessionHistory();
    // 模拟 blob 正文已物化的完整事件 ingest。
    await loader.ingestEvents([makeEvent(1, { hasBlob: true, payloadJson: '{"huge":"body"}' })]);
    await loader.flush();

    const raw = await cache.readSession('host-a', 'sess-1');
    expect(raw!.events[0].payloadJson).toBe('');
    expect(raw!.events[0].hasBlob).toBe(true);

    const reopened = createLoader({ cache });
    const snapshot = await reopened.openSessionHistory();
    expect(snapshot.events[0].hasBlob).toBe(true);
    expect(snapshot.events[0].payloadJson).toBe('');
  });
});
