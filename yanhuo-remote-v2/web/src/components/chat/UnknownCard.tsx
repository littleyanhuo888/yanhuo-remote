import { memo, useState } from 'react';
import type { UnknownItem } from '../../lib/viewModels';

export interface UnknownCardProps {
  item: UnknownItem;
}

/**
 * 未识别更新卡:标题「未识别更新 · variant」(variant 等宽 11.5px);
 * 点击头部展开/收起 rawText 等宽折叠块。
 */
function UnknownCardInner({ item }: UnknownCardProps) {
  const [open, setOpen] = useState(false);
  return (
    <div className={open ? 'unk-card unk-open' : 'unk-card'}>
      <button type="button" className="unk-head hit" aria-expanded={open} onClick={() => setOpen(!open)}>
        <svg
          className="unk-ico"
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
        </svg>
        <span className="unk-title">未识别更新 · </span>
        <code className="unk-variant">{item.variant}</code>
        <svg
          className="unk-chev"
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      {open && (
        <div className="unk-body">
          <pre>{item.rawText}</pre>
        </div>
      )}
    </div>
  );
}

/** memo 包裹:未识别条目引用稳定,流式期间不重渲染。 */
export const UnknownCard = memo(UnknownCardInner);
