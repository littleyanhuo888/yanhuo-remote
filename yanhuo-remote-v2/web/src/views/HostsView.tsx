import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import type { HostSummary } from '../lib/types';
import { formatRelativeTime } from '../lib/format';
import { usePullToRefresh } from '../hooks/usePullToRefresh';
import { AttentionDot } from '../components/attention/AttentionDot';
import { ThemeSelect } from '../components/ThemeSelect';
import './views.css';

/**
 * 主机列表视图(M1 设计 §6.1 第一层;Wave 3 升级)。
 * 纯展示组件:数据与回调全部走 props,不触碰网络与持久化。
 *
 * Wave 3 结构变更:根元素改为 sess-root 同款 flex 列容器(.hosts-root,overflow hidden),
 * 真正的滚动容器是内部 .hosts-scroll —— 下拉刷新只挂在这个真滚动容器上;
 * 长按菜单 scrim/popover 因此可作为根的非滚动子元素绝对定位(不随内容滚动)。
 * 集成方仍按当前导航条件渲染即可,外部布局契约(flex 列占满 .app-view)不变。
 *
 * 长按菜单(重命名/用量统计/解绑):
 * - 有对应回调时调用并处理 busy/错误;失败在 popover 内显示中文错误、保留原状态;
 * - 没有回调时(演示/离线降级)只弹本地提示,不直接改后端、不写本地假持久化。
 */

export interface HostsViewProps {
  hosts: HostSummary[];
  loading: boolean;
  error?: string;
  onOpenHost: (hostId: string) => void;
  onPair: () => void;
  /** Wave 3 放宽:允许返回 Promise,下拉刷新指示器会等它 settle 后才复位。 */
  onRefresh: () => void | Promise<void>;
  onRenameHost?: (hostId: string, name: string) => void | Promise<void>;
  onDeleteHost?: (hostId: string) => void | Promise<void>;
  onOpenUsageStats?: (hostId: string) => void;
  onOpenNotifySettings?: () => void;
}

/** HostSummary.lastSeen 为 ISO 字符串,formatRelativeTime 收毫秒时间戳。 */
function relativeLastSeen(iso?: string): string {
  if (!iso) {
    return '—';
  }
  return formatRelativeTime(new Date(iso).getTime());
}

/** 长按触发:500ms;位移超 10px 或 pointercancel 取消(补丁 05 规格,与 SessionsView 一致)。 */
const LONG_PRESS_MS = 500;
const LONG_PRESS_MOVE_PX = 10;

/** 危险操作二次确认的有效窗口;超时未再点自动退回普通态。 */
const CONFIRM_TIMEOUT_MS = 4000;

/** 从回调异常提取用户可读消息(不依赖 api 层,保持视图纯展示)。 */
function errorTextOf(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return typeof error === 'string' && error ? error : '未知错误';
}

/* 内联线性图标(lucide 风格:viewBox 24 / stroke 2 / round) */
const refreshIcon = (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" />
    <path d="M21 3v5h-5" />
  </svg>
);

