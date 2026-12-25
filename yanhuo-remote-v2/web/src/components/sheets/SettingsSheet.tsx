import { ThemeSelect } from '../ThemeSelect';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { SessionRecord, SessionsDebugResult } from '../../lib/types';
import type { ConfigOption } from '../../lib/viewModels';
import './sheets.css';

/**
 * 会话设置弹层(M1 设计 §6.1:modes + model/effort + 可用指令)。
 * Wave 3 增加进程诊断/恢复/强杀:诊断数据与 RPC 编排全部由调用方
 * 通过可选 props 注入,本组件只负责展示、二次确认与中文反馈。
 *
 * 模式 chips / 配置行 / 值选择小卡(底部小卡)/ 指令清单全部走 props 回调;
 * busy 期间既有设置控件禁用,顶部出现 amber 2px 不定进度条。
 * 焦点管理:打开时记录打开前焦点并移入弹层,关闭/卸载还原;
 * 值选择小卡打开时焦点移入小卡,关闭时还原到打开它的配置行;
 * Tab 圈禁随层级切换(picker 开 → 圈在小卡内;否则圈在弹层内),
 * 与"Esc 优先关小卡/强杀确认、其次关弹层"合并为单一 keydown 监听。
 */

/** 圈禁候选:容器内可聚焦且未禁用的控件(按钮/输入;隐藏目标排除)。 */
function focusableIn(root: HTMLElement): HTMLElement[] {
  return Array.from(
    root.querySelectorAll<HTMLElement>(
      'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href]',
    ),
  ).filter((el) => el.offsetWidth > 0 || el.offsetHeight > 0);
}

export interface SettingsSheetProps {
  open: boolean;
  session: SessionRecord | null;
  modeId: string | null;
  modes: { id: string; label: string }[];
  configOptions: ConfigOption[];
  availableCommands: string[];
  busy: boolean;
  onClose: () => void;
  onSetMode: (modeId: string) => void;
  onSetConfig: (optionId: string, valueId: string) => void;
  /** Wave 3:读取当前会话进程诊断;通常由调用方封装 sessions.debug RPC。 */
  onLoadDebug?: () => Promise<SessionsDebugResult>;
  /** Wave 3:尝试恢复/重连当前会话进程;通常由调用方封装 sessions.load/lazy resume。 */
  onRecoverProcess?: () => void | Promise<void>;
  /** Wave 3:强杀当前会话进程树;调用前本组件会先完成二次确认。 */
  onKillProcess?: () => void | Promise<void>;
}

const closeIcon = (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M18 6 6 18" />
    <path d="m6 6 12 12" />
  </svg>
);

const chevronIcon = (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="m9 18 6-6-6-6" />
  </svg>
);

const checkIcon = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M20 6 9 17l-5-5" />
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

const copyIcon = (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect width="14" height="14" x="8" y="8" rx="2" />
    <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
  </svg>
);

function describeError(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) {
    return `${fallback}:${error.message}`;
  }
  if (typeof error === 'string' && error.trim()) {
    return `${fallback}:${error}`;
  }
  return `${fallback},请稍后重试。`;
}

function formatUnixMs(value: number | undefined): string {
  if (!value || !Number.isFinite(value)) {
    return '—';
  }
  return new Date(value).toLocaleString('zh-CN', { hour12: false });
}

function processStateText(debug: SessionsDebugResult): string {
  if (debug.running) {
    return '运行中';
  }
  switch (debug.processState) {
    case 'not_started':
      return '未启动';
    case 'starting':
      return '启动中';
    case 'running':
      return '运行中';
    case 'exited':
      return '已退出';
    default:
      return debug.processState || '未知';
  }
}

function processStateClass(debug: SessionsDebugResult): string {
  if (debug.running || debug.processState === 'running') {
    return 'sheet-debug-state running';
  }
  if (debug.processState === 'starting') {
    return 'sheet-debug-state starting';
  }
  return 'sheet-debug-state stopped';
}

async function copyPlainText(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 继续走 execCommand 兼容路径。
    }
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', 'true');
  textarea.style.position = 'fixed';
  textarea.style.left = '-9999px';
  textarea.style.top = '0';
  document.body.appendChild(textarea);
  textarea.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
}

