import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';

/** 边缘侧滑返回的手势阶段。 */
export type EdgeSwipeBackPhase = 'idle' | 'pending' | 'dragging' | 'settling';

/** 单次侧滑结束信息;velocity 单位为 px/ms。 */
export interface EdgeSwipeBackEndInfo {
  deltaX: number;
  deltaY: number;
  duration: number;
  velocity: number;
}

/** 边缘侧滑实时状态,可直接驱动界面进度/阴影/箭头。 */
export interface EdgeSwipeBackState {
  phase: EdgeSwipeBackPhase;
  /** 跟手位移;只在 dragging 阶段大于 0,永不暴露负位移。 */
  deltaX: number;
  deltaY: number;
  /** deltaX / triggerDistance,钳制到 0..1。 */
  progress: number;
  /** 最近约 120ms 的横向速度,px/ms。 */
  velocity: number;
  /** 当前位移若此时松手,距离条件已满足(仍要求最终速度达标)。 */
  distanceReady: boolean;
  startedAt: number;
  duration: number;
}

export interface UseEdgeSwipeBackOptions {
  /** 手势确认后的返回回调;参数便于埋点/测试,可忽略。 */
  onBack?: (info: EdgeSwipeBackEndInfo) => void;
  /** 总开关;false 时移除全部手势监听并复位。默认 true。 */
  enabled?: boolean;
  /** 视口左缘热区宽度,默认 20px。 */
  edgeWidth?: number;
  /** 触发返回所需位移,默认 60px。 */
  triggerDistance?: number;
  /** 触发返回所需最低横向速度,默认 0.15px/ms(150px/s)。 */
  minVelocity?: number;
  /** 横向接管前的最小位移,默认 10px。 */
  activationSlop?: number;
  /** 横向需大于纵向的倍数才接管,默认 1.5。 */
  directionRatio?: number;
  /** 未触发时的回位动画时长;prefers-reduced-motion 下强制为 0。默认 180ms。 */
  settleDuration?: number;
  /**
   * 额外排除规则,返回 true 表示本次按下不进入侧滑检测。
   * 也可在 DOM 上放置 data-edge-swipe-ignore 命中内置排除。
   */
  shouldIgnore?: (target: EventTarget | null) => boolean;
  /** 每次状态变化回调;适合不需要 React 重新渲染的 imperative transform 同步。 */
  onProgress?: (state: EdgeSwipeBackState) => void;
}

export interface UseEdgeSwipeBackResult {
  state: EdgeSwipeBackState;
  phase: EdgeSwipeBackPhase;
  deltaX: number;
  deltaY: number;
  progress: number;
  velocity: number;
  distanceReady: boolean;
  /** 当前环境为 coarse pointer 且 enabled 未关闭。鼠标/桌面恒为 false。 */
  enabled: boolean;
  isPending: boolean;
  isDragging: boolean;
  /** 应用到被拖动视图上的内联样式;不写任何组件 CSS 类。 */
  style: CSSProperties;
  /** 中断当前手势并回位。 */
  reset: () => void;
}

const DEFAULT_EDGE_WIDTH = 20;
const DEFAULT_TRIGGER_DISTANCE = 60;
const DEFAULT_MIN_VELOCITY = 0.15;
const DEFAULT_ACTIVATION_SLOP = 10;
const DEFAULT_DIRECTION_RATIO = 1.5;
const DEFAULT_SETTLE_DURATION = 180;
const VELOCITY_WINDOW_MS = 120;
const DUPLICATE_START_MS = 100;
// 只吞掉拖动松手后紧接着合成的那个 click;窗口不宜过长,避免误吞用户下一次快速点按。
const CLICK_SUPPRESS_MS = 120;

interface EdgeGesture {
  source: 'pointer' | 'touch';
  pointerId: number | null;
  touchId: number | null;
  startX: number;
  startY: number;
  startTime: number;
  status: 'pending' | 'dragging';
  samples: { x: number; time: number }[];
}

function createIdleState(): EdgeSwipeBackState {
  return {
    phase: 'idle',
    deltaX: 0,
    deltaY: 0,
    progress: 0,
    velocity: 0,
    distanceReady: false,
    startedAt: 0,
    duration: 0,
  };
}

