import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import type { HostSummary, SessionRecord } from '../lib/types';
import { formatRelativeTime } from '../lib/format';
import { loadSessionListUi, saveSessionListUi } from '../lib/storage';
import type { SessionListUi } from '../lib/storage';
import './views.css';

/**
 * 会话列表视图(M1 设计 §6.1 第二层,规格:补丁 05 列表与导航剩余项)。
 * 纯展示 + 本地 UI 状态:搜索关键词,以及置顶/重命名/隐藏三个列表层操作
 * (补丁 05"仅列表层过滤,不动引擎数据"语义,持久化到 listUi 键族)。
 * 骨架自带:视图头(返回/标题/刷新)+ 搜索条 + 滚动区 + 固定底栏(新建会话)。
 * 根元素 .sess-root 是 flex 列容器(内部滚动),挂载点应为 .app-frame 一类的列式上下文。
 *
 * 长按上下文菜单(置顶/重命名/删除)只写 localStorage 的 listUi 键族;
 * 真实后端的同步是 M2 的事,本层不做假持久化、不调 sessions.* 写 RPC。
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

/** 长按触发:500ms;位移超 10px 或 pointercancel 取消(补丁 05 规格)。 */
const LONG_PRESS_MS = 500;
const LONG_PRESS_MOVE_PX = 10;

/** 删除行的高度收起动画时长(补丁 05 规格:240ms)。 */
const COLLAPSE_MS = 240;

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

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** "/" 快捷键目标判定:焦点在输入类控件时不劫持(补丁 06 R4)。 */
function isTypingTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable)
  );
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

/* 长按菜单图标(镜像补丁 05 NAV_ICONS pin/pencil 与 lucide trash) */
const pinIcon = (
  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 17v5" />
    <path d="M9 10.76a2 2 0 0 1-1 1.76l-.5.28A2 2 0 0 0 7 14.15V16a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-1.85a2 2 0 0 0-1-1.87l-.5-.28A2 2 0 0 1 15 10.76V5a1 1 0 0 0-1-1h-2a1 1 0 0 0-1 1z" />
  </svg>
);

const pencilIcon = (
  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z" />
    <path d="m15 5 4 4" />
  </svg>
);

