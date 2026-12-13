import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefCallback } from 'react';

/** initialFocus 支持元素、ref、容器内选择器或 lazy 函数。 */
export type FocusTrapInitialFocus =
  | HTMLElement
  | string
  | { current: HTMLElement | null }
  | (() => HTMLElement | null)
  | null
  | undefined;

export interface UseFocusTrapOptions<T extends HTMLElement = HTMLElement> {
  /** false 时暂停圈禁并恢复焦点;缺省 true(挂载即激活)。 */
  active?: boolean;
  /** 可传入已有容器 ref;也可以不传并把返回的 ref 挂到弹层容器。 */
  containerRef?: { current: T | null };
  /** 打开时优先聚焦目标;缺省聚焦容器内第一个可 Tab 到达元素。 */
  initialFocus?: FocusTrapInitialFocus;
  /** Esc 回调。只在 active 时触发。 */
  onClose?: (event: KeyboardEvent) => void;
  /** 关闭/卸载后恢复打开前焦点,默认 true。 */
  restoreFocus?: boolean;
  /** 激活时自动聚焦,默认 true。 */
  autoFocus?: boolean;
  /** Esc 是否调用 onClose,默认 true。 */
  closeOnEscape?: boolean;
  /** focus 时 preventScroll,默认 true,避免弹层跳动。 */
  preventScrollOnFocus?: boolean;
}

export interface UseFocusTrapResult<T extends HTMLElement = HTMLElement> {
  /** 未传 containerRef 时挂到弹层容器;传入时也可作为合并 ref 使用。 */
  ref: RefCallback<T>;
  /** 实际使用的容器 ref。 */
  containerRef: { current: T | null };
  /** 当前 hook 是否处于激活配置。 */
  active: boolean;
  /** 手动聚焦第一个可聚焦元素;无元素时退化聚焦容器,返回是否成功。 */
  focusFirst: () => boolean;
  /** 手动聚焦最后一个可聚焦元素;无元素时退化聚焦容器,返回是否成功。 */
  focusLast: () => boolean;
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'iframe',
  'summary',
  'object',
  'embed',
  'audio[controls]',
  'video[controls]',
  '[contenteditable]:not([contenteditable="false"])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

function computedStyleOf(element: Element): CSSStyleDeclaration | null {
  const view = element.ownerDocument?.defaultView;
  if (view && typeof view.getComputedStyle === 'function') {
    try {
      return view.getComputedStyle(element);
    } catch {
      return null;
    }
  }
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    try {
      return window.getComputedStyle(element);
    } catch {
      return null;
    }
  }
  return null;
}

