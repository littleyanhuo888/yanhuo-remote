import { useEffect, useMemo, useRef, useState } from 'react';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import type {
  GitDiffFileSummary,
  GitStatusKind,
  WorkspaceGitDiffResult,
  WorkspaceGitStatusEntry,
  WorkspaceGitStatusResult,
} from '../../lib/types';
import './sheets.css';

/**
 * Git Diff 弹层(Wave 3)。
 *
 * 受控契约:组件不直接发起 RPC;状态/ diff 数据、加载与错误都由调用方注入。
 * workspace.gitDiff 协议只有 staged boolean(无三态"全部"),因此 UI 提供
 * "未暂存/已暂存"两个范围;"全部变更"表示当前范围内不按单文件过滤。
 * Diff 一律按结构化文本行渲染,绝不把主机返回文本当作 HTML 注入。
 */

export type GitDiffScope = 'unstaged' | 'staged';

export interface GitDiffSheetProps {
  open: boolean;
  onClose: () => void;
  /** workspace.gitStatus 结果;非 Git 仓库是 isRepo=false 的成功结果。 */
  status: WorkspaceGitStatusResult | null;
  /** 当前 scope/path 对应的 workspace.gitDiff 结果。 */
  diff: WorkspaceGitDiffResult | null;
  /**
   * 可选:当前 scope 全范围 diff.files 摘要。单文件 diff 的 files[] 只含单文件,
   * 调用方若独立缓存了最近一次"全部变更"摘要可注入;缺省时组件内部做同样的
   * best-effort 缓存,保证文件列表增删行不因选择单文件而全部消失。
   */
  listFiles?: GitDiffFileSummary[];
  /** gitStatus 加载中。 */
  loading?: boolean;
  /** gitDiff 加载中。 */
  diffLoading?: boolean;
  /** 中文或 host 脱敏错误;加载失败后仍保留旧数据时也会显示在顶部。 */
  error?: string | null;
  /** 当前受控 diff 范围;必须和调用方请求参数 staged=(scope==='staged') 同步。 */
  scope: GitDiffScope;
  /** 用户切换未暂存/已暂存;调用方负责重新请求 status/diff。 */
  onScopeChange: (scope: GitDiffScope) => void;
  /** 刷新当前范围与当前选中文件。 */
  onRefresh: () => void;
  /** 选择单文件;path 为 undefined 表示当前范围的全部变更。 */
  onSelectFile: (path?: string) => void;
}

interface DiffListRow {
  path: string;
  previousPath?: string;
  status: GitStatusKind;
  indexStatus?: string;
  worktreeStatus?: string;
  staged: boolean;
  untracked: boolean;
  conflicted: boolean;
  additions?: number;
  deletions?: number;
  binary?: boolean;
}

const DIFF_LINE_PAGE = 1200;

const closeIcon = (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M18 6 6 18" />
    <path d="m6 6 12 12" />
  </svg>
);

const refreshIcon = (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M21 12a9 9 0 0 1-15.5 6.2" />
    <path d="M3 12a9 9 0 0 1 15.5-6.2" />
    <path d="M18.5 2v4h-4" />
    <path d="M5.5 22v-4h4" />
  </svg>
);

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return '—';
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function statusLabel(status: GitStatusKind): string {
  switch (status) {
    case 'added':
      return '新增';
    case 'modified':
      return '修改';
    case 'deleted':
      return '删除';
    case 'renamed':
      return '重命名';
    case 'copied':
      return '复制';
    case 'untracked':
      return '未跟踪';
    case 'conflicted':
      return '冲突';
    case 'typechange':
      return '类型变更';
    default:
      return '未知';
  }
}

function normalizedXYChar(value: string | undefined): string {
  const char = (value ?? '.').charAt(0);
  return char || '.';
}

function entryHasStagedChange(entry: WorkspaceGitStatusEntry): boolean {
  if (entry.conflicted) {
    return true;
  }
  if (entry.untracked) {
    return false;
  }
  if (entry.indexStatus !== undefined || entry.worktreeStatus !== undefined) {
    const x = normalizedXYChar(entry.indexStatus);
    return x !== '.' && x !== ' ' && x !== '?';
  }
  return entry.staged;
}

