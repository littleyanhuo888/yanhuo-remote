import { useEffect, useMemo, useRef, useState } from 'react';
import { useFocusTrap } from '../hooks/useFocusTrap';
import {
  fetchWorkspaceRoot,
  getWorkspaceFileMetadata,
  listWorkspaceDirectory,
  readWorkspaceFile,
  searchWorkspaceContent,
  searchWorkspaceFiles,
  type FsContentMatch,
  type FsEntry,
  type FsSearchMatch,
} from '../lib/files/client';
import {
  decodeBase64Bytes,
  decodeTextFileBytes,
  FILE_VIEWER_MAX_BYTES,
  formatByteCount,
} from '../lib/files/content';
import {
  childPathFromSegments,
  normalizeAbsolutePath,
  parentHostPath,
  pathReferenceFor,
  relativeHostPath,
  workspaceRelativeSegments,
} from '../lib/files/paths';
import '../components/sheets/sheets.css';

export interface CloudFileReferenceContext {
  absolutePath: string;
  relativePath: string | null;
  line?: number;
}

export interface CloudFilesSheetProps {
  hostId: string;
  workspaceId: string;
  /**
   * Host-local absolute worktree path. When omitted the sheet queries
   * `workspace.get` itself; passing `CloudWorkspace.worktreePath` avoids that lookup.
   */
  rootPath?: string | null;
  open: boolean;
  onClose: () => void;
  /** Optional file or directory to reveal when the sheet first opens. */
  initialPath?: string | null;
  /** Optional 1-based line when initialPath is a file. */
  initialLine?: number;
  /**
   * Composer integration. The first argument is the `@repo/path` reference;
   * the context carries the absolute host path and optional viewer line.
   */
  onInsertPathReference?: (
    reference: string,
    context: CloudFileReferenceContext,
  ) => void | Promise<void>;
}

type RootState =
  | { status: 'loading' }
  | { status: 'ready'; path: string }
  | { status: 'error'; error: string };

type DirectoryState =
  | { status: 'loading' }
  | { status: 'loaded'; entries: FsEntry[] }
  | { status: 'error'; error: string };

type ViewerState =
  | { status: 'loading'; path: string }
  | { status: 'error'; path: string; error: string }
  | {
      status: 'loaded';
      path: string;
      text: string;
      encoding: 'utf-8' | 'utf-16le' | 'utf-16be';
      byteLength: number;
      exceededLimit: boolean;
      revision: string;
    }
  | { status: 'unreadable'; path: string; reason: 'binary' | 'invalid-utf8'; byteLength: number; exceededLimit: boolean };

type SearchMode = 'files' | 'content';

type SearchState =
  | { status: 'idle'; mode: SearchMode }
  | { status: 'loading'; mode: SearchMode; query: string }
  | { status: 'error'; mode: SearchMode; query: string; error: string }
  | { status: 'loaded'; mode: 'files'; query: string; matches: FsSearchMatch[] }
  | { status: 'loaded'; mode: 'content'; query: string; matches: FsContentMatch[] };

const DIRECTORY_RENDER_PAGE = 100;
const FILE_LINE_RENDER_PAGE = 400;
const SEARCH_LIMIT = 50;
const SEARCH_DEBOUNCE_MS = 350;

const closeIcon = (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M18 6 6 18" />
    <path d="m6 6 12 12" />
  </svg>
);

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error || '未知错误');
}

function entryKindLabel(kind: FsEntry['kind']): string {
  switch (kind) {
    case 'directory':
      return '文件夹';
    case 'file':
      return '文件';
    case 'symlink':
      return '链接';
    default:
      return '其他';
  }
}

function splitDisplayLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split(/\r\n|\r|\n/);
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function NumberedFileView({
  text,
  targetLine,
  wrapLines,
}: {
  text: string;
  targetLine?: number;
  wrapLines: boolean;
}) {
  const lines = useMemo(() => splitDisplayLines(text), [text]);
  const [renderLimit, setRenderLimit] = useState(() => (
    targetLine ? Math.max(FILE_LINE_RENDER_PAGE, targetLine + 40) : FILE_LINE_RENDER_PAGE
  ));
  const containerRef = useRef<HTMLDivElement | null>(null);
  const visibleCount = Math.min(renderLimit, lines.length);
  const hiddenCount = Math.max(0, lines.length - visibleCount);

  useEffect(() => {
    if (!targetLine) return;
    const row = containerRef.current?.querySelector(`[data-line-number="${targetLine}"]`);
    if (row && typeof (row as HTMLElement).scrollIntoView === 'function') {
      (row as HTMLElement).scrollIntoView({ block: 'center' });
    }
  }, [targetLine, text]);

  if (lines.length === 0) {
    return (
      <div className="empty-state sheet-empty-inline">
        <div className="big">空文件</div>
        文件当前没有文本内容。
      </div>
    );
  }

  return (
    <>
      {targetLine && targetLine > lines.length ? (
        <div className="sheet-hint-inline" role="status">
          搜索结果指向第 {targetLine} 行，但当前文件只有 {lines.length} 行；文件可能已在主机上改变。
        </div>
      ) : null}
      <div className={`git-diff-view${wrapLines ? ' wrap' : ' nowrap'}`} role="region" aria-label="文件内容" tabIndex={0} ref={containerRef}>
        {lines.slice(0, visibleCount).map((line, index) => {
          const lineNumber = index + 1;
          const highlighted = targetLine === lineNumber;
          return (
            <div
              className="git-diff-line context"
              data-line-number={lineNumber}
              aria-current={highlighted ? 'true' : undefined}
              key={lineNumber}
              style={{
                display: 'grid',
                gridTemplateColumns: '3.4em minmax(0, 1fr)',
                columnGap: 8,
                paddingRight: 8,
                ...(highlighted ? { background: 'color-mix(in srgb, var(--blue) 16%, transparent)', color: 'var(--fg)' } : {}),
              }}
            >
              <span style={{ color: 'var(--faint)', textAlign: 'right', userSelect: 'none' }}>{lineNumber}</span>
              <code style={{ minWidth: 0 }}>{line || ' '}</code>
            </div>
          );
        })}
      </div>
      {hiddenCount > 0 ? (
        <div className="git-diff-more">
          <span className="sheet-muted">
            已读取范围内共有 {lines.length.toLocaleString('zh-CN')} 行；为保持手机端流畅，还有 {hiddenCount.toLocaleString('zh-CN')} 行未渲染。
          </span>
          <button type="button" className="sheet-secondary sheet-action-button" onClick={() => setRenderLimit((count) => count + FILE_LINE_RENDER_PAGE)}>
            继续显示
          </button>
        </div>
      ) : null}
    </>
  );
}

