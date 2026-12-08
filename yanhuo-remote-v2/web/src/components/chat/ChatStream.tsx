import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { ApprovalItem, StreamItem } from '../../lib/viewModels';
import { MessageBubble } from './MessageBubble';
import { ThoughtCard } from './ThoughtCard';
import { ToolCard } from './ToolCard';
import { PlanCard } from './PlanCard';
import { NoticeCard } from './NoticeCard';
import { UnknownCard } from './UnknownCard';
import './chat.css';

export interface ChatStreamProps {
  items: StreamItem[];
  hasEarlier: boolean;
  loadingEarlier: boolean;
  turnActive: boolean;
  onLoadEarlier: () => void;
  renderApproval?: (item: ApprovalItem) => ReactNode;
}

/** 粘底阈值:距底 ≤80px 视为贴底,自动跟随新内容(补丁 01) */
const STICKY_DISTANCE_PX = 80;

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** 条目 → 组件分发;approval 优先走 renderApproval,缺省渲染占位卡。 */
function renderStreamItem(item: StreamItem, renderApproval?: (item: ApprovalItem) => ReactNode): ReactNode {
  switch (item.type) {
    case 'user_message':
    case 'agent_message':
      return <MessageBubble key={item.key} item={item} />;
    case 'thought':
      return <ThoughtCard key={item.key} item={item} />;
    case 'tool':
      return <ToolCard key={item.key} item={item} />;
    case 'plan':
      return <PlanCard key={item.key} item={item} />;
    case 'notice':
      return <NoticeCard key={item.key} item={item} />;
    case 'unknown':
      return <UnknownCard key={item.key} item={item} />;
    case 'approval':
      if (renderApproval) {
        return (
          <div className="chat-approval-slot" key={item.key}>
            {renderApproval(item)}
          </div>
        );
      }
      return (
        <div className="chat-ap-fallback" key={item.key}>
          <div className="chat-ap-title">{item.title}</div>
          <div className="chat-ap-wait">等待审批</div>
        </div>
      );
    default:
      return null;
  }
}

/**
 * 聊天流滚动容器:
 *  - 粘底滚动:初始在底;新 items 到达时距底 ≤80px 自动滚到底,>80px 不滚并显示「回到最新」
 *  - 「回到最新」悬浮钮:36px 圆形 var(--secondary) 底,sticky 于滚动视口底缘;
 *    点击 smooth 滚底(reduced-motion 直接跳)
 *  - 「载入更早消息」胶囊:hasEarlier 时置顶,loading 时「载入中…」
 *  - turnActive 且尾部无流式内容时,显示 Working… 呼吸行(镜像 demo 聊天流工厂)
 */
export function ChatStream({ items, hasEarlier, loadingEarlier, turnActive, onLoadEarlier, renderApproval }: ChatStreamProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [showJump, setShowJump] = useState(false);
  // 视口锚定记录:items 变化前的 scrollHeight + 首条 key,用于「载入更早」插入时不跳动
  const anchorRef = useRef<{ scrollHeight: number; firstKey: string | null }>({ scrollHeight: 0, firstKey: null });

  const distFromBottom = useCallback((): number => {
    const el = scrollRef.current;
    if (!el) {
      return 0;
    }
    return el.scrollHeight - el.scrollTop - el.clientHeight;
  }, []);

  const handleScroll = useCallback(() => {
    setShowJump(distFromBottom() > STICKY_DISTANCE_PX);
  }, [distFromBottom]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) {
      return;
    }
    const firstKey = items.length > 0 ? items[0].key : null;
    const prevFirstKey = anchorRef.current.firstKey;
    const prevScrollHeight = anchorRef.current.scrollHeight;
    if (prevFirstKey !== null && firstKey !== null && firstKey !== prevFirstKey && prevScrollHeight > 0) {
      if (items.some((entry) => entry.key === prevFirstKey)) {
        // 顶部插入历史:锚定视口,不跳动
        el.scrollTop += el.scrollHeight - prevScrollHeight;
      } else {
        // 会话切换(整流重建):贴底
        el.scrollTop = el.scrollHeight;
      }
    } else if (prevFirstKey === null && firstKey !== null) {
      // 初始有内容:贴底
      el.scrollTop = el.scrollHeight;
    } else if (distFromBottom() <= STICKY_DISTANCE_PX) {
      // 粘底:新内容到达自动滚到底
      el.scrollTop = el.scrollHeight;
    }
    anchorRef.current = { scrollHeight: el.scrollHeight, firstKey };
    setShowJump(distFromBottom() > STICKY_DISTANCE_PX);
  }, [items, distFromBottom]);

  const handleJump = useCallback(() => {
    const el = scrollRef.current;
    if (!el) {
      return;
    }
    el.scrollTo({ top: el.scrollHeight, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    setShowJump(false);
  }, []);

  const last = items.length > 0 ? items[items.length - 1] : null;
  const lastStreaming = last !== null && (last.type === 'agent_message' || last.type === 'thought') && last.streaming;
  const showWorking = turnActive && !lastStreaming;

  return (
    <div className="chat-stream" ref={scrollRef} role="log" aria-label="聊天消息流" onScroll={handleScroll}>
      <div className="chat-inner">
        {hasEarlier && (
          <button type="button" className="chat-earlier hit" disabled={loadingEarlier} onClick={onLoadEarlier}>
            {loadingEarlier ? '载入中…' : '载入更早消息'}
          </button>
        )}
        {items.map((item) => renderStreamItem(item, renderApproval))}
        {showWorking && (
          <div className="chat-working" aria-hidden="true">
            <span className="chat-working-text">Working…</span>
          </div>
        )}
      </div>
      <button
        type="button"
        className={showJump ? 'chat-jump chat-show hit' : 'chat-jump hit'}
        aria-label="回到最新"
        onClick={handleJump}
      >
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M12 5v14" />
          <path d="m19 12-7 7-7-7" />
        </svg>
      </button>
    </div>
  );
}