export function SettingsSheet({
  open,
  session,
  modeId,
  modes,
  configOptions,
  availableCommands,
  busy,
  onClose,
  onSetMode,
  onSetConfig,
  onLoadDebug,
  onRecoverProcess,
  onKillProcess,
}: SettingsSheetProps) {
  const [pickerOption, setPickerOption] = useState<ConfigOption | null>(null);
  const [debug, setDebug] = useState<SessionsDebugResult | null>(null);
  const [debugLoading, setDebugLoading] = useState(false);
  const [debugError, setDebugError] = useState<string | null>(null);
  const [processAction, setProcessAction] = useState<'idle' | 'recover' | 'kill'>('idle');
  const [processFeedback, setProcessFeedback] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const [killConfirmOpen, setKillConfirmOpen] = useState(false);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const killConfirmTitleId = useId();
  const killConfirmTextId = useId();

  const rootRef = useRef<HTMLElement | null>(null);
  const pickerRef = useRef<HTMLDivElement | null>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const pickerOpenerRef = useRef<HTMLElement | null>(null);
  const killTriggerButtonRef = useRef<HTMLButtonElement | null>(null);
  const killConfirmButtonRef = useRef<HTMLButtonElement | null>(null);
  const restoreKillTriggerFocusRef = useRef(false);
  const onCloseRef = useRef(onClose);
  const pickerOpenRef = useRef(false);
  const killConfirmOpenRef = useRef(false);
  const onLoadDebugRef = useRef(onLoadDebug);
  const onRecoverProcessRef = useRef(onRecoverProcess);
  const onKillProcessRef = useRef(onKillProcess);
  const debugRequestSeqRef = useRef(0);
  const copyTimerRef = useRef<number | null>(null);

  const diagnosticsOffered = Boolean(onLoadDebug || onRecoverProcess || onKillProcess);
  const debugLoadAvailable = Boolean(onLoadDebug);
  const actionBusy = processAction !== 'idle';
  const sessionId = session?.id ?? null;

  /* 每次打开重置值选择小卡、强杀确认与诊断快照。 */
  useEffect(() => {
    if (open) {
      setPickerOption(null);
      setKillConfirmOpen(false);
      restoreKillTriggerFocusRef.current = false;
      setProcessFeedback(null);
      setCopyState('idle');
      setDebug(null);
      setDebugError(null);
    }
  }, [open, sessionId]);

  /* 回调/小卡/确认框开合状态最新化:App 传入的回调常是内联箭头,
   * 用 ref 供稳定监听读取,焦点/圈禁 effect 只随 open 变化重跑。 */
  useEffect(() => {
    onCloseRef.current = onClose;
    onLoadDebugRef.current = onLoadDebug;
    onRecoverProcessRef.current = onRecoverProcess;
    onKillProcessRef.current = onKillProcess;
    pickerOpenRef.current = pickerOption !== null;
    killConfirmOpenRef.current = killConfirmOpen;
  });

  const loadDebug = useCallback(async () => {
    const loader = onLoadDebugRef.current;
    if (!loader) {
      setDebugError('当前连接未提供进程诊断接口。');
      return;
    }
    const requestSeq = ++debugRequestSeqRef.current;
    setDebugLoading(true);
    setDebugError(null);
    try {
      const result = await loader();
      if (requestSeq === debugRequestSeqRef.current) {
        setDebug(result);
      }
    } catch (error) {
      if (requestSeq === debugRequestSeqRef.current) {
        setDebugError(describeError(error, '诊断信息加载失败'));
      }
    } finally {
      if (requestSeq === debugRequestSeqRef.current) {
        setDebugLoading(false);
      }
    }
  }, []);

  /* 打开时立即读取一次诊断;若诊断能力在打开后才注入,也会补一次。
   * 依赖布尔能力而非回调 identity,避免父组件内联箭头导致重复轮询。 */
  useEffect(() => {
    if (!open || !debugLoadAvailable) {
      return undefined;
    }
    void loadDebug();
    return () => {
      debugRequestSeqRef.current += 1;
      setDebugLoading(false);
    };
  }, [open, debugLoadAvailable, loadDebug, sessionId]);

  /* 焦点管理:打开时记录打开前焦点(document.activeElement)并移入弹层;
   * 关闭/卸载时还原(prev 已随视图卸载则跳过) */
  useEffect(() => {
    if (!open) {
      return;
    }
    if (document.activeElement instanceof HTMLElement) {
      prevFocusRef.current = document.activeElement;
    }
    rootRef.current?.focus();
    return () => {
      const prev = prevFocusRef.current;
      prevFocusRef.current = null;
      if (prev && prev.isConnected) {
        prev.focus();
      }
    };
  }, [open]);

  /* Esc(优先关小卡/强杀确认,其次关弹层)+ Tab 圈禁,合并为单一 keydown 监听:
   * 小卡打开时圈在其内(其后被 scrim 遮住的配置行不可达),否则圈在弹层内。 */
  useEffect(() => {
    if (!open) {
      return;
    }
    function handleKey(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        if (pickerOpenRef.current) {
          setPickerOption(null);
        } else if (killConfirmOpenRef.current) {
          setKillConfirmOpen(false);
        } else {
          onCloseRef.current();
        }
        return;
      }
      if (event.key !== 'Tab') {
        return;
      }
      const scope = (pickerOpenRef.current ? pickerRef.current : null) ?? rootRef.current;
      if (!scope) {
        return;
      }
      const focusables = focusableIn(scope);
      if (focusables.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !scope.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !scope.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    }
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [open]);

  /* 小卡焦点:打开时移入小卡;关闭(Esc/选中/scrim 点击)时还原到打开它的配置行。 */
  useEffect(() => {
    if (pickerOption !== null) {
      pickerRef.current?.focus();
    } else {
      const opener = pickerOpenerRef.current;
      pickerOpenerRef.current = null;
      if (opener && opener.isConnected) {
        opener.focus();
      }
    }
  }, [pickerOption]);

  /* 强杀二次确认出现时,把焦点移到真正的确认按钮;取消/完成后还原到
   * 原触发按钮,避免焦点跌落回 document.body。 */
  useEffect(() => {
    if (killConfirmOpen) {
      killConfirmButtonRef.current?.focus();
      return;
    }
    if (restoreKillTriggerFocusRef.current && !actionBusy) {
      restoreKillTriggerFocusRef.current = false;
      killTriggerButtonRef.current?.focus();
    }
  }, [killConfirmOpen, actionBusy]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  if (!open) {
    return null;
  }

  function currentValueLabel(option: ConfigOption): string {
    if (!option.currentId) {
      return '未设置';
    }
    return option.values.find((value) => value.id === option.currentId)?.label ?? option.currentId;
  }

  function handlePick(optionId: string, valueId: string) {
    onSetConfig(optionId, valueId);
    setPickerOption(null);
  }

  async function handleProcessAction(kind: 'recover' | 'kill') {
    if (actionBusy) {
      return;
    }
    const action = kind === 'recover' ? onRecoverProcessRef.current : onKillProcessRef.current;
    if (!action) {
      setProcessFeedback({ kind: 'error', text: kind === 'recover' ? '当前连接未提供恢复进程接口。' : '当前连接未提供强杀进程接口。' });
      return;
    }
    setProcessAction(kind);
    setProcessFeedback(null);
    try {
      await action();
      setKillConfirmOpen(false);
      setProcessFeedback(kind === 'recover'
        ? { kind: 'success', text: '恢复进程请求已完成。' }
        : { kind: 'success', text: '强杀进程请求已完成。' });
      if (onLoadDebugRef.current) {
        await loadDebug();
      }
    } catch (error) {
      setProcessFeedback({
        kind: 'error',
        text: describeError(error, kind === 'recover' ? '恢复进程失败' : '强杀进程失败'),
      });
    } finally {
      setProcessAction('idle');
    }
  }

  async function handleCopyStderr() {
    const stderr = debug?.stderrTail ?? '';
    if (!stderr) {
      return;
    }
    const copied = await copyPlainText(stderr);
    setCopyState(copied ? 'copied' : 'failed');
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => setCopyState('idle'), 1600);
  }

  const pendingApprovals = debug?.pendingApprovals ?? [];
  const stderrTail = debug?.stderrTail ?? '';

  return (
    <>
      <div className="sheet-backdrop" onClick={onClose} aria-hidden="true" />
      <section
        className="sheet-root"
        role="dialog"
        aria-modal="true"
        aria-label="会话设置"
        ref={rootRef}
        tabIndex={-1}
      >
        {busy ? <div className="sheet-busy" aria-hidden="true" /> : null}
        <div className="sheet-grab" aria-hidden="true" />
        <div className="sheet-head">
          <div className="sheet-title">会话设置</div>
          <button type="button" className="sheet-close" onClick={onClose} aria-label="关闭" title="关闭">
            {closeIcon}
          </button>
        </div>
        <div className="sheet-body">
          <ThemeSelect />
          {session ? (
            <div className="sheet-session">
              <div className="sheet-session-title">{session.title || '未命名会话'}</div>
              <div className="sheet-session-meta">
                {session.profileId ? <span className="sheet-pill">{session.profileId}</span> : null}
                {session.activeModel ? <span className="sheet-model">{session.activeModel}</span> : null}
              </div>
            </div>
          ) : (
            <div className="sheet-note">当前未打开会话,以下设置写入可能不会生效。</div>
          )}
          <div className="sheet-section">
            <div className="sheet-section-title">模式</div>
            <div className="sheet-mode-chips" role="group" aria-label="模式">
              {modes.length === 0 ? (
                <span className="sheet-faint-note">尚未收到模式列表。</span>
              ) : (
                modes.map((mode) => (
                  <button
                    type="button"
                    key={mode.id}
                    className={`sheet-mode-chip${mode.id === modeId ? ' sheet-mode-current' : ''}`}
                    disabled={busy}
                    aria-pressed={mode.id === modeId}
                    onClick={() => onSetMode(mode.id)}
                  >
                    {mode.label}
                  </button>
                ))
              )}
            </div>
          </div>
          <div className="sheet-section">
            <div className="sheet-section-title">配置</div>
            {configOptions.length === 0 ? (
              <span className="sheet-faint-note">尚未收到配置项。</span>
            ) : (
              <div className="sheet-cfg-list">
                {configOptions.map((option) => (
                  <button
                    type="button"
                    key={option.id}
                    className="sheet-cfg-row"
                    disabled={busy}
                    aria-haspopup="dialog"
                    onClick={(e) => {
                      pickerOpenerRef.current = e.currentTarget;
                      setPickerOption(option);
                    }}
                  >
                    <span className="sheet-cfg-main">
                      <span className="sheet-cfg-label">{option.label}</span>
                    </span>
                    <span className="sheet-cfg-chip">{currentValueLabel(option)}</span>
                    <span className="sheet-cfg-chev" aria-hidden="true">
                      {chevronIcon}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="sheet-section">
            <div className="sheet-section-title">可用指令</div>
            {availableCommands.length === 0 ? (
              <span className="sheet-faint-note">当前会话暂无可用快捷命令。</span>
            ) : (
              <div className="sheet-cmd-list">
                {availableCommands.map((command) => (
                  <div key={command} className="sheet-cmd-row">
                    <code>{command}</code>
                  </div>
                ))}
              </div>
            )}
          </div>

          {diagnosticsOffered ? (
            <div className="sheet-section">
              <div className="sheet-section-head">
                <div className="sheet-section-title">进程诊断</div>
                <button
                  type="button"
                  className="sheet-icon-button"
                  onClick={() => void loadDebug()}
                  disabled={!onLoadDebug || debugLoading || actionBusy}
                  aria-label="刷新进程诊断"
                  title="刷新进程诊断"
                >
                  <span className={debugLoading ? 'sheet-spinning' : undefined} aria-hidden="true">{refreshIcon}</span>
                  <span>刷新</span>
                </button>
              </div>

              {!onLoadDebug ? (
                <div className="sheet-faint-note">当前连接未提供诊断读取接口。</div>
              ) : null}
              {debugError ? <div className="sheet-error" role="alert">{debugError}</div> : null}
              {debugLoading && !debug ? (
                <div className="sheet-loading-placeholder sheet-loading-inline">
                  <span className="sheet-loading-dot" aria-hidden="true" />
                  正在读取进程诊断…
                </div>
              ) : null}

              {debug ? (
                <div className="sheet-debug-card">
                  <div className="sheet-debug-grid">
                    <div className="sheet-debug-item">
                      <span className="sheet-debug-label">运行态</span>
                      <span className={processStateClass(debug)}>{processStateText(debug)}</span>
                    </div>
                    <div className="sheet-debug-item">
                      <span className="sheet-debug-label">PID</span>
                      <span className="sheet-debug-value mono">{debug.pid ?? '—'}</span>
                    </div>
                    <div className="sheet-debug-item">
                      <span className="sheet-debug-label">代理</span>
                      <span className="sheet-debug-value">{debug.agentName || debug.agentId || '未知代理'}</span>
                    </div>
                    <div className="sheet-debug-item">
                      <span className="sheet-debug-label">协议版本</span>
                      <span className="sheet-debug-value mono">{debug.protocolVersion || '—'}</span>
                    </div>
                    <div className="sheet-debug-item">
                      <span className="sheet-debug-label">启动时间</span>
                      <span className="sheet-debug-value">{formatUnixMs(debug.startedAt)}</span>
                    </div>
                    <div className="sheet-debug-item">
                      <span className="sheet-debug-label">待审批</span>
                      <span className="sheet-debug-value mono">{pendingApprovals.length} 项</span>
                    </div>
                    <div className="sheet-debug-item sheet-debug-wide">
                      <span className="sheet-debug-label">活动 Turn</span>
                      <span className="sheet-debug-value mono">{debug.activeTurnId || '—'}</span>
                    </div>
                  </div>

                  {pendingApprovals.length > 0 ? (
                    <ul className="sheet-debug-approvals" aria-label="待审批列表">
                      {pendingApprovals.slice(0, 3).map((approval, index) => (
                        <li key={approval.approvalId || `${String(approval.requestId ?? 'approval')}:${index}`}>
                          {approval.title || '未命名审批'}
                        </li>
                      ))}
                      {pendingApprovals.length > 3 ? <li>另有 {pendingApprovals.length - 3} 项…</li> : null}
                    </ul>
                  ) : null}

                  <div className="sheet-stderr-head">
                    <span className="sheet-debug-label">stderr 尾部</span>
                    <button
                      type="button"
                      className="sheet-icon-button"
                      onClick={() => void handleCopyStderr()}
                      disabled={!stderrTail}
                      aria-label="复制 stderr 尾部"
                      title="复制 stderr 尾部"
                    >
                      <span aria-hidden="true">{copyState === 'copied' ? checkIcon : copyIcon}</span>
                      <span>{copyState === 'copied' ? '已复制' : copyState === 'failed' ? '复制失败' : '复制'}</span>
                    </button>
                  </div>
                  {stderrTail ? (
                    <pre className="sheet-stderr" tabIndex={0}>{stderrTail}</pre>
                  ) : (
                    <div className="sheet-stderr-empty">暂无 stderr 输出。</div>
                  )}
                </div>
              ) : null}

              <div className="sheet-process-actions">
                <button
                  type="button"
                  className="sheet-secondary sheet-action-button"
                  disabled={!onRecoverProcess || !session || actionBusy}
                  onClick={() => void handleProcessAction('recover')}
                >
                  {processAction === 'recover' ? '正在恢复…' : '恢复进程'}
                </button>
                {!killConfirmOpen ? (
                  <button
                    type="button"
                    className="sheet-danger sheet-action-button"
                    disabled={!onKillProcess || !session || actionBusy}
                    onClick={() => {
                      restoreKillTriggerFocusRef.current = true;
                      setKillConfirmOpen(true);
                    }}
                    ref={killTriggerButtonRef}
                  >
                    强杀进程…
                  </button>
                ) : null}
              </div>

              {killConfirmOpen ? (
                <div
                  className="sheet-confirm-box"
                  role="alertdialog"
                  aria-labelledby={killConfirmTitleId}
                  aria-describedby={killConfirmTextId}
                >
                  <div className="sheet-confirm-title" id={killConfirmTitleId}>确认强杀当前进程?</div>
                  <div className="sheet-confirm-text" id={killConfirmTextId}>
                    将终止整个代理进程树;正在运行的 Turn 会失败,但会话记录与聊天历史会保留。此操作不可撤销。
                  </div>
                  <div className="sheet-confirm-actions">
                    <button
                      type="button"
                      className="sheet-secondary sheet-action-button"
                      disabled={actionBusy}
                      onClick={() => setKillConfirmOpen(false)}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="sheet-danger-solid sheet-action-button"
                      disabled={actionBusy}
                      onClick={() => void handleProcessAction('kill')}
                      ref={killConfirmButtonRef}
                    >
                      {processAction === 'kill' ? '正在强杀…' : '确认强杀'}
                    </button>
                  </div>
                </div>
              ) : null}

              {processFeedback ? (
                <div className={processFeedback.kind === 'success' ? 'sheet-inline-success' : 'sheet-error'} role={processFeedback.kind === 'success' ? 'status' : 'alert'}>
                  {processFeedback.text}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
        {pickerOption ? (
          <>
            <div className="sheet-picker-scrim" onClick={() => setPickerOption(null)} aria-hidden="true" />
            <div
              className="sheet-picker"
              role="dialog"
              aria-label={`选择${pickerOption.label}`}
              ref={pickerRef}
              tabIndex={-1}
            >
              <div className="sheet-picker-title">{pickerOption.label}</div>
              <div className="sheet-picker-list">
                {pickerOption.values.length === 0 ? (
                  <div className="sheet-picker-empty">暂无可选值</div>
                ) : (
                  pickerOption.values.map((value) => (
                    <button
                      type="button"
                      key={value.id}
                      className="sheet-picker-item"
                      disabled={busy}
                      aria-pressed={value.id === pickerOption.currentId}
                      onClick={() => handlePick(pickerOption.id, value.id)}
                    >
                      <span className="sheet-picker-label">{value.label}</span>
                      {value.id === pickerOption.currentId ? (
                        <span className="sheet-picker-check" aria-hidden="true">
                          {checkIcon}
                        </span>
                      ) : null}
                    </button>
                  ))
                )}
              </div>
            </div>
          </>
        ) : null}
      </section>
    </>
  );
}

export default SettingsSheet;
