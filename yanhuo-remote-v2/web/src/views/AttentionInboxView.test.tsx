import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  AttentionInboxView,
  createCloudAttentionInboxSource,
  deriveAttentionRows,
  type AttentionInboxDataSource,
  type AttentionRow,
  type AttentionScanTransport,
} from './AttentionInboxView';
import { CloudProcedureMissingError } from '../lib/transport/cloud';
import type { CloudOutline, CloudSessionRecord } from '../lib/transport/types';

const NOW = 1_000_000_000;

function sessionRecord(sessionId: string, overrides: Partial<CloudSessionRecord> = {}): CloudSessionRecord {
  return {
    sessionId,
    scopeId: 'w1',
    harness: 'claude-code',
    status: 'idle',
    title: `会话 ${sessionId}`,
    updatedAt: NOW - 1_000,
    live: true,
    ...overrides,
  };
}

function emptyOutline(overrides: Partial<CloudOutline> = {}): CloudOutline {
  return { session: null, turns: [], items: [], cursor: null, ...overrides };
}

const deriveOptions = { completedWindowMs: 4 * 3600_000, now: NOW };

describe('deriveAttentionRows', () => {
  it('derives pending approval rows with their options', () => {
    const outline = emptyOutline({
      items: [
        {
          turnId: 't1',
          item: {
            id: 'ap-1',
            kind: 'approval_request',
            startedAtMs: NOW - 500,
            title: 'Run npm test',
            reason: 'npm test --watch',
            status: 'pending',
            options: [
              { optionId: 'allow_once', label: '允许一次', kind: 'allow_once' },
              { optionId: 'reject_once', label: '拒绝', kind: 'reject_once' },
            ],
          },
        },
      ],
    });
    const rows = deriveAttentionRows('h1', '主机一', sessionRecord('s1'), outline, deriveOptions);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: 'approval',
      hostId: 'h1',
      hostName: '主机一',
      sessionId: 's1',
      approvalId: 'ap-1',
      approvalTitle: 'Run npm test',
      approvalDescription: 'npm test --watch',
    });
    expect(rows[0]?.approvalOptions).toHaveLength(2);
    expect(rows[0]?.approvalIsForm).toBe(false);
  });

  it('flags elicitation form approvals and skips answered/stale ones', () => {
    const outline = emptyOutline({
      items: [
        {
          turnId: 't1',
          item: {
            id: 'ap-form',
            kind: 'approval_request',
            startedAtMs: NOW - 500,
            title: '提问',
            status: 'pending',
            form: { message: '选哪个?', fields: [{ id: 'f', input: 'single' }] },
          },
        },
        {
          turnId: 't1',
          item: { id: 'ap-answered', kind: 'approval_request', startedAtMs: NOW - 400, title: 'x', status: 'answered' },
        },
        {
          turnId: 't1',
          item: { id: 'ap-stale', kind: 'approval_request', startedAtMs: NOW - 300, title: 'y', status: 'stale' },
        },
      ],
    });
    const rows = deriveAttentionRows('h1', 'h', sessionRecord('s1'), outline, deriveOptions);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.approvalId).toBe('ap-form');
    expect(rows[0]?.approvalIsForm).toBe(true);
    expect(rows[0]?.approvalOptions).toHaveLength(0);
  });

  it('derives usage-limit rows with reset/resume details verbatim', () => {
    const outline = emptyOutline({
      session: {
        status: 'idle',
        harness: 'claude-code',
        usageLimit: { hitAtMs: NOW - 100, resetsAtMs: NOW + 3_600_000, resumeAtReset: true, resumesAtMs: NOW + 3_600_500, window: 'five_hour', model: 'claude' },
      },
    });
    const rows = deriveAttentionRows('h1', 'h', sessionRecord('s1'), outline, deriveOptions);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: 'usage_limit',
      usageLimitHitAtMs: NOW - 100,
      usageLimitResetsAtMs: NOW + 3_600_000,
      usageLimitResumeAtReset: true,
      usageLimitWindow: 'five_hour',
    });
  });

  it('derives turn_error rows for failed/interrupted latest turns with error details', () => {
    const failed = emptyOutline({
      turns: [
        { id: 't1', status: 'failed', startedAtMs: NOW - 10_000, completedAtMs: NOW - 9_000, error: { message: 'crashed hard', kind: 'crashed' } },
      ],
    });
    let rows = deriveAttentionRows('h1', 'h', sessionRecord('s1'), failed, deriveOptions);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'turn_error', turnStatus: 'failed', turnErrorMessage: 'crashed hard', turnErrorKind: 'crashed' });

    const interrupted = emptyOutline({
      turns: [{ id: 't2', status: 'interrupted', startedAtMs: NOW - 10_000, completedAtMs: NOW - 9_000 }],
    });
    rows = deriveAttentionRows('h1', 'h', sessionRecord('s1'), interrupted, deriveOptions);
    expect(rows[0]).toMatchObject({ kind: 'turn_error', turnStatus: 'interrupted' });
  });

  it('drops superseded failures: a newer turn means the session moved on', () => {
    const outline = emptyOutline({
      turns: [
        { id: 't-old', status: 'failed', startedAtMs: NOW - 10_000, completedAtMs: NOW - 9_000 },
        { id: 't-new', status: 'completed', startedAtMs: NOW - 8_000, completedAtMs: NOW - 7_000 },
      ],
    });
    const rows = deriveAttentionRows('h1', 'h', sessionRecord('s1'), outline, deriveOptions);
    expect(rows.find((row) => row.kind === 'turn_error')).toBeUndefined();
    expect(rows.find((row) => row.kind === 'turn_completed')).toBeDefined();
  });

  it('bounds recently-completed rows by the window', () => {
    const withinWindow = emptyOutline({
      turns: [{ id: 't1', status: 'completed', startedAtMs: NOW - 3_000, completedAtMs: NOW - 2_000 }],
    });
    expect(
      deriveAttentionRows('h1', 'h', sessionRecord('s1'), withinWindow, deriveOptions).some((row) => row.kind === 'turn_completed'),
    ).toBe(true);

    const outsideWindow = emptyOutline({
      turns: [{ id: 't1', status: 'completed', startedAtMs: NOW - 10 * 3600_000, completedAtMs: NOW - 9 * 3600_000 }],
    });
    expect(
      deriveAttentionRows('h1', 'h', sessionRecord('s1'), outsideWindow, deriveOptions).some((row) => row.kind === 'turn_completed'),
    ).toBe(false);
  });

  it('ignores running turns and falls back to sessionId prefix without a title', () => {
    const outline = emptyOutline({
      turns: [{ id: 't1', status: 'running', startedAtMs: NOW - 1_000 }],
    });
    const rows = deriveAttentionRows('h1', 'h', sessionRecord('abcdef123456', { title: null }), outline, deriveOptions);
    expect(rows).toHaveLength(0);
    const withApproval = emptyOutline({
      items: [
        { turnId: 't', item: { id: 'ap', kind: 'approval_request', startedAtMs: 1, title: 'x', status: 'pending' } },
      ],
    });
    const titled = deriveAttentionRows('h1', 'h', sessionRecord('abcdef123456', { title: null }), withApproval, deriveOptions);
    expect(titled[0]?.sessionTitle).toBe('abcdef12');
  });
});

