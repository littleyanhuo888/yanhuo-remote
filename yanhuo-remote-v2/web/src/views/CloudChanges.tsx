import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { computeLineDiff, formatHunkHeader, type DiffLine, type LineDiffResult } from '../lib/diff';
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
  type GitBranchSummary,
  type GitChangedFile,
  type GitStatusSnapshot,
  type GitWorkingDiffCategory,
} from '../lib/git/client';
import type { TurnCheckpointDescriptor } from '../lib/git/turns';
import { TurnCheckpointsPanel } from '../components/sheets/TurnCheckpointsSheet';
import '../components/sheets/sheets.css';

export type CloudChangesTab = 'git' | 'checkpoints';

type SharedCloudChangesProps = {
  /** Required for the checkpoints tab; the git tab can work without it. */
  sessionId?: string;
  initialTab?: CloudChangesTab;
  /** Optional lead-derived journal turns; otherwise the checkpoint panel pages history itself. */
  turns?: TurnCheckpointDescriptor[];
  /** Lead navigation hook after rewindSession creates a replacement session. */
  onRewound?: (sessionId: string) => void;
};

export type CloudChangesProps = SharedCloudChangesProps & (
  | {
      hostId: string;
      workspaceId: string;
      onClose: () => void;
    }
  | {
      /** @deprecated legacy Wave-2 prop name; use hostId. */
      host: string;
      /** @deprecated legacy Wave-2 prop name; use workspaceId. */
      workspace: string;
      /** @deprecated legacy Wave-2 prop name; use onClose. */
      close: () => void;
    }
);

type ChangeGroup = 'staged' | 'unstaged' | 'untracked';
type ChangeRow = GitChangedFile & {
  group: ChangeGroup;
  category: GitWorkingDiffCategory;
};

type DiffState =
  | { status: 'loading' }
  | { status: 'error'; error: string }
  | { status: 'binary' }
  | { status: 'loaded'; diff: LineDiffResult };

type ConfirmState =
  | { kind: 'discard'; file: ChangeRow }
  | { kind: 'checkout'; branch: string };

type DiffRenderEntry =
  | { key: string; kind: 'header'; text: string }
  | { key: string; kind: 'line'; line: DiffLine }
  | { key: string; kind: 'eof'; marker: 'old' | 'new' | 'both' };

const DIFF_RENDER_PAGE = 300;
const GIT_FILE_RENDER_PAGE = 50;

const closeIcon = (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M18 6 6 18" />
    <path d="m6 6 12 12" />
  </svg>
);

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error || '未知错误');
}

function gitActionErrorMessage(error: unknown): string {
  const message = errorMessage(error);
  if (message === 'Nothing to commit') return '没有可提交的变更。';
  if (message === 'Cannot push with a detached HEAD') return '当前处于 detached HEAD，无法推送。';
  if (message === 'No git remote to push to') return '仓库没有可推送的远程。';
  if (message === 'Commit or discard the changes in this workspace first.') return '请先提交或放弃当前工作区修改，再切换分支。';
  if (/ is checked out in another workspace\.$/.test(message)) return '该分支已在另一个工作区中签出。';
  return message;
}

function statusLabel(status: GitChangedFile['status']): string {
  switch (status) {
    case 'added':
      return '新增';
    case 'copied':
      return '复制';
    case 'changed':
      return '类型变更';
    case 'modified':
      return '修改';
    case 'deleted':
      return '删除';
    case 'renamed':
      return '重命名';
    case 'untracked':
      return '未跟踪';
    default:
      return '未知';
  }
}

function fileKey(file: ChangeRow): string {
  return `${file.group}:${file.oldPath ?? ''}:${file.path}`;
}

function diffElementId(key: string): string {
  return `diff-${encodeURIComponent(key)}`;
}

function hasBinaryMarker(text: string): boolean {
  return text.includes('\0');
}

function flattenDiffEntries(diff: LineDiffResult): DiffRenderEntry[] {
  const entries: DiffRenderEntry[] = [];
  diff.hunks.forEach((hunk, hunkIndex) => {
    entries.push({
      key: `h:${hunkIndex}`,
      kind: 'header',
      text: formatHunkHeader(hunk),
    });
    hunk.lines.forEach((line, lineIndex) => {
      entries.push({ key: `l:${hunkIndex}:${lineIndex}`, kind: 'line', line });
      if (line.eofMarker) {
        entries.push({ key: `e:${hunkIndex}:${lineIndex}`, kind: 'eof', marker: line.eofMarker });
      }
    });
  });
  return entries;
}

