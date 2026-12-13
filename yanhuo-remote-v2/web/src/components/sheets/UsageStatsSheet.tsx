import { useMemo, useState } from 'react';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import type { StatsUsageResult, UsageDayStats, UsageModelStats } from '../../lib/types';
import './sheets.css';

/**
 * 用量统计弹层(Wave 3)。
 * 数据完全由调用方注入;图表为零依赖原生 HTML/CSS 条形图,不引入运行时库。
 * stats.usage 契约按 UTC 日桶返回(含零用量日),这里只负责聚合、格式化与展示。
 */

export interface UsageStatsSheetProps {
  open: boolean;
  onClose: () => void;
  data: StatsUsageResult | null;
  loading?: boolean;
  error?: string | null;
  onRefresh: () => void;
}

type UsageChartMetric = 'tokens' | 'cost';

interface ModelAggregate extends UsageModelStats {
  totalTokens: number;
}

const closeIcon = (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M18 6 6 18" />
    <path d="m6 6 12 12" />
  </svg>
);

const refreshIcon = (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M21 12a9 9 0 0 1-15.5 6.2" />
    <path d="M3 12a9 9 0 0 1 15.5-6.2" />
    <path d="M18.5 2v4h-4" />
    <path d="M5.5 22v-4h4" />
  </svg>
);

function totalTokens(metrics: { inputTokens: number; outputTokens: number }): number {
  return metrics.inputTokens + metrics.outputTokens;
}

function formatCompactNumber(value: number): string {
  if (!Number.isFinite(value)) {
    return '—';
  }
  const absolute = Math.abs(value);
  if (absolute >= 100_000_000) {
    return `${(value / 100_000_000).toFixed(absolute >= 1_000_000_000 ? 0 : 1)} 亿`;
  }
  if (absolute >= 10_000) {
    return `${(value / 10_000).toFixed(absolute >= 100_000 ? 0 : 1)} 万`;
  }
  return value.toLocaleString('zh-CN');
}

function formatFullNumber(value: number): string {
  if (!Number.isFinite(value)) {
    return '—';
  }
  return Math.round(value).toLocaleString('zh-CN');
}

function formatCostUsd(value: number): string {
  if (!Number.isFinite(value)) {
    return '—';
  }
  if (value === 0) {
    return '$0.00';
  }
  const absolute = Math.abs(value);
  if (absolute >= 1) {
    return `$${value.toFixed(2)}`;
  }
  if (absolute >= 0.01) {
    return `$${value.toFixed(3)}`;
  }
  return `$${value.toFixed(4)}`;
}

function shortDay(day: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    return `${day.slice(5, 7)}/${day.slice(8, 10)}`;
  }
  return day;
}

function metricValue(day: UsageDayStats, metric: UsageChartMetric): number {
  return metric === 'tokens' ? totalTokens(day) : day.costUsd;
}

function formatMetricValue(value: number, metric: UsageChartMetric): string {
  return metric === 'tokens' ? formatCompactNumber(value) : formatCostUsd(value);
}

function displayModelName(model: string): string {
  if (!model || model === 'unknown') {
    return '未标注模型';
  }
  return model;
}

function aggregateModels(daily: UsageDayStats[]): ModelAggregate[] {
  const byModel = new Map<string, ModelAggregate>();
  for (const day of daily) {
    for (const modelStats of day.models) {
      const key = modelStats.model || 'unknown';
      const existing = byModel.get(key) ?? {
        model: key,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        turnCount: 0,
        totalTokens: 0,
      };
      existing.inputTokens += modelStats.inputTokens;
      existing.outputTokens += modelStats.outputTokens;
      existing.costUsd += modelStats.costUsd;
      existing.turnCount += modelStats.turnCount;
      existing.totalTokens += modelStats.inputTokens + modelStats.outputTokens;
      byModel.set(key, existing);
    }
  }
  return Array.from(byModel.values()).sort((a, b) => {
    if (b.costUsd !== a.costUsd) {
      return b.costUsd - a.costUsd;
    }
    if (b.totalTokens !== a.totalTokens) {
      return b.totalTokens - a.totalTokens;
    }
    return a.model.localeCompare(b.model);
  });
}

