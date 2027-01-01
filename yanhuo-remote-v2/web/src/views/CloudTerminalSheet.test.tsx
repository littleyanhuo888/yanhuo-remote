import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CloudTerminalSheet } from './CloudTerminalSheet';
import { CloudProcedureMissingError } from '../lib/transport/cloud';
import type {
  TerminalClient,
  TerminalSessionSummary,
  TerminalSnapshotResult,
  TerminalTranscriptResult,
} from '../lib/terminal/hostTerminalClient';

function session(overrides: Partial<TerminalSessionSummary> = {}): TerminalSessionSummary {
  return {
    terminalId: 'term-1',
    workspaceId: 'ws-1',
    createdAt: 1,
    exited: false,
    exitCode: 0,
    attached: false,
    title: 'shell',
    customTitle: null,
    ...overrides,
  };
}

function snapshotResult(terminalId: string, text: string): TerminalSnapshotResult {
  return { terminalId, cols: 80, rows: 24, text };
}

function transcriptResult(terminalId: string, text: string): TerminalTranscriptResult {
  return { terminalId, text, source: 'stream', streamBytes: 4096 };
}

function makeClient(overrides: Partial<TerminalClient> = {}): TerminalClient {
  return {
    list: vi.fn(async () => [session()]),
    create: vi.fn(async () => ({ terminalId: 'term-new', status: 'active' })),
    writeInput: vi.fn(async () => ({ success: true })),
    send: vi.fn(async ({ terminalId }: { terminalId: string }) => ({ terminalId, submitted: true })),
    snapshot: vi.fn(async ({ terminalId }: { terminalId: string }) => snapshotResult(terminalId, `output:${terminalId}`)),
    transcript: vi.fn(async ({ terminalId }: { terminalId: string }) => transcriptResult(terminalId, `transcript:${terminalId}`)),
    kill: vi.fn(async ({ terminalId }: { terminalId: string }) => ({ terminalId, status: 'disposed' })),
    ...overrides,
  };
}

