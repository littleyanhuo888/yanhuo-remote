import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  checkoutGitBranch,
  commitGitChanges,
  discardGitChanges,
  fetchGitBranches,
  fetchGitDiff,
  fetchGitStatus,
  pushGitBranch,
  stageGitFile,
  unstageGitFile,
} from '../lib/git/client';
import { CloudChanges } from './CloudChanges';

vi.mock('../lib/git/client', () => ({
  checkoutGitBranch: vi.fn(),
  commitGitChanges: vi.fn(),
  discardGitChanges: vi.fn(),
  fetchGitBranches: vi.fn(),
  fetchGitDiff: vi.fn(),
  fetchGitStatus: vi.fn(),
  pushGitBranch: vi.fn(),
  stageGitFile: vi.fn(),
  unstageGitFile: vi.fn(),
}));

vi.mock('../components/sheets/TurnCheckpointsSheet', () => ({
  TurnCheckpointsPanel: (props: { sessionId?: string }) => (
    <div data-testid="checkpoint-panel">checkpoint:{props.sessionId}</div>
  ),
}));

const branch = {
  name: 'main',
  isHead: true,
  upstream: 'origin/main',
  aheadCount: 1,
  behindCount: 0,
  lastCommitHash: 'abc123',
  lastCommitDate: '2026-01-02T00:00:00Z',
};