export function CloudFilesSheet({
  hostId,
  workspaceId,
  rootPath,
  open,
  onClose,
  initialPath,
  initialLine,
  onInsertPathReference,
}: CloudFilesSheetProps) {
  const [rootState, setRootState] = useState<RootState>({ status: 'loading' });
  const [directories, setDirectories] = useState<Record<string, DirectoryState>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, true>>({});
  const [visibleCounts, setVisibleCounts] = useState<Record<string, number>>({});
  const [crumbPath, setCrumbPath] = useState('');
  const [selectedFile, setSelectedFile] = useState<{ path: string; line?: number } | null>(null);
  const [viewer, setViewer] = useState<ViewerState | null>(null);
  const [viewerReloadToken, setViewerReloadToken] = useState(0);
  const [wrapLines, setWrapLines] = useState(true);
  const [searchMode, setSearchMode] = useState<SearchMode>('files');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchState, setSearchState] = useState<SearchState>({ status: 'idle', mode: 'files' });
  const [searchReloadToken, setSearchReloadToken] = useState(0);
  const [insertFeedback, setInsertFeedback] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const rootRef = useRef<HTMLElement | null>(null);
  const nextDirectoryGenerationRef = useRef(0);
  const directoryGenerationsRef = useRef<Record<string, number>>({});
  const viewerGenerationRef = useRef(0);
  const searchGenerationRef = useRef(0);
  const identityEpochRef = useRef(0);
  const initialRevealRef = useRef<string | null>(null);

  const focusTrap = useFocusTrap<HTMLElement>({
    active: open,
    containerRef: rootRef,
    initialFocus: () => rootRef.current,
    onClose,
  });

  const root = rootState.status === 'ready' ? rootState.path : '';

  useEffect(() => {
    return () => {
      directoryGenerationsRef.current = {};
      viewerGenerationRef.current += 1;
      searchGenerationRef.current += 1;
      identityEpochRef.current += 1;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    identityEpochRef.current += 1;
    const explicitRoot = normalizeAbsolutePath(rootPath ?? '');
    setDirectories({});
    setExpandedDirs({});
    setVisibleCounts({});
    setSelectedFile(null);
    setViewer(null);
    setCrumbPath('');
    setInsertFeedback(null);
    directoryGenerationsRef.current = {};
    initialRevealRef.current = null;

    if (!open) {
      setRootState({ status: 'loading' });
      return () => {
        cancelled = true;
      };
    }

    if (explicitRoot) {
      setRootState({ status: 'ready', path: explicitRoot });
      setCrumbPath(explicitRoot);
      return () => {
        cancelled = true;
      };
    }

    setRootState({ status: 'loading' });
    fetchWorkspaceRoot(hostId, workspaceId)
      .then((worktreePath) => {
        if (cancelled) return;
        const normalized = normalizeAbsolutePath(worktreePath ?? '');
        if (!normalized) {
          setRootState({ status: 'error', error: '主机没有返回该工作区的根目录。' });
          return;
        }
        setRootState({ status: 'ready', path: normalized });
        setCrumbPath(normalized);
      })
      .catch((error: unknown) => {
        if (!cancelled) setRootState({ status: 'error', error: errorMessage(error) });
      });
    return () => {
      cancelled = true;
    };
  }, [open, hostId, workspaceId, rootPath]);

  async function loadDirectory(path: string, force = false): Promise<void> {
    const normalized = normalizeAbsolutePath(path);
    if (!normalized) return;
    const existing = directories[normalized];
    if (!force && existing && existing.status !== 'error') return;
    const generation = ++nextDirectoryGenerationRef.current;
    directoryGenerationsRef.current[normalized] = generation;
    setDirectories((current) => ({ ...current, [normalized]: { status: 'loading' } }));
    try {
      const entries = await listWorkspaceDirectory(hostId, { workspaceId, absolutePath: normalized });
      if (directoryGenerationsRef.current[normalized] !== generation) return;
      setDirectories((current) => ({ ...current, [normalized]: { status: 'loaded', entries } }));
    } catch (error) {
      if (directoryGenerationsRef.current[normalized] !== generation) return;
      setDirectories((current) => ({ ...current, [normalized]: { status: 'error', error: errorMessage(error) } }));
    }
  }

  useEffect(() => {
    if (!open || rootState.status !== 'ready') return;
    void loadDirectory(rootState.path);
    // loadDirectory intentionally reads the directory cache from the current render;
    // the cache guard makes repeat executions harmless, and host/workspace changes
    // create a fresh rootState/closure pair.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, rootState]);

  function revealDirectory(path: string): void {
    if (!root) return;
    const normalized = normalizeAbsolutePath(path);
    if (!normalized) return;
    setCrumbPath(normalized);
    const segments = workspaceRelativeSegments(normalized, root);
    if (relativeHostPath(normalized, root) === null) {
      void loadDirectory(normalized);
      return;
    }
    const additions: Record<string, true> = {};
    for (let depth = 1; depth <= segments.length; depth += 1) {
      const current = childPathFromSegments(root, segments, depth);
      additions[current] = true;
      void loadDirectory(current);
    }
    setExpandedDirs((current) => ({ ...current, ...additions }));
  }

  function openFile(path: string, line?: number): void {
    const normalized = normalizeAbsolutePath(path);
    if (!normalized) return;
    const parent = parentHostPath(normalized);
    if (parent && root && relativeHostPath(parent, root) !== null) {
      revealDirectory(parent);
    }
    setInsertFeedback(null);
    setSelectedFile({ path: normalized, ...(line ? { line } : {}) });
  }

  useEffect(() => {
    if (!open || rootState.status !== 'ready' || !initialPath || initialRevealRef.current === initialPath) return;
    initialRevealRef.current = initialPath;
    const normalized = normalizeAbsolutePath(initialPath);
    if (!normalized) return;
    let cancelled = false;
    if (initialLine) {
      openFile(normalized, initialLine);
    } else {
      getWorkspaceFileMetadata(hostId, { workspaceId, absolutePath: normalized })
        .then((metadata) => {
          if (cancelled) return;
          if (metadata?.kind === 'directory') revealDirectory(normalized);
          else openFile(normalized);
        })
        .catch(() => {
          // Metadata is only a kind probe. Let listDirectory/readFile surface
          // the authoritative filesystem error for the path itself.
          if (!cancelled) revealDirectory(normalized);
        });
    }
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, rootState, initialPath, initialLine, hostId, workspaceId]);

  useEffect(() => {
    if (!open || !selectedFile) return;
    const path = selectedFile.path;
    let cancelled = false;
    const generation = ++viewerGenerationRef.current;
    setViewer({ status: 'loading', path });
    readWorkspaceFile(hostId, {
      workspaceId,
      absolutePath: path,
      maxBytes: FILE_VIEWER_MAX_BYTES,
    })
      .then((result) => {
        if (cancelled || viewerGenerationRef.current !== generation) return;
        try {
          if (result.kind === 'bytes') {
            const bytes = decodeBase64Bytes(result.content);
            const decoded = decodeTextFileBytes(bytes, { truncated: result.exceededLimit });
            if (!decoded.ok) {
              setViewer({
                status: 'unreadable',
                path,
                reason: decoded.reason,
                byteLength: result.byteLength,
                exceededLimit: result.exceededLimit,
              });
              return;
            }
            setViewer({
              status: 'loaded',
              path,
              text: decoded.text,
              encoding: decoded.encoding,
              byteLength: result.byteLength,
              exceededLimit: result.exceededLimit,
              revision: result.revision,
            });
            return;
          }

          // Compatibility fallback for a host/proxy that already decoded text.
          // New hosts omit `encoding` here and therefore return base64 bytes.
          if (result.content.includes('\0')) {
            setViewer({
              status: 'unreadable',
              path,
              reason: 'binary',
              byteLength: result.byteLength,
              exceededLimit: result.exceededLimit,
            });
            return;
          }
          setViewer({
            status: 'loaded',
            path,
            text: result.content,
            encoding: 'utf-8',
            byteLength: result.byteLength,
            exceededLimit: result.exceededLimit,
            revision: result.revision,
          });
        } catch (error) {
          setViewer({ status: 'error', path, error: errorMessage(error) });
        }
      })
      .catch((error: unknown) => {
        if (!cancelled && viewerGenerationRef.current === generation) {
          setViewer({ status: 'error', path, error: errorMessage(error) });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open, hostId, workspaceId, selectedFile?.path, viewerReloadToken]);

  useEffect(() => {
    const generation = ++searchGenerationRef.current;
    if (!open) return;
    const query = searchQuery.trim();
    if (!query) {
      setSearchState({ status: 'idle', mode: searchMode });
      return;
    }
    setSearchState({ status: 'loading', mode: searchMode, query });
    const timer = window.setTimeout(() => {
      const request = searchMode === 'files'
        ? searchWorkspaceFiles(hostId, { workspaceId, query, limit: SEARCH_LIMIT, includeHidden: false })
        : searchWorkspaceContent(hostId, { workspaceId, query, limit: SEARCH_LIMIT, includeHidden: false });
      request
        .then((matches) => {
          if (searchGenerationRef.current !== generation) return;
          if (searchMode === 'files') {
            setSearchState({ status: 'loaded', mode: 'files', query, matches: matches as FsSearchMatch[] });
          } else {
            setSearchState({ status: 'loaded', mode: 'content', query, matches: matches as FsContentMatch[] });
          }
        })
        .catch((error: unknown) => {
          if (searchGenerationRef.current === generation) {
            setSearchState({ status: 'error', mode: searchMode, query, error: errorMessage(error) });
          }
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [open, hostId, workspaceId, searchQuery, searchMode, searchReloadToken]);

  async function insertReference(path: string, line?: number): Promise<void> {
    if (!root) return;
    const epoch = identityEpochRef.current;
    const reference = pathReferenceFor(path, root);
    const relativePath = relativeHostPath(path, root);
    if (!onInsertPathReference) {
      setInsertFeedback({ kind: 'error', text: '路径引用回调尚未由应用接线，无法插入到输入框。' });
      return;
    }
    try {
      await onInsertPathReference(reference, {
        absolutePath: path,
        relativePath,
        ...(line ? { line } : {}),
      });
      if (epoch === identityEpochRef.current) {
        setInsertFeedback({ kind: 'success', text: `已插入 ${reference}` });
      }
    } catch (error) {
      if (epoch === identityEpochRef.current) {
        setInsertFeedback({ kind: 'error', text: `插入路径引用失败：${errorMessage(error)}` });
      }
    }
  }

  function refreshTree(): void {
    if (!root) return;
    void loadDirectory(root, true);
    for (const path of Object.keys(expandedDirs)) {
      void loadDirectory(path, true);
    }
  }

  function handleCrumbClick(path: string): void {
    setSelectedFile(null);
    revealDirectory(path);
  }

  function renderBreadcrumbs() {
    if (!root || !crumbPath) return null;
    const segments = workspaceRelativeSegments(crumbPath, root);
    return (
      <nav aria-label="文件位置" style={{ display: 'flex', alignItems: 'center', gap: 4, overflowX: 'auto', padding: '2px 0 8px', flex: '0 0 auto' }}>
        <button
          type="button"
          className="sheet-icon-button"
          style={{ minHeight: 34, padding: '5px 9px' }}
          aria-current={segments.length === 0 ? 'page' : undefined}
          onClick={() => handleCrumbClick(root)}
        >
          工作区
        </button>
        {segments.map((segment, index) => {
          const depth = index + 1;
          const path = childPathFromSegments(root, segments, depth);
          const last = index === segments.length - 1;
          return (
            <span key={`${path}-${depth}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flex: '0 0 auto' }}>
              <span aria-hidden="true" style={{ color: 'var(--faint)' }}>/</span>
              <button
                type="button"
                className="sheet-icon-button"
                style={{ minHeight: 34, padding: '5px 9px', maxWidth: 150, overflow: 'hidden', textOverflow: 'ellipsis' }}
                aria-current={last ? 'page' : undefined}
                title={segment}
                onClick={() => handleCrumbClick(path)}
              >
                {segment}
              </button>
            </span>
          );
        })}
      </nav>
    );
  }

  function renderDirectoryChildren(directoryPath: string, depth: number) {
    const state = directories[directoryPath];
    if (!state || state.status === 'loading') {
      return (
        <div className="sheet-loading-placeholder sheet-loading-inline" role="status" style={{ paddingLeft: 12 + depth * 14 }}>
          <span className="sheet-loading-dot" aria-hidden="true" />
          正在读取文件夹…
        </div>
      );
    }
    if (state.status === 'error') {
      return (
        <div style={{ padding: '8px 0 10px', paddingLeft: 12 + depth * 14 }}>
          <div className="sheet-error" role="alert">{state.error}</div>
          <button type="button" className="sheet-secondary sheet-action-button" onClick={() => void loadDirectory(directoryPath, true)}>
            重试
          </button>
        </div>
      );
    }
    if (state.entries.length === 0) {
      return (
        <div className="sheet-faint-note" style={{ padding: '7px 0 9px', paddingLeft: 12 + depth * 14 }}>
          空文件夹
        </div>
      );
    }
    const visibleCount = visibleCounts[directoryPath] ?? DIRECTORY_RENDER_PAGE;
    const visible = state.entries.slice(0, visibleCount);
    const hidden = state.entries.length - visible.length;
    return (
      <>
        {visible.map((entry) => renderEntry(entry, depth))}
        {hidden > 0 ? (
          <div style={{ padding: '7px 0 9px', paddingLeft: 12 + depth * 14 }}>
            <button
              type="button"
              className="sheet-secondary sheet-action-button"
              onClick={() => setVisibleCounts((current) => ({ ...current, [directoryPath]: visibleCount + DIRECTORY_RENDER_PAGE }))}
            >
              再显示 {Math.min(DIRECTORY_RENDER_PAGE, hidden)} 项
            </button>
            <div className="sheet-faint-note" style={{ marginTop: 6 }}>
              此文件夹共有 {state.entries.length.toLocaleString('zh-CN')} 项；主机一次返回完整列表，这里仅限制单次渲染数量。
            </div>
          </div>
        ) : null}
      </>
    );
  }

  function renderEntry(entry: FsEntry, depth: number) {
    const isDirectory = entry.kind === 'directory';
    const expanded = Boolean(expandedDirs[entry.absolutePath]);
    const indent = Math.min(72, depth * 14);
    return (
      <div key={entry.absolutePath}>
        <div className="git-file-row" style={{ cursor: 'default', paddingLeft: 0 }}>
          <button
            type="button"
            aria-expanded={isDirectory ? expanded : undefined}
            aria-label={isDirectory ? `${expanded ? '收起' : '展开'}文件夹 ${entry.name}` : `打开文件 ${entry.name}`}
            onClick={() => {
              if (isDirectory) {
                setCrumbPath(entry.absolutePath);
                setExpandedDirs((current) => {
                  const next = { ...current };
                  if (next[entry.absolutePath]) delete next[entry.absolutePath];
                  else next[entry.absolutePath] = true;
                  return next;
                });
                if (!expanded) void loadDirectory(entry.absolutePath);
              } else {
                openFile(entry.absolutePath);
              }
            }}
            style={{
              flex: '1 1 auto',
              minWidth: 0,
              minHeight: 44,
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              paddingLeft: 10 + indent,
              textAlign: 'left',
              color: 'var(--fg)',
            }}
          >
            <span aria-hidden="true" style={{ width: 15, color: isDirectory ? 'var(--blue)' : 'var(--faint)', flex: '0 0 auto' }}>
              {isDirectory ? (expanded ? '▾' : '▸') : '·'}
            </span>
            <span className="git-file-main">
              <span className="git-file-path" title={entry.absolutePath}>{entry.name}</span>
              {entry.kind !== 'file' ? <span className="git-file-sub">{entryKindLabel(entry.kind)}</span> : null}
            </span>
          </button>
          {entry.kind !== 'directory' ? (
            <button
              type="button"
              className="sheet-icon-button"
              style={{ minHeight: 36, padding: '6px 9px', marginRight: 8 }}
              aria-label={`插入 ${entry.name} 路径引用`}
              disabled={!onInsertPathReference}
              onClick={() => void insertReference(entry.absolutePath)}
            >
              引用
            </button>
          ) : null}
        </div>
        {isDirectory && expanded ? renderDirectoryChildren(entry.absolutePath, depth + 1) : null}
      </div>
    );
  }

  function renderFileSearchResults(matches: FsSearchMatch[]) {
    if (matches.length === 0) {
      return (
        <div className="empty-state sheet-empty-inline">
          <div className="big">没有匹配文件</div>
          换个文件名关键词试试。
        </div>
      );
    }
    return (
      <div className="git-file-list" aria-label="文件名搜索结果">
        {matches.map((match) => (
          <div className="git-file-row" key={`${match.absolutePath}:${match.kind}`} style={{ cursor: 'default' }}>
            <button
              type="button"
              style={{ flex: '1 1 auto', minWidth: 0, minHeight: 44, display: 'flex', alignItems: 'center', gap: 8, textAlign: 'left', color: 'var(--fg)' }}
              onClick={() => {
                if (match.kind === 'directory') {
                  setSelectedFile(null);
                  setSearchQuery('');
                  revealDirectory(match.absolutePath);
                } else {
                  setSearchQuery('');
                  openFile(match.absolutePath);
                }
              }}
            >
              <span className={`git-status-badge ${match.kind === 'directory' ? 'renamed' : 'modified'}`}>{entryKindLabel(match.kind)}</span>
              <span className="git-file-main">
                <span className="git-file-path">{match.name}</span>
                <span className="git-file-sub mono" title={match.absolutePath}>{match.relativePath || match.absolutePath}</span>
              </span>
            </button>
            {match.kind !== 'directory' ? (
              <button
                type="button"
                className="sheet-icon-button"
                style={{ minHeight: 36, padding: '6px 9px', marginRight: 8 }}
                disabled={!onInsertPathReference}
                onClick={() => void insertReference(match.absolutePath)}
              >
                引用
              </button>
            ) : null}
          </div>
        ))}
      </div>
    );
  }

  function renderContentSearchResults(matches: FsContentMatch[]) {
    if (matches.length === 0) {
      return (
        <div className="empty-state sheet-empty-inline">
          <div className="big">没有匹配内容</div>
          主机没有在可检索文本文件中找到这个关键词。
        </div>
      );
    }
    return (
      <div className="git-file-list" aria-label="文件内容搜索结果">
        {matches.map((match, index) => (
          <button
            type="button"
            className="git-file-row"
            key={`${match.absolutePath}:${match.line}:${match.column}:${index}`}
            onClick={() => {
              setSearchQuery('');
              openFile(match.absolutePath, match.line);
            }}
          >
            <span className="git-status-badge modified">{match.line}:{match.column}</span>
            <span className="git-file-main">
              <span className="git-file-path mono" title={match.absolutePath}>{match.relativePath || match.absolutePath}</span>
              <span className="git-file-sub" style={{ whiteSpace: 'normal' }}>{match.preview}</span>
            </span>
          </button>
        ))}
      </div>
    );
  }

  function renderSearchResults() {
    if (searchState.status === 'loading') {
      return (
        <div className="sheet-loading-placeholder" role="status">
          <span className="sheet-loading-dot" aria-hidden="true" />
          正在搜索工作区…
        </div>
      );
    }
    if (searchState.status === 'error') {
      return (
        <div>
          <div className="sheet-error" role="alert">{searchState.error}</div>
          <button type="button" className="sheet-secondary sheet-action-button" onClick={() => setSearchReloadToken((value) => value + 1)}>
            重试搜索
          </button>
        </div>
      );
    }
    if (searchState.status !== 'loaded') return null;
    return (
      <>
        <div className="sheet-hint-inline">
          主机最多返回前 {SEARCH_LIMIT} 条结果；点击结果会打开文件或展开对应位置。
        </div>
        {searchState.mode === 'files' ? renderFileSearchResults(searchState.matches) : renderContentSearchResults(searchState.matches)}
      </>
    );
  }

  function renderBrowser() {
    const searching = searchQuery.trim().length > 0;
    return (
      <>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input
              type="search"
              className="sheet-input"
              aria-label="搜索工作区"
              placeholder="搜索工作区文件或内容"
              value={searchQuery}
              style={{ flex: '1 1 auto', minWidth: 0 }}
              onChange={(event) => setSearchQuery(event.target.value)}
            />
            <button type="button" className="sheet-icon-button" aria-label="刷新文件树" onClick={refreshTree}>
              刷新
            </button>
          </div>
          <div className="sheet-segmented" role="group" aria-label="搜索类型" style={{ alignSelf: 'flex-start' }}>
            <button
              type="button"
              className={searchMode === 'files' ? 'sheet-segment active' : 'sheet-segment'}
              aria-pressed={searchMode === 'files'}
              onClick={() => setSearchMode('files')}
            >
              文件名
            </button>
            <button
              type="button"
              className={searchMode === 'content' ? 'sheet-segment active' : 'sheet-segment'}
              aria-pressed={searchMode === 'content'}
              onClick={() => setSearchMode('content')}
            >
              内容
            </button>
          </div>
        </div>
        {searching ? renderSearchResults() : renderDirectoryChildren(root, 0)}
      </>
    );
  }

  function renderViewer() {
    if (!selectedFile) return null;
    const state = viewer && viewer.path === selectedFile.path ? viewer : { status: 'loading' as const, path: selectedFile.path };
    const displayPath = root ? (relativeHostPath(selectedFile.path, root) || selectedFile.path) : selectedFile.path;
    return (
      <div>
        <div className="sheet-toolbar" style={{ marginBottom: 8 }}>
          <button type="button" className="sheet-icon-button" onClick={() => setSelectedFile(null)}>
            ← 文件树
          </button>
          <div style={{ flex: '1 1 auto', minWidth: 0 }}>
            <div className="sheet-section-title mono" title={selectedFile.path} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {displayPath}
            </div>
            {selectedFile.line ? <div className="sheet-muted">第 {selectedFile.line} 行</div> : null}
          </div>
          <button
            type="button"
            className="sheet-icon-button"
            aria-label="刷新文件内容"
            onClick={() => setViewerReloadToken((value) => value + 1)}
          >
            刷新
          </button>
          <button
            type="button"
            className="sheet-icon-button"
            disabled={!onInsertPathReference}
            onClick={() => void insertReference(selectedFile.path, selectedFile.line)}
          >
            引用
          </button>
        </div>

        {state.status === 'loading' ? (
          <div className="sheet-loading-placeholder" role="status">
            <span className="sheet-loading-dot" aria-hidden="true" />
            正在读取文件…
          </div>
        ) : null}
        {state.status === 'error' ? (
          <div>
            <div className="sheet-error" role="alert">{state.error}</div>
            <button type="button" className="sheet-secondary sheet-action-button" onClick={() => setViewerReloadToken((value) => value + 1)}>
              重试
            </button>
          </div>
        ) : null}
        {state.status === 'unreadable' ? (
          <div className="empty-state sheet-empty-inline">
            <div className="big">{state.reason === 'binary' ? '二进制文件' : '编码不受支持'}</div>
            {state.reason === 'binary'
              ? '检测到 NUL 或大量控制字节。为避免伪造内容，手机端不把二进制文件渲染成文本。'
              : '文件不是有效的 UTF-8/UTF-16 文本；为避免乱码，手机端不猜测 legacy 编码。'}
            <div className="sheet-empty-path mono">{selectedFile.path}</div>
          </div>
        ) : null}
        {state.status === 'loaded' ? (
          <>
            <div className="git-meta-row" style={{ margin: '4px 0 9px' }}>
              <span className="git-status-badge renamed">{state.encoding}</span>
              <span className="sheet-muted">{formatByteCount(state.byteLength)}</span>
              {state.exceededLimit ? <span className="git-status-badge conflicted">已截断</span> : null}
              <span className="sheet-muted mono">rev {state.revision.slice(0, 12)}</span>
              <label className="git-wrap-toggle" style={{ marginLeft: 'auto' }}>
                <input type="checkbox" checked={wrapLines} onChange={(event) => setWrapLines(event.target.checked)} />
                <span>自动换行</span>
              </label>
            </div>
            {state.exceededLimit ? (
              <div className="sheet-hint-inline" role="status">
                文件超过 {formatByteCount(FILE_VIEWER_MAX_BYTES)} 的手机端安全上限，仅读取并显示前 {formatByteCount(state.byteLength)}；后续字节没有下载，避免把大文件伪装成完整文件。
              </div>
            ) : null}
            <NumberedFileView
              key={`${selectedFile.path}:${selectedFile.line ?? 0}`}
              text={state.text}
              {...(selectedFile.line ? { targetLine: selectedFile.line } : {})}
              wrapLines={wrapLines}
            />
          </>
        ) : null}
      </div>
    );
  }

  if (!open) return null;

  return (
    <>
      <div className="sheet-backdrop" onClick={onClose} aria-hidden="true" />
      <section
        className="sheet-root sheet-root-wide"
        role="dialog"
        aria-modal="true"
        aria-label="工作区文件"
        ref={focusTrap.ref}
        tabIndex={-1}
      >
        <div className="sheet-grab" aria-hidden="true" />
        <div className="sheet-head">
          <div className="sheet-title">工作区文件</div>
          <button type="button" className="sheet-close" onClick={onClose} aria-label="关闭" title="关闭">
            {closeIcon}
          </button>
        </div>
        <div className="sheet-body" style={{ paddingBottom: 'calc(16px + env(safe-area-inset-bottom))' }}>
          {rootState.status === 'loading' ? (
            <div className="sheet-loading-placeholder" role="status">
              <span className="sheet-loading-dot" aria-hidden="true" />
              正在解析工作区根目录…
            </div>
          ) : null}
          {rootState.status === 'error' ? (
            <div className="sheet-error" role="alert">
              {rootState.error}
              <div className="sheet-empty-path">请确认应用已传入 worktreePath，或主机支持 workspace.get。</div>
            </div>
          ) : null}
          {rootState.status === 'ready' ? (
            <>
              {renderBreadcrumbs()}
              {insertFeedback ? (
                <div className={insertFeedback.kind === 'success' ? 'sheet-inline-success' : 'sheet-error'} role={insertFeedback.kind === 'success' ? 'status' : 'alert'}>
                  {insertFeedback.text}
                </div>
              ) : null}
              {!onInsertPathReference ? (
                <div className="sheet-hint-inline">
                  当前应用尚未接线路径引用回调；“引用”按钮会保持禁用。lead 集成时请传入 onInsertPathReference。
                </div>
              ) : null}
              {selectedFile ? renderViewer() : renderBrowser()}
            </>
          ) : null}
        </div>
      </section>
    </>
  );
}
