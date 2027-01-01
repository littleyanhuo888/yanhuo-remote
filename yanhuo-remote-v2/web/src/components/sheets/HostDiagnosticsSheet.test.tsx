import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { HostDiagnosticsSheet } from './HostDiagnosticsSheet';
import { HostDiagnosticsFetchError } from './hostDiagnosticsClient';
import type { HostDiagnostics } from './hostDiagnosticsClient';

function diagnosticsFixture(overrides: Partial<HostDiagnostics> = {}): HostDiagnostics {
  return {
    hostId: 'org:machine',
    online: true,
    metrics: {
      connectionsTotal: 13,
      replacementsTotal: 4,
      lastHandshakeStage: 'active',
      lastConnectedAt: 1_700_000_000_000,
      lastDisconnectAt: 1_700_000_100_000,
      lastDisconnectReason: 'replaced',
      rttMs: 42,
      rttSamples: 8,
      activeStreams: 3,
      drainingConnections: 2,
      streamOpenFailures: 5,
      drainTimeoutsTotal: 6,
      drainedReplacedTotal: 7,
      connectionsRefusedDrain: 9,
    },
    recentConnections: [
      {
        connId: 'conn-old',
        instanceId: 'inst-old',
        state: 'closed',
        connectedAt: 1_700_000_000_000,
        disconnectedAt: 1_700_000_050_000,
        disconnectReason: 'replaced',
        replaced: true,
      },
      {
        connId: 'conn-new',
        instanceId: 'inst-new',
        state: 'active',
        connectedAt: 1_700_000_050_000,
      },
    ],
    activeStreams: 3,
    guard: {
      paused: true,
      pausedUntil: 1_700_000_200_000,
      pauseReason: '用户暂停',
      keepAwakeActive: true,
      version: 'guard-1',
      org: {
        state: 'running',
        pid: 4321,
        adopted: true,
        consecutiveFailures: 0,
        failuresInWindow: 2,
        givenUp: false,
        lastError: '',
        runningSessions: 5,
        awaitingApprovalSessions: 2,
        updatedAt: 1_700_000_100_000,
      },
    },
    ...overrides,
  };
}

function renderSheet(fetcher: (hostId: string) => Promise<HostDiagnostics>, props: Partial<Parameters<typeof HostDiagnosticsSheet>[0]> = {}) {
  return render(
    <HostDiagnosticsSheet
      open={true}
      onClose={() => {}}
      hostId="org:machine"
      hostLabel="办公室主机"
      fetcher={fetcher}
      refreshIntervalMs={0}
      {...props}
    />,
  );
}

describe('HostDiagnosticsSheet', () => {
  it('renders online state, relay metrics, recent connections and guard fields honestly', async () => {
    const fetcher = vi.fn(async () => diagnosticsFixture());
    renderSheet(fetcher);

    expect(await screen.findByText('在线')).toBeInTheDocument();
    expect(fetcher).toHaveBeenCalledWith('org:machine');
    expect(screen.getByText('办公室主机')).toBeInTheDocument();
    expect(screen.getByText('连接总数')).toBeInTheDocument();
    expect(screen.getByText('13')).toBeInTheDocument();
    expect(screen.getByText('替换次数')).toBeInTheDocument();
    expect(screen.getByText('4')).toBeInTheDocument();
    expect(screen.getByText('42 ms')).toBeInTheDocument();
    expect(screen.getByText('conn-new')).toBeInTheDocument();
    expect(screen.getByText('conn-old')).toBeInTheDocument();
    expect(screen.getByText('被替换')).toBeInTheDocument();
    expect(screen.getByText('用户暂停')).toBeInTheDocument();
    expect(screen.getByText('guard-1')).toBeInTheDocument();
    expect(screen.getByText('4,321')).toBeInTheDocument();
    expect(screen.getByText('待审批会话')).toBeInTheDocument();
    expect(screen.getByText(/诊断端点不提供 workspace\/agent 计数/)).toBeInTheDocument();
  });

  it('manual refresh reuses the injected fetcher', async () => {
    const fetcher = vi.fn(async () => diagnosticsFixture());
    renderSheet(fetcher);

    expect(await screen.findByText('在线')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '刷新诊断' }));

    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
  });

  it('stops automatic polling after a 404 endpoint-gone failure', async () => {
    const fetcher = vi.fn(async (): Promise<HostDiagnostics> => {
      throw new HostDiagnosticsFetchError('诊断端点不可用,或当前账号没有这台主机的访问权限。', 404);
    });
    renderSheet(fetcher, { refreshIntervalMs: 20 });

    expect(await screen.findByText(/已停止自动轮询/)).toBeInTheDocument();
    await new Promise((resolve) => window.setTimeout(resolve, 70));
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('renders missing guard as unavailable without weakening relay metrics', async () => {
    const fixture = diagnosticsFixture();
    delete fixture.guard;
    const fetcher = vi.fn(async () => fixture);
    renderSheet(fetcher);

    expect(await screen.findByText('在线')).toBeInTheDocument();
    expect(screen.getByText(/guard 信息不可用/)).toBeInTheDocument();
    expect(screen.getByText('连接总数')).toBeInTheDocument();
  });

  it('shows disconnect reason and offline state when the host is offline', async () => {
    const fixture = diagnosticsFixture({ online: false });
    fixture.metrics.lastHandshakeStage = 'closed';
    const fetcher = vi.fn(async () => fixture);
    renderSheet(fetcher);

    expect(await screen.findByText('离线')).toBeInTheDocument();
    expect(screen.getAllByText('已关闭').length).toBeGreaterThan(0);
    expect(screen.getByText('断开原因')).toBeInTheDocument();
    expect(screen.getByText('replaced')).toBeInTheDocument();
  });
});
