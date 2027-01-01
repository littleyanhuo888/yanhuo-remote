import { describe, expect, it, vi } from 'vitest';
import {
  createIndexedOutboxStore,
  createMemoryOutboxStore,
  createOfflineOutbox,
  createPromptOutboxSender,
  outboxDbName,
  type OutboxPromptTransport,
  type OutboxRecord,
  type OutboxStore,
} from './offlineOutbox';
import { CloudProcedureMissingError } from './cloud';

function makeOutbox(overrides: Partial<Parameters<typeof createOfflineOutbox>[0]> = {}) {
  let seq = 0;
  let clock = 1_000;
  return createOfflineOutbox({
    userId: 'user-a',
    disableIndexedDB: true,
    mintId: () => `id-${++seq}`,
    now: () => ++clock,
    ...overrides,
  });
}

function promptInput(text: string, overrides: Record<string, unknown> = {}) {
  return { hostId: 'h1', sessionId: 's1', text, ...overrides };
}

describe('offlineOutbox enqueue (durable write before send)', () => {
  it('persists the full RFC record shape before any send attempt', async () => {
    const outbox = makeOutbox();
    const record = await outbox.enqueuePrompt(promptInput('hello'));
    expect(record.userId).toBe('user-a');
    expect(record.hostId).toBe('h1');
    expect(record.sessionId).toBe('s1');
    expect(record.kind).toBe('prompt');
    expect(record.state).toBe('queued');
    expect(record.attempts).toBe(0);
    expect(record.lastError).toBeNull();
    expect(record.createdAt).toBeGreaterThan(0);
    // prompt 的 clientId 与 commandId 同值(镜像 transport.prompt 线格式)。
    expect(record.clientId).toBeTruthy();
    expect(record.commandId).toBe(record.clientId);
    expect((record.payload as { text: string }).text).toBe('hello');

    const listed = await outbox.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.outboxId).toBe(record.outboxId);
    outbox.close();
  });

  it('keeps images in the payload with only the durable subset of fields', async () => {
    const outbox = makeOutbox();
    await outbox.enqueuePrompt(
      promptInput('with image', {
        images: [{ name: 'a.png', mimeType: 'image/png', size: 10, base64: 'YQ==', width: 2, height: 3 }],
      }),
    );
    const [record] = await outbox.list();
    const payload = record?.payload as { images?: Array<Record<string, unknown>> };
    expect(payload.images).toHaveLength(1);
    expect(payload.images?.[0]?.base64).toBe('YQ==');
    expect(payload.images?.[0]?.previewUrl).toBeUndefined();
    outbox.close();
  });

  it('fails enqueue when the durable write itself fails', async () => {
    const brokenStore: OutboxStore = {
      loadAll: async () => [],
      put: async () => {
        throw new Error('quota exceeded');
      },
      remove: async () => undefined,
      clear: async () => undefined,
    };
    const outbox = makeOutbox({ store: brokenStore, disableIndexedDB: false });
    await expect(outbox.enqueuePrompt(promptInput('x'))).rejects.toThrow('quota exceeded');
    outbox.close();
  });
});