const trashIcon = (
  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3 6h18" />
    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
    <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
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

/** 长按菜单状态:同屏只允许一个;rename 模式复用同一张 popover 卡片。 */
type SessionMenu = { sessionId: string; mode: 'actions' | 'rename' };

interface SessionRowProps {
  session: SessionRecord;
  displayTitle: string;
  collapsing: boolean;
  onOpen: (sessionId: string) => void;
  onLongPress: (sessionId: string, anchor: HTMLElement) => void;
}

/**
 * 会话行:点击进入会话;长按 500ms 弹上下文菜单(位移 >10px / pointercancel 取消)。
 * 长按触发后用 suppressClick 隔离随后的 click,避免误入会话(镜像补丁 05 NAV.suppressClick)。
 */
function SessionRow({ session, displayTitle, collapsing, onOpen, onLongPress }: SessionRowProps) {
  const rowRef = useRef<HTMLButtonElement | null>(null);
  const pressTimerRef = useRef<number>(0);
  const pressOriginRef = useRef({ x: 0, y: 0 });
  const suppressClickRef = useRef(false);

  // 卸载时清掉未触发的长按计时器(引擎刷新导致行被重排等场景)。
  useEffect(() => {
    return () => {
      if (pressTimerRef.current) {
        window.clearTimeout(pressTimerRef.current);
        pressTimerRef.current = 0;
      }
    };
  }, []);

  // 收起动画:先摘类测出自然高度并锁定,再上收起类压到 0(镜像补丁 05 removeSessionById)。
  useLayoutEffect(() => {
    if (!collapsing) {
      return;
    }
    const el = rowRef.current;
    if (!el) {
      return;
    }
    if (el.classList.contains('sess-row-collapse')) {
      el.classList.remove('sess-row-collapse');
    }
    const startHeight = el.offsetHeight;
    el.style.height = `${startHeight}px`;
    void el.offsetHeight; /* 强制回流锁定起始态 */
    el.classList.add('sess-row-collapse');
    el.style.height = '0px';
  }, [collapsing]);

  function clearPressTimer() {
    if (pressTimerRef.current) {
      window.clearTimeout(pressTimerRef.current);
      pressTimerRef.current = 0;
    }
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLButtonElement>) {
    if (event.button !== 0) {
      return;
    }
    suppressClickRef.current = false;
    pressOriginRef.current = { x: event.clientX, y: event.clientY };
    clearPressTimer();
    pressTimerRef.current = window.setTimeout(() => {
      pressTimerRef.current = 0;
      suppressClickRef.current = true;
      if (rowRef.current) {
        onLongPress(session.id, rowRef.current);
      }
    }, LONG_PRESS_MS);
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLButtonElement>) {
    if (!pressTimerRef.current) {
      return;
    }
    const origin = pressOriginRef.current;
    if (
      Math.abs(event.clientX - origin.x) > LONG_PRESS_MOVE_PX ||
      Math.abs(event.clientY - origin.y) > LONG_PRESS_MOVE_PX
    ) {
      clearPressTimer();
    }
  }

  // 长按已触发(popover 已开)时,松手后的 click 不再进入会话。
  function handleClick() {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    onOpen(session.id);
  }

  return (
    <button
      type="button"
      ref={rowRef}
      className={`sess-row${isInterrupted(session) ? ' sess-row-interrupted' : ''}${
        collapsing ? ' sess-row-collapse' : ''
      }`}
      onClick={handleClick}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={clearPressTimer}
      onPointerCancel={clearPressTimer}
      onContextMenu={(event) => {
        if (suppressClickRef.current) {
          event.preventDefault();
        }
      }}
    >
      {session.profileId ? <span className="sess-badge">{session.profileId}</span> : null}
      <span className="sess-main">
        <span className="sess-name">{displayTitle}</span>
        <span className="sess-detail">
          {statusTextOf(session.status)}
          {session.activeModel ? ` · ${session.activeModel}` : ''}
        </span>
      </span>
      <span className="sess-time">{formatRelativeTime(session.updatedAt)}</span>
    </button>
  );
}

export function SessionsView({
  host,
  sessions,
  loading,
  error,
  onBack,
  onOpenSession,
  onNewSession,
  onRefresh,
}: SessionsViewProps) {
  const [keyword, setKeyword] = useState<string>(loadSearchKeyword);
  const [listUi, setListUi] = useState<SessionListUi>(loadSessionListUi);
  const [collapsing, setCollapsing] = useState<ReadonlySet<string>>(() => new Set<string>());
  const [menu, setMenu] = useState<SessionMenu | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  const rootRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const menuAnchorRef = useRef<HTMLElement | null>(null);
  const ctxPopRef = useRef<HTMLDivElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  // 全局键盘监听里读"最新值"用的镜像 ref(监听器只挂一次)。
  const keywordRef = useRef(keyword);
  keywordRef.current = keyword;
  const menuRef = useRef(menu);
  menuRef.current = menu;

  const query = keyword.trim().toLowerCase();

  function handleKeywordChange(value: string) {
    setKeyword(value);
    saveSearchKeyword(value);
  }

  function clearKeyword() {
    setKeyword('');
    saveSearchKeyword('');
  }

  /** 列表层状态提交:React 状态 + localStorage 双写(写失败降级内存态)。 */
  function commitListUi(next: SessionListUi) {
    setListUi(next);
    saveSessionListUi(next);
  }

  /** 显示层标题:重命名覆盖优先,其次引擎标题,兜底"未命名会话"。 */
  function displayTitleOf(session: SessionRecord): string {
    return listUi.renames[session.id] || session.title || '未命名会话';
  }

  function openMenu(sessionId: string, anchor: HTMLElement) {
    menuAnchorRef.current = anchor;
    setRenameDraft('');
    setMenu({ sessionId, mode: 'actions' });
  }

  function closeMenu() {
    setMenu(null);
  }

  /** 置顶/取消置顶:只记列表层标记,组内按 updatedAt 排序。 */
  function togglePinOf(sessionId: string) {
    const pins = { ...listUi.pins };
    if (pins[sessionId]) {
      delete pins[sessionId];
    } else {
      pins[sessionId] = true;
    }
    commitListUi({ ...listUi, pins });
    closeMenu();
  }

  function enterRenameMode() {
    if (!menu) {
      return;
    }
    const session = sessions.find((item) => item.id === menu.sessionId);
    if (!session) {
      closeMenu();
      return;
    }
    setRenameDraft(displayTitleOf(session));
    setMenu({ sessionId: menu.sessionId, mode: 'rename' });
  }

  function applyRename() {
    if (!menu) {
      return;
    }
    const value = renameDraft.trim();
    if (value) {
      commitListUi({ ...listUi, renames: { ...listUi.renames, [menu.sessionId]: value } });
    }
    closeMenu();
  }

  function handleRenameKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Enter') {
      event.preventDefault();
      applyRename();
    } else if (event.key === 'Escape') {
      // Esc 取消重命名并关掉菜单;阻断冒泡,避免再触发全局 Esc 分支。
      event.preventDefault();
      event.stopPropagation();
      closeMenu();
    }
  }

  /**
   * 删除 = 列表层隐藏:立即写 hidden(持久化不等动画),行做 240ms 高度收起;
   * reduced-motion 下直接消失。镜像补丁 05:不动引擎数据,同时清掉该行的置顶/重命名记录。
   */
  function hideSession(sessionId: string) {
    const pins = { ...listUi.pins };
    const renames = { ...listUi.renames };
    delete pins[sessionId];
    delete renames[sessionId];
    commitListUi({ ...listUi, pins, renames, hidden: { ...listUi.hidden, [sessionId]: true } });
    closeMenu();
    if (prefersReducedMotion()) {
      return;
    }
    setCollapsing((prev) => {
      if (prev.has(sessionId)) {
        return prev;
      }
      const next = new Set(prev);
      next.add(sessionId);
      return next;
    });
    window.setTimeout(() => {
      setCollapsing((prev) => {
        if (!prev.has(sessionId)) {
          return prev;
        }
        const next = new Set(prev);
        next.delete(sessionId);
        return next;
      });
    }, COLLAPSE_MS);
  }

  // 列表层可见行:hidden 过滤;正在收起动画中的行保留到动画结束。
  const revealed = useMemo(() => {
    return sessions.filter((session) => !listUi.hidden[session.id] || collapsing.has(session.id));
  }, [sessions, listUi.hidden, collapsing]);

  // 搜索作用于全部分组:标题(含重命名覆盖)/ 代理 / 模型。
  const filtered = useMemo(() => {
    if (!query) {
      return revealed;
    }
    return revealed.filter((session) => {
      const title = listUi.renames[session.id] || session.title || '';
      return (
        title.toLowerCase().includes(query) ||
        session.profileId.toLowerCase().includes(query) ||
        (session.activeModel ?? '').toLowerCase().includes(query)
      );
    });
  }, [revealed, query, listUi.renames]);

  const interruptedCount = useMemo(() => filtered.filter(isInterrupted).length, [filtered]);

  // 分组:置顶 → 今天 → 昨天 → 更早;置顶组与日期组内都按 updatedAt 倒序。
  const groups = useMemo(() => {
    const pinned = filtered
      .filter((session) => listUi.pins[session.id])
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const rest = filtered.filter((session) => !listUi.pins[session.id]);
    const buckets: Record<DayBucket, SessionRecord[]> = { today: [], yesterday: [], earlier: [] };
    for (const session of rest) {
      buckets[dayBucketOf(session.updatedAt)].push(session);
    }
    const result: { key: string; label: string; items: SessionRecord[] }[] = [];
    if (pinned.length > 0) {
      result.push({ key: 'pinned', label: '置顶', items: pinned });
    }
    for (const [bucket, label] of GROUP_BUCKETS) {
      const items = buckets[bucket];
      if (items.length > 0) {
        items.sort((a, b) => b.updatedAt - a.updatedAt);
        result.push({ key: bucket, label, items });
      }
    }
    return result;
  }, [filtered, listUi.pins]);

  // 菜单指向的会话从引擎数据里消失时(主机切换/引擎刷新),收起菜单。
  useEffect(() => {
    if (menu && !sessions.some((session) => session.id === menu.sessionId)) {
      setMenu(null);
    }
  }, [sessions, menu]);

  // popover 定位:水平居中、纵向对准锚行,clamp 在 .sess-root 边界内(镜像补丁 05 openCtxPopover)。
  useLayoutEffect(() => {
    if (!menu) {
      return;
    }
    const pop = ctxPopRef.current;
    const rootEl = rootRef.current;
    if (!pop || !rootEl) {
      return;
    }
    const rootRect = rootEl.getBoundingClientRect();
    const anchorRect = menuAnchorRef.current?.getBoundingClientRect();
    const popWidth = pop.offsetWidth;
    const popHeight = pop.offsetHeight;
    let left = (rootRect.width - popWidth) / 2;
    left = Math.max(8, Math.min(rootRect.width - popWidth - 8, left));
    let top = anchorRect ? anchorRect.top - rootRect.top + (anchorRect.height - popHeight) / 2 : 8;
    top = Math.max(8, Math.min(rootRect.height - popHeight - 8, top));
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
  }, [menu]);

  // 重命名模式:聚焦并全选(镜像补丁 05 renderCtxRename)。
  useEffect(() => {
    if (menu?.mode === 'rename') {
      const input = renameInputRef.current;
      if (input) {
        input.focus();
        input.select();
      }
    }
  }, [menu]);

  // 全局键盘:Esc 关菜单;搜索框内 Esc 先清空再失焦;"/" 聚焦搜索(补丁 06 R4)。
  // 只在本视图挂载期间生效,卸载时移除监听。
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      const searchInput = searchInputRef.current;
      if (event.key === 'Escape') {
        if (menuRef.current) {
          setMenu(null);
          event.preventDefault();
          return;
        }
        if (searchInput && document.activeElement === searchInput) {
          if (keywordRef.current) {
            setKeyword('');
            saveSearchKeyword('');
          } else {
            searchInput.blur();
          }
          event.preventDefault();
        }
        return;
      }
      if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey) {
        if (menuRef.current || !searchInput || isTypingTarget(event.target)) {
          return;
        }
        event.preventDefault();
        searchInput.focus();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // 列表滚动时锚行会移位,菜单直接关闭(点 scrim / Esc / 滚动三选一)。
  function handleScrollClose() {
    if (menuRef.current) {
      setMenu(null);
    }
  }

  return (
    <div className="sess-root" ref={rootRef}>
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
      {revealed.length > 0 ? (
        <div className="sess-search">
          <span className="sess-search-ic" aria-hidden="true">
            {searchIcon}
          </span>
          <input
            type="search"
            className="sess-search-input"
            ref={searchInputRef}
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
      <div className="view-scroll sess-scroll" onScroll={handleScrollClose}>
        {error ? (
          <div className="banner sess-err" role="alert">
            <span>
              <b>加载失败</b>
              {error ? `:${error}` : ''}
            </span>
          </div>
        ) : null}
        {loading && revealed.length === 0 && !error ? (
          <div className="banner" role="status">
            <span className="sess-spinner" aria-hidden="true">
              {spinnerIcon}
            </span>
            <span>正在加载会话列表…</span>
          </div>
        ) : null}
        {!loading && !error && revealed.length === 0 ? (
          <div className="sess-empty">
            {emptyChatIcon}
            <div className="sess-empty-title">还没有会话</div>
            <div className="sess-empty-sub">为这台主机创建第一个会话,开始远程对话</div>
            <button type="button" className="sess-empty-btn" onClick={onNewSession}>
              创建第一个会话
            </button>
          </div>
        ) : null}
        {!loading && !error && query && revealed.length > 0 && filtered.length === 0 ? (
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
          <Fragment key={group.key}>
            <div className="view-head sess-group-head">{group.label}</div>
            <div className="sess-list">
              {group.items.map((session) => (
                <SessionRow
                  key={session.id}
                  session={session}
                  displayTitle={displayTitleOf(session)}
                  collapsing={collapsing.has(session.id)}
                  onOpen={onOpenSession}
                  onLongPress={openMenu}
                />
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
      {menu ? (
        <>
          <div className="sess-ctx-scrim" onClick={closeMenu} aria-hidden="true" />
          <div className="sess-ctx-pop" role="menu" ref={ctxPopRef} aria-label="会话操作菜单">
            {menu.mode === 'actions' ? (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className="sess-ctx-item"
                  onClick={() => togglePinOf(menu.sessionId)}
                >
                  <span className="sess-ctx-ic" aria-hidden="true">{pinIcon}</span>
                  <span className="sess-ctx-label">{listUi.pins[menu.sessionId] ? '取消置顶' : '置顶'}</span>
                </button>
                <button type="button" role="menuitem" className="sess-ctx-item" onClick={enterRenameMode}>
                  <span className="sess-ctx-ic" aria-hidden="true">{pencilIcon}</span>
                  <span className="sess-ctx-label">重命名</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="sess-ctx-item sess-ctx-item-danger"
                  onClick={() => hideSession(menu.sessionId)}
                >
                  <span className="sess-ctx-ic" aria-hidden="true">{trashIcon}</span>
                  <span className="sess-ctx-label">删除</span>
                </button>
              </>
            ) : (
              <div className="sess-ctx-rename">
                <input
                  ref={renameInputRef}
                  type="text"
                  className="sess-ctx-input"
                  value={renameDraft}
                  maxLength={40}
                  spellCheck={false}
                  autoComplete="off"
                  enterKeyHint="done"
                  aria-label="会话名称"
                  onChange={(event) => setRenameDraft(event.target.value)}
                  onKeyDown={handleRenameKeyDown}
                />
                <button type="button" className="sess-ctx-ok" onClick={applyRename}>
                  确认
                </button>
              </div>
            )}
          </div>
        </>
      ) : null}
    </div>
  );
}

export default SessionsView;
