import { Fragment, useMemo, useState } from 'react';
import type { HostSummary, SessionRecord } from '../lib/types';
import { formatRelativeTime } from '../lib/format';
import './views.css';

/**
 * 会话列表视图(M1 设计 §6.1 第二层,规格:补丁 05 列表与导航)。
 * 纯展示 + 本地 UI 状态(搜索关键词,localStorage 持久化)。
 * 骨架自带:视图头(返回/标题/刷新)+ 搜索条 + 滚动区 + 固定底栏(新建会话)。
 * 根元素 .sess-root 是 flex 列容器(内部滚动),挂载点应为 .app-frame 一类的列式上下文。
 */

export interface SessionsViewProps {
  host: HostSummary;
  sessions: SessionRecord[];
  loading: boolean;
  error?: string;
  onBack: () => void;
  onOpenSession: (sessionId: string) => void;
  onNewSession: () => void;
  onRefresh: () => void;
}

const SEARCH_KEY = 'yanhuo-remote-v2.sessionSearch.v1';

function loadSearchKeyword(): string {
  try {
    return window.localStorage.getItem(SEARCH_KEY) ?? '';
  } catch {
    return '';
  }
}

function saveSearchKeyword(value: string): void {
  try {
    if (value) {
      window.localStorage.setItem(SEARCH_KEY, value);
    } else {
      window.localStorage.removeItem(SEARCH_KEY);
    }
  } catch {
    // 隐私模式等场景降级为内存态。
  }
}

type DayBucket = 'today' | 'yesterday' | 'earlier';

const GROUP_BUCKETS: readonly [DayBucket, string][] = [
  ['today', '今天'],
  ['yesterday', '昨天'],
  ['earlier', '更早'],
];

/** 镜像补丁 05 dayBucket:按本地日界分桶,非法时间归入"更早"。 */
function dayBucketOf(timestamp: number): DayBucket {
  if (!Number.isFinite(timestamp) || timestamp <= 0) {
    return 'earlier';
  }
  const now = new Date();
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (timestamp >= dayStart) {
    return 'today';
  }
  if (timestamp >= dayStart - 86_400_000) {
    return 'yesterday';
  }
  return 'earlier';
}

function isInterrupted(session: SessionRecord): boolean {
  return session.status === 'interrupted' || session.status === 'error';
}

/** 状态文案宽松映射:store 侧 active/closed 与运行时 running/awaiting/interrupted 等都兜住。 */
function statusTextOf(status: string): string {
  switch (status) {
    case 'running':
    case 'in_progress':
      return '运行中';
    case 'awaiting':
    case 'awaiting_approval':
      return '等审批';
    case 'interrupted':
    case 'error':
    case 'failed':
      return '已中断';
    case 'completed':
      return '已完成';
    case 'closed':
      return '已关闭';
    default:
      return '空闲';
  }
}

/* 内联线性图标(lucide 风格:viewBox 24 / stroke 2 / round) */
const backIcon = (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="m12 19-7-7 7-7" />
    <path d="M19 12H5" />
  </svg>
);

const refreshIcon = (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" />
    <path d="M21 3v5h-5" />
  </svg>
);

const spinnerIcon = (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" />
    <path d="M21 3v5h-5" />
  </svg>
);

const searchIcon = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="11" cy="11" r="8" />
    <path d="m21 21-4.3-4.3" />
  </svg>
);

const clearIcon = (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M18 6 6 18" />
    <path d="m6 6 12 12" />
  </svg>
);

const plusIcon = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M5 12h14" />
    <path d="M12 5v14" />
  </svg>
);

/* 空态大图标(镜像补丁 05 NAV_SVGS.emptyChat:48px / stroke 1.5) */
const emptyChatIcon = (
  <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M21 14.5a2 2 0 0 1-2 2H8l-4 4V5.5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2z" />
    <path d="M8.5 8h7" />
    <path d="M8.5 11.5h4" />
  </svg>
);

