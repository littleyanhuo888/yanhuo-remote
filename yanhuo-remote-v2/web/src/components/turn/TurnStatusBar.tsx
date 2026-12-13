import { useEffect, useState } from 'react';
import type { UsageEvent } from '../../lib/types';
import { formatContextPercent, formatCostUsd, formatTokens } from '../../lib/format';
import './turn.css';

export interface TurnStatusBarProps {
  turnActive: boolean;
  awaitingApproval: boolean;
  backoff: boolean;
  usage: UsageEvent | null;
  interrupted: boolean;
}

/** 盲文字符帧(paradev AsciiSpinner:10 帧,80ms);reduced-motion 时静态单字符。 */
const BRAILLE_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const BRAILLE_STATIC = '⠿';
const SPINNER_INTERVAL_MS = 80;

function useBrailleFrame(active: boolean): string {
  const [frame, setFrame] = useState<string | null>(null);

  useEffect(() => {
    if (!active) {
      setFrame(null);
      return;
    }
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setFrame(BRAILLE_STATIC);
      return;
    }
    let index = 0;
    setFrame(BRAILLE_FRAMES[0]);
    const timer = window.setInterval(() => {
      index = (index + 1) % BRAILLE_FRAMES.length;
      setFrame(BRAILLE_FRAMES[index]);
    }, SPINNER_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [active]);

  return active ? (frame ?? BRAILLE_FRAMES[0]) : '';
}

type TurnState = 'awaiting' | 'working' | 'interrupted' | 'idle';

/** Turn 状态条(纯展示):左状态区 + 右数据区,状态优先级 awaiting > working > interrupted > idle。 */
export function TurnStatusBar({ turnActive, awaitingApproval, backoff, usage, interrupted }: TurnStatusBarProps) {
  const spinner = useBrailleFrame(turnActive);
  const state: TurnState = awaitingApproval
    ? 'awaiting'
    : turnActive
      ? 'working'
      : interrupted
        ? 'interrupted'
        : 'idle';

  return (
    <div className="turn-bar">
      <div className="turn-status" role="status">
        {state === 'awaiting' && (
          <>
            <span className="turn-ping" aria-hidden="true" />
            <span className="turn-label turn-text-amber">等待审批</span>
          </>
        )}
        {state === 'working' && (
          <>
            <span className="turn-braille" aria-hidden="true">
              {spinner}
            </span>
            <span className="turn-label turn-text-working">处理中</span>
          </>
        )}
        {state === 'interrupted' && (
          <>
            <svg
              className="turn-warn"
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
              <path d="M12 8v4" />
              <path d="M12 16h.01" />
            </svg>
            <span className="turn-label turn-text-amber">已中断</span>
          </>
        )}
        {state === 'idle' && (
          <>
            <span className="turn-idle-dot" aria-hidden="true" />
            <span className="turn-label turn-text-faint">空闲</span>
          </>
        )}
      </div>
      <div className="turn-stats">
        {backoff ? (
          <span className="turn-backoff">重连中…</span>
        ) : usage ? (
          <>
            {/*
              P2-3:上下文窗口未知(size<=0)时只报 token 用量,不渲染 /0 · —;
              无真实计费数据(cost 缺失)时不硬显 $0.0000。
            */}
            {usage.size > 0 ? (
              <span className="turn-stat">
                {formatTokens(usage.used)}/{formatTokens(usage.size)} · {formatContextPercent(usage.used, usage.size)}
              </span>
            ) : (
              <span className="turn-stat">{formatTokens(usage.used)} tokens</span>
            )}
            {usage.cost !== undefined && usage.cost !== null && <span className="turn-stat">{formatCostUsd(usage.cost)}</span>}
          </>
        ) : (
          <span className="turn-stat">—</span>
        )}
      </div>
    </div>
  );
}
