import { useCallback, useEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import {
  fetchHostDiagnostics,
  isDiagnosticsEndpointGone,
} from './hostDiagnosticsClient';
import type {
  HostDiagnostics,
  HostDiagnosticsConnection,
  HostDiagnosticsFetcher,
} from './hostDiagnosticsClient';
import './sheets.css';

/**
 * 主机诊断 Sheet(RFC §3.3 / §5.3)。
 * 数据来自 controld REST GET /api/mobile/hosts/{hostId}/diagnostics。
 * 端点真实契约没有 workspace/agent 计数,本组件不虚构这些字段。
 */
export interface HostDiagnosticsSheetProps {
  open: boolean;
  onClose: () => void;
  hostId: string;
  hostLabel?: string;
  /** 测试/上层可注入;缺省为 controld REST fetcher。 */
  fetcher?: HostDiagnosticsFetcher;
  /** 打开后的自动刷新周期;0 或负数关闭。诊断 404/501 后自动轮询会停止。 */
  refreshIntervalMs?: number;
}

const DEFAULT_REFRESH_MS = 5_000;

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

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : '诊断读取失败,请稍后重试。';
}

const numberFormat = new Intl.NumberFormat('zh-CN');

function formatCount(value: number | undefined): string {
  return numberFormat.format(value ?? 0);
}

function formatTime(ms: number | undefined): string {
  if (!ms) {
    return '—';
  }
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) {
    return '—';
  }
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function formatRtt(ms: number, samples: number): string {
  if (samples <= 0) {
    return '尚无样本';
  }
  return `${formatCount(ms)} ms`;
}

function handshakeLabel(stage: string): string {
  switch (stage) {
    case 'connecting':
      return '连接中';
    case 'authenticating':
      return '认证中';
    case 'ready':
      return '就绪';
    case 'active':
      return '活跃';
    case 'draining_replaced':
      return '替换后收尾中';
    case 'closed':
      return '已关闭';
    case '':
      return '尚无握手记录';
    default:
      return stage;
  }
}

function guardStateLabel(state: string): string {
  switch (state) {
    case 'running':
      return '运行中';
    case 'starting':
      return '启动中';
    case 'stopping':
      return '停止中';
    case 'stopped':
      return '已停止';
    case 'backoff':
      return '退避重试中';
    case '':
      return '未知';
    default:
      return state;
  }
}

function metricItem(label: string, value: ReactNode, wide = false) {
  return (
    <div className={wide ? 'sheet-debug-item sheet-debug-wide' : 'sheet-debug-item'} key={label}>
      <span className="sheet-debug-label">{label}</span>
      <span className="sheet-debug-value">{value}</span>
    </div>
  );
}

const connectionRowStyle: CSSProperties = {
  minHeight: 52,
  display: 'flex',
  alignItems: 'center',
  gap: 9,
  padding: '8px 10px',
  borderBottom: '1px solid var(--hairline)',
};

const badgeStyle: CSSProperties = {
  flex: '0 0 auto',
  borderRadius: 999,
  padding: '2px 7px',
  fontSize: 10.5,
  fontWeight: 650,
  background: 'var(--secondary)',
  color: 'var(--muted)',
};

function connectionStateLabel(state: string): string {
  return handshakeLabel(state);
}

