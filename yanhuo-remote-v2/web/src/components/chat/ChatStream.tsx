import {
  cloneElement,
  isValidElement,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import type { ApprovalItem, StreamItem, ToolItem, UserMessageImage, UserMessageItem } from '../../lib/viewModels';
import { MessageBubble } from './MessageBubble';
import { ThoughtCard } from './ThoughtCard';
import { ToolCard } from './ToolCard';
import { ToolGroupCard } from './ToolGroupCard';
import { PlanCard } from './PlanCard';
import { NoticeCard } from './NoticeCard';
import { UnknownCard } from './UnknownCard';
import './chat.css';

/** SA-26 按需物化 blob 工具输出的接线契约(与 ToolCard/ToolGroupCard 完全一致)。 */
type LoadBlobHandler = (item: ToolItem) => void | Promise<void>;
/** SA-26 重试失败图片/失败用户消息的接线契约(与 MessageBubble 完全一致)。 */
type RetryImageHandler = (item: UserMessageItem, image: UserMessageImage) => void;

/**
 * renderApproval 的第二参数。第一参数单参回调保持完全兼容;
 * 同时 ChatStream 会尽量把同名字段 clone 进 ApprovalCard 元素,兼容旧式直接返回卡片的接线。
 */
export interface ApprovalRenderMeta {
  /** 当前会话待决审批总数(含本卡);ApprovalCard 内部显示「还有 N 个待决」。 */
  queueCount?: number;
  /** highlightedApprovalId 命中 approvalId 或 key 时为 true。 */
  highlighted: boolean;
  /** 取消审批请求回调(上抛完整 item)。 */
  onCancel?: (item: ApprovalItem) => void;
}

export interface ChatStreamProps {
  items: StreamItem[];
  hasEarlier: boolean;
  loadingEarlier: boolean;
  turnActive: boolean;
  onLoadEarlier: () => void;
  onOpenSubagent?: (sessionId: string) => void;
  renderApproval?: (item: ApprovalItem, meta?: ApprovalRenderMeta) => ReactNode;
  /** blob-backed 工具输出的按需加载回调,透传给 ToolCard/ToolGroupCard。 */
  onLoadBlob?: LoadBlobHandler;
  /** 失败图片/失败用户消息重试回调,透传给 MessageBubble。 */
  onRetryImage?: RetryImageHandler;
  /** 深链等待高亮的审批标识;按 ApprovalItem.approvalId 或 key 匹配。 */
  highlightedApprovalId?: string;
  /** 当前会话待决审批总数(含当前卡),透传给 ApprovalCard。 */
  approvalQueueCount?: number;
  /** 取消审批请求回调,透传给 ApprovalCard 的 onCancel。 */
  onCancelApproval?: (item: ApprovalItem) => void;
}

/** 粘底阈值:距底 ≤80px 视为贴底,自动跟随新内容(补丁 01)。 */
const STICKY_DISTANCE_PX = 80;
/** 长列表保护:总数超过 150 条默认只渲染尾部 100 条。 */
const LONG_LIST_THRESHOLD = 150;
const LONG_LIST_TAIL_COUNT = 100;
/** 视口锚点采样前 N 行:滑窗裁剪/工具成组时尽量找到仍存在的共同行。 */
const ANCHOR_ROW_COUNT = 12;
/** data-stream-units 的分隔符(控制字符,正常 journal key 不会出现)。 */
const UNIT_SEPARATOR = '\u001f';

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/* ═══════════════ 逻辑条目身份:tool_group 展开成组内工具 key ═══════════════
 * 顶层 key 会在 3+ 工具成组/拆组时变化,但组内工具 key 稳定。
 * 未读计数与上下分页锚定都按这组“叶子身份”判断,避免把同一条流式更新误算成新消息。 */
function logicalUnit(type: string, key: string): string {
  return `${type}:${key}`;
}

function appendLogicalUnits(item: StreamItem, out: string[]): void {
  if (item.type === 'tool_group' && item.tools.length > 0) {
    for (const step of item.steps ?? item.tools) {
      out.push(logicalUnit(step.type, step.key));
    }
    return;
  }
  out.push(logicalUnit(item.type, item.key));
}

function logicalUnitsOf(item: StreamItem): string[] {
  const units: string[] = [];
  appendLogicalUnits(item, units);
  return units;
}

function firstLogicalUnit(item: StreamItem): string {
  if (item.type === 'tool_group' && item.tools.length > 0) {
    return logicalUnit('tool', item.tools[0].key);
  }
  return logicalUnit(item.type, item.key);
}

function lastLogicalUnit(item: StreamItem): string {
  if (item.type === 'tool_group' && item.tools.length > 0) {
    return logicalUnit('tool', item.tools[item.tools.length - 1].key);
  }
  return logicalUnit(item.type, item.key);
}

/** 从头部扫描 target 之前有多少个逻辑单元;找不到返回 found=false。 */
function scanUnitsBefore(items: StreamItem[], target: string): { found: boolean; count: number } {
  let count = 0;
  for (const item of items) {
    const units = logicalUnitsOf(item);
    for (const unit of units) {
      if (unit === target) {
        return { found: true, count };
      }
      count += 1;
    }
  }
  return { found: false, count: 0 };
}

/** 从尾部反向扫描 target 之后有多少个逻辑单元;找不到返回 found=false。 */
function scanUnitsAfter(items: StreamItem[], target: string): { found: boolean; count: number } {
  let count = 0;
  for (let itemIndex = items.length - 1; itemIndex >= 0; itemIndex -= 1) {
    const units = logicalUnitsOf(items[itemIndex]);
    for (let unitIndex = units.length - 1; unitIndex >= 0; unitIndex -= 1) {
      const unit = units[unitIndex];
      if (unit === target) {
        return { found: true, count };
      }
      count += 1;
    }
  }
  return { found: false, count: 0 };
}

interface StreamDiff {
  initial: boolean;
  reset: boolean;
  prependCount: number;
  appendCount: number;
}

/**
 * 追加/ prepend 差分。常规流式更新只比较首尾 logical unit(O(1));
 * 只有首尾变化时才扫描重叠边界。头尾都找不到共同身份才视为整流重置。
 */
function diffStreamItems(previous: StreamItem[] | null, next: StreamItem[]): StreamDiff {
  if (!previous || previous.length === 0) {
    return { initial: true, reset: false, prependCount: 0, appendCount: 0 };
  }
  if (next.length === 0) {
    return { initial: false, reset: true, prependCount: 0, appendCount: 0 };
  }
  const previousFirst = firstLogicalUnit(previous[0]);
  const previousLast = lastLogicalUnit(previous[previous.length - 1]);
  const nextFirst = firstLogicalUnit(next[0]);
  const nextLast = lastLogicalUnit(next[next.length - 1]);

  let prependCount = 0;
  let firstFound = true;
  if (nextFirst !== previousFirst) {
    const scan = scanUnitsBefore(next, previousFirst);
    firstFound = scan.found;
    prependCount = scan.found ? scan.count : 0;
  }

  let appendCount = 0;
  let lastFound = true;
  if (nextLast !== previousLast) {
    const scan = scanUnitsAfter(next, previousLast);
    lastFound = scan.found;
    appendCount = scan.found ? scan.count : 0;
  }

  return {
    initial: false,
    reset: !firstFound && !lastFound,
    prependCount,
    appendCount,
  };
}

/* ═══════════════ 视口锚定快照 ═══════════════ */

interface AnchorRow {
  key: string;
  unit: string;
  offsetTop: number;
}

interface AnchorSnapshot {
  scrollHeight: number;
  rows: AnchorRow[];
}

interface PendingAnchor extends AnchorSnapshot {
  mode: 'prepend' | 'view';
  sawLoading: boolean;
}

/** 读取前 ANCHOR_ROW_COUNT 个已渲染行的 offsetTop。行是 .chat-inner 的直接子节点,inner 需 position:relative。 */
function readAnchorSnapshot(scrollEl: HTMLDivElement, innerEl: HTMLDivElement, visibleItems: StreamItem[]): AnchorSnapshot {
  const nodes = Array.from(innerEl.querySelectorAll<HTMLElement>('[data-stream-key]'));
  const byKey = new Map<string, HTMLElement>();
  for (const node of nodes) {
    const key = node.dataset.streamKey;
    if (key) {
      byKey.set(key, node);
    }
  }
  const rows: AnchorRow[] = [];
  for (const item of visibleItems.slice(0, ANCHOR_ROW_COUNT)) {
    const node = byKey.get(item.key);
    if (node) {
      rows.push({ key: item.key, unit: firstLogicalUnit(item), offsetTop: node.offsetTop });
    }
  }
  return { scrollHeight: scrollEl.scrollHeight, rows };
}

function nodeContainsUnit(node: HTMLElement, unit: string): boolean {
  if (node.dataset.streamUnit === unit) {
    return true;
  }
  const units = node.dataset.streamUnits;
  return units !== undefined && units.split(UNIT_SEPARATOR).includes(unit);
}

/** 在当前 DOM 中寻找快照行。优先顶层 key;工具成组后 key 变化时按 logical unit 兼容。 */
function findRowOffset(innerEl: HTMLDivElement, row: AnchorRow): number | null {
  const nodes = Array.from(innerEl.querySelectorAll<HTMLElement>('[data-stream-key]'));
  let unitMatch: HTMLElement | null = null;
  for (const node of nodes) {
    if (node.dataset.streamKey === row.key) {
      return node.offsetTop;
    }
    if (unitMatch === null && nodeContainsUnit(node, row.unit)) {
      unitMatch = node;
    }
  }
  return unitMatch ? unitMatch.offsetTop : null;
}

/**
 * 按快照补偿 scrollTop。找到共同行时用行位移(最精确);
 * 只有明确发生顶部 prepend(或调用方允许)时才退回 scrollHeight 差值,
 * 避免底部追加导致错误的向上补偿。
 * 返回测量到的位移;null 表示无法锚定。
 */
function applyAnchorSnapshot(
  scrollEl: HTMLDivElement,
  innerEl: HTMLDivElement,
  snapshot: AnchorSnapshot,
  allowHeightFallback: boolean,
): number | null {
  for (const row of snapshot.rows) {
    const currentOffset = findRowOffset(innerEl, row);
    if (currentOffset !== null) {
      const delta = currentOffset - row.offsetTop;
      if (delta !== 0) {
        scrollEl.scrollTop = Math.max(0, scrollEl.scrollTop + delta);
      }
      return delta;
    }
  }
  if (allowHeightFallback) {
    const delta = scrollEl.scrollHeight - snapshot.scrollHeight;
    if (delta !== 0) {
      scrollEl.scrollTop = Math.max(0, scrollEl.scrollTop + delta);
    }
    return delta;
  }
  return null;
}

/* ═══════════════ 审批卡透传兼容 ═══════════════ */

interface ApprovalPassthroughProps {
  queueCount?: number;
  highlighted?: boolean;
  onCancel?: (item: ApprovalItem) => void;
}

/**
 * renderApproval 是 Wave 1 遗留的单 ReactNode 契约。SA-26 可直接使用第二参数 meta;
 * 对旧接线(直接 return <ApprovalCard .../>)这里 clone 注入同名可选 props。
 * 原生 DOM/Fragment 不注入,避免把非 DOM 属性泄漏到宿主元素。
 */
function withApprovalPassthrough(node: ReactNode, meta: ApprovalRenderMeta): ReactNode {
  if (!isValidElement(node)) {
    return node;
  }
  const elementType = (node as ReactElement).type;
  const canReceiveProps = typeof elementType === 'function' || (typeof elementType === 'object' && elementType !== null);
  if (!canReceiveProps) {
    return node;
  }
  const passthrough: ApprovalPassthroughProps = { highlighted: meta.highlighted };
  if (meta.queueCount !== undefined) {
    passthrough.queueCount = meta.queueCount;
  }
  if (meta.onCancel !== undefined) {
    passthrough.onCancel = meta.onCancel;
  }
  return cloneElement(node as ReactElement<ApprovalPassthroughProps>, passthrough);
}

interface StreamRenderContext {
  onOpenSubagent?: (sessionId: string) => void;
  renderApproval?: (item: ApprovalItem, meta?: ApprovalRenderMeta) => ReactNode;
  onLoadBlob?: LoadBlobHandler;
  onRetryImage?: RetryImageHandler;
  highlightedApprovalId?: string;
  approvalQueueCount?: number;
  onCancelApproval?: (item: ApprovalItem) => void;
}

function renderApprovalItem(item: ApprovalItem, context: StreamRenderContext): ReactNode {
  const highlighted =
    context.highlightedApprovalId !== undefined &&
    (item.approvalId === context.highlightedApprovalId || item.key === context.highlightedApprovalId);
  const meta: ApprovalRenderMeta = {
    highlighted,
    ...(context.approvalQueueCount !== undefined ? { queueCount: context.approvalQueueCount } : {}),
    ...(context.onCancelApproval !== undefined ? { onCancel: context.onCancelApproval } : {}),
  };
  const slotClass = highlighted ? 'chat-approval-slot chat-approval-highlight' : 'chat-approval-slot';

  if (context.renderApproval) {
    return (
      <div className={slotClass} data-approval-key={item.key} data-approval-id={item.approvalId} data-highlighted={highlighted ? 'true' : 'false'}>
        {withApprovalPassthrough(context.renderApproval(item, meta), meta)}
      </div>
    );
  }

  const queueExtra = Math.max(0, Math.floor(context.approvalQueueCount ?? 0) - 1);
  return (
    <div className={slotClass} data-approval-key={item.key} data-approval-id={item.approvalId} data-highlighted={highlighted ? 'true' : 'false'}>
      <div className="chat-ap-fallback">
        <div className="chat-ap-fallback-top">
          <div className="chat-ap-title">{item.title}</div>
          {item.state === 'pending' && queueExtra > 0 ? <span className="chat-ap-count">还有 {queueExtra} 个待决</span> : null}
        </div>
        <div className="chat-ap-wait">{item.state === 'pending' ? '等待审批' : item.state === 'answered' ? '已处理' : '代理已撤回该请求'}</div>
        {item.state === 'pending' && context.onCancelApproval ? (
          <button type="button" className="chat-ap-cancel hit" onClick={() => context.onCancelApproval?.(item)}>
            取消审批
          </button>
        ) : null}
      </div>
    </div>
  );
}

/** 条目 → 组件分发(模块级纯函数:不随渲染创建新回调)。 */
function renderStreamItem(item: StreamItem, context: StreamRenderContext): ReactNode {
  switch (item.type) {
    case 'user_message':
    case 'agent_message':
      return <MessageBubble item={item} onRetryImage={context.onRetryImage} />;
    case 'thought':
      return <ThoughtCard item={item} />;
    case 'tool':
      return <ToolCard item={item} onLoadBlob={context.onLoadBlob} />;
    case 'tool_group':
      return <ToolGroupCard item={item} onLoadBlob={context.onLoadBlob} />;
    case 'plan':
      return <PlanCard item={item} />;
    case 'notice':
      return <NoticeCard item={item} onOpenSubagent={context.onOpenSubagent} />;
    case 'unknown':
      return <UnknownCard item={item} />;
    case 'approval':
      return renderApprovalItem(item, context);
    default:
      return null;
  }
}

/**
 * 聊天流滚动容器(Wave 3 长列表/分页/注意力强化):
 *  - 粘底滚动:初始在底;尾部追加时距底 ≤80px 自动跟随,脱底显示「回到最新」
 *  - 未读角标:仅统计新出现的逻辑条目;同一 item 的流式文本/工具状态更新不计数,
 *    tool_group 按组内工具 key 拆成逻辑单元,成组/拆组本身也不产生伪未读
 *  - 向上分页:点击「载入更早」即捕获前 12 行锚点;loading 骨架与 prepend 完成后按行位移补偿,
 *    视口不会因顶部插入而跳到错误位置
 *  - 长列表保护:items >150 时默认只挂载尾部 100 条;顶部胶囊可展开全部/重新折叠,
 *    与 hasEarlier 的服务端分页互不替代、互不冲突
 *
 * 性能约定:
 *  - scroll handler 内不同步读写布局,只调度 rAF;静止后才测量「回到最新」显隐
 *  - 粘底滚底合并为单次 rAF;prepend/会话重置等锚定补偿在布局期同步执行,防可见跳动
 *  - items 引用来自增量聚合器 + 子组件 memo;窗口裁剪只影响本容器,不改变 item.key
 */
function ChatStreamInner({
  items,
  hasEarlier,
  loadingEarlier,
  turnActive,
  onLoadEarlier,
  onOpenSubagent,
  renderApproval,
  onLoadBlob,
  onRetryImage,
  highlightedApprovalId,
  approvalQueueCount,
  onCancelApproval,
}: ChatStreamProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const innerRef = useRef<HTMLDivElement | null>(null);
  const [showJump, setShowJump] = useState(false);
  const [unreadCount, setUnreadCountState] = useState(0);
  const [expandedEarlierWindow, setExpandedEarlierWindow] = useState(false);

  const unreadCountRef = useRef(0);
  const atBottomRef = useRef(true);
  const anchorSnapshotRef = useRef<AnchorSnapshot | null>(null);
  const pendingAnchorRef = useRef<PendingAnchor | null>(null);
  const prevItemsRef = useRef<StreamItem[] | null>(null);
  const prevVisibleItemsRef = useRef<StreamItem[] | null>(null);
  const prevHiddenCountRef = useRef(0);
  const prevLoadingEarlierRef = useRef(loadingEarlier);
  const prevHasEarlierRef = useRef(hasEarlier);
  const settleRafRef = useRef<number | undefined>(undefined);
  const stickRafRef = useRef<number | undefined>(undefined);

  const updateUnreadCount = useCallback((next: number) => {
    const safe = Math.max(0, next);
    unreadCountRef.current = safe;
    setUnreadCountState((previous) => (previous === safe ? previous : safe));
  }, []);

  const shouldWindow = items.length > LONG_LIST_THRESHOLD;

  /* 总数回落到阈值内后恢复默认;下次再超阈值仍按“默认尾部 100 条”进入。 */
  useEffect(() => {
    if (!shouldWindow && expandedEarlierWindow) {
      setExpandedEarlierWindow(false);
    }
  }, [shouldWindow, expandedEarlierWindow]);

  const hiddenCount = shouldWindow && !expandedEarlierWindow ? items.length - LONG_LIST_TAIL_COUNT : 0;
  const visibleItems = useMemo(
    () => (hiddenCount > 0 ? items.slice(-LONG_LIST_TAIL_COUNT) : items),
    [items, hiddenCount],
  );

  const renderContext = useMemo<StreamRenderContext>(
    () => ({
      ...(onOpenSubagent !== undefined ? { onOpenSubagent } : {}),
      ...(renderApproval !== undefined ? { renderApproval } : {}),
      ...(onLoadBlob !== undefined ? { onLoadBlob } : {}),
      ...(onRetryImage !== undefined ? { onRetryImage } : {}),
      ...(highlightedApprovalId !== undefined ? { highlightedApprovalId } : {}),
      ...(approvalQueueCount !== undefined ? { approvalQueueCount } : {}),
      ...(onCancelApproval !== undefined ? { onCancelApproval } : {}),
    }),
    [onOpenSubagent, renderApproval, onLoadBlob, onRetryImage, highlightedApprovalId, approvalQueueCount, onCancelApproval],
  );

  /** 捕获当前渲染窗口顶部若干行。必须在触发加载/展开状态更新前调用。 */
  const captureAnchor = useCallback(
    (mode: PendingAnchor['mode']) => {
      const scrollEl = scrollRef.current;
      const innerEl = innerRef.current;
      if (!scrollEl || !innerEl) {
        return;
      }
      pendingAnchorRef.current = {
        ...readAnchorSnapshot(scrollEl, innerEl, visibleItems),
        mode,
        sawLoading: loadingEarlier,
      };
    },
    [visibleItems, loadingEarlier],
  );

  const handleLoadEarlierClick = useCallback(() => {
    if (loadingEarlier) {
      return;
    }
    captureAnchor('prepend');
    onLoadEarlier();
  }, [captureAnchor, loadingEarlier, onLoadEarlier]);

  const handleToggleEarlierWindow = useCallback(() => {
    captureAnchor('view');
    setExpandedEarlierWindow((expanded) => !expanded);
  }, [captureAnchor]);

  /** 滚动静止后的统一测量:贴底态、悬浮钮显隐、未读清零都在这里收口。 */
  const measureBottomState = useCallback(
    (el: HTMLDivElement) => {
      const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
      const atBottom = distance <= STICKY_DISTANCE_PX;
      atBottomRef.current = atBottom;
      setShowJump((previous) => (previous === !atBottom ? previous : !atBottom));
      if (atBottom) {
        updateUnreadCount(0);
      }
    },
    [updateUnreadCount],
  );

  /** 滚动监听:rAF 节流 + 静止后判定。handler 只取消/调度 rAF,零同步 DOM 读写。 */
  const handleScroll = useCallback(() => {
    if (settleRafRef.current !== undefined) {
      window.cancelAnimationFrame(settleRafRef.current);
    }
    let lastTop = -1;
    const tick = (): void => {
      const el = scrollRef.current;
      if (!el) {
        settleRafRef.current = undefined;
        return;
      }
      const top = el.scrollTop;
      if (top === lastTop) {
        settleRafRef.current = undefined;
        measureBottomState(el);
        return;
      }
      lastTop = top;
      settleRafRef.current = window.requestAnimationFrame(tick);
    };
    settleRafRef.current = window.requestAnimationFrame(tick);
  }, [measureBottomState]);

  useLayoutEffect(() => {
    const scrollEl = scrollRef.current;
    const innerEl = innerRef.current;
    const previousItems = prevItemsRef.current;
    const diff = diffStreamItems(previousItems, items);
    const loadingChanged = prevLoadingEarlierRef.current !== loadingEarlier;
    const earlierChromeChanged = loadingChanged || prevHasEarlierRef.current !== hasEarlier;
    const previousVisibleFirstKey = prevVisibleItemsRef.current && prevVisibleItemsRef.current.length > 0 ? prevVisibleItemsRef.current[0].key : null;
    const visibleFirstKey = visibleItems.length > 0 ? visibleItems[0].key : null;
    // 本地滑窗因尾部追加而向前裁剪:这不是 prepend,但顶部卸载同样会改变几何。
    // 脱底阅读时用共同行做反向补偿;贴底态仍由粘底逻辑接管。
    const windowSlid =
      hiddenCount > 0 &&
      prevHiddenCountRef.current > 0 &&
      previousVisibleFirstKey !== null &&
      visibleFirstKey !== null &&
      previousVisibleFirstKey !== visibleFirstKey;
    let suppressStickOnce = false;

    if (scrollEl && innerEl) {
      const pending = pendingAnchorRef.current;
      if (pending) {
        if (loadingEarlier) {
          pending.sawLoading = true;
        }
        // loading 骨架出现/消失、prepend 到达、窗口展开都会改变顶部几何;按共同行位移补偿。
        const delta = applyAnchorSnapshot(scrollEl, innerEl, pending, diff.prependCount > 0 || pending.mode === 'view');
        if ((delta !== null && delta !== 0) || diff.prependCount > 0 || earlierChromeChanged || pending.mode === 'view') {
          suppressStickOnce = true;
        }
        const shouldClearPending =
          pending.mode === 'view' ||
          diff.prependCount > 0 ||
          (pending.sawLoading && !loadingEarlier) ||
          (!pending.sawLoading && diff.appendCount > 0);
        if (shouldClearPending) {
          pendingAnchorRef.current = null;
        }
      } else if (diff.prependCount > 0 || earlierChromeChanged) {
        // 外部触发的 prepend/loading/hasEarlier 变化没经过按钮:用上一帧渲染快照兜底锚定。
        const snapshot = anchorSnapshotRef.current;
        if (snapshot) {
          const delta = applyAnchorSnapshot(scrollEl, innerEl, snapshot, diff.prependCount > 0);
          if ((delta !== null && delta !== 0) || diff.prependCount > 0 || earlierChromeChanged) {
            suppressStickOnce = true;
          }
        }
      }

      if (!pending && windowSlid && !atBottomRef.current) {
        // 滑窗裁剪顶部行:只允许共同行精确补偿,禁止用 scrollHeight 差值
        // (底部新增与顶部删除可能互相抵消,粗粒度差值必然偏航)。
        const snapshot = anchorSnapshotRef.current;
        if (snapshot) {
          const delta = applyAnchorSnapshot(scrollEl, innerEl, snapshot, false);
          if (delta !== null && delta !== 0) {
            suppressStickOnce = true;
          }
        }
      }

      if (diff.initial || diff.reset) {
        // 初始内容与整流重建(会话切换/无共同 key):明确贴底,未读基线清零。
        scrollEl.scrollTop = scrollEl.scrollHeight;
        atBottomRef.current = true;
        setShowJump(false);
        updateUnreadCount(0);
      } else if (!suppressStickOnce && diff.appendCount > 0 && !atBottomRef.current) {
        // 脱底时仅对尾部新逻辑条目计数;同一 key 的流式更新 appendCount=0。
        updateUnreadCount(unreadCountRef.current + diff.appendCount);
        setShowJump(true);
      }

      // 粘底跟随/显隐测量合并为单次 rAF。prepend 这一帧 suppressStickOnce,
      // 防止“保持在底”逻辑覆盖刚刚完成的视口锚定。
      if (stickRafRef.current !== undefined) {
        window.cancelAnimationFrame(stickRafRef.current);
      }
      stickRafRef.current = window.requestAnimationFrame(() => {
        stickRafRef.current = undefined;
        const target = scrollRef.current;
        if (!target) {
          return;
        }
        if (!suppressStickOnce && atBottomRef.current) {
          target.scrollTop = target.scrollHeight;
        }
        measureBottomState(target);
      });

      const nextSnapshot = readAnchorSnapshot(scrollEl, innerEl, visibleItems);
      anchorSnapshotRef.current = nextSnapshot;
      const activePending = pendingAnchorRef.current;
      if (activePending) {
        // loading 可能横跨多次流式更新;每帧更新快照,后续补偿只计算增量位移。
        pendingAnchorRef.current = {
          ...nextSnapshot,
          mode: activePending.mode,
          sawLoading: activePending.sawLoading,
        };
      }
    }

    prevItemsRef.current = items;
    prevVisibleItemsRef.current = visibleItems;
    prevHiddenCountRef.current = hiddenCount;
    prevLoadingEarlierRef.current = loadingEarlier;
    prevHasEarlierRef.current = hasEarlier;
  }, [items, visibleItems, hiddenCount, hasEarlier, loadingEarlier, turnActive, measureBottomState, updateUnreadCount]);

  /* 卸载时清理在途 rAF(重挂/切会话不残留调度)。 */
  useEffect(() => {
    return () => {
      if (settleRafRef.current !== undefined) {
        window.cancelAnimationFrame(settleRafRef.current);
      }
      if (stickRafRef.current !== undefined) {
        window.cancelAnimationFrame(stickRafRef.current);
      }
    };
  }, []);

  const handleJump = useCallback(() => {
    const el = scrollRef.current;
    if (!el) {
      return;
    }
    el.scrollTo({ top: el.scrollHeight, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    // 点击即表达“我要看最新”:后续追加继续按贴底处理;角标立即清零。
    atBottomRef.current = true;
    setShowJump(false);
    updateUnreadCount(0);
  }, [updateUnreadCount]);

  const last = items.length > 0 ? items[items.length - 1] : null;
  const lastStreaming = last !== null && (last.type === 'agent_message' || last.type === 'thought') && last.streaming;
  const showWorking = turnActive && !lastStreaming;
  const showEarlierControl = hasEarlier || loadingEarlier;
  const showWindowCollapse = shouldWindow && expandedEarlierWindow;
  const unreadBadge = unreadCount > 99 ? '99+' : String(unreadCount);
  const jumpLabel = unreadCount > 0 ? `回到最新,${unreadCount} 条新消息` : '回到最新';

  return (
    <div className="chat-stream" ref={scrollRef} role="log" aria-label="聊天消息流" onScroll={handleScroll}>
      <div className="chat-inner" ref={innerRef}>
        {showEarlierControl && (
          <button
            type="button"
            className="chat-earlier hit"
            disabled={loadingEarlier}
            aria-label={loadingEarlier ? '正在载入更早消息' : '载入更早消息'}
            aria-busy={loadingEarlier}
            onClick={handleLoadEarlierClick}
          >
            {loadingEarlier ? (
              <span className="chat-earlier-loading">
                <span className="chat-earlier-spin" aria-hidden="true" />
                正在载入更早消息…
              </span>
            ) : (
              '载入更早消息'
            )}
          </button>
        )}
        {loadingEarlier && (
          <div className="chat-earlier-skeleton" aria-hidden="true">
            <div className="chat-earlier-skel chat-earlier-skel-a" />
            <div className="chat-earlier-skel chat-earlier-skel-b" />
            <div className="chat-earlier-skel chat-earlier-skel-c" />
          </div>
        )}
        {hiddenCount > 0 && (
          <button
            type="button"
            className="chat-window-pill hit"
            aria-label={`显示更早 ${hiddenCount} 条消息`}
            onClick={handleToggleEarlierWindow}
          >
            显示更早 {hiddenCount} 条
          </button>
        )}
        {showWindowCollapse && (
          <button
            type="button"
            className="chat-window-pill hit"
            aria-label={`收起更早消息,仅保留最近 ${LONG_LIST_TAIL_COUNT} 条`}
            onClick={handleToggleEarlierWindow}
          >
            收起更早消息
          </button>
        )}
        {visibleItems.map((item) => {
          const units = logicalUnitsOf(item).join(UNIT_SEPARATOR);
          return (
            <div
              key={item.key}
              className={`chat-item chat-item-${item.type}`}
              data-stream-key={item.key}
              data-stream-type={item.type}
              data-stream-unit={firstLogicalUnit(item)}
              data-stream-units={units}
            >
              {renderStreamItem(item, renderContext)}
            </div>
          );
        })}
        {showWorking && (
          <div className="chat-working" aria-hidden="true">
            <span className="chat-working-text">Working…</span>
          </div>
        )}
      </div>
      <button
        type="button"
        className={showJump ? 'chat-jump chat-show hit' : 'chat-jump hit'}
        aria-label={jumpLabel}
        onClick={handleJump}
      >
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M12 5v14" />
          <path d="m19 12-7 7-7-7" />
        </svg>
        {unreadCount > 0 ? <span className="chat-jump-badge" aria-hidden="true">{unreadBadge}</span> : null}
      </button>
    </div>
  );
}

/** memo 包裹:items 引用稳定 + ChatView 传入的回调已 useCallback 化,无关重渲染可跳过整棵消息流。 */
export const ChatStream = memo(ChatStreamInner);
