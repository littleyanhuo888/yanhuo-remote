import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import type { HostSummary, SessionRecord } from '../lib/types';
import { formatRelativeTime } from '../lib/format';
import { loadSessionListUi, saveSessionListUi } from '../lib/storage';
import type { SessionListUi } from '../lib/storage';
import { usePullToRefresh } from '../hooks/usePullToRefresh';
import { AttentionDot } from '../components/attention/AttentionDot';
import type { AttentionState } from '../components/attention/AttentionDot';
import './views.css';

/**
 * 会话列表视图(M1 设计 §6.1 第二层,规格:补丁 05 列表与导航剩余项;Wave 3 升级)。
 * 纯展示 + 本地 UI 状态:搜索关键词、筛选条(全部/进行中/已归档),
 * 以及置顶/重命名/归档/删除四个列表层操作。
 *
 * Wave 3 数据语义(置顶/标题/归档):
 * - 显示优先合并 SessionRecord 的 pinned/archivedAt/title 字段(新 hostd 恒发送前两者);
 *   localStorage 标记保留为兼容降级与桥接:旧 hostd/演示/离线模式下它是唯一事实源,
 *   后端写成功后作为"刷新前立即生效"的桥接,与后端一致时由迁移扫除自动清理 ——
 *   扫除只删"冗余",用户独有的本地标记永不丢失。
 * - pinned/archived 采用并集语义(后端或本地任一为真即生效):用户的本地标记
 *   在后端字段缺省(旧 hostd)或为 false 时仍然可见;取消操作会同时清两侧。
 * - 标题冲突时本地重命名覆盖优先(用户显式标记不可见即"丢失");后端重命名成功后
 *   标题相等即冗余,由迁移扫除清理,之后引擎标题(session_info_update)自然接管。
 * - onUpdateSession/onDeleteSession 存在时走后端:busy 期间禁用菜单项,
 *   失败在 popover 内显示中文错误且不改动任何状态;不存在时走 localStorage 降级。
 */

export interface SessionsViewProps {
  host: HostSummary;
  sessions: SessionRecord[];
  loading: boolean;
  error?: string;
  onBack: () => void;
  onOpenSession: (sessionId: string) => void;
  onNewSession: () => void;
  onOpenSubagentSettings?: () => void;
  /** Wave 3 放宽:允许返回 Promise,下拉刷新指示器会等它 settle 后才复位。 */
  onRefresh: () => void | Promise<void>;
  /** 主机诊断入口(HostDiagnosticsSheet);缺省时按钮不渲染。 */
  onOpenDiagnostics?: () => void;
  onUpdateSession?: (sessionId: string, patch: { title?: string; pinned?: boolean; archived?: boolean }) => void | Promise<void>;
  onDeleteSession?: (sessionId: string) => void | Promise<void>;
}

const SEARCH_KEY = 'yanhuo-remote-v2.sessionSearch.v1';
/** Wave 3:筛选条选择持久化(不分主机,手机端一屏一主机的使用形态下全局即可)。 */
const FILTER_KEY = 'yanhuo-remote-v2.sessionFilter.v1';
/**
 * Wave 3:本地归档标记(localStorage 降级专用,键族独立于 listUi —— storage.ts
 * 的 SessionListUi 结构不归本视图所有,不能扩字段)。JSON:{ "<sessionId>": true }。
 * 后端 archivedAt 生效后该标记冗余,由迁移扫除清理。
 */
const ARCHIVE_KEY = 'yanhuo-remote-v2.sessionArchive.v1';

/** 长按触发:500ms;位移超 10px 或 pointercancel 取消(补丁 05 规格)。 */
const LONG_PRESS_MS = 500;
const LONG_PRESS_MOVE_PX = 10;

/** 删除行的高度收起动画时长(补丁 05 规格:240ms)。 */
const COLLAPSE_MS = 240;

/** 危险操作二次确认的有效窗口;超时未再点自动退回普通态。 */
const CONFIRM_TIMEOUT_MS = 4000;

/** 加载骨架行数(首屏无数据时替代旧 spinner 横幅)。 */
const SKELETON_ROWS = 4;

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

type SessionFilter = 'all' | 'active' | 'archived';

const FILTER_TABS: readonly { key: SessionFilter; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'active', label: '进行中' },
  { key: 'archived', label: '已归档' },
];