describe('createCloudAttentionInboxSource', () => {
  function makeTransport(overrides: Partial<AttentionScanTransport> = {}) {
    const calls = { getOutline: 0 };
    const transport: AttentionScanTransport = {
      listHosts: vi.fn(async () => [
        { hostId: 'h1', id: 'h1', name: '主机一', online: true, organizationId: 'o' },
        { hostId: 'h2', id: 'h2', name: '主机二', online: true, organizationId: 'o' },
        { hostId: 'h3', id: 'h3', name: '离线机', online: false, organizationId: 'o' },
      ]),
      listSessions: vi.fn(async () => [sessionRecord('s1')]),
      getOutline: vi.fn(async () => {
        calls.getOutline += 1;
        return { ok: true as const, outline: emptyOutline() };
      }),
      respondToApproval: vi.fn(async () => undefined),
      ...overrides,
    };
    return { transport, calls };
  }

  it('aggregates rows across online hosts and counts offline ones', async () => {
    const approvalOutline = emptyOutline({
      items: [{ turnId: 't', item: { id: 'ap', kind: 'approval_request', startedAtMs: 1, title: 'x', status: 'pending' } }],
    });
    const { transport } = makeTransport({
      getOutline: vi.fn(async () => ({ ok: true as const, outline: approvalOutline })),
    });
    const source = createCloudAttentionInboxSource(transport, { now: () => NOW });
    const result = await source.scan();
    // 两台在线主机各贡献一行同样的审批结构(hostId 区分)。
    expect(result.rows).toHaveLength(2);
    expect(new Set(result.rows.map((row) => row.hostId))).toEqual(new Set(['h1', 'h2']));
    expect(result.offlineHosts).toBe(1);
    expect(result.problems).toHaveLength(0);
  });

  it('degrades per-host listSessions failures without losing other hosts', async () => {
    const { transport } = makeTransport({
      listSessions: vi.fn(async (hostId: string) => {
        if (hostId === 'h1') {
          throw new Error('connection refused');
        }
        return [sessionRecord('s1')];
      }),
    });
    const source = createCloudAttentionInboxSource(transport, { now: () => NOW });
    const result = await source.scan();
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toMatchObject({ hostId: 'h1', error: 'connection refused' });
    // h2 仍正常扫描。
    expect(transport.getOutline).toHaveBeenCalledWith('h2', 's1');
  });

  it('stops scanning a host after the first missing-procedure failure', async () => {
    const { transport } = makeTransport({
      listHosts: vi.fn(async () => [{ hostId: 'h1', id: 'h1', name: '旧主机', online: true, organizationId: 'o' }]),
      listSessions: vi.fn(async () => [sessionRecord('s1'), sessionRecord('s2'), sessionRecord('s3')]),
      getOutline: vi.fn(async () => {
        throw new CloudProcedureMissingError('主机不支持该功能', 'getOutline');
      }),
    });
    const source = createCloudAttentionInboxSource(transport, { now: () => NOW });
    const result = await source.scan();
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]?.error).toContain('主机版本过旧');
    // 并发上限内可能多发少数几枪,但绝不能三个会话每个都扫一轮再重来。
    expect((transport.getOutline as ReturnType<typeof vi.fn>).mock.calls.length).toBeLessThanOrEqual(4);
    // 关键断言:没有出现"每会话一条 problem"的噪音放大。
    expect(result.problems.filter((problem) => problem.hostId === 'h1')).toHaveLength(1);
  });

  it('skips reset outlines silently and orders rows by section then recency', async () => {
    const mixed = emptyOutline({
      items: [{ turnId: 't', item: { id: 'ap', kind: 'approval_request', startedAtMs: NOW - 100, title: 'x', status: 'pending' } }],
      turns: [{ id: 't1', status: 'completed', startedAtMs: NOW - 2_000, completedAtMs: NOW - 1_000 }],
      session: { status: 'idle', harness: 'h', usageLimit: { hitAtMs: NOW - 50 } },
    });
    let call = 0;
    const { transport } = makeTransport({
      listHosts: vi.fn(async () => [{ hostId: 'h1', id: 'h1', name: 'h', online: true, organizationId: 'o' }]),
      listSessions: vi.fn(async () => [sessionRecord('s1'), sessionRecord('s2')]),
      getOutline: vi.fn(async (_host: string, sessionId: string) => {
        call += 1;
        if (sessionId === 's2') {
          return { ok: false as const, reset: 'epoch_changed' };
        }
        return { ok: true as const, outline: mixed };
      }),
    });
    const source = createCloudAttentionInboxSource(transport, { now: () => NOW });
    const result = await source.scan();
    expect(call).toBe(2);
    expect(result.rows).toHaveLength(3);
    expect(result.rows.map((row) => row.kind)).toEqual(['approval', 'usage_limit', 'turn_completed']);
  });

  it('respondToApproval delegates with the row identity and option kind', async () => {
    const { transport } = makeTransport();
    const source = createCloudAttentionInboxSource(transport, { now: () => NOW });
    const row: AttentionRow = {
      id: 'h1:s1:approval:ap-1',
      kind: 'approval',
      hostId: 'h1',
      hostName: 'h',
      sessionId: 's1',
      sessionTitle: 's',
      ts: 1,
      approvalId: 'ap-1',
      approvalOptions: [{ optionId: 'allow_once', label: '允许一次', kind: 'allow_once' }],
    };
    await source.respondToApproval(row, 'allow_once');
    expect(transport.respondToApproval).toHaveBeenCalledWith('h1', 's1', 'ap-1', 'allow_once', 'allow_once');
  });

  it('respondToApproval rejects rows without an approval id honestly', async () => {
    const { transport } = makeTransport();
    const source = createCloudAttentionInboxSource(transport, { now: () => NOW });
    await expect(
      source.respondToApproval(
        { id: 'x', kind: 'turn_error', hostId: 'h1', hostName: 'h', sessionId: 's1', sessionTitle: 's', ts: 1 },
        'allow_once',
      ),
    ).rejects.toThrow('没有可回答的审批');
  });
});

