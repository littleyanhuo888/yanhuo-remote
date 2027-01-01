import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useFocusTrap } from '../hooks/useFocusTrap';
import {
  TERMINAL_TRANSCRIPT_MAX_CHARS,
  createHostTerminalClient,
} from '../lib/terminal/hostTerminalClient';
import type {
  TerminalClient,
  TerminalSessionSummary,
  TerminalSnapshotResult,
  TerminalTranscriptResult,
} from '../lib/terminal/hostTerminalClient';
import { CloudProcedureMissingError } from '../lib/transport/cloud';
import '../components/sheets/sheets.css';

/**
 * 云端终端弹层(RFC §5.3)。
 *
 * 输出刷新只走 snapshot/transcript 轮询;每次打开、切换 workspace、切换终端或手动
 * 刷新都递增 generation,慢响应即使后返回也不会写入新一代 UI(防串台)。
 */

export interface CloudTerminalSheetProps {
  open: boolean;
  onClose: () => void;
  hostId: string;
  /** terminal.createSession / workspace-scoped IO 的必需上下文;空串时明确降级为不可用。 */
  workspaceId: string;
  workspaceLabel?: string;
  /** 测试与上层可注入 fake;缺省使用 hostTrpc 的真实 host terminal router。 */
  client?: TerminalClient;
  /** 会话列表轮询;0 或负数关闭自动轮询。 */
  listPollIntervalMs?: number;
  /** 输出轮询;0 或负数关闭自动轮询。 */
  outputPollIntervalMs?: number;
  snapshotMaxLines?: number;
  /** host schema 是 maxChars(上限 36,000),不是精确字节数。 */
  transcriptMaxChars?: number;
}

type OutputMode = 'snapshot' | 'transcript';
type BusyAction = 'create' | 'send' | 'write' | 'kill' | null;

const DEFAULT_LIST_POLL_MS = 5_000;
const DEFAULT_OUTPUT_POLL_MS = 1_500;
const DEFAULT_SNAPSHOT_LINES = 160;
const DEFAULT_TRANSCRIPT_CHARS = 12_000;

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

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : '操作失败，请稍后重试。';
}

function isMissingTerminalProcedure(error: unknown, procedure: string): boolean {
  // hostTrpc 在调用点已经知道 procedure;CloudProcedureMissingError 本身就是
  // “本次调用的过程不存在”的分类,不要再要求 error.path 字符串完全同形。
  if (error instanceof CloudProcedureMissingError) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error ?? '');
  return message.includes(procedure) && /no\s+.*procedure\s+found\s+on\s+path|主机不支持该功能/i.test(message);
}

function unsupportedProcedureText(procedure: string, noun: string): string {
  return `主机版本不支持 ${procedure}(${noun});已停止该项自动轮询。升级主机端后点“刷新”重试。`;
}

function terminalTitle(session: TerminalSessionSummary): string {
  return session.title || session.customTitle || session.terminalId;
}

function shortTerminalId(terminalId: string): string {
  return terminalId.length <= 14 ? terminalId : `${terminalId.slice(0, 8)}…${terminalId.slice(-4)}`;
}

function transcriptSourceLabel(source: string): string {
  switch (source) {
    case 'harness':
      return '代理原生记录';
    case 'stream':
      return 'PTY 输出流';
    case 'screen':
      return '当前屏幕';
    default:
      return source || '未知来源';
  }
}

function encodeControlLetter(letter: string): string {
  const upper = letter.toUpperCase();
  const code = upper.charCodeAt(0);
  return code >= 65 && code <= 90 ? String.fromCharCode(code - 64) : letter;
}