function entryHasWorktreeChange(entry: WorkspaceGitStatusEntry): boolean {
  if (entry.conflicted || entry.untracked) {
    return true;
  }
  if (entry.indexStatus !== undefined || entry.worktreeStatus !== undefined) {
    const y = normalizedXYChar(entry.worktreeStatus);
    return y !== '.' && y !== ' ' && y !== '?';
  }
  // 兼容只填 staged boolean 的早期 host:非暂存条目按工作区变更处理。
  return !entry.staged;
}

function diffLineClass(line: string): string {
  if (line.startsWith('diff --git ')) {
    return 'git-diff-line file';
  }
  if (line.startsWith('@@')) {
    return 'git-diff-line hunk';
  }
  if (line.startsWith('+++') || line.startsWith('---')) {
    return 'git-diff-line file-meta';
  }
  if (line.startsWith('+')) {
    return 'git-diff-line add';
  }
  if (line.startsWith('-')) {
    return 'git-diff-line del';
  }
  if (
    line.startsWith('index ')
    || line.startsWith('new file mode ')
    || line.startsWith('deleted file mode ')
    || line.startsWith('old mode ')
    || line.startsWith('new mode ')
    || line.startsWith('similarity index ')
    || line.startsWith('rename from ')
    || line.startsWith('rename to ')
    || line.startsWith('copy from ')
    || line.startsWith('copy to ')
    || line.startsWith('Binary files ')
    || line.startsWith('GIT binary patch')
    || line.startsWith('\\ No newline at end of file')
  ) {
    return 'git-diff-line meta';
  }
  return 'git-diff-line context';
}

