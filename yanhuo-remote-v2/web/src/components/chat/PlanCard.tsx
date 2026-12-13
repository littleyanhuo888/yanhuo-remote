import { memo, useEffect, useRef, useState } from 'react';
import type { PlanItem, PlanStep } from '../../lib/viewModels';
import './ToolGroupCard.css';

/** 步骤状态弹动时长对齐补丁 02(150ms scale 1→1.2→1),摘除类名略留余量 */
const MARK_POP_MS = 180;

export interface PlanCardProps {
  item: PlanItem;
}

function planStepClass(status: string): string {
  if (status === 'completed') {
    return 'plan-step plan-completed';
  }
  if (status === 'in_progress') {
    return 'plan-step plan-in-progress';
  }
  return 'plan-step plan-pending';
}

/**
 * 计划卡:标题行(图标 + 「计划」 + 右侧 N/M 完成计数)点击整卡折叠;
 * 步骤行状态图标 ○ / ◐ / ✓ 全部 SVG 绘制;
 * 步骤状态变化时图标 150ms scale 弹动,完成项删除线走伪元素 width 0→100% 160ms 过渡
 * (样式在 ToolGroupCard.css,因 chat.css 归 SA-20 辖区);
 * 头部 aria-label 带完成计数与折叠意图(如"计划,已完成 2/3,点按折叠");
 * 步骤容器 role=list/listitem,供读屏逐行播报。
 *
 * plan_update 局部性(任务硬要求):聚合器按 stepId 补丁,未变步骤保持对象引用;
 * 整卡/步骤行全部 memo 化且 key 稳定,局部补丁既不换整卡实例(折叠态保留),
 * 也不重挂载任何行 —— 卡片内若曾有焦点/选择状态不会因 plan_update 丢失。
 */
function PlanCardInner({ item }: PlanCardProps) {
  const [collapsed, setCollapsed] = useState(false);
  const done = item.steps.filter((step) => step.status === 'completed').length;
  return (
    <div className={collapsed ? 'plan-card plan-collapsed' : 'plan-card'}>
      <button
        type="button"
        className="plan-head hit"
        aria-expanded={!collapsed}
        aria-label={`计划,已完成 ${done}/${item.steps.length},${collapsed ? '点按展开' : '点按折叠'}`}
        onClick={() => setCollapsed(!collapsed)}
      >
        <svg
          className="plan-ico"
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
          <path d="M8 6h13" />
          <path d="M8 12h13" />
          <path d="M8 18h13" />
          <path d="M3 6h.01" />
          <path d="M3 12h.01" />
          <path d="M3 18h.01" />
        </svg>
        <span className="plan-label">计划</span>
        <span className="plan-count">
          {done}/{item.steps.length}
        </span>
        <svg
          className="plan-chev"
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
      <div className="plan-steps-wrap">
        <div className="plan-steps" role="list">
          {item.steps.map((step) => (
            <PlanStepRow key={step.id} step={step} />
          ))}
        </div>
      </div>
    </div>
  );
}

/** memo 包裹:仅当 item 引用变化(plan/plan_update 命中)时重渲染。 */
export const PlanCard = memo(PlanCardInner);

/**
 * memo:聚合器合并补丁时未变的步骤对象保持引用,对应行直接跳过。
 * 状态变化检测:effect 依赖 step.status,首帧以 ref 记基线 → 挂载不弹,
 * 仅当后续补丁真正改变 status 时加 plan-mark-pop 类,180ms 后摘除(可重复触发)。
 */
const PlanStepRow = memo(function PlanStepRow({ step }: { step: PlanStep }) {
  const [pop, setPop] = useState(false);
  const prevStatusRef = useRef(step.status);
  const popTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (prevStatusRef.current === step.status) {
      return;
    }
    prevStatusRef.current = step.status;
    setPop(true);
    window.clearTimeout(popTimerRef.current);
    popTimerRef.current = window.setTimeout(() => {
      setPop(false);
      popTimerRef.current = undefined;
    }, MARK_POP_MS);
  }, [step.status]);

  useEffect(() => {
    return () => window.clearTimeout(popTimerRef.current);
  }, []);

  return (
    <div className={pop ? `${planStepClass(step.status)} plan-mark-pop` : planStepClass(step.status)} role="listitem">
      <span className="plan-mark">
        <PlanStepMark status={step.status} />
      </span>
      <span className="plan-text">{step.text}</span>
    </div>
  );
});

/** 步骤状态图标:○(pending,var(--faint))/ ◐(in_progress,描边圆+半填,var(--working))/ ✓(completed,var(--idle)) */
function PlanStepMark({ status }: { status: string }) {
  if (status === 'completed') {
    return (
      <svg
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M20 6 9 17l-5-5" />
      </svg>
    );
  }
  if (status === 'in_progress') {
    return (
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        <circle cx="12" cy="12" r="9" />
        <path d="M12 3a9 9 0 0 1 0 18Z" fill="currentColor" stroke="none" />
      </svg>
    );
  }
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
    </svg>
  );
}
