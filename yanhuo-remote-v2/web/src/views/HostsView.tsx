import type { HostSummary } from '../lib/types';
import { formatRelativeTime } from '../lib/format';
import './views.css';

/**
 * 主机列表视图(M1 设计 §6.1 第一层)。
 * 纯展示组件:数据与回调全部走 props,不触碰网络与持久化。
 * 根元素自带 .view.active,集成方按当前导航条件渲染即可;
 * 滚动容器是根本身(镜像 demo #view-hosts),视图头置顶吸顶。
 */

export interface HostsViewProps {
  hosts: HostSummary[];
  loading: boolean;
  error?: string;
  onOpenHost: (hostId: string) => void;
  onPair: () => void;
  onRefresh: () => void;
}

/** HostSummary.lastSeen 为 ISO 字符串,formatRelativeTime 收毫秒时间戳。 */
function relativeLastSeen(iso?: string): string {
  if (!iso) {
    return '—';
  }
  return formatRelativeTime(new Date(iso).getTime());
}

/* 内联线性图标(lucide 风格:viewBox 24 / stroke 2 / round) */
const refreshIcon = (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" />
    <path d="M21 3v5h-5" />
  </svg>
);

/* 常驻配对入口图标(lucide user-plus;P2-1) */
const pairIcon = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
    <circle cx="9" cy="7" r="4" />
    <line x1="19" x2="19" y1="8" y2="14" />
    <line x1="22" x2="16" y1="11" y2="11" />
  </svg>
);

const spinnerIcon = (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" />
    <path d="M21 3v5h-5" />
  </svg>
);

const chevronIcon = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="m9 18 6-6-6-6" />
  </svg>
);

/* 空态大图标(镜像补丁 05 NAV_SVGS.emptyHost:48px / stroke 1.5) */
const emptyHostIcon = (
  <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect width="20" height="14" x="2" y="3.5" rx="2.5" />
    <line x1="8" x2="16" y1="21" y2="21" />
    <line x1="12" x2="12" y1="17.5" y2="21" />
  </svg>
);

export function HostsView({ hosts, loading, error, onOpenHost, onPair, onRefresh }: HostsViewProps) {
  return (
    <div className="view active hosts-root">
      <div className="hosts-head">
        <div className="view-head">主机</div>
        <button
          type="button"
          className="hosts-pair"
          onClick={onPair}
          aria-label="配对新主机"
          title="配对新主机"
        >
          {pairIcon}
          <span>配对</span>
        </button>
        <button
          type="button"
          className={`hosts-refresh${loading ? ' hosts-refresh-loading' : ''}`}
          onClick={onRefresh}
          aria-label="刷新主机列表"
          title="刷新"
        >
          {refreshIcon}
        </button>
      </div>
      <div className="view-scroll">
        {error ? (
          <div className="banner hosts-err" role="alert">
            <span>
              <b>加载失败</b>
              {error ? `:${error}` : ''}
            </span>
          </div>
        ) : null}
        {loading && hosts.length === 0 && !error ? (
          <div className="banner" role="status">
            <span className="hosts-spinner" aria-hidden="true">
              {spinnerIcon}
            </span>
            <span>正在加载主机列表…</span>
          </div>
        ) : null}
        {!loading && !error && hosts.length === 0 ? (
          <div className="hosts-empty">
            {emptyHostIcon}
            <div className="hosts-empty-title">未配对主机</div>
            <div className="hosts-empty-sub">在电脑上完成一次配对,主机将出现在这里</div>
            <button type="button" className="hosts-empty-btn" onClick={onPair}>
              配对新主机
            </button>
          </div>
        ) : null}
        {hosts.length > 0 ? (
          <div className="hosts-list">
            {hosts.map((host) => (
              <button type="button" key={host.id} className="hosts-row" onClick={() => onOpenHost(host.id)}>
                <span className={host.online ? 'hosts-dot' : 'hosts-dot hosts-dot-off'} aria-hidden="true" />
                <span className="hosts-main">
                  <span className="hosts-name">{host.name}</span>
                  <span className="hosts-detail">
                    {host.online ? '在线' : '离线 · 仅缓存会话'} · 最后心跳 {relativeLastSeen(host.lastSeen)}
                  </span>
                </span>
                <span className="hosts-chev" aria-hidden="true">
                  {chevronIcon}
                </span>
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export default HostsView;
