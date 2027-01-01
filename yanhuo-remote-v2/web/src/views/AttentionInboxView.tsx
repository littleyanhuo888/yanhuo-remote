import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CloudApproval,
  CloudHost,
  CloudItem,
  CloudOutlineResult,
  CloudSessionRecord,
  CloudTurn,
} from '../lib/transport/types';
import { formatRelativeTime } from '../lib/format';
import { usePullToRefresh } from '../hooks/usePullToRefresh';
import { AttentionDot } from '../components/attention/AttentionDot';
import type { AttentionState } from '../components/attention/AttentionDot';
import './attention-inbox.css';

/* ═══════════════════════════════════════════════════════════════════════
 * AttentionInboxView(RFC v3 §5.3)— 跨 host 注意力收件箱。
 *
 * 覆盖四类行:
 *   1. pending approvals(待审批):非表单审批在行内直接给 4-option 回答按钮;
 *      elicitation 表单审批没有选项可点,如实标注并只走深链。
 *   2. interrupted/error turns(失败/中断):取每会话最近一个 turn;一旦用户
 *      在该会话继续推进(出现更新的 turn),旧失败自然消失 —— 与 desktop
 *      "Needs You" 语义一致,不做本地已读状态(那是伪造数据)。
 *   3. recently completed turns(最近完成):每会话最近一个完成 turn,
 *      默认 4 小时窗口(completedWindowMs 可调)。
 *   4. usage-limit waiting(额度限制等待):命中限额的会话,显示重置时间/
 *      是否已预约自动恢复。
 *
 * 数据源依赖注入:视图本身不触碰网络;createCloudAttentionInboxSource
 * 是基于 RemoteTransport 的默认实现(host 扫描聚合),测试可注入假的 source。
 * 深链兼容:onOpenSession(hostId, sessionId, approvalId?) 与现有
 * ?hostId=&sessionId=&approvalId= URL 契约一一对应,由 lead 接线到导航。
 *
 * 诚实边界:
 *   - 扫描有界:每主机只扫最近 scanSessionLimit(默认 8)个会话;注意力行
 *     按定义出现在最近活跃的会话里,该界限极少藏行,但确实存在 —— UI 不声称
 *     "全部"。离线主机无法扫描,数量如实汇总显示。
 *   - getOutline 在旧 host 上可能不存在:该主机整体降级为一条 problem 提示,
 *     绝不让扫描失败拖垮整个收件箱,也不重试循环。
 *   - 审批回答失败在行内显示错误,不静默吞掉。
 * ═══════════════════════════════════════════════════════════════════════ */

export type AttentionRowKind = 'approval' | 'turn_error' | 'turn_completed' | 'usage_limit';

export interface AttentionRow {
  /** 稳定行 key:hostId:sessionId:kind:refId。 */
  id: string;
  kind: AttentionRowKind;
  hostId: string;
  hostName: string;
  sessionId: string;
  sessionTitle: string;
  /** 排序时间戳:审批 startedAtMs / turn completedAtMs(失败 turn 用 startedAtMs)/ usageLimit hitAtMs。 */
  ts: number;

  // ── approval 行 ──
  approvalId?: string;
  approvalTitle?: string;
  approvalDescription?: string;
  approvalOptions?: Array<{ optionId: string; label: string; kind?: string }>;
  /** true 表示 elicitation 表单审批:无 4-option 可点,只能深链进会话回答。 */
  approvalIsForm?: boolean;

  // ── turn 行 ──
  turnId?: string;
  /** 线格式原值:'failed' | 'interrupted' | 'completed'。 */
  turnStatus?: string;
  turnErrorMessage?: string;
  turnErrorKind?: string;

  // ── usage_limit 行 ──
  usageLimitHitAtMs?: number;
  usageLimitResetsAtMs?: number;
  usageLimitResumeAtReset?: boolean;
  usageLimitResumesAtMs?: number;
  usageLimitWindow?: string;
  usageLimitModel?: string;
}

/** 单主机扫描降级提示:主机过旧/网络错误等,绝不影响其它主机。 */
export interface AttentionScanProblem {
  hostId: string;
  hostName: string;
  error: string;
}

export interface AttentionScanResult {
  rows: AttentionRow[];
  problems: AttentionScanProblem[];
  /** 离线无法扫描的主机数(不是错误,如实告知覆盖范围)。 */
  offlineHosts: number;
  scannedAt: number;
  /** 实际使用的每主机扫描会话上限;UI 据此如实披露覆盖边界,缺省时不显示。 */
  sessionScanLimit?: number;
}

