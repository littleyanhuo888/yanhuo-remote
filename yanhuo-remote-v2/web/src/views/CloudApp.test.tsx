import { act, fireEvent, render, screen } from '@testing-library/react';
import { vi, test, expect, afterEach, beforeEach } from 'vitest';
import { CloudApp } from './CloudApp';
import { cloudTransport, CloudAuthError, CloudHostForbiddenError } from '../lib/transport/cloud';
import { cloudCache } from '../lib/transport/cloudCache';
import type { CloudEnvelope } from '../lib/transport/types';

vi.mock('../lib/transport/cloud', async (original) => ({
  ...await original<typeof import('../lib/transport/cloud')>(),
  loadCloudSession: () => ({ jwt: 'test', user: { id: 'user-1', name: 'test' } }),
  cloudTransport: {
    listHosts: vi.fn(async () => []),
    listSessions: vi.fn(async () => []),
    subscribeUserEvents: vi.fn(() => () => {}),
    reconnectActiveStreams: vi.fn(),
    getItems: vi.fn(),
    openStream: vi.fn(() => () => {}),
    getNotifyConfig: vi.fn(async () => ({
      enabled: false,
      configured: false,
      hasWebhookUrl: false,
      hasSigningSecret: false,
      hasBotToken: false,
      hasChatId: false,
      hasWebPushEndpoint: false,
      hasWebPushAuth: false,
      hasWebPushP256dh: false,
      hasWebPushVapidKeyPair: false,
      events: {
        approvalRequested: true,
        turnCompleted: true,
        turnFailed: true,
        turnCancelled: true,
        processExit: false,
        hostReconnected: false,
      },
      minTurnDurationMs: 0,
      includePreview: false,
      publicBaseUrl: 'https://cloud.example.com',
      lastTestOk: false,
    })),
    saveNotifyConfig: vi.fn(),
    testNotify: vi.fn(),
  },
}));
vi.mock('../lib/appUpdater', () => ({ useAppUpdater: () => ({ state: {} }) }));
vi.mock('../lib/navigation', () => ({ useSplitViewport: () => false }));
vi.mock('./ChatView', () => ({
  default: ({
    vm,
    responding,
    approvalsDisabled,
    onOpenNotifySettings,
    onSend,
  }: {
    vm: unknown;
    responding?: boolean;
    approvalsDisabled?: boolean;
    onOpenNotifySettings?: () => void;
    onSend?: (text: string) => void;
  }) => (
    <div
      data-testid="chat-mock"
      data-responding={String(Boolean(responding))}
      data-approvals-disabled={String(Boolean(approvalsDisabled))}
    >
      {JSON.stringify(vm)}
      {onOpenNotifySettings ? (
        <button type="button" onClick={onOpenNotifySettings}>
          打开通知设置
        </button>
      ) : null}
      {onSend ? (
        <button type="button" onClick={() => onSend('hello')}>
          发送测试消息
        </button>
      ) : null}
    </div>
  ),
}));

beforeEach(async () => {
  vi.clearAllMocks();
  await cloudCache.clearAll();
});

afterEach(async () => {
  vi.useRealTimers();
  history.replaceState({}, '', '/');
  await cloudCache.clearAll();
});

async function start(error: Error) {
  vi.useFakeTimers();
  history.replaceState({}, '', '/?hostId=h&sessionId=s');
  vi.mocked(cloudTransport.getItems).mockRejectedValueOnce(error).mockResolvedValue({
    ok: true,
    envelopes: [{ event: { type: 'item', item: { kind: 'agent_message', id: 'a', text: 'recovered' } } }],
  } as unknown as Awaited<ReturnType<typeof cloudTransport.getItems>>);
  const app = render(<CloudApp />);
  await act(async () => {});
  return app;
}

test('503 retries and opens stream', async () => {
  const app = await start(new Error('503'));
  await act(() => vi.advanceTimersByTimeAsync(16000));
  expect(cloudTransport.getItems).toHaveBeenCalledTimes(2);
  expect(cloudTransport.openStream).toHaveBeenCalledTimes(1);
  expect(app.container.textContent).toContain('recovered');
});

