import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RealtimeEventSource } from './realtime';
import type { ConnectionSettings } from './api';
import type { JournalEvent } from './types';

const SETTINGS: ConnectionSettings = { relayUrl: 'http://127.0.0.1:4735', ownerToken: 'yh_owner_secret' };
const HOST = 'host-1';
const SESSION = 'session-1';

/* ═══════════════════ 测试 harness ═══════════════════ */

/** 可编程的 fetch body 流:test 按需 push 字节块 / end 结束。 */
class ControllableStream {
  private chunks: Uint8Array[] = [];
  private resolvers: Array<(result: { done: boolean; value?: Uint8Array }) => void> = [];
  private ended = false;
  private readonly encoder = new TextEncoder();

  push(text: string): void {
    const bytes = this.encoder.encode(text);
    const resolver = this.resolvers.shift();
    if (resolver) {
      resolver({ done: false, value: bytes });
    } else {
      this.chunks.push(bytes);
    }
  }

  end(): void {
    this.ended = true;
    const pending = this.resolvers.splice(0);
    for (const resolve of pending) {
      resolve({ done: true, value: undefined });
    }
  }

  getReader(): { read: () => Promise<{ done: boolean; value?: Uint8Array }> } {
    return {
      read: () => {
        const next = this.chunks.shift();
        if (next) {
          return Promise.resolve({ done: false, value: next });
        }
        if (this.ended) {
          return Promise.resolve({ done: true, value: undefined });
        }
        return new Promise((resolve) => {
          this.resolvers.push(resolve);
        });
      },
    };
  }
}

function sseResponse(stream: ControllableStream): Response {
  return {
    ok: true,
    status: 200,
    statusText: '',
    body: { getReader: () => stream.getReader() },
    text: async () => '',
  } as unknown as Response;
}

function makeEvent(seq: number, eventType = 'agent_message_chunk'): JournalEvent {
  return {
    sessionId: SESSION,
    seq,
    eventType,
    payloadJson: JSON.stringify({ kind: eventType, text: `text-${seq}` }),
    createdAt: 1_700_000_000_000 + seq,
  };
}

function sseFrame(frame: Record<string, unknown>): string {
  return `event: ${String(frame.type)}\ndata: ${JSON.stringify(frame)}\n\n`;
}

function journalFrame(event: JournalEvent): Record<string, unknown> {
  return { type: 'journal', sessionId: SESSION, event, lastSeq: event.seq, serverTime: Date.now() };
}

function catchUpDoneFrame(lastSeq: number, sinceSeq = 0): Record<string, unknown> {
  return { type: 'catchUpDone', sessionId: SESSION, sinceSeq, lastSeq, serverTime: Date.now(), heartbeatIntervalMs: 20_000 };
}

function heartbeatFrame(lastSeq: number): Record<string, unknown> {
  return { type: 'heartbeat', sessionId: SESSION, lastSeq, serverTime: Date.now(), heartbeatIntervalMs: 20_000 };
}

function terminalErrorFrame(code: string): Record<string, unknown> {
  return { type: 'error', sessionId: SESSION, code, message: `${code} diagnostic`, serverTime: Date.now(), terminal: true };
}

/** WebSocket 假实现:静态注册表 + 测试驱动的服务端事件。 */
class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  /** true 时实例化后立即 error+close(模拟网络全断)。 */
  static autoFail = false;

  readonly url: string;
  readonly sent: string[] = [];
  onopen: ((event: object) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: object) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
    if (FakeWebSocket.autoFail) {
      queueMicrotask(() => {
        this.onerror?.({});
        this.onclose?.({ code: 1006, reason: 'abnormal' });
      });
    }
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    // 客户端主动关闭:实现内 closed 标志会压制后续回调,这里无需模拟 onclose。
  }

  serverOpen(): void {
    this.onopen?.({});
  }

  serverMessage(frame: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  serverClose(code: number, reason = ''): void {
    this.onclose?.({ code, reason });
  }
}

interface EventsRequestRecord {
  url: string;
  init: RequestInit;
  stream: ControllableStream;
}

interface RpcRequestRecord {
  body: { method?: string; params?: { sinceSeq?: number; sessionId?: string } };
  respond: (result: unknown) => void;
  reject: (error: Error) => void;
  settled: boolean;
}

/**
 * fetch 路由 mock:
 *  - /events 默认建立受控 SSE 流(eventsMode='fail' 时拒绝);
 *  - /rpc    记录并挂起,由测试用 respondRpc 逐个应答。
 */
