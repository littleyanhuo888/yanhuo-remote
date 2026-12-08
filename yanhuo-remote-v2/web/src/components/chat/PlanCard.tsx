import { useState } from 'react';
import type { PlanItem, PlanStep } from '../../lib/viewModels';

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
 * 步骤行状态图标 ○ / ◐ / ✓ 全部 SVG 绘制;completed 文字删除线(var(--faint))。
 */
export function PlanCard({ item }: PlanCardProps) {
  const [collapsed, setCollapsed] = useState(false);
  const done = item.steps.filter((step) => step.status === 'completed').length;
  return (
    <div className={collapsed ? 'plan-card plan-collapsed' : 'plan-card'}>
      <button
        type="button"
        className="plan-head hit"
        aria-expanded={!collapsed}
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
        <div className="plan-steps">
          {item.steps.map((step) => (
            <PlanStepRow key={step.id} step={step} />
          ))}
        </div>
      </div>
    </div>
  );
}

function PlanStepRow({ step }: { step: PlanStep }) {
  return (
    <div className={planStepClass(step.status)}>
      <span className="plan-mark">
        <PlanStepMark status={step.status} />
      </span>
      <span className="plan-text">{step.text}</span>
    </div>
  );
}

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
