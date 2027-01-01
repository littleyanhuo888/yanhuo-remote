import { memo, useState } from 'react';
import type { ToolGroupItem, ToolItem } from '../../lib/viewModels';
import { ThoughtCard } from './ThoughtCard';
import { ToolCard } from './ToolCard';
import './ToolGroupCard.css';

export interface ToolGroupCardProps {
  item: ToolGroupItem;
  /** 与 ToolCard 相同的 blob 按需物化回调;组内逐卡透传。 */
  onLoadBlob?: (item: ToolItem) => void | Promise<void>;
}

/** 状态归类:ACP/hostd 的 status 词表不统一,按补丁 02 徽章语义归到六类。 */
type GroupCategory = 'running' | 'completed' | 'failed' | 'interrupted' | 'rejected' | 'other';

function categorizeStatus(status: string): GroupCategory {
  const normalized = status.trim().toLowerCase();
  if (normalized === 'completed' || normalized === 'complete' || normalized === 'success' || normalized === 'succeeded' || normalized === 'done') {
    return 'completed';
  }
  if (normalized === 'failed' || normalized === 'failure' || normalized === 'error') {
    return 'failed';
  }
  if (normalized === 'interrupted' || normalized === 'cancelled' || normalized === 'canceled') {
    return 'interrupted';
  }
  if (normalized === 'declined' || normalized === 'rejected' || normalized === 'denied' || normalized === 'skipped') {
    return 'rejected';
  }
  if (normalized === 'pending' || normalized === 'in_progress' || normalized === 'running') {
    return 'running';
  }
  return 'other';
}

interface GroupSummary {
  running: number;
  completed: number;
  failed: number;
  interrupted: number;
  rejected: number;
  other: number;
}

/**
 * 计数与状态汇总以 item.statusCounts 为权威来源(跨代理契约);
 * 唯一修正:被 sweep 标记 interrupted=true 的工具 status 仍停留在 in_progress/pending,
 * 这部分要从 running 挪到 interrupted,否则中断的组永远显示「运行中」。
 */
function summarizeGroup(item: ToolGroupItem): GroupSummary {
  const summary: GroupSummary = { running: 0, completed: 0, failed: 0, interrupted: 0, rejected: 0, other: 0 };
  for (const [status, count] of Object.entries(item.statusCounts)) {
    if (!Number.isFinite(count) || count <= 0) {
      continue;
    }
    summary[categorizeStatus(status)] += count;
  }
  for (const tool of item.tools) {
    if (tool.interrupted === true && categorizeStatus(tool.status) === 'running' && summary.running > 0) {
      summary.running -= 1;
      summary.interrupted += 1;
    }
  }
  return summary;
}

const CATEGORY_LABELS: Record<GroupCategory, string> = {
  running: '运行中',
  completed: '已完成',
  failed: '失败',
  interrupted: '已中断',
  rejected: '已拒绝',
  other: '其他',
};

/** chips 展示顺序:运行中最优先,其次失败/中断这类需要注意的,最后完成/拒绝/其他。 */
const CHIP_ORDER: { category: GroupCategory; dotClass: string }[] = [
  { category: 'running', dotClass: 'toolgrp-dot toolgrp-dot-run' },
  { category: 'failed', dotClass: 'toolgrp-dot toolgrp-dot-fail' },
  { category: 'interrupted', dotClass: 'toolgrp-dot toolgrp-dot-int' },
  { category: 'completed', dotClass: 'toolgrp-dot toolgrp-dot-done' },
  { category: 'rejected', dotClass: 'toolgrp-dot toolgrp-dot-off' },
  { category: 'other', dotClass: 'toolgrp-dot toolgrp-dot-oth' },
];

/**
 * 连续工具分组卡:同一 turn 内连续 3+ 个工具调用折叠成一行
 * 「N 个工具调用 + 状态汇总 + 收起/展开」。
 * 默认策略遵循补丁 02 编辑 5 语义:分组建立时 collapsed=false(默认展开,用户可收起);
 * 整组 200ms grid-template-rows + opacity 过渡(reduced-motion 由全局开关通杀);
 * 折叠时子卡保持挂载,各工具卡自己的展开/复制/截断状态不丢失;
 * 展开后按原始顺序逐个渲染 ToolCard,onLoadBlob 逐卡透传。
 * memo:聚合器按 tools 浅相等复用组引用,无变化的组不重渲染;
 * 组内某工具更新 → 组引用更换 → 仅该组重渲染,未变工具卡再靠自身 memo 跳过。
 */
function ToolGroupCardInner({ item, onLoadBlob }: ToolGroupCardProps) {
  const [collapsed, setCollapsed] = useState(false);
  const summary = summarizeGroup(item);
  const count = item.toolCount > 0 ? item.toolCount : item.tools.length;

  // aria-label 状态明细:只播报非零类(如"5 个工具调用,已完成 3,失败 1,运行中 1")
  const detailParts: string[] = [];
  for (const { category } of CHIP_ORDER) {
    const value = summary[category];
    if (value > 0) {
      detailParts.push(`${CATEGORY_LABELS[category]} ${value}`);
    }
  }
  const headLabel = `${count} 个工具调用${detailParts.length > 0 ? `,${detailParts.join(',')}` : ''},${
    collapsed ? '点按展开' : '点按收起'
  }`;

  return (
    <div className={collapsed ? 'toolgrp' : 'toolgrp toolgrp-open'}>
      <button type="button" className="toolgrp-head hit" aria-expanded={!collapsed} aria-label={headLabel} onClick={() => setCollapsed(!collapsed)}>
        <svg
          className="toolgrp-ico"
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
        <span className="toolgrp-count">{count} 个工具调用</span>
        <span className="toolgrp-chips" aria-hidden="true">
          {CHIP_ORDER.map(({ category, dotClass }) => {
            const value = summary[category];
            if (value <= 0) {
              return null;
            }
            return (
              <span key={category} className="toolgrp-chip">
                <span className={dotClass} />
                {value}
              </span>
            );
          })}
        </span>
        <span className="toolgrp-toggle">{collapsed ? '展开' : '收起'}</span>
        <svg
          className="toolgrp-chev"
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
      <div className="toolgrp-body">
        <div className="toolgrp-clip">
          <div className="toolgrp-items">
            {(item.steps ?? item.tools).map((tool) => tool.type === 'thought' ? (
              <ThoughtCard key={tool.key} item={tool} />
            ) : (
              <ToolCard key={tool.key} item={tool} onLoadBlob={onLoadBlob} />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

/** memo 包裹:组引用不变(tools 浅相等)时整组跳过重渲染。 */
export const ToolGroupCard = memo(ToolGroupCardInner);