function splitDiffLines(text: string): string[] {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

function summaryForPath(files: GitDiffFileSummary[], path: string): GitDiffFileSummary | undefined {
  return files.find((file) => file.newPath === path || file.oldPath === path);
}

function buildRows(
  status: WorkspaceGitStatusResult | null,
  scope: GitDiffScope,
  files: GitDiffFileSummary[],
): DiffListRow[] {
  const rows: DiffListRow[] = [];
  const entries = status?.entries ?? [];
  for (const entry of entries) {
    const inScope = scope === 'staged' ? entryHasStagedChange(entry) : entryHasWorktreeChange(entry);
    if (!inScope) {
      continue;
    }
    const summary = summaryForPath(files, entry.path) ?? (entry.previousPath ? summaryForPath(files, entry.previousPath) : undefined);
    rows.push({
      path: entry.path,
      previousPath: entry.previousPath,
      status: entry.status,
      indexStatus: entry.indexStatus,
      worktreeStatus: entry.worktreeStatus,
      staged: entry.staged,
      untracked: entry.untracked,
      conflicted: entry.conflicted,
      additions: summary?.additions,
      deletions: summary?.deletions,
      binary: summary?.binary,
    });
  }
  if (rows.length > 0 || status) {
    return rows;
  }
  // status 尚未返回时,仍可利用 diff.files 给出带增删行的列表;一旦
  // status 已成功返回空数组,它代表真实 clean,不能被旧 diff.files 覆盖。
  return files.map((file) => ({
    path: file.newPath,
    previousPath: file.oldPath,
    status: file.status,
    staged: scope === 'staged',
    untracked: file.status === 'untracked',
    conflicted: file.status === 'conflicted',
    additions: file.additions,
    deletions: file.deletions,
    binary: file.binary,
  }));
}

function summaryCacheKey(diff: WorkspaceGitDiffResult): string {
  return `${diff.staged ? 'staged' : 'unstaged'}|${diff.root ?? ''}|${diff.cwd}`;
}

function formatAheadBehind(status: WorkspaceGitStatusResult): string {
  const parts: string[] = [];
  if (status.ahead > 0) {
    parts.push(`领先 ${status.ahead}`);
  }
  if (status.behind > 0) {
    parts.push(`落后 ${status.behind}`);
  }
  if (parts.length > 0) {
    return parts.join(' · ');
  }
  return status.upstream ? '与上游同步' : '';
}

export function GitDiffSheet({
  open,
  onClose,
  status,
  diff,
  listFiles,
  loading = false,
  diffLoading = false,
  error,
  scope,
  onScopeChange,
  onRefresh,
  onSelectFile,
}: GitDiffSheetProps) {
  const [wrapLines, setWrapLines] = useState(true);
  const [visibleLineCount, setVisibleLineCount] = useState(DIFF_LINE_PAGE);
  const [pendingSelection, setPendingSelection] = useState<{ path?: string } | null>(null);
  const listSummaryCacheRef = useRef(new Map<string, GitDiffFileSummary[]>());
  const focusTrap = useFocusTrap<HTMLElement>({ active: open, onClose });

  useEffect(() => {
    if (open) {
      setVisibleLineCount(DIFF_LINE_PAGE);
    } else {
      // 关闭期间工作区可能已被其他客户端/终端修改;重新打开必须以新一轮
      // 全部变更结果重建列表统计缓存,而不能沿用上次会话的增删行。
      listSummaryCacheRef.current.clear();
    }
  }, [open]);

  useEffect(() => {
    setVisibleLineCount(DIFF_LINE_PAGE);
  }, [diff?.diff, diff?.path, scope]);

  /* diff.path 只能在 RPC 返回后反映选择;点击后先保留一个乐观选中态,
   * 避免加载期间列表高亮跳回"全部变更"。返回路径一致后释放该态。 */
  useEffect(() => {
    if (pendingSelection && diff?.path === pendingSelection.path) {
      setPendingSelection(null);
    }
  }, [diff?.path, pendingSelection]);

  useEffect(() => {
    setPendingSelection(null);
  }, [scope, open]);

  /* 单文件 diff 的 files[] 只含该文件;文件列表仍需要全范围增删行。
   * 因此缓存最近一次"全部变更"结果的 files,选择单文件后继续用它补全列表。 */
  useEffect(() => {
    if (!open || !diff || diff.path) {
      return;
    }
    listSummaryCacheRef.current.set(summaryCacheKey(diff), diff.files ?? []);
  }, [open, diff]);

  const rows = useMemo(() => {
    let files = listFiles ?? diff?.files ?? [];
    if (!listFiles && diff?.path) {
      files = listSummaryCacheRef.current.get(summaryCacheKey(diff)) ?? files;
    }
    return buildRows(status, scope, files);
  }, [status, diff, listFiles, scope]);
  const diffLines = useMemo(() => splitDiffLines(diff?.diff ?? ''), [diff?.diff]);
  const visibleLines = useMemo(() => diffLines.slice(0, visibleLineCount), [diffLines, visibleLineCount]);
  const hiddenLineCount = Math.max(0, diffLines.length - visibleLines.length);
  const selectedPath = pendingSelection ? pendingSelection.path : diff?.path;
  const anyLoading = loading || diffLoading;
  const scopeLabel = scope === 'staged' ? '已暂存' : '未暂存';
  const showInitialLoading = (loading || diffLoading) && !status && !diff && !error;
  const showNonRepo = Boolean(status && !status.isRepo);
  const hasDiffText = diffLines.length > 0;
  const selectedRow = selectedPath ? rows.find((row) => row.path === selectedPath || row.previousPath === selectedPath) : undefined;

  function handleSelectPath(path?: string): void {
    setPendingSelection({ path });
    onSelectFile(path);
  }

  if (!open) {
    return null;
  }

  return (
    <>
      <div className="sheet-backdrop" onClick={onClose} aria-hidden="true" />
      <section
        className="sheet-root sheet-root-wide"
        role="dialog"
        aria-modal="true"
        aria-label="Git 变更与 Diff"
        ref={focusTrap.ref}
        tabIndex={-1}
      >
        {anyLoading ? <div className="sheet-busy" role="progressbar" aria-label="加载中" /> : null}
        <div className="sheet-grab" aria-hidden="true" />
        <div className="sheet-head">
          <div className="sheet-title">Git 变更</div>
          <button type="button" className="sheet-close" onClick={onClose} aria-label="关闭" title="关闭">
            {closeIcon}
          </button>
        </div>
        <div className="sheet-body">
          <div className="sheet-toolbar">
            <div className="sheet-segmented" role="group" aria-label="Diff 范围">
              <button
                type="button"
                className={scope === 'unstaged' ? 'sheet-segment active' : 'sheet-segment'}
                aria-pressed={scope === 'unstaged'}
                onClick={() => onScopeChange('unstaged')}
              >
                未暂存
              </button>
              <button
                type="button"
                className={scope === 'staged' ? 'sheet-segment active' : 'sheet-segment'}
                aria-pressed={scope === 'staged'}
                onClick={() => onScopeChange('staged')}
              >
                已暂存
              </button>
            </div>
            <button type="button" className="sheet-icon-button" onClick={onRefresh} disabled={anyLoading} aria-label="刷新 Git 状态与 Diff" title="刷新">
              <span className={anyLoading ? 'sheet-spinning' : undefined} aria-hidden="true">{refreshIcon}</span>
              <span>刷新</span>
            </button>
          </div>

          {error ? <div className="sheet-error" role="alert">{error}</div> : null}
          {showInitialLoading ? (
            <div className="sheet-loading-placeholder">
              <span className="sheet-loading-dot" aria-hidden="true" />
              正在读取 Git 状态…
            </div>
          ) : null}

          {showNonRepo ? (
            <div className="empty-state sheet-empty-inline">
              <div className="big">不是 Git 仓库</div>
              当前工作目录不是 Git 仓库,无法查看变更 Diff。
              {status?.cwd ? <div className="sheet-empty-path mono">{status.cwd}</div> : null}
            </div>
          ) : null}

          {!showNonRepo && (status || diff) ? (
            <>
              <div className="git-meta-card">
                <div className="git-meta-row">
                  <span className="git-branch mono">{status?.detached ? 'detached HEAD' : (status?.branch || '未知分支')}</span>
                  {status?.upstream ? <span className="sheet-muted">↔ {status.upstream}</span> : null}
                  {status && formatAheadBehind(status) ? <span className="sheet-muted">{formatAheadBehind(status)}</span> : null}
                </div>
                {status?.head ? (
                  <div className="git-meta-sub mono" title={status.head.hash}>
                    {status.head.shortHash} · {status.head.subject}
                  </div>
                ) : null}
                {status?.isRepo ? (
                  <div className="git-meta-sub">
                    暂存 {status.stagedCount.toLocaleString('zh-CN')} · 工作区 {status.modifiedCount.toLocaleString('zh-CN')} · 未跟踪 {status.untrackedCount.toLocaleString('zh-CN')} · 冲突 {status.conflictedCount.toLocaleString('zh-CN')}
                  </div>
                ) : null}
                {status?.truncated ? <div className="sheet-hint-inline">状态条目过多,列表已按主机上限截断;上方计数仍是全仓库统计。</div> : null}
              </div>

              <div className="sheet-section-tight">
                <div className="sheet-section-head">
                  <div className="sheet-section-title">文件变更 · {scopeLabel}</div>
                  <div className="sheet-muted">已显示 {rows.length.toLocaleString('zh-CN')} 个文件</div>
                </div>
                {rows.length === 0 ? (
                  <div className="empty-state sheet-empty-inline">
                    <div className="big">工作区干净</div>
                    {status?.clean === false ? '当前范围内没有可显示的变更。' : '工作区干净,没有变更。'}
                  </div>
                ) : (
                  <div className="git-file-list" aria-label="文件变更列表">
                    <button
                      type="button"
                      className={`git-file-row git-file-all${selectedPath ? '' : ' selected'}`}
                      aria-pressed={!selectedPath}
                      onClick={() => handleSelectPath(undefined)}
                    >
                      <span className="git-file-main">
                        <span className="git-file-path">全部变更</span>
                        <span className="git-file-sub">查看当前{scopeLabel}范围的合并 Diff</span>
                      </span>
                      <span className="git-file-stats">总计</span>
                    </button>
                    {rows.map((row) => {
                      const selected = selectedPath === row.path || (row.previousPath !== undefined && selectedPath === row.previousPath);
                      const xy = row.indexStatus !== undefined || row.worktreeStatus !== undefined
                        ? `${normalizedXYChar(row.indexStatus)}${normalizedXYChar(row.worktreeStatus)}`
                        : '';
                      return (
                        <button
                          type="button"
                          key={`${row.path}:${row.previousPath ?? ''}`}
                          className={`git-file-row${selected ? ' selected' : ''}`}
                          aria-pressed={selected}
                          onClick={() => handleSelectPath(row.path)}
                        >
                          <span className={`git-status-badge ${row.status}`}>{statusLabel(row.status)}</span>
                          <span className="git-file-main">
                            <span className="git-file-path mono" title={row.path}>{row.path}</span>
                            {row.previousPath ? <span className="git-file-sub mono">← {row.previousPath}</span> : null}
                          </span>
                          <span className="git-file-stats mono">
                            {row.binary ? (
                              <span className="git-file-binary">二进制</span>
                            ) : row.additions !== undefined || row.deletions !== undefined ? (
                              <>
                                <span className="git-add">+{row.additions ?? 0}</span>
                                <span className="git-del">−{row.deletions ?? 0}</span>
                              </>
                            ) : (
                              <span>{xy || '—'}</span>
                            )}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
                {rows.some((row) => row.untracked) && scope === 'unstaged' ? (
                  <div className="sheet-faint-note git-untracked-note">未跟踪文件会出现在列表中;Git unified diff 不包含其正文,选中后可能显示为空。</div>
                ) : null}
              </div>

              <div className="sheet-section">
                <div className="sheet-section-head">
                  <div className="sheet-section-title">
                    Diff{selectedPath ? ` · ${selectedPath}` : ' · 全部变更'}
                  </div>
                  <label className="git-wrap-toggle">
                    <input type="checkbox" checked={wrapLines} onChange={(event) => setWrapLines(event.target.checked)} />
                    <span>自动换行</span>
                  </label>
                </div>

                {diff?.truncated ? (
                  <div className="sheet-hint-inline" role="status">
                    Diff 过大,主机已截断:完整文本约 {formatBytes(diff.diffBytes)},当前仅显示安全前缀。
                  </div>
                ) : null}
                {selectedRow?.untracked ? (
                  <div className="sheet-hint-inline">未跟踪文件没有 unified diff;加入索引后才能查看逐行差异。</div>
                ) : null}
                {diffLoading ? (
                  <div className="sheet-loading-placeholder sheet-loading-inline">
                    <span className="sheet-loading-dot" aria-hidden="true" />
                    正在读取 Diff…
                  </div>
                ) : null}

                {!diffLoading && !hasDiffText ? (
                  <div className="empty-state sheet-empty-inline">
                    <div className="big">暂无差异</div>
                    {selectedPath ? '该文件在当前范围内没有可显示的文本差异。' : `当前${scopeLabel}范围没有可显示的文本差异。`}
                  </div>
                ) : null}

                {hasDiffText ? (
                  <>
                    <div className={`git-diff-view${wrapLines ? ' wrap' : ' nowrap'}`} aria-label="逐行差异" role="region" tabIndex={0}>
                      {visibleLines.map((line, index) => (
                        <div className={diffLineClass(line)} key={`${index}:${line.slice(0, 24)}`}>
                          {line || ' '}
                        </div>
                      ))}
                    </div>
                    {hiddenLineCount > 0 ? (
                      <div className="git-diff-more">
                        <span className="sheet-muted">为保持手机端流畅,当前先渲染前 {visibleLines.length.toLocaleString('zh-CN')} 行,还有 {hiddenLineCount.toLocaleString('zh-CN')} 行。</span>
                        <button type="button" className="sheet-secondary sheet-action-button" onClick={() => setVisibleLineCount((count) => count + DIFF_LINE_PAGE)}>
                          继续显示 {Math.min(DIFF_LINE_PAGE, hiddenLineCount).toLocaleString('zh-CN')} 行
                        </button>
                      </div>
                    ) : null}
                  </>
                ) : null}
              </div>
            </>
          ) : null}

          {!showInitialLoading && !showNonRepo && !status && !diff && !error ? (
            <div className="empty-state sheet-empty-inline">
              <div className="big">暂无数据</div>
              尚未加载 Git 数据,请点击刷新。
            </div>
          ) : null}
        </div>
      </section>
    </>
  );
}

export default GitDiffSheet;
