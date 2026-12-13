import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, RefCallback } from 'react';

/** 下拉刷新手势阶段。 */
export type PullToRefreshPhase = 'idle' | 'pulling' | 'ready' | 'refreshing' | 'resetting';

export interface PullToRefreshState {
  phase: PullToRefreshPhase;
  /** 阻尼后的可视位移(px),contentStyle 使用的就是这个值。 */
  pullDistance: number;
  /** 手指原始纵向位移(px),未做阻尼。 */
  rawDistance: number;
  /** pullDistance / threshold,钳制到 0..1。 */
  progress: number;
  /** 松手是否会触发刷新。 */
  canRelease: boolean;
  /** onRefresh Promise 尚未 settle。 */
  refreshing: boolean;
}

export interface UsePullToRefreshOptions<T extends HTMLElement = HTMLElement> {
  /**
   * 滚动容器 ref。可传入已有 useRef;也可以不传并把返回的 ref 挂到容器上。
   * 容器本身应当是真正 overflow-y 滚动的元素。
   */
  targetRef?: { current: T | null };
  /** 超过阈值松手后执行;返回 Promise 时会等它 settle 后才复位。 */
  onRefresh?: () => unknown;
  /** 总开关;false 时移除手势监听。默认 true。 */
  enabled?: boolean;
  /** 触发刷新的阻尼后位移阈值,默认 72px。 */
  threshold?: number;
  /** 橡皮筋位移的渐近上限,默认 128px(会自动不小于 threshold)。 */
  maxPull?: number;
  /** 刷新期间停留的位移,默认 56px,并钳制到 maxPull 内。 */
  refreshingHold?: number;
  /** 开始接管下拉前的纵向 slop,默认 6px。 */
  activationSlop?: number;
  /** 复位/进入刷新停留位的过渡时长;prefers-reduced-motion 下强制为 0。默认 180ms。 */
  resetDuration?: number;
  /** 测试或特殊桌面交互可开;默认 false,鼠标拖拽不会触发刷新。 */
  allowMouse?: boolean;
  /** 返回 true 可排除某些内部控件;DOM 上也可用 data-pull-refresh-ignore。 */
  shouldIgnore?: (target: EventTarget | null) => boolean;
  /** 每次状态变化回调。 */
  onProgress?: (state: PullToRefreshState) => void;
  /** onRefresh throw/reject 时回调;状态总会安全复位。 */
  onError?: (error: unknown) => void;
}

export interface UsePullToRefreshResult<T extends HTMLElement = HTMLElement> {
  /** 未传 targetRef 时,把它挂到滚动容器;传入 targetRef 时也可用来合并赋值。 */
  ref: RefCallback<T>;
  /** 实际使用的容器 ref(外部 targetRef 或内部 fallback)。 */
  targetRef: { current: T | null };
  state: PullToRefreshState;
  phase: PullToRefreshPhase;
  pullDistance: number;
  rawDistance: number;
  progress: number;
  canRelease: boolean;
  refreshing: boolean;
  /** enabled 配置当前是否允许手势。 */
  enabled: boolean;
  /** 手指正在下拉且尚未松手(pulling 或 ready)。 */
  isPulling: boolean;
  /** 应用到需要随手指下移的内容包装;不写组件 CSS 类。 */
  contentStyle: CSSProperties;
  /** 可应用到刷新指示器的基础透明度;具体指示器视觉由调用方决定。 */
  indicatorStyle: CSSProperties;
  /** 手势误接管时手动复位;刷新 Promise 进行中不会假装取消,故此时为 no-op。 */
  reset: () => void;
}

const DEFAULT_THRESHOLD = 72;
const DEFAULT_MAX_PULL = 128;
const DEFAULT_REFRESHING_HOLD = 56;
const DEFAULT_ACTIVATION_SLOP = 6;
const DEFAULT_RESET_DURATION = 180;
const DUPLICATE_START_MS = 100;
const HORIZONTAL_ABORT_RATIO = 1.2;

interface PullGesture {
  source: 'pointer' | 'touch';
  pointerId: number | null;
  touchId: number | null;
  startX: number;
  startY: number;
  startTime: number;
  pulling: boolean;
}

function createIdleState(): PullToRefreshState {
  return {
    phase: 'idle',
    pullDistance: 0,
    rawDistance: 0,
    progress: 0,
    canRelease: false,
    refreshing: false,
  };
}

