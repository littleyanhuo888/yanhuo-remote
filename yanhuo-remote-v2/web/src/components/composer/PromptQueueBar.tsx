import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { QueuedPromptView } from '../../lib/viewModels';
import './promptQueue.css';

export interface PromptQueueBarProps {
  /** 仍在 host 队列中的 prompt;顺序必须与 host queueState.prompts 一致。 */
  prompts: QueuedPromptView[];
  /** host session.queuePaused。 */
  paused?: boolean;
  /** host session.queuePausedByLimit(或由 usageLimit 推导)。 */
  pausedByLimit?: boolean;
  /** host session.queuePausedByShutdown。 */
  pausedByShutdown?: boolean;
  /** host session.queueControls;false 表示老 host/当前会话不支持队列操作。 */
  actionable?: boolean;
  /** 上层传输离线或忙时禁用全部操作。 */
  disabled?: boolean;
  /**
   * 让指定 prompt 优先处理(chat-v3 steerQueuedPrompt)。
   * 运行中且可 steering 时会注入当前 turn,否则移动到队首并尽快发送。
   */
  onSteer?: (itemId: string) => void | Promise<unknown>;
  /** 删除指定 queued prompt(chat-v3 removeQueuedPrompt)。 */
  onRemove?: (itemId: string) => void | Promise<unknown>;
  /**
   * 更新指定 queued prompt 的文本。契约刻意不传 UserContent:QueuedPromptView
   * 当前只有 text 预览,集成层必须负责把非 text part(附件/图片)保留下来。
   */
  onUpdate?: (itemId: string, text: string) => void | Promise<unknown>;
  /** 恢复暂停的队列(chat-v3 resumeQueue)。 */
  onResume?: () => void | Promise<unknown>;
  /** 可选错误上报;组件本身也会把 rejection 显示在条内,绝不静默吞掉。 */
  onError?: (message: string) => void;
}

