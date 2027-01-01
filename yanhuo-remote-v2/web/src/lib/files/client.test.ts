import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hostTrpc } from '../transport/cloud';
import {
  fetchWorkspaceRoot,
  getWorkspaceFileMetadata,
  listWorkspaceDirectory,
  readWorkspaceFile,
  searchWorkspaceContent,
  searchWorkspaceFiles,
} from './client';

vi.mock('../transport/cloud', () => ({
  hostTrpc: vi.fn(),
}));

const rpc = vi.mocked(hostTrpc);

describe('filesystem host client wire contract', () => {
  beforeEach(() => {
    rpc.mockReset();
  });

  it('uses GET for workspace-root, directory, metadata, file and search procedures', async () => {
    rpc.mockResolvedValue({ worktreePath: '/repo' } as never);
    await expect(fetchWorkspaceRoot('h', 'w')).resolves.toBe('/repo');
    expect(rpc).toHaveBeenLastCalledWith('h', '', 'workspace.get', { id: 'w' }, { query: true });

    rpc.mockResolvedValue({ entries: [] } as never);
    await listWorkspaceDirectory('h', { workspaceId: 'w', absolutePath: '/repo' });
    expect(rpc).toHaveBeenLastCalledWith('h', '', 'filesystem.listDirectory', { workspaceId: 'w', absolutePath: '/repo' }, { query: true });

    rpc.mockResolvedValue({ absolutePath: '/repo/a.ts', kind: 'file', size: 1, modifiedAt: null, revision: 'm' } as never);
    await getWorkspaceFileMetadata('h', { workspaceId: 'w', absolutePath: '/repo/a.ts' });
    expect(rpc).toHaveBeenLastCalledWith('h', '', 'filesystem.getMetadata', { workspaceId: 'w', absolutePath: '/repo/a.ts' }, { query: true });

    rpc.mockResolvedValue({ kind: 'bytes', content: '', byteLength: 0, exceededLimit: false, revision: 'r' } as never);
    await readWorkspaceFile('h', { workspaceId: 'w', absolutePath: '/repo/a.ts', maxBytes: 1024 });
    expect(rpc).toHaveBeenLastCalledWith('h', '', 'filesystem.readFile', { workspaceId: 'w', absolutePath: '/repo/a.ts', maxBytes: 1024 }, { query: true });

    rpc.mockResolvedValue({ matches: [] } as never);
    await searchWorkspaceFiles('h', { workspaceId: 'w', query: 'app', limit: 50 });
    expect(rpc).toHaveBeenLastCalledWith('h', '', 'filesystem.searchFiles', { workspaceId: 'w', query: 'app', limit: 50 }, { query: true });

    await searchWorkspaceContent('h', { workspaceId: 'w', query: 'needle', limit: 50 });
    expect(rpc).toHaveBeenLastCalledWith('h', '', 'filesystem.searchContent', { workspaceId: 'w', query: 'needle', limit: 50 }, { query: true });
  });
});