export function UsageStatsSheet({ open, onClose, data, loading = false, error, onRefresh }: UsageStatsSheetProps) {
  const [metric, setMetric] = useState<UsageChartMetric>('tokens');
  const focusTrap = useFocusTrap<HTMLElement>({ active: open, onClose });

  const daily = useMemo(() => data?.daily ?? [], [data]);
  const models = useMemo(() => aggregateModels(daily), [daily]);
  const activeDays = useMemo(
    () => daily.filter((day) => day.turnCount > 0 || day.inputTokens > 0 || day.outputTokens > 0 || day.costUsd > 0).slice().reverse(),
    [daily],
  );
  const maxMetricValue = useMemo(() => Math.max(0, ...daily.map((day) => metricValue(day, metric))), [daily, metric]);
  const maxModelTokens = useMemo(() => Math.max(0, ...models.map((model) => model.totalTokens)), [models]);
  const totals = data?.totals;
  const totalTokenCount = totals ? totalTokens(totals) : 0;
  const hasUsage = Boolean(totals && (totals.turnCount > 0 || totalTokenCount > 0 || totals.costUsd > 0));
  const initialLoading = loading && !data;

  if (!open) {
    return null;
  }

  return (
    <>
      <div className="sheet-backdrop" onClick={onClose} aria-hidden="true" />
      <section
        className="sheet-root"
        role="dialog"
        aria-modal="true"
        aria-label="用量统计"
        ref={focusTrap.ref}
        tabIndex={-1}
      >
        {loading ? <div className="sheet-busy" role="progressbar" aria-label="加载中" /> : null}
        <div className="sheet-grab" aria-hidden="true" />
        <div className="sheet-head">
          <div className="sheet-title">用量统计</div>
          <button type="button" className="sheet-close" onClick={onClose} aria-label="关闭" title="关闭">
            {closeIcon}
          </button>
        </div>
        <div className="sheet-body">
          <div className="sheet-toolbar">
            <div className="sheet-muted usage-range">
              {data ? `${data.startDay} 至 ${data.endDay} · ${data.timezone || 'UTC'}` : '近 14 天 · UTC'}
            </div>
            <button type="button" className="sheet-icon-button" onClick={onRefresh} disabled={loading} aria-label="刷新用量统计" title="刷新">
              <span className={loading ? 'sheet-spinning' : undefined} aria-hidden="true">{refreshIcon}</span>
              <span>刷新</span>
            </button>
          </div>

          {error ? <div className="sheet-error" role="alert">{error}</div> : null}
          {initialLoading ? (
            <div className="sheet-loading-placeholder">
              <span className="sheet-loading-dot" aria-hidden="true" />
              正在读取用量统计…
            </div>
          ) : null}

          {!initialLoading && data ? (
            <>
              <div className="usage-summary-grid" aria-label="用量汇总">
                <div className="usage-summary-card">
                  <span className="usage-summary-label">总 Token</span>
                  <strong className="usage-summary-value" title={formatFullNumber(totalTokenCount)}>{formatCompactNumber(totalTokenCount)}</strong>
                  <span className="usage-summary-sub">输入 {formatCompactNumber(totals?.inputTokens ?? 0)} · 输出 {formatCompactNumber(totals?.outputTokens ?? 0)}</span>
                </div>
                <div className="usage-summary-card">
                  <span className="usage-summary-label">总费用</span>
                  <strong className="usage-summary-value cost">{formatCostUsd(totals?.costUsd ?? 0)}</strong>
                  <span className="usage-summary-sub">按 hostd 已记录成本汇总</span>
                </div>
                <div className="usage-summary-card">
                  <span className="usage-summary-label">Turn 数</span>
                  <strong className="usage-summary-value">{formatFullNumber(totals?.turnCount ?? 0)}</strong>
                  <span className="usage-summary-sub">含运行中 Turn</span>
                </div>
                <div className="usage-summary-card">
                  <span className="usage-summary-label">活跃天数</span>
                  <strong className="usage-summary-value">{activeDays.length}</strong>
                  <span className="usage-summary-sub">窗口共 {data.days || daily.length} 天</span>
                </div>
              </div>

              {!hasUsage ? (
                <div className="empty-state sheet-empty-inline">
                  <div className="big">暂无用量</div>
                  这个统计窗口内暂无 Token 或费用记录。
                </div>
              ) : (
                <>
                  <div className="sheet-section">
                    <div className="sheet-section-head">
                      <div className="sheet-section-title">每日趋势</div>
                      <div className="sheet-segmented usage-metric-switch" role="group" aria-label="趋势指标">
                        <button type="button" className={metric === 'tokens' ? 'sheet-segment active' : 'sheet-segment'} aria-pressed={metric === 'tokens'} onClick={() => setMetric('tokens')}>Token</button>
                        <button type="button" className={metric === 'cost' ? 'sheet-segment active' : 'sheet-segment'} aria-pressed={metric === 'cost'} onClick={() => setMetric('cost')}>费用</button>
                      </div>
                    </div>
                    <div className={`usage-chart ${metric}`} role="img" aria-label={`每日${metric === 'tokens' ? 'Token' : '费用'}条形图`}>
                      {daily.map((day) => {
                        const value = metricValue(day, metric);
                        const percent = value > 0 && maxMetricValue > 0 ? Math.max(2, (value / maxMetricValue) * 100) : 0;
                        return (
                          <div className="usage-chart-col" key={day.day} title={`${day.day}:${metric === 'tokens' ? `${formatFullNumber(value)} tokens` : formatCostUsd(value)}`}>
                            <span className="usage-chart-track" aria-hidden="true">
                              <span className="usage-chart-bar" style={{ height: `${percent}%` }} />
                            </span>
                            <span className="usage-chart-day">{/^\d{4}-\d{2}-\d{2}$/.test(day.day) ? day.day.slice(8, 10) : shortDay(day.day)}</span>
                          </div>
                        );
                      })}
                    </div>
                    <div className="usage-chart-caption sheet-muted">
                      峰值 {formatMetricValue(maxMetricValue, metric)} · 日期按 UTC 聚合
                    </div>
                  </div>

                  <div className="sheet-section">
                    <div className="sheet-section-title">按模型汇总</div>
                    {models.length === 0 ? (
                      <div className="sheet-faint-note">暂无模型归因数据。</div>
                    ) : (
                      <div className="usage-model-list">
                        {models.map((model) => {
                          const width = model.totalTokens > 0 && maxModelTokens > 0 ? Math.max(2, (model.totalTokens / maxModelTokens) * 100) : 0;
                          return (
                            <div className="usage-model-row" key={model.model}>
                              <div className="usage-model-main">
                                <div className="usage-model-name" title={model.model}>{displayModelName(model.model)}</div>
                                <div className="usage-model-meter" aria-hidden="true"><span style={{ width: `${width}%` }} /></div>
                                <div className="usage-model-sub">
                                  {formatFullNumber(model.inputTokens)} 输入 · {formatFullNumber(model.outputTokens)} 输出 · {formatFullNumber(model.turnCount)} Turn
                                </div>
                              </div>
                              <div className="usage-model-cost mono">{formatCostUsd(model.costUsd)}</div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  <div className="sheet-section">
                    <div className="sheet-section-title">活跃日期</div>
                    <div className="usage-day-list">
                      {activeDays.map((day) => (
                        <div className="usage-day-row" key={day.day}>
                          <div className="usage-day-date mono">{shortDay(day.day)}</div>
                          <div className="usage-day-main">
                            <span>{formatFullNumber(day.inputTokens)} 输入 / {formatFullNumber(day.outputTokens)} 输出</span>
                            <span className="sheet-muted">{formatFullNumber(day.turnCount)} Turn</span>
                          </div>
                          <div className="usage-day-cost mono">{formatCostUsd(day.costUsd)}</div>
                        </div>
                      ))}
                    </div>
                  </div>
                </>
              )}
            </>
          ) : null}

          {!initialLoading && !data && !error ? (
            <div className="empty-state sheet-empty-inline">
              <div className="big">暂无数据</div>
              尚未加载用量统计,请点击刷新。
            </div>
          ) : null}
        </div>
      </section>
    </>
  );
}

export default UsageStatsSheet;
