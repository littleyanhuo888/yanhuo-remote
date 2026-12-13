import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionSettings } from './api';
import {
  CloudAuthController,
  CloudApiError,
  cloudSettingsFromAccount,
  consumeOAuthCallbackFromLocation,
  exchangeMobileOAuthTicket,
  exchangeOAuthTicketAuto,
  fetchMobileHosts,
  isCloudSettings,
} from './controlCloud';
import { clearConnectionSettings, loadConnectionSettings, saveConnectionSettings } from './storage';

function jsonResponse(body: unknown, init: { status?: number; statusText?: string } = {}): Response {
  const status = init.status ?? 200;
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: init.statusText ?? '',
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

function fetchMock(): ReturnType<typeof vi.fn> {
  const mock = vi.fn();
  vi.stubGlobal('fetch', mock);
  return mock;
}

function mobilePayload() {
  return {
    sessionToken: 'session-secret',
    token: 'session-secret',
    controlToken: 'control-jwt-secret',
    controlJwt: 'control-jwt-secret',
    expiresAt: 1_800_000_000_000,
    user: { id: 'user-1', name: '小火' },
    organizationId: 'org-1',
    organizationIds: ['org-1', 'org-2'],
  };
}

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('consumeOAuthCallbackFromLocation', () => {
  it('读取 ticket 后立即剥离 oauth_ticket,并保留无害深链参数', () => {
    window.history.replaceState(null, '', '/?oauth_ticket=ticket-secret&hostId=org%3Ahost&sessionId=s-1#chat');
    const result = consumeOAuthCallbackFromLocation();
    expect(result.ticket).toBe('ticket-secret');
    expect(window.location.search).not.toContain('oauth_ticket');
    expect(window.location.href).not.toContain('ticket-secret');
    expect(window.location.search).toContain('hostId=org%3Ahost');
    expect(window.location.hash).toBe('#chat');
  });

  it('oauth_error 转中文并同时剥离,二次读取不重复消费', () => {
    window.history.replaceState(null, '', '/?oauth_error=oauth_expired');
    expect(consumeOAuthCallbackFromLocation().error).toContain('重新发起登录');
    expect(window.location.search).toBe('');
    expect(consumeOAuthCallbackFromLocation()).toEqual({});
  });
});

describe('exchangeMobileOAuthTicket', () => {
  it('POST 一次性 ticket 并映射 session/control token/用户/组织', async () => {
    const mock = fetchMock();
    mock.mockResolvedValueOnce(jsonResponse(mobilePayload()));
    const account = await exchangeMobileOAuthTicket('https://cloud.example.com/', 'ticket-secret');
    expect(account).toMatchObject({
      serverUrl: 'https://cloud.example.com',
      sessionToken: 'session-secret',
      controlToken: 'control-jwt-secret',
      organizationId: 'org-1',
      organizationIds: ['org-1', 'org-2'],
    });
    const [url, init] = mock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://cloud.example.com/api/auth/mobile/yanhuo/exchange');
    expect(url).not.toContain('ticket-secret');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ ticket: 'ticket-secret' });
  });

  it('401 错误是固定中文,不回显 ticket/token/上游原文', async () => {
    const mock = fetchMock();
    mock.mockResolvedValueOnce(jsonResponse({ error: 'expired_or_invalid_ticket', debug: 'ticket-secret session-secret' }, { status: 401 }));
    await expect(exchangeMobileOAuthTicket('https://cloud.example.com', 'ticket-secret')).rejects.toMatchObject({
      code: 'expired_or_invalid_ticket',
      message: '云端登录已失效，请重新使用烟火账号登录。',
    });
  });
});

describe('exchangeOAuthTicketAuto', () => {
  it('controld auth-config 携带 mode 时走移动云端兑换', async () => {
    const mock = fetchMock();
    mock
      .mockResolvedValueOnce(jsonResponse({ yanhuoOAuth: true, mode: 'cloud' }))
      .mockResolvedValueOnce(jsonResponse(mobilePayload()));
    const outcome = await exchangeOAuthTicketAuto('https://cloud.example.com', 'ticket-secret');
    expect(outcome.kind).toBe('cloud');
    expect((mock.mock.calls[1] as [string])[0]).toContain('/api/auth/mobile/yanhuo/exchange');
  });

  it('legacy relayd auth-config 不带 mode 时严格保持 Owner Token 兑换', async () => {
    const mock = fetchMock();
    mock
      .mockResolvedValueOnce(jsonResponse({ yanhuoOAuth: true }))
      .mockResolvedValueOnce(jsonResponse({ token: 'owner-secret', name: 'relay-user' }));
    const outcome = await exchangeOAuthTicketAuto('http://relay.local', 'ticket-secret');
    expect(outcome).toMatchObject({ kind: 'relay', ownerToken: 'owner-secret', relayUrl: 'http://relay.local' });
    expect((mock.mock.calls[1] as [string])[0]).toContain('/api/oauth/exchange');
  });
});

