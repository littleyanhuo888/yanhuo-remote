import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App';

function jsonResponse(body: unknown, init: { status?: number } = {}): Response {
  const status = init.status ?? 200;
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

class OAuthTestWebSocket {
  static instances: OAuthTestWebSocket[] = [];
  readonly url: string;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(url: string) {
    this.url = url;
    OAuthTestWebSocket.instances.push(this);
  }
  send(): void {}
  close(): void {
    this.readyState = 3;
  }
}

function installMatchMedia(): void {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }),
  });
}

beforeEach(() => {
  cleanup();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  OAuthTestWebSocket.instances = [];
  installMatchMedia();
  vi.stubGlobal('WebSocket', OAuthTestWebSocket);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('App OAuth 回跳自动消费(M3 P1)', () => {
  it('oauth_ticket 不等待 ConnectSheet:剥离 URL、云端兑换并进入 cloud real 模式', async () => {
    window.history.replaceState(null, '', '/?oauth_ticket=ticket-secret');
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/auth-config')) {
        return Promise.resolve(jsonResponse({ yanhuoOAuth: true, mode: 'cloud' }));
      }
      if (url.endsWith('/api/auth/mobile/yanhuo/exchange')) {
        expect(init?.method).toBe('POST');
        expect(JSON.parse(String(init?.body))).toEqual({ ticket: 'ticket-secret' });
        return Promise.resolve(jsonResponse({
          sessionToken: 'session-secret', controlToken: 'control-secret', expiresAt: 123,
          user: { id: 'user-1', name: '小火' }, organizationId: 'org-1', organizationIds: ['org-1'],
        }));
      }
      if (url.endsWith('/api/mobile/hosts')) {
        return Promise.resolve(jsonResponse({ hosts: [{ hostId: 'org-1:machine', organizationId: 'org-1', machineId: 'machine', name: '工作电脑', online: true }] }));
      }
      return Promise.resolve(jsonResponse({}, { status: 404 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    await waitFor(() => {
      expect(window.localStorage.getItem('yanhuo-remote-v2.authMode')).toBe('cloud');
    });
    expect(window.location.href).not.toContain('ticket-secret');
    expect(window.location.search).not.toContain('oauth_ticket');
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/api/auth/mobile/yanhuo/exchange'))).toBe(true);
    await waitFor(() => {
      expect(screen.queryByText('工作电脑')).not.toBeNull();
    });
    expect(screen.queryByText(/烟火账号 小火 登录成功/)).not.toBeNull();
  });

  it('oauth_error 立即剥离并展示友好中文,同时打开连接设置', async () => {
    window.history.replaceState(null, '', '/?oauth_error=oauth_expired');
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({}, { status: 404 })));
    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    await waitFor(() => {
      expect(screen.queryByText(/烟火登录状态已过期/)).not.toBeNull();
    });
    expect(window.location.search).not.toContain('oauth_error');
    expect(screen.queryByRole('dialog', { name: '连接设置' })).not.toBeNull();
    expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining('/api/auth/mobile/yanhuo/exchange'), expect.anything());
  });
});
