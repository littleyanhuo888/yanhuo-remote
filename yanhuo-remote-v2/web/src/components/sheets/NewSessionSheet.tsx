import { useEffect, useId, useState } from 'react';
import type { AgentStatus } from '../../lib/types';
import './sheets.css';

/**
 * 新会话弹层(M1 设计 §6.1:agents.list → sessions.spawn)。
 * 纯展示 + 本地 UI 状态(选中代理 / cwd / 标题 / 未安装提示);
 * 每次打开都会重置表单;creating 期间创建钮禁用并显示"创建中…"。
 * 入场 160ms 上滑;backdrop 点击与 Esc 均关闭。
 */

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

  /* Esc 关闭 */
  useEffect(() => {
    if (!open) {
      return;
    }
    function handleKey(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        onClose();
      }
    }
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [open, onClose]);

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
      <section className="sheet-root" role="dialog" aria-modal="true" aria-label="新会话">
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