function encodeNamedKey(key: string, ctrl: boolean): string {
  switch (key) {
    case 'Escape':
      return '\x1b';
    case 'Tab':
      return '\t';
    case 'Enter':
      return '\r';
    case 'Backspace':
      return '\x7f';
    case 'ArrowUp':
      return ctrl ? '\x1b[1;5A' : '\x1b[A';
    case 'ArrowDown':
      return ctrl ? '\x1b[1;5B' : '\x1b[B';
    case 'ArrowRight':
      return ctrl ? '\x1b[1;5C' : '\x1b[C';
    case 'ArrowLeft':
      return ctrl ? '\x1b[1;5D' : '\x1b[D';
    default:
      return '';
  }
}

const terminalOutputStyle: CSSProperties = {
  minHeight: 180,
  maxHeight: 300,
  overflow: 'auto',
  overscrollBehavior: 'contain',
  WebkitOverflowScrolling: 'touch',
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  userSelect: 'text',
  fontFamily: 'var(--mono)',
  fontSize: 11,
  lineHeight: 1.5,
  background: 'var(--bg-deep)',
  color: 'var(--fg)',
  border: '1px solid var(--border)',
  borderRadius: 12,
  padding: 10,
  margin: '8px 0 0',
  outlineOffset: 2,
};

const sessionStripStyle: CSSProperties = {
  display: 'flex',
  gap: 6,
  overflowX: 'auto',
  overflowY: 'hidden',
  padding: '2px 0 6px',
  scrollbarWidth: 'none',
};

const keyBarStyle: CSSProperties = {
  display: 'flex',
  gap: 6,
  overflowX: 'auto',
  overflowY: 'hidden',
  padding: '0 0 7px',
  scrollbarWidth: 'none',
};

const keyButtonStyle: CSSProperties = {
  minWidth: 44,
  flex: '0 0 auto',
  fontFamily: 'var(--mono)',
};

const inputRowStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr) auto auto',
  gap: 7,
  alignItems: 'end',
};

const smallMetaStyle: CSSProperties = {
  color: 'var(--faint)',
  fontSize: 11,
  lineHeight: 1.5,
};