/** 收件箱数据源:scan 聚合跨 host 行;respondToApproval 行内回答审批。 */
export interface AttentionInboxDataSource {
  scan(): Promise<AttentionScanResult>;
  respondToApproval(row: AttentionRow, optionId: string): Promise<void>;
}

/** scan 实现需要的 transport 最小结构面(ControlCloudTransport 满足)。 */
export interface AttentionScanTransport {
  listHosts(): Promise<CloudHost[]>;
  listSessions(hostId: string, limit?: number): Promise<CloudSessionRecord[]>;
  getOutline(hostId: string, sessionId: string, options?: { nestedSubagents?: boolean }): Promise<CloudOutlineResult>;
  respondToApproval(hostId: string, sessionId: string, approvalId: string, optionId: string, optionKind?: string): Promise<void>;
}

export interface CreateAttentionInboxSourceOptions {
  /** 每主机扫描的最近会话数上限;默认 8。 */
  sessionScanLimit?: number;
  /** "最近完成"行的时间窗口;默认 4 小时。 */
  completedWindowMs?: number;
  /** 主机级并发;默认 3。 */
  hostConcurrency?: number;
  /** 单主机内会话并发;默认 4。 */
  sessionConcurrency?: number;
  now?: () => number;
}

export const ATTENTION_INBOX_DEFAULT_SESSION_SCAN_LIMIT = 8;
export const ATTENTION_INBOX_DEFAULT_COMPLETED_WINDOW_MS = 4 * 3600_000;

/** 有限并发 map:保持输入顺序,错误经 onError 下沉而不是炸掉整批。 */
async function mapBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) {
        return;
      }
      results[index] = await run(items[index] as T);
    }
  });
  await Promise.all(workers);
  return results;
}

function isMissingProcedure(error: unknown): boolean {
  return error instanceof Error && error.name === 'CloudProcedureMissingError';
}

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : '扫描失败';
}

function sessionTitleOf(record: CloudSessionRecord, outlineSessionTitle: string | undefined): string {
  const title = record.title ?? outlineSessionTitle ?? '';
  if (title && title.trim()) {
    return title.trim();
  }
  return record.sessionId.slice(0, 8);
}

/** approval detail 的纯文本摘要(reason 优先,其次第一段 text/terminal)。 */
function approvalDescriptionOf(item: CloudApproval): string {
  if (item.reason) {
    return item.reason;
  }
  for (const part of item.detail ?? []) {
    if (part.type === 'text' && part.text) {
      return part.text;
    }
    if (part.type === 'terminal' && part.command) {
      return part.command;
    }
  }
  return '';
}

function latestTurn(turns: readonly CloudTurn[]): CloudTurn | null {
  let latest: CloudTurn | null = null;
  for (const turn of turns) {
    if (!latest || turn.startedAtMs > latest.startedAtMs) {
      latest = turn;
    }
  }
  return latest;
}

/**
 * 从单会话 outline 推导注意力行。纯函数、无网络;只搬线格式里真实存在的
 * 数据,任何缺失都表现为"没有该行",绝不合成。
 */
