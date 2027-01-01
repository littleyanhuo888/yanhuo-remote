import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fetchHostDiagnostics,
  HostDiagnosticsFetchError,
  isDiagnosticsEndpointGone,
  parseHostDiagnostics,
} from './hostDiagnosticsClient';
import { clearCloudSession, saveCloudSession } from '../../lib/transport/cloud';

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: '',
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

function fakeJwt(expSeconds: number): string {
  const payload = btoa(JSON.stringify({ exp: expSeconds }));
  const encoded = payload.split('+').join('-').split('/').join('_').replace(/=+$/, '');
  return ['eyJhbGciOiJSUzI1NiJ9', encoded, 'sig'].join('.');
}

function installSession(): void {
  saveCloudSession({
    token: 'opaque-session',
    jwt: fakeJwt(Math.floor(Date.now() / 1000) + 3600),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    user: { id: 'user-1', name: 'alice' },
  });
}

function payload() {
  return {
    hostId: 'org:machine',
    online: true,
    metrics: {
      connectionsTotal: 3,
      replacementsTotal: 1,
      lastHandshakeStage: 'active',
      lastConnectedAt: 1_700_000_000_000,
      lastDisconnectAt: 1_700_000_100_000,
      lastDisconnectReason: 'replaced',
      rttMs: 42,
      rttSamples: 8,
      activeStreams: 2,
      drainingConnections: 1,
      streamOpenFailures: 4,
      drainTimeoutsTotal: 5,
      drainedReplacedTotal: 6,
      connectionsRefusedDrain: 7,
    },
    recentConnections: [{
      connId: 'conn-1',
      instanceId: 'inst-1',
      state: 'closed',
      connectedAt: 1_700_000_000_000,
      disconnectedAt: 1_700_000_100_000,
      disconnectReason: 'replaced',
      replaced: true,
    }],
    activeStreams: 2,
    guard: {
      paused: false,
      keepAwakeActive: true,
      version: '1.2.3',
      org: {
        state: 'running',
        pid: 1234,
        adopted: true,
        consecutiveFailures: 0,
        failuresInWindow: 1,
        givenUp: false,
        runningSessions: 2,
        awaitingApprovalSessions: 1,
        updatedAt: 1_700_000_100_000,
      },
    },
  };
}

describe('hostDiagnosticsClient', () => {
  beforeEach(() => {
    window.localStorage.clear();
    clearCloudSession();
    vi.unstubAllGlobals();
  });

  it('parses the exact RFC diagnostics fields without inventing workspace/agent counts', () => {
    const parsed = parseHostDiagnostics(payload());
    expect(parsed.hostId).toBe('org:machine');
    expect(parsed.online).toBe(true);
    expect(parsed.metrics).toMatchObject({
      connectionsTotal: 3,
      replacementsTotal: 1,
      rttMs: 42,
      activeStreams: 2,
      connectionsRefusedDrain: 7,
    });
    expect(parsed.recentConnections[0]).toMatchObject({ connId: 'conn-1', replaced: true });
    expect(parsed.guard?.org).toMatchObject({ state: 'running', runningSessions: 2 });
    expect(parsed).not.toHaveProperty('workspaceCount');
    expect(parsed).not.toHaveProperty('agentCount');
  });

  it('calls the controld REST endpoint with Bearer JWT and escaped host id', async () => {
    installSession();
    const fetchMock = vi.fn(async () => jsonResponse(payload()));
    vi.stubGlobal('fetch', fetchMock);

    const result = await fetchHostDiagnostics('org:machine');

    expect(result.hostId).toBe('org:machine');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/mobile/hosts/org%3Amachine/diagnostics');
    expect(init.method).toBe('GET');
    expect(new Headers(init.headers).get('Authorization')).toMatch(/^Bearer eyJ/);
    expect(init.credentials).toBe('same-origin');
  });

  it('marks 404 as endpoint-gone so the sheet does not retry-loop old controld versions', async () => {
    installSession();
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: 'NOT_FOUND' }, 404)));

    let captured: unknown;
    try {
      await fetchHostDiagnostics('org:machine');
    } catch (error) {
      captured = error;
    }

    expect(captured).toBeInstanceOf(HostDiagnosticsFetchError);
    expect(isDiagnosticsEndpointGone(captured)).toBe(true);
    expect((captured as Error).message).toMatch(/诊断端点不可用/);
  });
});