function loadSessionFilter(): SessionFilter {
  try {
    const raw = window.localStorage.getItem(FILTER_KEY);
    return raw === 'active' || raw === 'archived' ? raw : 'all';
  } catch {
    return 'all';
  }
}

function saveSessionFilter(value: SessionFilter): void {
  try {
    window.localStorage.setItem(FILTER_KEY, value);
  } catch {
    // 隐私模式等场景降级为内存态。
  }
}

/** 本地归档标记读取;键缺失/结构非法/storage 不可用一律回落空表(内存态语义)。 */
function loadLocalArchived(): Record<string, true> {
  try {
    const raw = window.localStorage.getItem(ARCHIVE_KEY);
    if (!raw) {
      return {};
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, true> = {};
    for (const [sessionId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (value === true) {
        result[sessionId] = true;
      }
    }
    return result;
  } catch {
    return {};
  }
}

function saveLocalArchived(map: Record<string, true>): void {
  try {
    window.localStorage.setItem(ARCHIVE_KEY, JSON.stringify(map));
  } catch {
    // 隐私模式等场景降级为内存态。
  }
}

/** 从回调异常提取用户可读消息(不依赖 api 层,保持视图纯展示)。 */
function errorTextOf(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return typeof error === 'string' && error ? error : '未知错误';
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

/** 「进行中」筛选的口径:代理正在运行或等待审批(中断/已完成的会话不在其列)。 */
function isLiveStatus(status: string): boolean {
  return status === 'running' || status === 'in_progress' || status === 'awaiting' || status === 'awaiting_approval';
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

/** 会话行注意力点:与 demo sessionAttention 同口径(awaiting→permission/running→working/中断→failed/其余 idle)。 */
function attentionStateOf(session: SessionRecord): AttentionState {
  if (session.status === 'awaiting' || session.status === 'awaiting_approval') {
    return 'permission';
  }
  if (session.status === 'running' || session.status === 'in_progress') {
    return 'working';
  }
  if (session.status === 'interrupted' || session.status === 'error' || session.status === 'failed') {
    return 'failed';
  }
  return 'idle';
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

/* 长按菜单图标(镜像补丁 05 NAV_ICONS pin/pencil 与 lucide trash/archive) */
const pinIcon = (
  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 17v5" />
    <path d="M9 10.76a2 2 0 0 1-1 1.76l-.5.28A2 2 0 0 0 7 14.15V16a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-1.85a2 2 0 0 0-1-1.87l-.5-.28A2 2 0 0 1 15 10.76V5a1 1 0 0 0-1-1h-2a1 1 0 0 0-1 1z" />
  </svg>
);

/* 行内置顶小标记(12px 实心 pin,置顶行视觉锚点) */
const pinMarkIcon = (
  <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" strokeWidth="1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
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

const archiveIcon = (
  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect width="20" height="5" x="2" y="3" rx="1" />
    <path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" />
    <path d="M10 12h4" />
  </svg>
);

const unarchiveIcon = (
  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect width="20" height="5" x="2" y="3" rx="1" />
    <path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" />
    <path d="m10 14 2-2 2 2" />
    <path d="M12 12v5" />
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

/* 「已归档」筛选空态图标(archive 48px / stroke 1.5) */
const emptyArchiveIcon = (
  <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect width="20" height="5" x="2" y="3" rx="1" />
    <path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" />
    <path d="M10 12h4" />
  </svg>
);

/** 长按菜单状态:同屏只允许一个;rename 模式复用同一张 popover 卡片。 */
type SessionMenu = { sessionId: string; mode: 'actions' | 'rename' };
type MenuAction = 'pin' | 'rename' | 'archive' | 'delete';

interface SessionRowProps {
  session: SessionRecord;
  displayTitle: string;
  pinned: boolean;
  archived: boolean;
  collapsing: boolean;
  onOpen: (sessionId: string) => void;
  onLongPress: (sessionId: string, anchor: HTMLElement) => void;
}

/**
 * 会话行:点击进入会话;长按 500ms 弹上下文菜单(位移 >10px / pointercancel 取消)。
 * 长按触发后用 suppressClick 隔离随后的 click,避免误入会话(镜像补丁 05 NAV.suppressClick)。
 * 行首注意力点统一走 AttentionDot(working/permission/failed/idle),不再自造 ping。
 */
function SessionRow({ session, displayTitle, pinned, archived, collapsing, onOpen, onLongPress }: SessionRowProps) {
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
        archived ? ' sess-row-archived' : ''
      }${collapsing ? ' sess-row-collapse' : ''}`}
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
      <AttentionDot state={attentionStateOf(session)} className="sess-att" title={statusTextOf(session.status)} />
      {session.profileId ? (
        session.profileId.startsWith('subagent:') ? (
          /* P2-1:子代理徽章只显示角色名 + 紫色小标识,
           * 不再渲染「子代理 · co…」这种被截断的长文本。 */
          <span className="sess-badge sess-badge-subagent" title={`子代理 · ${session.subagentRoleId ?? session.profileId.slice(9)}`}>
            <span className="sess-badge-dot" aria-hidden="true" />
            {session.subagentRoleId ?? session.profileId.slice(9)}
          </span>
        ) : (
          <span className="sess-badge">{session.profileId}</span>
        )
      ) : null}
      <span className="sess-main">
        <span className="sess-name">{displayTitle}</span>
        <span className="sess-detail">
          {statusTextOf(session.status)}
          {session.activeModel ? ` · ${session.activeModel}` : ''}
        </span>
      </span>
      {pinned ? (
        <span className="sess-pin-mark" aria-label="已置顶" title="已置顶">
          {pinMarkIcon}
        </span>
      ) : null}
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
  onOpenSubagentSettings,
  onRefresh,
  onOpenDiagnostics,
  onUpdateSession,
  onDeleteSession,
}: SessionsViewProps) {
  const [keyword, setKeyword] = useState<string>(loadSearchKeyword);
  const [filter, setFilter] = useState<SessionFilter>(loadSessionFilter);
  const [listUi, setListUi] = useState<SessionListUi>(loadSessionListUi);
  const [localArchived, setLocalArchived] = useState<Record<string, true>>(loadLocalArchived);
  const [collapsing, setCollapsing] = useState<ReadonlySet<string>>(() => new Set<string>());
  const [expandedParents, setExpandedParents] = useState<ReadonlySet<string>>(() => new Set<string>());
  const [menu, setMenu] = useState<SessionMenu | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirming, setConfirming] = useState<'delete' | null>(null);
  const [actionBusy, setActionBusy] = useState<MenuAction | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const menuAnchorRef = useRef<HTMLElement | null>(null);
  const ctxPopRef = useRef<HTMLDivElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const confirmTimerRef = useRef<number>(0);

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

  function handleFilterChange(next: SessionFilter) {
    setFilter(next);
    saveSessionFilter(next);
  }

  /** 列表层状态提交:React 状态 + localStorage 双写(写失败降级内存态)。 */
  function commitListUi(next: SessionListUi) {
    setListUi(next);
    saveSessionListUi(next);
  }

  function commitLocalArchived(next: Record<string, true>) {
    setLocalArchived(next);
    saveLocalArchived(next);
  }

  /* ═══════ 显示层合并语义(Wave 3,见文件头注释) ═══════ */
  function isPinnedEffect(session: SessionRecord): boolean {
    return Boolean(session.pinned) || Boolean(listUi.pins[session.id]);
  }

  function isArchivedEffect(session: SessionRecord): boolean {
    return Boolean(session.archivedAt) || Boolean(localArchived[session.id]);
  }

  /** 显示层标题:重命名覆盖优先,其次引擎标题,兜底"未命名会话"。 */
  function displayTitleOf(session: SessionRecord): string {
    return listUi.renames[session.id] || session.title || '未命名会话';
  }

  function sessionByIdOrNull(sessionId: string): SessionRecord | null {
    return sessions.find((item) => item.id === sessionId) ?? null;
  }

  /** 本地置顶标记写入/清除(pin=false 即删标记;不触碰后端)。 */
  function commitPinLocal(sessionId: string, pin: boolean) {
    const pins = { ...listUi.pins };
    if (pin) {
      pins[sessionId] = true;
    } else {
      delete pins[sessionId];
    }
    commitListUi({ ...listUi, pins });
  }

  /** 本地归档标记写入/清除。 */
  function commitArchiveLocal(sessionId: string, archived: boolean) {
    const next = { ...localArchived };
    if (archived) {
      next[sessionId] = true;
    } else {
      delete next[sessionId];
    }
    commitLocalArchived(next);
  }

  function openMenu(sessionId: string, anchor: HTMLElement) {
    menuAnchorRef.current = anchor;
    setRenameDraft('');
    setActionError(null);
    setConfirming(null);
    setMenu({ sessionId, mode: 'actions' });
  }

  function closeMenu() {
    setMenu(null);
    setActionError(null);
    setConfirming(null);
    if (confirmTimerRef.current) {
      window.clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = 0;
    }
  }

  /* ═══════ 长按菜单动作:有后端回调走 RPC(失败保留原状态),否则 localStorage 降级 ═══════ */

  /** 置顶/取消置顶:组内按 updatedAt 排序;后端成功后写桥接标记(刷新前立即生效)。 */
  function togglePinOf(sessionId: string) {
    const session = sessionByIdOrNull(sessionId);
    if (!session) {
      closeMenu();
      return;
    }
    const pinned = isPinnedEffect(session);
    if (!onUpdateSession) {
      commitPinLocal(sessionId, !pinned);
      closeMenu();
      return;
    }
    if (actionBusy) {
      return;
    }
    setActionBusy('pin');
    setActionError(null);
    void (async () => {
      try {
        await onUpdateSession(sessionId, { pinned: !pinned });
        commitPinLocal(sessionId, !pinned);
        closeMenu();
      } catch (actionErr) {
        setActionError(`${pinned ? '取消置顶' : '置顶'}失败:${errorTextOf(actionErr)}`);
      } finally {
        setActionBusy(null);
      }
    })();
  }

  /** 归档/取消归档:归档后从「全部/进行中」消失,进入「已归档」筛选。 */
  function toggleArchiveOf(sessionId: string) {
    const session = sessionByIdOrNull(sessionId);
    if (!session) {
      closeMenu();
      return;
    }
    const archived = isArchivedEffect(session);
    if (!onUpdateSession) {
      commitArchiveLocal(sessionId, !archived);
      closeMenu();
      return;
    }
    if (actionBusy) {
      return;
    }
    setActionBusy('archive');
    setActionError(null);
    void (async () => {
      try {
        await onUpdateSession(sessionId, { archived: !archived });
        commitArchiveLocal(sessionId, !archived);
        closeMenu();
      } catch (actionErr) {
        setActionError(`${archived ? '取消归档' : '归档'}失败:${errorTextOf(actionErr)}`);
      } finally {
        setActionBusy(null);
      }
    })();
  }

  function enterRenameMode() {
    if (!menu) {
      return;
    }
    const session = sessionByIdOrNull(menu.sessionId);
    if (!session) {
      closeMenu();
      return;
    }
    setActionError(null);
    setRenameDraft(displayTitleOf(session));
    setMenu({ sessionId: menu.sessionId, mode: 'rename' });
  }

  function applyRename() {
    if (!menu || actionBusy) {
      return;
    }
    const sessionId = menu.sessionId;
    const value = renameDraft.trim();
    if (!value) {
      // 空输入 = 放弃重命名(与 M1-b 原行为一致,不当错误处理)。
      closeMenu();
      return;
    }
    if (!onUpdateSession) {
      commitListUi({ ...listUi, renames: { ...listUi.renames, [sessionId]: value } });
      closeMenu();
      return;
    }
    setActionBusy('rename');
    setActionError(null);
    void (async () => {
      try {
        await onUpdateSession(sessionId, { title: value });
        // 桥接:后端记录刷新前保持显示;title 与后端一致后由迁移扫除清掉冗余覆盖。
        commitListUi({ ...listUi, renames: { ...listUi.renames, [sessionId]: value } });
        closeMenu();
      } catch (actionErr) {
        setActionError(`重命名失败:${errorTextOf(actionErr)}`);
      } finally {
        setActionBusy(null);
      }
    })();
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
   * 删除(二次确认):第一次点击进入确认态,4s 内再次点击才执行。
   * - 有 onDeleteSession:后端真删除(含 journal/turn),成功后清理该会话全部本地标记;
   *   失败显示中文错误、不做任何状态改动。
   * - 无回调(演示/离线降级):维持 M1-b 语义 —— 列表层隐藏 + 240ms 高度收起动画,
   *   不动引擎数据,同时清掉该行的置顶/重命名/归档本地标记。
   */
  function handleDeletePress() {
    if (!menu || actionBusy) {
      return;
    }
    if (confirming !== 'delete') {
      setConfirming('delete');
      setActionError(null);
      if (confirmTimerRef.current) {
        window.clearTimeout(confirmTimerRef.current);
      }
      confirmTimerRef.current = window.setTimeout(() => {
        confirmTimerRef.current = 0;
        setConfirming(null);
      }, CONFIRM_TIMEOUT_MS);
      return;
    }
    if (confirmTimerRef.current) {
      window.clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = 0;
    }
    setConfirming(null);
    const sessionId = menu.sessionId;
    if (!onDeleteSession) {
      hideSession(sessionId);
      return;
    }
    setActionBusy('delete');
    setActionError(null);
    void (async () => {
      try {
        await onDeleteSession(sessionId);
        // 桥接:后端记录从 props 消失前先在列表层隐藏,避免"删了又闪回";
        // 同时清理该会话全部本地标记(记录已删,标记即成孤儿垃圾)。
        const hidden = { ...listUi.hidden, [sessionId]: true as const };
        const pins = { ...listUi.pins };
        const renames = { ...listUi.renames };
        delete pins[sessionId];
        delete renames[sessionId];
        commitListUi({ ...listUi, pins, renames, hidden });
        if (localArchived[sessionId]) {
          const next = { ...localArchived };
          delete next[sessionId];
          commitLocalArchived(next);
        }
        closeMenu();
      } catch (actionErr) {
        setActionError(`删除失败:${errorTextOf(actionErr)}`);
      } finally {
        setActionBusy(null);
      }
    })();
  }

  /** 本地降级删除 = 列表层隐藏:立即写 hidden(持久化不等动画),行做 240ms 高度收起;
   * reduced-motion 下直接消失。镜像补丁 05:不动引擎数据。 */
  function hideSession(sessionId: string) {
    const pins = { ...listUi.pins };
    const renames = { ...listUi.renames };
    delete pins[sessionId];
    delete renames[sessionId];
    commitListUi({ ...listUi, pins, renames, hidden: { ...listUi.hidden, [sessionId]: true } });
    if (localArchived[sessionId]) {
      const next = { ...localArchived };
      delete next[sessionId];
      commitLocalArchived(next);
    }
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

  /* ═══════ 下拉刷新:Promise 未 settle 前防重入;loading 期间视为在途 ═══════ */
  const refreshInFlightRef = useRef(false);
  const triggerRefresh = useCallback((): unknown => {
    if (refreshInFlightRef.current || loading) {
      return undefined;
    }
    refreshInFlightRef.current = true;
    const release = () => {
      refreshInFlightRef.current = false;
    };
    try {
      const result = onRefresh();
      if (result && typeof (result as Promise<void>).then === 'function') {
        (result as Promise<void>).then(release, release);
      } else {
        release();
      }
      return result;
    } catch (err) {
      release();
      throw err;
    }
  }, [onRefresh, loading]);

  const pull = usePullToRefresh<HTMLDivElement>({
    onRefresh: triggerRefresh,
    // 菜单开着时禁用下拉手势:长按触发后手指仍按着,此时拖动不应在菜单底下拉动内容;
    // enabled 变 false 时 hook 会把未完成手势安全复位,进行中的刷新 Promise 不受影响。
    enabled: menu === null,
  });

  // 列表层可见行:hidden 过滤;正在收起动画中的行保留到动画结束。
  const revealed = useMemo(() => {
    return sessions.filter((session) => !listUi.hidden[session.id] || collapsing.has(session.id));
  }, [sessions, listUi.hidden, collapsing]);

  // 筛选条透镜:「已归档」只看归档;「全部/进行中」排除归档;「进行中」再收窄到运行/等审批。
  const lensed = useMemo(() => {
    return revealed.filter((session) => {
      const archived = isArchivedEffect(session);
      if (filter === 'archived') {
        return archived;
      }
      if (archived) {
        return false;
      }
      if (filter === 'active') {
        return isLiveStatus(session.status);
      }
      return true;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealed, filter, localArchived]);

  // 搜索作用于当前透镜内全部行:标题(含重命名覆盖)/ 代理 / 模型。
  const filtered = useMemo(() => {
    if (!query) {
      return lensed;
    }
    return lensed.filter((session) => {
      const title = listUi.renames[session.id] || session.title || '';
      return (
        title.toLowerCase().includes(query) ||
        session.profileId.toLowerCase().includes(query) ||
        (session.activeModel ?? '').toLowerCase().includes(query)
      );
    });
  }, [lensed, query, listUi.renames]);

  const interruptedCount = useMemo(() => filtered.filter(isInterrupted).length, [filtered]);
  const childMap = useMemo(() => {
    const map = new Map<string, SessionRecord[]>();
    for (const session of filtered) {
      if (!session.parentSessionId) continue;
      const list = map.get(session.parentSessionId) ?? [];
      list.push(session);
      map.set(session.parentSessionId, list);
    }
    for (const list of map.values()) list.sort((a, b) => b.updatedAt - a.updatedAt);
    return map;
  }, [filtered]);
  const topLevelFiltered = useMemo(() => filtered.filter((session) => {
    if (!session.parentSessionId) return true;
    return !sessions.some((parent) => parent.id === session.parentSessionId);
  }), [filtered, sessions]);

  // 分组:置顶 → 今天 → 昨天 → 更早;置顶组与日期组内都按 updatedAt 倒序。
  const groups = useMemo(() => {
    const pinned = topLevelFiltered
      .filter((session) => isPinnedEffect(session))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const rest = topLevelFiltered.filter((session) => !isPinnedEffect(session));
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [topLevelFiltered, listUi.pins]);

  /* ═══════ 迁移扫除:只清"已与后端一致"的冗余桥接标记,用户独有的本地标记永不丢 ═══════
   * - rename 与后端 title 相等 → 覆盖已完成使命,删除后引擎标题自然接管;
   * - 后端 pinned=true / archivedAt 有值 → 对应本地标记冗余。
   * 反向(后端 false/缺省 + 本地有标记)绝不清理 —— 那是用户尚未同步的本地标记。 */
  useEffect(() => {
    let nextListUi: SessionListUi | null = null;
    const ensureListUiCopy = (): SessionListUi => {
      if (!nextListUi) {
        nextListUi = { pins: { ...listUi.pins }, renames: { ...listUi.renames }, hidden: { ...listUi.hidden } };
      }
      return nextListUi;
    };
    let nextArchived: Record<string, true> | null = null;
    const ensureArchivedCopy = (): Record<string, true> => {
      if (!nextArchived) {
        nextArchived = { ...localArchived };
      }
      return nextArchived;
    };
    for (const session of sessions) {
      if (session.title && listUi.renames[session.id] === session.title) {
        delete ensureListUiCopy().renames[session.id];
      }
      if (session.pinned === true && listUi.pins[session.id]) {
        delete ensureListUiCopy().pins[session.id];
      }
      if (session.archivedAt && localArchived[session.id]) {
        delete ensureArchivedCopy()[session.id];
      }
    }
    if (nextListUi) {
      commitListUi(nextListUi);
    }
    if (nextArchived) {
      commitLocalArchived(nextArchived);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessions, listUi, localArchived]);

  // 菜单指向的会话从引擎数据里消失时(主机切换/引擎刷新),收起菜单。
  useEffect(() => {
    if (menu && !sessions.some((session) => session.id === menu.sessionId)) {
      closeMenu();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessions, menu]);

  // 卸载时清理二次确认计时器。
  useEffect(() => {
    return () => {
      if (confirmTimerRef.current) {
        window.clearTimeout(confirmTimerRef.current);
        confirmTimerRef.current = 0;
      }
    };
  }, []);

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
          closeMenu();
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 列表滚动时锚行会移位,菜单直接关闭(点 scrim / Esc / 滚动三选一)。
  function handleScrollClose() {
    if (menuRef.current) {
      closeMenu();
    }
  }

  const menuSession = menu ? sessionByIdOrNull(menu.sessionId) : null;
  const menuPinned = menuSession ? isPinnedEffect(menuSession) : false;
  const menuArchived = menuSession ? isArchivedEffect(menuSession) : false;
  const pullLabel =
    pull.phase === 'ready' ? '松开立即刷新' : pull.phase === 'refreshing' ? '正在刷新…' : '下拉即可刷新';

  /** 各透镜空态:「全部」空但存在归档 = 全部归档了;其余按筛选文案引导。 */
  function renderLensEmpty() {
    if (filter === 'archived') {
      return (
        <div className="sess-empty">
          {emptyArchiveIcon}
          <div className="sess-empty-title">没有已归档的会话</div>
          <div className="sess-empty-sub">长按会话行可归档不常用的会话</div>
        </div>
      );
    }
    if (filter === 'active') {
      return (
        <div className="sess-empty">
          {emptyChatIcon}
          <div className="sess-empty-title">当前没有进行中的会话</div>
          <div className="sess-empty-sub">代理正在运行或等待审批时会出现在这里</div>
        </div>
      );
    }
    return (
      <div className="sess-empty">
        {emptyArchiveIcon}
        <div className="sess-empty-title">所有会话都已归档</div>
        <div className="sess-empty-sub">归档的会话不在「全部」中显示</div>
        <button type="button" className="sess-empty-btn" onClick={() => handleFilterChange('archived')}>
          查看已归档
        </button>
      </div>
    );
  }

  return (
    <div className="sess-root" ref={rootRef}>
      <div className="sess-head">
        <button type="button" className="sess-back" onClick={onBack} aria-label="返回主机列表" title="返回">
          {backIcon}
        </button>
        <div className="view-head">会话 · {host.name}</div>
        {onOpenSubagentSettings ? <button type="button" className="sess-subagent-btn" onClick={onOpenSubagentSettings}>子代理</button> : null}
        {onOpenDiagnostics ? (
          <button type="button" className="sess-subagent-btn" onClick={onOpenDiagnostics}>诊断</button>
        ) : null}
        <button
          type="button"
          className={`sess-refresh${loading ? ' sess-refresh-loading' : ''}`}
          onClick={() => {
            triggerRefresh();
          }}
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
      {revealed.length > 0 ? (
        <div className="sess-filters" role="group" aria-label="会话筛选">
          {FILTER_TABS.map((tab) => (
            <button
              type="button"
              key={tab.key}
              className={`sess-filter-chip${filter === tab.key ? ' sess-filter-chip-on' : ''}`}
              aria-pressed={filter === tab.key}
              onClick={() => handleFilterChange(tab.key)}
            >
              {tab.label}
            </button>
          ))}
        </div>
      ) : null}
      {/* 真滚动容器:下拉刷新手势只挂在这里;内容随手指位移的是内层 sess-pull。 */}
      <div className="view-scroll sess-scroll" ref={pull.ref} onScroll={handleScrollClose}>
        <div className="sess-pull" style={pull.contentStyle}>
          <div className="ptr-indicator" style={pull.indicatorStyle} aria-hidden="true">
            <span
              className={`ptr-icon${pull.phase === 'refreshing' ? ' ptr-icon-spin' : ''}`}
              style={pull.phase === 'refreshing' ? undefined : { transform: `rotate(${Math.round(pull.progress * 180)}deg)` }}
            >
              {refreshIcon}
            </span>
            <span className="ptr-label">{pullLabel}</span>
          </div>
          {error ? (
            <div className="banner sess-err" role="alert">
              <span className="sess-err-text">
                <b>加载失败</b>
                {error ? `:${error}` : ''}
              </span>
              <button
                type="button"
                className="sess-retry"
                onClick={() => {
                  triggerRefresh();
                }}
              >
                重试
              </button>
            </div>
          ) : null}
          {loading && revealed.length === 0 && !error ? (
            <div className="skel-list" role="status" aria-label="正在加载会话列表">
              {Array.from({ length: SKELETON_ROWS }, (_, index) => (
                <div className="skel-row" key={index}>
                  <span className="skel-dot" />
                  <span className="skel-lines">
                    <span className="skel-line skel-line-title" />
                    <span className="skel-line skel-line-sub" />
                  </span>
                </div>
              ))}
              <span className="skel-hint">正在加载会话列表…</span>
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
          {!loading && !error && revealed.length > 0 && !query && lensed.length === 0 ? renderLensEmpty() : null}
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
              <AttentionDot state="failed" className="sess-banner-att" title="已中断" />
              <span>
                <b>{interruptedCount} 个会话</b>的上一轮 Turn 被中断(错误或手动停止),点击行继续处理。
              </span>
            </div>
          ) : null}
          {groups.map((group) => (
            <Fragment key={group.key}>
              <div className="view-head sess-group-head">{group.label}</div>
              <div className="sess-list">
                {group.items.map((session) => {
                  const children = childMap.get(session.id) ?? [];
                  const expanded = expandedParents.has(session.id);
                  return (
                    <Fragment key={session.id}>
                      <SessionRow
                        session={session}
                        displayTitle={displayTitleOf(session)}
                        pinned={isPinnedEffect(session)}
                        archived={isArchivedEffect(session)}
                        collapsing={collapsing.has(session.id)}
                        onOpen={onOpenSession}
                        onLongPress={openMenu}
                      />
                      {children.length > 0 ? (
                        <button type="button" className="sess-child-toggle" onClick={() => setExpandedParents((previous: ReadonlySet<string>) => { const next = new Set(previous); if (next.has(session.id)) next.delete(session.id); else next.add(session.id); return next; })}>
                          {expanded ? '▾' : '▸'} ↳ {children.length} 个子代理
                        </button>
                      ) : null}
                      {expanded ? children.map((child) => (
                        <div className="sess-child-indent" key={child.id}>
                          <SessionRow session={child} displayTitle={displayTitleOf(child)} pinned={isPinnedEffect(child)} archived={isArchivedEffect(child)} collapsing={collapsing.has(child.id)} onOpen={onOpenSession} onLongPress={openMenu} />
                        </div>
                      )) : null}
                    </Fragment>
                  );
                })}
              </div>
            </Fragment>
          ))}
        </div>
      </div>
      <div className="sess-foot">
        <button type="button" className="sess-new" onClick={onNewSession}>
          {plusIcon}
          新建会话
        </button>
      </div>
      {menu ? (
        <>
          <div className="ctx-scrim" onClick={closeMenu} aria-hidden="true" />
          <div className="ctx-pop" role="menu" ref={ctxPopRef} aria-label="会话操作菜单">
            {actionError ? (
              <div className="ctx-error" role="alert">
                {actionError}
              </div>
            ) : null}
            {menu.mode === 'actions' ? (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className="ctx-item"
                  disabled={actionBusy !== null}
                  onClick={() => togglePinOf(menu.sessionId)}
                >
                  <span className="ctx-ic" aria-hidden="true">
                    {actionBusy === 'pin' ? <span className="ctx-spin">{spinnerIcon}</span> : pinIcon}
                  </span>
                  <span className="ctx-label">{menuPinned ? '取消置顶' : '置顶'}</span>
                </button>
                <button type="button" role="menuitem" className="ctx-item" disabled={actionBusy !== null} onClick={enterRenameMode}>
                  <span className="ctx-ic" aria-hidden="true">
                    {pencilIcon}
                  </span>
                  <span className="ctx-label">重命名</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="ctx-item"
                  disabled={actionBusy !== null}
                  onClick={() => toggleArchiveOf(menu.sessionId)}
                >
                  <span className="ctx-ic" aria-hidden="true">
                    {actionBusy === 'archive' ? <span className="ctx-spin">{spinnerIcon}</span> : menuArchived ? unarchiveIcon : archiveIcon}
                  </span>
                  <span className="ctx-label">{menuArchived ? '取消归档' : '归档'}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className={`ctx-item ctx-item-danger${confirming === 'delete' ? ' ctx-item-confirm' : ''}`}
                  disabled={actionBusy !== null}
                  onClick={handleDeletePress}
                >
                  <span className="ctx-ic" aria-hidden="true">
                    {actionBusy === 'delete' ? <span className="ctx-spin">{spinnerIcon}</span> : trashIcon}
                  </span>
                  <span className="ctx-label">
                    {actionBusy === 'delete' ? '正在删除…' : confirming === 'delete' ? '再次点击确认删除' : '删除'}
                  </span>
                </button>
              </>
            ) : (
              <div className="ctx-rename">
                <input
                  ref={renameInputRef}
                  type="text"
                  className="ctx-input"
                  value={renameDraft}
                  maxLength={40}
                  spellCheck={false}
                  autoComplete="off"
                  enterKeyHint="done"
                  aria-label="会话名称"
                  disabled={actionBusy !== null}
                  onChange={(event) => setRenameDraft(event.target.value)}
                  onKeyDown={handleRenameKeyDown}
                />
                <button type="button" className="ctx-ok" disabled={actionBusy !== null} onClick={applyRename}>
                  {actionBusy === 'rename' ? '保存中' : '确认'}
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
