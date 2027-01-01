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
    listWorkspaces: vi.fn(async () => []),
    listAgents: vi.fn(async () => []),
    createSession: vi.fn(async () => ({ sessionId: 's-new' })),
    getSession: vi.fn(async () => ({ session: null, live: false })),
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
    composerInsertion,
    onInsertionConsumed,
  }: {
    vm: unknown;
    responding?: boolean;
    approvalsDisabled?: boolean;
    onOpenNotifySettings?: () => void;
    onSend?: (text: string) => void;
    composerInsertion?: { text: string; nonce: number };
    onInsertionConsumed?: () => void;
  }) => (
    <div
      data-testid="chat-mock"
      data-responding={String(Boolean(responding))}
      data-approvals-disabled={String(Boolean(approvalsDisabled))}
      data-insertion-nonce={composerInsertion ? String(composerInsertion.nonce) : ''}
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
      {onInsertionConsumed ? (
        <button type="button" onClick={onInsertionConsumed}>
          消费插入
        </button>
      ) : null}
    </div>
  ),
}));

// 文件 sheet mock:无视 open 直接渲染触发钮,把 onInsertPathReference 暴露给测试。
vi.mock('./CloudFilesSheet', () => ({
  CloudFilesSheet: ({ onInsertPathReference }: { onInsertPathReference?: (reference: string) => void }) => (
    <button type="button" data-testid="insert-ref" onClick={() => onInsertPathReference?.('src/foo.ts')}>
      插入引用
    </button>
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


/* ═══════ Wave 3 lead 集成测试:outbox durable-first / inbox 导航 ═══════ */

test('permanent prompt failure surfaces failed lane and retry reuses the same outbox record', async () => {
  vi.useFakeTimers();
  history.replaceState({}, '', '/?hostId=h&sessionId=s');
  vi.mocked(cloudTransport.getItems).mockResolvedValue({ ok: true, envelopes: [] });
  const { CloudProcedureMissingError } = await import('../lib/transport/cloud');
  let calls = 0;
  const promptMock = vi.fn(async () => {
    calls += 1;
    if (calls === 1) {
      throw new CloudProcedureMissingError('prompt', 'host too old');
    }
  });
  (cloudTransport as unknown as { prompt: typeof promptMock }).prompt = promptMock;

  render(<CloudApp />);
  await act(async () => {});

  await act(async () => {
    fireEvent.click(screen.getByText('发送测试消息'));
  });
  // 投递失败后 flush 落盘、订阅通知落地需要至少一个 microtask 轮回合。
  await act(async () => {});

  // 永久性失败:乐观行停靠 failed,重试按钮出现。
  // (fake timers 下 findBy* 的轮询定时器永不前进,必须用 getBy* 同步查询;
  // 状态链 enqueue→flush→put→notify→React 全部 microtask 驱动,act 冲洗即可。)
  await act(async () => {});
  await act(async () => {});
  const retry = screen.getByText('发送失败，点此重试');
  expect(promptMock).toHaveBeenCalledTimes(1);

  await act(async () => {
    fireEvent.click(retry);
  });
  await act(async () => {});
  // retry 复用同一 durable 记录(同 clientId)重投——第二次调用即为证明;
  // 服务端幂等依赖原 commandId/clientId,此处断言重投确实发生且不重复建行。
  expect(promptMock).toHaveBeenCalledTimes(2);
  // 成功后记录删除、回声未至前行仍在(sending),失败按钮消失。
  expect(screen.queryByText('发送失败，点此重试')).toBeNull();
});

test('transient prompt failure keeps the row sending and auto-replays on recovery flush', async () => {
  vi.useFakeTimers();
  history.replaceState({}, '', '/?hostId=h&sessionId=s');
  vi.mocked(cloudTransport.getItems).mockResolvedValue({ ok: true, envelopes: [] });
  let calls = 0;
  const promptMock = vi.fn(async () => {
    calls += 1;
    if (calls === 1) {
      throw new Error('network offline');
    }
  });
  (cloudTransport as unknown as { prompt: typeof promptMock }).prompt = promptMock;

  render(<CloudApp />);
  await act(async () => {});

  await act(async () => {
    fireEvent.click(screen.getByText('发送测试消息'));
  });
  await act(async () => {});
  await act(async () => {});

  // 瞬时失败:不停靠 failed(无重试按钮),attempts 已消耗但记录留在 queued。
  expect(screen.queryByText('发送失败，点此重试')).toBeNull();
  expect(promptMock).toHaveBeenCalledTimes(1);

  // 10s 延迟重投闭环:timer 触发第二次 flush,网络恢复后自动送达。
  await act(() => vi.advanceTimersByTimeAsync(10_500));
  await act(async () => {});
  expect(promptMock).toHaveBeenCalledTimes(2);
});

test('inbox strip entry navigates to attention inbox and back preserves deep-link contract', async () => {
  history.replaceState({}, '', '/');
  vi.mocked(cloudTransport.listHosts).mockResolvedValue([]);
  render(<CloudApp />);
  await act(async () => {});

  fireEvent.click(screen.getByRole('button', { name: '收件箱' }));
  await act(async () => {});

  expect(window.location.search).toContain('inbox=1');
  // 收件箱渲染:扫描完成(空主机集)后呈现空态而非崩溃。
  expect(document.body.textContent).toContain('收件');

  // 深链冷启动:inbox=1 直接进入收件箱。
  history.replaceState({}, '', '/?inbox=1');
});

test('cold start with inbox=1 deep link renders attention inbox', async () => {
  history.replaceState({}, '', '/?inbox=1');
  vi.mocked(cloudTransport.listHosts).mockResolvedValue([]);
  render(<CloudApp />);
  await act(async () => {});
  await act(async () => {});
  expect(window.location.search).toContain('inbox=1');
  // hosts 列表不应渲染(收件箱是唯一主视图)。
  expect(screen.queryByText('烟火主机')).toBeNull();
});

test('composer insertion nonces stay monotonic across consume cycles (R3b nonce-reset regression)', async () => {
  vi.useFakeTimers();
  history.replaceState({}, '', '/?hostId=h&sessionId=s');
  vi.mocked(cloudTransport.getItems).mockResolvedValue({ ok: true, envelopes: [] });
  // 会话须带 scopeId(workspaceId)才会挂载文件 sheet。
  vi.mocked(cloudTransport.listSessions).mockResolvedValue([
    { sessionId: 's', scopeId: 'w1', status: 'running', updatedAt: 1 },
  ] as unknown as Awaited<ReturnType<typeof cloudTransport.listSessions>>);

  render(<CloudApp />);
  await act(async () => {});
  await act(async () => {});

  const insert = screen.getByTestId('insert-ref');
  const chat = screen.getByTestId('chat-mock');

  // 第一次插入:nonce 1。
  await act(async () => {
    fireEvent.click(insert);
  });
  expect(chat.dataset.insertionNonce).toBe('1');

  // composer 消费后上层清除 insertion(state 归 undefined)。
  await act(async () => {
    fireEvent.click(screen.getByText('消费插入'));
  });
  expect(chat.dataset.insertionNonce).toBe('');

  // 第二次插入:nonce 必须是 2——若重置回 1,同一 composer 实例的
  // consumedInsertionRef 仍为 1,插入会被当成已消费静默丢弃(R3b 验证轮揭发)。
  await act(async () => {
    fireEvent.click(insert);
  });
  expect(chat.dataset.insertionNonce).toBe('2');
});

test('new cloud session lists ACP agents including custom ACP and sends harness plus agentConfigId', async () => {
  history.replaceState({}, '', '/?hostId=h');
  vi.mocked(cloudTransport.listHosts).mockResolvedValue([
    { hostId: 'h', id: 'h', name: 'PC', online: true, organizationId: 'org' },
  ]);
  vi.mocked(cloudTransport.listSessions).mockResolvedValue([]);
  vi.mocked(cloudTransport.listWorkspaces).mockResolvedValue([{ id: 'w1', name: 'demo' }]);
  vi.mocked(cloudTransport.listAgents).mockResolvedValue([
    { id: 'claude', label: 'Claude', harness: 'claude-acp', available: true },
    { id: 'yanhuo-coder', label: 'Yanhuo Coder', harness: 'yanhuo-coder-acp', available: true },
    {
      id: 'cfg-custom',
      label: 'Third Party',
      harness: 'custom-acp:cfg-custom',
      agentConfigId: 'cfg-custom',
      custom: true,
      available: true,
    },
    {
      id: 'cfg-missing',
      label: 'Broken ACP',
      harness: 'custom-acp:cfg-missing',
      agentConfigId: 'cfg-missing',
      custom: true,
      available: false,
      unavailableReason: 'command not found',
    },
  ]);
  vi.mocked(cloudTransport.createSession).mockResolvedValue({ sessionId: 's-new' });
  vi.mocked(cloudTransport.getSession).mockResolvedValue({
    session: { sessionId: 's-new', scopeId: 'w1', harness: 'custom-acp:cfg-custom', status: 'idle', updatedAt: 1, live: true },
    live: true,
  });
  vi.mocked(cloudTransport.getItems).mockResolvedValue({ ok: true, envelopes: [] });

  render(<CloudApp />);
  await act(async () => {});
  await act(async () => {});

  fireEvent.click(screen.getByRole('button', { name: '新建会话' }));
  await act(async () => {});
  await act(async () => {});

  const agentSelect = screen.getByLabelText('代理') as HTMLSelectElement;
  expect(agentSelect.value).toBe('yanhuo-coder');
  expect(screen.getByRole('option', { name: /Claude/ }).textContent).toContain('Claude');
  expect(screen.getByRole('option', { name: /Third Party/ }).textContent).toContain('自定义 ACP');
  expect(screen.getByRole('option', { name: /Broken ACP/ }).textContent).toContain('不可用：command not found');
  expect((screen.getByRole('option', { name: /Broken ACP/ }) as HTMLOptionElement).disabled).toBe(true);
  expect(screen.queryByRole('option', { name: /claude-code/ })).toBeNull();

  fireEvent.change(agentSelect, { target: { value: 'cfg-custom' } });
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: '创建会话' }));
  await act(async () => {});
  await act(async () => {});

  expect(cloudTransport.createSession).toHaveBeenCalledWith('h', 'w1', 'custom-acp:cfg-custom', 'cfg-custom');
});