function ConnectionRow({ connection, last }: { connection: HostDiagnosticsConnection; last: boolean }) {
  return (
    <div style={{ ...connectionRowStyle, borderBottom: last ? 0 : connectionRowStyle.borderBottom }}>
      <div style={{ flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <span className="mono" style={{ fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{connection.connId}</span>
          {connection.replaced ? <span style={{ ...badgeStyle, color: 'var(--amber)' }}>被替换</span> : null}
        </div>
        <div className="sheet-muted" style={{ fontSize: 10.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {formatTime(connection.connectedAt)}
          {connection.instanceId ? ` · 实例 ${connection.instanceId}` : ''}
        </div>
        {connection.disconnectReason ? (
          <div style={{ fontSize: 10.5, color: 'var(--faint)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {connection.disconnectedAt ? `${formatTime(connection.disconnectedAt)} · ` : ''}{connection.disconnectReason}
          </div>
        ) : null}
      </div>
      <span style={{ ...badgeStyle, color: connection.state === 'active' ? 'var(--idle)' : connection.state === 'closed' ? 'var(--muted)' : 'var(--blue)' }}>
        {connectionStateLabel(connection.state)}
      </span>
    </div>
  );
}

export function HostDiagnosticsSheet({
  open,
  onClose,
  hostId,
  hostLabel,
  fetcher,
  refreshIntervalMs = DEFAULT_REFRESH_MS,
}: HostDiagnosticsSheetProps) {
  const focusTrap = useFocusTrap<HTMLElement>({ active: open, onClose });
  const diagnosticsFetcher = fetcher ?? fetchHostDiagnostics;
  const [diagnostics, setDiagnostics] = useState<HostDiagnostics | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [endpointGone, setEndpointGone] = useState(false);
  const [updatedAtMs, setUpdatedAtMs] = useState(0);
  const generationRef = useRef(0);
  const requestSeqRef = useRef(0);
  const endpointGoneRef = useRef(false);

  const loadDiagnostics = useCallback(async (generation: number, quiet = false) => {
    const seq = ++requestSeqRef.current;
    if (!quiet) {
      setLoading(true);
    } else {
      setRefreshing(true);
    }
    try {
      const result = await diagnosticsFetcher(hostId);
      if (generationRef.current !== generation || seq !== requestSeqRef.current) {
        return;
      }
      setDiagnostics(result);
      setUpdatedAtMs(Date.now());
      setError(null);
      endpointGoneRef.current = false;
      setEndpointGone(false);
    } catch (cause) {
      if (generationRef.current === generation && seq === requestSeqRef.current) {
        setError(errorText(cause));
        if (isDiagnosticsEndpointGone(cause)) {
          endpointGoneRef.current = true;
          setEndpointGone(true);
        }
      }
    } finally {
      if (generationRef.current === generation && seq === requestSeqRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, [diagnosticsFetcher, hostId]);

  useEffect(() => {
    if (!open) {
      return undefined;
    }
    const generation = ++generationRef.current;
    endpointGoneRef.current = false;
    setDiagnostics(null);
    setError(null);
    setEndpointGone(false);
    setUpdatedAtMs(0);
    void loadDiagnostics(generation);
    let timer: number | undefined;
    if (refreshIntervalMs > 0) {
      timer = window.setInterval(() => {
        // 404/501 是能力缺失/权限边界,持续轮询不会修好;手动刷新仍允许。
        if (!endpointGoneRef.current) {
          void loadDiagnostics(generation, true);
        }
      }, refreshIntervalMs);
    }
    return () => {
      if (generationRef.current === generation) {
        generationRef.current += 1;
      }
      requestSeqRef.current += 1;
      if (timer !== undefined) {
        window.clearInterval(timer);
      }
    };
  }, [open, loadDiagnostics, refreshIntervalMs]);

  const handleManualRefresh = useCallback(() => {
    endpointGoneRef.current = false;
    setEndpointGone(false);
    void loadDiagnostics(generationRef.current, diagnostics !== null);
  }, [diagnostics, loadDiagnostics]);

  if (!open) {
    return null;
  }

  const metrics = diagnostics?.metrics;
  const guard = diagnostics?.guard;
  const recentConnections = [...(diagnostics?.recentConnections ?? [])].reverse();

  return (
    <>
      <div className="sheet-backdrop" onClick={onClose} aria-hidden="true" />
      <section
        className="sheet-root sheet-root-wide"
        role="dialog"
        aria-modal="true"
        aria-label="主机诊断"
        ref={focusTrap.ref}
        tabIndex={-1}
      >
        {loading || refreshing ? <div className="sheet-busy" role="progressbar" aria-label="加载中" /> : null}
        <div className="sheet-grab" aria-hidden="true" />
        <div className="sheet-head">
          <div className="sheet-title">主机诊断</div>
          <button type="button" className="sheet-close" onClick={onClose} aria-label="关闭主机诊断" title="关闭">
            {closeIcon}
          </button>
        </div>

        <div className="sheet-body" style={{ paddingBottom: 'calc(16px + env(safe-area-inset-bottom))' }}>
          <div className="sheet-toolbar">
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 650, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{hostLabel || hostId}</div>
              <div className="sheet-muted mono" style={{ fontSize: 10.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{hostId}</div>
            </div>
            <button type="button" className="sheet-icon-button" onClick={handleManualRefresh} disabled={loading || refreshing} aria-label="刷新诊断" title="刷新">
              <span className={refreshing ? 'sheet-spinning' : undefined} aria-hidden="true">{refreshIcon}</span>
              <span>刷新</span>
            </button>
          </div>

          {error ? <div className="sheet-error" role="alert">{error}</div> : null}
          {endpointGone ? (
            <div className="sheet-hint-inline" role="status">诊断端点不可用或无权访问;已停止自动轮询,避免对旧控制面形成重试风暴。部署升级后可手动刷新。</div>
          ) : null}

          {loading && !diagnostics ? (
            <div className="sheet-loading-placeholder">
              <span className="sheet-loading-dot" aria-hidden="true" />
              正在读取主机诊断…
            </div>
          ) : null}

          {diagnostics && metrics ? (
            <>
              <div className="sheet-section" style={{ marginTop: 10 }}>
                <div className="sheet-section-head">
                  <div className="sheet-section-title">连接状态</div>
                  <span className={`sheet-debug-state ${diagnostics.online ? 'running' : 'stopped'}`}>{diagnostics.online ? '在线' : '离线'}</span>
                </div>
                <div className="sheet-debug-grid">
                  {metricItem('握手阶段', handshakeLabel(metrics.lastHandshakeStage))}
                  {metricItem('RTT', formatRtt(metrics.rttMs, metrics.rttSamples))}
                  {metricItem('最近连接', formatTime(metrics.lastConnectedAt))}
                  {metricItem('最近断开', formatTime(metrics.lastDisconnectAt))}
                  {metrics.lastDisconnectReason ? metricItem('断开原因', metrics.lastDisconnectReason, true) : null}
                  <div className="sheet-debug-item sheet-debug-wide">
                    <span className="sheet-debug-label">数据更新时间</span>
                    <span className="sheet-debug-value">{formatTime(updatedAtMs)}{refreshIntervalMs > 0 && !endpointGone ? ` · 每 ${Math.round(refreshIntervalMs / 1000)}s 自动刷新` : ''}</span>
                  </div>
                </div>
              </div>

              <div className="sheet-section">
                <div className="sheet-section-title">Relay 指标</div>
                <div className="sheet-debug-grid">
                  {metricItem('连接总数', formatCount(metrics.connectionsTotal))}
                  {metricItem('替换次数', formatCount(metrics.replacementsTotal))}
                  {metricItem('活跃流', formatCount(diagnostics.activeStreams))}
                  {metricItem('收尾中连接', formatCount(metrics.drainingConnections))}
                  {metricItem('流打开失败', formatCount(metrics.streamOpenFailures))}
                  {metricItem('收尾超时', formatCount(metrics.drainTimeoutsTotal))}
                  {metricItem('干净收尾', formatCount(metrics.drainedReplacedTotal))}
                  {metricItem('拒绝收尾', formatCount(metrics.connectionsRefusedDrain))}
                  {metricItem('RTT 样本', formatCount(metrics.rttSamples))}
                </div>
                <div className="sheet-hint-inline">诊断端点不提供 workspace/agent 计数;这里只渲染 controld 实际返回的 relay/guard 字段,不做推测。</div>
              </div>

              <div className="sheet-section">
                <div className="sheet-section-title">最近连接</div>
                {recentConnections.length === 0 ? (
                  <div className="sheet-faint-note">尚无连接事件。</div>
                ) : (
                  <div style={{ border: '1px solid var(--border)', borderRadius: 12, overflow: 'hidden', background: 'var(--card)' }}>
                    {recentConnections.map((connection, index) => (
                      <ConnectionRow key={`${connection.connId}:${connection.connectedAt}`} connection={connection} last={index === recentConnections.length - 1} />
                    ))}
                  </div>
                )}
              </div>

              <div className="sheet-section">
                <div className="sheet-section-title">Guard 看门守护</div>
                {!guard ? (
                  <div className="sheet-hint-inline">guard 信息不可用(可能未安装、未运行或查询超时);这不影响上方 relay 指标的真实性。</div>
                ) : (
                  <div className="sheet-debug-card" style={{ marginBottom: 0 }}>
                    <div className="sheet-debug-grid">
                      {metricItem('暂停中', guard.paused ? '是' : '否')}
                      {metricItem('保持唤醒', guard.keepAwakeActive ? '开启' : '关闭')}
                      {metricItem('版本', guard.version || '未知')}
                      {guard.pausedUntil ? metricItem('暂停至', formatTime(guard.pausedUntil)) : null}
                      {guard.pauseReason ? metricItem('暂停原因', guard.pauseReason, true) : null}
                    </div>
                    {guard.org ? (
                      <>
                        <div className="sheet-section-title" style={{ marginTop: 12 }}>本组织 Hostd</div>
                        <div className="sheet-debug-grid">
                          {metricItem('状态', guardStateLabel(guard.org.state))}
                          {metricItem('PID', guard.org.pid ? formatCount(guard.org.pid) : '—')}
                          {metricItem('接管现有进程', guard.org.adopted ? '是' : '否')}
                          {metricItem('连续失败', formatCount(guard.org.consecutiveFailures))}
                          {metricItem('窗口内失败', formatCount(guard.org.failuresInWindow))}
                          {metricItem('已放弃重启', guard.org.givenUp ? '是' : '否')}
                          {metricItem('运行会话', formatCount(guard.org.runningSessions))}
                          {metricItem('待审批会话', formatCount(guard.org.awaitingApprovalSessions))}
                          {metricItem('状态更新时间', formatTime(guard.org.updatedAt), true)}
                          {guard.org.lastError ? metricItem('最近错误', guard.org.lastError, true) : null}
                        </div>
                      </>
                    ) : (
                      <div className="sheet-muted" style={{ marginTop: 9 }}>guard 正在运行,但没有返回这个组织的 hostd 状态。</div>
                    )}
                  </div>
                )}
              </div>
            </>
          ) : null}

          {!loading && !diagnostics && !error ? (
            <div className="empty-state sheet-empty-inline">
              <div className="big">暂无诊断</div>
              尚未读取到这台主机的诊断数据。
            </div>
          ) : null}
        </div>
      </section>
    </>
  );
}

export default HostDiagnosticsSheet;
