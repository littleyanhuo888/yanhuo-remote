import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import {
  fetchTurnChanges,
  rewindSession,
  undoTurnFiles,
  type TurnChanges,
} from '../../lib/git/client';
import {
  buildRewindHandoffPrompt,
  fetchSessionTurns,
  type TurnCheckpointDescriptor,
} from '../../lib/git/turns';
import './sheets.css';

export interface TurnCheckpointsPanelProps {
  hostId: string;
  workspaceId: string;
  sessionId: string;
  /**
   * Optional lead-supplied journal projection. When omitted the panel pages
   * chat-v3 getItems itself and derives turn ids/tool anchors from durable envelopes.
   */
  turns?: TurnCheckpointDescriptor[];
  /** Lead navigation hook: called with the newly created session id after rewind. */
  onRewound?: (sessionId: string) => void;
  /** Called after a successful undo so the lead can refresh git/chat surfaces. */
  onUndoCompleted?: () => void;
}

export interface TurnCheckpointsSheetProps extends TurnCheckpointsPanelProps {
  open: boolean;
  onClose: () => void;
}

type TurnLoadState =
  | { status: 'loading' }
  | { status: 'loaded'; changes: TurnChanges | null }
  | { status: 'error'; error: string };

type UndoFeedback = {
  kind: 'success' | 'error';
  text: string;
};

const MAX_LISTED_TURN_FILES = 100;
const TURN_RENDER_PAGE = 50;

const closeIcon = (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M18 6 6 18" />
    <path d="m6 6 12 12" />
  </svg>
);

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error || '未知错误');
}

function statusLabel(status: string | undefined): string {
  switch (status) {
    case 'running':
      return '进行中';
    case 'completed':
      return '已完成';
    case 'failed':
      return '失败';
    case 'interrupted':
      return '已中断';
    default:
      return '状态未知';
  }
}