test('unmount clears retry', async () => {
  (await start(new Error('503'))).unmount();
  window.dispatchEvent(new Event('online'));
  await act(() => vi.advanceTimersByTimeAsync(16000));
  expect(cloudTransport.getItems).toHaveBeenCalledTimes(1);
});

test('expired login stops retries', async () => {
  await start(new CloudAuthError('expired'));
  window.dispatchEvent(new Event('online'));
  await act(() => vi.advanceTimersByTimeAsync(16000));
  expect(cloudTransport.getItems).toHaveBeenCalledTimes(1);
});

test.each(['online', 'visibilitychange'])('%s wakes backoff immediately', async (event) => {
  await start(new Error('503'));
  await act(async () => {
    (event === 'online' ? window : document).dispatchEvent(new Event(event));
  });
  expect(cloudTransport.openStream).toHaveBeenCalledTimes(1);
  await act(() => vi.advanceTimersByTimeAsync(16000));
  expect(cloudTransport.getItems).toHaveBeenCalledTimes(2);
});

test('renders cached snapshot immediately with approvals disabled until live data arrives', async () => {
  const cached: CloudEnvelope[] = [
    {
      v: 1,
      sessionId: 's',
      ts: 1,
      cursor: { epoch: 'e1', seq: 1 },
      event: {
        type: 'item',
        turnId: 't1',
        item: {
          id: 'ap-1',
          kind: 'approval_request',
          startedAtMs: 1,
          title: 'Cached approval',
          status: 'pending',
          options: [{ optionId: 'allow', label: 'Allow', kind: 'allow_once' }],
        },
      },
    },
  ];
  await cloudCache.write('h', 's', 'user-1', cached, null);

  let resolveLive!: (value: Awaited<ReturnType<typeof cloudTransport.getItems>>) => void;
  vi.mocked(cloudTransport.getItems).mockImplementationOnce(
    () => new Promise((resolve) => { resolveLive = resolve; }),
  );

  history.replaceState({}, '', '/?hostId=h&sessionId=s');
  const app = render(<CloudApp />);
  await act(async () => {});

  const chat = app.getByTestId('chat-mock');
  expect(chat.textContent).toContain('Cached approval');
  expect(chat.getAttribute('data-approvals-disabled')).toBe('true');

  await act(async () => {
    resolveLive({
      ok: true,
      envelopes: [
        {
          v: 1,
          sessionId: 's',
          ts: 2,
          cursor: { epoch: 'e1', seq: 2 },
          event: {
            type: 'item',
            turnId: 't1',
            item: { id: 'm-live', kind: 'agent_message', startedAtMs: 2, text: 'live-data' },
          },
        },
      ],
    });
  });

  expect(chat.textContent).toContain('live-data');
  expect(chat.getAttribute('data-approvals-disabled')).toBe('false');
});

test('401 on session list returns to login with reason and preserves session url', async () => {
  window.sessionStorage.clear();
  history.replaceState({}, '', '/?hostId=org1%3Ah1');
  vi.mocked(cloudTransport.listSessions).mockRejectedValueOnce(new CloudAuthError('登录已过期，请重新登录。'));
  vi.mocked(cloudTransport.getItems).mockResolvedValue({ ok: true, envelopes: [] });
  render(<CloudApp />);
  await act(async () => {});
  expect(screen.getByText('使用烟火账号登录')).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toContain('登录已过期');
  expect(window.sessionStorage.getItem('yanhuo-remote-v2.cloudReturnTo.v1')).toBe('/?hostId=org1%3Ah1');
});