export function deriveAttentionRows(
  hostId: string,
  hostName: string,
  record: CloudSessionRecord,
  outline: Extract<CloudOutlineResult, { ok: true }>['outline'],
  options: { completedWindowMs: number; now: number },
): AttentionRow[] {
  const rows: AttentionRow[] = [];
  const session = outline.session;
  const title = sessionTitleOf(record, session?.title);
  const base = { hostId, hostName, sessionId: record.sessionId, sessionTitle: title };

  // 1. pending approvals(嵌套审批同样可回答,host 本就平铺保留它们)。
  for (const stored of outline.items) {
    const item: CloudItem = stored.item;
    if (item.kind !== 'approval_request') {
      continue;
    }
    const approval = item as CloudApproval;
    if (approval.status !== 'pending') {
      continue;
    }
    const isForm = Boolean(approval.form);
    rows.push({
      ...base,
      id: `${hostId}:${record.sessionId}:approval:${item.id}`,
      kind: 'approval',
      ts: item.startedAtMs || 0,
      approvalId: item.id,
      approvalTitle: approval.title || '需要审批',
      approvalDescription: approvalDescriptionOf(approval),
      approvalOptions: (approval.options ?? []).map((option) => ({
        optionId: option.optionId,
        label: option.label,
        ...(option.kind ? { kind: option.kind } : {}),
      })),
      approvalIsForm: isForm,
    });
  }

  // 2. usage-limit waiting。
  if (session?.usageLimit) {
    const limit = session.usageLimit;
    rows.push({
      ...base,
      id: `${hostId}:${record.sessionId}:usage_limit`,
      kind: 'usage_limit',
      ts: limit.hitAtMs || 0,
      usageLimitHitAtMs: limit.hitAtMs,
      ...(limit.resetsAtMs !== undefined ? { usageLimitResetsAtMs: limit.resetsAtMs } : {}),
      ...(limit.resumeAtReset !== undefined ? { usageLimitResumeAtReset: limit.resumeAtReset } : {}),
      ...(limit.resumesAtMs !== undefined ? { usageLimitResumesAtMs: limit.resumesAtMs } : {}),
      ...(limit.window ? { usageLimitWindow: limit.window } : {}),
      ...(limit.model ? { usageLimitModel: limit.model } : {}),
    });
  }

  // 3. 最近 turn 的失败/中断/完成。只看每会话最新一个 turn:更新的 turn
  //    一旦存在,旧结果就不再是"会话当前状态",自然退出收件箱。
  const latest = latestTurn(outline.turns);
  if (latest) {
    if (latest.status === 'failed' || latest.status === 'interrupted') {
      rows.push({
        ...base,
        id: `${hostId}:${record.sessionId}:turn_error:${latest.id}`,
        kind: 'turn_error',
        ts: latest.completedAtMs ?? latest.startedAtMs ?? 0,
        turnId: latest.id,
        turnStatus: latest.status,
        ...(latest.error?.message ? { turnErrorMessage: latest.error.message } : {}),
        ...(latest.error?.kind ? { turnErrorKind: latest.error.kind } : {}),
      });
    } else if (latest.status === 'completed') {
      const completedAt = latest.completedAtMs ?? latest.startedAtMs ?? 0;
      if (completedAt > 0 && options.now - completedAt <= options.completedWindowMs) {
        rows.push({
          ...base,
          id: `${hostId}:${record.sessionId}:turn_completed:${latest.id}`,
          kind: 'turn_completed',
          ts: completedAt,
          turnId: latest.id,
          turnStatus: 'completed',
        });
      }
    }
  }

  return rows;
}

/**
 * 默认收件箱数据源:listHosts → 每台在线主机 listSessions → 每会话
 * getOutline 聚合。所有失败都局部降级:主机级错误进 problems,会话级错误
 * 进 problems,procedure missing 时停止扫描该主机其余会话(旧 host 没有
 * outline 端点,继续扫只会重复同样的失败)。
 */