describe('云端连接设置存储', () => {
  it('cloud settings 独立于 Relay Profile 存取,clear 后完全清除', () => {
    const account = {
      serverUrl: 'https://cloud.example.com', sessionToken: 'session-secret', controlToken: 'control-secret', expiresAt: 123,
      user: { id: 'user-1', name: '小火' }, organizationId: 'org-1', organizationIds: ['org-1'],
    };
    const settings = cloudSettingsFromAccount(account);
    saveConnectionSettings(settings);
    const loaded = loadConnectionSettings();
    expect(isCloudSettings(loaded)).toBe(true);
    expect(loaded).toMatchObject({
      authMode: 'cloud', relayUrl: 'https://cloud.example.com', ownerToken: '',
      cloudSessionToken: 'session-secret', cloudControlToken: 'control-secret', cloudUserId: 'user-1',
    });
    clearConnectionSettings();
    expect(loadConnectionSettings()).toEqual({ relayUrl: '', ownerToken: '' });
  });
});

describe('CloudAuthController 状态机', () => {
  const settings: ConnectionSettings = {
    relayUrl: 'https://cloud.example.com', ownerToken: '', authMode: 'cloud', cloudSessionToken: 'session-secret', cloudControlToken: 'jwt',
  };

  it('restoring → authenticated,并通知订阅者', async () => {
    const mock = fetchMock();
    mock.mockResolvedValueOnce(jsonResponse({ userId: 'user-1', user: { id: 'user-1', name: '小火' }, organizationId: 'org-1', authenticated: true }));
    const controller = new CloudAuthController(settings);
    const phases: string[] = [];
    const unsubscribe = controller.subscribe((state) => phases.push(state.phase));
    await expect(controller.restore()).resolves.toMatchObject({ phase: 'authenticated', user: { id: 'user-1' } });
    expect(phases).toEqual(['restoring', 'restoring', 'authenticated']);
    unsubscribe();
  });

  it('/api/mobile/me 401 → expired,绝不进入 authenticated', async () => {
    const mock = fetchMock();
    mock.mockResolvedValueOnce(jsonResponse({ error: 'unauthorized' }, { status: 401 }));
    const controller = new CloudAuthController(settings);
    const state = await controller.restore();
    expect(state.phase).toBe('expired');
    expect(state.error).toContain('重新使用烟火账号登录');
  });

  it('空配置初始即 signed_out', () => {
    expect(new CloudAuthController().state.phase).toBe('signed_out');
  });
});

describe('用户级云端 API', () => {
  it('fetchMobileHosts 使用 Bearer cloud token 且 token 不进 URL', async () => {
    const mock = fetchMock();
    mock.mockResolvedValueOnce(jsonResponse({ hosts: [{ hostId: 'org-1:mac', organizationId: 'org-1', machineId: 'mac', name: '工作电脑', online: true }] }));
    const settings: ConnectionSettings = { relayUrl: 'https://cloud.example.com', ownerToken: '', authMode: 'cloud', cloudSessionToken: 'session-secret' };
    await expect(fetchMobileHosts(settings)).resolves.toEqual([expect.objectContaining({ hostId: 'org-1:mac', online: true })]);
    const [url, init] = mock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://cloud.example.com/api/mobile/hosts');
    expect(url).not.toContain('session-secret');
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer session-secret');
  });

  it('网络错误包装为 CloudApiError,不泄露凭证', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('failed session-secret')));
    const settings: ConnectionSettings = { relayUrl: 'https://cloud.example.com', ownerToken: '', authMode: 'cloud', cloudSessionToken: 'session-secret' };
    const error = await fetchMobileHosts(settings).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(CloudApiError);
    expect((error as Error).message).not.toContain('session-secret');
  });
});