function installFetchRouter(options?: { eventsMode?: 'sse' | 'fail' }) {
  const eventsRequests: EventsRequestRecord[] = [];
  const rpcRequests: RpcRequestRecord[] = [];
  let eventsMode = options?.eventsMode ?? 'sse';

  const mock = vi.fn((url: string, init: RequestInit) => {
    if (url.includes('/events')) {
      if (eventsMode === 'fail') {
        return Promise.reject(new TypeError('Failed to fetch'));
      }
      const stream = new ControllableStream();
      eventsRequests.push({ url, init, stream });
      return Promise.resolve(sseResponse(stream));
    }
    if (url.includes('/rpc')) {
      const body = JSON.parse(String(init.body)) as RpcRequestRecord['body'];
      return new Promise((resolve, reject) => {
        const record: RpcRequestRecord = {
          body,
          settled: false,
          respond: (result: unknown) => {
            record.settled = true;
            resolve({
              ok: true,
              status: 200,
              statusText: '',
              text: async () => JSON.stringify({ id: body && (body as { id?: string }).id, result }),
            } as Response);
          },
          reject: (error: Error) => {
            record.settled = true;
            reject(error);
          },
        };
        rpcRequests.push(record);
      });
    }
    return Promise.reject(new Error(`未预期的 fetch: ${url}`));
  });
  vi.stubGlobal('fetch', mock);

  return {
    mock,
    eventsRequests,
    rpcRequests,
    setEventsMode(mode: 'sse' | 'fail'): void {
      eventsMode = mode;
    },
  };
}

/** 冲刷微任务与 0ms 定时器若干轮,让 fetch promise 链/读取循环就位。 */
async function flush(rounds = 4): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await vi.advanceTimersByTimeAsync(0);
  }
}

function collectEvents(calls: JournalEvent[][]): JournalEvent[] {
  return calls.flat();
}

