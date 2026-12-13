import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { toErrorMessage } from '../../lib/api';
import { loadLastCwd } from '../../lib/storage';
import { FSEntryKindDirectory, FSEntryKindSymlink } from '../../lib/types';
import type { AgentStatus, FSListResult, SubagentRole, WorkspaceSummary } from '../../lib/types';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import './sheets.css';
import './dirPicker.css';

/**
 * 新会话弹层(M1 设计 §6.1:agents.list → sessions.spawn)。
 * 纯展示 + 本地 UI 状态(选中代理 / cwd / 标题 / 未安装提示);
 * 每次打开都会重置表单;creating 期间创建钮禁用并显示"创建中…"。
 * Wave 3:增加最近工作区快捷标签、远程目录浏览小卡与 spawn 进度;
 * 焦点圈禁/Esc/打开前焦点恢复统一交给 useFocusTrap。
 */

export interface NewSessionSheetProps {
  open: boolean;
  agents: AgentStatus[];
  roles?: SubagentRole[];
  creating: boolean;
  error?: string;
  onClose: () => void;
  onCreate: (agentId: string, cwd: string, title: string) => void;
  onCreateSubagent?: (roleId: string, cwd: string, title: string, task: string, effort?: string) => void;
  /** P1-8:切换 Tab / 编辑表单时清空外层错误条。 */
  onClearError?: () => void;
  /** Wave 3:最近工作区摘要;点击后把 cwdPath 回填到工作目录。 */
  workspaces?: WorkspaceSummary[];
  /** Wave 3:hostd fs.list 桥接;缺省时目录浏览器整体隐藏。实现侧应按 directoriesOnly=true 返回。 */
  onListDirectory?: (path?: string) => Promise<FSListResult>;
  /** Wave 3:sessions.spawn 的阶段进度;为 null/空串时创建中仅显示通用等待文案。 */
  spawnProgress?: string | null;
}

/** cwd 输入框占位样例(P1-8:不再是默认值,仅作格式提示)。 */
const CWD_PLACEHOLDER = '留空则使用主机家目录,如 C:\\Users\\you\\Projects\\demo';
const RECENT_WORKSPACE_LIMIT = 6;

/** 代理是否可启动:真实 hostd 显式上报 launchable;演示数据缺省回落 installed。 */
function agentLaunchable(agent: AgentStatus): boolean {
  if (typeof agent.launchable === 'boolean') {
    return agent.launchable;
  }
  return agent.installed;
}

/** 代理状态副标题:可启动 / 缺桥接 / 驱动未接入 / 未安装。 */
function agentStatusLine(agent: AgentStatus): string {
  if (agentLaunchable(agent)) {
    return `Tier-${agent.driverTier} · 可启动`;
  }
  if (!agent.installed) {
    return '未安装';
  }
  if (agent.driverTier !== 1) {
    return `Tier-${agent.driverTier} · 驱动未接入`;
  }
  if (agent.installed && agent.acpInstalled === false) {
    return '缺少 ACP 桥接器';
  }
  return '暂不可启动';
}

/** 目录条目是否可进入;directoriesOnly 的 symlink 可能是目录,允许尝试并由后端报错兜底。 */
function browsableDirectory(kind: FSListResult['entries'][number]['kind']): boolean {
  return kind === FSEntryKindDirectory || kind === FSEntryKindSymlink;
}

