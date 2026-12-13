import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import './ImageLightbox.css';

/**
 * 全屏图片灯箱(受控组件,SA-18)。
 *
 * 受控契约(供 SA-20/SA-26 直接接线):
 *  - open:boolean          受控开合;父级在 onClose 后必须把 open 置回 false
 *  - onClose:() => void    关闭请求(Esc / 遮罩点按 / 下滑手势 / 关闭按钮都会触发)
 *  - src:string            图片地址(blob: / data: / https: 皆可)
 *  - alt?:string           图片无障碍描述,缺省「消息图片」
 *
 * 交互(镜像规格):
 *  - 双击/双触点按图片:在 适配(1x) ↔ 放大(2.5x) 间切换,放大锚定到点按位置;
 *  - 放大后单指拖拽平移,位移钳制在图片可视范围内;
 *  - 未放大时下滑超过阈值/速度即关闭,未达标回弹;
 *  - 点按遮罩(图片外空白)关闭;Esc 关闭;右上 44px 关闭按钮关闭;
 *  - 焦点圈禁 + 关闭后焦点还原(useFocusTrap),body/html 滚动引用计数锁定;
 *  - 打开/关闭 180ms 淡入淡出,prefers-reduced-motion 下去除动画并即刻卸载。
 *
 * 资源生命周期:组件只是 <img> 的消费方,不 createObjectURL 也不 revoke
 * 任何传入 src;卸载只清理自建的 listener/timer/pointer capture。
 * 已知限制:不支持双指捏合缩放与多图左右翻页(超出本期规格)。
 */

export interface ImageLightboxProps {
  /** 受控开合;false 时播放退出动画后卸载。 */
  open: boolean;
  /** 关闭请求回调:Esc / 遮罩点按 / 下滑手势 / 关闭按钮统一走这里。 */
  onClose: (reason?: ImageLightboxCloseReason) => void;
  /** 图片地址;组件不会 revoke 传入的 blob: URL。 */
  src: string;
  /** 无障碍描述,同时作为 dialog 的 aria-label 依据。 */
  alt?: string;
}

/** 关闭原因,方便父级埋点/差异化处理;可忽略。 */
export type ImageLightboxCloseReason = 'escape' | 'backdrop' | 'swipe' | 'button';

/* ── 规格常量 ── */
const ZOOM_SCALE = 2.5;
const TAP_SLOP_PX = 10;
const TAP_MAX_DURATION_MS = 500;
const DOUBLE_TAP_MS = 320;
const DOUBLE_TAP_DIST_PX = 36;
const GESTURE_DECIDE_SLOP_PX = 8;
const SWIPE_CLOSE_DISTANCE_PX = 110;
const SWIPE_CLOSE_VELOCITY = 0.55; // px/ms
const SWIPE_BACKDROP_FADE_PX = 320;
const SWIPE_BACKDROP_MIN_OPACITY = 0.25;
const EXIT_ANIMATION_MS = 180;
const SMOOTH_CLASS_MS = 200;
const VELOCITY_WINDOW_MS = 120;

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function now(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/* ═══ body/html 滚动锁:模块级引用计数,嵌套/多个灯箱实例安全 ═══ */
let scrollLockCount = 0;
let savedBodyOverflow = '';
let savedBodyPaddingRight = '';
let savedHtmlOverflow = '';

function lockBodyScroll(): void {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return;
  }
  scrollLockCount += 1;
  if (scrollLockCount > 1) {
    return;
  }
  const body = document.body;
  const html = document.documentElement;
  if (!body || !html) {
    return;
  }
  savedBodyOverflow = body.style.overflow;
  savedBodyPaddingRight = body.style.paddingRight;
  savedHtmlOverflow = html.style.overflow;
  // 桌面经典滚动条消失会造成横向抖动,用 padding-right 补偿;移动端覆盖式滚动条宽度为 0 自动跳过
  const scrollbarWidth = window.innerWidth - html.clientWidth;
  if (scrollbarWidth > 0) {
    const currentPadding = Number.parseFloat(window.getComputedStyle(body).paddingRight) || 0;
    body.style.paddingRight = `${currentPadding + scrollbarWidth}px`;
  }
  body.style.overflow = 'hidden';
  html.style.overflow = 'hidden';
}