const statusFixture = {
  currentBranch: branch,
  defaultBranch: branch,
  againstBase: [],
  staged: [
    { path: 'src/staged.ts', status: 'modified', additions: 2, deletions: 1 },
  ],
  unstaged: [
    { path: 'src/work.ts', status: 'modified', additions: 4, deletions: 1 },
    { path: 'notes.txt', status: 'untracked', additions: 8, deletions: 0 },
  ],
  ignoredPaths: [],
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

function renderChanges(extra: Record<string, unknown> = {}) {
  return render(
    <CloudChanges
      hostId="host-1"
      workspaceId="workspace-1"
      sessionId="session-1"
      onClose={() => {}}
      {...extra}
    />,
  );
}

describe('CloudChanges', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetchGitStatus).mockResolvedValue(statusFixture as never);
    vi.mocked(fetchGitBranches).mockResolvedValue([
      { name: 'main', isHead: true },
      { name: 'feature', isHead: false },
    ] as never);
    vi.mocked(fetchGitDiff).mockResolvedValue({
      oldFile: { name: 'src/work.ts', contents: 'before\n' },
      newFile: { name: 'src/work.ts', contents: 'after\n' },
    } as never);
    vi.mocked(stageGitFile).mockResolvedValue(undefined as never);
    vi.mocked(unstageGitFile).mockResolvedValue(undefined as never);
    vi.mocked(discardGitChanges).mockResolvedValue(undefined as never);
    vi.mocked(commitGitChanges).mockResolvedValue({ success: true, hash: '1234567890abcdef' } as never);
    vi.mocked(pushGitBranch).mockResolvedValue({ success: true } as never);
    vi.mocked(checkoutGitBranch).mockResolvedValue({ branch: 'feature' } as never);
  });

  it('groups staged, unstaged, and untracked files with honest status and stats', async () => {
    renderChanges();

    expect(await screen.findByText('已暂存')).toBeInTheDocument();
    expect(screen.getByText('未暂存')).toBeInTheDocument();
    expect(screen.getByLabelText('未跟踪')).toBeInTheDocument();
    expect(screen.getByText('src/staged.ts')).toBeInTheDocument();
    expect(screen.getByText('src/work.ts')).toBeInTheDocument();
    expect(screen.getByText('notes.txt')).toBeInTheDocument();
    expect(screen.getByText('暂存 1 · 未暂存 1 · 未跟踪 1')).toBeInTheDocument();
    expect(screen.getByText('领先 1')).toBeInTheDocument();
  });

  it('caps very large file groups but reveals more rows on demand', async () => {
    const many = Array.from({ length: 51 }, (_, index) => ({
      path: `bulk/file-${String(index).padStart(3, '0')}.txt`,
      status: 'untracked',
      additions: 1,
      deletions: 0,
    }));
    vi.mocked(fetchGitStatus).mockResolvedValue({
      ...statusFixture,
      staged: [],
      unstaged: many,
    } as never);
    renderChanges();
    expect(await screen.findByText('bulk/file-049.txt')).toBeInTheDocument();
    expect(screen.queryByText('bulk/file-050.txt')).not.toBeInTheDocument();
    expect(screen.getByText(/还有 1 个文件未渲染/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '继续显示' }));
    expect(screen.getByText('bulk/file-050.txt')).toBeInTheDocument();
  }, 10_000);

  it('loads and renders hunked line diffs only after a file is expanded', async () => {
    renderChanges();
    await screen.findByText('src/work.ts');
    expect(fetchGitDiff).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '展开 src/work.ts 差异' }));
    await waitFor(() => expect(fetchGitDiff).toHaveBeenCalledWith('host-1', {
      workspaceId: 'workspace-1',
      path: 'src/work.ts',
      category: 'unstaged',
    }));

    expect(await screen.findByText(/@@/)).toBeInTheDocument();
    expect(screen.getByText(/before/)).toBeInTheDocument();
    expect(screen.getByText(/after/)).toBeInTheDocument();
  });

  it('rehydrates an expanded diff after a status refresh invalidates cached blobs', async () => {
    renderChanges();
    fireEvent.click(await screen.findByRole('button', { name: '展开 src/work.ts 差异' }));
    expect(await screen.findByText(/before/)).toBeInTheDocument();
    expect(fetchGitDiff).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(fetchGitStatus).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(fetchGitDiff).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(/before/)).toBeInTheDocument();
  });

  it('lets an earlier file diff finish after another file starts loading', async () => {
    vi.mocked(fetchGitStatus).mockResolvedValue({
      ...statusFixture,
      staged: [],
      unstaged: [
        { path: 'src/first.ts', status: 'modified', additions: 1, deletions: 1 },
        { path: 'src/second.ts', status: 'modified', additions: 1, deletions: 1 },
      ],
    } as never);
    type DiffPayload = Awaited<ReturnType<typeof fetchGitDiff>>;
    const first = deferred<DiffPayload>();
    const second = deferred<DiffPayload>();
    vi.mocked(fetchGitDiff).mockImplementation((_hostId, input) => (
      input.path === 'src/first.ts' ? first.promise : second.promise
    ));

    renderChanges();
    fireEvent.click(await screen.findByRole('button', { name: '展开 src/first.ts 差异' }));
    fireEvent.click(screen.getByRole('button', { name: '展开 src/second.ts 差异' }));
    fireEvent.click(screen.getByRole('button', { name: '收起 src/second.ts 差异' }));
    fireEvent.click(screen.getByRole('button', { name: '展开 src/first.ts 差异' }));

    expect(fetchGitDiff).toHaveBeenCalledTimes(2);
    await act(async () => {
      first.resolve({
        oldFile: { name: 'src/first.ts', contents: 'before\n' },
        newFile: { name: 'src/first.ts', contents: 'alpha\n' },
      });
      await first.promise;
    });
    expect(await screen.findByText(/alpha/)).toBeInTheDocument();

    await act(async () => {
      second.resolve({
        oldFile: { name: 'src/second.ts', contents: 'before\n' },
        newFile: { name: 'src/second.ts', contents: 'after\n' },
      });
      await second.promise;
    });
  });

  it('does not fabricate a text diff for binary files', async () => {
    vi.mocked(fetchGitStatus).mockResolvedValue({
      ...statusFixture,
      staged: [],
      unstaged: [{ path: 'image.png', status: 'modified', additions: null, deletions: null, isBinary: true }],
    } as never);
    renderChanges();
    fireEvent.click(await screen.findByRole('button', { name: '展开 image.png 差异' }));
    expect(await screen.findByText(/二进制或无法安全解码/)).toBeInTheDocument();
    expect(fetchGitDiff).not.toHaveBeenCalled();
  });

  it('stages and unstages individual files and refreshes status', async () => {
    renderChanges();
    await screen.findByText('src/work.ts');

    fireEvent.click(screen.getAllByRole('button', { name: '暂存' })[0]);
    await waitFor(() => expect(stageGitFile).toHaveBeenCalledWith('host-1', {
      workspaceId: 'workspace-1',
      filePath: 'src/work.ts',
    }));
    await waitFor(() => expect(fetchGitStatus).toHaveBeenCalledTimes(2));

    fireEvent.click(await screen.findByRole('button', { name: '移出暂存' }));
    await waitFor(() => expect(unstageGitFile).toHaveBeenCalledWith('host-1', {
      workspaceId: 'workspace-1',
      filePath: 'src/staged.ts',
    }));
  });

  it('does not let an old workspace mutation refresh overwrite the new workspace', async () => {
    const firstStatus = {
      ...statusFixture,
      staged: [],
      unstaged: [{ path: 'src/old-workspace.ts', status: 'modified', additions: 1, deletions: 0 }],
    };
    const secondStatus = {
      ...statusFixture,
      staged: [],
      unstaged: [{ path: 'src/new-workspace.ts', status: 'modified', additions: 1, deletions: 0 }],
    };
    vi.mocked(fetchGitStatus).mockImplementation((_hostId, workspaceId) => (
      Promise.resolve((workspaceId === 'workspace-1' ? firstStatus : secondStatus) as never)
    ) as never);
    const stage = deferred<undefined>();
    vi.mocked(stageGitFile).mockReturnValue(stage.promise as never);

    const { rerender } = render(
      <CloudChanges hostId="host-1" workspaceId="workspace-1" sessionId="session-1" onClose={() => {}} />,
    );
    fireEvent.click(await screen.findByRole('button', { name: '暂存' }));
    await waitFor(() => expect(stageGitFile).toHaveBeenCalledTimes(1));

    rerender(<CloudChanges hostId="host-1" workspaceId="workspace-2" sessionId="session-1" onClose={() => {}} />);
    expect(await screen.findByText('src/new-workspace.ts')).toBeInTheDocument();
    const firstWorkspaceReads = vi.mocked(fetchGitStatus).mock.calls
      .filter((call) => call[1] === 'workspace-1').length;

    await act(async () => {
      stage.resolve(undefined);
      await stage.promise;
    });
    await waitFor(() => expect(screen.getByText('src/new-workspace.ts')).toBeInTheDocument());
    expect(screen.queryByText('src/old-workspace.ts')).not.toBeInTheDocument();
    expect(vi.mocked(fetchGitStatus).mock.calls.filter((call) => call[1] === 'workspace-1')).toHaveLength(firstWorkspaceReads);
  });

  it('passes both ends of a rename to the host staging mutation', async () => {
    vi.mocked(fetchGitStatus).mockResolvedValue({
      ...statusFixture,
      staged: [],
      unstaged: [{ path: 'src/new-name.ts', oldPath: 'src/old-name.ts', status: 'renamed', additions: 1, deletions: 1 }],
    } as never);
    renderChanges();
    fireEvent.click(await screen.findByRole('button', { name: '暂存' }));
    await waitFor(() => expect(stageGitFile).toHaveBeenCalledWith('host-1', {
      workspaceId: 'workspace-1',
      filePath: 'src/new-name.ts',
      oldPath: 'src/old-name.ts',
    }));
  });

  it('requires explicit confirmation before discarding a file', async () => {
    renderChanges();
    await screen.findByText('src/work.ts');

    fireEvent.click(screen.getAllByRole('button', { name: '放弃修改…' })[1]);
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent('src/work.ts');
    expect(dialog).toHaveTextContent('不可撤销');
    expect(discardGitChanges).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(discardGitChanges).not.toHaveBeenCalled();

    fireEvent.click(screen.getAllByRole('button', { name: '放弃修改…' })[1]);
    fireEvent.click(screen.getByRole('button', { name: '确认放弃' }));
    await waitFor(() => expect(discardGitChanges).toHaveBeenCalledWith('host-1', {
      workspaceId: 'workspace-1',
      filePath: 'src/work.ts',
    }));
  });

  it('describes untracked discard as permanent deletion', async () => {
    renderChanges();
    await screen.findByText('notes.txt');
    fireEvent.click(screen.getAllByRole('button', { name: '放弃修改…' })[2]);
    expect(screen.getByRole('alertdialog')).toHaveTextContent('永久删除未跟踪文件 notes.txt');
  });

  it('commits and pushes through separate host mutations', async () => {
    renderChanges();
    await screen.findByText('src/work.ts');

    fireEvent.change(screen.getByLabelText('提交信息'), { target: { value: '实现登录\n\n细节' } });
    fireEvent.click(screen.getByRole('button', { name: '提交并推送' }));

    await waitFor(() => expect(commitGitChanges).toHaveBeenCalledWith('host-1', {
      workspaceId: 'workspace-1',
      message: '实现登录\n\n细节',
      stageAll: true,
    }));
    await waitFor(() => expect(pushGitBranch).toHaveBeenCalledWith('host-1', 'workspace-1'));
    expect(await screen.findByText('已提交并推送。')).toBeInTheDocument();
  });

  it('honors the staged-only commit checkbox', async () => {
    renderChanges();
    await screen.findByText('src/work.ts');
    fireEvent.click(screen.getByLabelText('包含未暂存/未跟踪'));
    fireEvent.change(screen.getByLabelText('提交信息'), { target: { value: '只提交暂存' } });
    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    await waitFor(() => expect(commitGitChanges).toHaveBeenCalledWith('host-1', expect.objectContaining({
      message: '只提交暂存',
      stageAll: false,
    })));
    expect(pushGitBranch).not.toHaveBeenCalled();
  });

  it('confirms branch switching while the worktree is dirty', async () => {
    renderChanges();
    await screen.findByText('src/work.ts');

    fireEvent.change(screen.getByLabelText('切换分支'), { target: { value: 'feature' } });
    expect(screen.getByRole('alertdialog')).toHaveTextContent('未提交变更');
    expect(checkoutGitBranch).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '仍要切换' }));
    await waitFor(() => expect(checkoutGitBranch).toHaveBeenCalledWith('host-1', {
      workspaceId: 'workspace-1',
      branch: 'feature',
    }));
  });

  it('embeds the checkpoint panel with host, workspace, and session identifiers', async () => {
    renderChanges();
    await screen.findByText('src/work.ts');
    fireEvent.click(screen.getByRole('button', { name: 'Turn 检查点' }));
    expect(screen.getByTestId('checkpoint-panel')).toHaveTextContent('checkpoint:session-1');
  });

  it('shows an honest missing-session state on the checkpoints tab', async () => {
    render(
      <CloudChanges hostId="host-1" workspaceId="workspace-1" onClose={() => {}} initialTab="checkpoints" />,
    );
    expect(await screen.findByText('缺少会话')).toBeInTheDocument();
  });

  it('surfaces status loading failures with retry instead of a false clean state', async () => {
    vi.mocked(fetchGitStatus).mockRejectedValue(new Error('host offline') as never);
    renderChanges();
    expect(await screen.findByRole('alert')).toHaveTextContent('host offline');
    expect(screen.queryByText('工作区干净')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument();
  });

  it('accepts the legacy host/workspace/close props used by the current app shell', async () => {
    const close = vi.fn();
    render(<CloudChanges host="legacy-host" workspace="legacy-workspace" close={close} />);
    await waitFor(() => expect(fetchGitStatus).toHaveBeenCalledWith('legacy-host', 'legacy-workspace'));
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(close).toHaveBeenCalledTimes(1);
  });
});
