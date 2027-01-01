import { createCommandId } from '../api';
import { hostTrpc } from '../transport/cloud';
import type {
  CloudTurnChangedFile,
  CloudTurnChanges,
  CloudTurnUndoResult,
} from '../transport/types';

/**
 * Narrow host-service git client for the mobile workbench.
 *
 * Every procedure/method pair below follows the authoritative host router:
 * queryProcedure/`.query` => GET (`query: true`), protectedProcedure/`.mutation`
 * => POST (`query: false`). Do not "fix" a 405 by flipping these locally;
 * update the classification only when the host schema itself changes.
 */

export type GitFileStatus =
  | 'added'
  | 'copied'
  | 'changed'
  | 'deleted'
  | 'modified'
  | 'renamed'
  | 'untracked';

export interface GitChangedFile {
  path: string;
  oldPath?: string;
  status: GitFileStatus;
  additions: number | null;
  deletions: number | null;
  isBinary?: boolean;
}

export interface GitStatusBranch {
  name: string;
  isHead: boolean;
  upstream: string | null;
  aheadCount: number;
  behindCount: number;
  lastCommitHash: string;
  lastCommitDate: string;
}

export interface GitStatusSnapshot {
  currentBranch: GitStatusBranch;
  defaultBranch: GitStatusBranch;
  againstBase: GitChangedFile[];
  staged: GitChangedFile[];
  /** Host schema note: untracked files are entries in this array with status "untracked". */
  unstaged: GitChangedFile[];
  ignoredPaths: string[];
}

export interface GitBranchSummary {
  name: string;
  isHead: boolean;
}

export interface GitFileDiffContent {
  oldFile: { name: string; contents: string };
  newFile: { name: string; contents: string };
}

export type GitWorkingDiffCategory = 'staged' | 'unstaged';

export async function fetchGitStatus(hostId: string, workspaceId: string): Promise<GitStatusSnapshot> {
  return hostTrpc<GitStatusSnapshot>(hostId, '', 'git.getStatus', { workspaceId }, { query: true });
}

export async function fetchGitBranches(hostId: string, workspaceId: string): Promise<GitBranchSummary[]> {
  const result = await hostTrpc<{ branches?: GitBranchSummary[] }>(hostId, '', 'git.listBranches', { workspaceId }, { query: true });
  return Array.isArray(result?.branches) ? result.branches : [];
}

export async function fetchGitDiff(
  hostId: string,
  input: { workspaceId: string; path: string; category: GitWorkingDiffCategory },
): Promise<GitFileDiffContent> {
  return hostTrpc<GitFileDiffContent>(hostId, '', 'git.getDiff', input, { query: true });
}

export async function stageGitFile(
  hostId: string,
  input: { workspaceId: string; filePath: string; oldPath?: string },
): Promise<void> {
  await hostTrpc<unknown>(hostId, '', 'git.stageFile', input, { query: false });
}

export async function unstageGitFile(
  hostId: string,
  input: { workspaceId: string; filePath: string; oldPath?: string },
): Promise<void> {
  await hostTrpc<unknown>(hostId, '', 'git.unstageFile', input, { query: false });
}

export async function discardGitChanges(
  hostId: string,
  input: { workspaceId: string; filePath: string },
): Promise<void> {
  await hostTrpc<unknown>(hostId, '', 'git.discardChanges', input, { query: false });
}

export async function commitGitChanges(
  hostId: string,
  input: { workspaceId: string; message: string; stageAll: boolean },
): Promise<{ success: boolean; hash?: string }> {
  return hostTrpc<{ success: boolean; hash?: string }>(hostId, '', 'git.commit', input, { query: false });
}

export async function pushGitBranch(hostId: string, workspaceId: string): Promise<{ success: boolean }> {
  return hostTrpc<{ success: boolean }>(hostId, '', 'git.push', { workspaceId }, { query: false });
}

export async function checkoutGitBranch(
  hostId: string,
  input: { workspaceId: string; branch: string },
): Promise<{ branch: string }> {
  return hostTrpc<{ branch: string }>(hostId, '', 'git.checkoutBranch', input, { query: false });
}

/* chat-v3 checkpoint 线型:canonical 定义在 transport/types.ts(W1),
 * 此处别名避免双份定义漂移;结构完全等价(纯 type 别名,零运行时差异)。 */
export type TurnChangedFile = CloudTurnChangedFile;

export type TurnChanges = CloudTurnChanges;

export type TurnUndoResult = CloudTurnUndoResult;

export async function fetchTurnChanges(
  hostId: string,
  input: {
    workspaceId: string;
    sessionId: string;
    turnId: string;
    live?: boolean;
    anchorItemIds?: string[];
  },
): Promise<TurnChanges | null> {
  return hostTrpc<TurnChanges | null>(hostId, '/chat-v3', 'getTurnChanges', input, { query: true });
}

export async function undoTurnFiles(
  hostId: string,
  input: {
    workspaceId: string;
    sessionId: string;
    turnId: string;
    paths: string[];
    anchorItemIds?: string[];
  },
): Promise<TurnUndoResult> {
  return hostTrpc<TurnUndoResult>(
    hostId,
    '/chat-v3',
    'undoTurnFiles',
    { ...input, commandId: createCommandId() },
    { query: false },
  );
}

export async function rewindSession(
  hostId: string,
  input: {
    workspaceId: string;
    sessionId: string;
    itemId: string;
    prompt: string;
    handoffPrompt?: string;
    snapshotWorktree?: boolean;
  },
): Promise<{ sessionId: string }> {
  return hostTrpc<{ sessionId: string }>(
    hostId,
    '/chat-v3',
    'rewindSession',
    { ...input, commandId: createCommandId() },
    { query: false },
  );
}