function Icon({ children, size = 16 }: { children: ReactNode; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

const ICON_QUEUE = (
  <>
    <path d="M8 6h13" />
    <path d="M8 12h13" />
    <path d="M8 18h13" />
    <path d="M3 6h.01" />
    <path d="M3 12h.01" />
    <path d="M3 18h.01" />
  </>
);

const ICON_STEER = (
  <>
    <path d="m15 10 5 5-5 5" />
    <path d="M4 4v7a4 4 0 0 0 4 4h12" />
  </>
);

const ICON_EDIT = (
  <>
    <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
    <path d="m15 5 4 4" />
  </>
);

const ICON_TRASH = (
  <>
    <path d="M3 6h18" />
    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
    <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
  </>
);

const ICON_PLAY = <path d="m6 4 14 8-14 8V4Z" fill="currentColor" stroke="none" />;
const ICON_PAUSE = (
  <>
    <rect x="6" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none" />
    <rect x="14" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none" />
  </>
);

const ICON_CHEVRON = <path d="m6 9 6 6 6-6" />;

function errorText(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (typeof error === 'string' && error.trim()) return error.trim();
  return '未知错误';
}

function compactText(text: string, maxLength = 72): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (!compact) return '';
  const chars = Array.from(compact);
  return chars.length > maxLength ? `${chars.slice(0, maxLength).join('')}…` : compact;
}

function isPromptAlreadyGone(error: unknown): boolean {
  return /\bis not queued\b/i.test(errorText(error));
}

function rowPreview(prompt: QueuedPromptView): string {
  const text = prompt.text.trim();
  return text || '(无文本内容)';
}

function timeLabel(ms: number): string | null {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  try {
    return new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' }).format(new Date(ms));
  } catch {
    return null;
  }
}

function pausedReason(pausedByLimit: boolean, pausedByShutdown: boolean): string {
  if (pausedByLimit) return '队列因额度限制暂停';
  if (pausedByShutdown) return '主机恢复后队列保持暂停';
  return '队列因中断而暂停';
}

/**
 * chat-v3 prompt 队列的移动端正压缩视图。
 *
 * 组件只做视图/编辑状态与回调编排,不直接 import transport:ChatView/CloudApp
 * 集成层把 cloud.ts 的 removeQueuedPrompt/steerQueuedPrompt/updateQueuedPrompt/
 * resumeQueue 包进 props 后即可挂载。所有 callback rejection 都会留在条内显示,
 * 避免「点了没反应」的假成功。
 */
export function PromptQueueBar(props: PromptQueueBarProps) {
  const {
    prompts,
    paused = false,
    pausedByLimit = false,
    pausedByShutdown = false,
    actionable,
    disabled = false,
    onSteer,
    onRemove,
    onUpdate,
    onResume,
    onError,
  } = props;

  const [manualCollapsed, setManualCollapsed] = useState<boolean | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [draftError, setDraftError] = useState<string | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const pendingRef = useRef<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const editingPrompt = editingId ? prompts.find((prompt) => prompt.itemId === editingId) : undefined;
  useEffect(() => {
    if (editingId && !editingPrompt) {
      setEditingId(null);
      setDraft('');
      setDraftError(null);
    }
  }, [editingId, editingPrompt]);

  const listId = useId();
  const count = prompts.length;
  const collapsed = manualCollapsed ?? count > 1;
  const busy = pendingKey !== null;
  const controlsDisabled = disabled || busy;
  const next = prompts[0];
  const nextPreview = next ? compactText(next.text) : '';
  const unsupported = actionable === false;

  const runAction = useCallback(
    async (key: string, action: () => void | Promise<unknown>): Promise<boolean> => {
      if (pendingRef.current !== null) return false;
      pendingRef.current = key;
      setPendingKey(key);
      setActionError(null);
      setActionNotice(null);
      try {
        await action();
        return true;
      } catch (error) {
        // host 用 `prompt <id> is not queued` 表示另一个客户端/队列车轮已先把
        // 它移出队列。这是竞态不是灾难:视图投影随后会收敛,条内用中性提示说明;
        // 对 update 必须明确说修改没有生效,不能假装成功。
        if (isPromptAlreadyGone(error)) {
          const notice = key.startsWith('update:')
            ? '这条消息在保存前已离开队列,修改未生效。'
            : '这条消息已离开队列;它可能刚被发送、插队或由其他客户端删除。';
          if (mountedRef.current) setActionNotice(notice);
          return key.startsWith('update:') ? false : true;
        }
        const message = `队列操作失败:${errorText(error)}`;
        if (mountedRef.current) setActionError(message);
        try {
          onError?.(message);
        } catch {
          // 诊断回调绝不能反过来打断队列操作。
        }
        return false;
      } finally {
        pendingRef.current = null;
        if (mountedRef.current) setPendingKey(null);
      }
    },
    [onError],
  );

  if (count === 0 && !paused) return null;

  const beginEdit = (prompt: QueuedPromptView) => {
    setEditingId(prompt.itemId);
    setDraft(prompt.text);
    setDraftError(null);
    setActionError(null);
    setActionNotice(null);
  };

  const cancelEdit = () => {
    setEditingId(null);
    setDraft('');
    setDraftError(null);
  };

  const saveEdit = async (prompt: QueuedPromptView) => {
    if (!onUpdate || controlsDisabled) return;
    const next = draft.trim();
    if (!next) {
      setDraftError('内容不能为空;若要丢弃请使用删除。');
      return;
    }
    if (next === prompt.text.trim()) {
      cancelEdit();
      return;
    }
    setDraftError(null);
    const ok = await runAction(`update:${prompt.itemId}`, () => onUpdate(prompt.itemId, next));
    if (ok && mountedRef.current) cancelEdit();
  };

  const remove = (prompt: QueuedPromptView) => {
    if (!onRemove || controlsDisabled) return;
    void runAction(`remove:${prompt.itemId}`, () => onRemove(prompt.itemId));
  };

  const steer = (prompt: QueuedPromptView) => {
    if (!onSteer || controlsDisabled) return;
    void runAction(`steer:${prompt.itemId}`, () => onSteer(prompt.itemId));
  };

  const resume = () => {
    if (!onResume || controlsDisabled) return;
    void runAction('resume', () => onResume());
  };

  return (
    <section className={`pqbar${paused ? ' pqbar-paused' : ''}`} aria-label="排队消息">
      <button
        type="button"
        className="pqbar-head"
        aria-expanded={!collapsed}
        aria-controls={collapsed ? undefined : listId}
        onClick={() => setManualCollapsed(!collapsed)}
      >
        <span className="pqbar-title-icon" aria-hidden="true">
          <Icon>{ICON_QUEUE}</Icon>
        </span>
        <span className="pqbar-head-main">
          <span className="pqbar-title-row">
            <span className="pqbar-title">{count > 0 ? `排队消息 ${count} 条` : '消息队列'}</span>
            {paused ? (
              <span className="pqbar-paused-chip">
                <Icon size={11}>{ICON_PAUSE}</Icon>
                已暂停
              </span>
            ) : null}
          </span>
          {collapsed && nextPreview ? <span className="pqbar-next">{nextPreview}</span> : null}
        </span>
        <span className={`pqbar-chevron${collapsed ? '' : ' pqbar-chevron-open'}`} aria-hidden="true">
          <Icon>{ICON_CHEVRON}</Icon>
        </span>
      </button>

      {paused ? (
        <div className="pqbar-pause-line" role="status">
          <span className="pqbar-pause-text">{pausedReason(pausedByLimit, pausedByShutdown)}</span>
          {onResume ? (
            <button type="button" className="pqbar-resume hit" disabled={controlsDisabled || unsupported} onClick={resume}>
              <Icon size={13}>{ICON_PLAY}</Icon>
              {pendingKey === 'resume' ? '恢复中…' : '继续队列'}
            </button>
          ) : null}
        </div>
      ) : null}

      {unsupported ? (
        <div className="pqbar-unsupported" role="note">
          当前主机不支持修改消息队列,仅可查看排队内容。
        </div>
      ) : null}

      {actionError ? (
        <div className="pqbar-error" role="alert">
          {actionError}
        </div>
      ) : null}

      {actionNotice ? (
        <div className="pqbar-notice" role="status">
          {actionNotice}
        </div>
      ) : null}

      {!collapsed ? (
        <div className="pqbar-list" id={listId} role="list">
          {prompts.map((prompt, index) => {
            const editing = editingId === prompt.itemId;
            const rowBusy = pendingKey?.endsWith(`:${prompt.itemId}`) === true;
            const at = timeLabel(prompt.queuedAtMs);
            return (
              <div className={`pqbar-row${editing ? ' pqbar-row-editing' : ''}`} role="listitem" key={prompt.itemId}>
                <div className="pqbar-row-index" aria-hidden="true">
                  {index + 1}
                </div>
                <div className="pqbar-row-main">
                  {editing ? (
                    <>
                      <textarea
                        className="pqbar-editor"
                        aria-label="编辑排队消息"
                        value={draft}
                        disabled={controlsDisabled}
                        rows={Math.min(6, Math.max(2, draft.split('\n').length))}
                        onChange={(event) => {
                          setDraft(event.target.value);
                          if (draftError) setDraftError(null);
                        }}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' && !event.shiftKey) {
                            event.preventDefault();
                            void saveEdit(prompt);
                          } else if (event.key === 'Escape') {
                            event.preventDefault();
                            cancelEdit();
                          }
                        }}
                      />
                      {draftError ? (
                        <div className="pqbar-field-error" role="alert">
                          {draftError}
                        </div>
                      ) : null}
                      <div className="pqbar-edit-actions">
                        <button
                          type="button"
                          className="pqbar-small-btn pqbar-save"
                          disabled={controlsDisabled}
                          onClick={() => void saveEdit(prompt)}
                        >
                          {rowBusy ? '保存中…' : '保存'}
                        </button>
                        <button
                          type="button"
                          className="pqbar-small-btn"
                          disabled={busy}
                          onClick={cancelEdit}
                        >
                          取消
                        </button>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="pqbar-row-text">{rowPreview(prompt)}</div>
                      <div className="pqbar-row-meta">
                        {at ? <time dateTime={new Date(prompt.queuedAtMs).toISOString()}>{at}</time> : null}
                        {rowBusy ? <span className="pqbar-row-busy">处理中…</span> : null}
                      </div>
                    </>
                  )}
                </div>
                {!editing ? (
                  <div className="pqbar-row-actions">
                    {onSteer ? (
                      <button
                        type="button"
                        className="pqbar-steer hit"
                        disabled={controlsDisabled || unsupported}
                        title="让代理优先处理这条"
                        onClick={() => steer(prompt)}
                      >
                        <Icon size={14}>{ICON_STEER}</Icon>
                        插队
                      </button>
                    ) : null}
                    {onUpdate ? (
                      <button
                        type="button"
                        className="pqbar-icon-btn hit"
                        aria-label="编辑排队消息"
                        disabled={controlsDisabled || unsupported}
                        onClick={() => beginEdit(prompt)}
                      >
                        <Icon>{ICON_EDIT}</Icon>
                      </button>
                    ) : null}
                    {onRemove ? (
                      <button
                        type="button"
                        className="pqbar-icon-btn pqbar-danger hit"
                        aria-label="删除排队消息"
                        disabled={controlsDisabled || unsupported}
                        onClick={() => remove(prompt)}
                      >
                        <Icon>{ICON_TRASH}</Icon>
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
          {count === 0 ? <div className="pqbar-empty">当前没有排队消息。</div> : null}
        </div>
      ) : null}
    </section>
  );
}
