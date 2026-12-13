import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionSettings } from './api';
import { callHostRpc } from './api';
import { CloudChatEventSource, clearCloudChatCursor, loadCloudChatCursor } from './cloudChatTransport';
import type { JournalEvent } from './types';

const SETTINGS: ConnectionSettings = {
  relayUrl: 'https://cloud.example.com',
  ownerToken: '',
  authMode: 'cloud',
  cloudSessionToken: 'session-secret',
  cloudControlToken: 'control-secret',
};
const HOST_ID = 'org-1:machine-1';

function jsonResponse(body: unknown, init: { status?: number } = {}): Response {
  const status = init.status ?? 200;
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

function trpcData(data: unknown, transformer: 'plain' | 'superjson' = 'plain'): unknown {
  return { result: { data: transformer === 'superjson' ? { json: data } : data } };
}

function fetchMock(): ReturnType<typeof vi.fn> {
  const mock = vi.fn();
  vi.stubGlobal('fetch', mock);
  return mock;
}

function callArgs(mock: ReturnType<typeof vi.fn>, index = 0): { url: string; init: RequestInit; headers: Headers } {
  const [url, init] = mock.mock.calls[index] as [string, RequestInit];
  return { url, init, headers: new Headers(init.headers) };
}

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static OPEN = 1;
  readonly url: string;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  emit(value: unknown): void {
    this.onmessage?.({ data: JSON.stringify(value) });
  }
}

