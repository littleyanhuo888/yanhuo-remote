import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionSettings } from '../api';
import { RealtimeEventSource } from '../realtime';
import type { JournalEvent } from '../types';

const SETTINGS: ConnectionSettings = { relayUrl: 'http://127.0.0.1:4735', ownerToken: 'yh_owner_secret' };
const HOST = 'host-1';
const SESSION = 'session-1';

/** 最小可控 SSE body:本文件的 helper 全部内联,不依赖既有测试文件。 */
class ControllableStream {
  private chunks: Uint8Array[] = [];
  private resolvers: Array<(result: { done: boolean; value?: Uint8Array }) => void> = [];
  private ended = false;
  private readonly encoder = new TextEncoder();

  push(text: string): void {
    const bytes = this.encoder.encode(text);
    const resolve = this.resolvers.shift();
    if (resolve) {
      resolve({ done: false, value: bytes });
    } else {
      this.chunks.push(bytes);
    }
  }

  end(): void {
    this.ended = true;
    for (const resolve of this.resolvers.splice(0)) {
      resolve({ done: true });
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
          return Promise.resolve({ done: true });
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

interface EventsRequestRecord {
  url: string;
  init: RequestInit;
  stream: ControllableStream;
}

function installEventsFetch(options?: { fail?: boolean }) {
  const requests: EventsRequestRecord[] = [];
  const mock = vi.fn((url: string, init: RequestInit) => {
    if (!url.includes('/events')) {
      return Promise.reject(new Error(`未预期的 fetch: ${url}`));
    }
    if (options?.fail) {
      return Promise.reject(new TypeError('Failed to fetch'));
    }
    const stream = new ControllableStream();
    requests.push({ url, init, stream });
    return Promise.resolve(sseResponse(stream));
  });
  vi.stubGlobal('fetch', mock);
  return { requests, mock };
}

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  readonly sent: string[] = [];
  onopen: ((event: object) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: object) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    // 客户端 close 由实现内 closed 标志压制,测试无需模拟 close 回调。
  }

  serverOpen(): void {
    this.onopen?.({});
  }
}

function makeEvent(seq: number): JournalEvent {
  return {
    sessionId: SESSION,
    seq,
    eventType: 'agent_message_chunk',
    payloadJson: JSON.stringify({ kind: 'agent_message_chunk', text: `text-${seq}` }),
    createdAt: 1_700_000_000_000 + seq,
  };
}

function journalFrame(event: JournalEvent): Record<string, unknown> {
  return { type: 'journal', sessionId: SESSION, event, lastSeq: event.seq, serverTime: Date.now() };
}

function catchUpDoneFrame(lastSeq: number): Record<string, unknown> {
  return { type: 'catchUpDone', sessionId: SESSION, sinceSeq: 0, lastSeq, serverTime: Date.now(), heartbeatIntervalMs: 20_000 };
}

function sseFrame(frame: Record<string, unknown>): string {
  return `event: ${String(frame.type)}\ndata: ${JSON.stringify(frame)}\n\n`;
}

async function flush(rounds = 4): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await vi.advanceTimersByTimeAsync(0);
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  FakeWebSocket.instances = [];
  vi.stubGlobal('WebSocket', FakeWebSocket);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('RealtimeEventSource 增量契约 · 订阅 URL 与 SSE 帧解析', () => {
  it('host/session 严格 URL 编码;initialSinceSeq 取整,heartbeat 参数只进非敏感 query', async () => {
    const router = installEventsFetch();
    const source = new RealtimeEventSource({
      settings: SETTINGS,
      hostId: 'host/with space',
      sessionId: 'sess?x',
      initialSinceSeq: 12.9,
      heartbeatIntervalMs: 5_000,
      callbacks: { onEvents: () => undefined },
    });
    source.start();
    await flush();

    expect(router.requests).toHaveLength(1);
    const url = router.requests[0].url;
    expect(url).toContain('/api/hosts/host%2Fwith%20space/events?');
    const params = new URLSearchParams(url.slice(url.indexOf('?') + 1));
    expect(params.get('sessionId')).toBe('sess?x');
    expect(params.get('sinceSeq')).toBe('12');
    expect(params.get('heartbeatIntervalMs')).toBe('5000');
    expect(url).not.toContain(SETTINGS.ownerToken);
    expect(url).not.toContain('token');
    source.stop();
  });

  it('data JSON 缺 type 时使用 SSE event 字段兜底;多行 data/comment/id 按 SSE 语义处理', async () => {
    const router = installEventsFetch();
    const batches: JournalEvent[][] = [];
    const source = new RealtimeEventSource({
      settings: SETTINGS,
      hostId: HOST,
      sessionId: SESSION,
      callbacks: { onEvents: (events) => batches.push(events) },
    });
    source.start();
    await flush();

    const frame = journalFrame(makeEvent(1));
    delete frame.type;
    const json = JSON.stringify(frame);
    const splitAt = json.indexOf(',"event"');
    expect(splitAt).toBeGreaterThan(0);
    router.requests[0].stream.push(
      `event: journal\nid: ignored\n: comment\nedata: should-not-be-data\ndata: ${json.slice(0, splitAt)}\ndata: ${json.slice(splitAt)}\n\n`,
    );
    await flush();
    await vi.advanceTimersByTimeAsync(150);

    expect(batches).toHaveLength(1);
    expect(batches[0].map((event) => event.seq)).toEqual([1]);
    expect(source.currentSeq).toBe(1);
    source.stop();
  });

  it('500 条积压达到批上限时立即 flush,不等待 100ms 批窗口', async () => {
    const router = installEventsFetch();
    const batches: JournalEvent[][] = [];
    const source = new RealtimeEventSource({
      settings: SETTINGS,
      hostId: HOST,
      sessionId: SESSION,
      callbacks: { onEvents: (events) => batches.push(events) },
    });
    source.start();
    await flush();

    const frames = [sseFrame(catchUpDoneFrame(0))];
    for (let seq = 1; seq <= 500; seq += 1) {
      frames.push(sseFrame(journalFrame(makeEvent(seq))));
    }
    router.requests[0].stream.push(frames.join(''));
    await flush();

    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(500);
    expect(batches[0][0].seq).toBe(1);
    expect(batches[0][499].seq).toBe(500);
    expect(source.currentSeq).toBe(500);
    source.stop();
  });

  it('损坏 SSE JSON 是传输级失败:不静默吞掉,按退避重连且不投递半帧', async () => {
    const router = installEventsFetch();
    const batches: JournalEvent[][] = [];
    const statuses: string[] = [];
    const terminalErrors: string[] = [];
    const source = new RealtimeEventSource({
      settings: SETTINGS,
      hostId: HOST,
      sessionId: SESSION,
      callbacks: {
        onEvents: (events) => batches.push(events),
        onStatus: (status) => statuses.push(status),
      },
      onTerminalError: (code) => terminalErrors.push(code),
    });
    source.start();
    await flush();

    router.requests[0].stream.push(`${sseFrame(catchUpDoneFrame(0))}data: {"type":"heartbeat"\n\n`);
    await flush();
    expect(batches).toHaveLength(0);
    expect(terminalErrors).toEqual([]);
    expect(statuses).toContain('backoff');
    expect(router.requests).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1_100);
    await flush();
    expect(router.requests).toHaveLength(2);
    source.stop();
  });
});

describe('RealtimeEventSource 增量契约 · WSS 认证边界', () => {
  it('authOk 超过 10s 未到达即认证超时,随后按完整连接失败退避重试', async () => {
    installEventsFetch({ fail: true });
    const statuses: string[] = [];
    const source = new RealtimeEventSource({
      settings: SETTINGS,
      hostId: HOST,
      sessionId: SESSION,
      callbacks: {
        onEvents: () => undefined,
        onStatus: (status) => statuses.push(status),
      },
    });
    source.start();
    await flush();

    expect(FakeWebSocket.instances).toHaveLength(1);
    const first = FakeWebSocket.instances[0];
    first.serverOpen();
    expect(first.sent).toHaveLength(1);
    expect(JSON.parse(first.sent[0])).toEqual({ type: 'auth', token: SETTINGS.ownerToken });

    await vi.advanceTimersByTimeAsync(9_999);
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(statuses).toContain('backoff');
    expect(FakeWebSocket.instances).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1_100);
    await flush();
    expect(FakeWebSocket.instances.length).toBeGreaterThanOrEqual(2);
    source.stop();
  });
});