function hasHiddenOrInertAncestor(element: Element): boolean {
  let current: Element | null = element;
  while (current) {
    if (current.hasAttribute('hidden') || current.hasAttribute('inert') || current.getAttribute('aria-hidden') === 'true') {
      return true;
    }
    const style = computedStyleOf(current);
    if (style && (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse')) {
      return true;
    }
    current = current.parentElement;
  }
  return false;
}

function tabIndexOf(element: HTMLElement): number {
  return typeof element.tabIndex === 'number' ? element.tabIndex : 0;
}

function isTabbable(element: HTMLElement): boolean {
  // jsdom 没有可靠布局,因此不按 offsetWidth/offsetHeight 过滤;但语义禁用/hidden type/inert 与 tabindex<0 必须排除。
  return (
    tabIndexOf(element) >= 0 &&
    !element.matches(':disabled') &&
    !(element.tagName === 'INPUT' && (element as HTMLInputElement).type === 'hidden') &&
    !hasHiddenOrInertAncestor(element) &&
    typeof element.focus === 'function'
  );
}

/** 按浏览器 Tab 顺序排列:正 tabindex 先升序,其余保持 DOM 顺序。 */
function orderedTabbables(elements: HTMLElement[]): HTMLElement[] {
  const positive = elements.filter((element) => tabIndexOf(element) > 0).sort((a, b) => tabIndexOf(a) - tabIndexOf(b));
  const documentOrder = elements.filter((element) => tabIndexOf(element) === 0);
  return [...positive, ...documentOrder];
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const descendants = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(isTabbable);
  const ordered = orderedTabbables(descendants);
  // container 自身显式 tabindex>=0 或本身是可聚焦控件时,它也在循环序列最前面。
  if ((container.matches(FOCUSABLE_SELECTOR) || tabIndexOf(container) >= 0) && isTabbable(container)) {
    return orderedTabbables([container, ...ordered]);
  }
  return ordered;
}

function asHTMLElement(value: Element | null): HTMLElement | null {
  if (!value) {
    return null;
  }
  if (typeof HTMLElement !== 'undefined' && value instanceof HTMLElement) {
    return value;
  }
  const candidate = value as HTMLElement;
  return typeof candidate.focus === 'function' && typeof candidate.tabIndex === 'number' ? candidate : null;
}

function focusElement(element: HTMLElement, preventScroll: boolean): void {
  try {
    element.focus({ preventScroll });
  } catch {
    try {
      element.focus();
    } catch {
      // 已 detached / 老旧 WebView 不支持 focus options,安全降级。
    }
  }
}

function didFocus(element: HTMLElement): boolean {
  return element.ownerDocument.activeElement === element;
}

function resolveInitialFocus(container: HTMLElement, initialFocus: FocusTrapInitialFocus): HTMLElement | null {
  if (!initialFocus) {
    return null;
  }
  let element: HTMLElement | null = null;
  if (typeof initialFocus === 'string') {
    element = container.querySelector<HTMLElement>(initialFocus);
  } else if (typeof initialFocus === 'function') {
    try {
      element = initialFocus();
    } catch {
      element = null;
    }
  } else if ('current' in initialFocus) {
    element = initialFocus.current;
  } else {
    element = initialFocus;
  }
  if (!element) {
    return null;
  }
  return element === container || container.contains(element) ? element : null;
}

/**
 * 通用弹层焦点圈禁 hook。
 *
 * - active 时记录当前焦点,自动聚焦 initialFocus/第一个可聚焦元素;
 * - Tab/Shift+Tab 在容器内循环;焦点意外落出容器时 focusin 会拉回;
 * - Esc 调 onClose;关闭或卸载后恢复打开前焦点;
 * - 容器不存在、没有可聚焦元素、jsdom/SSR 均安全降级;无元素时临时给容器补 tabindex=-1,关闭时恢复。
 */
export function useFocusTrap<T extends HTMLElement = HTMLElement>(options: UseFocusTrapOptions<T> = {}): UseFocusTrapResult<T> {
  const [element, setElement] = useState<T | null>(null);
  const optionsRef = useRef(options);
  const internalRef = useRef<T | null>(null);
  const externalRef = options.containerRef;
  const containerRef = externalRef ?? internalRef;
  const fallbackTabIndexRef = useRef<{ element: HTMLElement } | null>(null);

  // 不在 render 期间写 ref;被动效应里同步最新配置,且声明早于下方监听器 effect。
  useEffect(() => {
    optionsRef.current = options;
  });

  const ref = useCallback<RefCallback<T>>(
    (node) => {
      const previous = internalRef.current;
      internalRef.current = node;
      if (externalRef) {
        externalRef.current = node;
      }
      if (previous !== node) {
        setElement(node);
      }
    },
    [externalRef],
  );

  function restoreFallbackTabIndex(): void {
    const record = fallbackTabIndexRef.current;
    if (!record) {
      return;
    }
    // 仅当仍是我们写入的 -1 时移除;调用方后续主动写入的 tabindex 不被覆盖。
    if (record.element.getAttribute('tabindex') === '-1') {
      record.element.removeAttribute('tabindex');
    }
    fallbackTabIndexRef.current = null;
  }

  function ensureContainerFocusable(container: HTMLElement): void {
    if (container.hasAttribute('tabindex') || container.matches(FOCUSABLE_SELECTOR)) {
      return;
    }
    if (fallbackTabIndexRef.current?.element === container) {
      return;
    }
    restoreFallbackTabIndex();
    container.setAttribute('tabindex', '-1');
    fallbackTabIndexRef.current = { element: container };
  }

  const focusEdge = useCallback(
    (edge: 'first' | 'last'): boolean => {
      const container = externalRef?.current ?? internalRef.current;
      if (!container) {
        return false;
      }
      const focusables = getFocusableElements(container);
      const target = edge === 'first' ? focusables[0] : focusables[focusables.length - 1];
      const preventScroll = optionsRef.current.preventScrollOnFocus !== false;
      if (target) {
        focusElement(target, preventScroll);
        return didFocus(target);
      }
      if (typeof container.focus !== 'function') {
        return false;
      }
      ensureContainerFocusable(container);
      focusElement(container, preventScroll);
      return didFocus(container);
    },
    [externalRef],
  );

  const focusFirst = useCallback((): boolean => focusEdge('first'), [focusEdge]);
  const focusLast = useCallback((): boolean => focusEdge('last'), [focusEdge]);
  const active = options.active !== false;

  useEffect(() => {
    if (!active || typeof window === 'undefined' || typeof document === 'undefined') {
      return;
    }
    const container = externalRef?.current ?? element ?? internalRef.current;
    if (!container) {
      return;
    }
    const doc = container.ownerDocument ?? document;
    const preventScroll = optionsRef.current.preventScrollOnFocus !== false;

    const activeBeforeTrap = asHTMLElement(doc.activeElement);
    const previousFocus = activeBeforeTrap && !container.contains(activeBeforeTrap) && activeBeforeTrap !== container ? activeBeforeTrap : null;

    const initialTarget = resolveInitialFocus(container, optionsRef.current.initialFocus);
    if (optionsRef.current.autoFocus !== false) {
      if (initialTarget) {
        focusElement(initialTarget, preventScroll);
      } else {
        focusFirst();
      }
    }

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        if (optionsRef.current.closeOnEscape === false) {
          return;
        }
        event.preventDefault();
        optionsRef.current.onClose?.(event);
        return;
      }
      if (event.key !== 'Tab') {
        return;
      }

      const focusables = getFocusableElements(container);
      if (focusables.length === 0) {
        event.preventDefault();
        if (typeof container.focus === 'function') {
          ensureContainerFocusable(container);
          focusElement(container, optionsRef.current.preventScrollOnFocus !== false);
        }
        return;
      }

      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const current = doc.activeElement as HTMLElement | null;
      const currentIndex = current ? focusables.indexOf(current) : -1;

      // 焦点因程序化操作/鼠标点击落到容器外或不可循环元素上:拉回正确端点。
      if (!current || currentIndex < 0) {
        event.preventDefault();
        focusElement(event.shiftKey ? last : first, optionsRef.current.preventScrollOnFocus !== false);
        return;
      }
      if (event.shiftKey && current === first) {
        event.preventDefault();
        focusElement(last, optionsRef.current.preventScrollOnFocus !== false);
        return;
      }
      if (!event.shiftKey && current === last) {
        event.preventDefault();
        focusElement(first, optionsRef.current.preventScrollOnFocus !== false);
      }
    };

    const handleFocusIn = (event: FocusEvent): void => {
      const target = event.target as Node | null;
      if (target && (target === container || container.contains(target))) {
        return;
      }
      // 不用 initialFocus,避免用户每次点击外部都跳回指定输入;拉回第一个/容器即可。
      focusFirst();
    };

    doc.addEventListener('keydown', handleKeyDown, true);
    doc.addEventListener('focusin', handleFocusIn);

    return () => {
      doc.removeEventListener('keydown', handleKeyDown, true);
      doc.removeEventListener('focusin', handleFocusIn);
      restoreFallbackTabIndex();
      if (optionsRef.current.restoreFocus !== false && previousFocus && previousFocus.isConnected) {
        focusElement(previousFocus, optionsRef.current.preventScrollOnFocus !== false);
      }
    };
    // container 节点更换时 ref callback 会更新 element 触发重挂;回调/阈值类配置从 optionsRef 读最新值。
  }, [active, externalRef, focusFirst, element]);

  useEffect(() => {
    return () => restoreFallbackTabIndex();
  }, []);

  return {
    ref,
    containerRef,
    active,
    focusFirst,
    focusLast,
  };
}

export default useFocusTrap;