describe('offlineOutbox flush replay', () => {
  it('replays strictly in createdAt order and deletes sent records', async () => {
    const outbox = makeOutbox();
    await outbox.enqueuePrompt(promptInput('first'));
    await outbox.enqueuePrompt(promptInput('second'));
    await outbox.enqueuePrompt(promptInput('third'));

    const sent: string[] = [];
    await outbox.flush(async (record) => {
      sent.push((record.payload as { text: string }).text);
    });

    expect(sent).toEqual(['first', 'second', 'third']);
    expect(await outbox.list()).toHaveLength(0);
    outbox.close();
  });

  it('replays the original commandId/clientId unchanged (server idempotency)', async () => {
    const outbox = makeOutbox();
    const original = await outbox.enqueuePrompt(promptInput('hello'));
    const seen: OutboxRecord[] = [];
    await outbox.flush(async (record) => {
      seen.push(record);
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.commandId).toBe(original.commandId);
    expect(seen[0]?.clientId).toBe(original.clientId);
    outbox.close();
  });

  it('marks failures with lastError, increments attempts and continues with later records', async () => {
    const outbox = makeOutbox();
    await outbox.enqueuePrompt(promptInput('fails'));
    await outbox.enqueuePrompt(promptInput('survives'));

    const sent: string[] = [];
    await outbox.flush(async (record) => {
      const text = (record.payload as { text: string }).text;
      if (text === 'fails') {
        throw new Error('network offline');
      }
      sent.push(text);
    });

    expect(sent).toEqual(['survives']);
    const rows = await outbox.list();
    expect(rows).toHaveLength(1);
    // RFC §5.2:瞬时失败留在 queued 等恢复重放,而非停靠 failed;
    // attempts 已消耗,lastError 如实记录最近一次失败原因。
    expect(rows[0]?.state).toBe('queued');
    expect(rows[0]?.attempts).toBe(1);
    expect(rows[0]?.lastError).toBe('network offline');
    expect((rows[0]?.payload as { text: string }).text).toBe('fails');
    outbox.close();
  });

  it('transient failures replay on the next recovery flush without user action', async () => {
    const outbox = makeOutbox();
    await outbox.enqueuePrompt(promptInput('offline-first'));
    let calls = 0;
    await outbox.flush(async () => {
      calls += 1;
      throw new Error('network offline');
    });
    expect((await outbox.list())[0]?.state).toBe('queued');
    // 同一 flush 内不得 tight-loop 重试:投递恰好一次。
    expect(calls).toBe(1);

    // 网络恢复后的下一次 flush 自动重放(无需用户 retry)。
    const sent: string[] = [];
    await outbox.flush(async (row) => {
      sent.push((row.payload as { text: string }).text);
    });
    expect(sent).toEqual(['offline-first']);
    expect(await outbox.list()).toHaveLength(0);
    outbox.close();
  });

  it('parks as failed after the attempts budget is exhausted', async () => {
    const outbox = makeOutbox();
    await outbox.enqueuePrompt(promptInput('doomed'));
    for (let i = 0; i < 5; i += 1) {
      await outbox.flush(async () => {
        throw new Error('still offline');
      });
    }
    const rows = await outbox.list();
    expect(rows[0]?.state).toBe('failed');
    expect(rows[0]?.attempts).toBe(5);
    // 预算耗尽后 flush 不再自动投递。
    const send = vi.fn(async () => undefined);
    await outbox.flush(send);
    expect(send).not.toHaveBeenCalled();
    outbox.close();
  });

  it('retries records that crashed mid-send (inflight at load)', async () => {
    const store = createMemoryOutboxStore();
    const stuck: OutboxRecord = {
      outboxId: 'stuck-1',
      userId: 'user-a',
      hostId: 'h1',
      sessionId: 's1',
      clientId: 'c1',
      commandId: 'c1',
      kind: 'prompt',
      payload: { text: 'crashed mid-send' },
      createdAt: 5,
      state: 'inflight',
      attempts: 1,
      lastError: null,
    };
    await store.put(stuck);
    const outbox = makeOutbox({ store, disableIndexedDB: false });

    const sent: string[] = [];
    await outbox.flush(async (record) => {
      sent.push((record.payload as { text: string }).text);
    });
    expect(sent).toEqual(['crashed mid-send']);
    expect(await outbox.list()).toHaveLength(0);
    outbox.close();
  });

  it('does not send records that exhausted their attempt budget', async () => {
    const store = createMemoryOutboxStore();
    const stuck: OutboxRecord = {
      outboxId: 'stuck-2',
      userId: 'user-a',
      hostId: 'h1',
      sessionId: 's1',
      clientId: 'c1',
      commandId: 'c1',
      kind: 'prompt',
      payload: { text: 'permanently broken' },
      createdAt: 5,
      state: 'failed',
      attempts: 5,
      lastError: 'boom',
    };
    await store.put(stuck);
    const outbox = makeOutbox({ store, disableIndexedDB: false });

    const send = vi.fn(async () => undefined);
    await outbox.flush(send);
    expect(send).not.toHaveBeenCalled();
    outbox.close();
  });

  it('parks permanently-failing records immediately (missing procedure)', async () => {
    const outbox = makeOutbox();
    await outbox.enqueuePrompt(promptInput('x'));
    await outbox.flush(async () => {
      throw new CloudProcedureMissingError('主机不支持该功能', 'prompt');
    });
    const [record] = await outbox.list();
    expect(record?.state).toBe('failed');
    expect(record?.attempts).toBeGreaterThanOrEqual(5);
    // 后续 flush 不再自动投递它。
    const send = vi.fn(async () => undefined);
    await outbox.flush(send);
    expect(send).not.toHaveBeenCalled();
    outbox.close();
  });

  it('picks up records enqueued while a flush is running', async () => {
    const outbox = makeOutbox();
    await outbox.enqueuePrompt(promptInput('first'));
    const sent: string[] = [];
    await outbox.flush(async (record) => {
      const text = (record.payload as { text: string }).text;
      sent.push(text);
      if (text === 'first') {
        await outbox.enqueuePrompt(promptInput('second'));
      }
    });
    expect(sent).toEqual(['first', 'second']);
    expect(await outbox.list()).toHaveLength(0);
    outbox.close();
  });

  it('shares one in-flight flush across concurrent callers', async () => {
    const outbox = makeOutbox();
    await outbox.enqueuePrompt(promptInput('x'));
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const send = async () => {
      calls += 1;
      await gate;
    };
    const first = outbox.flush(send);
    const second = outbox.flush(send);
    release();
    await Promise.all([first, second]);
    expect(calls).toBe(1);
    outbox.close();
  });

  it('drops records belonging to a different user instead of sending them', async () => {
    const store = createMemoryOutboxStore();
    await store.put({
      outboxId: 'foreign',
      userId: 'user-b',
      hostId: 'h1',
      sessionId: 's1',
      clientId: 'c',
      commandId: 'c',
      kind: 'prompt',
      payload: { text: 'not mine' },
      createdAt: 1,
      state: 'queued',
      attempts: 0,
      lastError: null,
    });
    const outbox = makeOutbox({ store, disableIndexedDB: false });
    const send = vi.fn(async () => undefined);
    await outbox.flush(send);
    expect(send).not.toHaveBeenCalled();
    expect(await outbox.list()).toHaveLength(0);
    outbox.close();
  });
});

describe('offlineOutbox retry/cancel semantics', () => {
  it('retry resets a failed record to queued with zero attempts', async () => {
    const outbox = makeOutbox();
    const record = await outbox.enqueuePrompt(promptInput('x'));
    await outbox.flush(async () => {
      // 永久性错误(procedure missing)首败即停靠 failed——retry/cancel 语义
      // 面向终态记录;瞬时错误留在 queued 不构成 retry 前提。
      const error = new Error('procedure missing');
      error.name = 'CloudProcedureMissingError';
      throw error;
    });
    expect((await outbox.list())[0]?.state).toBe('failed');

    expect(await outbox.retry(record.outboxId)).toBe(true);
    const [after] = await outbox.list();
    expect(after?.state).toBe('queued');
    expect(after?.attempts).toBe(0);
    expect(after?.lastError).toBeNull();

    const sent: string[] = [];
    await outbox.flush(async (row) => {
      sent.push((row.payload as { text: string }).text);
    });
    expect(sent).toEqual(['x']);
    outbox.close();
  });

  it('retry returns false for records that are not failed', async () => {
    const outbox = makeOutbox();
    const record = await outbox.enqueuePrompt(promptInput('x'));
    expect(await outbox.retry(record.outboxId)).toBe(false);
    expect(await outbox.retry('nonexistent')).toBe(false);
    outbox.close();
  });

  it('cancel removes queued records before they are sent', async () => {
    const outbox = makeOutbox();
    const record = await outbox.enqueuePrompt(promptInput('x'));
    expect(await outbox.cancel(record.outboxId)).toBe(true);
    expect(await outbox.list()).toHaveLength(0);
    const send = vi.fn(async () => undefined);
    await outbox.flush(send);
    expect(send).not.toHaveBeenCalled();
    outbox.close();
  });

  it('cancel removes failed records', async () => {
    const outbox = makeOutbox();
    const record = await outbox.enqueuePrompt(promptInput('x'));
    await outbox.flush(async () => {
      throw new Error('offline');
    });
    expect(await outbox.cancel(record.outboxId)).toBe(true);
    expect(await outbox.list()).toHaveLength(0);
    outbox.close();
  });

  it('cancel refuses while the record is actively being sent', async () => {
    const outbox = makeOutbox();
    const record = await outbox.enqueuePrompt(promptInput('x'));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const sendEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const flushPromise = outbox.flush(async () => {
      entered();
      await gate;
    });
    // 确定性同步:send 真正开始后,cancel 必须拒绝(字节可能已到服务端)。
    await sendEntered;
    expect(await outbox.cancel(record.outboxId)).toBe(false);
    release();
    await flushPromise;
    expect(await outbox.list()).toHaveLength(0);
    outbox.close();
  });

  it('cancel returns false for unknown records', async () => {
    const outbox = makeOutbox();
    expect(await outbox.cancel('nope')).toBe(false);
    outbox.close();
  });
});

describe('offlineOutbox namespace + persistence honesty', () => {
  it('clearNamespace wipes every record of the user', async () => {
    const outbox = makeOutbox();
    await outbox.enqueuePrompt(promptInput('a'));
    await outbox.enqueuePrompt(promptInput('b'));
    await outbox.clearNamespace();
    expect(await outbox.list()).toHaveLength(0);
    outbox.close();
  });

  it('reports memory persistence when IndexedDB is disabled', async () => {
    const outbox = makeOutbox();
    expect(await outbox.persistence()).toBe('memory');
    outbox.close();
  });

  it('reports custom persistence for injected stores', async () => {
    const outbox = makeOutbox({ store: createMemoryOutboxStore(), disableIndexedDB: false });
    expect(await outbox.persistence()).toBe('custom');
    outbox.close();
  });

  it('namespaces database names per user', () => {
    expect(outboxDbName('user-a')).not.toBe(outboxDbName('user-b'));
    expect(outboxDbName('user-a')).toContain('user-a');
  });

  it('indexed store falls back to memory mode when IndexedDB is unavailable', async () => {
    const store = createIndexedOutboxStore('user-a', { disableIndexedDB: true });
    await store.put({
      outboxId: 'r1',
      userId: 'user-a',
      hostId: 'h1',
      sessionId: 's1',
      clientId: 'c',
      commandId: 'c',
      kind: 'prompt',
      payload: { text: 'x' },
      createdAt: 1,
      state: 'queued',
      attempts: 0,
      lastError: null,
    });
    expect(store.mode()).toBe('memory');
    const rows = await store.loadAll();
    expect(rows).toHaveLength(1);
    await store.remove('r1');
    expect(await store.loadAll()).toHaveLength(0);
    store.close?.();
  });

  it('notifies subscribers on enqueue, flush state changes and clear', async () => {
    const outbox = makeOutbox();
    let notifications = 0;
    const unsubscribe = outbox.subscribe(() => {
      notifications += 1;
    });
    await outbox.enqueuePrompt(promptInput('x'));
    expect(notifications).toBe(1);
    await outbox.flush(async () => undefined);
    // inflight 标记 + 删除各一次。
    expect(notifications).toBeGreaterThanOrEqual(3);
    unsubscribe();
    const before = notifications;
    await outbox.enqueuePrompt(promptInput('y'));
    expect(notifications).toBe(before);
    outbox.close();
  });
});

describe('createPromptOutboxSender', () => {
  function fakeTransport() {
    const calls: Array<{ hostId: string; sessionId: string; text: string; images: unknown[]; clientId?: string }> = [];
    const transport: OutboxPromptTransport = {
      async prompt(hostId, sessionId, text, images = [], clientId) {
        calls.push({ hostId, sessionId, text, images, clientId });
      },
    };
    return { transport, calls };
  }

  it('replays prompts through transport.prompt with the stored clientId', async () => {
    const { transport, calls } = fakeTransport();
    const sender = createPromptOutboxSender(transport);
    await sender({
      outboxId: 'o1',
      userId: 'user-a',
      hostId: 'h1',
      sessionId: 's1',
      clientId: 'stable-client',
      commandId: 'stable-client',
      kind: 'prompt',
      payload: { text: 'replayed' },
      createdAt: 1,
      state: 'inflight',
      attempts: 1,
      lastError: null,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ hostId: 'h1', sessionId: 's1', text: 'replayed', clientId: 'stable-client' });
    expect(calls[0]?.images).toHaveLength(0);
  });

  it('rebuilds image attachments for the upload pipeline', async () => {
    const { transport, calls } = fakeTransport();
    const sender = createPromptOutboxSender(transport);
    await sender({
      outboxId: 'o1',
      userId: 'user-a',
      hostId: 'h1',
      sessionId: 's1',
      clientId: 'c',
      commandId: 'c',
      kind: 'prompt',
      payload: { text: '', images: [{ name: 'a.png', mimeType: 'image/png', size: 3, base64: 'YQ==', width: 4, height: 5 }] },
      createdAt: 1,
      state: 'inflight',
      attempts: 1,
      lastError: null,
    });
    const image = calls[0]?.images[0] as { base64: string; mimeType: string; name: string; size: number; width: number; height: number };
    expect(image.base64).toBe('YQ==');
    expect(image.mimeType).toBe('image/png');
    expect(image.width).toBe(4);
    expect(image.height).toBe(5);
  });

  it('rejects unknown kinds and corrupt payloads honestly', async () => {
    const { transport } = fakeTransport();
    const sender = createPromptOutboxSender(transport);
    const base = {
      outboxId: 'o1',
      userId: 'user-a',
      hostId: 'h1',
      sessionId: 's1',
      clientId: 'c',
      commandId: 'c',
      createdAt: 1,
      state: 'inflight' as const,
      attempts: 1,
      lastError: null,
    };
    await expect(sender({ ...base, kind: 'approval', payload: {} })).rejects.toThrow('未知 outbox 类型');
    await expect(sender({ ...base, kind: 'prompt', payload: null })).rejects.toThrow('载荷损坏');
  });
});


describe('offlineOutbox cancel race + send timeout (R3 regressions)', () => {
  it('cancel of a batch-materialized record prevents its delivery', async () => {
    const outbox = makeOutbox();
    await outbox.enqueuePrompt(promptInput('A'));
    const second = await outbox.enqueuePrompt(promptInput('B'));

    // A 的 send 阻塞在 gate 上;此时 cancel(B)——B 已在 pending 快照中,
    // 修复后的发送前重查必须拦截,绝不让"已取消"成为假象。
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let markAEntered: () => void = () => {};
    const aEntered = new Promise<void>((resolve) => {
      markAEntered = resolve;
    });
    const sent: string[] = [];
    const flushPromise = outbox.flush(async (row) => {
      const text = (row.payload as { text: string }).text;
      if (text === 'A') {
        markAEntered();
        await gate;
      }
      sent.push(text);
    });
    // 等 A 真正进入 send(inflight)后再 cancel B——此时 B 只在 pending 快照里,
    // 正是重查要拦截的窗口。
    await aEntered;
    expect(await outbox.cancel(second.outboxId)).toBe(true);
    releaseGate();
    await flushPromise;
    expect(sent).toEqual(['A']);
    outbox.close();
  });

  it('a hung send times out instead of deadlocking the whole outbox', async () => {
    const outbox = makeOutbox({ sendTimeoutMs: 30 });
    await outbox.enqueuePrompt(promptInput('hangs'));
    await outbox.enqueuePrompt(promptInput('after'));

    const sent: string[] = [];
    let firstSend = true;
    // 注入 30ms 超时(真实定时器):挂死投递按瞬时失败留 queued,
    // 后续记录照常投递,flush 链不瘫痪。
    await outbox.flush(async (row) => {
      const text = (row.payload as { text: string }).text;
      if (firstSend && text === 'hangs') {
        firstSend = false;
        return new Promise<void>(() => {}); // 永不 resolve:半开连接模拟
      }
      sent.push(text);
    });
    expect(sent).toEqual(['after']);
    const rows = await outbox.list();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.state).toBe('queued');
    outbox.close();
  });
});
