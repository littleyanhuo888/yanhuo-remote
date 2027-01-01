import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchTurnChanges, rewindSession, undoTurnFiles } from '../../lib/git/client';
import { fetchSessionTurns } from '../../lib/git/turns';
import { TurnCheckpointsPanel, TurnCheckpointsSheet } from './TurnCheckpointsSheet';

vi.mock('../../lib/git/client', () => ({
  fetchTurnChanges: vi.fn(),
  undoTurnFiles: vi.fn(),
  rewindSession: vi.fn(),
}));

vi.mock('../../lib/git/turns', () => ({
  fetchSessionTurns: vi.fn(),
  buildRewindHandoffPrompt: vi.fn((transcript: string) => transcript ? `handoff:${transcript}` : undefined),
}));

const turn = {
  turnId: 'turn-123456789',
  status: 'completed',
  startedAtMs: Date.parse('2026-01-02T03:04:00Z'),
  completedAtMs: Date.parse('2026-01-02T03:05:00Z'),
  anchorItemIds: ['tool-1'],
  userItemId: 'user-1',
  userText: '实现登录',
  transcriptBefore: '用户:\n之前',
};

const changes = {
  root: '/repo',
  before: 'abcdef123456',
  after: '123456abcdef',
  shared: false,
  live: false,
  undone: false,
  committed: [],
  files: [
    { path: 'src/login.ts', status: 'modified', additions: 12, deletions: 2 },
    { path: 'src/new.ts', status: 'added', additions: 30, deletions: 0 },
  ],
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe('TurnCheckpointsPanel', () => {
  beforeEach(() => {
    vi.mocked(fetchTurnChanges).mockReset();
    vi.mocked(undoTurnFiles).mockReset();
    vi.mocked(rewindSession).mockReset();
    vi.mocked(fetchSessionTurns).mockReset();
    vi.mocked(fetchSessionTurns).mockResolvedValue({ turns: [turn], complete: true } as never);
    vi.mocked(fetchTurnChanges).mockResolvedValue(changes as never);
  });

  it('loads turn history and shows checkpoint files when a turn expands', async () => {
    render(<TurnCheckpointsPanel hostId="h" workspaceId="w" sessionId="s" />);

    expect(fetchSessionTurns).toHaveBeenCalledWith('h', 's');
    fireEvent.click(await screen.findByText('实现登录'));

    expect(await screen.findByText('src/login.ts')).toBeInTheDocument();
    expect(screen.getByText('src/new.ts')).toBeInTheDocument();
    expect(screen.getByText('+12')).toBeInTheDocument();
    expect(fetchTurnChanges).toHaveBeenCalledWith('h', expect.objectContaining({
      workspaceId: 'w',
      sessionId: 's',
      turnId: turn.turnId,
      anchorItemIds: ['tool-1'],
    }));
  });

  it('lets an earlier turn load finish after a different turn starts loading', async () => {
    const firstTurn = { ...turn, turnId: 'turn-a', userText: '第一 Turn' };
    const secondTurn = { ...turn, turnId: 'turn-b', userText: '第二 Turn' };
    const first = deferred<typeof changes>();
    const second = deferred<typeof changes>();
    vi.mocked(fetchTurnChanges).mockImplementation((_hostId, input) => (
      (input as { turnId: string }).turnId === firstTurn.turnId ? first.promise : second.promise
    ) as never);

    render(<TurnCheckpointsPanel hostId="h" workspaceId="w" sessionId="s" turns={[firstTurn, secondTurn] as never} />);
    fireEvent.click(await screen.findByText('第一 Turn'));
    fireEvent.click(screen.getByText('第二 Turn'));
    fireEvent.click(screen.getByText('第二 Turn'));
    fireEvent.click(screen.getByText('第一 Turn'));

    // Re-opening the first row coalesces into its original in-flight request;
    // starting the independent second row must not invalidate it.
    expect(fetchTurnChanges).toHaveBeenCalledTimes(2);
    await act(async () => {
      first.resolve(changes);
      await first.promise;
    });
    expect(await screen.findByText('src/login.ts')).toBeInTheDocument();

    await act(async () => {
      second.resolve(changes);
      await second.promise;
    });
  });

  it('previews undo paths in a confirm dialog and only mutates after confirmation', async () => {
    vi.mocked(undoTurnFiles).mockResolvedValue({ status: 'undone', restored: ['src/login.ts'], skipped: ['src/new.ts'] } as never);
    const onUndoCompleted = vi.fn();
    render(<TurnCheckpointsPanel hostId="h" workspaceId="w" sessionId="s" onUndoCompleted={onUndoCompleted} />);

    fireEvent.click(await screen.findByText('实现登录'));
    fireEvent.click(await screen.findByRole('button', { name: '撤销文件修改…' }));

    expect(screen.getByRole('alertdialog')).toHaveTextContent('将尝试恢复 2 个文件');
    expect(screen.getByRole('alertdialog')).toHaveTextContent('src/login.ts');
    expect(undoTurnFiles).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '确认撤销' }));
    await waitFor(() => expect(undoTurnFiles).toHaveBeenCalledTimes(1));
    expect(undoTurnFiles).toHaveBeenCalledWith('h', expect.objectContaining({
      workspaceId: 'w',
      sessionId: 's',
      turnId: turn.turnId,
      paths: ['src/login.ts', 'src/new.ts'],
      anchorItemIds: ['tool-1'],
    }));
    expect(await screen.findByText(/已恢复 1 个文件/)).toBeInTheDocument();
    expect(onUndoCompleted).toHaveBeenCalledTimes(1);
  });

  it('canceling undo leaves files untouched', async () => {
    render(<TurnCheckpointsPanel hostId="h" workspaceId="w" sessionId="s" />);
    fireEvent.click(await screen.findByText('实现登录'));
    fireEvent.click(await screen.findByRole('button', { name: '撤销文件修改…' }));
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(undoTurnFiles).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('surfaces host undo refusals honestly', async () => {
    vi.mocked(undoTurnFiles).mockResolvedValue({ status: 'refused', reason: 'busy' } as never);
    render(<TurnCheckpointsPanel hostId="h" workspaceId="w" sessionId="s" />);
    fireEvent.click(await screen.findByText('实现登录'));
    fireEvent.click(await screen.findByRole('button', { name: '撤销文件修改…' }));
    fireEvent.click(screen.getByRole('button', { name: '确认撤销' }));
    expect(await screen.findByText(/工作区还有正在运行的任务/)).toBeInTheDocument();
  });

  it('creates a rewind session from the user message and calls the navigation callback', async () => {
    vi.mocked(rewindSession).mockResolvedValue({ sessionId: 'new-session' } as never);
    const onRewound = vi.fn();
    render(<TurnCheckpointsPanel hostId="h" workspaceId="w" sessionId="s" onRewound={onRewound} />);

    fireEvent.click(await screen.findByText('实现登录'));
    fireEvent.click(await screen.findByRole('button', { name: '回退并重写…' }));
    const input = screen.getByLabelText('新的提示词');
    fireEvent.change(input, { target: { value: '改成无验证码登录' } });
    fireEvent.click(screen.getByRole('button', { name: '创建回退会话' }));

    await waitFor(() => expect(rewindSession).toHaveBeenCalledTimes(1));
    expect(rewindSession).toHaveBeenCalledWith('h', expect.objectContaining({
      workspaceId: 'w',
      sessionId: 's',
      itemId: 'user-1',
      prompt: '改成无验证码登录',
      handoffPrompt: 'handoff:用户:\n之前',
      snapshotWorktree: true,
    }));
    expect(onRewound).toHaveBeenCalledWith('new-session');
  });

  it('shows an honest no-checkpoint state when the host has no snapshots', async () => {
    vi.mocked(fetchTurnChanges).mockResolvedValue(null as never);
    render(<TurnCheckpointsPanel hostId="h" workspaceId="w" sessionId="s" />);
    fireEvent.click(await screen.findByText('实现登录'));
    expect(await screen.findByText('没有检查点')).toBeInTheDocument();
    expect(screen.getByText(/主机没有为这个 Turn 保存工作区快照/)).toBeInTheDocument();
  });

  it('uses lead-supplied turns instead of rediscovering history', async () => {
    render(<TurnCheckpointsPanel hostId="h" workspaceId="w" sessionId="s" turns={[turn]} />);
    expect(await screen.findByText('实现登录')).toBeInTheDocument();
    expect(fetchSessionTurns).not.toHaveBeenCalled();
  });

  it('caps long turn lists but reveals older turns on demand', async () => {
    const manyTurns = Array.from({ length: 51 }, (_, index) => ({
      ...turn,
      turnId: `turn-${index}`,
      startedAtMs: 1_000 + index,
      userText: `Turn ${index}`,
    }));
    render(<TurnCheckpointsPanel hostId="h" workspaceId="w" sessionId="s" turns={manyTurns as never} />);
    expect(await screen.findByText('Turn 50')).toBeInTheDocument();
    expect(screen.queryByText('Turn 0')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '继续显示' }));
    expect(screen.getByText('Turn 0')).toBeInTheDocument();
  });

  it('renders an honest empty state', async () => {
    vi.mocked(fetchSessionTurns).mockResolvedValue({ turns: [], complete: true } as never);
    render(<TurnCheckpointsPanel hostId="h" workspaceId="w" sessionId="s" />);
    expect(await screen.findByText('暂无 Turn')).toBeInTheDocument();
  });
});

describe('TurnCheckpointsSheet', () => {
  beforeEach(() => {
    vi.mocked(fetchSessionTurns).mockReset();
    vi.mocked(fetchSessionTurns).mockResolvedValue({ turns: [turn], complete: true } as never);
  });

  it('renders as an accessible modal sheet only when open', async () => {
    const { rerender } = render(
      <TurnCheckpointsSheet open={false} onClose={() => {}} hostId="h" workspaceId="w" sessionId="s" />,
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    rerender(<TurnCheckpointsSheet open={true} onClose={() => {}} hostId="h" workspaceId="w" sessionId="s" />);
    expect(screen.getByRole('dialog', { name: 'Turn 检查点' })).toBeInTheDocument();
    expect(await screen.findByText('实现登录')).toBeInTheDocument();
  });
});