const bellIcon = (
  <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
    <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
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

/* 长按菜单图标(补丁 05 NAV_ICONS pencil + lucide trash/bar-chart-3) */
const pencilIcon = (
  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z" />
    <path d="m15 5 4 4" />
  </svg>
);

const chartIcon = (
  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3 3v18h18" />
    <path d="M18 17V9" />
    <path d="M13 17V5" />
    <path d="M8 17v-3" />
  </svg>
);

const trashIcon = (
  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3 6h18" />
    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
    <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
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

/** 长按菜单状态:同屏只允许一个;rename=内联输入,notice=离线降级本地提示。 */
type HostMenu = { hostId: string; mode: 'actions' | 'rename' | 'notice' };

interface HostRowProps {
  host: HostSummary;
  onOpen: (hostId: string) => void;
  onLongPress: (hostId: string, anchor: HTMLElement) => void;
}

/**
 * 主机行:点击进入会话列表;长按 500ms 弹上下文菜单(位移 >10px / pointercancel 取消)。
 * 长按触发后用 suppressClick 隔离随后的 click,避免误入主机(镜像补丁 05 NAV.suppressClick)。
 */
function HostRow({ host, onOpen, onLongPress }: HostRowProps) {
  const rowRef = useRef<HTMLButtonElement | null>(null);
  const pressTimerRef = useRef<number>(0);
  const pressOriginRef = useRef({ x: 0, y: 0 });
  const suppressClickRef = useRef(false);

  // 卸载时清掉未触发的长按计时器(列表刷新导致行被重排等场景)。
  useEffect(() => {
    return () => {
      if (pressTimerRef.current) {
        window.clearTimeout(pressTimerRef.current);
        pressTimerRef.current = 0;
      }
    };
  }, []);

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
        onLongPress(host.id, rowRef.current);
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

  // 长按已触发(popover 已开)时,松手后的 click 不再进入主机。
  function handleClick() {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    onOpen(host.id);
  }

  return (
    <div className="host-actions-row"><button
      type="button"
      ref={rowRef}
      className="hosts-row"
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
      {/*
        状态点统一走 AttentionDot:在线=idle(绿实心)。
        离线:注意力枚举没有 offline 态,demo 规格是灰点 —— 复用 idle 点形,
        经 hosts-att-off 灰阶滤镜降级为中性灰(实现无关:无论内部用色如何都呈灰)。
      */}
      <AttentionDot
        state="idle"
        className={host.online ? 'hosts-att' : 'hosts-att hosts-att-off'}
        title={host.online ? '在线' : '离线'}
      />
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
    <button className="host-menu hit" type="button" aria-label={host.name+' 的操作'} onClick={e=>onLongPress(host.id,e.currentTarget)}>···</button>
    </div>
  );
}

/** 加载骨架行数(首屏无数据时替代旧 spinner 横幅)。 */
const SKELETON_ROWS = 4;

export function HostsView({
  hosts,
  loading,
  error,
  onOpenHost,
  onPair,
  onRefresh,
  onRenameHost,
  onDeleteHost,
  onOpenUsageStats,
  onOpenNotifySettings,
}: HostsViewProps) {
  const [menu, setMenu] = useState<HostMenu | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [noticeText, setNoticeText] = useState('');
  const [confirming, setConfirming] = useState<'delete' | null>(null);
  const [actionBusy, setActionBusy] = useState<'rename' | 'delete' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const menuAnchorRef = useRef<HTMLElement | null>(null);
  const ctxPopRef = useRef<HTMLDivElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const confirmTimerRef = useRef<number>(0);

  // 全局键盘监听里读"最新值"用的镜像 ref(监听器只挂一次)。
  const menuRef = useRef(menu);
  menuRef.current = menu;

  /* ═══════ 下拉刷新:Promise 未 settle 前防重入;loading 期间视为在途 ═══════
   * onRefresh 现集成多为 fire-and-forget(返回 void),此时靠 loading prop 兜住重入窗口;
   * SA-26 接线返回 Promise 后,指示器会精确等到数据落地。 */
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

  /** 显示层主机名:重命名后端成功后由父级刷新 HostSummary,本层不做假持久化。 */
  function hostByIdOrNull(hostId: string): HostSummary | null {
    return hosts.find((item) => item.id === hostId) ?? null;
  }

  function openMenu(hostId: string, anchor: HTMLElement) {
    menuAnchorRef.current = anchor;
    setRenameDraft('');
    setActionError(null);
    setConfirming(null);
    setMenu({ hostId, mode: 'actions' });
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

  /** 离线/演示降级:无回调时只弹本地提示(不触碰后端,也不写本地持久化)。 */
  function enterNoticeMode(text: string) {
    if (!menu) {
      return;
    }
    setNoticeText(text);
    setMenu({ hostId: menu.hostId, mode: 'notice' });
  }

  function enterRenameMode() {
    if (!menu) {
      return;
    }
    if (!onRenameHost) {
      enterNoticeMode('当前模式暂不支持重命名主机;连接真实 Relay 后由后端同步。');
      return;
    }
    const host = hostByIdOrNull(menu.hostId);
    if (!host) {
      closeMenu();
      return;
    }
    setActionError(null);
    setRenameDraft(host.name);
    setMenu({ hostId: menu.hostId, mode: 'rename' });
  }

  function applyRename() {
    if (!menu || !onRenameHost || actionBusy) {
      return;
    }
    const hostId = menu.hostId;
    const value = renameDraft.trim();
    if (!value) {
      setActionError('主机名称不能为空。');
      return;
    }
    const host = hostByIdOrNull(hostId);
    if (host && value === host.name) {
      closeMenu();
      return;
    }
    setActionBusy('rename');
    setActionError(null);
    void (async () => {
      try {
        await onRenameHost(hostId, value);
        closeMenu();
      } catch (renameError) {
        // 失败:菜单保持打开可重试,主机名维持原状(本层从不做假写入)。
        setActionError(`重命名失败:${errorTextOf(renameError)}`);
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

  function handleOpenUsage() {
    if (!menu) {
      return;
    }
    const hostId = menu.hostId;
    if (!onOpenUsageStats) {
      enterNoticeMode('当前模式暂不支持查看用量统计;连接真实主机后开放。');
      return;
    }
    closeMenu();
    onOpenUsageStats(hostId);
  }

  /** 解绑(二次确认):第一次点击进入确认态,4s 内再次点击才执行。 */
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
    if (!onDeleteHost) {
      enterNoticeMode('当前模式暂不支持解绑主机;演示数据不会真正移除。');
      return;
    }
    const hostId = menu.hostId;
    setActionBusy('delete');
    setActionError(null);
    void (async () => {
      try {
        await onDeleteHost(hostId);
        closeMenu();
      } catch (deleteError) {
        setActionError(`解绑失败:${errorTextOf(deleteError)}`);
      } finally {
        setActionBusy(null);
      }
    })();
  }

  // 菜单指向的主机从列表里消失时(解绑完成/列表刷新),收起菜单。
  useEffect(() => {
    if (menu && !hosts.some((host) => host.id === menu.hostId)) {
      closeMenu();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hosts, menu]);

  // 卸载时清理二次确认计时器。
  useEffect(() => {
    return () => {
      if (confirmTimerRef.current) {
        window.clearTimeout(confirmTimerRef.current);
        confirmTimerRef.current = 0;
      }
    };
  }, []);

  // popover 定位:水平居中、纵向对准锚行,clamp 在 .hosts-root 边界内(镜像补丁 05 openCtxPopover)。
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

  // 全局键盘:Esc 关菜单。只在本视图挂载期间生效,卸载时移除监听。
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && menuRef.current) {
        setMenu(null);
        event.preventDefault();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // 列表滚动时锚行会移位,菜单直接关闭(点 scrim / Esc / 滚动三选一)。
  function handleScrollClose() {
    if (menuRef.current) {
      closeMenu();
    }
  }

  const menuHost = menu ? hostByIdOrNull(menu.hostId) : null;
  const pullLabel =
    pull.phase === 'ready' ? '松开立即刷新' : pull.phase === 'refreshing' ? '正在刷新…' : '下拉即可刷新';

  return (
    <div className="hosts-root" ref={rootRef}>
      <div className="hosts-head">
        <div className="view-head">主机</div>
        <ThemeSelect variant="compact" />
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
        {onOpenNotifySettings ? (
          <button
            type="button"
            className="hosts-refresh"
            onClick={onOpenNotifySettings}
            aria-label="通知设置"
            title="通知设置"
          >
            {bellIcon}
          </button>
        ) : null}
        <button
          type="button"
          className={`hosts-refresh${loading ? ' hosts-refresh-loading' : ''}`}
          onClick={() => {
            triggerRefresh();
          }}
          aria-label="刷新主机列表"
          title="刷新"
        >
          {refreshIcon}
        </button>
      </div>
      {/* 真滚动容器:下拉刷新手势只挂在这里;内容随手指位移的是内层 hosts-pull。 */}
      <div className="view-scroll hosts-scroll" ref={pull.ref} onScroll={handleScrollClose}>
        <div className="hosts-pull" style={pull.contentStyle}>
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
            <div className="banner hosts-err" role="alert">
              <span className="hosts-err-text">
                <b>加载失败</b>
                {error ? `:${error}` : ''}
              </span>
              <button
                type="button"
                className="hosts-retry"
                onClick={() => {
                  triggerRefresh();
                }}
              >
                重试
              </button>
            </div>
          ) : null}
          {loading && hosts.length === 0 && !error ? (
            <div className="skel-list" role="status" aria-label="正在加载主机列表">
              {Array.from({ length: SKELETON_ROWS }, (_, index) => (
                <div className="skel-row" key={index}>
                  <span className="skel-dot" />
                  <span className="skel-lines">
                    <span className="skel-line skel-line-title" />
                    <span className="skel-line skel-line-sub" />
                  </span>
                </div>
              ))}
              <span className="skel-hint">正在加载主机列表…</span>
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
          {!loading && error && hosts.length === 0 ? (
            <div className="hosts-empty-sub hosts-error-hint">检查网络或 Relay 连接后,下拉即可重试</div>
          ) : null}
          {hosts.length > 0 ? (
            <div className="hosts-list">
              {hosts.map((host) => (
                <HostRow key={host.id} host={host} onOpen={onOpenHost} onLongPress={openMenu} />
              ))}
            </div>
          ) : null}
        </div>
      </div>
      {menu ? (
        <>
          <div className="ctx-scrim" onClick={closeMenu} aria-hidden="true" />
          <div className="ctx-pop" role="menu" ref={ctxPopRef} aria-label="主机操作菜单">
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
                  onClick={enterRenameMode}
                >
                  <span className="ctx-ic" aria-hidden="true">
                    {actionBusy === 'rename' ? <span className="ctx-spin">{spinnerIcon}</span> : pencilIcon}
                  </span>
                  <span className="ctx-label">重命名</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="ctx-item"
                  disabled={actionBusy !== null}
                  onClick={handleOpenUsage}
                >
                  <span className="ctx-ic" aria-hidden="true">
                    {chartIcon}
                  </span>
                  <span className="ctx-label">用量统计</span>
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
                    {actionBusy === 'delete' ? '正在解绑…' : confirming === 'delete' ? '再次点击确认解绑' : '解绑主机'}
                  </span>
                </button>
                {menuHost ? <div className="ctx-caption">{menuHost.name}</div> : null}
              </>
            ) : null}
            {menu.mode === 'rename' ? (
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
                  aria-label="主机名称"
                  disabled={actionBusy !== null}
                  onChange={(event) => setRenameDraft(event.target.value)}
                  onKeyDown={handleRenameKeyDown}
                />
                <button type="button" className="ctx-ok" disabled={actionBusy !== null} onClick={applyRename}>
                  {actionBusy === 'rename' ? '保存中' : '确认'}
                </button>
              </div>
            ) : null}
            {menu.mode === 'notice' ? (
              <div className="ctx-notice">
                <div className="ctx-notice-text">{noticeText}</div>
                <button type="button" className="ctx-ok ctx-notice-ok" onClick={closeMenu}>
                  知道了
                </button>
              </div>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  );
}

export default HostsView;