function lineTypeLabel(type: DiffLine['type']): string {
  if (type === 'add') return '+';
  if (type === 'del') return '−';
  return ' ';
}

function eofMarkerText(marker: 'old' | 'new' | 'both'): string {
  if (marker === 'old') return '\\ 旧文件末尾没有换行';
  if (marker === 'new') return '\\ 新文件末尾没有换行';
  return '\\ 两个文件末尾都没有换行';
}

function GitHunkDiffView({ diff, wrapLines }: { diff: LineDiffResult; wrapLines: boolean }) {
  const [renderLimit, setRenderLimit] = useState(DIFF_RENDER_PAGE);
  const entries = useMemo(() => flattenDiffEntries(diff), [diff]);
  const visible = entries.slice(0, renderLimit);
  const hiddenCount = Math.max(0, entries.length - visible.length);

  if (entries.length === 0) {
    return (
      <div className="empty-state sheet-empty-inline">
        <div className="big">暂无文本差异</div>
        文件内容在当前范围内没有可显示的逐行变化。
      </div>
    );
  }

  return (
    <>
      {diff.degraded ? (
        <div className="sheet-hint-inline" role="status">
          文件过大，已按安全上限降级为整文件替换视图；这不是最简差异。
        </div>
      ) : null}
      <div className={`git-diff-view${wrapLines ? ' wrap' : ' nowrap'}`} aria-label="逐行差异" role="region" tabIndex={0}>
        {visible.map((entry) => {
          if (entry.kind === 'header') {
            return (
              <div className="git-diff-line hunk" key={entry.key}>
                {entry.text}
              </div>
            );
          }
          if (entry.kind === 'eof') {
            return (
              <div className="git-diff-line meta" key={entry.key}>
                {eofMarkerText(entry.marker)}
              </div>
            );
          }
          const line = entry.line;
          return (
            <div
              className={`git-diff-line ${line.type}`}
              key={entry.key}
              style={{
                display: 'grid',
                gridTemplateColumns: '2.8em 2.8em minmax(0, 1fr)',
                columnGap: 6,
                paddingRight: 6,
              }}
            >
              <span style={{ color: 'var(--faint)', textAlign: 'right', userSelect: 'none' }}>{line.oldLine ?? ''}</span>
              <span style={{ color: 'var(--faint)', textAlign: 'right', userSelect: 'none' }}>{line.newLine ?? ''}</span>
              <span style={{ minWidth: 0 }}>
                {lineTypeLabel(line.type)} {line.content || ' '}
              </span>
            </div>
          );
        })}
      </div>
      {hiddenCount > 0 ? (
        <div className="git-diff-more">
          <span className="sheet-muted">
            为保持手机端流畅，当前显示前 {visible.length.toLocaleString('zh-CN')} 行，还有 {hiddenCount.toLocaleString('zh-CN')} 行。
          </span>
          <button type="button" className="sheet-secondary sheet-action-button" onClick={() => setRenderLimit((count) => count + DIFF_RENDER_PAGE)}>
            继续显示
          </button>
        </div>
      ) : null}
    </>
  );
}

function branchNames(status: GitStatusSnapshot | null, branches: GitBranchSummary[]): string[] {
  const names = new Set(branches.map((branch) => branch.name));
  const current = status?.currentBranch?.name;
  if (current) names.add(current);
  return [...names].filter(Boolean);
}

function countText(count: number): string {
  return count.toLocaleString('zh-CN');
}

