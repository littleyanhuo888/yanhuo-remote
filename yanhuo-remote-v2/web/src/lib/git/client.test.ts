import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hostTrpc } from '../transport/cloud';
import {
  checkoutGitBranch,
  commitGitChanges,
  discardGitChanges,
  fetchGitBranches,
  fetchGitDiff,
  fetchGitStatus,
  fetchTurnChanges,
  pushGitBranch,
  rewindSession,
  stageGitFile,
  undoTurnFiles,
  unstageGitFile,
} from './client';

vi.mock('../transport/cloud', () => ({
  hostTrpc: vi.fn(),
}));

const rpc = vi.mocked(hostTrpc);

describe('git host client wire contract', () => {
  beforeEach(() => {
    rpc.mockReset();
  });

  it('uses GET for host git queries', async () => {
    rpc.mockResolvedValue({ staged: [], unstaged: [] } as never);
    await fetchGitStatus('host-1', 'workspace-1');
    expect(rpc).toHaveBeenLastCalledWith('host-1', '', 'git.getStatus', { workspaceId: 'workspace-1' }, { query: true });

    rpc.mockResolvedValue({ branches: [] } as never);
    await fetchGitBranches('host-1', 'workspace-1');
    expect(rpc).toHaveBeenLastCalledWith('host-1', '', 'git.listBranches', { workspaceId: 'workspace-1' }, { query: true });

    rpc.mockResolvedValue({ oldFile: {}, newFile: {} } as never);
    await fetchGitDiff('host-1', { workspaceId: 'workspace-1', path: 'src/a.ts', category: 'unstaged' });
    expect(rpc).toHaveBeenLastCalledWith(
      'host-1',
      '',
      'git.getDiff',
      { workspaceId: 'workspace-1', path: 'src/a.ts', category: 'unstaged' },
      { query: true },
    );
  });

  it('uses POST and exact mutation names for staging, discard, commit, push and checkout', async () => {
    rpc.mockResolvedValue({ success: true } as never);
    await stageGitFile('host-1', { workspaceId: 'w', filePath: 'new.ts', oldPath: 'old.ts' });
    expect(rpc).toHaveBeenLastCalledWith('host-1', '', 'git.stageFile', { workspaceId: 'w', filePath: 'new.ts', oldPath: 'old.ts' }, { query: false });

    await unstageGitFile('host-1', { workspaceId: 'w', filePath: 'a.ts' });
    expect(rpc).toHaveBeenLastCalledWith('host-1', '', 'git.unstageFile', { workspaceId: 'w', filePath: 'a.ts' }, { query: false });

    await discardGitChanges('host-1', { workspaceId: 'w', filePath: 'a.ts' });
    expect(rpc).toHaveBeenLastCalledWith('host-1', '', 'git.discardChanges', { workspaceId: 'w', filePath: 'a.ts' }, { query: false });

    await commitGitChanges('host-1', { workspaceId: 'w', message: 'feat', stageAll: true });
    expect(rpc).toHaveBeenLastCalledWith('host-1', '', 'git.commit', { workspaceId: 'w', message: 'feat', stageAll: true }, { query: false });

    await pushGitBranch('host-1', 'w');
    expect(rpc).toHaveBeenLastCalledWith('host-1', '', 'git.push', { workspaceId: 'w' }, { query: false });

    await checkoutGitBranch('host-1', { workspaceId: 'w', branch: 'feature/x' });
    expect(rpc).toHaveBeenLastCalledWith('host-1', '', 'git.checkoutBranch', { workspaceId: 'w', branch: 'feature/x' }, { query: false });
  });

  it('uses chat-v3 plain procedures with GET for turn reads and POST for undo/rewind', async () => {
    rpc.mockResolvedValue(null as never);
    await fetchTurnChanges('host-1', { workspaceId: 'w', sessionId: 's', turnId: 't', live: true, anchorItemIds: ['tool-1'] });
    expect(rpc).toHaveBeenLastCalledWith(
      'host-1',
      '/chat-v3',
      'getTurnChanges',
      { workspaceId: 'w', sessionId: 's', turnId: 't', live: true, anchorItemIds: ['tool-1'] },
      { query: true },
    );

    rpc.mockResolvedValue({ status: 'undone', restored: [], skipped: [] } as never);
    await undoTurnFiles('host-1', { workspaceId: 'w', sessionId: 's', turnId: 't', paths: ['a.ts'], anchorItemIds: ['tool-1'] });
    expect(rpc).toHaveBeenLastCalledWith(
      'host-1',
      '/chat-v3',
      'undoTurnFiles',
      expect.objectContaining({ workspaceId: 'w', sessionId: 's', turnId: 't', paths: ['a.ts'], anchorItemIds: ['tool-1'], commandId: expect.any(String) }),
      { query: false },
    );

    rpc.mockResolvedValue({ sessionId: 'new-session' } as never);
    await rewindSession('host-1', { workspaceId: 'w', sessionId: 's', itemId: 'u1', prompt: '重写', snapshotWorktree: true });
    expect(rpc).toHaveBeenLastCalledWith(
      'host-1',
      '/chat-v3',
      'rewindSession',
      expect.objectContaining({ workspaceId: 'w', sessionId: 's', itemId: 'u1', prompt: '重写', snapshotWorktree: true, commandId: expect.any(String) }),
      { query: false },
    );
  });
});