test('401 on chat load returns to login with reason and preserves session url', async () => {
  window.sessionStorage.clear();
  history.replaceState({}, '', '/?hostId=org1%3Ah1&sessionId=s-42');
  vi.mocked(cloudTransport.getItems).mockRejectedValueOnce(new CloudAuthError('登录已过期，请重新登录。'));
  render(<CloudApp />);
  await act(async () => {});
  expect(screen.getByText('使用烟火账号登录')).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toContain('登录已过期');
  expect(window.sessionStorage.getItem('yanhuo-remote-v2.cloudReturnTo.v1')).toBe('/?hostId=org1%3Ah1&sessionId=s-42');
});

test('401 on sending message returns to login with reason and preserves session url', async () => {
  window.sessionStorage.clear();
  history.replaceState({}, '', '/?hostId=org1%3Ah1&sessionId=s-99');
  vi.mocked(cloudTransport.getItems).mockResolvedValue({ ok: true, envelopes: [] });
  const promptMock = vi.fn(async () => {
    throw new CloudAuthError('登录已过期，请重新登录。');
  });
  (cloudTransport as unknown as { prompt: typeof promptMock }).prompt = promptMock;
  render(<CloudApp />);
  await act(async () => {});
  await act(async () => {
    fireEvent.click(screen.getByText('发送测试消息'));
  });
  expect(promptMock).toHaveBeenCalledTimes(1);
  expect(screen.getByText('使用烟火账号登录')).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toContain('登录已过期');
  expect(window.sessionStorage.getItem('yanhuo-remote-v2.cloudReturnTo.v1')).toBe('/?hostId=org1%3Ah1&sessionId=s-99');
});

test('host 403 while chat is open keeps login and navigates back to hosts list', async () => {
  history.replaceState({}, '', '/?hostId=org1%3Adeleted&sessionId=s-1');
  vi.mocked(cloudTransport.getItems).mockRejectedValueOnce(new CloudHostForbiddenError('主机已删除或没有权限'));
  vi.mocked(cloudTransport.listHosts).mockResolvedValue([]);
  render(<CloudApp />);
  await act(async () => {});
  expect(screen.queryByText('使用烟火账号登录')).toBeNull();
  expect(window.location.search).toBe('');
  expect(document.body.textContent).toContain('主机已删除或没有权限');
});

test('logout clears cached cloud sessions', async () => {
  await cloudCache.write('h', 's', 'user-1', [], null);
  history.replaceState({}, '', '/');
  render(<CloudApp />);
  await act(async () => {});

  fireEvent.click(screen.getByRole('button', { name: '退出' }));
  await act(async () => {});

  expect(await cloudCache.read('h', 's', 'user-1')).toBeNull();
});

test('stream reset envelope triggers full reload and reopens stream', async () => {
  let streamCallback: ((envelope: CloudEnvelope) => void) | null = null;
  vi.mocked(cloudTransport.openStream).mockImplementation((_h, _s, _since, onEnvelope) => {
    streamCallback = onEnvelope;
    return () => {};
  });
  vi.mocked(cloudTransport.getItems)
    .mockResolvedValueOnce({
      ok: true,
      envelopes: [
        {
          v: 1,
          sessionId: 's',
          ts: 1,
          cursor: { epoch: 'e1', seq: 1 },
          event: { type: 'item', turnId: 't1', item: { id: 'a1', kind: 'agent_message', startedAtMs: 1, text: 'first' } },
        },
      ],
    })
    .mockResolvedValueOnce({
      ok: true,
      envelopes: [
        {
          v: 1,
          sessionId: 's',
          ts: 2,
          cursor: { epoch: 'e2', seq: 1 },
          event: { type: 'item', turnId: 't2', item: { id: 'a2', kind: 'agent_message', startedAtMs: 2, text: 'reloaded' } },
        },
      ],
    });

  history.replaceState({}, '', '/?hostId=h&sessionId=s');
  const app = render(<CloudApp />);
  await act(async () => {});
  expect(app.getByTestId('chat-mock').textContent).toContain('first');

  await act(async () => {
    streamCallback?.({ v: 1, sessionId: 's', ts: 2, reset: { reason: 'invalid_cursor' } });
  });

  expect(cloudTransport.getItems).toHaveBeenCalledTimes(2);
  expect(cloudTransport.openStream).toHaveBeenCalledTimes(2);
  expect(app.getByTestId('chat-mock').textContent).toContain('reloaded');
});

