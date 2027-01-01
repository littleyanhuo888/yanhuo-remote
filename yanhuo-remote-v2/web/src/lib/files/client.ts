import { hostTrpc } from '../transport/cloud';

/**
 * Narrow host-service filesystem client. All filesystem procedures used by
 * the mobile file browser are host `.query` procedures and therefore use GET.
 */

export type FsEntryKind = 'file' | 'directory' | 'symlink' | 'other';

export interface FsEntry {
  absolutePath: string;
  name: string;
  kind: FsEntryKind;
}

export interface FsMetadata {
  absolutePath: string;
  kind: FsEntryKind;
  size: number | null;
  modifiedAt: string | null;
  revision: string;
}

export interface FsReadFileResult {
  kind: 'text' | 'bytes';
  /** `bytes` is base64-encoded by the host tRPC route. */
  content: string;
  byteLength: number;
  exceededLimit: boolean;
  revision: string;
}

export interface FsSearchMatch {
  absolutePath: string;
  relativePath: string;
  name: string;
  kind: FsEntryKind;
  score: number;
}

export interface FsContentMatch {
  absolutePath: string;
  relativePath: string;
  line: number;
  column: number;
  preview: string;
}

/**
 * Resolve the host-local worktree root when the app shell has not already
 * provided it. `workspace.get` is a protected `.query` procedure on the host.
 */
export async function fetchWorkspaceRoot(hostId: string, workspaceId: string): Promise<string | null> {
  const result = await hostTrpc<{ worktreePath?: string | null }>(
    hostId,
    '',
    'workspace.get',
    { id: workspaceId },
    { query: true },
  );
  return typeof result?.worktreePath === 'string' && result.worktreePath ? result.worktreePath : null;
}

export async function listWorkspaceDirectory(
  hostId: string,
  input: { workspaceId: string; absolutePath: string },
): Promise<FsEntry[]> {
  const result = await hostTrpc<{ entries?: FsEntry[] }>(hostId, '', 'filesystem.listDirectory', input, { query: true });
  return Array.isArray(result?.entries) ? result.entries : [];
}

export async function getWorkspaceFileMetadata(
  hostId: string,
  input: { workspaceId: string; absolutePath: string },
): Promise<FsMetadata | null> {
  return hostTrpc<FsMetadata | null>(hostId, '', 'filesystem.getMetadata', input, { query: true });
}

export async function readWorkspaceFile(
  hostId: string,
  input: { workspaceId: string; absolutePath: string; offset?: number; maxBytes?: number },
): Promise<FsReadFileResult> {
  // Deliberately no `encoding`: the host then returns bytes as base64, letting
  // the client binary-sniff before decoding instead of rendering replacement
  // characters as if they were text.
  return hostTrpc<FsReadFileResult>(hostId, '', 'filesystem.readFile', input, { query: true });
}

export async function searchWorkspaceFiles(
  hostId: string,
  input: { workspaceId: string; query: string; limit?: number; includeHidden?: boolean },
): Promise<FsSearchMatch[]> {
  const result = await hostTrpc<{ matches?: FsSearchMatch[] }>(hostId, '', 'filesystem.searchFiles', input, { query: true });
  return Array.isArray(result?.matches) ? result.matches : [];
}

export async function searchWorkspaceContent(
  hostId: string,
  input: { workspaceId: string; query: string; limit?: number; includeHidden?: boolean },
): Promise<FsContentMatch[]> {
  const result = await hostTrpc<{ matches?: FsContentMatch[] }>(hostId, '', 'filesystem.searchContent', input, { query: true });
  return Array.isArray(result?.matches) ? result.matches : [];
}