function positiveNumber(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function nonNegativeNumber(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function eventTime(event: Event): number {
  // timeStamp 在部分合成事件里合法地为 0;只要它是有限数字就使用。
  if (Number.isFinite(event.timeStamp)) {
    return event.timeStamp;
  }
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function prevent(event: Event): void {
  if (event.cancelable) {
    event.preventDefault();
  }
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

function elementFromTarget(target: EventTarget | null): Element | null {
  if (!target) {
    return null;
  }
  const node = target as { nodeType?: number; parentElement?: Element | null };
  if (node.nodeType === 1) {
    return target as Element;
  }
  if (node.nodeType === 3) {
    return node.parentElement ?? null;
  }
  return null;
}

/** 非线性橡皮筋:初始近似 1:1,位移越大阻尼越强,渐近不超过 maxPull。 */
export function dampenPullDistance(rawDistance: number, maxPull: number): number {
  if (!Number.isFinite(rawDistance) || rawDistance <= 0 || maxPull <= 0) {
    return 0;
  }
  return Math.min(maxPull, maxPull * (1 - Math.exp(-rawDistance / maxPull)));
}

function hasNestedVerticalScroller(element: Element, container: HTMLElement): boolean {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return false;
  }
  let current: Element | null = element;
  while (current && current !== container) {
    let overflowY = '';
    try {
      overflowY = window.getComputedStyle(current).overflowY;
    } catch {
      return false;
    }
    // 下拉手势对嵌套纵向滚动条的真实冲突方向是“滚动回顶部”;
    // 只有它当前还能向上回卷(scrollTop>0)时才让位。已经在其顶部时不存在冲突,外层可以刷新。
    if ((overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') && current.scrollHeight - current.clientHeight > 1 && current.scrollTop > 0) {
      return true;
    }
    current = current.parentElement;
  }
  return false;
}

function shouldIgnoreStart<T extends HTMLElement>(target: EventTarget | null, container: T, custom?: (target: EventTarget | null) => boolean): boolean {
  if (custom?.(target)) {
    return true;
  }
  const element = elementFromTarget(target);
  if (!element) {
    return false;
  }
  if (element.closest('[data-pull-refresh-ignore]')) {
    return true;
  }
  // 仍可向上回卷的内部纵向滚动区域(如长 textarea/嵌套列表)优先;容器自身不视为嵌套。
  return hasNestedVerticalScroller(element, container);
}

function touchCount(touches: TouchList | null | undefined): number {
  return touches?.length ?? 0;
}

function touchAt(touches: TouchList | null | undefined, index: number): Touch | null {
  if (!touches || index < 0 || index >= touches.length) {
    return null;
  }
  // 真机是 TouchList(只有 item());jsdom/fireEvent 常直接注入普通数组。
  if (typeof touches.item === 'function') {
    return touches.item(index);
  }
  return (touches as unknown as Record<number, Touch | undefined>)[index] ?? null;
}

function findTouch(touches: TouchList | null | undefined, identifier: number): Touch | null {
  for (let index = 0; index < touchCount(touches); index += 1) {
    const touch = touchAt(touches, index);
    if (touch && touch.identifier === identifier) {
      return touch;
    }
  }
  return null;
}

/**
 * 容器顶部下拉刷新 hook。
 *
 * 关键契约:
 * - 只有 touchstart/pointerdown 发生时容器 scrollTop <= 0 才进入检测;
 *   上滑(正常滚动)一开始就会被放行,不做 preventDefault。
 * - 下拉超过 activationSlop 且仍在顶部后,才通过非 passive touchmove/pointermove preventDefault 接管。
 * - 位移使用指数橡皮筋阻尼,达到 threshold 后松手调用 onRefresh;Promise 未 settle 前防重复触发。
 * - 复位/刷新停留过渡尊重 prefers-reduced-motion。
 */
export function usePullToRefresh<T extends HTMLElement = HTMLElement>(options: UsePullToRefreshOptions<T> = {}): UsePullToRefreshResult<T> {
  const [state, setState] = useState<PullToRefreshState>(createIdleState);
  const [element, setElement] = useState<T | null>(null);

  const optionsRef = useRef(options);
  const internalRef = useRef<T | null>(null);
  const externalRef = options.targetRef;
  const targetRef = externalRef ?? internalRef;

  const mountedRef = useRef(true);
  const gestureRef = useRef<PullGesture | null>(null);
  const stateRef = useRef<PullToRefreshState>(state);
  const refreshingRef = useRef(false);
  const resetTimerRef = useRef<number | undefined>(undefined);

  // 不在 render 期间写 ref;被动效应里同步最新配置,且声明早于下方监听器 effect。
  useEffect(() => {
    optionsRef.current = options;
  });

  // callback ref 同时兼容“调用方已有 targetRef”和“使用返回 ref”两种接线。
  const ref = useCallback<RefCallback<T>>(
    (node) => {
      const previous = internalRef.current;
      internalRef.current = node;
      if (externalRef) {
        externalRef.current = node;
      }
      // 只有节点真正变化才触发重渲染/effect 重挂,避免 callback ref 语义造成额外帧。
      if (previous !== node) {
        setElement(node);
      }
    },
    [externalRef],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (resetTimerRef.current !== undefined) {
        window.clearTimeout(resetTimerRef.current);
        resetTimerRef.current = undefined;
      }
    };
  }, []);

  function clearResetTimer(): void {
    if (resetTimerRef.current !== undefined) {
      window.clearTimeout(resetTimerRef.current);
      resetTimerRef.current = undefined;
    }
  }

  function emitState(next: PullToRefreshState): void {
    stateRef.current = next;
    if (mountedRef.current) {
      setState(next);
      optionsRef.current.onProgress?.(next);
    }
  }

  function normalizedOptions() {
    const opts = optionsRef.current;
    const threshold = positiveNumber(opts.threshold, DEFAULT_THRESHOLD);
    const maxPull = Math.max(threshold, positiveNumber(opts.maxPull, DEFAULT_MAX_PULL));
    return {
      threshold,
      maxPull,
      refreshingHold: Math.min(maxPull, nonNegativeNumber(opts.refreshingHold, DEFAULT_REFRESHING_HOLD)),
      activationSlop: nonNegativeNumber(opts.activationSlop, DEFAULT_ACTIVATION_SLOP),
      resetDuration: nonNegativeNumber(opts.resetDuration, DEFAULT_RESET_DURATION),
    };
  }

  function pullStateFor(rawDistance: number): PullToRefreshState {
    const { threshold, maxPull } = normalizedOptions();
    const distance = dampenPullDistance(rawDistance, maxPull);
    const progress = Math.min(1, distance / threshold);
    const canRelease = distance >= threshold;
    return {
      phase: canRelease ? 'ready' : 'pulling',
      pullDistance: distance,
      rawDistance,
      progress,
      canRelease,
      refreshing: false,
    };
  }

  function settleTo(distance: number): void {
    clearResetTimer();
    gestureRef.current = null;
    const { threshold, resetDuration } = normalizedOptions();
    const duration = prefersReducedMotion() ? 0 : resetDuration;
    if (duration === 0) {
      emitState(createIdleState());
      return;
    }
    if (stateRef.current.phase === 'idle' && distance === 0) {
      return;
    }
    emitState({
      phase: 'resetting',
      pullDistance: Math.max(0, distance),
      rawDistance: 0,
      progress: Math.min(1, Math.max(0, distance) / threshold),
      canRelease: false,
      refreshing: false,
    });
    resetTimerRef.current = window.setTimeout(() => {
      resetTimerRef.current = undefined;
      emitState(createIdleState());
    }, duration);
  }

  function cancelGesture(animated: boolean): void {
    const hadVisiblePull = stateRef.current.pullDistance > 0 && (stateRef.current.phase === 'pulling' || stateRef.current.phase === 'ready');
    gestureRef.current = null;
    if (hadVisiblePull && animated) {
      settleTo(0);
      return;
    }
    if (stateRef.current.phase !== 'idle') {
      emitState(createIdleState());
    }
  }

  function finishRefresh(error?: unknown, failed = false): void {
    if (!refreshingRef.current) {
      return;
    }
    refreshingRef.current = false;
    if (failed) {
      optionsRef.current.onError?.(error);
    }
    if (mountedRef.current) {
      settleTo(0);
    }
  }

  function startRefresh(rawDistance: number): void {
    if (refreshingRef.current) {
      return;
    }
    const opts = optionsRef.current;
    if (!opts.onRefresh) {
      settleTo(0);
      return;
    }
    const { refreshingHold } = normalizedOptions();
    refreshingRef.current = true;
    clearResetTimer();
    emitState({
      phase: 'refreshing',
      pullDistance: refreshingHold,
      rawDistance,
      progress: 1,
      canRelease: true,
      refreshing: true,
    });

    let result: unknown;
    try {
      result = opts.onRefresh();
    } catch (error) {
      finishRefresh(error, true);
      return;
    }
    try {
      Promise.resolve(result).then(
        () => finishRefresh(),
        (error: unknown) => finishRefresh(error, true),
      );
    } catch (error) {
      // 非标准 thenable 的 then getter 也可能同步 throw;同样走安全复位。
      finishRefresh(error, true);
    }
  }

  function beginGesture<TElement extends HTMLElement>(container: TElement, source: 'pointer' | 'touch', id: number, x: number, y: number, time: number, target: EventTarget | null): void {
    const opts = optionsRef.current;
    if (refreshingRef.current || stateRef.current.phase === 'resetting' || container.scrollTop > 0) {
      return;
    }
    if (shouldIgnoreStart(target, container, opts.shouldIgnore)) {
      return;
    }

    const existing = gestureRef.current;
    if (existing) {
      const duplicate =
        Math.abs(existing.startX - x) <= 3 &&
        Math.abs(existing.startY - y) <= 3 &&
        time - existing.startTime >= 0 &&
        time - existing.startTime <= DUPLICATE_START_MS;
      if (duplicate) {
        return;
      }
      cancelGesture(true);
      return;
    }

    clearResetTimer();
    gestureRef.current = {
      source,
      pointerId: source === 'pointer' ? id : null,
      touchId: source === 'touch' ? id : null,
      startX: x,
      startY: y,
      startTime: time,
      pulling: false,
    };
  }

  function moveGesture(container: HTMLElement, x: number, y: number, event: Event): void {
    const gesture = gestureRef.current;
    if (!gesture) {
      return;
    }
    const deltaX = x - gesture.startX;
    const deltaY = y - gesture.startY;
    const absX = Math.abs(deltaX);
    const absY = Math.abs(deltaY);
    const { activationSlop } = normalizedOptions();

    if (!gesture.pulling) {
      // 明显横向 => 嵌套横向滚动/文本滑选优先;本次不再做下拉检测。
      if (absX > activationSlop && absX > absY * HORIZONTAL_ABORT_RATIO) {
        cancelGesture(false);
        return;
      }
      // 明显上滑是正常滚动,完全放行;这次手势不再转成下拉,避免滚动回顶部后误触发。
      if (deltaY < -activationSlop) {
        cancelGesture(false);
        return;
      }
      if (deltaY < activationSlop) {
        return;
      }
      if (container.scrollTop > 0) {
        cancelGesture(false);
        return;
      }
      gesture.pulling = true;
    }

    if (!gesture.pulling) {
      return;
    }
    if (deltaY <= 0 || container.scrollTop > 0) {
      // 用户反向进入正常滚动或浏览器已接管滚动:立即交还,不继续吞事件。
      cancelGesture(true);
      return;
    }

    // 只有确认是顶部下拉后才阻止浏览器滚动/overscroll。
    prevent(event);
    emitState(pullStateFor(deltaY));
  }

  function endGesture(_x: number, y: number): void {
    const gesture = gestureRef.current;
    if (!gesture) {
      return;
    }
    const wasPulling = gesture.pulling;
    const rawDistance = Math.max(0, y - gesture.startY);
    const nextState = pullStateFor(rawDistance);
    gestureRef.current = null;

    if (!wasPulling || nextState.pullDistance <= 0) {
      if (stateRef.current.phase !== 'idle') {
        emitState(createIdleState());
      }
      return;
    }
    if (nextState.canRelease && optionsRef.current.onRefresh) {
      startRefresh(rawDistance);
      return;
    }
    settleTo(0);
  }

  const enabled = options.enabled !== false;

  // 关闭手势时把未完成拖动安全复位;进行中的 refresh Promise 仍保留真实 refreshing 状态直到 settle。
  useEffect(() => {
    if (enabled || refreshingRef.current) {
      return;
    }
    gestureRef.current = null;
    clearResetTimer();
    if (stateRef.current.phase !== 'idle') {
      emitState(createIdleState());
    }
  }, [enabled]);

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') {
      return;
    }
    const container = externalRef?.current ?? element ?? internalRef.current;
    if (!container) {
      return;
    }

    const onPointerDown = (event: PointerEvent): void => {
      if (typeof event.button === 'number' && event.button !== 0) {
        return;
      }
      if (event.pointerType === 'mouse' && !optionsRef.current.allowMouse) {
        return;
      }
      beginGesture(container, 'pointer', event.pointerId, event.clientX, event.clientY, eventTime(event), event.target);
    };
    const onPointerMove = (event: PointerEvent): void => {
      const gesture = gestureRef.current;
      if (!gesture || gesture.source !== 'pointer' || gesture.pointerId !== event.pointerId) {
        return;
      }
      moveGesture(container, event.clientX, event.clientY, event);
    };
    const onPointerUp = (event: PointerEvent): void => {
      const gesture = gestureRef.current;
      if (!gesture || gesture.source !== 'pointer' || gesture.pointerId !== event.pointerId) {
        return;
      }
      endGesture(event.clientX, event.clientY);
    };
    const onPointerCancel = (event: PointerEvent): void => {
      const gesture = gestureRef.current;
      if (gesture?.source === 'pointer' && gesture.pointerId === event.pointerId) {
        cancelGesture(true);
      }
    };

    const onTouchStart = (event: TouchEvent): void => {
      if (touchCount(event.touches) !== 1) {
        if (gestureRef.current) {
          cancelGesture(true);
        }
        return;
      }
      const touch = touchAt(event.changedTouches, 0) ?? touchAt(event.touches, 0);
      if (!touch) {
        return;
      }
      beginGesture(container, 'touch', touch.identifier, touch.clientX, touch.clientY, eventTime(event), event.target);
    };
    const onTouchMove = (event: TouchEvent): void => {
      const gesture = gestureRef.current;
      if (!gesture) {
        return;
      }
      // pointer/touch 双事件并存时,touchmove 上的 preventDefault 才能可靠阻止原生滚动。
      if (gesture.source !== 'touch') {
        if (gesture.pulling) {
          prevent(event);
        }
        return;
      }
      if (touchCount(event.touches) !== 1) {
        cancelGesture(true);
        return;
      }
      const touch = gesture.touchId === null ? null : findTouch(event.touches, gesture.touchId);
      if (!touch) {
        return;
      }
      moveGesture(container, touch.clientX, touch.clientY, event);
    };
    const onTouchEnd = (event: TouchEvent): void => {
      const gesture = gestureRef.current;
      if (!gesture || gesture.source !== 'touch' || gesture.touchId === null) {
        return;
      }
      const touch = findTouch(event.changedTouches, gesture.touchId);
      if (!touch) {
        return;
      }
      endGesture(touch.clientX, touch.clientY);
    };
    const onTouchCancel = (): void => cancelGesture(true);
    const onBlur = (): void => cancelGesture(true);

    container.addEventListener('pointerdown', onPointerDown, { passive: true });
    window.addEventListener('pointermove', onPointerMove, { passive: false });
    window.addEventListener('pointerup', onPointerUp, { passive: true });
    window.addEventListener('pointercancel', onPointerCancel, { passive: true });
    container.addEventListener('touchstart', onTouchStart, { passive: true });
    window.addEventListener('touchmove', onTouchMove, { passive: false });
    window.addEventListener('touchend', onTouchEnd, { passive: true });
    window.addEventListener('touchcancel', onTouchCancel, { passive: true });
    window.addEventListener('blur', onBlur);

    return () => {
      container.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      container.removeEventListener('touchstart', onTouchStart);
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('touchend', onTouchEnd);
      window.removeEventListener('touchcancel', onTouchCancel);
      window.removeEventListener('blur', onBlur);
    };
    // externalRef/internalRef 的 current 在 commit 后已就位;element 在换节点时触发 effect 重挂。
  }, [enabled, externalRef, element]);

  function reset(): void {
    if (refreshingRef.current) {
      return;
    }
    cancelGesture(true);
    settleTo(0);
  }

  const contentStyle = useMemo<CSSProperties>(() => {
    if (state.phase === 'idle') {
      return {};
    }
    const duration = nonNegativeNumber(options.resetDuration, DEFAULT_RESET_DURATION);
    const animated = (state.phase === 'resetting' || state.phase === 'refreshing') && !prefersReducedMotion();
    return {
      transform: `translate3d(0, ${state.pullDistance}px, 0)`,
      transition: animated ? `transform ${duration}ms ease-out` : undefined,
      willChange: state.phase === 'pulling' || state.phase === 'ready' ? 'transform' : undefined,
    };
  }, [options.resetDuration, state.phase, state.pullDistance]);

  const indicatorStyle = useMemo<CSSProperties>(() => {
    if (state.phase === 'idle') {
      return { opacity: 0 };
    }
    const duration = nonNegativeNumber(options.resetDuration, DEFAULT_RESET_DURATION);
    const animated = state.phase === 'resetting' && !prefersReducedMotion();
    return {
      opacity: state.phase === 'refreshing' ? 1 : state.progress,
      transition: animated ? `opacity ${duration}ms ease-out` : undefined,
    };
  }, [options.resetDuration, state.phase, state.progress]);

  return {
    ref,
    targetRef,
    state,
    phase: state.phase,
    pullDistance: state.pullDistance,
    rawDistance: state.rawDistance,
    progress: state.progress,
    canRelease: state.canRelease,
    refreshing: state.refreshing,
    enabled,
    isPulling: state.phase === 'pulling' || state.phase === 'ready',
    contentStyle,
    indicatorStyle,
    reset,
  };
}

export default usePullToRefresh;