test('opens NotifySettingsSheet without webpush option from hosts and chat views', async () => {
  history.replaceState({}, '', '/');
  render(<CloudApp />);
  await act(async () => {});

  fireEvent.click(screen.getByRole('button', { name: '通知设置' }));
  await act(async () => {});
  const select = screen.getByLabelText('通知渠道') as HTMLSelectElement;
  expect(Array.from(select.options).map((o) => o.value)).not.toContain('webpush');
});

test('approval buttons stay enabled while turnActive is true on live stream', async () => {
  vi.mocked(cloudTransport.getItems).mockResolvedValueOnce({
    ok: true,
    envelopes: [
      {
        v: 1,
        sessionId: 's',
        ts: 1,
        cursor: { epoch: 'e1', seq: 1 },
        event: {
          type: 'turn',
          turn: { id: 't1', status: 'running', startedAtMs: 1 },
        },
      },
      {
        v: 1,
        sessionId: 's',
        ts: 2,
        cursor: { epoch: 'e1', seq: 2 },
        event: {
          type: 'item',
          turnId: 't1',
          item: {
            id: 'ap-live',
            kind: 'approval_request',
            startedAtMs: 2,
            title: 'Allow bash',
            status: 'pending',
            options: [{ optionId: 'allow', label: 'Allow', kind: 'allow_once' }],
          },
        },
      },
    ],
  });

  history.replaceState({}, '', '/?hostId=h&sessionId=s');
  const app = render(<CloudApp />);
  await act(async () => {});

  const chat = app.getByTestId('chat-mock');
  expect(chat.textContent).toContain('"turnActive":true');
  expect(chat.getAttribute('data-responding')).toBe('false');
  expect(chat.getAttribute('data-approvals-disabled')).toBe('false');
});

test('logout from chat page does not write cache back on cleanup, and mount prunes other users', async () => {
  await cloudCache.write(
    'h',
    's-other',
    'other-user',
    [
      {
        v: 1,
        sessionId: 's-other',
        ts: 1,
        cursor: { epoch: 'e1', seq: 1 },
        event: { type: 'item', turnId: 't1', item: { id: 'm0', kind: 'agent_message', startedAtMs: 1, text: 'secret' } },
      },
    ],
    null,
  );
  vi.mocked(cloudTransport.getItems).mockResolvedValueOnce({
    ok: true,
    envelopes: [
      {
        v: 1,
        sessionId: 's',
        ts: 2,
        cursor: { epoch: 'e1', seq: 1 },
        event: { type: 'item', turnId: 't1', item: { id: 'm1', kind: 'agent_message', startedAtMs: 2, text: 'mine' } },
      },
    ],
  });

  history.replaceState({}, '', '/?hostId=h&sessionId=s');
  render(<CloudApp />);
  await act(async () => {});

  expect(await cloudCache.read('h', 's-other', 'other-user')).toBeNull();
  expect(await cloudCache.read('h', 's', 'user-1')).not.toBeNull();

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '退出' }));
  });
  await act(async () => {});

  expect(await cloudCache.read('h', 's', 'user-1')).toBeNull();
});

test('user events disconnect triggers stream reconnect', async () => {
  let onDisconnect: (() => void) | undefined;
  vi.mocked(cloudTransport.subscribeUserEvents).mockImplementation((_onEvent, disconnectCb) => {
    onDisconnect = disconnectCb;
    return () => {};
  });
  vi.mocked(cloudTransport.getItems).mockResolvedValueOnce({ ok: true, envelopes: [] });

  history.replaceState({}, '', '/?hostId=h&sessionId=s');
  render(<CloudApp />);
  await act(async () => {});

  expect(onDisconnect).toBeTypeOf('function');
  onDisconnect?.();
  expect(cloudTransport.reconnectActiveStreams).toHaveBeenCalledTimes(1);
});