export function CloudChanges(props: CloudChangesProps) {
  const legacy = props as { host?: string; workspace?: string; close?: () => void };
  const modern = props as { hostId?: string; workspaceId?: string; onClose?: () => void };
  const hostId = modern.hostId ?? legacy.host ?? '';
  const workspaceId = modern.workspaceId ?? legacy.workspace ?? '';
  const onClose = modern.onClose ?? legacy.close ?? (() => {});
  const { sessionId, initialTab = 'git', turns, onRewound } = props;

  const [tab, setTab] = useState<CloudChangesTab>(initialTab);
  const [status, setStatus] = useState<GitStatusSnapshot | null>(null);
  const [branches, setBranches] = useState<GitBranchSummary[]>([]);
  const [branchError, setBranchError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyActions, setBusyActions] = useState<Record<string, boolean>>({});
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [diffs, setDiffs] = useState<Record<string, DiffState>>({});
  const [fileRenderCounts, setFileRenderCounts] = useState<Record<string, number>>({});
  const [wrapLines, setWrapLines] = useState(true);
  const [confirmState, setConfirmState] = useState<ConfirmState | null>(null);
  const [commitMessage, setCommitMessage] = useState('');
  const [includeAllChanges, setIncludeAllChanges] = useState(true);
  const [commitBusy, setCommitBusy] = useState<'idle' | 'commit' | 'commit-push'>('idle');
  const rootRef = useRef<HTMLElement | null>(null);
  const loadGenerationRef = useRef(0);
  // Diff requests are keyed per file so opening another file cannot strand an
  // earlier request in a permanent loading state. The epoch is the bulk
  // invalidation path used by status refreshes and workspace changes.
  const diffEpochRef = useRef(0);
  const nextDiffRequestRef = useRef(0);
  const diffRequestsRef = useRef<Record<string, number>>({});
  const identityEpochRef = useRef(0);
  const confirmButtonRef = useRef<HTMLButtonElement | null>(null);
  const confirmTitleId = useId();
  const confirmTextId = useId();

  const focusTrap = useFocusTrap<HTMLElement>({
    active: true,
    containerRef: rootRef,
    initialFocus: () => rootRef.current,
    onClose,
  });

  const rows = useMemo(() => {
    const staged = (status?.staged ?? []).map((file): ChangeRow => ({ ...file, group: 'staged', category: 'staged' }));
    const unstaged: ChangeRow[] = [];
    const untracked: ChangeRow[] = [];
    for (const file of status?.unstaged ?? []) {
      const row: ChangeRow = {
        ...file,
        group: file.status === 'untracked' ? 'untracked' : 'unstaged',
        category: 'unstaged',
      };
      if (row.group === 'untracked') untracked.push(row);
      else unstaged.push(row);
    }
    return { staged, unstaged, untracked };
  }, [status]);

  const changeCount = rows.staged.length + rows.unstaged.length + rows.untracked.length;
  const dirty = changeCount > 0;
  const currentBranch = status?.currentBranch?.name || branches.find((branch) => branch.isHead)?.name || '';
  const detached = !currentBranch;
  const availableBranches = branchNames(status, branches);

  const load = useMemo(() => {
    return async (options: { silent?: boolean } = {}) => {
      const generation = ++loadGenerationRef.current;
      if (options.silent) setRefreshing(true);
      else setLoading(true);
      setLoadError(null);
      setBranchError(null);
      const [statusResult, branchesResult] = await Promise.allSettled([
        fetchGitStatus(hostId, workspaceId),
        fetchGitBranches(hostId, workspaceId),
      ]);
      if (generation !== loadGenerationRef.current) return;
      if (statusResult.status === 'fulfilled') {
        setStatus(statusResult.value);
      } else {
        setLoadError(errorMessage(statusResult.reason));
      }
      if (branchesResult.status === 'fulfilled') {
        setBranches(branchesResult.value);
      } else {
        setBranches([]);
        setBranchError(errorMessage(branchesResult.reason));
      }
      invalidateDiffs(true);
      setLoading(false);
      setRefreshing(false);
    };
  }, [hostId, workspaceId]);

  function invalidateDiffs(clearCache: boolean): void {
    diffEpochRef.current += 1;
    diffRequestsRef.current = {};
    if (clearCache) setDiffs({});
  }

  useEffect(() => {
    return () => {
      identityEpochRef.current += 1;
      loadGenerationRef.current += 1;
      invalidateDiffs(false);
    };
  }, []);

  useEffect(() => {
    identityEpochRef.current += 1;
    setStatus(null);
    setBranches([]);
    setExpandedKey(null);
    invalidateDiffs(true);
    setFileRenderCounts({});
    setConfirmState(null);
    setActionError(null);
    setNotice(null);
    setBusyActions({});
    setCommitMessage('');
    setCommitBusy('idle');
    void load();
  }, [load]);

  useEffect(() => {
    if (confirmState) confirmButtonRef.current?.focus();
  }, [confirmState]);

  function actionIsCurrent(epoch: number): boolean {
    return epoch === identityEpochRef.current;
  }

  function setBusy(key: string, busy: boolean): void {
    setBusyActions((current) => {
      if (busy) return { ...current, [key]: true };
      const next = { ...current };
      delete next[key];
      return next;
    });
  }

  async function refreshSilently(): Promise<void> {
    await load({ silent: true });
  }

  async function loadDiff(file: ChangeRow): Promise<void> {
    const key = fileKey(file);
    const existing = diffs[key];
    if (existing && existing.status !== 'error') return;
    const epoch = diffEpochRef.current;
    const requestId = ++nextDiffRequestRef.current;
    diffRequestsRef.current[key] = requestId;
    const requestIsCurrent = () => (
      epoch === diffEpochRef.current
      && diffRequestsRef.current[key] === requestId
    );
    if (file.isBinary) {
      setDiffs((current) => ({ ...current, [key]: { status: 'binary' } }));
      return;
    }
    setDiffs((current) => ({ ...current, [key]: { status: 'loading' } }));
    try {
      const content = await fetchGitDiff(hostId, {
        workspaceId,
        path: file.path,
        category: file.category,
      });
      if (!requestIsCurrent()) return;
      if (hasBinaryMarker(content.oldFile.contents) || hasBinaryMarker(content.newFile.contents)) {
        setDiffs((current) => ({ ...current, [key]: { status: 'binary' } }));
        return;
      }
      const diff = computeLineDiff(content.oldFile.contents, content.newFile.contents);
      setDiffs((current) => ({ ...current, [key]: { status: 'loaded', diff } }));
    } catch (error) {
      if (!requestIsCurrent()) return;
      setDiffs((current) => ({ ...current, [key]: { status: 'error', error: errorMessage(error) } }));
    }
  }

  function toggleFile(file: ChangeRow): void {
    const key = fileKey(file);
    const next = expandedKey === key ? null : key;
    setExpandedKey(next);
    if (next === key) void loadDiff(file);
  }

  useEffect(() => {
    if (!expandedKey) return;
    const row = [...rows.staged, ...rows.unstaged, ...rows.untracked]
      .find((file) => fileKey(file) === expandedKey);
    if (!row) {
      setExpandedKey(null);
      return;
    }
    // A status refresh invalidates diff caches because the compared blobs may
    // have moved. Rehydrate the row that is still open instead of leaving a
    // permanent loading placeholder.
    if (!diffs[expandedKey]) void loadDiff(row);
  }, [expandedKey, diffs, rows]);

  async function performFileAction(file: ChangeRow, action: 'stage' | 'unstage'): Promise<void> {
    const key = `${action}:${fileKey(file)}`;
    const epoch = identityEpochRef.current;
    setBusy(key, true);
    setActionError(null);
    setNotice(null);
    try {
      const input = {
        workspaceId,
        filePath: file.path,
        ...(file.oldPath ? { oldPath: file.oldPath } : {}),
      };
      if (action === 'stage') await stageGitFile(hostId, input);
      else await unstageGitFile(hostId, input);
      if (!actionIsCurrent(epoch)) return;
      setNotice(action === 'stage' ? `已暂存 ${file.path}` : `已移出暂存 ${file.path}`);
      await refreshSilently();
    } catch (error) {
      if (actionIsCurrent(epoch)) setActionError(gitActionErrorMessage(error));
    } finally {
      if (actionIsCurrent(epoch)) setBusy(key, false);
    }
  }

  async function performCheckout(branch: string): Promise<void> {
    const key = `checkout:${branch}`;
    const epoch = identityEpochRef.current;
    setBusy(key, true);
    setActionError(null);
    setNotice(null);
    try {
      await checkoutGitBranch(hostId, { workspaceId, branch });
      if (!actionIsCurrent(epoch)) return;
      setNotice(`已切换到分支 ${branch}`);
      setConfirmState(null);
      await refreshSilently();
    } catch (error) {
      if (actionIsCurrent(epoch)) setActionError(gitActionErrorMessage(error));
    } finally {
      if (actionIsCurrent(epoch)) setBusy(key, false);
    }
  }

  async function performDiscard(file: ChangeRow): Promise<void> {
    const key = `discard:${fileKey(file)}`;
    const epoch = identityEpochRef.current;
    setBusy(key, true);
    setActionError(null);
    setNotice(null);
    try {
      await discardGitChanges(hostId, { workspaceId, filePath: file.path });
      if (!actionIsCurrent(epoch)) return;
      setNotice(`已放弃 ${file.path} 的修改`);
      setConfirmState(null);
      if (expandedKey === fileKey(file)) setExpandedKey(null);
      await refreshSilently();
    } catch (error) {
      if (actionIsCurrent(epoch)) setActionError(gitActionErrorMessage(error));
    } finally {
      if (actionIsCurrent(epoch)) setBusy(key, false);
    }
  }

  async function confirmDestructiveAction(): Promise<void> {
    if (!confirmState) return;
    if (confirmState.kind === 'discard') await performDiscard(confirmState.file);
    else await performCheckout(confirmState.branch);
  }

  function requestCheckout(branch: string): void {
    if (!branch || branch === currentBranch) return;
    if (dirty) setConfirmState({ kind: 'checkout', branch });
    else void performCheckout(branch);
  }

  async function performCommit(pushAfter: boolean): Promise<void> {
    const message = commitMessage.trim();
    if (!message || commitBusy !== 'idle') return;
    const mode = pushAfter ? 'commit-push' : 'commit';
    const epoch = identityEpochRef.current;
    setCommitBusy(mode);
    setActionError(null);
    setNotice(null);
    let hash = '';
    try {
      const committed = await commitGitChanges(hostId, {
        workspaceId,
        message,
        stageAll: includeAllChanges,
      });
      hash = committed.hash ?? '';
    } catch (error) {
      if (actionIsCurrent(epoch)) {
        setActionError(`提交失败：${gitActionErrorMessage(error)}`);
        setCommitBusy('idle');
      }
      return;
    }

    // Once the commit exists, finish the push half of the user's original
    // commit+push action even if the sheet is closed or reused for another
    // workspace. Only UI feedback and refreshes are epoch-guarded.
    if (pushAfter) {
      try {
        await pushGitBranch(hostId, workspaceId);
        if (actionIsCurrent(epoch)) setNotice('已提交并推送。');
      } catch (error) {
        if (actionIsCurrent(epoch)) setActionError(`提交已成功，但推送失败：${gitActionErrorMessage(error)}`);
      }
    } else if (actionIsCurrent(epoch)) {
      setNotice(hash ? `已提交 ${hash.slice(0, 8)}。` : '已提交。');
    }
    if (!actionIsCurrent(epoch)) return;
    setCommitMessage('');
    setCommitBusy('idle');
    await refreshSilently();
  }

  function renderDiff(file: ChangeRow) {
    const key = fileKey(file);
    const state = diffs[key];
    if (!state || state.status === 'loading') {
      return (
        <div className="sheet-loading-placeholder sheet-loading-inline" role="status">
          <span className="sheet-loading-dot" aria-hidden="true" />
          正在读取文件差异…
        </div>
      );
    }
    if (state.status === 'error') {
      return (
        <div>
          <div className="sheet-error" role="alert">{state.error}</div>
          <button type="button" className="sheet-secondary sheet-action-button" onClick={() => void loadDiff(file)}>
            重试
          </button>
        </div>
      );
    }
    if (state.status === 'binary') {
      return (
        <div className="sheet-hint-inline" role="status">
          这是二进制或无法安全解码的文件，手机端不显示伪造的文本差异。
        </div>
      );
    }
    return <GitHunkDiffView key={key} diff={state.diff} wrapLines={wrapLines} />;
  }

  function renderFile(file: ChangeRow) {
    const key = fileKey(file);
    const expanded = expandedKey === key;
    const stageBusy = Boolean(busyActions[`stage:${key}`] || busyActions[`unstage:${key}`]);
    const discardBusy = Boolean(busyActions[`discard:${key}`]);
    const pathTitle = file.oldPath ? `${file.oldPath} → ${file.path}` : file.path;
    return (
      <div key={key}>
        <div className="git-file-row" style={{ cursor: 'default', alignItems: 'stretch', flexDirection: 'column', gap: 6 }}>
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={diffElementId(key)}
            aria-label={`${expanded ? '收起' : '展开'} ${file.path} 差异`}
            onClick={() => toggleFile(file)}
            style={{ display: 'flex', alignItems: 'center', gap: 9, minHeight: 44, width: '100%', textAlign: 'left', color: 'var(--fg)' }}
          >
            <span className={`git-status-badge ${file.status}`}>{statusLabel(file.status)}</span>
            <span className="git-file-main">
              <span className="git-file-path mono" title={pathTitle}>{file.path}</span>
              {file.oldPath ? <span className="git-file-sub mono">← {file.oldPath}</span> : null}
            </span>
            <span className="git-file-stats mono">
              {file.isBinary ? (
                <span className="git-file-binary">二进制</span>
              ) : file.additions === null || file.deletions === null ? (
                <span>—</span>
              ) : (
                <>
                  <span className="git-add">+{file.additions}</span>
                  <span className="git-del">−{file.deletions}</span>
                </>
              )}
            </span>
            <span aria-hidden="true">{expanded ? '▾' : '▸'}</span>
          </button>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', paddingLeft: 2 }}>
            {file.group === 'staged' ? (
              <button
                type="button"
                className="sheet-secondary sheet-action-button"
                disabled={stageBusy || discardBusy}
                onClick={() => void performFileAction(file, 'unstage')}
              >
                {stageBusy ? '处理中…' : '移出暂存'}
              </button>
            ) : (
              <button
                type="button"
                className="sheet-secondary sheet-action-button"
                disabled={stageBusy || discardBusy}
                onClick={() => void performFileAction(file, 'stage')}
              >
                {stageBusy ? '处理中…' : '暂存'}
              </button>
            )}
            <button
              type="button"
              className="sheet-danger sheet-action-button"
              disabled={stageBusy || discardBusy}
              onClick={() => setConfirmState({ kind: 'discard', file })}
            >
              放弃修改…
            </button>
          </div>
        </div>
        {expanded ? (
          <div id={diffElementId(key)} style={{ padding: '0 10px 12px', borderBottom: '1px solid var(--hairline)' }}>
            {renderDiff(file)}
          </div>
        ) : null}
      </div>
    );
  }

  function renderSection(title: string, files: ChangeRow[], description?: string) {
    if (files.length === 0) return null;
    const renderCount = fileRenderCounts[title] ?? GIT_FILE_RENDER_PAGE;
    const visibleFiles = files.slice(0, renderCount);
    const hiddenCount = files.length - visibleFiles.length;
    return (
      <div className="sheet-section-tight">
        <div className="sheet-section-head">
          <div className="sheet-section-title">{title}</div>
          <div className="sheet-muted">{countText(files.length)} 个文件</div>
        </div>
        <div className="git-file-list" aria-label={title}>
          {visibleFiles.map((file) => renderFile(file))}
        </div>
        {hiddenCount > 0 ? (
          <div className="git-diff-more">
            <span className="sheet-muted">
              为保持手机端流畅，本组还有 {countText(hiddenCount)} 个文件未渲染。
            </span>
            <button
              type="button"
              className="sheet-secondary sheet-action-button"
              onClick={() => setFileRenderCounts((current) => ({
                ...current,
                [title]: (current[title] ?? GIT_FILE_RENDER_PAGE) + GIT_FILE_RENDER_PAGE,
              }))}
            >
              继续显示
            </button>
          </div>
        ) : null}
        {description ? <div className="sheet-faint-note" style={{ marginTop: 7 }}>{description}</div> : null}
      </div>
    );
  }

  const confirmDescription = confirmState?.kind === 'discard'
    ? confirmState.file.status === 'untracked'
      ? `将永久删除未跟踪文件 ${confirmState.file.path}。此操作不可撤销。`
      : `将把 ${confirmState.file.path} 恢复到 HEAD，暂存与工作区中的相关修改都会丢失。此操作不可撤销。`
    : confirmState?.kind === 'checkout'
      ? `工作区还有未提交变更。主机通常会拒绝在这种情况下切换到 ${confirmState.branch}；请先提交或放弃修改。仍要尝试切换吗？`
      : '';
  const confirmBusy = confirmState?.kind === 'discard'
    ? Boolean(busyActions[`discard:${fileKey(confirmState.file)}`])
    : confirmState?.kind === 'checkout'
      ? Boolean(busyActions[`checkout:${confirmState.branch}`])
      : false;

  return (
    <>
      <div className="sheet-backdrop" onClick={onClose} aria-hidden="true" />
      <section
        className="sheet-root sheet-root-wide"
        role="dialog"
        aria-modal="true"
        aria-label="Git 变更"
        ref={focusTrap.ref}
        tabIndex={-1}
      >
        {loading || refreshing ? <div className="sheet-busy" role="progressbar" aria-label="加载中" /> : null}
        <div className="sheet-grab" aria-hidden="true" />
        <div className="sheet-head">
          <div className="sheet-title">变更与检查点</div>
          <button type="button" className="sheet-close" onClick={onClose} aria-label="关闭" title="关闭">
            {closeIcon}
          </button>
        </div>
        <div className="sheet-body" style={{ paddingBottom: 'calc(16px + env(safe-area-inset-bottom))' }}>
          <div className="sheet-toolbar">
            <div className="sheet-segmented" role="group" aria-label="变更视图">
              <button
                type="button"
                className={tab === 'git' ? 'sheet-segment active' : 'sheet-segment'}
                aria-pressed={tab === 'git'}
                onClick={() => setTab('git')}
              >
                Git 变更
              </button>
              <button
                type="button"
                className={tab === 'checkpoints' ? 'sheet-segment active' : 'sheet-segment'}
                aria-pressed={tab === 'checkpoints'}
                onClick={() => setTab('checkpoints')}
              >
                Turn 检查点
              </button>
            </div>
            {tab === 'git' ? (
              <button type="button" className="sheet-icon-button" disabled={loading || refreshing} onClick={() => void load({ silent: true })}>
                刷新
              </button>
            ) : null}
          </div>

          {tab === 'checkpoints' ? (
            sessionId ? (
              <TurnCheckpointsPanel
                hostId={hostId}
                workspaceId={workspaceId}
                sessionId={sessionId}
                {...(turns ? { turns } : {})}
                {...(onRewound ? { onRewound } : {})}
                onUndoCompleted={() => void refreshSilently()}
              />
            ) : (
              <div className="empty-state sheet-empty-inline">
                <div className="big">缺少会话</div>
                当前导航没有提供 sessionId，无法读取 Turn 检查点。
              </div>
            )
          ) : (
            <>
              {loadError ? (
                <div className="sheet-error" role="alert">
                  {status ? `刷新失败，以下仍是上次成功读取的状态：${loadError}` : loadError}
                  <div style={{ marginTop: 8 }}>
                    <button type="button" className="sheet-secondary sheet-action-button" onClick={() => void load()}>
                      重试
                    </button>
                  </div>
                </div>
              ) : null}
              {actionError ? <div className="sheet-error" role="alert">{actionError}</div> : null}
              {notice ? <div className="sheet-inline-success" role="status">{notice}</div> : null}
              {loading && !status ? (
                <div className="sheet-loading-placeholder" role="status">
                  <span className="sheet-loading-dot" aria-hidden="true" />
                  正在读取 Git 状态…
                </div>
              ) : null}

              {status ? (
                <>
                  <div className="git-meta-card">
                    <div className="git-meta-row">
                      <span className="git-branch mono">{detached ? 'detached HEAD' : currentBranch}</span>
                      {status.currentBranch.upstream ? <span className="sheet-muted">↔ {status.currentBranch.upstream}</span> : null}
                      {status.currentBranch.aheadCount > 0 ? <span className="sheet-muted">领先 {status.currentBranch.aheadCount}</span> : null}
                      {status.currentBranch.behindCount > 0 ? <span className="sheet-muted">落后 {status.currentBranch.behindCount}</span> : null}
                    </div>
                    <div className="git-meta-sub">
                      暂存 {countText(rows.staged.length)} · 未暂存 {countText(rows.unstaged.length)} · 未跟踪 {countText(rows.untracked.length)}
                    </div>
                    <label className="sheet-label" htmlFor="cloud-changes-branch">切换分支</label>
                    <select
                      id="cloud-changes-branch"
                      className="sheet-input"
                      value={currentBranch}
                      disabled={availableBranches.length === 0 || refreshing}
                      onChange={(event) => requestCheckout(event.target.value)}
                    >
                      {currentBranch ? null : <option value="">detached HEAD</option>}
                      {availableBranches.map((branch) => (
                        <option key={branch} value={branch}>{branch}</option>
                      ))}
                    </select>
                    {branchError ? <div className="sheet-hint-inline" role="status">分支列表读取失败：{branchError}</div> : null}
                  </div>

                  {confirmState ? (
                    <div className="sheet-confirm-box" role="alertdialog" aria-labelledby={confirmTitleId} aria-describedby={confirmTextId}>
                      <div className="sheet-confirm-title" id={confirmTitleId}>
                        {confirmState.kind === 'discard' ? '确认放弃修改?' : '确认切换分支?'}
                      </div>
                      <div className="sheet-confirm-text" id={confirmTextId}>{confirmDescription}</div>
                      <div className="sheet-confirm-actions">
                        <button type="button" className="sheet-secondary sheet-action-button" disabled={confirmBusy} onClick={() => setConfirmState(null)}>
                          取消
                        </button>
                        <button
                          type="button"
                          className={confirmState.kind === 'discard' ? 'sheet-danger-solid sheet-action-button' : 'sheet-primary sheet-action-button'}
                          disabled={confirmBusy}
                          onClick={() => void confirmDestructiveAction()}
                          ref={confirmButtonRef}
                        >
                          {confirmBusy ? '处理中…' : confirmState.kind === 'discard' ? '确认放弃' : '仍要切换'}
                        </button>
                      </div>
                    </div>
                  ) : null}

                  <div className="sheet-section-tight">
                    <div className="sheet-section-head">
                      <div className="sheet-section-title">提交</div>
                      <label className="git-wrap-toggle">
                        <input type="checkbox" checked={includeAllChanges} disabled={commitBusy !== 'idle'} onChange={(event) => setIncludeAllChanges(event.target.checked)} />
                        <span>包含未暂存/未跟踪</span>
                      </label>
                    </div>
                    <textarea
                      className="sheet-input sheet-textarea"
                      aria-label="提交信息"
                      placeholder="提交信息"
                      value={commitMessage}
                      disabled={commitBusy !== 'idle'}
                      onChange={(event) => setCommitMessage(event.target.value)}
                    />
                    {!includeAllChanges && rows.staged.length === 0 ? (
                      <div className="sheet-hint-inline">当前没有已暂存文件；勾选“包含未暂存/未跟踪”或先暂存文件后才能提交。</div>
                    ) : null}
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 9, marginTop: 9 }}>
                      <button
                        type="button"
                        className="sheet-secondary sheet-action-button"
                        disabled={
                          commitBusy !== 'idle'
                          || !commitMessage.trim()
                          || (includeAllChanges ? !dirty : rows.staged.length === 0)
                        }
                        onClick={() => void performCommit(false)}
                      >
                        {commitBusy === 'commit' ? '正在提交…' : '提交'}
                      </button>
                      <button
                        type="button"
                        className="sheet-primary sheet-action-button sheet-footer-primary"
                        disabled={
                          commitBusy !== 'idle'
                          || !commitMessage.trim()
                          || (includeAllChanges ? !dirty : rows.staged.length === 0)
                        }
                        onClick={() => void performCommit(true)}
                      >
                        {commitBusy === 'commit-push' ? '提交并推送中…' : '提交并推送'}
                      </button>
                    </div>
                  </div>

                  {!dirty ? (
                    <div className="empty-state sheet-empty-inline">
                      <div className="big">工作区干净</div>
                      当前没有暂存、未暂存或未跟踪变更。
                    </div>
                  ) : (
                    <>
                      {renderSection('已暂存', rows.staged)}
                      {renderSection('未暂存', rows.unstaged)}
                      {renderSection('未跟踪', rows.untracked, '放弃未跟踪文件会把它从磁盘永久删除；主机不会把它放进回收站。')}
                    </>
                  )}
                  {dirty ? (
                    <div className="sheet-section-head" style={{ marginTop: 12 }}>
                      <div className="sheet-muted">展开文件可查看 hunk 差异</div>
                      <label className="git-wrap-toggle">
                        <input type="checkbox" checked={wrapLines} onChange={(event) => setWrapLines(event.target.checked)} />
                        <span>自动换行</span>
                      </label>
                    </div>
                  ) : null}
                </>
              ) : null}
            </>
          )}
        </div>
      </section>
    </>
  );
}
