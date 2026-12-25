import { useEffect, useRef, useState } from 'react';
import { useFocusTrap } from '../hooks/useFocusTrap';
import { cloudTransport } from '../lib/transport/cloud';
import '../components/sheets/sheets.css';

type Change = { path: string; category: 'staged' | 'unstaged' };

function diffLineClass(line: string): string {
  if (line.startsWith('+')) return 'git-diff-line add';
  if (line.startsWith('-')) return 'git-diff-line del';
  return 'git-diff-line context';
}

export function CloudChanges({
  host,
  workspace,
  close,
}: {
  host: string;
  workspace: string;
  close: () => void;
}) {
  const [files, setFiles] = useState<Change[]>([]);
  const [file, setFile] = useState<Change | null>(null);
  const [diffLines, setDiffLines] = useState<string[]>([]);
  const [wrapLines, setWrapLines] = useState(false);
  const [status, setStatus] = useState('正在读取变更…');
  const rootRef = useRef<HTMLElement | null>(null);

  const focusTrap = useFocusTrap<HTMLElement>({
    active: true,
    containerRef: rootRef,
    initialFocus: () => rootRef.current,
    onClose: close,
  });

  useEffect(() => {
    let active = true;
    if (!file) {
      setStatus('正在读取变更…');
      cloudTransport
        .gitStatus(host, workspace)
        .then((rows) => {
          if (!active) return;
          const result = (['staged', 'unstaged', 'untracked'] as const).flatMap(
            (group) =>
              (rows[group] ?? []).map(
                ({ path }): Change => ({
                  path,
                  category: group === 'staged' ? 'staged' : 'unstaged',
                }),
              ),
          );
          setFiles(result);
          setStatus(result.length ? '' : '当前工作区没有变更');
        })
        .catch(() => {
          if (active) setStatus('无法读取工作区变更');
        });
    } else {
      setDiffLines([]);
      setStatus('正在读取文件…');
      cloudTransport
        .gitDiff(host, workspace, file.path, file.category)
        .then((diff) => {
          if (!active) return;
          const oldLines = diff.oldFile.contents.split('\n');
          const nextLines = diff.newFile.contents.split('\n');
          let i = 0;
          while (i < oldLines.length && oldLines[i] === nextLines[i]) i++;
          while (
            oldLines.length > i &&
            nextLines.length > i &&
            oldLines.at(-1) === nextLines.at(-1)
          ) {
            oldLines.pop();
            nextLines.pop();
          }
          const lines = [
            ...oldLines.slice(i).map((line) => `- ${line}`),
            ...nextLines.slice(i).map((line) => `+ ${line}`),
          ];
          setDiffLines(lines);
          setStatus(lines.length ? '' : '该文件在当前范围内没有可显示的文本差异');
        })
        .catch(() => {
          if (active) setStatus('无法读取文件差异');
        });
    }
    return () => {
      active = false;
    };
  }, [file, host, workspace]);

  return (
    <>
      <div className="sheet-backdrop" onClick={close} aria-hidden="true" />
      <section
        className="sheet-root"
        role="dialog"
        aria-modal="true"
        aria-label="Git 变更"
        ref={focusTrap.ref}
        tabIndex={-1}
      >
        <div className="sheet-grab" aria-hidden="true" />
        <div className="sheet-head">
          <div className="sheet-title">{file ? '文件差异' : 'Git 变更'}</div>
          <button
            type="button"
            className="sheet-close"
            onClick={close}
            aria-label="关闭"
            title="关闭"
          >
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M18 6 6 18" />
              <path d="m6 6 12 12" />
            </svg>
          </button>
        </div>
        <div className="sheet-body">
          {!file ? (
            <div className="sheet-section-tight">
              <div className="sheet-section-head">
                <div className="sheet-section-title">文件变更</div>
                <div className="sheet-muted">共 {files.length} 个文件</div>
              </div>
              {status ? (
                <div className="sheet-note" role="status">
                  {status}
                </div>
              ) : (
                <div className="git-file-list" aria-label="文件变更列表">
                  {files.map((entry) => (
                    <button
                      type="button"
                      className="git-file-row"
                      key={`${entry.category}:${entry.path}`}
                      onClick={() => setFile(entry)}
                    >
                      <span
                        className={`git-status-badge ${entry.category === 'staged' ? 'added' : 'modified'}`}
                      >
                        {entry.category === 'staged' ? '已暂存' : '未暂存'}
                      </span>
                      <span className="git-file-main">
                        <span className="git-file-path mono" title={entry.path}>
                          {entry.path}
                        </span>
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className="sheet-section-tight">
              <div className="sheet-section-head">
                <button
                  type="button"
                  className="sheet-secondary sheet-action-button"
                  onClick={() => setFile(null)}
                >
                  ← 返回列表
                </button>
                <label className="git-wrap-toggle">
                  <input
                    type="checkbox"
                    checked={wrapLines}
                    onChange={(event) => setWrapLines(event.target.checked)}
                  />
                  <span>自动换行</span>
                </label>
              </div>
              <div className="git-meta-card">
                <div className="git-meta-row">
                  <span
                    className={`git-status-badge ${file.category === 'staged' ? 'added' : 'modified'}`}
                  >
                    {file.category === 'staged' ? '已暂存' : '未暂存'}
                  </span>
                  <span className="git-file-path mono" title={file.path}>
                    {file.path}
                  </span>
                </div>
              </div>
              {status ? (
                <div className="sheet-note" role="status">
                  {status}
                </div>
              ) : (
                <div
                  className={`git-diff-view${wrapLines ? ' wrap' : ' nowrap'}`}
                  aria-label="逐行差异"
                  role="region"
                  tabIndex={0}
                >
                  {diffLines.map((line, index) => (
                    <div
                      className={diffLineClass(line)}
                      key={`${index}:${line.slice(0, 24)}`}
                    >
                      {line || ' '}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </section>
    </>
  );
}
