import { memo, useMemo, useState } from 'react';
import type { ThoughtItem } from '../../lib/viewModels';
import { renderMarkdownLite } from './markdown';

export interface ThoughtCardProps {
  item: ThoughtItem;
}

/**
 * 思考卡:左侧 2px var(--violet) 竖条。
 * 折叠态单行:streaming → 「思考中」+ 省略号呼吸;完成 → 「思考」。
 * 点击整卡切换展开;展开后显示 markdown-lite 全文,streaming 时尾部有流式光标。
 * memo:未受新事件影响的思考卡跳过重渲染;markdown 仅在展开时按 item.text 解析。
 */
function ThoughtCardInner({ item }: ThoughtCardProps) {
  const [open, setOpen] = useState(false);
  const body = useMemo(
    () => (open ? renderMarkdownLite(item.text) : null),
    [open, item.text],
  );
  return (
    <div className={open ? 'th-card th-open' : 'th-card'}>
      <button
        type="button"
        className="th-toggle hit"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <span className="th-label">
          {item.streaming ? (
            <>
              思考中<span className="th-dots" aria-hidden="true">…</span>
            </>
          ) : (
            '思考'
          )}
        </span>
        <svg
          className="th-chev"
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
        <div className={item.streaming ? 'th-body th-streaming' : 'th-body'}>
          {body}
        </div>
      )}
    </div>
  );
}

/** memo 包裹:仅当 item 引用变化(思考仍在流式/被补全)时重渲染。 */
export const ThoughtCard = memo(ThoughtCardInner);
