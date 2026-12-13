import { useSyncExternalStore } from 'react';

/** visualViewport 或 layout viewport 的标准化指标,单位均为 CSS px。 */
export interface VisualViewportMetrics {
  width: number;
  height: number;
  offsetTop: number;
  offsetLeft: number;
  scale: number;
  /**
   * 软键盘/底部分屏占用的估算高度:
   * window.innerHeight - visualViewport.height - visualViewport.offsetTop,负值钳到 0 并取整。
   * 无 visualViewport 的旧环境无法可靠区分“窗口变小”与“键盘升起”,保守返回 0。
   */
  keyboardOffset: number;
  /** keyboardOffset > 0 的便捷布尔值。 */
  isKeyboardVisible: boolean;
  /** 当前环境是否提供 window.visualViewport。 */
  supported: boolean;
}

const SSR_METRICS: VisualViewportMetrics = {
  width: 0,
  height: 0,
  offsetTop: 0,
  offsetLeft: 0,
  scale: 1,
  keyboardOffset: 0,
  isKeyboardVisible: false,
  supported: false,
};

function readMetrics(): VisualViewportMetrics {
  if (typeof window === 'undefined') {
    return SSR_METRICS;
  }

  const viewport = window.visualViewport;
  const supported = Boolean(viewport);
  const layoutWidth = Number.isFinite(window.innerWidth) ? window.innerWidth : 0;
  const layoutHeight = Number.isFinite(window.innerHeight) ? window.innerHeight : 0;
  const width = viewport?.width ?? layoutWidth;
  const height = viewport?.height ?? layoutHeight;
  const offsetTop = viewport?.offsetTop ?? 0;
  const offsetLeft = viewport?.offsetLeft ?? 0;
  const scale = viewport?.scale ?? 1;
  const occupied = viewport ? layoutHeight - height - offsetTop : 0;
  const keyboardOffset = Math.max(0, Math.round(occupied));

  return {
    width,
    height,
    offsetTop,
    offsetLeft,
    scale,
    keyboardOffset,
    isKeyboardVisible: keyboardOffset > 0,
    supported,
  };
}

function sameMetrics(a: VisualViewportMetrics, b: VisualViewportMetrics): boolean {
  return (
    a.width === b.width &&
    a.height === b.height &&
    a.offsetTop === b.offsetTop &&
    a.offsetLeft === b.offsetLeft &&
    a.scale === b.scale &&
    a.keyboardOffset === b.keyboardOffset &&
    a.isKeyboardVisible === b.isKeyboardVisible &&
    a.supported === b.supported
  );
}

// useSyncExternalStore 要求 snapshot 引用在值未变时保持稳定;这里是模块级缓存。
let cachedMetrics: VisualViewportMetrics | null = null;

function getSnapshot(): VisualViewportMetrics {
  const next = readMetrics();
  if (!cachedMetrics || !sameMetrics(cachedMetrics, next)) {
    cachedMetrics = next;
  }
  return cachedMetrics;
}

function getServerSnapshot(): VisualViewportMetrics {
  return SSR_METRICS;
}

function subscribe(callback: () => void): () => void {
  if (typeof window === 'undefined') {
    return () => undefined;
  }

  const viewport = window.visualViewport;
  const viewportListened = Boolean(viewport && typeof viewport.addEventListener === 'function');
  if (viewportListened && viewport) {
    viewport.addEventListener('resize', callback);
    viewport.addEventListener('scroll', callback);
  }
  window.addEventListener('resize', callback);
  window.addEventListener('orientationchange', callback);

  return () => {
    if (viewportListened && viewport && typeof viewport.removeEventListener === 'function') {
      viewport.removeEventListener('resize', callback);
      viewport.removeEventListener('scroll', callback);
    }
    window.removeEventListener('resize', callback);
    window.removeEventListener('orientationchange', callback);
  };
}

/**
 * 跨 iOS Safari / Android Chrome 的视口监听 hook。
 *
 * - 有 visualViewport:同时监听其 resize + scroll(iOS 键盘/地址栏常只触发其中一个),
 *   另监听 window resize/orientationchange 作为兼容兜底。
 * - 无 visualViewport:回退 height=window.innerHeight、offsetTop=0、keyboardOffset=0,
 *   仍监听 window resize,保证 SSR/jsdom/旧 WebView 不崩。
 * - useSyncExternalStore 提供稳定 snapshot 与正确 SSR hydration 语义;cleanup 完整移除监听。
 */
export function useVisualViewport(): VisualViewportMetrics {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

export default useVisualViewport;