/** Windows roots 的宽松匹配键:D: 与 D:\\、正反斜杠与大小写差异都视为同一盘符根。 */
function rootPathKey(path: string): string {
  return path.replace(/\//g, '\\').replace(/\\+$/g, '').toLowerCase();
}

/** 防止后端/网络错误偶发带出令牌形态文本;路径信息保留,凭据形态一律掩码。 */
function redactVisibleSecrets(text: string): string {
  return text
    .replace(/(bearer\s+)[^\s,，;；]+/gi, '$1***')
    .replace(/((?:owner\s*token|device\s*token|token)\s*[:=]\s*)[^\s,，;；]+/gi, '$1***');
}

/** fs.list 错误统一中文化;已有中文结构化错误在掩码后透传,纯英文网络错误不直接上屏。 */
function directoryErrorMessage(cause: unknown): string {
  const raw = redactVisibleSecrets(toErrorMessage(cause)).trim();
  if (raw.includes('请求超时') || /timed?\s*out|timeout/i.test(raw)) {
    return '读取远程目录超时。请确认主机在线、网络可达后重试。';
  }
  if (raw.includes('无法连接 Relay') || /failed to fetch|network\s*error|econnrefused/i.test(raw)) {
    return '无法连接远程主机。请确认 Relay 与主机在线后重试。';
  }
  if (raw.includes('HTTP 404')) {
    return '当前主机不支持目录浏览。请升级 hostd 后重试。';
  }
  if (/[\u4e00-\u9fff]/.test(raw)) {
    return raw.slice(0, 240);
  }
  return '无法读取远程目录。请确认目录存在且有访问权限。';
}

const closeIcon = (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M18 6 6 18" />
    <path d="m6 6 12 12" />
  </svg>
);

const folderIcon = (
  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
  </svg>
);

const homeIcon = (
  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="m3 11 9-8 9 8" />
    <path d="M5 10v10h5v-6h4v6h5V10" />
  </svg>
);

const refreshIcon = (
  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M21 12a9 9 0 0 1-15.4 6.4L3 16" />
    <path d="M3 21v-5h5" />
    <path d="M3 12a9 9 0 0 1 15.4-6.4L21 8" />
    <path d="M16 8h5V3" />
  </svg>
);

export function NewSessionSheet({
  open,
  agents,
  roles = [],
  creating,
  error,
  onClose,
  onCreate,
  onCreateSubagent,
  onClearError,
  workspaces,
  onListDirectory,
  spawnProgress,
}: NewSessionSheetProps) {
  const [tab, setTab] = useState<'agent' | 'subagent'>('agent');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [task, setTask] = useState<string>('');
  const [effort, setEffort] = useState<string>('');
  const [cwd, setCwd] = useState<string>('');
  const [title, setTitle] = useState<string>('');
  const [hint, setHint] = useState<string | null>(null);
  const [dirResult, setDirResult] = useState<FSListResult | null>(null);
  const [dirLoading, setDirLoading] = useState(false);
  const [dirError, setDirError] = useState<string | null>(null);
  const [dirNotice, setDirNotice] = useState<string | null>(null);
  const cwdInputId = useId();
  const titleInputId = useId();
  const effortSelectId = useId();
  const dirTitleId = useId();
  const dirRequestRef = useRef(0);
  const lastDirectoryInputRef = useRef<string | undefined>(undefined);

  /* 每次打开重置表单(镜像 demo openNewSessionSheet 的复位语义);
   * cwd 初始值是上次创建成功的目录(P1-8),从未创建过则留空,
   * 留空提交 "" 由 hostd 回落宿主家目录。目录浏览状态一并复位。 */
  useEffect(() => {
    if (open) {
      setSelectedId(null);
      setTab('agent');
      setTask('');
      setEffort('');
      setCwd(loadLastCwd());
      setTitle('');
      setHint(null);
      setDirResult(null);
      setDirError(null);
      setDirNotice(null);
      setDirLoading(false);
    }
  }, [open]);

  /* P1-8:错误条出现时,任何表单编辑/Tab 切换立即清掉它。 */
  const clearedRef = useRef(false);
  useEffect(() => {
    clearedRef.current = false;
  }, [error]);
  const clearErrorOnce = (): void => {
    if (!error || clearedRef.current) {
      return;
    }
    clearedRef.current = true;
    onClearError?.();
  };
  const switchTab = (next: 'agent' | 'subagent'): void => {
    setTab(next);
    setSelectedId(null);
    clearErrorOnce();
  };

  /* fs.list 请求序号:快速连点/关闭重开时只允许最后一次请求写状态。 */
  useEffect(() => {
    return () => {
      dirRequestRef.current += 1;
    };
  }, []);

  const loadDirectory = useCallback(
    async (path?: string): Promise<void> => {
      if (!onListDirectory) {
        return;
      }
      const requestId = ++dirRequestRef.current;
      lastDirectoryInputRef.current = path;
      setDirLoading(true);
      setDirError(null);
      setDirNotice(null);
      try {
        const result = await onListDirectory(path);
        if (requestId !== dirRequestRef.current) {
          return;
        }
        setDirResult(result);
      } catch (cause) {
        if (requestId !== dirRequestRef.current) {
          return;
        }
        setDirError(directoryErrorMessage(cause));
      } finally {
        if (requestId === dirRequestRef.current) {
          setDirLoading(false);
        }
      }
    },
    [onListDirectory],
  );

  /* 初始目录:有上次/当前 cwd 优先定位到它,否则传 undefined 让 hostd 返回家目录。
   * 手动后续输入不自动触发浏览,避免每个按键都打 RPC。 */
  useEffect(() => {
    if (!open || !onListDirectory) {
      return;
    }
    const initialPath = loadLastCwd().trim();
    void loadDirectory(initialPath || undefined);
  }, [open, onListDirectory, loadDirectory]);

  /* 统一弹层焦点语义:打开聚焦 dialog 容器,Esc 关闭,Tab 圈禁,
   * 关闭/卸载后恢复打开前焦点。 */
  const rootRef = useRef<HTMLElement | null>(null);
  const focusTrap = useFocusTrap<HTMLElement>({
    active: open,
    containerRef: rootRef,
    initialFocus: () => rootRef.current,
    onClose,
  });

  const recentWorkspaces = useMemo(() => {
    return [...(workspaces ?? [])]
      .filter((workspace) => workspace.cwdPath.trim() !== '' && workspace.archivedAt === undefined)
      .sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0) || a.name.localeCompare(b.name, 'zh-Hans-CN'))
      .slice(0, RECENT_WORKSPACE_LIMIT);
  }, [workspaces]);

  const directoryEntries = useMemo(() => {
    return (dirResult?.entries ?? []).filter((entry) => browsableDirectory(entry.kind));
  }, [dirResult]);

  if (!open) {
    return null;
  }

  function handleAgentClick(agent: AgentStatus) {
    if (!agentLaunchable(agent)) {
      setSelectedId(null);
      // 优先展示后端给出的明确原因/安装提示,其次 loginHint,最后兜底。
      const reason = agent.unavailableReason
        ?? (agent.loginHint ? `${agent.label}:${agent.loginHint}` : `${agent.label} 暂不可启动。`);
      setHint(reason);
      return;
    }
    setSelectedId(agent.id);
    setHint(null);
  }

  function handleWorkspaceSelect(workspace: WorkspaceSummary): void {
    setCwd(workspace.cwdPath);
    setDirNotice(null);
    clearErrorOnce();
    if (onListDirectory) {
      void loadDirectory(workspace.cwdPath);
    }
  }

  function chooseCurrentDirectory(): void {
    if (!dirResult) {
      return;
    }
    setCwd(dirResult.path);
    setDirNotice('已把该目录填入工作目录。');
    clearErrorOnce();
  }

  function handleCreate() {
    if (!selectedId || creating) {
      return;
    }
    // P1-8:cwd 留空即传 "",hostd 回落宿主家目录,不再硬编码假目录。
    const trimmedCwd = cwd.trim();
    if (tab === 'subagent') {
      if (!task.trim() || !onCreateSubagent) return;
      onCreateSubagent(selectedId, trimmedCwd, title.trim(), task.trim(), effort || undefined);
      return;
    }
    onCreate(selectedId, trimmedCwd, title.trim());
  }

  const selectedAgent = tab === 'agent' ? agents.find((agent) => agent.id === selectedId) : undefined;
  const progressText = spawnProgress?.trim() || (creating ? '正在启动远程会话,请稍候…' : '');
  const currentDirectory = dirResult?.path ?? '';
  const retryDirectory = (): void => {
    void loadDirectory(lastDirectoryInputRef.current);
  };

  return (
    <>
      <div className="sheet-backdrop" onClick={onClose} aria-hidden="true" />
      <section
        className="sheet-root"
        role="dialog"
        aria-modal="true"
        aria-label="新会话"
        ref={focusTrap.ref}
        tabIndex={-1}
      >
        <div className="sheet-grab" aria-hidden="true" />
        <div className="sheet-head">
          <div className="sheet-title">新会话</div>
          <button type="button" className="sheet-close" onClick={onClose} aria-label="关闭" title="关闭">
            {closeIcon}
          </button>
        </div>
        <div className="sheet-body">
          <div className="subagent-tabs" role="tablist" aria-label="会话类型">
            <button type="button" className={tab === 'agent' ? 'subagent-tab active' : 'subagent-tab'} onClick={() => switchTab('agent')}>主代理 CLI</button>
            <button type="button" className={tab === 'subagent' ? 'subagent-tab active' : 'subagent-tab'} onClick={() => switchTab('subagent')}>子代理直连</button>
          </div>
          <div className="sheet-section-tight">
            <div className="sheet-section-title">{tab === 'agent' ? '选择代理' : '选择子代理角色'}</div>
            <div className="sheet-agent-grid">
              {tab === 'agent' ? agents.map((agent) => {
                const launchable = agentLaunchable(agent);
                const selected = launchable && agent.id === selectedId;
                const cellClass = launchable
                  ? `sheet-agent-cell${selected ? ' sheet-agent-selected' : ''}`
                  : 'sheet-agent-cell sheet-agent-missing';
                return (
                  <button type="button" key={agent.id} className={cellClass} aria-pressed={selected} onClick={() => handleAgentClick(agent)}>
                    <span className="sheet-agent-mono" aria-hidden="true">{(agent.label || agent.id).slice(0, 1).toUpperCase()}</span>
                    <span className="sheet-agent-main">
                      <span className="sheet-agent-name">{agent.label}</span>
                      <span className={`sheet-agent-sub${launchable ? ' sheet-agent-sub-ok' : ' sheet-agent-sub-no'}`}>{agentStatusLine(agent)}</span>
                    </span>
                  </button>
                );
              }) : roles.filter((role) => role.enabled).map((role) => {
                const selected = role.id === selectedId;
                return (
                  <button type="button" key={role.id} className={`sheet-agent-cell${selected ? ' sheet-agent-selected' : ''}`} aria-pressed={selected} onClick={() => { setSelectedId(role.id); setHint(null); }}>
                    <span className="sheet-agent-mono" aria-hidden="true">{role.name.slice(0, 1)}</span>
                    <span className="sheet-agent-main">
                      <span className="sheet-agent-name">{role.name}</span>
                      <span className="sheet-agent-sub sheet-agent-sub-ok">{role.defaultModel || '使用兜底模型'} · {role.toolPolicy === 'workspace_write' ? '可写' : '只读'}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
          {hint ? <div className="sheet-hint">{hint}</div> : null}
          {selectedAgent?.note ? <div className="sheet-hint">{selectedAgent.note}</div> : null}
          <label className="sheet-field-label" htmlFor={cwdInputId}>
            工作目录(CWD)
          </label>
          <input
            id={cwdInputId}
            className="sheet-input"
            value={cwd}
            onChange={(event) => { setCwd(event.target.value); setDirNotice(null); clearErrorOnce(); }}
            placeholder={CWD_PLACEHOLDER}
            spellCheck={false}
            autoComplete="off"
          />
          {recentWorkspaces.length > 0 ? (
            <div className="dirp-workspaces" aria-label="最近工作区">
              <div className="dirp-mini-title">最近工作区</div>
              <div className="dirp-workspace-grid">
                {recentWorkspaces.map((workspace) => {
                  const selected = cwd.trim() === workspace.cwdPath;
                  return (
                    <button
                      type="button"
                      key={workspace.id}
                      className={`dirp-workspace-chip${selected ? ' dirp-workspace-active' : ''}`}
                      aria-pressed={selected}
                      aria-label={`使用工作区 ${workspace.name},目录 ${workspace.cwdPath}`}
                      onClick={() => handleWorkspaceSelect(workspace)}
                    >
                      <span className="dirp-workspace-name">{workspace.name}</span>
                      <span className="dirp-workspace-branch">
                        {workspace.gitBranch ? `分支 ${workspace.gitBranch}` : workspace.cwdPath}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}
          {onListDirectory ? (
            <section className="dirp-card" aria-labelledby={dirTitleId}>
              <div className="dirp-head">
                <div className="dirp-head-main">
                  <div className="dirp-title" id={dirTitleId}>浏览远程目录</div>
                  <div className="dirp-subtitle">仅显示文件夹 · 选择后回填工作目录</div>
                </div>
                <button type="button" className="dirp-tool-btn" onClick={() => void loadDirectory(undefined)} disabled={dirLoading} aria-label="回到家目录" title="家目录">
                  {homeIcon}
                </button>
                <button type="button" className="dirp-tool-btn" onClick={retryDirectory} disabled={dirLoading} aria-label="刷新目录" title="刷新">
                  {refreshIcon}
                </button>
              </div>
              {dirResult?.roots && dirResult.roots.length > 0 ? (
                <div className="dirp-roots" role="group" aria-label="Windows 盘符">
                  {dirResult.roots.map((root) => {
                    const rootPath = root.path || root.name;
                    const active = currentDirectory !== '' && rootPathKey(currentDirectory) === rootPathKey(rootPath);
                    return (
                      <button
                        type="button"
                        key={rootPath}
                        className={`dirp-root-chip${active ? ' dirp-root-active' : ''}`}
                        aria-pressed={active}
                        onClick={() => void loadDirectory(rootPath)}
                        disabled={dirLoading}
                      >
                        {root.name || root.path}
                      </button>
                    );
                  })}
                </div>
              ) : null}
              <div className="dirp-pathbar">
                <button
                  type="button"
                  className="dirp-parent-btn"
                  onClick={() => void loadDirectory(dirResult?.parentPath)}
                  disabled={!dirResult?.parentPath || dirLoading}
                >
                  上级
                </button>
                <div className="dirp-current" title={currentDirectory || '正在读取目录'}>
                  <span className="dirp-current-label">当前</span>
                  <code className="dirp-current-path">{currentDirectory || '…'}</code>
                </div>
              </div>
              <div className="dirp-list" aria-busy={dirLoading}>
                {dirError ? (
                  <div className="dirp-state dirp-error" role="alert">
                    <span>{dirError}</span>
                    <button type="button" className="dirp-state-btn" onClick={retryDirectory} disabled={dirLoading}>重试</button>
                  </div>
                ) : dirLoading || (!dirResult && !dirError) ? (
                  <div className="dirp-state" role="status">
                    <span className="dirp-spinner" aria-hidden="true" />
                    <span>正在读取远程目录…</span>
                  </div>
                ) : directoryEntries.length > 0 ? (
                  <>
                    {directoryEntries.map((entry) => (
                      <button type="button" key={entry.path} className="dirp-entry" onClick={() => void loadDirectory(entry.path)} disabled={dirLoading}>
                        <span className="dirp-entry-icon" aria-hidden="true">{folderIcon}</span>
                        <span className="dirp-entry-name">{entry.name}</span>
                        <span className="dirp-entry-chevron" aria-hidden="true">›</span>
                      </button>
                    ))}
                    {dirLoading ? (
                      <div className="dirp-inline-loading" role="status">
                        <span className="dirp-spinner" aria-hidden="true" />
                        <span>正在切换目录…</span>
                      </div>
                    ) : null}
                  </>
                ) : dirResult ? (
                  <div className="dirp-state dirp-empty">此目录没有可进入的子目录。</div>
                ) : (
                  <div className="dirp-state dirp-empty">尚未读取目录。</div>
                )}
              </div>
              {dirResult?.hasMore ? <div className="dirp-more-hint">目录较多,当前仅显示本页返回的文件夹。</div> : null}
              <div className="dirp-actions">
                <button type="button" className="dirp-select-btn" onClick={chooseCurrentDirectory} disabled={!dirResult || dirLoading}>
                  选择此目录
                </button>
              </div>
              {dirNotice ? <div className="dirp-notice" role="status">{dirNotice}</div> : null}
            </section>
          ) : null}
          <label className="sheet-field-label" htmlFor={titleInputId}>
            标题(可选)
          </label>
          <input
            id={titleInputId}
            className="sheet-input"
            value={title}
            onChange={(event) => { setTitle(event.target.value); clearErrorOnce(); }}
            placeholder="留空则稍后自动生成"
            maxLength={60}
            autoComplete="off"
          />
          {tab === 'subagent' ? (
            <>
              <label className="sheet-field-label" htmlFor={effortSelectId}>思考强度(可选)</label>
              <select id={effortSelectId} className="sheet-input" value={effort} onChange={(event) => { setEffort(event.target.value); clearErrorOnce(); }}>
                <option value="">跟随角色默认</option>
                <option value="low">低 (low)</option>
                <option value="medium">中 (medium)</option>
                <option value="high">高 (high)</option>
              </select>
              <label className="sheet-field-label" htmlFor="subagent-task-input">任务</label>
              <textarea id="subagent-task-input" className="sheet-input sheet-textarea" rows={4} value={task} onChange={(event) => { setTask(event.target.value); clearErrorOnce(); }} placeholder="描述这个子代理要独立完成的任务" />
            </>
          ) : null}
        </div>
        <div className="sheet-foot">
          {progressText ? (
            <div className="dirp-spawn-progress" role="status" aria-live="polite">
              <span className="dirp-spinner" aria-hidden="true" />
              <span>{progressText}</span>
            </div>
          ) : null}
          {error ? (
            <div className="sheet-err" role="alert">
              {error}
            </div>
          ) : null}
          <button type="button" className="sheet-primary" onClick={handleCreate} disabled={!selectedId || creating || (tab === 'subagent' && !task.trim())}>
            {creating ? '创建中…' : tab === 'subagent' ? '启动子代理并进入会话' : '创建会话并进入聊天'}
          </button>
        </div>
      </section>
    </>
  );
}

export default NewSessionSheet;
