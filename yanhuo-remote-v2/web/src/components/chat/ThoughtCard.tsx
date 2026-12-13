import { memo, useMemo, useState } from 'react';
import type { ThoughtItem } from '../../lib/viewModels';
import { ErrorBoundary, messagePlainTextFallback } from '../ErrorBoundary';
import { renderMarkdownLite } from './markdown';

/** 与 MessageBubble 同理:markdown 求值必须位于边界子树内部。 */
function ThoughtMarkdown({ text }: { text: string }) {
  const rendered = useMemo(() => renderMarkdownLite(text), [text]);
  return <>{rendered}</>;
}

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
          <ErrorBoundary resetKeys={[item.text]} fallback={messagePlainTextFallback(item.text)}>
            <ThoughtMarkdown text={item.text} />
          </ErrorBoundary>
        </div>
      )}
    </div>
  );
}

/** memo 包裹:仅当 item 引用变化(思考仍在流式/被补全)时重渲染。 */
export const ThoughtCard = memo(ThoughtCardInner);
