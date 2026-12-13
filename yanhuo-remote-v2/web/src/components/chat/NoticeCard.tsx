import { memo } from 'react';
import type { NoticeItem } from '../../lib/viewModels';

export interface NoticeCardProps {
  item: NoticeItem;
  onOpenSubagent?: (sessionId: string) => void;
}

function noticeIcon(level: NoticeItem['level']) {
  if (level === 'warning') {
    return (
      <svg
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 20h16a2 2 0 0 0 1.73-2Z" />
        <path d="M12 9v4" />
        <path d="M12 17h.01" />
      </svg>
    );
  }
  if (level === 'error') {
    return (
      <svg
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <circle cx="12" cy="12" r="10" />
        <path d="m15 9-6 6" />
        <path d="m9 9 6 6" />
      </svg>
    );
  }
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="10" />
      <path d="M12 16v-4" />
      <path d="M12 8h.01" />
    </svg>
  );
}

/**
 * 通知卡:三色 info→var(--idle) / warning→var(--amber) / error→var(--failed);
 * 左侧 3px 色条 + 对应图标(信息 / 警告 / 圆叉)+ 13px 文本。
 */
function NoticeCardInner({ item, onOpenSubagent }: NoticeCardProps) {
  return (
    <div className={`notice-card notice-${item.level}`}>
      <span className="notice-ico">{noticeIcon(item.level)}</span>
      <span className="notice-text">{item.text}</span>
      {item.subagentSessionId && onOpenSubagent ? <button type="button" className="notice-subagent-link" onClick={() => onOpenSubagent(item.subagentSessionId!)}>查看子代理实时流 →</button> : null}
    </div>
  );
}

/** memo 包裹:通知是一次性条目,引用稳定后不随流式批次重渲染。 */
export const NoticeCard = memo(NoticeCardInner);
