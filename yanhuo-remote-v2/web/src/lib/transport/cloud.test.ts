import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearCloudSession,
  consumeCloudOAuthCallback,
  detectCloudDeployment,
  loadCloudSession,
  saveCloudSession,
} from './cloud';
import type { CloudSession } from './types';

function jsonResponse(body: unknown, init: { status?: number } = {}): Response {
  const status = init.status ?? 200;
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: '',
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

function makeSession(overrides: Partial<CloudSession> = {}): CloudSession {
  return {
    token: 'session-token',
    jwt: 'jwt-token',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    user: { id: 'user-1', name: 'alice' },
    ...overrides,
  } as CloudSession;
}

describe('cloud transport auth helpers', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.history.replaceState({}, '', '/');
    vi.unstubAllGlobals();
  });

  it('consumes ?oauth_ticket once, stores the session and strips the URL', async () => {
    window.history.replaceState({}, '', '/?oauth_ticket=ticket-1');
    const fetchMock = vi.fn(async (_input: unknown) =>
      jsonResponse({
        token: 'session-token',
        jwt: 'jwt-token',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        user: { id: 'user-1', name: 'alice' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const outcome = await consumeCloudOAuthCallback();
    expect(outcome.handled).toBe(true);
    expect(outcome.session?.token).toBe('session-token');
    expect(outcome.session?.user?.name).toBe('alice');
    expect(window.location.search).toBe('');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('/api/auth/mobile/yanhuo/exchange');

    // 再次调用不得重复消费同一张票据。
    const again = await consumeCloudOAuthCallback();
    expect(again.handled).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('surfaces oauth_error query params as friendly errors', async () => {
    window.history.replaceState({}, '', '/?oauth_error=invalid_state');
    const outcome = await consumeCloudOAuthCallback();
    expect(outcome.handled).toBe(true);
    expect(outcome.error).toBe('登录请求已过期，请重新发起。');
    expect(window.location.search).toBe('');
  });

  it('reports exchange failures instead of storing partial sessions', async () => {
    window.history.replaceState({}, '', '/?oauth_ticket=ticket-1');
    vi.stubGlobal('fetch', vi.fn(async (_input: unknown) => jsonResponse({ error: 'ticket expired' }, { status: 401 })));
    const outcome = await consumeCloudOAuthCallback();
    expect(outcome.handled).toBe(true);
    expect(outcome.error).toBe('登录票据已失效，请重新登录。');
    expect(outcome.session).toBeUndefined();
    expect(loadCloudSession()).toBeNull();
  });

  it('expires stored sessions and ignores forged shapes', () => {
    saveCloudSession(makeSession({ expiresAt: new Date(Date.now() - 1).toISOString() }));
    expect(loadCloudSession()).toBeNull();
    saveCloudSession({ token: 'abc', user: { id: 'u', name: 'u' } } as never);
    expect(loadCloudSession()).toBeNull();
    saveCloudSession(makeSession());
    expect(loadCloudSession()?.token).toBe('session-token');
    clearCloudSession();
    expect(loadCloudSession()).toBeNull();
  });

  it('detects cloud deployments from /healthz', async () => {
    const fetchMock = vi.fn(async (_input: unknown) => jsonResponse({ service: 'yanhuo-control', mode: 'cloud' }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await detectCloudDeployment()).toBe(true);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('/healthz');
  });

  it('reports non-cloud deployments when the health endpoint differs or is absent', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_input: unknown) => jsonResponse({ service: 'yanhuo-relay' })));
    expect(await detectCloudDeployment()).toBe(false);
    vi.stubGlobal('fetch', vi.fn(async (_input: unknown) => jsonResponse({}, { status: 404 })));
    expect(await detectCloudDeployment()).toBe(false);
  });
});

function fakeJwt(expSeconds: number): string {
  const payload = btoa(JSON.stringify({ exp: expSeconds }));
  const encoded = payload.split('+').join('-').split('/').join('_').replace(/=+$/, '');
  return ['eyJhbGciOiJSUzI1NiJ9', encoded, 'sig'].join('.');
}

describe('ControlCloudTransport tRPC wire format', () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.unstubAllGlobals();
    saveCloudSession({
      token: 'session-token',
      jwt: fakeJwt(Math.floor(Date.now() / 1000) + 3600),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      user: { id: 'user-1', name: 'alice' },
    } as never);
  });

  it('encodes chat-v3 queries as plain JSON and unwraps superjson responses', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse([{ result: { data: { json: [{ sessionId: 's1', scopeId: 'w1', harness: 'claude-code', status: 'running', updatedAt: 1, live: true }] } } }]),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { cloudTransport } = await import('./cloud');
    const sessions = await cloudTransport.listSessions('org:machine');
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.sessionId).toBe('s1');
    const [url, init] = (fetchMock.mock.calls as unknown as Array<[unknown, RequestInit?]>)[0] as [unknown, RequestInit];
    expect(String(url)).toContain('/hosts/org%3Amachine/chat-v3/trpc/listSessions');
    expect(String(url)).toContain('batch=1');
    expect(init.method).toBe('GET');
    expect(JSON.parse(new URL(String(url), 'http://localhost').searchParams.get('input')!)).toEqual({0:{limit:100}});
    expect(new Headers(init.headers).get('authorization')).toMatch(/^Bearer eyJ/);
  });

  it('keeps the directory on the selected host and sends plain session mutations', async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => jsonResponse([{ result: { data: { json: [] } } }]));
    vi.stubGlobal('fetch', fetchMock);
    const { cloudTransport } = await import('./cloud');
    await cloudTransport.listAgents('org:b');
    const url = new URL(fetchMock.mock.calls[0]![0], 'http://localhost');
    expect(url.pathname).toBe('/hosts/org%3Ab/trpc/agents.installedChatAgents');
    expect(JSON.parse(url.searchParams.get('input')!)).toEqual({0:{json:{}}});
    await cloudTransport.createSession('org:b', 'w', 'yanhuo-coder-acp');
    expect(JSON.parse(fetchMock.mock.calls[1]![1].body as string)[0]).toMatchObject({workspaceId:'w',harness:'yanhuo-coder-acp'});
  });

  it('lists additive installedChatAgents fields and sends harness plus agentConfigId', async () => {
    const fetchMock = vi.fn(async (url: string, _init: RequestInit) => {
      if (String(url).includes('agents.installedChatAgents')) {
        return jsonResponse([{ result: { data: { json: [
          { id: 'yanhuo-coder', label: 'Yanhuo Coder', harness: 'yanhuo-coder-acp', available: true },
          { id: 'cfg-custom', label: 'Third Party', harness: 'custom-acp:cfg-custom', agentConfigId: 'cfg-custom', custom: true, available: false, unavailableReason: 'command not found' },
        ] } } }]);
      }
      return jsonResponse([{ result: { data: { json: { sessionId: 's-new' } } } }]);
    });
    vi.stubGlobal('fetch', fetchMock);
    const { cloudTransport } = await import('./cloud');
    const agents = await cloudTransport.listAgents('org:b');
    expect(agents).toEqual([
      { id: 'yanhuo-coder', label: 'Yanhuo Coder', harness: 'yanhuo-coder-acp', available: true },
      { id: 'cfg-custom', label: 'Third Party', harness: 'custom-acp:cfg-custom', agentConfigId: 'cfg-custom', custom: true, available: false, unavailableReason: 'command not found' },
    ]);
    await cloudTransport.createSession('org:b', 'w');
    expect(JSON.parse(fetchMock.mock.calls[1]![1].body as string)[0]).toMatchObject({ workspaceId: 'w', harness: 'yanhuo-coder-acp' });
    expect(JSON.parse(fetchMock.mock.calls[1]![1].body as string)[0].agentConfigId).toBeUndefined();
    await cloudTransport.createSession('org:b', 'w', 'custom-acp:cfg-custom', 'cfg-custom');
    expect(JSON.parse(fetchMock.mock.calls[2]![1].body as string)[0]).toMatchObject({
      workspaceId: 'w',
      harness: 'custom-acp:cfg-custom',
      agentConfigId: 'cfg-custom',
    });
  });

  it('uploads images only to the selected host and keeps retry IDs stable',async()=>{
    const fetchMock=vi.fn(async (url:string,_init:RequestInit)=>jsonResponse([{result:{data:url.includes('attachments.upload')?{json:{attachmentId:'file'}}:{ok:true}}}]));
    vi.stubGlobal('fetch',fetchMock);
    const {cloudTransport}=await import('./cloud');
    await cloudTransport.prompt('org:b','s','',[{id:'img',name:'image.png',size:1,mimeType:'image/png',width:1,height:1,base64:'YQ==',previewUrl:'blob:fixture'}],'retry-id');
    expect(fetchMock.mock.calls[0]![0]).toContain('/hosts/org%3Ab/trpc/attachments.upload');
    expect(JSON.parse(String(fetchMock.mock.calls[1]![1].body))[0]).toMatchObject({commandId:'retry-id',clientId:'retry-id',content:[{attachmentId:'file'}]});
  });

  it('surfaces superjson error envelopes as Error messages', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse([{ error: { json: { message: 'session not found', code: -32004 } } }]),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { cloudTransport } = await import('./cloud');
    await expect(cloudTransport.getSession('org:machine', 's1')).rejects.toThrow('session not found');
  });

  it('refreshes an expired JWT through /api/auth/token before calling the host', async () => {
    const expiredJwt = fakeJwt(Math.floor(Date.now() / 1000) - 10);
    saveCloudSession({
      token: 'session-token',
      jwt: expiredJwt,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      user: { id: 'user-1', name: 'alice' },
    } as never);
    const freshJwt = fakeJwt(Math.floor(Date.now() / 1000) + 3600);
    const renewedExpiresAt = new Date(Date.now() + 30 * 24 * 3600_000).toISOString();
    const fetchMock = vi.fn(async (input: unknown) => {
      if (String(input).includes('/api/auth/token')) {
        return jsonResponse({ token: freshJwt, expiresAt: renewedExpiresAt });
      }
      return jsonResponse({ hosts: [] });
    });
    vi.stubGlobal('fetch', fetchMock);
    const { cloudTransport } = await import('./cloud');
    await cloudTransport.listHosts();
    const calls = fetchMock.mock.calls as Array<[unknown, RequestInit?]>;
    const tokenCall = calls.find((c) => String(c[0]).includes('/api/auth/token'));
    expect(tokenCall).toBeDefined();
    expect(new Headers(tokenCall?.[1]?.headers).get('authorization')).toBe('Bearer session-token');
    expect(loadCloudSession()?.expiresAt).toBe(renewedExpiresAt);
    const hostsCall = calls.find((c) => String(c[0]).includes('/api/mobile/hosts'));
    expect(new Headers(hostsCall?.[1]?.headers).get('authorization')).toBe(`Bearer ${freshJwt}`);
  });

  it('uses one-time tickets instead of JWT in WebSocket URLs and re-fetches on reconnect', async () => {
    vi.useFakeTimers();
    try {
      const jwt = fakeJwt(Math.floor(Date.now() / 1000) + 3600);
      saveCloudSession({
        token: 'session-token',
        jwt,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        user: { id: 'user-1', name: 'alice' },
      } as never);

      let ticketSeq = 0;
      const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
        if (String(input).includes('/api/auth/ws-ticket') && init?.method === 'POST') {
          ticketSeq += 1;
          return jsonResponse({ ticket: `ws-ticket-${ticketSeq}`, expiresAt: new Date(Date.now() + 60_000).toISOString() });
        }
        return jsonResponse({}, { status: 404 });
      });
      vi.stubGlobal('fetch', fetchMock);

      const createdSockets: Array<{ url: string; emit: (type: string, event?: unknown) => void; close: () => void }> = [];
      class FakeWebSocket {
        static OPEN = 1;
        readyState = 1;
        url: string;
        private listeners = new Map<string, Array<(e: unknown) => void>>();
        constructor(url: string) {
          this.url = url;
          createdSockets.push(this);
        }
        addEventListener(type: string, fn: (e: unknown) => void): void {
          const list = this.listeners.get(type) ?? [];
          list.push(fn);
          this.listeners.set(type, list);
        }
        removeEventListener(type: string, fn: (e: unknown) => void): void {
          const list = this.listeners.get(type) ?? [];
          this.listeners.set(type, list.filter((item) => item !== fn));
        }
        emit(type: string, event: unknown = {}): void {
          for (const fn of this.listeners.get(type) ?? []) {
            fn(event);
          }
        }
        send(): void {}
        close(): void {}
      }
      vi.stubGlobal('WebSocket', FakeWebSocket as unknown as typeof WebSocket);

      const flushMicrotasks = async () => {
        for (let i = 0; i < 10; i += 1) {
          await Promise.resolve();
        }
      };

      const { cloudTransport } = await import('./cloud');
      const stopStream = cloudTransport.openStream('org:m', 's1', null, () => {});
      await flushMicrotasks();
      expect(createdSockets.length).toBe(1);
      expect(createdSockets[0]!.url).toContain('ticket=ws-ticket-1');
      expect(createdSockets[0]!.url).not.toContain(jwt);
      expect(createdSockets[0]!.url).not.toContain('token=');

      // Simulate disconnect -> reconnect requests a fresh ticket.
      createdSockets[0]!.emit('close');
      await vi.advanceTimersByTimeAsync(2_000);
      await flushMicrotasks();
      expect(createdSockets.length).toBe(2);
      expect(createdSockets[1]!.url).toContain('ticket=ws-ticket-2');
      expect(createdSockets[1]!.url).not.toContain(jwt);
      stopStream();

      const stopEvents = cloudTransport.subscribeUserEvents(() => {});
      await flushMicrotasks();
      expect(createdSockets.length).toBe(3);
      expect(createdSockets[2]!.url).toContain('/v2/user/events?ticket=ws-ticket-3');
      expect(createdSockets[2]!.url).not.toContain(jwt);
      expect(createdSockets[2]!.url).not.toContain('token=');
      stopEvents();
    } finally {
      vi.useRealTimers();
    }
  });

  it('restores saved session returnTo URL after OAuth callback exchange', async () => {
    window.sessionStorage.clear();
    window.sessionStorage.setItem('yanhuo-remote-v2.cloudReturnTo.v1', '/?hostId=org1%3Ah1&sessionId=s-42');
    window.history.replaceState({}, '', '/?oauth_ticket=ticket-return');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          token: 'session-token',
          jwt: 'jwt-token',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          user: { id: 'user-1', name: 'alice' },
        }),
      ),
    );

    const outcome = await consumeCloudOAuthCallback();
    expect(outcome.handled).toBe(true);
    expect(window.location.search).toBe('?hostId=org1%3Ah1&sessionId=s-42');
    expect(window.sessionStorage.getItem('yanhuo-remote-v2.cloudReturnTo.v1')).toBeNull();
  });

  it('does not log out on 403 from /hosts/ and checks /api/auth/token before logging out on 401 from /hosts/', async () => {
    const jwt = fakeJwt(Math.floor(Date.now() / 1000) + 3600);
    saveCloudSession({
      token: 'session-token',
      jwt,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      user: { id: 'user-1', name: 'alice' },
    } as never);

    const { cloudTransport } = await import('./cloud');

    // Case 1: /hosts/ returns 403 -> session preserved, throws host-forbidden error
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: 'forbidden' }, { status: 403 })));
    await expect(cloudTransport.getSession('org:deleted', 's1')).rejects.toThrow('主机已删除或没有权限');
    expect(loadCloudSession()?.token).toBe('session-token');

    // Case 2: /hosts/ returns 401, /api/auth/token returns 200 -> session preserved (not logged out)
    let tokenChecked = false;
    let hostCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes('/api/auth/token')) {
        tokenChecked = true;
        return jsonResponse({ token: jwt, expiresAt: new Date(Date.now() + 3600_000).toISOString() }, { status: 200 });
      }
      hostCalls += 1;
      return jsonResponse({ error: 'unauthorized' }, { status: 401 });
    }));
    await expect(cloudTransport.getSession('org:deleted', 's1')).rejects.toThrow('主机已删除或没有权限');
    expect(tokenChecked).toBe(true);
    expect(hostCalls).toBe(2);
    expect(loadCloudSession()?.token).toBe('session-token');

    // Case 3: /hosts/ returns 401 and /api/auth/token returns 401 -> session cleared, throws auth error
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes('/api/auth/token')) {
        return jsonResponse({ error: 'expired' }, { status: 401 });
      }
      return jsonResponse({ error: 'unauthorized' }, { status: 401 });
    }));
    await expect(cloudTransport.getSession('org:h', 's1')).rejects.toThrow('登录已过期');
    expect(loadCloudSession()).toBeNull();
  });
});