export function CloudTerminalSheet({
  open,
  onClose,
  hostId,
  workspaceId,
  workspaceLabel,
  client,
  listPollIntervalMs = DEFAULT_LIST_POLL_MS,
  outputPollIntervalMs = DEFAULT_OUTPUT_POLL_MS,
  snapshotMaxLines = DEFAULT_SNAPSHOT_LINES,
  transcriptMaxChars = DEFAULT_TRANSCRIPT_CHARS,
}: CloudTerminalSheetProps) {
  const terminalClient = useMemo(() => client ?? createHostTerminalClient(hostId), [client, hostId]);
  const effectiveTranscriptChars = Math.max(1, Math.min(TERMINAL_TRANSCRIPT_MAX_CHARS, Math.floor(transcriptMaxChars)));
  // Escape 语义分层:输出区(pre)聚焦时 Esc 编码  发给 PTY(vim/fzf 需要),
  // 其 handler 已 stopPropagation——sheet 根的冒泡监听自然收不到,不会误关;
  // 其余区域 Esc 正常关 sheet。capture 阶段的 focus trap 内建 Esc 必须先禁用,
  // 否则 document capture 永远抢在目标 handler 之前,stopPropagation 无效。
  const focusTrap = useFocusTrap<HTMLElement>({ active: open, onClose, closeOnEscape: false });

  const [sessions, setSessions] = useState<TerminalSessionSummary[]>([]);
  const [selectedTerminalId, setSelectedTerminalId] = useState('');
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [listUnsupported, setListUnsupported] = useState(false);
  const [outputMode, setOutputMode] = useState<OutputMode>('snapshot');
  const [outputUnsupported, setOutputUnsupported] = useState<Record<OutputMode, boolean>>({ snapshot: false, transcript: false });
  const [snapshot, setSnapshot] = useState<TerminalSnapshotResult | null>(null);
  const [transcript, setTranscript] = useState<TerminalTranscriptResult | null>(null);
  const [outputLoading, setOutputLoading] = useState(false);
  const [outputError, setOutputError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<BusyAction>(null);
  const [initialCommand, setInitialCommand] = useState('');
  const [inputText, setInputText] = useState('');
  const [ctrlArmed, setCtrlArmed] = useState(false);
  const [confirmingKill, setConfirmingKill] = useState(false);
  const [refreshToken, setRefreshToken] = useState(0);

  const generationRef = useRef(0);
  const listSeqRef = useRef(0);
  const outputGenerationRef = useRef(0);
  const outputSeqRef = useRef(0);
  const appliedOutputSeqRef = useRef(0);
  const listUnsupportedRef = useRef(false);
  const outputUnsupportedRef = useRef<Record<OutputMode, boolean>>({ snapshot: false, transcript: false });

  const selectedSession = sessions.find((session) => session.terminalId === selectedTerminalId) ?? null;
  const hasWorkspace = workspaceId.trim().length > 0;
  const activeOutputUnsupported = outputUnsupported[outputMode];

  const bumpOutputRefresh = useCallback(() => {
    setRefreshToken((value) => value + 1);
  }, []);

  const loadSessions = useCallback(async (generation: number, quiet = false) => {
    if (!hasWorkspace) {
      setSessions([]);
      setSelectedTerminalId('');
      return;
    }
    const seq = ++listSeqRef.current;
    if (!quiet) {
      setListLoading(true);
    }
    try {
      const rows = await terminalClient.list(workspaceId);
      if (generationRef.current !== generation || seq !== listSeqRef.current) {
        return;
      }
      setSessions(rows);
      listUnsupportedRef.current = false;
      setListUnsupported(false);
      setListError(null);
      setSelectedTerminalId((current) => {
        if (current && rows.some((session) => session.terminalId === current)) {
          return current;
        }
        return rows[0]?.terminalId ?? '';
      });
    } catch (error) {
      if (generationRef.current === generation && seq === listSeqRef.current) {
        if (isMissingTerminalProcedure(error, 'terminal.list')) {
          listUnsupportedRef.current = true;
          setListUnsupported(true);
          setListError(unsupportedProcedureText('terminal.list', '终端列表'));
        } else {
          setListError(errorText(error));
        }
      }
    } finally {
      if (generationRef.current === generation && seq === listSeqRef.current) {
        setListLoading(false);
      }
    }
  }, [hasWorkspace, terminalClient, workspaceId]);

  /* 会话列表生命周期:open/workspace/host client 构成一代;关闭或切换后立即作废旧响应。 */
  useEffect(() => {
    if (!open) {
      return undefined;
    }
    const generation = ++generationRef.current;
    setSessions([]);
    setSelectedTerminalId('');
    setSnapshot(null);
    setTranscript(null);
    setListError(null);
    listUnsupportedRef.current = false;
    setListUnsupported(false);
    outputUnsupportedRef.current = { snapshot: false, transcript: false };
    setOutputUnsupported(outputUnsupportedRef.current);
    setOutputError(null);
    setActionError(null);
    setConfirmingKill(false);
    setCtrlArmed(false);
    void loadSessions(generation);
    let timer: number | undefined;
    if (listPollIntervalMs > 0) {
      timer = window.setInterval(() => {
        if (!listUnsupportedRef.current) {
          void loadSessions(generation, true);
        }
      }, listPollIntervalMs);
    }
    return () => {
      if (generationRef.current === generation) {
        generationRef.current += 1;
      }
      listSeqRef.current += 1;
      if (timer !== undefined) {
        window.clearInterval(timer);
      }
    };
  }, [open, loadSessions, listPollIntervalMs]);

  /* 切换终端时立即清空旧输出;即使慢响应尚未返回,界面上也不会混显。 */
  useEffect(() => {
    setSnapshot(null);
    setTranscript(null);
    setOutputError(null);
    setConfirmingKill(false);
    setCtrlArmed(false);
  }, [selectedTerminalId]);

  /* 输出轮询:outputGeneration + sequence 双重护栏。前者防跨终端/跨打开串台,
   * 后者防同一代内慢轮询覆盖新轮询。 */
  useEffect(() => {
    if (!open || !selectedTerminalId || !hasWorkspace || outputUnsupportedRef.current[outputMode]) {
      return undefined;
    }
    const generation = ++outputGenerationRef.current;
    let first = true;

    const tick = async () => {
      if (outputUnsupportedRef.current[outputMode]) {
        return;
      }
      const seq = ++outputSeqRef.current;
      if (first) {
        setOutputLoading(true);
      }
      try {
        if (outputMode === 'snapshot') {
          const result = await terminalClient.snapshot({
            terminalId: selectedTerminalId,
            workspaceId,
            maxLines: snapshotMaxLines,
          });
          if (
            outputGenerationRef.current !== generation
            || seq !== outputSeqRef.current
            || seq < appliedOutputSeqRef.current
          ) {
            return;
          }
          appliedOutputSeqRef.current = seq;
          setSnapshot(result);
          setTranscript(null);
          setOutputError(null);
        } else {
          const result = await terminalClient.transcript({
            terminalId: selectedTerminalId,
            workspaceId,
            maxChars: effectiveTranscriptChars,
          });
          if (
            outputGenerationRef.current !== generation
            || seq !== outputSeqRef.current
            || seq < appliedOutputSeqRef.current
          ) {
            return;
          }
          appliedOutputSeqRef.current = seq;
          setTranscript(result);
          setSnapshot(null);
          setOutputError(null);
        }
      } catch (error) {
        if (outputGenerationRef.current === generation && seq === outputSeqRef.current) {
          const procedure = outputMode === 'snapshot' ? 'terminal.snapshot' : 'terminal.transcript';
          if (isMissingTerminalProcedure(error, procedure)) {
            outputUnsupportedRef.current = { ...outputUnsupportedRef.current, [outputMode]: true };
            setOutputUnsupported(outputUnsupportedRef.current);
            setOutputError(unsupportedProcedureText(procedure, outputMode === 'snapshot' ? '屏幕快照' : '输出记录'));
          } else {
            setOutputError(errorText(error));
          }
        }
      } finally {
        if (outputGenerationRef.current === generation && seq === outputSeqRef.current) {
          first = false;
          setOutputLoading(false);
        }
      }
    };

    void tick();
    let timer: number | undefined;
    if (outputPollIntervalMs > 0) {
      timer = window.setInterval(() => {
        void tick();
      }, outputPollIntervalMs);
    }
    return () => {
      if (outputGenerationRef.current === generation) {
        outputGenerationRef.current += 1;
      }
      outputSeqRef.current += 1;
      if (timer !== undefined) {
        window.clearInterval(timer);
      }
    };
  }, [
    open,
    selectedTerminalId,
    hasWorkspace,
    workspaceId,
    terminalClient,
    outputMode,
    outputUnsupported,
    snapshotMaxLines,
    effectiveTranscriptChars,
    outputPollIntervalMs,
    refreshToken,
  ]);

  const handleRefreshAll = useCallback(() => {
    // 手动刷新同时充当“主机已升级”的能力重探;自动轮询不会反复打缺失过程。
    listUnsupportedRef.current = false;
    setListUnsupported(false);
    outputUnsupportedRef.current = { snapshot: false, transcript: false };
    setOutputUnsupported(outputUnsupportedRef.current);
    void loadSessions(generationRef.current);
    bumpOutputRefresh();
  }, [loadSessions, bumpOutputRefresh]);

  const handleCreate = useCallback(async () => {
    if (!hasWorkspace || busyAction) {
      return;
    }
    const generation = generationRef.current;
    setBusyAction('create');
    setActionError(null);
    try {
      const command = initialCommand.trim();
      const result = await terminalClient.create({
        workspaceId,
        initialCommand: command || undefined,
        cols: 80,
        rows: 24,
      });
      if (generationRef.current !== generation) {
        return;
      }
      setInitialCommand('');
      setSelectedTerminalId(result.terminalId);
      await loadSessions(generation, true);
    } catch (error) {
      if (generationRef.current === generation) {
        setActionError(errorText(error));
      }
    } finally {
      setBusyAction(null);
    }
  }, [busyAction, hasWorkspace, initialCommand, terminalClient, workspaceId, loadSessions]);

  const writeRaw = useCallback((data: string) => {
    if (!selectedTerminalId || !hasWorkspace || !data) {
      return;
    }
    const terminalId = selectedTerminalId;
    void terminalClient.writeInput({ terminalId, workspaceId, data }).then(() => {
      bumpOutputRefresh();
    }).catch((error) => {
      setActionError(errorText(error));
    });
  }, [selectedTerminalId, hasWorkspace, terminalClient, workspaceId, bumpOutputRefresh]);

  const handleWriteButton = useCallback(async () => {
    if (!inputText || !selectedTerminalId || busyAction) {
      return;
    }
    setBusyAction('write');
    setActionError(null);
    try {
      await terminalClient.writeInput({
        terminalId: selectedTerminalId,
        workspaceId,
        data: inputText,
      });
      bumpOutputRefresh();
    } catch (error) {
      setActionError(errorText(error));
    } finally {
      setBusyAction(null);
    }
  }, [inputText, selectedTerminalId, busyAction, terminalClient, workspaceId, bumpOutputRefresh]);

  const handleSend = useCallback(async () => {
    const text = inputText;
    if (!text.trim() || !selectedTerminalId || busyAction) {
      return;
    }
    setBusyAction('send');
    setActionError(null);
    try {
      await terminalClient.send({
        terminalId: selectedTerminalId,
        workspaceId,
        text,
        submit: true,
      });
      setInputText('');
      bumpOutputRefresh();
    } catch (error) {
      setActionError(errorText(error));
    } finally {
      setBusyAction(null);
    }
  }, [inputText, selectedTerminalId, busyAction, terminalClient, workspaceId, bumpOutputRefresh]);

  const handleKill = useCallback(async () => {
    if (!selectedTerminalId || busyAction) {
      return;
    }
    const terminalId = selectedTerminalId;
    const generation = generationRef.current;
    setBusyAction('kill');
    setActionError(null);
    try {
      await terminalClient.kill({ terminalId, workspaceId, closePanes: false });
      if (generationRef.current !== generation) {
        return;
      }
      setConfirmingKill(false);
      setSelectedTerminalId('');
      setSnapshot(null);
      setTranscript(null);
      await loadSessions(generation, true);
    } catch (error) {
      if (generationRef.current === generation) {
        setActionError(errorText(error));
      }
    } finally {
      setBusyAction(null);
    }
  }, [selectedTerminalId, busyAction, terminalClient, workspaceId, loadSessions]);

  const pressKeyBar = useCallback((key: string) => {
    if (key === 'Ctrl') {
      setCtrlArmed((armed) => !armed);
      return;
    }
    if (key === 'c' || key === 'd' || key === 'z') {
      writeRaw(encodeControlLetter(key));
      setCtrlArmed(false);
      return;
    }
    const encoded = encodeNamedKey(key, ctrlArmed);
    if (encoded) {
      writeRaw(encoded);
    }
    if (ctrlArmed) {
      setCtrlArmed(false);
    }
  }, [ctrlArmed, writeRaw]);

  const handleOutputKeyDown = useCallback((event: ReactKeyboardEvent<HTMLElement>) => {
    if (!selectedTerminalId) {
      return;
    }
    const ctrl = ctrlArmed || event.ctrlKey;
    let data = encodeNamedKey(event.key, ctrl);
    if (!data && event.key.length === 1 && !event.metaKey && !event.altKey) {
      data = ctrl ? encodeControlLetter(event.key) : event.key;
    }
    if (!data) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    writeRaw(data);
    if (ctrlArmed) {
      setCtrlArmed(false);
    }
  }, [selectedTerminalId, ctrlArmed, writeRaw]);

  if (!open) {
    return null;
  }

  const outputText = outputMode === 'snapshot' ? snapshot?.text ?? '' : transcript?.text ?? '';
  const transcriptMarkedTruncated = Boolean(transcript?.text.startsWith('[earlier output omitted]'));
  const outputTitle = outputMode === 'snapshot'
    ? `屏幕快照${snapshot ? ` · ${snapshot.cols}×${snapshot.rows}` : ''}`
    : `输出记录 · ${transcript ? transcriptSourceLabel(transcript.source) : '未加载'}`;

  return (
    <>
      <div className="sheet-backdrop" onClick={onClose} aria-hidden="true" />
      <section
        className="sheet-root sheet-root-wide"
        role="dialog"
        aria-modal="true"
        aria-label="云端终端"
        ref={focusTrap.ref}
        tabIndex={-1}
        onKeyDown={(event) => {
          // 冒泡段:输出区的按键已被 stopPropagation,能到这里的 Esc 必然
          // 来自非终端输入区域,关闭语义安全。
          if (event.key === 'Escape') {
            event.stopPropagation();
            onClose();
          }
        }}
      >
        {(listLoading || busyAction) ? <div className="sheet-busy" role="progressbar" aria-label="加载中" /> : null}
        <div className="sheet-grab" aria-hidden="true" />
        <div className="sheet-head">
          <div className="sheet-title">终端</div>
          <button type="button" className="sheet-close" onClick={onClose} aria-label="关闭终端" title="关闭">
            {closeIcon}
          </button>
        </div>

        <div className="sheet-body">
          <div className="sheet-toolbar">
            <div className="sheet-muted" style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              工作区:{workspaceLabel || workspaceId || '未选择'}
            </div>
            <button type="button" className="sheet-icon-button" onClick={handleRefreshAll} disabled={!hasWorkspace || listLoading} aria-label="刷新终端" title="刷新">
              <span aria-hidden="true">{refreshIcon}</span>
              <span>刷新</span>
            </button>
          </div>

          {!hasWorkspace ? (
            <div className="sheet-error" role="alert">缺少 workspaceId,无法创建或访问终端。</div>
          ) : null}
          {listError ? <div className="sheet-error" role="alert">{listError}</div> : null}
          {listUnsupported ? <div className="sheet-hint-inline">终端列表自动刷新已暂停;这不是网络抖动,持续重试不会让旧主机新增该 tRPC 过程。</div> : null}
          {actionError ? <div className="sheet-error" role="alert">{actionError}</div> : null}

          <div className="sheet-section">
            <div className="sheet-section-title">新建终端</div>
            <label className="sheet-field-label" htmlFor="cloud-terminal-command">启动命令(可选,留空打开 shell)</label>
            <input
              id="cloud-terminal-command"
              className="sheet-input"
              value={initialCommand}
              onChange={(event) => setInitialCommand(event.target.value)}
              placeholder="例如:pnpm test"
              disabled={!hasWorkspace || busyAction === 'create'}
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
            />
            <button
              type="button"
              className="sheet-primary"
              style={{ marginTop: 8 }}
              onClick={() => void handleCreate()}
              disabled={!hasWorkspace || busyAction !== null}
            >
              {busyAction === 'create' ? '正在创建…' : '创建终端'}
            </button>
          </div>

          <div className="sheet-section">
            <div className="sheet-section-head">
              <div className="sheet-section-title">终端会话</div>
              <div className="sheet-muted">{sessions.length > 0 ? `${sessions.length} 个` : ''}</div>
            </div>
            {sessions.length === 0 ? (
              <div className="sheet-hint-inline">{listLoading ? '正在读取终端会话…' : '此工作区暂无活跃终端。'}</div>
            ) : (
              <div style={sessionStripStyle} role="listbox" aria-label="终端会话列表">
                {sessions.map((session) => {
                  const selected = session.terminalId === selectedTerminalId;
                  return (
                    <button
                      type="button"
                      role="option"
                      aria-selected={selected}
                      key={session.terminalId}
                      className={selected ? 'sheet-segment active' : 'sheet-segment'}
                      style={{ flex: '0 0 auto', maxWidth: 190 }}
                      onClick={() => setSelectedTerminalId(session.terminalId)}
                      title={terminalTitle(session)}
                    >
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {terminalTitle(session)}
                      </span>
                      {session.attached ? <span aria-label="已有客户端连接" title="已有客户端连接">·</span> : null}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {selectedTerminalId ? (
            <div className="sheet-section" aria-label="终端输出">
              <div className="sheet-section-head">
                <div className="sheet-section-title">{outputTitle}</div>
                <div className="sheet-segmented" role="group" aria-label="输出模式">
                  <button
                    type="button"
                    className={outputMode === 'snapshot' ? 'sheet-segment active' : 'sheet-segment'}
                    aria-pressed={outputMode === 'snapshot'}
                    onClick={() => setOutputMode('snapshot')}
                  >
                    屏幕
                  </button>
                  <button
                    type="button"
                    className={outputMode === 'transcript' ? 'sheet-segment active' : 'sheet-segment'}
                    aria-pressed={outputMode === 'transcript'}
                    onClick={() => setOutputMode('transcript')}
                  >
                    记录
                  </button>
                </div>
              </div>

              <div style={smallMetaStyle}>
                当前终端:<span className="mono">{shortTerminalId(selectedTerminalId)}</span>
                {selectedSession?.attached ? ' · 已有其他客户端连接' : ''}
              </div>

              {outputError ? <div className="sheet-error" role="alert">{outputError}</div> : null}
              {activeOutputUnsupported ? (
                <div className="sheet-hint-inline">当前输出模式在这台旧主机上不可用;输入仍会被发送,但这里无法确认回显。可切换「屏幕/记录」寻找可用模式。</div>
              ) : null}
              {outputLoading && !outputText ? (
                <div className="sheet-loading-placeholder sheet-loading-inline">
                  <span className="sheet-loading-dot" aria-hidden="true" />
                  正在读取终端输出…
                </div>
              ) : (
                <pre
                  style={terminalOutputStyle}
                  tabIndex={0}
                  role="log"
                  aria-live="off"
                  aria-label="终端输出;聚焦后可直接键入"
                  onKeyDown={handleOutputKeyDown}
                >
                  {outputText || '(暂无输出)'}
                </pre>
              )}

              {outputMode === 'transcript' ? (
                <div className="sheet-hint-inline">
                  主机按字符截断,本次最多 {effectiveTranscriptChars.toLocaleString('zh-CN')} 字符(硬上限 {TERMINAL_TRANSCRIPT_MAX_CHARS.toLocaleString('zh-CN')})。
                  {transcript ? ` 来源:${transcriptSourceLabel(transcript.source)};原始保留字节 ${transcript.streamBytes.toLocaleString('zh-CN')} B。` : ''}
                  {transcriptMarkedTruncated ? ' 主机已明确标记:更早输出被省略。' : ''}
                </div>
              ) : null}

              <div style={{ marginTop: 10 }}>
                {!confirmingKill ? (
                  <button
                    type="button"
                    className="sheet-danger sheet-action-button"
                    onClick={() => setConfirmingKill(true)}
                    disabled={busyAction !== null}
                  >
                    结束终端
                  </button>
                ) : (
                  <div className="sheet-confirm-box">
                    <div className="sheet-confirm-title">确认结束这个终端?</div>
                    <div className="sheet-confirm-text">进程会被终止;聊天会话不受影响。此操作不能撤销。</div>
                    <div className="sheet-confirm-actions">
                      <button type="button" className="sheet-secondary sheet-action-button" onClick={() => setConfirmingKill(false)} disabled={busyAction === 'kill'}>
                        返回
                      </button>
                      <button type="button" className="sheet-danger-solid sheet-action-button" onClick={() => void handleKill()} disabled={busyAction !== null}>
                        {busyAction === 'kill' ? '正在结束…' : '确认结束'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          ) : null}
        </div>

        <div className="sheet-foot">
          <div style={keyBarStyle} aria-label="触控按键栏">
            {['Escape', 'Tab', 'Ctrl', 'ArrowLeft', 'ArrowUp', 'ArrowDown', 'ArrowRight', 'Enter', 'Backspace'].map((key) => {
              const label = key === 'Escape' ? 'Esc'
                : key === 'Tab' ? 'Tab'
                : key === 'Ctrl' ? 'Ctrl'
                : key === 'ArrowLeft' ? '←'
                : key === 'ArrowUp' ? '↑'
                : key === 'ArrowDown' ? '↓'
                : key === 'ArrowRight' ? '→'
                : key === 'Enter' ? '⏎'
                : '⌫';
              const active = key === 'Ctrl' && ctrlArmed;
              return (
                <button
                  key={key}
                  type="button"
                  className="sheet-icon-button"
                  style={{
                    ...keyButtonStyle,
                    ...(active ? { background: 'var(--fg)', color: 'var(--bg)' } : {}),
                  }}
                  aria-label={key === 'Ctrl' ? 'Ctrl 修饰键' : `发送 ${label}`}
                  aria-pressed={key === 'Ctrl' ? active : undefined}
                  onClick={() => pressKeyBar(key)}
                  disabled={!selectedTerminalId}
                >
                  {label}
                </button>
              );
            })}
            {ctrlArmed ? ['c', 'd', 'z'].map((letter) => (
              <button
                key={letter}
                type="button"
                className="sheet-icon-button"
                style={keyButtonStyle}
                aria-label={`发送 Ctrl+${letter.toUpperCase()}`}
                onClick={() => pressKeyBar(letter)}
                disabled={!selectedTerminalId}
              >
                {`^${letter.toUpperCase()}`}
              </button>
            )) : null}
          </div>

          <div style={inputRowStyle}>
            <textarea
              className="sheet-input sheet-textarea"
              style={{ minHeight: 44, maxHeight: 92, fontFamily: 'var(--font)' }}
              value={inputText}
              onChange={(event) => setInputText(event.target.value)}
              placeholder={selectedTerminalId ? '输入要发送给终端的文本…' : '请先选择终端'}
              aria-label="要发送给终端的文本"
              disabled={!selectedTerminalId || busyAction !== null}
              rows={2}
            />
            <button
              type="button"
              className="sheet-secondary sheet-action-button"
              onClick={() => void handleWriteButton()}
              disabled={!selectedTerminalId || !inputText || busyAction !== null}
              title="原样写入,不追加回车"
            >
              写入
            </button>
            <button
              type="button"
              className="sheet-primary sheet-footer-primary"
              style={{ width: 'auto', minWidth: 66 }}
              onClick={() => void handleSend()}
              disabled={!selectedTerminalId || !inputText.trim() || busyAction !== null}
            >
              {busyAction === 'send' ? '发送中…' : '发送'}
            </button>
          </div>
          <div style={{ ...smallMetaStyle, marginTop: 6 }}>
            「写入」不追加回车;「发送」按 host terminal.send 提交多行文本。聚焦输出区可直接敲键盘,也可用上方触控键。
          </div>
        </div>
      </section>
    </>
  );
}

export default CloudTerminalSheet;