function renderSheet(client: TerminalClient, props: Partial<Parameters<typeof CloudTerminalSheet>[0]> = {}) {
  return render(
    <CloudTerminalSheet
      open={true}
      onClose={() => {}}
      hostId="org:machine"
      workspaceId="ws-1"
      workspaceLabel="项目 A"
      client={client}
      listPollIntervalMs={0}
      outputPollIntervalMs={0}
      {...props}
    />,
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks() {
  await act(async () => {});
  await act(async () => {});
}

describe('CloudTerminalSheet', () => {
  it('lists workspace terminals and loads the selected snapshot', async () => {
    const client = makeClient();
    renderSheet(client);

    expect(await screen.findByRole('option', { name: 'shell' })).toBeInTheDocument();
    expect(client.list).toHaveBeenCalledWith('ws-1');
    expect(await screen.findByText('output:term-1')).toBeInTheDocument();
    expect(client.snapshot).toHaveBeenCalledWith({ terminalId: 'term-1', workspaceId: 'ws-1', maxLines: 160 });
  });

  it('creates a terminal in the required workspace context', async () => {
    const client = makeClient({ list: vi.fn(async () => []) });
    renderSheet(client);

    fireEvent.change(screen.getByLabelText(/启动命令/), { target: { value: 'pnpm test' } });
    fireEvent.click(screen.getByRole('button', { name: '创建终端' }));

    await waitFor(() => expect(client.create).toHaveBeenCalledWith({
      workspaceId: 'ws-1',
      initialCommand: 'pnpm test',
      cols: 80,
      rows: 24,
    }));
  });

  it('writes touch-key sequences including latchable Ctrl combinations', async () => {
    const client = makeClient();
    renderSheet(client);

    expect(await screen.findByText('output:term-1')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '发送 Esc' }));
    fireEvent.click(screen.getByRole('button', { name: 'Ctrl 修饰键' }));
    fireEvent.click(screen.getByRole('button', { name: '发送 Ctrl+C' }));
    fireEvent.keyDown(screen.getByRole('log'), { key: 'ArrowUp' });

    await waitFor(() => expect(client.writeInput).toHaveBeenCalledTimes(3));
    expect(client.writeInput).toHaveBeenNthCalledWith(1, { terminalId: 'term-1', workspaceId: 'ws-1', data: '\x1b' });
    expect(client.writeInput).toHaveBeenNthCalledWith(2, { terminalId: 'term-1', workspaceId: 'ws-1', data: '\x03' });
    expect(client.writeInput).toHaveBeenNthCalledWith(3, { terminalId: 'term-1', workspaceId: 'ws-1', data: '\x1b[A' });
  });

  it('uses terminal.send for submitted text and writeInput for raw non-newline writes', async () => {
    const client = makeClient();
    renderSheet(client);

    expect(await screen.findByText('output:term-1')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('要发送给终端的文本'), { target: { value: '继续修复' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(client.send).toHaveBeenCalledWith({
      terminalId: 'term-1',
      workspaceId: 'ws-1',
      text: '继续修复',
      submit: true,
    }));

    fireEvent.change(screen.getByLabelText('要发送给终端的文本'), { target: { value: 'abc' } });
    fireEvent.click(screen.getByRole('button', { name: '写入' }));
    await waitFor(() => expect(client.writeInput).toHaveBeenCalledWith({
      terminalId: 'term-1',
      workspaceId: 'ws-1',
      data: 'abc',
    }));
  });

  it('never renders a slower previous-generation snapshot after switching terminals', async () => {
    const first = deferred<TerminalSnapshotResult>();
    const second = deferred<TerminalSnapshotResult>();
    const snapshot = vi.fn(({ terminalId }: { terminalId: string }) => (
      terminalId === 'term-1' ? first.promise : second.promise
    ));
    const client = makeClient({
      list: vi.fn(async () => [
        session({ terminalId: 'term-1', title: '一' }),
        session({ terminalId: 'term-2', title: '二' }),
      ]),
      snapshot,
    });
    renderSheet(client);

    const secondButton = await screen.findByRole('option', { name: '二' });
    fireEvent.click(secondButton);
    await waitFor(() => expect(snapshot).toHaveBeenCalledWith(expect.objectContaining({ terminalId: 'term-2' })));

    first.resolve(snapshotResult('term-1', 'OLD-OUTPUT'));
    second.resolve(snapshotResult('term-2', 'NEW-OUTPUT'));

    expect(await screen.findByText('NEW-OUTPUT')).toBeInTheDocument();
    expect(screen.queryByText('OLD-OUTPUT')).not.toBeInTheDocument();
  });

  it('shows transcript source, byte metadata and the host truncation marker honestly', async () => {
    const client = makeClient({
      transcript: vi.fn(async ({ terminalId }: { terminalId: string }) => ({
        ...transcriptResult(terminalId, '[earlier output omitted]\ntail'),
        streamBytes: 98_000,
      })),
    });
    renderSheet(client, { transcriptMaxChars: 500 });

    expect(await screen.findByText('output:term-1')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '记录' }));

    expect(await screen.findByText(/tail/)).toBeInTheDocument();
    expect(client.transcript).toHaveBeenCalledWith({ terminalId: 'term-1', workspaceId: 'ws-1', maxChars: 500 });
    expect(screen.getByText(/本次最多 500 字符/)).toBeInTheDocument();
    expect(screen.getByText(/原始保留字节 98,000 B/)).toBeInTheDocument();
    expect(screen.getByText(/更早输出被省略/)).toBeInTheDocument();
  });

  it('requires confirmation before killing a terminal', async () => {
    const client = makeClient({ list: vi.fn(async () => [session()]) });
    renderSheet(client);

    expect(await screen.findByText('output:term-1')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '结束终端' }));
    expect(client.kill).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '确认结束' }));

    await waitFor(() => expect(client.kill).toHaveBeenCalledWith({
      terminalId: 'term-1',
      workspaceId: 'ws-1',
      closePanes: false,
    }));
  });

  it('stops automatic snapshot polling after a missing-procedure response but allows manual re-probe', async () => {
    vi.useFakeTimers();
    try {
      const snapshot = vi.fn(async () => {
        throw new CloudProcedureMissingError('No procedure found on path "terminal.snapshot"', 'terminal.snapshot');
      });
      const client = makeClient({ snapshot });
      renderSheet(client, { outputPollIntervalMs: 1000 });

      await flushMicrotasks();
      expect(snapshot).toHaveBeenCalledTimes(1);
      expect(screen.getByText(/主机版本不支持 terminal\.snapshot/)).toBeInTheDocument();
      expect(screen.getByText(/输入仍会被发送,但这里无法确认回显/)).toBeInTheDocument();

      await act(async () => {
        vi.advanceTimersByTime(3_000);
      });
      expect(snapshot).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole('button', { name: '刷新终端' }));
      await flushMicrotasks();
      expect(snapshot).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops automatic terminal-list polling when terminal.list is missing', async () => {
    vi.useFakeTimers();
    try {
      const list = vi.fn(async () => {
        throw new CloudProcedureMissingError('No procedure found on path "terminal.list"', 'terminal.list');
      });
      const client = makeClient({ list });
      renderSheet(client, { listPollIntervalMs: 1000 });

      await flushMicrotasks();
      expect(list).toHaveBeenCalledTimes(1);
      expect(screen.getByText(/主机版本不支持 terminal\.list/)).toBeInTheDocument();
      expect(screen.getByText(/终端列表自动刷新已暂停/)).toBeInTheDocument();

      await act(async () => {
        vi.advanceTimersByTime(3_000);
      });
      expect(list).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('degrades honestly when workspace context is missing', () => {
    const client = makeClient();
    renderSheet(client, { workspaceId: '' });

    expect(screen.getByText(/缺少 workspaceId/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '创建终端' })).toBeDisabled();
    expect(client.list).not.toHaveBeenCalled();
  });
});

describe('Escape layering (R3 fix regression)', () => {
  it('Escape in the output area writes \x1b to the PTY and does NOT close the sheet', async () => {
    const client = makeClient();
    const onClose = vi.fn();
    renderSheet(client, { onClose });

    expect(await screen.findByText('output:term-1')).toBeInTheDocument();
    const output = screen.getByRole('log');
    fireEvent.keyDown(output, { key: 'Escape' });

    await waitFor(() => expect(client.writeInput).toHaveBeenCalledWith({
      terminalId: 'term-1',
      workspaceId: 'ws-1',
      data: '\x1b',
    }));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('Escape outside the output area closes the sheet without writing to the PTY', async () => {
    const client = makeClient();
    const onClose = vi.fn();
    const { container } = renderSheet(client, { onClose });

    expect(await screen.findByText('output:term-1')).toBeInTheDocument();
    const root = container.querySelector('section[aria-label="云端终端"]');
    expect(root).not.toBeNull();
    fireEvent.keyDown(root as Element, { key: 'Escape' });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(client.writeInput).not.toHaveBeenCalled();
  });
});
