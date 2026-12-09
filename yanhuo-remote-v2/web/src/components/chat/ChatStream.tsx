import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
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

/** 条目 → 组件分发(模块级纯函数:不随渲染创建新回调);approval 优先走 renderApproval,缺省渲染占位卡。 */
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
 * 聊天流滚动容器(M1-b 流式优化):
 *  - 粘底滚动:初始在底;新 items 到达时距底 ≤80px 自动滚到底,>80px 不滚并显示「回到最新」
 *  - 「回到最新」悬浮钮:36px 圆形 var(--secondary) 底,sticky 于滚动视口底缘;
 *    点击 smooth 滚底(reduced-motion 直接跳)
 *  - 「载入更早消息」胶囊:hasEarlier 时置顶,loading 时「载入中…」
 *  - turnActive 且尾部无流式内容时,显示 Working… 呼吸行(镜像 demo 聊天流工厂)
 *
 * 性能约定(M1-b):
 *  - scroll 事件 handler 内不同步读写 DOM(防布局抖动):只调度 rAF 链;
 *  - 「回到最新」显隐在滚动静止后判定(rAF 帧间 scrollTop 不再变化);
 *  - 新内容粘底滚底合并为单次 rAF(同帧多批更新只滚一次,测量与写入都在 rAF 内);
 *  - 顶部插入历史/会话切换/初始贴底仍在布局期同步锚定(防可见跳动);
 *  - items 引用来自增量聚合器 + 子组件 memo 化:流式期间只重渲染受影响条目。
 */
function ChatStreamInner({ items, hasEarlier, loadingEarlier, turnActive, onLoadEarlier, renderApproval }: ChatStreamProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [showJump, setShowJump] = useState(false);
  // 视口锚定记录:items 变化前的 scrollHeight + 首条 key,用于「载入更早」插入时不跳动
  const anchorRef = useRef<{ scrollHeight: number; firstKey: string | null }>({ scrollHeight: 0, firstKey: null });
  // 「回到最新」静止判定 rAF:帧间比较 scrollTop,静止后才测量显隐
  const settleRafRef = useRef<number | undefined>(undefined);
  // 粘底跟随 rAF:新内容到达后的单次测量 + 滚底
  const stickRafRef = useRef<number | undefined>(undefined);

  /** 滚动监听:rAF 节流 + 静止后判定。handler 只取消/调度 rAF,零同步 DOM 读写。 */
  const handleScroll = useCallback(() => {
    if (settleRafRef.current !== undefined) {
      window.cancelAnimationFrame(settleRafRef.current);
    }
    let lastTop = -1;
    const tick = (): void => {
      const el = scrollRef.current;
      if (!el) {
        settleRafRef.current = undefined;
        return;
      }
      const top = el.scrollTop;
      if (top === lastTop) {
        // 连续两帧未动 → 滚动静止,此刻才判定「回到最新」显隐
        settleRafRef.current = undefined;
        setShowJump(el.scrollHeight - el.scrollTop - el.clientHeight > STICKY_DISTANCE_PX);
        return;
      }
      lastTop = top;
      settleRafRef.current = window.requestAnimationFrame(tick);
    };
    settleRafRef.current = window.requestAnimationFrame(tick);
  }, []);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) {
      return;
    }
    const firstKey = items.length > 0 ? items[0].key : null;
    const prev = anchorRef.current;
    let anchored = false;
    if (prev.firstKey !== null && firstKey !== null && firstKey !== prev.firstKey && prev.scrollHeight > 0) {
      if (items.some((entry) => entry.key === prev.firstKey)) {
        // 顶部插入历史:锚定视口,不跳动(布局期同步执行,防闪跳)
        el.scrollTop += el.scrollHeight - prev.scrollHeight;
      } else {
        // 会话切换(整流重建):贴底
        el.scrollTop = el.scrollHeight;
      }
      anchored = true;
    } else if (prev.firstKey === null && firstKey !== null) {
      // 初始有内容:贴底
      el.scrollTop = el.scrollHeight;
      anchored = true;
    }
    anchorRef.current = { scrollHeight: el.scrollHeight, firstKey };
    if (anchored) {
      setShowJump(el.scrollHeight - el.scrollTop - el.clientHeight > STICKY_DISTANCE_PX);
      return;
    }
    // 常规新内容:粘底跟随合并为单次 rAF —— 同帧多次 items 更新只滚一次,
    // 测量(读)与滚底(写)都在 rAF 内完成,不在布局期来回读写。
    if (stickRafRef.current !== undefined) {
      window.cancelAnimationFrame(stickRafRef.current);
    }
    stickRafRef.current = window.requestAnimationFrame(() => {
      stickRafRef.current = undefined;
      const target = scrollRef.current;
      if (!target) {
        return;
      }
      const dist = target.scrollHeight - target.scrollTop - target.clientHeight;
      if (dist <= STICKY_DISTANCE_PX) {
        target.scrollTop = target.scrollHeight;
        setShowJump(false);
      } else {
        setShowJump(true);
      }
    });
  }, [items]);

  // 卸载时清理在途 rAF(重挂/切会话不残留调度)
  useEffect(() => {
    return () => {
      if (settleRafRef.current !== undefined) {
        window.cancelAnimationFrame(settleRafRef.current);
      }
      if (stickRafRef.current !== undefined) {
        window.cancelAnimationFrame(stickRafRef.current);
      }
    };
  }, []);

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
          <button
            type="button"
            className="chat-earlier hit"
            disabled={loadingEarlier}
            aria-label={loadingEarlier ? '正在载入更早消息' : '载入更早消息'}
            onClick={onLoadEarlier}
          >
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

/** memo 包裹:items 引用稳定 + ChatView 传入的回调已 useCallback 化,无关重渲染可跳过整棵消息流。 */
export const ChatStream = memo(ChatStreamInner);