export function createCloudAttentionInboxSource(
  transport: AttentionScanTransport,
  options: CreateAttentionInboxSourceOptions = {},
): AttentionInboxDataSource {
  const sessionScanLimit = options.sessionScanLimit ?? ATTENTION_INBOX_DEFAULT_SESSION_SCAN_LIMIT;
  const completedWindowMs = options.completedWindowMs ?? ATTENTION_INBOX_DEFAULT_COMPLETED_WINDOW_MS;
  const hostConcurrency = options.hostConcurrency ?? 3;
  const sessionConcurrency = options.sessionConcurrency ?? 4;
  const now = options.now ?? (() => Date.now());

  return {
    async scan() {
      const hosts = await transport.listHosts();
      const online = hosts.filter((host) => host.online);
      const offlineHosts = hosts.length - online.length;
      const problems: AttentionScanProblem[] = [];
      const rows: AttentionRow[] = [];

      await mapBounded(online, hostConcurrency, async (host) => {
        const hostName = host.name || host.hostId;
        let sessions: CloudSessionRecord[];
        try {
          sessions = await transport.listSessions(host.hostId, sessionScanLimit);
        } catch (error) {
          problems.push({
            hostId: host.hostId,
            hostName,
            error: isMissingProcedure(error) ? '主机版本过旧,无法扫描会话' : errorText(error),
          });
          return;
        }
        const recent = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, sessionScanLimit);
        let hostUnsupported = false;
        await mapBounded(recent, sessionConcurrency, async (record) => {
          if (hostUnsupported) {
            return;
          }
          try {
            const result = await transport.getOutline(host.hostId, record.sessionId);
            if (!result.ok) {
              // reset 语义:该会话 journal 此刻不可读;如实跳过,不合成空行。
              return;
            }
            rows.push(
              ...deriveAttentionRows(host.hostId, hostName, record, result.outline, {
                completedWindowMs,
                now: now(),
              }),
            );
          } catch (error) {
            if (isMissingProcedure(error)) {
              // 并发的会话扫描会同时撞上同一个缺失端点;只有第一枪记录
              // host 级 problem,其余静默合并 —— 一条提示如实代表整台主机。
              if (!hostUnsupported) {
                hostUnsupported = true;
                problems.push({ hostId: host.hostId, hostName, error: '主机版本过旧,不支持收件箱扫描' });
              }
              return;
            }
            problems.push({
              hostId: host.hostId,
              hostName,
              error: `会话 ${record.sessionId.slice(0, 8)} 扫描失败:${errorText(error)}`,
            });
          }
        });
      });

      // 稳定排序:动作型行(审批/限额)在前,失败中断其次,完成通报垫底;
      // 组内按时间倒序。分组顺序即 UI 分区顺序,避免渲染层再排。
      const rank: Record<AttentionRowKind, number> = { approval: 0, usage_limit: 1, turn_error: 2, turn_completed: 3 };
      rows.sort((a, b) => (rank[a.kind] !== rank[b.kind] ? rank[a.kind] - rank[b.kind] : b.ts - a.ts));

      return { rows, problems, offlineHosts, scannedAt: now(), sessionScanLimit };
    },

    async respondToApproval(row, optionId) {
      if (!row.approvalId) {
        throw new Error('该行没有可回答的审批。');
      }
      const option = row.approvalOptions?.find((candidate) => candidate.optionId === optionId);
      await transport.respondToApproval(row.hostId, row.sessionId, row.approvalId, optionId, option?.kind);
    },
  };
}

/* ───────────────────────────── 视图组件 ───────────────────────────── */

export interface AttentionInboxViewProps {
  source: AttentionInboxDataSource;
  onBack: () => void;
  /** 深链导航:与 ?hostId=&sessionId=&approvalId= URL 契约对应,lead 接线到 navigateView。 */
  onOpenSession: (hostId: string, sessionId: string, approvalId?: string) => void;
  /** 挂载后自动扫描间隔;0 关闭自动刷新,默认 30s。下拉/按钮刷新始终可用。 */
  refreshIntervalMs?: number;
}

const SECTION_ORDER: readonly { kind: AttentionRowKind; title: string }[] = [
  { kind: 'approval', title: '待审批' },
  { kind: 'usage_limit', title: '额度限制等待' },
  { kind: 'turn_error', title: '失败与中断' },
  { kind: 'turn_completed', title: '最近完成' },
];

const ROW_DOT: Record<AttentionRowKind, AttentionState> = {
  approval: 'permission',
  usage_limit: 'permission',
  turn_error: 'failed',
  turn_completed: 'idle',
};

function rowDotTitle(row: AttentionRow): string {
  switch (row.kind) {
    case 'approval':
      return '等待审批';
    case 'usage_limit':
      return '额度限制等待';
    case 'turn_error':
      return row.turnStatus === 'interrupted' ? '已中断' : '失败';
    case 'turn_completed':
      return '已完成';
  }
}

/**
 * 未来时刻的诚实格式化:额度重置/预约恢复都在未来,formatRelativeTime 只
 * 覆盖过去(未来会被它误报成「刚刚」)。一分钟内如实说"即将"。
 */