function positiveNumber(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function nonNegativeNumber(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function now(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function eventTime(event: Event): number {
  // timeStamp 在部分合成事件里合法地为 0;只要它是有限数字就使用,
  // 避免同一批事件因 0 与非 0 混用 performance.now() 而得到错误速度。
  return Number.isFinite(event.timeStamp) ? event.timeStamp : now();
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

function detectCoarsePointer(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  if (typeof window.matchMedia === 'function') {
    try {
      // pointer:coarse 是硬门槛;即使桌面有触摸屏,primary pointer 不是 coarse 也不启用。
      return window.matchMedia('(pointer: coarse)').matches;
    } catch {
      // 继续走触摸能力兜底。
    }
  }
  if (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0) {
    return true;
  }
  return 'ontouchstart' in window;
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

function isTypingOrEditingTarget(element: Element): boolean {
  if (element.closest('input, textarea, select, [role="textbox"]')) {
    return true;
  }
  const editable = element.closest('[contenteditable]');
  return Boolean(editable && editable.getAttribute('contenteditable') !== 'false');
}

function hasHorizontalScroller(element: Element): boolean {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return false;
  }
  const doc = element.ownerDocument;
  let current: Element | null = element;
  while (current && current !== doc.body && current !== doc.documentElement) {
    let overflowX = '';
    try {
      overflowX = window.getComputedStyle(current).overflowX;
    } catch {
      return false;
    }
    if ((overflowX === 'auto' || overflowX === 'scroll' || overflowX === 'overlay') && current.scrollWidth - current.clientWidth > 1) {
      return true;
    }
    current = current.parentElement;
  }
  return false;
}

function shouldIgnoreStart(target: EventTarget | null, custom?: (target: EventTarget | null) => boolean): boolean {
  if (custom?.(target)) {
    return true;
  }
  const element = elementFromTarget(target);
  if (!element) {
    return false;
  }
  if (element.closest('[data-edge-swipe-ignore]')) {
    return true;
  }
  // 输入/文本编辑与内部横向滚动条优先;侧滑只在确认横向意图后才 preventDefault,
  // 因此普通纵向聊天滚动不受影响。
  return isTypingOrEditingTarget(element) || hasHorizontalScroller(element);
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

function windowVelocity(samples: { x: number; time: number }[], endIndex: number): number {
  const end = samples[endIndex];
  let first = samples[0];
  for (let index = endIndex; index >= 0; index -= 1) {
    if (end.time - samples[index].time <= VELOCITY_WINDOW_MS) {
      first = samples[index];
    } else {
      break;
    }
  }
  const deltaTime = end.time - first.time;
  if (deltaTime > 0) {
    return (end.x - first.x) / deltaTime;
  }
  // 合成事件常共享同一个 timeStamp;用 1ms 兜底等价于“瞬时速度”,避免除零。
  return (end.x - samples[0].x) / Math.max(1, end.time - samples[0].time);
}

function velocityFromSamples(gesture: EdgeGesture, endX: number, endTime: number): number {
  const samples = gesture.samples;
  if (samples.length === 0) {
    return (endX - gesture.startX) / Math.max(1, endTime - gesture.startTime);
  }

  const lastIndex = samples.length - 1;
  const velocityAtEnd = windowVelocity(samples, lastIndex);
  if (samples.length < 2) {
    return velocityAtEnd;
  }

  const last = samples[lastIndex];
  const previousMove = samples[lastIndex - 1];
  // pointerup/touchend 常与最后一个 move 坐标完全相同。若直接把 end 当采样点,
  // “最后几像素无位移”会把刚刚的 flick 速度错误清零;这里按停顿时长衰减末次移动速度。
  if (last.x === previousMove.x && last.time > previousMove.time) {
    const pause = last.time - previousMove.time;
    const decay = Math.max(0, 1 - pause / VELOCITY_WINDOW_MS);
    return windowVelocity(samples, lastIndex - 1) * decay;
  }
  return velocityAtEnd;
}

/**
 * 视口左缘侧滑返回 hook。
 *
 * 关键契约:
 * - 只在 `(pointer: coarse)` 环境启用;mouse 永远不接管。
 * - 按下必须发生在 clientX <= edgeWidth(默认 20px)。
 * - 横向位移 >= activationSlop 且明显大于纵向(默认 1.5 倍)才接管;接管前不 preventDefault,
 *   因而不会挡住聊天流正常纵向滚动。
 * - 输入控件、contenteditable、可横向滚动的内部容器、`data-edge-swipe-ignore` 默认排除。
 * - 松手时位移和速度两个条件都满足才调用 onBack。
 */
export function useEdgeSwipeBack(options: UseEdgeSwipeBackOptions = {}): UseEdgeSwipeBackResult {
  const [state, setState] = useState<EdgeSwipeBackState>(createIdleState);
  // 永远以 false 作为首帧/SSR hydration 快照,避免服务端 false、客户端 true 造成水合不一致;
  // 下面的 effect 会在被动效应阶段立刻同步真实 pointer 环境。
  const [coarsePointer, setCoarsePointer] = useState<boolean>(false);

  const optionsRef = useRef(options);
  const mountedRef = useRef(true);
  const gestureRef = useRef<EdgeGesture | null>(null);
  const stateRef = useRef<EdgeSwipeBackState>(state);
  const settleTimerRef = useRef<number | undefined>(undefined);
  const suppressClickUntilRef = useRef(0);

  // 不在 render 期间写 ref(并发渲染可丢弃本次 render);被动效应里同步最新配置,
  // 该 effect 声明早于下方监听器 effect,因此事件回调读取前已完成更新。
  useEffect(() => {
    optionsRef.current = options;
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (settleTimerRef.current !== undefined) {
        window.clearTimeout(settleTimerRef.current);
        settleTimerRef.current = undefined;
      }
    };
  }, []);

  // matchMedia 监听 lazy 初始化之后的环境变化(折叠屏/桌面模式切换等)。
  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }
    const update = (): void => setCoarsePointer(detectCoarsePointer());
    update();

    let media: MediaQueryList | null = null;
    if (typeof window.matchMedia === 'function') {
      try {
        media = window.matchMedia('(pointer: coarse)');
      } catch {
        media = null;
      }
    }
    if (media) {
      if (typeof media.addEventListener === 'function') {
        media.addEventListener('change', update);
      } else if (typeof media.addListener === 'function') {
        media.addListener(update);
      }
    }
    window.addEventListener('orientationchange', update);
    return () => {
      if (media) {
        if (typeof media.removeEventListener === 'function') {
          media.removeEventListener('change', update);
        } else if (typeof media.removeListener === 'function') {
          media.removeListener(update);
        }
      }
      window.removeEventListener('orientationchange', update);
    };
  }, []);

  function clearSettleTimer(): void {
    if (settleTimerRef.current !== undefined) {
      window.clearTimeout(settleTimerRef.current);
      settleTimerRef.current = undefined;
    }
  }

  function emitState(next: EdgeSwipeBackState): void {
    stateRef.current = next;
    if (mountedRef.current) {
      setState(next);
      optionsRef.current.onProgress?.(next);
    }
  }

  function settleToIdle(): void {
    gestureRef.current = null;
    clearSettleTimer();
    if (stateRef.current.phase === 'idle') {
      return;
    }
    const requested = nonNegativeNumber(optionsRef.current.settleDuration, DEFAULT_SETTLE_DURATION);
    const duration = prefersReducedMotion() ? 0 : requested;
    if (duration === 0) {
      emitState(createIdleState());
      return;
    }
    emitState({ ...createIdleState(), phase: 'settling' });
    settleTimerRef.current = window.setTimeout(() => {
      settleTimerRef.current = undefined;
      emitState(createIdleState());
    }, duration);
  }

  function reset(): void {
    settleToIdle();
  }

  function appendSample(gesture: EdgeGesture, x: number, time: number): void {
    gesture.samples.push({ x, time });
    while (gesture.samples.length > 2 && time - gesture.samples[0].time > VELOCITY_WINDOW_MS) {
      gesture.samples.shift();
    }
    if (gesture.samples.length > 12) {
      gesture.samples.splice(0, gesture.samples.length - 12);
    }
  }

  function beginGesture(source: 'pointer' | 'touch', id: number, x: number, y: number, time: number, target: EventTarget | null): void {
    const opts = optionsRef.current;
    const edgeWidth = positiveNumber(opts.edgeWidth, DEFAULT_EDGE_WIDTH);
    if (x < 0 || x > edgeWidth || shouldIgnoreStart(target, opts.shouldIgnore)) {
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
        return; // 同一根手指同时产生 pointerdown/touchstart 时去重。
      }
      // 第二根手指/第二个指针加入:取消,避免多指缩放手势被误认为返回。
      settleToIdle();
      return;
    }

    const gesture: EdgeGesture = {
      source,
      pointerId: source === 'pointer' ? id : null,
      touchId: source === 'touch' ? id : null,
      startX: x,
      startY: y,
      startTime: time,
      status: 'pending',
      samples: [{ x, time }],
    };
    gestureRef.current = gesture;
    clearSettleTimer();
    emitState({
      ...createIdleState(),
      phase: 'pending',
      startedAt: time,
    });
  }

  function moveGesture(x: number, y: number, time: number, event: Event): void {
    const gesture = gestureRef.current;
    if (!gesture) {
      return;
    }
    const deltaXRaw = x - gesture.startX;
    const deltaYRaw = y - gesture.startY;
    const absX = Math.abs(deltaXRaw);
    const absY = Math.abs(deltaYRaw);
    const opts = optionsRef.current;
    const slop = nonNegativeNumber(opts.activationSlop, DEFAULT_ACTIVATION_SLOP);
    const ratio = positiveNumber(opts.directionRatio, DEFAULT_DIRECTION_RATIO);
    const triggerDistance = positiveNumber(opts.triggerDistance, DEFAULT_TRIGGER_DISTANCE);

    if (gesture.status === 'pending') {
      // 明确是纵向滚动或左滑后,本次手势彻底放行给浏览器/内部滚动容器。
      if ((absY > slop && absY * ratio >= absX) || deltaXRaw <= -slop) {
        gestureRef.current = null;
        if (stateRef.current.phase === 'pending') {
          emitState(createIdleState());
        }
        return;
      }
      if (deltaXRaw < slop || deltaXRaw <= absY * ratio) {
        return;
      }
      gesture.status = 'dragging';
    }

    // 已接管后才阻断默认滚动;未接管前浏览器仍按原生方向滚动。
    prevent(event);
    appendSample(gesture, x, time);
    const visibleDeltaX = Math.max(0, deltaXRaw);
    const velocity = velocityFromSamples(gesture, x, time);
    emitState({
      phase: 'dragging',
      deltaX: visibleDeltaX,
      deltaY: deltaYRaw,
      progress: Math.min(1, visibleDeltaX / triggerDistance),
      velocity,
      distanceReady: visibleDeltaX >= triggerDistance,
      startedAt: gesture.startTime,
      duration: Math.max(0, time - gesture.startTime),
    });
  }

  function endGesture(x: number, y: number, time: number): void {
    const gesture = gestureRef.current;
    if (!gesture) {
      return;
    }
    const wasDragging = gesture.status === 'dragging';
    const deltaXRaw = x - gesture.startX;
    const deltaYRaw = y - gesture.startY;
    appendSample(gesture, x, time);
    const velocity = velocityFromSamples(gesture, x, time);
    const duration = Math.max(0, time - gesture.startTime);
    const opts = optionsRef.current;
    const triggerDistance = positiveNumber(opts.triggerDistance, DEFAULT_TRIGGER_DISTANCE);
    const minVelocity = nonNegativeNumber(opts.minVelocity, DEFAULT_MIN_VELOCITY);
    const deltaX = Math.max(0, deltaXRaw);
    const shouldTrigger = wasDragging && deltaX >= triggerDistance && velocity >= minVelocity;

    gestureRef.current = null;
    if (wasDragging) {
      suppressClickUntilRef.current = now() + CLICK_SUPPRESS_MS;
    }
    settleToIdle();
    if (shouldTrigger) {
      opts.onBack?.({ deltaX, deltaY: deltaYRaw, duration, velocity });
    }
  }

  function cancelGesture(): void {
    if (!gestureRef.current) {
      return;
    }
    settleToIdle();
  }

  const enabled = coarsePointer && options.enabled !== false;

  // enabled 关闭或环境切到非 coarse 时,清掉可能残留的拖动视觉状态。
  useEffect(() => {
    if (!enabled) {
      gestureRef.current = null;
      clearSettleTimer();
      if (stateRef.current.phase !== 'idle') {
        emitState(createIdleState());
      }
    }
    // emitState/clearSettleTimer 都只操作 ref 与 setState,不需要随渲染重建监听。
    // eslint 不是本项目工具链的一部分,这里显式保持依赖最小化。
  }, [enabled]);

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') {
      return;
    }

    const onPointerDown = (event: PointerEvent): void => {
      if (event.pointerType === 'mouse' || (typeof event.button === 'number' && event.button !== 0)) {
        return;
      }
      beginGesture('pointer', event.pointerId, event.clientX, event.clientY, eventTime(event), event.target);
    };
    const onPointerMove = (event: PointerEvent): void => {
      const gesture = gestureRef.current;
      if (!gesture || gesture.source !== 'pointer' || gesture.pointerId !== event.pointerId) {
        return;
      }
      moveGesture(event.clientX, event.clientY, eventTime(event), event);
    };
    const onPointerUp = (event: PointerEvent): void => {
      const gesture = gestureRef.current;
      if (!gesture || gesture.source !== 'pointer' || gesture.pointerId !== event.pointerId) {
        return;
      }
      endGesture(event.clientX, event.clientY, eventTime(event));
    };
    const onPointerCancel = (event: PointerEvent): void => {
      const gesture = gestureRef.current;
      if (gesture?.source === 'pointer' && gesture.pointerId === event.pointerId) {
        cancelGesture();
      }
    };

    const onTouchStart = (event: TouchEvent): void => {
      if (touchCount(event.touches) !== 1) {
        if (gestureRef.current) {
          cancelGesture();
        }
        return;
      }
      const touch = touchAt(event.changedTouches, 0) ?? touchAt(event.touches, 0);
      if (!touch) {
        return;
      }
      beginGesture('touch', touch.identifier, touch.clientX, touch.clientY, eventTime(event), event.target);
    };
    const onTouchMove = (event: TouchEvent): void => {
      const gesture = gestureRef.current;
      if (!gesture) {
        return;
      }
      // 真机通常 pointer 与 touch 事件并存;即便 gesture 由 pointer 建立,
      // dragging 后也必须在 touchmove 上 preventDefault 才能真正阻止浏览器滚动接管。
      if (gesture.source !== 'touch') {
        if (gesture.status === 'dragging') {
          prevent(event);
        }
        return;
      }
      if (touchCount(event.touches) !== 1) {
        cancelGesture();
        return;
      }
      const touch = gesture.touchId === null ? null : findTouch(event.touches, gesture.touchId);
      if (!touch) {
        return;
      }
      moveGesture(touch.clientX, touch.clientY, eventTime(event), event);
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
      endGesture(touch.clientX, touch.clientY, eventTime(event));
    };
    const onTouchCancel = (): void => cancelGesture();
    const onBlur = (): void => cancelGesture();
    const onClick = (event: MouseEvent): void => {
      if (now() <= suppressClickUntilRef.current) {
        suppressClickUntilRef.current = 0;
        prevent(event);
        event.stopPropagation();
      }
    };

    window.addEventListener('pointerdown', onPointerDown, { passive: true });
    window.addEventListener('pointermove', onPointerMove, { passive: false });
    window.addEventListener('pointerup', onPointerUp, { passive: true });
    window.addEventListener('pointercancel', onPointerCancel, { passive: true });
    window.addEventListener('touchstart', onTouchStart, { passive: true });
    window.addEventListener('touchmove', onTouchMove, { passive: false });
    window.addEventListener('touchend', onTouchEnd, { passive: true });
    window.addEventListener('touchcancel', onTouchCancel, { passive: true });
    window.addEventListener('blur', onBlur);
    window.addEventListener('click', onClick, true);

    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('touchstart', onTouchStart);
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('touchend', onTouchEnd);
      window.removeEventListener('touchcancel', onTouchCancel);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('click', onClick, true);
    };
  }, [enabled]);

  const style = useMemo<CSSProperties>(() => {
    if (state.phase === 'idle') {
      return {};
    }
    const settleDuration = nonNegativeNumber(options.settleDuration, DEFAULT_SETTLE_DURATION);
    const transition = state.phase === 'settling' && !prefersReducedMotion() ? `transform ${settleDuration}ms ease-out` : undefined;
    return {
      transform: `translate3d(${state.phase === 'dragging' ? state.deltaX : 0}px, 0, 0)`,
      transition,
      willChange: state.phase === 'dragging' ? 'transform' : undefined,
    };
  }, [options.settleDuration, state.deltaX, state.phase]);

  return {
    state,
    phase: state.phase,
    deltaX: state.deltaX,
    deltaY: state.deltaY,
    progress: state.progress,
    velocity: state.velocity,
    distanceReady: state.distanceReady,
    enabled,
    isPending: state.phase === 'pending',
    isDragging: state.phase === 'dragging',
    style,
    reset,
  };
}

export default useEdgeSwipeBack;