describe('AttentionInboxView', () => {
  function makeSource(result: Partial<AttentionRow> & { kind: AttentionRow['kind'] } | null = null, extra: Partial<AttentionInboxDataSource> = {}) {
    const rows: AttentionRow[] = result
      ? [
          {
            id: 'h1:s1:approval:ap-1',
            hostId: 'h1',
            hostName: '主机一',
            sessionId: 's1',
            sessionTitle: '修复登录页',
            ts: NOW - 1_000,
            ...result,
          } as AttentionRow,
        ]
      : [];
    const source: AttentionInboxDataSource = {
      scan: vi.fn(async () => ({ rows, problems: [], offlineHosts: 0, scannedAt: NOW })),
      respondToApproval: vi.fn(async () => undefined),
      ...extra,
    };
    return source;
  }

  function approvalRow(): Partial<AttentionRow> & { kind: 'approval' } {
    return {
      kind: 'approval',
      approvalId: 'ap-1',
      approvalTitle: '运行 npm test',
      approvalDescription: 'npm test --watch',
      approvalOptions: [
        { optionId: 'allow_once', label: '允许一次', kind: 'allow_once' },
        { optionId: 'allow_always', label: '本会话总是允许', kind: 'allow_always' },
        { optionId: 'reject_once', label: '拒绝', kind: 'reject_once' },
      ],
    };
  }

  it('renders sections, rows and inline approval options, and answers through the source', async () => {
    const source = makeSource(approvalRow());
    render(<AttentionInboxView source={source} onBack={() => {}} onOpenSession={() => {}} refreshIntervalMs={0} />);

    expect(await screen.findByText('待审批')).toBeInTheDocument();
    expect(screen.getByText('运行 npm test')).toBeInTheDocument();
    expect(screen.getByText('npm test --watch')).toBeInTheDocument();
    expect(screen.getByText(/主机一 · 修复登录页/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '允许一次' }));
    await waitFor(() => {
      expect(source.respondToApproval).toHaveBeenCalledWith(expect.objectContaining({ approvalId: 'ap-1' }), 'allow_once');
    });
  });

  it('renders one inline button per option, up to four, with reject styling hook', async () => {
    const source = makeSource(approvalRow());
    render(<AttentionInboxView source={source} onBack={() => {}} onOpenSession={() => {}} refreshIntervalMs={0} />);
    expect(await screen.findByRole('button', { name: '允许一次' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '本会话总是允许' })).toBeInTheDocument();
    const reject = screen.getByRole('button', { name: '拒绝' });
    expect(reject.className).toContain('ainbox-action-reject');
  });

  it('form approvals carry a hint and no inline buttons', async () => {
    const source = makeSource({ kind: 'approval', approvalId: 'ap-f', approvalTitle: 'agent 提问', approvalIsForm: true, approvalOptions: [] });
    render(<AttentionInboxView source={source} onBack={() => {}} onOpenSession={() => {}} refreshIntervalMs={0} />);
    expect(await screen.findByText('需要进入会话填写结构化回答')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '允许一次' })).toBeNull();
  });

  it('row click deep-links with hostId/sessionId/approvalId', async () => {
    const source = makeSource(approvalRow());
    const onOpenSession = vi.fn();
    render(<AttentionInboxView source={source} onBack={() => {}} onOpenSession={onOpenSession} refreshIntervalMs={0} />);
    const rowButton = await screen.findByRole('button', { name: /等待审批:修复登录页/ });
    fireEvent.click(rowButton);
    expect(onOpenSession).toHaveBeenCalledWith('h1', 's1', 'ap-1');
  });

  it('shows respond failures inline instead of swallowing them', async () => {
    const source = makeSource(approvalRow(), {
      respondToApproval: vi.fn(async () => {
        throw new Error('session is not running');
      }),
    });
    render(<AttentionInboxView source={source} onBack={() => {}} onOpenSession={() => {}} refreshIntervalMs={0} />);
    fireEvent.click(await screen.findByRole('button', { name: '允许一次' }));
    expect(await screen.findByText(/回答失败/)).toHaveTextContent('session is not running');
  });

  it('renders usage-limit, turn error and completed sections with honest detail', async () => {
    const rows: AttentionRow[] = [
      {
        id: 'r1', kind: 'usage_limit', hostId: 'h1', hostName: '主机一', sessionId: 's1', sessionTitle: '限额会话', ts: NOW - 100,
        usageLimitResetsAtMs: NOW + 3_600_000, usageLimitResumeAtReset: true, usageLimitResumesAtMs: NOW + 3_600_500, usageLimitModel: 'claude',
      },
      {
        id: 'r2', kind: 'turn_error', hostId: 'h1', hostName: '主机一', sessionId: 's2', sessionTitle: '失败会话', ts: NOW - 200,
        turnStatus: 'failed', turnErrorMessage: 'agent crashed',
      },
      {
        id: 'r3', kind: 'turn_completed', hostId: 'h2', hostName: '主机二', sessionId: 's3', sessionTitle: '完成会话', ts: NOW - 300,
        turnStatus: 'completed',
      },
    ];
    const source: AttentionInboxDataSource = {
      scan: vi.fn(async () => ({ rows, problems: [], offlineHosts: 0, scannedAt: NOW })),
      respondToApproval: vi.fn(async () => undefined),
    };
    render(<AttentionInboxView source={source} onBack={() => {}} onOpenSession={() => {}} refreshIntervalMs={0} />);
    expect(await screen.findByText('额度限制等待')).toBeInTheDocument();
    expect(screen.getByText('失败与中断')).toBeInTheDocument();
    expect(screen.getByText('最近完成')).toBeInTheDocument();
    expect(screen.getByText('命中额度限制')).toBeInTheDocument();
    expect(screen.getByText(/已预约/)).toBeInTheDocument();
    expect(screen.getByText('会话失败')).toBeInTheDocument();
    expect(screen.getByText('agent crashed')).toBeInTheDocument();
    expect(screen.getByText('任务已完成')).toBeInTheDocument();
  });

  it('shows scan problems and offline host counts as coverage honesty', async () => {
    const source: AttentionInboxDataSource = {
      scan: vi.fn(async () => ({
        rows: [],
        problems: [{ hostId: 'h9', hostName: '旧主机', error: '主机版本过旧,不支持收件箱扫描' }],
        offlineHosts: 2,
        scannedAt: NOW,
      })),
      respondToApproval: vi.fn(async () => undefined),
    };
    render(<AttentionInboxView source={source} onBack={() => {}} onOpenSession={() => {}} refreshIntervalMs={0} />);
    expect(await screen.findByText(/主机版本过旧/)).toBeInTheDocument();
    expect(screen.getByText('2 台主机离线,未纳入扫描。')).toBeInTheDocument();
    // 没有行时仍显示空态,problem 不冒充注意力行。
    expect(screen.getByText('没有需要你处理的事项。')).toBeInTheDocument();
  });

  it('shows a retryable error banner when the whole scan fails', async () => {
    const scan = vi.fn(async () => {
      throw new Error('offline');
    });
    const source: AttentionInboxDataSource = { scan, respondToApproval: vi.fn(async () => undefined) };
    render(<AttentionInboxView source={source} onBack={() => {}} onOpenSession={() => {}} refreshIntervalMs={0} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('扫描失败');
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => {
      expect(scan.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
  });

  it('empty state renders when there is genuinely nothing', async () => {
    const source = makeSource(null);
    render(<AttentionInboxView source={source} onBack={() => {}} onOpenSession={() => {}} refreshIntervalMs={0} />);
    expect(await screen.findByText('没有需要你处理的事项。')).toBeInTheDocument();
  });

  it('back button fires onBack and the manual refresh re-scans', async () => {
    const source = makeSource(null);
    const onBack = vi.fn();
    render(<AttentionInboxView source={source} onBack={onBack} onOpenSession={() => {}} refreshIntervalMs={0} />);
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    expect(onBack).toHaveBeenCalledTimes(1);
    await screen.findByText('没有需要你处理的事项。');
    const scansBefore = (source.scan as ReturnType<typeof vi.fn>).mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => {
      expect((source.scan as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(scansBefore);
    });
  });
});