beforeEach(() => {
  vi.useFakeTimers();
  // jitter 归零化:random=0.5 时退避/探测因子恰好为 1.0,定时可预测。
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  FakeWebSocket.instances = [];
  FakeWebSocket.autoFail = false;
  vi.stubGlobal('WebSocket', FakeWebSocket);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/* ═══════════════════ 测试用例 ═══════════════════ */

describe('RealtimeEventSource · SSE 主传输', () => {
  it('journal 帧按 seq 有序成批投递;URL 只含非敏感参数,token 走 Authorization', async () => {
    const router = installFetchRouter();
    const batches: JournalEvent[][] = [];
    const statuses: string[] = [];
    const source = new RealtimeEventSource({
      settings: SETTINGS,
      hostId: HOST,
      sessionId: SESSION,
      callbacks: {
        onEvents: (events) => batches.push(events),
        onStatus: (status) => statuses.push(status),
      },
    });
    source.start();
    await flush();

    expect(router.eventsRequests).toHaveLength(1);
    const { url, init } = router.eventsRequests[0];
    expect(url).toContain(`/api/hosts/${HOST}/events?`);
    expect(url).toContain(`sessionId=${SESSION}`);
    expect(url).toContain('sinceSeq=0');
    expect(url).not.toContain('yh_owner_secret');
    expect(url).not.toContain('token');
    const headers = new Headers(init.headers);
    expect(headers.get('Authorization')).toBe('Bearer yh_owner_secret');
    expect(headers.get('Accept')).toBe('text/event-stream');

    const stream = router.eventsRequests[0].stream;
    stream.push(sseFrame(catchUpDoneFrame(0)));
    stream.push(sseFrame(journalFrame(makeEvent(1))) + sseFrame(journalFrame(makeEvent(2))));
    await flush();
    await vi.advanceTimersByTimeAsync(150);

    expect(batches).toHaveLength(1);
    expect(batches[0].map((event) => event.seq)).toEqual([1, 2]);
    expect(source.currentSeq).toBe(2);
    expect(statuses).toContain('running');
    source.stop();
  });

  it('跨块切分的 SSE 帧正确重组;心跳不产生业务事件', async () => {
    const router = installFetchRouter();
    const batches: JournalEvent[][] = [];
    const source = new RealtimeEventSource({
      settings: SETTINGS,
      hostId: HOST,
      sessionId: SESSION,
      callbacks: { onEvents: (events) => batches.push(events) },
    });
    source.start();
    await flush();

    const stream = router.eventsRequests[0].stream;
    const frame = sseFrame(journalFrame(makeEvent(1)));
    // 从 JSON 中间劈开,验证解析器跨块重组;journal 帧按契约先于追平屏障到达。
    stream.push(frame.slice(0, 20));
    stream.push(frame.slice(20));
    stream.push(sseFrame(catchUpDoneFrame(1)));
    stream.push(sseFrame(heartbeatFrame(1)));
    await flush();
    await vi.advanceTimersByTimeAsync(150);

    const delivered = collectEvents(batches);
    expect(delivered.map((event) => event.seq)).toEqual([1]);
    expect(source.currentSeq).toBe(1);
    source.stop();
  });

  it('批窗口内多帧合并为单批投递', async () => {
    const router = installFetchRouter();
    const batches: JournalEvent[][] = [];
    const source = new RealtimeEventSource({
      settings: SETTINGS,
      hostId: HOST,
      sessionId: SESSION,
      callbacks: { onEvents: (events) => batches.push(events) },
    });
    source.start();
    await flush();

    const stream = router.eventsRequests[0].stream;
    stream.push(sseFrame(catchUpDoneFrame(0)));
    await flush();
    stream.push(sseFrame(journalFrame(makeEvent(1))));
    await flush();
    stream.push(sseFrame(journalFrame(makeEvent(2))));
    stream.push(sseFrame(journalFrame(makeEvent(3))));
    await vi.advanceTimersByTimeAsync(150);

    expect(batches).toHaveLength(1);
    expect(batches[0].map((event) => event.seq)).toEqual([1, 2, 3]);
    source.stop();
  });

  it('断线重连使用已送达游标续传(sinceSeq 推进)', async () => {
    const router = installFetchRouter();
    const batches: JournalEvent[][] = [];
    const source = new RealtimeEventSource({
      settings: SETTINGS,
      hostId: HOST,
      sessionId: SESSION,
      callbacks: { onEvents: (events) => batches.push(events) },
    });
    source.start();
    await flush();

    const first = router.eventsRequests[0];
    first.stream.push(sseFrame(catchUpDoneFrame(0)));
    first.stream.push(sseFrame(journalFrame(makeEvent(1))) + sseFrame(journalFrame(makeEvent(2))));
    await flush();
    await vi.advanceTimersByTimeAsync(150);
    expect(source.currentSeq).toBe(2);

    // 服务端干净 EOF = 意外断线 → 1s 退避(jitter 因子 1.0)后重连。
    first.stream.end();
    await flush();
    expect(router.eventsRequests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_100);
    await flush();
    expect(router.eventsRequests).toHaveLength(2);
    expect(router.eventsRequests[1].url).toContain('sinceSeq=2');
    expect(router.eventsRequests[1].url).not.toContain('yh_owner_secret');
    source.stop();
  });

  it('invalid_cursor 终端错误重置游标全量重放', async () => {
    const router = installFetchRouter();
    const terminalErrors: string[] = [];
    const source = new RealtimeEventSource({
      settings: SETTINGS,
      hostId: HOST,
      sessionId: SESSION,
      callbacks: { onEvents: () => undefined },
      onTerminalError: (code) => terminalErrors.push(code),
    });
    source.start();
    await flush();

    const first = router.eventsRequests[0];
    first.stream.push(sseFrame(catchUpDoneFrame(0)));
    first.stream.push(sseFrame(journalFrame(makeEvent(1))));
    await flush();
    await vi.advanceTimersByTimeAsync(150);
    expect(source.currentSeq).toBe(1);

    first.stream.push(sseFrame(terminalErrorFrame('invalid_cursor')));
    await flush();
    expect(terminalErrors).toEqual(['invalid_cursor']);
    expect(source.currentSeq).toBe(0);

    await vi.advanceTimersByTimeAsync(1_100);
    await flush();
    expect(router.eventsRequests).toHaveLength(2);
    expect(router.eventsRequests[1].url).toContain('sinceSeq=0');
    source.stop();
  });

  it('resync_required 保持游标重订阅', async () => {
    const router = installFetchRouter();
    const source = new RealtimeEventSource({
      settings: SETTINGS,
      hostId: HOST,
      sessionId: SESSION,
      callbacks: { onEvents: () => undefined },
    });
    source.start();
    await flush();

    const first = router.eventsRequests[0];
    first.stream.push(sseFrame(catchUpDoneFrame(0)));
    first.stream.push(sseFrame(journalFrame(makeEvent(1))));
    await flush();
    await vi.advanceTimersByTimeAsync(150);
    expect(source.currentSeq).toBe(1);

    first.stream.push(sseFrame(terminalErrorFrame('resync_required')));
    await flush();
    expect(source.currentSeq).toBe(1);
    await vi.advanceTimersByTimeAsync(1_100);
    await flush();
    expect(router.eventsRequests).toHaveLength(2);
    expect(router.eventsRequests[1].url).toContain('sinceSeq=1');
    source.stop();
  });

  it('心跳看门狗:超时无帧主动重连', async () => {
    const router = installFetchRouter();
    const source = new RealtimeEventSource({
      settings: SETTINGS,
      hostId: HOST,
      sessionId: SESSION,
      callbacks: { onEvents: () => undefined },
    });
    source.start();
    await flush();

    const first = router.eventsRequests[0];
    // catchUpDone 自报 heartbeatIntervalMs=1000 → 看门狗 1000×2+5000=7000ms。
    first.stream.push(sseFrame({ ...catchUpDoneFrame(0), heartbeatIntervalMs: 1_000 }));
    await flush();
    expect(router.eventsRequests).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(7_000);
    await flush();
    // 看门狗触发终结 → strike1 → 1s 退避后重连。
    await vi.advanceTimersByTimeAsync(1_100);
    await flush();
    expect(router.eventsRequests.length).toBeGreaterThanOrEqual(2);
    source.stop();
  });

  it('stop 幂等且不再重连', async () => {
    const router = installFetchRouter();
    const source = new RealtimeEventSource({
      settings: SETTINGS,
      hostId: HOST,
      sessionId: SESSION,
      callbacks: { onEvents: () => undefined },
    });
    source.start();
    await flush();
    expect(router.eventsRequests).toHaveLength(1);

    source.stop();
    source.stop();
    source.close();
    const countAtStop = router.eventsRequests.length;
    await vi.advanceTimersByTimeAsync(60_000);
    await flush();
    expect(router.eventsRequests).toHaveLength(countAtStop);
  });
});

describe('RealtimeEventSource · WSS 降级传输', () => {
  it('SSE 失败后降级 WSS:首帧 auth 携带 token,authOk 后逐帧投递', async () => {
    const router = installFetchRouter({ eventsMode: 'fail' });
    const batches: JournalEvent[][] = [];
    const source = new RealtimeEventSource({
      settings: SETTINGS,
      hostId: HOST,
      sessionId: SESSION,
      callbacks: { onEvents: (events) => batches.push(events) },
    });
    source.start();
    await flush();

    expect(router.eventsRequests).toHaveLength(0);
    expect(FakeWebSocket.instances).toHaveLength(1);
    const ws = FakeWebSocket.instances[0];
    expect(ws.url).toMatch(/^ws:\/\/127\.0\.0\.1:4735\/api\/hosts\/host-1\/events\?/);
    expect(ws.url).toContain(`sessionId=${SESSION}`);
    expect(ws.url).not.toContain('yh_owner_secret');
    expect(ws.url).not.toContain('token');

    ws.serverOpen();
    expect(ws.sent).toHaveLength(1);
    const authFrame = JSON.parse(ws.sent[0]) as { type: string; token: string };
    expect(authFrame.type).toBe('auth');
    expect(authFrame.token).toBe('yh_owner_secret');

    ws.serverMessage({ type: 'authOk', serverTime: Date.now() });
    ws.serverMessage(journalFrame(makeEvent(1)) as Record<string, unknown>);
    ws.serverMessage({ type: 'catchUpDone', sessionId: SESSION, sinceSeq: 0, lastSeq: 1, serverTime: Date.now(), heartbeatIntervalMs: 20_000 });
    await flush();
    await vi.advanceTimersByTimeAsync(150);

    expect(collectEvents(batches).map((event) => event.seq)).toEqual([1]);
    expect(source.currentSeq).toBe(1);
    source.stop();
  });

  it('WSS 建立后 http(s) 正确映射为 ws(s)', async () => {
    installFetchRouter({ eventsMode: 'fail' });
    const source = new RealtimeEventSource({
      settings: { relayUrl: 'https://relay.example.com', ownerToken: 't' },
      hostId: HOST,
      sessionId: SESSION,
      callbacks: { onEvents: () => undefined },
    });
    source.start();
    await flush();
    expect(FakeWebSocket.instances[0]?.url).toMatch(/^wss:\/\/relay\.example\.com\//);
    source.stop();
  });
});

describe('RealtimeEventSource · 连续失败降级 JournalPoller', () => {
  it('3 次连续连接失败后降级轮询,事件经同一漏斗有序投递', async () => {
    const router = installFetchRouter({ eventsMode: 'fail' });
    FakeWebSocket.autoFail = true;
    const batches: JournalEvent[][] = [];
    const statuses: Array<[string, string | undefined]> = [];
    const source = new RealtimeEventSource({
      settings: SETTINGS,
      hostId: HOST,
      sessionId: SESSION,
      callbacks: {
        onEvents: (events) => batches.push(events),
        onStatus: (status, error) => statuses.push([status, error]),
      },
    });
    source.start();
    await flush();

    // strike1(SSE+WSS 尽墨)→ 1s 退避 → strike2 → 2s 退避 → strike3 → 降级。
    expect(source.isDegraded).toBe(false);
    await vi.advanceTimersByTimeAsync(1_100);
    await flush();
    expect(source.isDegraded).toBe(false);
    await vi.advanceTimersByTimeAsync(2_100);
    await flush();
    expect(source.isDegraded).toBe(true);

    // 轮询兜底开始发 journal.since;应答两条事件。
    await flush();
    const poll = router.rpcRequests.find((record) => record.body.method === 'journal.since');
    expect(poll).toBeDefined();
    expect(poll?.body.params?.sessionId).toBe(SESSION);
    expect(poll?.body.params?.sinceSeq).toBe(0);
    poll?.respond([makeEvent(1), makeEvent(2)]);
    await flush();
    await vi.advanceTimersByTimeAsync(150);

    expect(collectEvents(batches).map((event) => event.seq)).toEqual([1, 2]);
    expect(source.currentSeq).toBe(2);
    source.stop();
  });

  it('恢复探针追平后实时重新接管;轮询迟到的重复批次被游标丢弃', async () => {
    const router = installFetchRouter({ eventsMode: 'fail' });
    FakeWebSocket.autoFail = true;
    const batches: JournalEvent[][] = [];
    const source = new RealtimeEventSource({
      settings: SETTINGS,
      hostId: HOST,
      sessionId: SESSION,
      callbacks: { onEvents: (events) => batches.push(events) },
    });
    source.start();
    await flush();
    await vi.advanceTimersByTimeAsync(1_100);
    await flush();
    await vi.advanceTimersByTimeAsync(2_100);
    await flush();
    expect(source.isDegraded).toBe(true);

    // 首个轮询请求挂起不应答 —— 模拟慢网络;期间实时恢复。
    await flush();
    expect(router.rpcRequests.length).toBeGreaterThanOrEqual(1);
    const stalledPoll = router.rpcRequests[0];

    // events 端点恢复:30s 探测一到,建立实时连接。
    router.setEventsMode('sse');
    FakeWebSocket.autoFail = false;
    await vi.advanceTimersByTimeAsync(30_000);
    await flush();
    const probe = router.eventsRequests[router.eventsRequests.length - 1];
    expect(probe).toBeDefined();

    // 实时探针流先送达 1..3(尚未追平,轮询兜底仍在)—— 这正是并存窗口。
    probe.stream.push(
      sseFrame(journalFrame(makeEvent(1))) + sseFrame(journalFrame(makeEvent(2))) + sseFrame(journalFrame(makeEvent(3))),
    );
    await flush();
    await vi.advanceTimersByTimeAsync(150);
    expect(collectEvents(batches).map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(source.isDegraded).toBe(true);

    // 挂起的轮询迟到应答同样的事件:必须被共享游标整体丢弃,不得二次投递/乱序。
    stalledPoll.respond([makeEvent(1), makeEvent(2), makeEvent(3)]);
    await flush();
    await vi.advanceTimersByTimeAsync(300);
    expect(collectEvents(batches).map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(batches).toHaveLength(1);

    // 追平屏障到达:实时恢复确认,轮询兜底停止。
    probe.stream.push(sseFrame(catchUpDoneFrame(3)));
    await flush();
    expect(source.isDegraded).toBe(false);

    // 恢复后不再有新的 journal.since 轮询(轮询已停)。
    const rpcCount = router.rpcRequests.length;
    await vi.advanceTimersByTimeAsync(5_000);
    await flush();
    expect(router.rpcRequests).toHaveLength(rpcCount);
    source.stop();
  });

  it('降级期间维持低频探测;探针失败不打扰轮询供事件', async () => {
    const router = installFetchRouter({ eventsMode: 'fail' });
    FakeWebSocket.autoFail = true;
    const source = new RealtimeEventSource({
      settings: SETTINGS,
      hostId: HOST,
      sessionId: SESSION,
      callbacks: { onEvents: () => undefined },
    });
    source.start();
    await flush();
    await vi.advanceTimersByTimeAsync(1_100);
    await flush();
    await vi.advanceTimersByTimeAsync(2_100);
    await flush();
    expect(source.isDegraded).toBe(true);

    // 30s 后第一次探测(events 仍失败),之后继续按 30s 低频探测而不是激进退避。
    const attemptsBefore = router.eventsRequests.length + FakeWebSocket.instances.length;
    await vi.advanceTimersByTimeAsync(30_000);
    await flush();
    const attemptsAfterFirstProbe = router.eventsRequests.length + FakeWebSocket.instances.length;
    expect(attemptsAfterFirstProbe).toBeGreaterThan(attemptsBefore);
    expect(source.isDegraded).toBe(true);
    source.stop();
  });
});

describe('RealtimeEventSource · 帧安全与契约细节', () => {
  it('其他会话的帧被忽略;非法 journal 帧不投放', async () => {
    const router = installFetchRouter();
    const batches: JournalEvent[][] = [];
    const source = new RealtimeEventSource({
      settings: SETTINGS,
      hostId: HOST,
      sessionId: SESSION,
      callbacks: { onEvents: (events) => batches.push(events) },
    });
    source.start();
    await flush();

    const stream = router.eventsRequests[0].stream;
    stream.push(sseFrame(catchUpDoneFrame(0)));
    stream.push(sseFrame({ type: 'journal', sessionId: 'other-session', event: { ...makeEvent(1), sessionId: 'other-session' }, lastSeq: 1, serverTime: Date.now() }));
    stream.push(sseFrame({ type: 'journal', sessionId: SESSION, event: { sessionId: SESSION, eventType: 'x' }, lastSeq: 1, serverTime: Date.now() }));
    stream.push(sseFrame(journalFrame(makeEvent(1))));
    await flush();
    await vi.advanceTimersByTimeAsync(150);

    expect(collectEvents(batches).map((event) => event.seq)).toEqual([1]);
    source.stop();
  });

  it('delta/snapshot 帧透传给预留回调且不推进游标', async () => {
    const router = installFetchRouter();
    const deltas: string[] = [];
    const lives: number[] = [];
    const source = new RealtimeEventSource({
      settings: SETTINGS,
      hostId: HOST,
      sessionId: SESSION,
      callbacks: { onEvents: () => undefined },
      includeSnapshot: true,
      onDelta: (delta) => deltas.push(delta.textDelta),
      onLive: (live) => lives.push(live.messages.length),
    });
    source.start();
    await flush();

    expect(router.eventsRequests[0].url).toContain('includeSnapshot=true');
    const stream = router.eventsRequests[0].stream;
    stream.push(sseFrame(catchUpDoneFrame(0)));
    stream.push(sseFrame({ type: 'delta', sessionId: SESSION, delta: { kind: 'agent_message', messageId: 'm1', textDelta: '你好', createdAt: 1 }, serverTime: Date.now() }));
    stream.push(sseFrame({ type: 'snapshot', sessionId: SESSION, live: { messages: [{ kind: 'agent_message', messageId: 'm1', text: '你好', updatedAt: 1 }], generatedAt: 1 }, serverTime: Date.now() }));
    await flush();
    await vi.advanceTimersByTimeAsync(150);

    expect(deltas).toEqual(['你好']);
    expect(lives).toEqual([1]);
    expect(source.currentSeq).toBe(0);
    source.stop();
  });

  it('心跳 lastSeq 可在 flush 后推进游标且不产生业务事件', async () => {
    const router = installFetchRouter();
    const batches: JournalEvent[][] = [];
    const source = new RealtimeEventSource({
      settings: SETTINGS,
      hostId: HOST,
      sessionId: SESSION,
      callbacks: { onEvents: (events) => batches.push(events) },
    });
    source.start();
    await flush();

    const stream = router.eventsRequests[0].stream;
    stream.push(sseFrame(catchUpDoneFrame(0)));
    stream.push(sseFrame(heartbeatFrame(7)));
    await flush();
    await vi.advanceTimersByTimeAsync(150);

    expect(batches).toHaveLength(0);
    expect(source.currentSeq).toBe(7);
    source.stop();
  });
});