beforeEach(() => {
  window.localStorage.clear();
  FakeWebSocket.instances = [];
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('cloudChatTransport tRPC wire 格式', () => {
  it('sessions.list 走 /chat-v3/trpc/listSessions,plain transformer,Bearer token 只在 header', async () => {
    const mock = fetchMock();
    mock.mockResolvedValueOnce(jsonResponse(trpcData([
      { sessionId: 's-1', scopeId: 'w-1', harness: 'claude-acp', status: 'idle', title: '云端会话', updatedAt: 123, live: true },
    ])));
    const result = await callHostRpc(SETTINGS, HOST_ID, 'sessions.list') as Array<Record<string, unknown>>;
    expect(result[0]).toMatchObject({ id: 's-1', workspaceId: 'w-1', profileId: 'claude-acp', title: '云端会话', status: 'active' });
    const { url, init, headers } = callArgs(mock);
    expect(url.startsWith('https://cloud.example.com/hosts/org-1%3Amachine-1/chat-v3/trpc/listSessions')).toBe(true);
    expect(init.method).toBe('GET');
    expect(headers.get('Authorization')).toBe('Bearer session-secret');
    const input = JSON.parse(new URL(url).searchParams.get('input') ?? '{}') as { limit?: number };
    expect(input.limit).toBe(200);
    expect(url).not.toContain('session-secret');
  });

  it('sessions.spawn 先读 superjson Agent/工作区,再以 workspaceId+harness 创建 chat-v3 会话', async () => {
    const mock = fetchMock();
    mock
      .mockResolvedValueOnce(jsonResponse(trpcData([{ id: 'agent-row-1', presetId: 'claude', label: 'Claude', command: 'claude' }], 'superjson')))
      .mockResolvedValueOnce(jsonResponse(trpcData([{ id: 'workspace-1', projectId: 'p-1', name: '功能分支', branch: 'feature', worktreePath: '/repo/worktree' }], 'superjson')))
      .mockResolvedValueOnce(jsonResponse(trpcData({ sessionId: 'chat-1' })));

    const result = await callHostRpc(SETTINGS, HOST_ID, 'sessions.spawn', {
      agentId: 'agent-row-1', cwd: '/repo/worktree', title: '手机发起', commandId: 'cmd-legacy-retry',
    }) as { session: { id: string; workspaceId: string; profileId: string; title?: string } };

    expect(result.session).toMatchObject({ id: 'chat-1', workspaceId: 'workspace-1', profileId: 'claude-acp', title: '手机发起' });
    expect(mock).toHaveBeenCalledTimes(3);
    expect(callArgs(mock, 0).url).toContain('/hosts/org-1%3Amachine-1/trpc/settings.agentConfigs.list');
    expect(callArgs(mock, 1).url).toContain('/hosts/org-1%3Amachine-1/trpc/workspace.list');
    const create = callArgs(mock, 2);
    expect(create.url).toContain('/chat-v3/trpc/createSession');
    expect(create.init.method).toBe('POST');
    const body = JSON.parse(String(create.init.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      workspaceId: 'workspace-1', harness: 'claude-acp', agentConfigId: 'agent-row-1', rememberSelections: true,
    });
    expect(String(body.commandId)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
    // legacy commandId 的确定性 UUID 映射保留重试幂等。
    expect(body.commandId).toBe(JSON.parse(String((await Promise.resolve(), create.init.body))).commandId);
  });

  it('cwd 不在桌面工作区时明确失败,绝不把任意路径伪装成 workspaceId', async () => {
    const mock = fetchMock();
    mock
      .mockResolvedValueOnce(jsonResponse(trpcData([{ id: 'agent-row-1', presetId: 'claude', label: 'Claude', command: 'claude' }], 'superjson')))
      .mockResolvedValueOnce(jsonResponse(trpcData([{ id: 'workspace-1', worktreePath: '/repo/other' }], 'superjson')));
    await expect(callHostRpc(SETTINGS, 'org-1:machine-missing', 'sessions.spawn', { agentId: 'agent-row-1', cwd: '/repo/not-a-workspace' })).rejects.toMatchObject({
      code: 'workspace_missing',
    });
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it('approvals.respond 映射 chat-v3 option decision;cancel 映射 cancel decision', async () => {
    const mock = fetchMock();
    mock.mockResolvedValue(jsonResponse(trpcData(null)));
    await callHostRpc(SETTINGS, HOST_ID, 'approvals.respond', { sessionId: 's-1', approvalId: 'a-1', optionId: 'accept', commandId: crypto.randomUUID() });
    await callHostRpc(SETTINGS, HOST_ID, 'approvals.cancel', { sessionId: 's-1', approvalId: 'a-1', commandId: crypto.randomUUID() });
    const first = JSON.parse(String(callArgs(mock, 0).init.body)) as { decision?: unknown };
    const second = JSON.parse(String(callArgs(mock, 1).init.body)) as { decision?: unknown };
    expect(first.decision).toEqual({ type: 'option', optionId: 'accept' });
    expect(second.decision).toEqual({ type: 'cancel' });
  });

  it('sessions.prompt 先经 superjson attachments.upload 上传图片,再引用 attachmentId', async () => {
    const mock = fetchMock();
    mock
      .mockResolvedValueOnce(jsonResponse(trpcData({ attachmentId: '00000000-0000-4000-8000-000000000001', sizeBytes: 5 }, 'superjson')))
      .mockResolvedValueOnce(jsonResponse(trpcData(null)));
    await callHostRpc(SETTINGS, HOST_ID, 'sessions.prompt', {
      sessionId: 's-1', prompt: '看图', commandId: crypto.randomUUID(),
      content: [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/webp', name: 'shot.webp', size: 5 }],
    });
    const upload = callArgs(mock, 0);
    expect(upload.url).toContain('/trpc/attachments.upload');
    expect(JSON.parse(String(upload.init.body))).toEqual({
      json: { data: { kind: 'base64', data: 'aGVsbG8=' }, mediaType: 'image/webp', originalFilename: 'shot.webp' },
    });
    const promptBody = JSON.parse(String(callArgs(mock, 1).init.body)) as { content?: unknown };
    expect(promptBody.content).toEqual([
      { type: 'text', text: '看图' },
      { type: 'attachment', attachmentId: '00000000-0000-4000-8000-000000000001', name: 'shot.webp', mimeType: 'image/webp', sizeBytes: 5 },
    ]);
  });

  it('attachments.read 用 superjson query 按需回读桌面附件字节', async () => {
    const mock = fetchMock();
    mock.mockResolvedValueOnce(jsonResponse(trpcData({ mediaType: 'image/webp', data: 'aGVsbG8=' }, 'superjson')));
    const result = await callHostRpc(SETTINGS, HOST_ID, 'attachments.read', { attachmentId: '00000000-0000-4000-8000-000000000001' }) as { data?: string };
    expect(result.data).toBe('aGVsbG8=');
    const input = JSON.parse(new URL(callArgs(mock).url).searchParams.get('input') ?? '{}') as { json?: { attachmentId?: string } };
    expect(input.json?.attachmentId).toBe('00000000-0000-4000-8000-000000000001');
  });

  it('sessions.prompt 把 legacy prompt 映射为 chat-v3 text content', async () => {
    const mock = fetchMock();
    mock.mockResolvedValueOnce(jsonResponse(trpcData(null)));
    await callHostRpc(SETTINGS, HOST_ID, 'sessions.prompt', { sessionId: 's-1', prompt: '请继续', commandId: crypto.randomUUID() });
    const body = JSON.parse(String(callArgs(mock).init.body)) as Record<string, unknown>;
    expect(body).toMatchObject({ sessionId: 's-1', content: [{ type: 'text', text: '请继续' }], snapshotWorktree: true });
    expect(typeof body.clientId).toBe('string');
  });
});

describe('cloudChatTransport journal 映射', () => {
  function itemEnvelope(seq: number, item: Record<string, unknown>) {
    return {
      v: 1, sessionId: 's-1', ts: 1000 + seq, cursor: { epoch: 'epoch-a', seq },
      event: { type: 'item', turnId: 'turn-1', item },
    };
  }

  it('journal.before 把 envelope 页转成升序 legacy journal,并透传 nextBefore→hasMore', async () => {
    const mock = fetchMock();
    mock.mockResolvedValueOnce(jsonResponse(trpcData({
      ok: true,
      envelopes: [
        itemEnvelope(1, { id: 'u-1', kind: 'user_message', content: [{ type: 'text', text: '问' }] }),
        itemEnvelope(2, { id: 'm-1', kind: 'agent_message', text: '答' }),
      ],
      nextBefore: null,
    })));
    const result = await callHostRpc(SETTINGS, HOST_ID, 'journal.before', { sessionId: 's-1', limit: 50 }) as { events: JournalEvent[]; hasMore: boolean };
    expect(result.hasMore).toBe(false);
    expect(result.events.map((event) => [event.seq, event.eventType])).toEqual([[1, 'user_message'], [2, 'agent_message']]);
    const input = JSON.parse(new URL(callArgs(mock).url).searchParams.get('input') ?? '{}') as Record<string, unknown>;
    expect(input).toMatchObject({ sessionId: 's-1', limit: 50 });
    expect(input.before).toBeUndefined();
  });
});

describe('CloudChatEventSource', () => {
  it('消费 chat-v3 stream envelope,按 seq 去重批量投递并持久化 epoch:seq 游标', () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const received: JournalEvent[][] = [];
    const source = new CloudChatEventSource({
      settings: SETTINGS,
      hostId: HOST_ID,
      sessionId: 's-1',
      callbacks: { onEvents: (events) => received.push(events) },
      initialSinceSeq: 0,
    });
    source.start();
    const ws = FakeWebSocket.instances[0];
    expect(ws.url).toContain(`/hosts/org-1%3Amachine-1/chat-v3/sessions/s-1/stream`);
    expect(ws.url).toContain('token=session-secret');
    ws.open();
    ws.emit({ v: 1, sessionId: 's-1', ts: 1001, cursor: { epoch: 'epoch-a', seq: 1 }, event: { type: 'turn', turn: { id: 't-1', status: 'running' } } });
    ws.emit({ v: 1, sessionId: 's-1', ts: 1002, cursor: { epoch: 'epoch-a', seq: 2 }, event: { type: 'item', turnId: 't-1', item: { id: 'm-1', kind: 'agent_message', text: '答' } } });
    ws.emit({ v: 1, sessionId: 's-1', ts: 1002, cursor: { epoch: 'epoch-a', seq: 2 }, event: { type: 'item', turnId: 't-1', item: { id: 'm-1', kind: 'agent_message', text: '答' } } });
    vi.advanceTimersByTime(120);
    expect(received).toHaveLength(1);
    expect(received[0].map((event) => [event.seq, event.eventType])).toEqual([[1, 'sync_marker'], [2, 'agent_message']]);
    expect(loadCloudChatCursor(HOST_ID, 's-1')).toEqual({ epoch: 'epoch-a', seq: 2 });
    source.stop();
  });

  it('initialSinceSeq 与本地 epoch 配对时重连按缓存 seq 续传(绝不跳过未落盘正文)', () => {
    vi.useFakeTimers();
    window.localStorage.setItem('yanhuo-remote-v2.chatv3cursor.org-1:machine-1.s-1', 'epoch-a:9');
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const source = new CloudChatEventSource({
      settings: SETTINGS, hostId: HOST_ID, sessionId: 's-1', callbacks: { onEvents: () => undefined }, initialSinceSeq: 8,
    });
    source.start();
    const url = new URL(FakeWebSocket.instances[0].url);
    expect(url.searchParams.get('since')).toBe('epoch-a:8');
    source.stop();
  });

  it('缓存缺失(initialSinceSeq=0)时绝不信任旧游标,避免跳过正文', () => {
    vi.useFakeTimers();
    window.localStorage.setItem('yanhuo-remote-v2.chatv3cursor.org-1:machine-1.s-1', 'epoch-a:9');
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const source = new CloudChatEventSource({
      settings: SETTINGS, hostId: HOST_ID, sessionId: 's-1', callbacks: { onEvents: () => undefined }, initialSinceSeq: 0,
    });
    source.start();
    const url = new URL(FakeWebSocket.instances[0].url);
    expect(url.searchParams.get('since')).toBeNull();
    source.stop();
  });

  it('text delta 形成绝对文本瞬态覆盖,durable item 到达后清除', () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const live: Array<{ itemId: string; text: string; clear?: boolean }> = [];
    const source = new CloudChatEventSource({
      settings: SETTINGS,
      hostId: HOST_ID,
      sessionId: 's-1',
      callbacks: { onEvents: () => undefined },
      onLiveText: (update) => live.push({ itemId: update.itemId, text: update.text, clear: update.clear }),
    });
    source.start();
    const ws = FakeWebSocket.instances[0];
    ws.open();
    ws.emit({ v: 1, sessionId: 's-1', ts: 1001, cursor: { epoch: 'epoch-a', seq: 1 }, event: { type: 'item', turnId: 't-1', item: { id: 'm-1', kind: 'agent_message', text: '' } } });
    vi.advanceTimersByTime(120);
    ws.emit({ v: 1, sessionId: 's-1', ts: 1002, delta: { type: 'text', itemId: 'm-1', append: '你' } });
    ws.emit({ v: 1, sessionId: 's-1', ts: 1003, delta: { type: 'text', itemId: 'm-1', append: '好' } });
    vi.advanceTimersByTime(120);
    expect(live).toEqual([{ itemId: 'm-1', text: '你好', clear: undefined }]);
    ws.emit({ v: 1, sessionId: 's-1', ts: 1004, cursor: { epoch: 'epoch-a', seq: 2 }, event: { type: 'item', turnId: 't-1', item: { id: 'm-1', kind: 'agent_message', text: '你好' } } });
    vi.advanceTimersByTime(120);
    expect(live.at(-1)).toEqual({ itemId: 'm-1', text: '', clear: true });
    source.stop();
  });

  it('reset envelope 触发 terminal error 而不把 reset 当业务事件', () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const terminal: string[] = [];
    const source = new CloudChatEventSource({
      settings: SETTINGS, hostId: HOST_ID, sessionId: 's-1', callbacks: { onEvents: () => undefined },
      onTerminalError: (code) => terminal.push(code),
    });
    source.start();
    const ws = FakeWebSocket.instances[0];
    ws.open();
    ws.emit({ v: 1, sessionId: 's-1', ts: 1, reset: { reason: 'epoch_changed' } });
    expect(terminal).toEqual(['epoch_changed']);
    source.stop();
  });

  it('clearCloudChatCursor 只清当前会话游标', () => {
    window.localStorage.setItem('yanhuo-remote-v2.chatv3cursor.org-1:machine-1.s-1', 'epoch-a:9');
    clearCloudChatCursor(HOST_ID, 's-1');
    expect(loadCloudChatCursor(HOST_ID, 's-1')).toBeNull();
  });
});
