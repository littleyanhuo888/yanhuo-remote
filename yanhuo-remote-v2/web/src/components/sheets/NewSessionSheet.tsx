import { useEffect, useId, useRef, useState } from 'react';
import type { AgentStatus } from '../../lib/types';
import './sheets.css';

/**
 * 新会话弹层(M1 设计 §6.1:agents.list → sessions.spawn)。
 * 纯展示 + 本地 UI 状态(选中代理 / cwd / 标题 / 未安装提示);
 * 每次打开都会重置表单;creating 期间创建钮禁用并显示"创建中…"。
 * 入场 160ms 上滑;backdrop 点击与 Esc 均关闭。
 * 焦点管理:打开时记录打开前焦点并移入弹层,关闭/卸载时还原;
 * Tab 圈禁(与 Esc 合并为单一 keydown 监听,避免两个监听打架)。
 */

/** 圈禁候选:弹层内可聚焦且未禁用的控件(按钮/输入;隐藏目标排除)。 */
function focusableIn(root: HTMLElement): HTMLElement[] {
  return Array.from(
    root.querySelectorAll<HTMLElement>(
      'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href]',
    ),
  ).filter((el) => el.offsetWidth > 0 || el.offsetHeight > 0);
}

export interface NewSessionSheetProps {
  open: boolean;
  agents: AgentStatus[];
  creating: boolean;
  error?: string;
  onClose: () => void;
  onCreate: (agentId: string, cwd: string, title: string) => void;
}

/** cwd 默认值与 placeholder 同形(分派要求,可改)。 */
const DEFAULT_CWD = 'C:\\Users\\you\\Projects\\demo';

const closeIcon = (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M18 6 6 18" />
    <path d="m6 6 12 12" />
  </svg>
);

export function NewSessionSheet({ open, agents, creating, error, onClose, onCreate }: NewSessionSheetProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [cwd, setCwd] = useState<string>(DEFAULT_CWD);
  const [title, setTitle] = useState<string>('');
  const [hint, setHint] = useState<string | null>(null);
  const cwdInputId = useId();
  const titleInputId = useId();

  /* 每次打开重置表单(镜像 demo openNewSessionSheet 的复位语义) */
  useEffect(() => {
    if (open) {
      setSelectedId(null);
      setCwd(DEFAULT_CWD);
      setTitle('');
      setHint(null);
    }
  }, [open]);

  const rootRef = useRef<HTMLElement | null>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);

  /* 回调最新化:App 传入的 onClose 是内联箭头,引用每次渲染都变;
   * 用 ref 供稳定监听读取,焦点/圈禁 effect 只随 open 变化重跑 */
  useEffect(() => {
    onCloseRef.current = onClose;
  });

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

  /* Esc 关闭 + Tab 圈禁:与既有 Esc 语义合并为单一 keydown 监听
   * (Tab 到末元素后回首个,Shift+Tab 到首元素后回末个;卸载清理) */
  useEffect(() => {
    if (!open) {
      return;
    }
    function handleKey(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab') {
        return;
      }
      const root = rootRef.current;
      if (!root) {
        return;
      }
      const focusables = focusableIn(root);
      if (focusables.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !root.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !root.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    }
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [open]);

  if (!open) {
    return null;
  }

  function handleAgentClick(agent: AgentStatus) {
    if (!agent.installed) {
      setSelectedId(null);
      setHint(agent.loginHint ? `${agent.label}:${agent.loginHint}` : `${agent.label} 未安装,需先在主机上安装。`);
      return;
    }
    setSelectedId(agent.id);
    setHint(null);
  }

  function handleCreate() {
    if (!selectedId || creating) {
      return;
    }
    onCreate(selectedId, cwd.trim() || DEFAULT_CWD, title.trim());
  }

  return (
    <>
      <div className="sheet-backdrop" onClick={onClose} aria-hidden="true" />
      <section
        className="sheet-root"
        role="dialog"
        aria-modal="true"
        aria-label="新会话"
        ref={rootRef}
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
          <div className="sheet-section-tight">
            <div className="sheet-section-title">选择代理</div>
            <div className="sheet-agent-grid">
              {agents.map((agent) => {
                const selected = agent.installed && agent.id === selectedId;
                const cellClass = agent.installed
                  ? `sheet-agent-cell${selected ? ' sheet-agent-selected' : ''}`
                  : 'sheet-agent-cell sheet-agent-missing';
                return (
                  <button type="button" key={agent.id} className={cellClass} aria-pressed={selected} onClick={() => handleAgentClick(agent)}>
                    <span className="sheet-agent-mono" aria-hidden="true">
                      {(agent.label || agent.id).slice(0, 1).toUpperCase()}
                    </span>
                    <span className="sheet-agent-main">
                      <span className="sheet-agent-name">{agent.label}</span>
                      <span
                        className={`sheet-agent-sub${agent.installed ? ' sheet-agent-sub-ok' : ' sheet-agent-sub-no'}`}
                      >
                        {agent.installed ? `Tier-${agent.driverTier} · 已安装` : '未安装'}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
          {hint ? <div className="sheet-hint">{hint}</div> : null}
          <label className="sheet-field-label" htmlFor={cwdInputId}>
            工作目录(CWD)
          </label>
          <input
            id={cwdInputId}
            className="sheet-input"
            value={cwd}
            onChange={(event) => setCwd(event.target.value)}
            placeholder={DEFAULT_CWD}
            spellCheck={false}
            autoComplete="off"
          />
          <label className="sheet-field-label" htmlFor={titleInputId}>
            标题(可选)
          </label>
          <input
            id={titleInputId}
            className="sheet-input"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="留空则稍后自动生成"
            maxLength={60}
            autoComplete="off"
          />
        </div>
        <div className="sheet-foot">
          {error ? (
            <div className="sheet-err" role="alert">
              {error}
            </div>
          ) : null}
          <button type="button" className="sheet-primary" onClick={handleCreate} disabled={!selectedId || creating}>
            {creating ? '创建中…' : '创建会话并进入聊天'}
          </button>
        </div>
      </section>
    </>
  );
}

export default NewSessionSheet;