export function SessionsView({ host, sessions, loading, error, onBack, onOpenSession, onNewSession, onRefresh }: SessionsViewProps) {
  const [keyword, setKeyword] = useState<string>(loadSearchKeyword);
  const query = keyword.trim().toLowerCase();

  function handleKeywordChange(value: string) {
    setKeyword(value);
    saveSearchKeyword(value);
  }

  function clearKeyword() {
    setKeyword('');
    saveSearchKeyword('');
  }

  const filtered = useMemo(() => {
    if (!query) {
      return sessions;
    }
    return sessions.filter(
      (session) => (session.title ?? '').toLowerCase().includes(query) || session.profileId.toLowerCase().includes(query),
    );
  }, [sessions, query]);

  const interruptedCount = useMemo(() => filtered.filter(isInterrupted).length, [filtered]);

  const groups = useMemo(() => {
    const buckets: Record<DayBucket, SessionRecord[]> = { today: [], yesterday: [], earlier: [] };
    for (const session of filtered) {
      buckets[dayBucketOf(session.updatedAt)].push(session);
    }
    const result: { label: string; items: SessionRecord[] }[] = [];
    for (const [bucket, label] of GROUP_BUCKETS) {
      const items = buckets[bucket];
      if (items.length > 0) {
        items.sort((a, b) => b.updatedAt - a.updatedAt);
        result.push({ label, items });
      }
    }
    return result;
  }, [filtered]);

  return (
    <div className="sess-root">
      <div className="sess-head">
        <button type="button" className="sess-back" onClick={onBack} aria-label="返回主机列表" title="返回">
          {backIcon}
        </button>
        <div className="view-head">会话 · {host.name}</div>
        <button
          type="button"
          className={`sess-refresh${loading ? ' sess-refresh-loading' : ''}`}
          onClick={onRefresh}
          aria-label="刷新会话列表"
          title="刷新"
        >
          {refreshIcon}
        </button>
      </div>
      {sessions.length > 0 ? (
        <div className="sess-search">
          <span className="sess-search-ic" aria-hidden="true">
            {searchIcon}
          </span>
          <input
            type="search"
            className="sess-search-input"
            value={keyword}
            onChange={(event) => handleKeywordChange(event.target.value)}
            placeholder="搜索会话或代理"
            enterKeyHint="search"
            autoComplete="off"
            spellCheck={false}
            aria-label="搜索会话"
          />
          {keyword ? (
            <button type="button" className="sess-clear hit" onClick={clearKeyword} aria-label="清空搜索" title="清空搜索">
              {clearIcon}
            </button>
          ) : null}
        </div>
      ) : null}
      <div className="view-scroll sess-scroll">
        {error ? (
          <div className="banner sess-err" role="alert">
            <span>
              <b>加载失败</b>
              {error ? `:${error}` : ''}
            </span>
          </div>
        ) : null}
        {loading && sessions.length === 0 && !error ? (
          <div className="banner" role="status">
            <span className="sess-spinner" aria-hidden="true">
              {spinnerIcon}
            </span>
            <span>正在加载会话列表…</span>
          </div>
        ) : null}
        {!loading && !error && sessions.length === 0 ? (
          <div className="sess-empty">
            {emptyChatIcon}
            <div className="sess-empty-title">还没有会话</div>
            <div className="sess-empty-sub">为这台主机创建第一个会话,开始远程对话</div>
            <button type="button" className="sess-empty-btn" onClick={onNewSession}>
              创建第一个会话
            </button>
          </div>
        ) : null}
        {!loading && query && sessions.length > 0 && filtered.length === 0 ? (
          <div className="sess-search-empty">
            <div>
              没有匹配「<b>{keyword.trim()}</b>」的会话
            </div>
            <button type="button" className="sess-search-clear-btn" onClick={clearKeyword}>
              清空搜索
            </button>
          </div>
        ) : null}
        {interruptedCount > 0 && filtered.length > 0 ? (
          <div className="banner" role="status">
            <span className="sess-ping" aria-hidden="true" />
            <span>
              <b>{interruptedCount} 个会话</b>的上一轮 Turn 被中断(错误或手动停止),点击行继续处理。
            </span>
          </div>
        ) : null}
        {groups.map((group) => (
          <Fragment key={group.label}>
            <div className="view-head sess-group-head">{group.label}</div>
            <div className="sess-list">
              {group.items.map((session) => (
                <button
                  type="button"
                  key={session.id}
                  className={`sess-row${isInterrupted(session) ? ' sess-row-interrupted' : ''}`}
                  onClick={() => onOpenSession(session.id)}
                >
                  {session.profileId ? <span className="sess-badge">{session.profileId}</span> : null}
                  <span className="sess-main">
                    <span className="sess-name">{session.title || '未命名会话'}</span>
                    <span className="sess-detail">
                      {statusTextOf(session.status)}
                      {session.activeModel ? ` · ${session.activeModel}` : ''}
                    </span>
                  </span>
                  <span className="sess-time">{formatRelativeTime(session.updatedAt)}</span>
                </button>
              ))}
            </div>
          </Fragment>
        ))}
      </div>
      <div className="sess-foot">
        <button type="button" className="sess-new" onClick={onNewSession}>
          {plusIcon}
          新建会话
        </button>
      </div>
    </div>
  );
}

export default SessionsView;
