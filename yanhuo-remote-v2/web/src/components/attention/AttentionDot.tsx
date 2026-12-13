import { useEffect, useState } from 'react';
import './attention.css';

/** 统一注意力状态:working=处理中(盲文 spinner)、permission=等待审批(amber 呼吸点)、
 * failed=失败/中断(红呼吸点)、idle=空闲(绿实心点)。 */
export type AttentionState = 'working' | 'permission' | 'failed' | 'idle';

export interface AttentionDotProps {
  state: AttentionState;
  className?: string;
  /** 自定义语义标签:同时用作 aria-label 与 title 提示;缺省按 state 给中文文案。 */
  title?: string;
}

/** 盲文字符帧(paradev AsciiSpinner:10 帧,80ms);reduced-motion 时静态单字符。 */
const BRAILLE_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const BRAILLE_STATIC = '⠿';
const SPINNER_INTERVAL_MS = 80;

const STATE_LABELS: Record<AttentionState, string> = {
  working: '处理中',
  permission: '等待审批',
  failed: '失败',
  idle: '空闲',
};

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

/**
 * 统一注意力点(补丁 04 编辑 1/6 的组件化形态):
 * 顶栏状态区 / composer 会话位 / 会话列表行等所有注意力指示的唯一实现,
 * 各处不再自造 ping/呼吸动画。纯展示、非交互;role="img" + aria-label 报语义,
 * 动画字符/光晕对读屏隐藏。容器尺寸随内容,需要固定槽位(如 32px)时经 className 覆盖。
 */
export function AttentionDot({ state, className, title }: AttentionDotProps) {
  const braille = useBrailleFrame(state === 'working');
  const label = title ?? STATE_LABELS[state];
  const classes = ['att-dot', `att-dot-${state}`, className ?? ''].filter(Boolean).join(' ');

  return (
    <span className={classes} role="img" aria-label={label} title={title}>
      {state === 'working' ? (
        <span className="att-braille" aria-hidden="true">
          {braille}
        </span>
      ) : null}
      {state === 'permission' || state === 'failed' ? <span className="att-ping" aria-hidden="true" /> : null}
      {state === 'idle' ? <span className="att-solid" aria-hidden="true" /> : null}
    </span>
  );
}

export default AttentionDot;