function turnTime(turn: TurnCheckpointDescriptor): string {
  if (!turn.startedAtMs) return '时间未知';
  return new Date(turn.startedAtMs).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function fileStatusLabel(status: string): string {
  switch (status) {
    case 'added':
      return '新增';
    case 'modified':
      return '修改';
    case 'deleted':
      return '删除';
    default:
      return status;
  }
}

function undoRefusalText(reason: string): string {
  switch (reason) {
    case 'busy':
      return '工作区还有正在运行的任务，稍后再试。';
    case 'head-moved':
      return '工作区 HEAD 已移动，无法安全撤销。';
    case 'missing':
      return '主机找不到这个 Turn 的检查点。';
    case 'shared':
      return '该 Turn 与其他会话同时修改工作区，主机拒绝撤销。';
    case 'unsupported':
      return '当前主机不支持 Turn 文件撤销。';
    default:
      return `主机拒绝撤销（${reason}）。`;
  }
}

function undoablePaths(changes: TurnChanges): string[] {
  const committed = new Set(changes.committed ?? []);
  return changes.files.filter((file) => !committed.has(file.path)).map((file) => file.path);
}

export function TurnCheckpointsPanel({
  hostId,
  workspaceId,
  sessionId,
  turns: providedTurns,
  onRewound,
  onUndoCompleted,
}: TurnCheckpointsPanelProps) {
  const [discoveredTurns, setDiscoveredTurns] = useState<TurnCheckpointDescriptor[]>([]);
  const [historyComplete, setHistoryComplete] = useState(true);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [openTurnId, setOpenTurnId] = useState<string | null>(null);
  const [turnRenderCount, setTurnRenderCount] = useState(TURN_RENDER_PAGE);
  const [changesByTurn, setChangesByTurn] = useState<Record<string, TurnLoadState>>({});
  const [undoConfirm, setUndoConfirm] = useState<{ turn: TurnCheckpointDescriptor; changes: TurnChanges } | null>(null);
  const [undoBusy, setUndoBusy] = useState(false);
  const [undoFeedback, setUndoFeedback] = useState<Record<string, UndoFeedback>>({});
  const [rewindDraft, setRewindDraft] = useState<{ turn: TurnCheckpointDescriptor; prompt: string } | null>(null);
  const [rewindBusy, setRewindBusy] = useState(false);
  const [rewindError, setRewindError] = useState<string | null>(null);
  const [rewindCreatedId, setRewindCreatedId] = useState<string | null>(null);
  const undoConfirmButtonRef = useRef<HTMLButtonElement | null>(null);
  const rewindTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  // Per-turn request ids let independent checkpoint loads finish in either
  // order. The epoch invalidates every in-flight load at once when the
  // workspace/session changes, the user refreshes, or undo mutates the tree.
  const loadEpochRef = useRef(0);
  const nextTurnLoadRequestRef = useRef(0);
  const turnLoadRequestsRef = useRef<Record<string, number>>({});
  const actionGenerationRef = useRef(0);
  const mountedRef = useRef(true);
  const undoTitleId = useId();
  const undoTextId = useId();
  const rewindTitleId = useId();
  const rewindTextId = useId();

  const turns = useMemo(() => {
    const source = providedTurns ?? discoveredTurns;
    return [...source].sort((left, right) => (right.startedAtMs ?? 0) - (left.startedAtMs ?? 0));
  }, [providedTurns, discoveredTurns]);

  function invalidateTurnLoads(clearCache: boolean): void {
    loadEpochRef.current += 1;
    turnLoadRequestsRef.current = {};
    if (clearCache) setChangesByTurn({});
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      invalidateTurnLoads(false);
      actionGenerationRef.current += 1;
    };
  }, []);

  useEffect(() => {
    setOpenTurnId(null);
    setTurnRenderCount(TURN_RENDER_PAGE);
    invalidateTurnLoads(true);
    actionGenerationRef.current += 1;
    setUndoConfirm(null);
    setUndoBusy(false);
    setUndoFeedback({});
    setRewindDraft(null);
    setRewindBusy(false);
    setRewindError(null);
    setRewindCreatedId(null);
  }, [hostId, workspaceId, sessionId]);

  useEffect(() => {
    if (providedTurns) {
      setListLoading(false);
      setListError(null);
      setHistoryComplete(true);
      return;
    }
    let active = true;
    setListLoading(true);
    setListError(null);
    fetchSessionTurns(hostId, sessionId)
      .then((result) => {
        if (!active) return;
        setDiscoveredTurns(result.turns);
        setHistoryComplete(result.complete);
      })
      .catch((error: unknown) => {
        if (!active) return;
        setDiscoveredTurns([]);
        setListError(errorMessage(error));
      })
      .finally(() => {
        if (active) setListLoading(false);
      });
    return () => {
      active = false;
    };
  }, [hostId, sessionId, reloadToken, providedTurns]);

  useEffect(() => {
    if (undoConfirm) undoConfirmButtonRef.current?.focus();
  }, [undoConfirm]);

  useEffect(() => {
    if (rewindDraft) rewindTextareaRef.current?.focus();
  }, [rewindDraft]);

  async function loadChanges(turn: TurnCheckpointDescriptor, force = false): Promise<void> {
    const existing = changesByTurn[turn.turnId];
    // A loaded checkpoint is intentionally refetched when the row is opened
    // again: live turns change continuously, and even a completed turn's
    // committed/undone state can move with the worktree. Only coalesce a
    // duplicate click while the same request is already in flight.
    if (!force && existing?.status === 'loading') return;
    const epoch = loadEpochRef.current;
    const requestId = ++nextTurnLoadRequestRef.current;
    turnLoadRequestsRef.current[turn.turnId] = requestId;
    setChangesByTurn((current) => ({ ...current, [turn.turnId]: { status: 'loading' } }));
    const requestIsCurrent = () => (
      epoch === loadEpochRef.current
      && turnLoadRequestsRef.current[turn.turnId] === requestId
    );
    try {
      const changes = await fetchTurnChanges(hostId, {
        workspaceId,
        sessionId,
        turnId: turn.turnId,
        ...(turn.status === 'running' ? { live: true } : {}),
        ...(turn.anchorItemIds.length ? { anchorItemIds: turn.anchorItemIds } : {}),
      });
      if (!requestIsCurrent()) return;
      setChangesByTurn((current) => ({ ...current, [turn.turnId]: { status: 'loaded', changes } }));
    } catch (error) {
      if (!requestIsCurrent()) return;
      setChangesByTurn((current) => ({ ...current, [turn.turnId]: { status: 'error', error: errorMessage(error) } }));
    }
  }

  function toggleTurn(turn: TurnCheckpointDescriptor): void {
    const nextOpen = openTurnId === turn.turnId ? null : turn.turnId;
    setOpenTurnId(nextOpen);
    if (nextOpen === turn.turnId) {
      void loadChanges(turn);
    }
  }

  function actionIsCurrent(generation: number): boolean {
    return mountedRef.current && generation === actionGenerationRef.current;
  }

  async function confirmUndo(): Promise<void> {
    if (!undoConfirm || undoBusy) return;
    const { turn, changes } = undoConfirm;
    const paths = undoablePaths(changes);
    const actionGeneration = ++actionGenerationRef.current;
    setUndoBusy(true);
    try {
      const result = await undoTurnFiles(hostId, {
        workspaceId,
        sessionId,
        turnId: turn.turnId,
        paths,
        ...(turn.anchorItemIds.length ? { anchorItemIds: turn.anchorItemIds } : {}),
      });
      if (!actionIsCurrent(actionGeneration)) return;
      if (result.status === 'undone') {
        const skipped = result.skipped.length > 0 ? `；跳过 ${result.skipped.length} 个已再次修改的文件` : '';
        setUndoFeedback((current) => ({
          ...current,
          [turn.turnId]: { kind: 'success', text: `已恢复 ${result.restored.length} 个文件${skipped}。` },
        }));
        setUndoConfirm(null);
        onUndoCompleted?.();
      } else {
        setUndoFeedback((current) => ({
          ...current,
          [turn.turnId]: { kind: 'error', text: undoRefusalText(result.reason) },
        }));
        setUndoConfirm(null);
      }
      // Undo mutates the worktree, so live snapshots and committed/undone
      // markers for every turn may have moved — not just the target row.
      invalidateTurnLoads(true);
      await loadChanges(turn, true);
    } catch (error) {
      if (!actionIsCurrent(actionGeneration)) return;
      setUndoFeedback((current) => ({
        ...current,
        [turn.turnId]: { kind: 'error', text: `撤销失败：${errorMessage(error)}` },
      }));
      setUndoConfirm(null);
    } finally {
      if (actionIsCurrent(actionGeneration)) setUndoBusy(false);
    }
  }

  async function submitRewind(): Promise<void> {
    if (!rewindDraft || rewindBusy) return;
    const prompt = rewindDraft.prompt.trim();
    const { turn } = rewindDraft;
    if (!prompt || !turn.userItemId) return;
    const actionGeneration = ++actionGenerationRef.current;
    setRewindBusy(true);
    setRewindError(null);
    try {
      const handoffPrompt = buildRewindHandoffPrompt(turn.transcriptBefore ?? '');
      const result = await rewindSession(hostId, {
        workspaceId,
        sessionId,
        itemId: turn.userItemId,
        prompt,
        ...(handoffPrompt ? { handoffPrompt } : {}),
        snapshotWorktree: true,
      });
      if (!actionIsCurrent(actionGeneration)) return;
      setRewindDraft(null);
      setRewindCreatedId(result.sessionId);
      onRewound?.(result.sessionId);
    } catch (error) {
      if (!actionIsCurrent(actionGeneration)) return;
      setRewindError(`回退失败：${errorMessage(error)}`);
    } finally {
      if (actionIsCurrent(actionGeneration)) setRewindBusy(false);
    }
  }

  const empty = !listLoading && !listError && turns.length === 0;
  const visibleTurns = turns.slice(0, turnRenderCount);
  const hiddenTurnCount = turns.length - visibleTurns.length;

  return (
    <div className="sheet-section-tight" data-testid="turn-checkpoints-panel">
      <div className="sheet-section-head">
        <div className="sheet-section-title">Turn 检查点</div>
        <button
          type="button"
          className="sheet-icon-button"
          disabled={listLoading}
          onClick={() => {
            invalidateTurnLoads(true);
            setOpenTurnId(null);
            setTurnRenderCount(TURN_RENDER_PAGE);
            setReloadToken((value) => value + 1);
          }}
        >
          刷新
        </button>
      </div>

      {listError ? (
        <div className="sheet-error" role="alert">
          {listError}
        </div>
      ) : null}
      {listLoading ? (
        <div className="sheet-loading-placeholder" role="status">
          <span className="sheet-loading-dot" aria-hidden="true" />
          正在读取 Turn 历史…
        </div>
      ) : null}
      {!historyComplete && !listLoading ? (
        <div className="sheet-hint-inline" role="status">
          会话历史较长，当前只读取最近的一部分；更早 Turn 不会显示。
        </div>
      ) : null}
      {rewindCreatedId ? (
        <div className="sheet-inline-success" role="status">
          已创建回退会话 {rewindCreatedId}。
        </div>
      ) : null}
      {empty ? (
        <div className="empty-state sheet-empty-inline">
          <div className="big">暂无 Turn</div>
          当前会话还没有可检查的历史 Turn。
        </div>
      ) : null}

      {turns.length > 0 ? (
        <>
        <div className="git-file-list" aria-label="Turn 检查点列表">
          {visibleTurns.map((turn) => {
            const open = openTurnId === turn.turnId;
            const state = changesByTurn[turn.turnId];
            const changes = state?.status === 'loaded' ? state.changes : null;
            const paths = changes ? undoablePaths(changes) : [];
            const canUndo = Boolean(changes && !changes.live && !changes.shared && !changes.undone && paths.length > 0);
            const feedback = undoFeedback[turn.turnId];
            const title = turn.userText || `Turn ${turn.turnId.slice(0, 8)}`;
            return (
              <div key={turn.turnId}>
                <button
                  type="button"
                  className="git-file-row"
                  aria-expanded={open}
                  onClick={() => toggleTurn(turn)}
                >
                  <span className={`git-status-badge ${turn.status === 'failed' ? 'deleted' : turn.status === 'running' ? 'modified' : 'added'}`}>
                    {statusLabel(turn.status)}
                  </span>
                  <span className="git-file-main">
                    <span className="git-file-path" title={title}>{title}</span>
                    <span className="git-file-sub mono">
                      {turnTime(turn)} · {turn.turnId.slice(0, 8)}
                    </span>
                  </span>
                  <span aria-hidden="true">{open ? '▾' : '▸'}</span>
                </button>

                {open ? (
                  <div style={{ borderBottom: '1px solid var(--hairline)', padding: '10px 10px 12px' }}>
                    {state?.status === 'loading' || !state ? (
                      <div className="sheet-loading-placeholder sheet-loading-inline" role="status">
                        <span className="sheet-loading-dot" aria-hidden="true" />
                        正在读取文件检查点…
                      </div>
                    ) : null}
                    {state?.status === 'error' ? (
                      <div>
                        <div className="sheet-error" role="alert">{state.error}</div>
                        <button type="button" className="sheet-secondary sheet-action-button" onClick={() => void loadChanges(turn, true)}>
                          重试
                        </button>
                      </div>
                    ) : null}
                    {state?.status === 'loaded' && changes === null ? (
                      <div className="empty-state sheet-empty-inline">
                        <div className="big">没有检查点</div>
                        主机没有为这个 Turn 保存工作区快照，或当前主机版本不支持。
                      </div>
                    ) : null}

                    {changes ? (
                      <>
                        <div className="git-meta-row" style={{ marginBottom: 8 }}>
                          {changes.live ? <span className="git-status-badge modified">实时快照</span> : null}
                          {changes.shared ? <span className="git-status-badge conflicted">并行修改</span> : null}
                          {changes.undone ? <span className="git-status-badge renamed">已撤销</span> : null}
                          <span className="sheet-muted mono">{changes.before.slice(0, 7)} → {changes.after.slice(0, 7)}</span>
                        </div>
                        {changes.shared ? (
                          <div className="sheet-hint-inline">该 Turn 运行时另一个会话也在修改同一工作区；列表可能包含对方的文件，不能撤销。</div>
                        ) : null}
                        {changes.undone ? (
                          <div className="sheet-inline-success">这个 Turn 的文件修改已经撤销过。</div>
                        ) : null}
                        {changes.undoSkipped && changes.undoSkipped.length > 0 ? (
                          <div className="sheet-hint-inline">
                            此前撤销时跳过 {changes.undoSkipped.length} 个已再次修改的文件：{changes.undoSkipped.slice(0, 3).join('、')}
                            {changes.undoSkipped.length > 3 ? ' 等' : ''}
                          </div>
                        ) : null}
                        {feedback ? (
                          <div className={feedback.kind === 'success' ? 'sheet-inline-success' : 'sheet-error'} role={feedback.kind === 'success' ? 'status' : 'alert'}>
                            {feedback.text}
                          </div>
                        ) : null}

                        {paths.length === 0 ? (
                          <div className="sheet-hint-inline">没有仍未提交的可撤销文件；已提交或已还原的文件不会显示。</div>
                        ) : (
                          <div className="git-file-list" aria-label="该 Turn 修改的文件">
                            {changes.files.slice(0, MAX_LISTED_TURN_FILES).map((file) => {
                              const committed = (changes.committed ?? []).includes(file.path);
                              return (
                                <div className="git-file-row" key={file.path} style={{ cursor: 'default' }}>
                                  <span className={`git-status-badge ${file.status === 'added' ? 'added' : file.status === 'deleted' ? 'deleted' : 'modified'}`}>
                                    {fileStatusLabel(file.status)}
                                  </span>
                                  <span className="git-file-main">
                                    <span className="git-file-path mono" title={file.path}>{file.path}</span>
                                    {committed ? <span className="git-file-sub">已提交，撤销时会排除</span> : null}
                                  </span>
                                  <span className="git-file-stats mono">
                                    {file.additions === null || file.deletions === null ? (
                                      <span className="git-file-binary">二进制</span>
                                    ) : (
                                      <>
                                        <span className="git-add">+{file.additions}</span>
                                        <span className="git-del">−{file.deletions}</span>
                                      </>
                                    )}
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                        )}
                        {changes.files.length > MAX_LISTED_TURN_FILES ? (
                          <div className="sheet-hint-inline">文件过多，仅显示前 {MAX_LISTED_TURN_FILES} 个；撤销仍会影响全部未提交路径，确认框会完整列出这些路径。</div>
                        ) : null}

                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
                          <button
                            type="button"
                            className="sheet-danger sheet-action-button"
                            disabled={!canUndo || undoBusy}
                            onClick={() => setUndoConfirm({ turn, changes })}
                          >
                            撤销文件修改…
                          </button>
                          <button
                            type="button"
                            className="sheet-secondary sheet-action-button"
                            disabled={!turn.userItemId || turn.status === 'running' || rewindBusy}
                            onClick={() => {
                              setRewindError(null);
                              setRewindDraft({ turn, prompt: turn.userText ?? '' });
                            }}
                          >
                            回退并重写…
                          </button>
                        </div>
                        {!canUndo && changes && !changes.live && !changes.shared && !changes.undone && paths.length === 0 ? (
                          <div className="sheet-faint-note" style={{ marginTop: 7 }}>没有可撤销的未提交文件。</div>
                        ) : null}
                        {!turn.userItemId ? (
                          <div className="sheet-faint-note" style={{ marginTop: 7 }}>该 Turn 没有可识别的用户消息，不能作为回退点。</div>
                        ) : null}

                        {undoConfirm?.turn.turnId === turn.turnId ? (
                          <div className="sheet-confirm-box" role="alertdialog" aria-labelledby={undoTitleId} aria-describedby={undoTextId}>
                            <div className="sheet-confirm-title" id={undoTitleId}>撤销这个 Turn 的文件修改?</div>
                            <div className="sheet-confirm-text" id={undoTextId}>
                              聊天记录保持不变。将尝试恢复 {paths.length} 个文件；此后又被任何客户端修改过的文件会由主机跳过。
                            </div>
                            <div className="sheet-confirm-text mono" style={{ maxHeight: 144, overflow: 'auto' }}>
                              {paths.map((path) => <div key={path}>{path}</div>)}
                            </div>
                            <div className="sheet-confirm-actions">
                              <button type="button" className="sheet-secondary sheet-action-button" disabled={undoBusy} onClick={() => setUndoConfirm(null)}>
                                取消
                              </button>
                              <button
                                type="button"
                                className="sheet-danger-solid sheet-action-button"
                                disabled={undoBusy || paths.length === 0}
                                onClick={() => void confirmUndo()}
                                ref={undoConfirmButtonRef}
                              >
                                {undoBusy ? '正在撤销…' : '确认撤销'}
                              </button>
                            </div>
                          </div>
                        ) : null}

                        {rewindDraft?.turn.turnId === turn.turnId ? (
                          <div className="sheet-confirm-box" role="dialog" aria-labelledby={rewindTitleId} aria-describedby={rewindTextId}>
                            <div className="sheet-confirm-title" id={rewindTitleId}>从这个 Turn 回退?</div>
                            <div className="sheet-confirm-text" id={rewindTextId}>
                              会从这条用户消息之前创建新会话，并立即发送下面的新提示词；原会话记录不会被修改。
                            </div>
                            <label className="sheet-label" htmlFor={`${rewindTextId}-prompt`}>新的提示词</label>
                            <textarea
                              id={`${rewindTextId}-prompt`}
                              className="sheet-input sheet-textarea"
                              value={rewindDraft.prompt}
                              disabled={rewindBusy}
                              onChange={(event) => setRewindDraft({ turn, prompt: event.target.value })}
                              ref={rewindTextareaRef}
                            />
                            {rewindError ? <div className="sheet-error" role="alert">{rewindError}</div> : null}
                            <div className="sheet-confirm-actions">
                              <button type="button" className="sheet-secondary sheet-action-button" disabled={rewindBusy} onClick={() => setRewindDraft(null)}>
                                取消
                              </button>
                              <button type="button" className="sheet-primary sheet-action-button" disabled={rewindBusy || !rewindDraft.prompt.trim()} onClick={() => void submitRewind()}>
                                {rewindBusy ? '正在创建…' : '创建回退会话'}
                              </button>
                            </div>
                          </div>
                        ) : null}
                      </>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
        {hiddenTurnCount > 0 ? (
          <div className="git-diff-more">
            <span className="sheet-muted">
              为保持手机端流畅，还有 {hiddenTurnCount.toLocaleString('zh-CN')} 个更早 Turn 未渲染。
            </span>
            <button
              type="button"
              className="sheet-secondary sheet-action-button"
              onClick={() => setTurnRenderCount((count) => count + TURN_RENDER_PAGE)}
            >
              继续显示
            </button>
          </div>
        ) : null}
        </>
      ) : null}
    </div>
  );
}

export function TurnCheckpointsSheet({
  open,
  onClose,
  hostId,
  workspaceId,
  sessionId,
  turns,
  onRewound,
  onUndoCompleted,
}: TurnCheckpointsSheetProps) {
  const focusTrap = useFocusTrap<HTMLElement>({ active: open, onClose });
  if (!open) return null;

  return (
    <>
      <div className="sheet-backdrop" onClick={onClose} aria-hidden="true" />
      <section
        className="sheet-root sheet-root-wide"
        role="dialog"
        aria-modal="true"
        aria-label="Turn 检查点"
        ref={focusTrap.ref}
        tabIndex={-1}
      >
        <div className="sheet-grab" aria-hidden="true" />
        <div className="sheet-head">
          <div className="sheet-title">Turn 检查点</div>
          <button type="button" className="sheet-close" onClick={onClose} aria-label="关闭" title="关闭">
            {closeIcon}
          </button>
        </div>
        <div className="sheet-body" style={{ paddingBottom: 'calc(16px + env(safe-area-inset-bottom))' }}>
          <TurnCheckpointsPanel
            hostId={hostId}
            workspaceId={workspaceId}
            sessionId={sessionId}
            {...(turns ? { turns } : {})}
            {...(onRewound ? { onRewound } : {})}
            {...(onUndoCompleted ? { onUndoCompleted } : {})}
          />
        </div>
      </section>
    </>
  );
}