function unlockBodyScroll(): void {
  if (scrollLockCount <= 0) {
    scrollLockCount = 0;
    return;
  }
  scrollLockCount -= 1;
  if (scrollLockCount > 0 || typeof document === 'undefined') {
    return;
  }
  const body = document.body;
  const html = document.documentElement;
  if (!body || !html) {
    return;
  }
  body.style.overflow = savedBodyOverflow;
  body.style.paddingRight = savedBodyPaddingRight;
  html.style.overflow = savedHtmlOverflow;
}

interface TransformState {
  scale: number;
  tx: number;
  ty: number;
}

interface GestureState {
  pointerId: number;
  startX: number;
  startY: number;
  startTime: number;
  mode: 'undecided' | 'pan' | 'swipe' | 'noop';
  baseTx: number;
  baseTy: number;
  moved: number;
  samples: { y: number; t: number }[];
}

const CLOSE_ICON = (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M18 6 6 18" />
    <path d="m6 6 12 12" />
  </svg>
);

const BROKEN_ICON = (
  <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="lb-error-icon">
    <rect width="18" height="18" x="3" y="3" rx="2" ry="2" />
    <circle cx="9" cy="9" r="2" />
    <path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21" />
    <path d="m2 2 20 20" />
  </svg>
);

export function ImageLightbox({ open, onClose, src, alt }: ImageLightboxProps) {
  const [closing, setClosing] = useState(false);
  const [zoomed, setZoomed] = useState(false);
  const [imgError, setImgError] = useState(false);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const transformRef = useRef<TransformState>({ scale: 1, tx: 0, ty: 0 });
  const baseSizeRef = useRef({ w: 0, h: 0 });
  const gestureRef = useRef<GestureState | null>(null);
  const lastTapRef = useRef<{ time: number; x: number; y: number } | null>(null);
  const smoothTimerRef = useRef<number | undefined>(undefined);
  // 退出动画期间冻结内容:父级收到 onClose 后可能立刻清空 src,淡出过程不能闪空
  const frozenContentRef = useRef<{ src: string; alt: string }>({ src: '', alt: '' });
  const onCloseRef = useRef(onClose);
  const altText = alt || '消息图片';

  const visible = open || closing;

  /* 回调最新化:手势/键盘监听只挂一次或挂在稳定 effect 内,始终调最新 onClose */
  useEffect(() => {
    onCloseRef.current = onClose;
  });

  /* 打开期间冻结最新内容,供 closing 阶段回放 */
  useEffect(() => {
    if (open && src) {
      frozenContentRef.current = { src, alt: altText };
    }
  }, [open, src, altText]);

  /* open true→false 沿:渲染期同步派生 closing(React 认可的 adjust-state-during-render
   * 模式,守卫条件保证不循环),保证退出动画首帧不闪空;closing 期间 180ms
   * (reduced-motion 0ms)后彻底卸载,重新打开立即取消退出态并清在途计时器 */
  const [prevOpen, setPrevOpen] = useState(open);
  if (open !== prevOpen) {
    setPrevOpen(open);
    setClosing(!open);
  }

  useEffect(() => {
    if (!closing) {
      return;
    }
    const delay = prefersReducedMotion() ? 0 : EXIT_ANIMATION_MS;
    const timer = window.setTimeout(() => setClosing(false), delay);
    return () => window.clearTimeout(timer);
  }, [closing]);

  /* body 滚动锁:visible 期间持有,引用计数保证嵌套安全 */
  useEffect(() => {
    if (!visible) {
      return;
    }
    lockBodyScroll();
    return () => unlockBodyScroll();
  }, [visible]);

  /* src 变化时清掉加载失败态,重新走 load/error 流程 */
  useEffect(() => {
    setImgError(false);
  }, [src]);

  const requestClose = useCallback((reason: ImageLightboxCloseReason) => {
    onCloseRef.current(reason);
  }, []);

  /* ── transform 直写 DOM(拖拽 120Hz 跟手不走 React 渲染) ── */

  const restoreBackdrop = useCallback((): void => {
    const backdrop = backdropRef.current;
    if (backdrop) {
      backdrop.style.opacity = '';
    }
  }, []);

  const applyTransform = useCallback((scale: number, tx: number, ty: number, smooth: boolean): void => {
    transformRef.current = { scale, tx, ty };
    const img = imgRef.current;
    if (!img) {
      setZoomed(scale > 1.001);
      return;
    }
    if (smoothTimerRef.current !== undefined) {
      window.clearTimeout(smoothTimerRef.current);
      smoothTimerRef.current = undefined;
    }
    if (smooth) {
      img.classList.add('lb-smooth');
      smoothTimerRef.current = window.setTimeout(() => {
        smoothTimerRef.current = undefined;
        imgRef.current?.classList.remove('lb-smooth');
      }, SMOOTH_CLASS_MS);
    } else {
      img.classList.remove('lb-smooth');
    }
    img.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${scale})`;
    setZoomed(scale > 1.001);
  }, []);

  const resetTransform = useCallback((): void => {
    transformRef.current = { scale: 1, tx: 0, ty: 0 };
    gestureRef.current = null;
    lastTapRef.current = null;
    const img = imgRef.current;
    if (img) {
      if (smoothTimerRef.current !== undefined) {
        window.clearTimeout(smoothTimerRef.current);
        smoothTimerRef.current = undefined;
      }
      img.classList.remove('lb-smooth');
      img.style.transform = '';
    }
    restoreBackdrop();
    setZoomed(false);
  }, [restoreBackdrop]);

  const measureBase = useCallback((): void => {
    const img = imgRef.current;
    if (!img) {
      return;
    }
    // clientWidth/Height 是布局尺寸,不受 transform 影响,天然等于 max-* 约束下的适配尺寸
    baseSizeRef.current = { w: img.clientWidth, h: img.clientHeight };
  }, []);

  const clampTranslation = useCallback((scale: number, tx: number, ty: number): { tx: number; ty: number } => {
    const stage = stageRef.current;
    const base = baseSizeRef.current;
    if (!stage || base.w <= 0 || base.h <= 0) {
      return { tx, ty };
    }
    const maxX = Math.max(0, (base.w * scale - stage.clientWidth) / 2);
    const maxY = Math.max(0, (base.h * scale - stage.clientHeight) / 2);
    return { tx: clamp(tx, -maxX, maxX), ty: clamp(ty, -maxY, maxY) };
  }, []);

  /* 打开/换图:回到适配态。退出动画期间不重置,画面保持关闭前一刻的位移/缩放 */
  useLayoutEffect(() => {
    if (!open) {
      return;
    }
    resetTransform();
    measureBase();
  }, [open, src, resetTransform, measureBase]);

  /* 视口尺寸变化(旋转/分屏):重新测量并钳制;未放大直接回中 */
  useEffect(() => {
    if (!visible) {
      return;
    }
    const handleResize = (): void => {
      measureBase();
      const t = transformRef.current;
      if (t.scale <= 1.001) {
        applyTransform(1, 0, 0, false);
        return;
      }
      const clamped = clampTranslation(t.scale, t.tx, t.ty);
      applyTransform(t.scale, clamped.tx, clamped.ty, false);
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, [visible, measureBase, applyTransform, clampTranslation]);

  /* 卸载兜底:清平滑计时器(其余 listener 均挂在各自 effect 内随卸载清理) */
  useEffect(() => {
    return () => {
      if (smoothTimerRef.current !== undefined) {
        window.clearTimeout(smoothTimerRef.current);
      }
    };
  }, []);

  /* ── 双击缩放:锚定点按位置放大 / 已放大则还原 ── */

  const toggleZoom = useCallback(
    (clientX: number, clientY: number): void => {
      const stage = stageRef.current;
      if (!stage) {
        return;
      }
      const t = transformRef.current;
      if (t.scale > 1.001) {
        applyTransform(1, 0, 0, true);
        return;
      }
      measureBase();
      const rect = stage.getBoundingClientRect();
      const px = clientX - (rect.left + rect.width / 2);
      const py = clientY - (rect.top + rect.height / 2);
      // 点按位置对应的图片坐标(相对图片中心,未缩放坐标系);锚定该点求新平移
      const ipx = (px - t.tx) / t.scale;
      const ipy = (py - t.ty) / t.scale;
      const rawTx = px - ipx * ZOOM_SCALE;
      const rawTy = py - ipy * ZOOM_SCALE;
      const clamped = clampTranslation(ZOOM_SCALE, rawTx, rawTy);
      applyTransform(ZOOM_SCALE, clamped.tx, clamped.ty, true);
    },
    [applyTransform, clampTranslation, measureBase],
  );

  /* ── 手势:单指 pan(放大态)/ 下滑关闭(适配态)/ 点按与双点 ── */

  const endSwipeBack = useCallback((): void => {
    applyTransform(1, 0, 0, true);
    restoreBackdrop();
  }, [applyTransform, restoreBackdrop]);

  const hitTestImage = useCallback((x: number, y: number): boolean => {
    const img = imgRef.current;
    if (!img) {
      return false;
    }
    // getBoundingClientRect 含 transform,即用户实际看到的图片区域
    const rect = img.getBoundingClientRect();
    return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
  }, []);

  const handleTap = useCallback(
    (x: number, y: number): void => {
      const nowMs = now();
      if (hitTestImage(x, y)) {
        const last = lastTapRef.current;
        const isDouble =
          last !== null && nowMs - last.time < DOUBLE_TAP_MS && Math.hypot(x - last.x, y - last.y) < DOUBLE_TAP_DIST_PX;
        if (isDouble) {
          lastTapRef.current = null;
          toggleZoom(x, y);
        } else {
          lastTapRef.current = { time: nowMs, x, y };
        }
        return;
      }
      // 图片外的空白/遮罩区:单击即关(规格:点按遮罩关闭,不做双击等待)
      lastTapRef.current = null;
      requestClose('backdrop');
    },
    [hitTestImage, toggleZoom, requestClose],
  );

  const handlePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>): void => {
    if (!event.isPrimary || gestureRef.current) {
      return;
    }
    // 关闭按钮(以及未来可能的控件)不参与手势,交给自身 click
    if (event.target instanceof Element && event.target.closest('button')) {
      return;
    }
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // 宿主不支持捕获时退回普通冒泡监听,全屏舞台下误差不影响可用性
    }
    gestureRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startTime: now(),
      mode: 'undecided',
      baseTx: transformRef.current.tx,
      baseTy: transformRef.current.ty,
      moved: 0,
      samples: [],
    };
    // 拖拽跟手必须即时,摘掉平滑过渡
    imgRef.current?.classList.remove('lb-smooth');
  }, []);

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>): void => {
      const gesture = gestureRef.current;
      if (!gesture || event.pointerId !== gesture.pointerId) {
        return;
      }
      const dx = event.clientX - gesture.startX;
      const dy = event.clientY - gesture.startY;
      const adx = Math.abs(dx);
      const ady = Math.abs(dy);
      gesture.moved = Math.max(gesture.moved, Math.hypot(dx, dy));
      const scale = transformRef.current.scale;

      if (gesture.mode === 'undecided') {
        if (Math.max(adx, ady) < GESTURE_DECIDE_SLOP_PX) {
          return;
        }
        if (scale > 1.001) {
          gesture.mode = 'pan';
        } else if (dy > 0 && ady > adx * 1.1) {
          gesture.mode = 'swipe';
        } else {
          gesture.mode = 'noop';
        }
      }

      if (gesture.mode === 'pan') {
        const clamped = clampTranslation(scale, gesture.baseTx + dx, gesture.baseTy + dy);
        applyTransform(scale, clamped.tx, clamped.ty, false);
        return;
      }
      if (gesture.mode === 'swipe') {
        const offset = Math.max(0, dy);
        applyTransform(1, 0, offset, false);
        const backdrop = backdropRef.current;
        if (backdrop) {
          backdrop.style.opacity = String(Math.max(SWIPE_BACKDROP_MIN_OPACITY, 1 - offset / SWIPE_BACKDROP_FADE_PX));
        }
        const t = now();
        gesture.samples.push({ y: event.clientY, t });
        while (gesture.samples.length > 0 && t - gesture.samples[0].t > VELOCITY_WINDOW_MS) {
          gesture.samples.shift();
        }
      }
    },
    [applyTransform, clampTranslation],
  );

  const finishGesture = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean): void => {
      const gesture = gestureRef.current;
      if (!gesture || event.pointerId !== gesture.pointerId) {
        return;
      }
      gestureRef.current = null;
      try {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      } catch {
        // 捕获已释放,忽略
      }

      const dy = event.clientY - gesture.startY;

      if (gesture.mode === 'swipe') {
        let velocity = 0;
        if (gesture.samples.length >= 2) {
          const first = gesture.samples[0];
          const last = gesture.samples[gesture.samples.length - 1];
          const dt = last.t - first.t;
          if (dt > 0) {
            velocity = (last.y - first.y) / dt;
          }
        }
        if (!cancelled && (dy > SWIPE_CLOSE_DISTANCE_PX || velocity > SWIPE_CLOSE_VELOCITY)) {
          requestClose('swipe');
          return;
        }
        endSwipeBack();
        return;
      }

      if (cancelled || gesture.mode === 'pan') {
        return;
      }

      // 点按判定:位移小且时长内的 tap → 单/双击分发
      if (gesture.moved <= TAP_SLOP_PX && now() - gesture.startTime < TAP_MAX_DURATION_MS) {
        handleTap(event.clientX, event.clientY);
      }
    },
    [endSwipeBack, handleTap, requestClose],
  );

  const handlePointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>): void => finishGesture(event, false),
    [finishGesture],
  );

  const handlePointerCancel = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>): void => finishGesture(event, true),
    [finishGesture],
  );

  /* ── 焦点圈禁:Esc 关闭 / 打开聚焦关闭钮 / 关闭还原焦点 ── */
  const trap = useFocusTrap<HTMLDivElement>({
    active: visible,
    initialFocus: '.lb-close',
    onClose: () => requestClose('escape'),
  });

  const handleImgLoad = useCallback((): void => {
    setImgError(false);
    measureBase();
    // 图片真实尺寸到位后重钳制,避免加载前按 0 尺寸计算的位移越界
    const t = transformRef.current;
    if (t.scale > 1.001) {
      const clamped = clampTranslation(t.scale, t.tx, t.ty);
      applyTransform(t.scale, clamped.tx, clamped.ty, false);
    }
  }, [measureBase, clampTranslation, applyTransform]);

  const handleImgError = useCallback((): void => {
    setImgError(true);
  }, []);

  if (!visible) {
    return null;
  }

  const isClosing = !open && closing;
  const displaySrc = isClosing ? frozenContentRef.current.src || src : src;
  const displayAlt = isClosing ? frozenContentRef.current.alt || altText : altText;
  const rootClass = isClosing ? 'image-lightbox lb-closing' : 'image-lightbox';
  const imgClass = zoomed ? 'lb-img lb-zoomed' : 'lb-img';
  const showError = imgError || !displaySrc;

  return createPortal(
    <div className={rootClass} role="dialog" aria-modal="true" aria-label={`查看图片:${displayAlt}`} ref={trap.ref}>
      <div className="lb-backdrop" ref={backdropRef} aria-hidden="true" />
      <div
        className="lb-stage"
        ref={stageRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
      >
        {showError ? (
          <div className="lb-error" role="status">
            {BROKEN_ICON}
            <span>图片加载失败</span>
          </div>
        ) : (
          <img
            ref={imgRef}
            className={imgClass}
            src={displaySrc}
            alt={displayAlt}
            draggable={false}
            onLoad={handleImgLoad}
            onError={handleImgError}
          />
        )}
        <button type="button" className="lb-close" aria-label="关闭图片预览" onClick={() => requestClose('button')}>
          {CLOSE_ICON}
        </button>
        <div className="lb-hint" aria-hidden="true">
          {zoomed ? '双击还原 · 拖拽查看' : '双击放大 · 下滑或点按空白关闭'}
        </div>
      </div>
    </div>,
    document.body,
  );
}

export default ImageLightbox;