function formatFutureTime(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) {
    return '—';
  }
  const diff = timestamp - Date.now();
  if (diff <= 60_000) {
    return '即将';
  }
  if (diff < 3_600_000) {
    return `${Math.floor(diff / 60_000)} 分钟后`;
  }
  const date = new Date(timestamp);
  const sameDay = new Date().toDateString() === date.toDateString();
  const clock = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  if (sameDay) {
    return clock;
  }
  return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${clock}`;
}

function usageLimitSummary(row: AttentionRow): string {
  const parts: string[] = [];
  if (row.usageLimitResetsAtMs) {
    parts.push(`预计 ${formatFutureTime(row.usageLimitResetsAtMs)} 重置`);
  }
  if (row.usageLimitResumeAtReset) {
    parts.push(row.usageLimitResumesAtMs ? `已预约 ${formatFutureTime(row.usageLimitResumesAtMs)} 自动恢复` : '已预约重置后自动恢复');
  }
  if (row.usageLimitModel) {
    parts.push(`模型 ${row.usageLimitModel}`);
  }
  return parts.join(' · ');
}

const backIcon = (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="m15 18-6-6 6-6" />
  </svg>
);

const refreshIcon = (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" />
    <path d="M21 3v5h-5" />
  </svg>
);

const chevronIcon = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="m9 18 6-6-6-6" />
  </svg>
);

/**
 * 注意力收件箱视图。纯展示 + 本地 UI 状态:扫描数据全部来自注入的 source,
 * 行点击/审批回答经 props 上抛。轮询、下拉刷新、手动刷新三种触发都汇入同
 * 一个 scan 通道,scan 进行中重复触发会被合并而不是叠加。
 */
export function AttentionInboxView({ source, onBack, onOpenSession, refreshIntervalMs = 30_000 }: AttentionInboxViewProps) {
  const [result, setResult] = useState<AttentionScanResult | null>(null);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState('');
  const [respondBusy, setRespondBusy] = useState<Record<string, boolean>>({});
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const scanInFlight = useRef<Promise<void> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const runScan = useCallback(() => {
    if (scanInFlight.current) {
      return scanInFlight.current;
    }
    const promise = (async () => {
      if (mountedRef.current) {
        setScanning(true);
      }
      try {
        const next = await source.scan();
        if (mountedRef.current) {
          setResult(next);
          setScanError('');
        }
      } catch (error) {
        if (mountedRef.current) {
          setScanError(errorText(error));
        }
      } finally {
        if (mountedRef.current) {
          setScanning(false);
        }
        scanInFlight.current = null;
      }
    })();
    scanInFlight.current = promise;
    return promise;
  }, [source]);

  // 首扫 + 轮询;页面隐藏时跳过节拍,恢复可见时立即补一拍。
  useEffect(() => {
    void runScan();
    if (refreshIntervalMs <= 0) {
      return;
    }
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') {
        return;
      }
      void runScan();
    }, refreshIntervalMs);
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        void runScan();
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [runScan, refreshIntervalMs]);

  const respond = useCallback(
    async (row: AttentionRow, optionId: string) => {
      setRespondBusy((previous) => ({ ...previous, [row.id]: true }));
      setRowErrors((previous) => {
        const next = { ...previous };
        delete next[row.id];
        return next;
      });
      try {
        await source.respondToApproval(row, optionId);
        // 回答成功后立即重扫:host journal 更新有一点传播延迟,若行仍在
        // 也只是如实再显示一轮,不做本地假删除。
        void runScan();
      } catch (error) {
        if (mountedRef.current) {
          setRowErrors((previous) => ({ ...previous, [row.id]: errorText(error) }));
        }
      } finally {
        if (mountedRef.current) {
          setRespondBusy((previous) => {
            const next = { ...previous };
            delete next[row.id];
            return next;
          });
        }
      }
    },
    [source, runScan],
  );

  const pull = usePullToRefresh<HTMLDivElement>({ onRefresh: runScan });

  const sections = SECTION_ORDER.map((section) => ({
    ...section,
    rows: (result?.rows ?? []).filter((row) => row.kind === section.kind),
  })).filter((section) => section.rows.length > 0);

  const empty = result !== null && !scanError && sections.length === 0;

  return (
    <div className="ainbox-root">
      <header className="ainbox-head">
        <button type="button" className="ainbox-back" onClick={onBack} aria-label="返回">
          {backIcon}
        </button>
        <div className="ainbox-title">收件箱</div>
        <button
          type="button"
          className={`ainbox-refresh${scanning ? ' ainbox-refresh-busy' : ''}`}
          onClick={() => void runScan()}
          aria-label="刷新"
          disabled={scanning}
        >
          {refreshIcon}
        </button>
      </header>

      <div className="ainbox-scroll" ref={pull.ref} style={{ transform: pull.pullDistance ? `translateY(${pull.pullDistance}px)` : undefined }}>
        {pull.phase !== 'idle' ? (
          <div className="ainbox-pull" aria-hidden="true">
            {pull.phase === 'refreshing' ? '正在刷新…' : pull.canRelease ? '松开刷新' : '下拉刷新'}
          </div>
        ) : null}

        {result && result.problems.length > 0 ? (
          <div className="ainbox-problems" role="status">
            {result.problems.map((problem, index) => (
              <div className="ainbox-problem" key={`${problem.hostId}:${index}`}>
                {problem.hostName}:{problem.error}
              </div>
            ))}
          </div>
        ) : null}

        {result && result.offlineHosts > 0 ? (
          <div className="ainbox-offline" role="status">
            {result.offlineHosts} 台主机离线,未纳入扫描。
          </div>
        ) : null}

        {result ? (
          <div className="ainbox-offline" role="status">
            覆盖边界:每台主机仅扫描最近 {result.sessionScanLimit ?? ATTENTION_INBOX_DEFAULT_SESSION_SCAN_LIMIT} 个会话,更早会话的待办不在此列。
          </div>
        ) : null}

        {scanError ? (
          <div className="ainbox-error" role="alert">
            <div className="ainbox-error-text">扫描失败:{scanError}</div>
            <button type="button" className="ainbox-error-retry" onClick={() => void runScan()}>
              重试
            </button>
          </div>
        ) : null}

        {result === null && !scanError ? (
          <div className="ainbox-skeleton" aria-label="正在扫描">
            {[0, 1, 2].map((index) => (
              <div className="ainbox-skeleton-row" key={index} />
            ))}
          </div>
        ) : null}

        {empty ? <div className="ainbox-empty">没有需要你处理的事项。</div> : null}

        {sections.map((section) => (
          <section className="ainbox-section" key={section.kind} aria-label={section.title}>
            <h2 className="ainbox-section-title">{section.title}</h2>
            <ul className="ainbox-list">
              {section.rows.map((row) => {
                const busy = respondBusy[row.id] === true;
                const rowError = rowErrors[row.id];
                const canAnswerInline = row.kind === 'approval' && !row.approvalIsForm && (row.approvalOptions?.length ?? 0) > 0;
                return (
                  <li className="ainbox-row" key={row.id}>
                    <button
                      type="button"
                      className="ainbox-row-main"
                      onClick={() => onOpenSession(row.hostId, row.sessionId, row.approvalId)}
                      aria-label={`${rowDotTitle(row)}:${row.sessionTitle}`}
                    >
                      <span className="ainbox-row-dot">
                        <AttentionDot state={ROW_DOT[row.kind]} title={rowDotTitle(row)} />
                      </span>
                      <span className="ainbox-row-body">
                        <span className="ainbox-row-title">
                          {row.kind === 'approval' ? (row.approvalTitle ?? '需要审批') : null}
                          {row.kind === 'usage_limit' ? '命中额度限制' : null}
                          {row.kind === 'turn_error' ? (row.turnStatus === 'interrupted' ? '会话被中断' : '会话失败') : null}
                          {row.kind === 'turn_completed' ? '任务已完成' : null}
                        </span>
                        <span className="ainbox-row-meta">
                          {row.hostName} · {row.sessionTitle}
                          {row.ts > 0 ? ` · ${formatRelativeTime(row.ts)}` : ''}
                        </span>
                        {row.kind === 'approval' && row.approvalDescription ? (
                          <span className="ainbox-row-detail">{row.approvalDescription}</span>
                        ) : null}
                        {row.kind === 'approval' && row.approvalIsForm ? (
                          <span className="ainbox-row-detail">需要进入会话填写结构化回答</span>
                        ) : null}
                        {row.kind === 'usage_limit' ? (
                          <span className="ainbox-row-detail">{usageLimitSummary(row) || '等待额度重置或手动恢复'}</span>
                        ) : null}
                        {row.kind === 'turn_error' && row.turnErrorMessage ? (
                          <span className="ainbox-row-detail">{row.turnErrorMessage}</span>
                        ) : null}
                      </span>
                      <span className="ainbox-row-chev" aria-hidden="true">
                        {chevronIcon}
                      </span>
                    </button>

                    {canAnswerInline ? (
                      <div className="ainbox-actions">
                        {(row.approvalOptions ?? []).slice(0, 4).map((option) => (
                          <button
                            type="button"
                            key={option.optionId}
                            className={`ainbox-action${String(option.kind ?? '').includes('reject') ? ' ainbox-action-reject' : ''}`}
                            disabled={busy}
                            onClick={() => void respond(row, option.optionId)}
                          >
                            {busy ? '发送中…' : option.label || option.optionId}
                          </button>
                        ))}
                      </div>
                    ) : null}

                    {rowError ? (
                      <div className="ainbox-row-error" role="alert">
                        回答失败:{rowError}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}

export default AttentionInboxView;
