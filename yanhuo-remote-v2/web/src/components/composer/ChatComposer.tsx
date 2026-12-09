import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type {
  ChangeEvent as ReactChangeEvent,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  ReactNode,
} from 'react';
import type { ConfigOption } from '../../lib/viewModels';
import { clearDraft, loadDraft, saveDraft } from '../../lib/storage';
import './composer.css';

export interface ChatComposerProps {
  sessionId: string;
  busy: boolean;
  offline: boolean;
  modeId: string | null;
  modes: { id: string; label: string }[];
  configOptions: ConfigOption[];
  onSend: (text: string) => void;
  onStop: () => void;
  onSetMode: (modeId: string) => void;
  onSetConfig: (optionId: string, valueId: string) => void;
  onNotify?: (message: string) => void;
}

/* ── 规格常量(补丁 03)── */
const TA_MIN = 36; // 1 行 = 行高 22 + 上下 padding 14
const TA_MAX = 234; // 10 行 × 22 + 14,超出内部滚动
const DRAFT_DEBOUNCE_MS = 350; // 草稿防抖
const HOLD_MS = 500; // 长按停止:armed 阈值
const PULSE_REMOVE_MS = 80; // 发送脉冲类的移除延迟(动画本身 60ms)
const QS_POP_WIDTH = 216; // 配置值弹层固定宽(钳位计算与 CSS 保持一致)

/* ── 内联 SVG 图标(线性、stroke=currentColor;路径镜像 demo §7 图标表与补丁 03)── */

function Icon({ size, children }: { size: number; children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

const ICON_IMAGE = (
  <>
    <rect width="18" height="18" x="3" y="3" rx="2" ry="2" />
    <circle cx="9" cy="9" r="2" />
    <path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21" />
  </>
);

const ICON_UP = (
  <>
    <path d="m5 12 7-7 7 7" />
    <path d="M12 19V5" />
  </>
);

const ICON_STOP = <rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none" />;

const ICON_CHECK = <path d="M20 6 9 17l-5-5" />;

const ICON_X = (
  <>
    <path d="M18 6 6 18" />
    <path d="m6 6 12 12" />
  </>
);

const ICON_CAMERA = (
  <>
    <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
    <circle cx="12" cy="13" r="4" />
  </>
);

const ICON_ALBUM = (
  <>
    <path d="M8 3h11a2 2 0 0 1 2 2v11" />
    <rect x="3" y="6" width="16" height="15" rx="2" />
    <circle cx="8.5" cy="11.5" r="1.5" />
    <path d="m19 16-3.4-3.4a2 2 0 0 0-2.8 0L6 19" />
  </>
);

/** 配置值弹层状态(option + 视口测量出的落点) */
interface ConfigPopState {
  option: ConfigOption;
  left: number;
  bottom: number;
}

export function ChatComposer(props: ChatComposerProps) {
  const {
    sessionId,
    busy,
    offline,
    modeId,
    modes,
    configOptions,
    onSend,
    onStop,
    onSetMode,
    onSetConfig,
    onNotify,
  } = props;

  const [text, setText] = useState('');
  const [armed, setArmed] = useState(false);
  const [pulse, setPulse] = useState(false);
  const [attachOpen, setAttachOpen] = useState(false);
  const [configPop, setConfigPop] = useState<ConfigPopState | null>(null);
  const [keyboardOffset, setKeyboardOffset] = useState(0);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const textRef = useRef('');
  const sessionRef = useRef('');
  const draftTimerRef = useRef<number | undefined>(undefined);
  const holdTimerRef = useRef<number | undefined>(undefined);
  const armedRef = useRef(false);
  const holdActiveRef = useRef(false);
  const suppressClickRef = useRef(false);
  // P2-5:快捷条溢出测量(超宽且未滑到尽头 → 右缘渐隐提示可滑)
  const qsRef = useRef<HTMLDivElement | null>(null);
  const qsMeasureRafRef = useRef<number | undefined>(undefined);
  const [qsOverflow, setQsOverflow] = useState(false);
  const [qsAtEnd, setQsAtEnd] = useState(true);

  const hasContent = text.trim().length > 0;
  const guard = offline && !busy; // 离线守卫;busy 时让位长按停止通道(demo 同款取舍)
  const stripOpen = hasContent || busy;
  const hasChips = modes.length > 0 || configOptions.length > 0;
  const placeholder = guard ? '主机离线中…' : busy ? 'Turn 运行中…(长按发送键停止)' : '发消息给代理…(Enter 发送)';

  /* ═══ 草稿(补丁 03 编辑 12 的语义,持久化走 lib/storage)═══ */

  function queueDraftSave(): void {
    if (draftTimerRef.current !== undefined) {
      window.clearTimeout(draftTimerRef.current);
    }
    draftTimerRef.current = window.setTimeout(() => {
      draftTimerRef.current = undefined;
      if (sessionRef.current) {
        saveDraft(sessionRef.current, textRef.current);
      }
    }, DRAFT_DEBOUNCE_MS);
  }

  function flushDraft(): void {
    if (draftTimerRef.current !== undefined) {
      window.clearTimeout(draftTimerRef.current);
      draftTimerRef.current = undefined;
    }
    if (sessionRef.current) {
      saveDraft(sessionRef.current, textRef.current);
    }
  }

  // 挂载与 sessionId 变化时恢复草稿;离开本会话(切换/卸载)前把现值落回
  useEffect(() => {
    sessionRef.current = sessionId;
    const saved = loadDraft(sessionId);
    textRef.current = saved;
    setText(saved);
    return () => {
      if (draftTimerRef.current !== undefined) {
        window.clearTimeout(draftTimerRef.current);
        draftTimerRef.current = undefined;
      }
      saveDraft(sessionId, textRef.current);
    };
  }, [sessionId]);

  // 移动端直接杀页也能保住草稿
  useEffect(() => {
    const onHide = (): void => flushDraft();
    window.addEventListener('pagehide', onHide);
    return () => window.removeEventListener('pagehide', onHide);
  }, []);

  /* ═══ 键盘适配:visualViewport 差值作为键盘占位,容器整体上移 ═══ */

  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) {
      return; // 无 visualViewport 的环境跳过
    }
    const update = (): void => {
      const occupied = Math.max(0, Math.round(window.innerHeight - viewport.height - viewport.offsetTop));
      setKeyboardOffset(occupied);
    };
    update();
    viewport.addEventListener('resize', update);
    viewport.addEventListener('scroll', update);
    return () => {
      viewport.removeEventListener('resize', update);
      viewport.removeEventListener('scroll', update);
    };
  }, []);

  /* ═══ 自增长 1→10 行(双拍手法:冻结现高 → rAF 设目标高,120ms 过渡)═══ */

  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el || !el.offsetParent) {
      return; // 视图不可见时跳过,避免量出 0 高
    }
    const prev = el.offsetHeight;
    el.style.height = 'auto';
    const target = Math.min(TA_MAX, Math.max(TA_MIN, el.scrollHeight));
    el.style.height = `${prev}px`;
    if (Math.abs(target - prev) < 0.5) {
      el.style.height = `${target}px`;
      return;
    }
    const raf = window.requestAnimationFrame(() => {
      el.style.height = `${target}px`;
    });
    return () => window.cancelAnimationFrame(raf);
  }, [text]);

  /* ═══ 发送钮状态机:空=灰禁用 / 有内容=白底箭头 / busy=红底方块长按停止 ═══ */

  function disarmHold(): void {
    if (holdTimerRef.current !== undefined) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = undefined;
    }
    holdActiveRef.current = false;
    if (armedRef.current) {
      armedRef.current = false;
      setArmed(false);
    }
  }

  // busy 结束(正常完成或已停止)时解除残留的 armed 态;
  // 同时复位 suppressClick(某些浏览器长按后不派发 click,防止残留标志吞掉下一次点击)
  useEffect(() => {
    if (!busy) {
      disarmHold();
      suppressClickRef.current = false;
    }
  }, [busy]);

  // 卸载清理长按计时器
  useEffect(() => {
    return () => {
      if (holdTimerRef.current !== undefined) {
        window.clearTimeout(holdTimerRef.current);
      }
    };
  }, []);

  function attemptSend(): void {
    if (busy || offline) {
      return;
    }
    const value = textRef.current.trim();
    if (!value) {
      return;
    }
    onSend(value);
    // 发送即清草稿
    if (draftTimerRef.current !== undefined) {
      window.clearTimeout(draftTimerRef.current);
      draftTimerRef.current = undefined;
    }
    clearDraft(sessionId);
    textRef.current = '';
    setText('');
    // 发送瞬时反馈:发送钮 60ms scale .98 脉冲
    setPulse(true);
    window.setTimeout(() => setPulse(false), PULSE_REMOVE_MS);
    // 仅非触摸设备重新聚焦;触摸端发送后不强制唤起软键盘
    if (typeof window.matchMedia === 'function' && !window.matchMedia('(pointer: coarse)').matches) {
      inputRef.current?.focus();
    }
  }

  function handleSendPointerDown(): void {
    if (!busy) {
      return; // 长按只在运行态生效
    }
    holdActiveRef.current = true;
    armedRef.current = false;
    setArmed(false);
    if (holdTimerRef.current !== undefined) {
      window.clearTimeout(holdTimerRef.current);
    }
    holdTimerRef.current = window.setTimeout(() => {
      // 按满 500ms 进入待触发态:缩放 .96 + "松开以停止"细条 + 振动 8ms
      armedRef.current = true;
      setArmed(true);
      if (typeof navigator.vibrate === 'function') {
        try {
          navigator.vibrate(8);
        } catch {
          // 忽略振动失败
        }
      }
    }, HOLD_MS);
  }

  function handleSendPointerUp(): void {
    if (!holdActiveRef.current) {
      return;
    }
    const wasArmed = armedRef.current;
    disarmHold();
    if (wasArmed) {
      suppressClickRef.current = true; // 吞掉紧随其后的 click
      onStop();
    }
  }

  function handleSendClick(e: ReactMouseEvent<HTMLButtonElement>): void {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    if (busy) {
      if (e.detail === 0) {
        onStop(); // 键盘可达性:click 的 e.detail===0 免长按直接停止
      } else {
        onNotify?.('长按发送键半秒后松开即可停止');
      }
      return;
    }
    attemptSend();
  }

  /* ═══ 输入处理:IME 守卫 / Enter 发送 / Shift+Enter 换行 ═══ */

  function handleInputChange(e: ReactChangeEvent<HTMLTextAreaElement>): void {
    const value = e.target.value;
    textRef.current = value;
    setText(value);
    if (!(e.nativeEvent as InputEvent).isComposing) {
      queueDraftSave(); // 中文输入法组词期不落草稿
    }
  }

  function handleKeyDown(e: ReactKeyboardEvent<HTMLTextAreaElement>): void {
    if (e.key !== 'Enter') {
      return;
    }
    if (e.shiftKey) {
      return; // Shift+Enter 原生换行
    }
    if (e.nativeEvent.isComposing || e.keyCode === 229) {
      return; // IME 选词的 Enter 不发送
    }
    e.preventDefault();
    attemptSend();
  }

  /* ═══ 图片气泡菜单(拍照/相册/取消;M1.5 前为占位提示)═══ */

  function notifyAttachPlaceholder(): void {
    onNotify?.('附件上传将在 M1.5 接入');
    setAttachOpen(false);
  }

  // Escape 关闭图片菜单(桌面可达性)
  useEffect(() => {
    if (!attachOpen) {
      return;
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        setAttachOpen(false);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [attachOpen]);

  /* ═══ 配置值弹层(绝对定位小卡;选择后回写并关闭)═══ */

  function openConfigPop(option: ConfigOption, anchor: HTMLElement): void {
    if (option.values.length === 0) {
      return;
    }
    const rootEl = rootRef.current;
    if (!rootEl) {
      return;
    }
    const rootRect = rootEl.getBoundingClientRect();
    const chipRect = anchor.getBoundingClientRect();
    const maxLeft = Math.max(8, Math.round(rootRect.width) - QS_POP_WIDTH - 8);
    const left = Math.min(Math.max(8, Math.round(chipRect.left - rootRect.left)), maxLeft);
    const bottom = Math.max(8, Math.round(rootRect.bottom - chipRect.top + 5));
    setConfigPop({ option, left, bottom });
  }

  function selectConfigValue(option: ConfigOption, valueId: string): void {
    onSetConfig(option.id, valueId);
    setConfigPop(null);
  }

  // 点击弹层外 / Escape 时关闭;快捷条收起时一并关闭
  useEffect(() => {
    if (!configPop) {
      return;
    }
    const onDocPointerDown = (e: PointerEvent): void => {
      const pop = popRef.current;
      const target = e.target;
      if (pop && target instanceof Node && pop.contains(target)) {
        return;
      }
      setConfigPop(null);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        setConfigPop(null);
      }
    };
    document.addEventListener('pointerdown', onDocPointerDown, true);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDocPointerDown, true);
      document.removeEventListener('keydown', onKey);
    };
  }, [configPop]);

  useEffect(() => {
    if (!stripOpen) {
      setConfigPop(null);
    }
  }, [stripOpen]);

  /* ═══ P2-5:快捷条溢出渐隐提示(360px 小屏 chips 超宽可滑但滚动条隐藏,无可见提示)═══ */

  const measureQs = useCallback((): void => {
    const el = qsRef.current;
    if (!el) {
      return;
    }
    setQsOverflow(el.scrollWidth - el.clientWidth > 1);
    setQsAtEnd(el.scrollWidth - el.clientWidth - el.scrollLeft <= 1);
  }, []);

  // 滚动中经 rAF 合帧测量(handler 内不做同步 DOM 读,沿用批次1 的滚动约定)
  const scheduleQsMeasure = useCallback((): void => {
    if (qsMeasureRafRef.current !== undefined) {
      window.cancelAnimationFrame(qsMeasureRafRef.current);
    }
    qsMeasureRafRef.current = window.requestAnimationFrame(() => {
      qsMeasureRafRef.current = undefined;
      measureQs();
    });
  }, [measureQs]);

  // 展开态随开合/条内容变化重测;收起时复位(qs-open 才有 overflow-x,收起态测量无意义)
  useLayoutEffect(() => {
    if (stripOpen) {
      measureQs();
    } else {
      setQsOverflow(false);
      setQsAtEnd(true);
    }
  }, [stripOpen, modes, configOptions, measureQs]);

  // 展开期间监听视口变化(旋转/分屏)重测;rAF 合帧,卸载清在途调度
  useEffect(() => {
    if (!stripOpen) {
      return;
    }
    const onResize = (): void => scheduleQsMeasure();
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      if (qsMeasureRafRef.current !== undefined) {
        window.cancelAnimationFrame(qsMeasureRafRef.current);
        qsMeasureRafRef.current = undefined;
      }
    };
  }, [stripOpen, scheduleQsMeasure]);

  const rootClass = [
    'composer',
    offline ? 'composer-offline' : '',
    guard ? 'composer-guard' : '',
    attachOpen ? 'composer-layered' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const sendClass = [
    'composer-send',
    'hit',
    busy ? 'composer-stop' : hasContent ? 'composer-ready' : '',
    armed ? 'composer-armed' : '',
    pulse ? 'composer-pulse' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div ref={rootRef} className={rootClass} role="region" aria-label="消息输入区" aria-disabled={guard}>
      <div
        className="composer-shift"
        style={keyboardOffset > 0 ? { transform: `translateY(-${keyboardOffset}px)` } : undefined}
      >
        {hasChips && (
          <div className={`qs-strip-wrap${stripOpen && qsOverflow && !qsAtEnd ? ' qs-fade' : ''}`}>
            <div
              ref={qsRef}
              className={`qs-strip${stripOpen ? ' qs-open' : ''}`}
              role="group"
              aria-label="会话快捷设置"
              onScroll={scheduleQsMeasure}
            >
              {modes.length > 0 && (
                <div className="qs-modes">
                  {modes.map((mode) => (
                    <button
                      key={mode.id}
                      type="button"
                      className={`qs-chip qs-mode hit${mode.id === modeId ? ' qs-sel' : ''}`}
                      aria-pressed={mode.id === modeId}
                      onClick={() => onSetMode(mode.id)}
                    >
                      {mode.label}
                    </button>
                  ))}
                </div>
              )}
              {configOptions.length > 0 && (
                <div className={`qs-configs${modes.length > 0 ? ' qs-divided' : ''}`}>
                  {configOptions.map((option) => {
                    const current = option.values.find((value) => value.id === option.currentId);
                    return (
                      <button
                        key={option.id}
                        type="button"
                        className="qs-chip qs-config hit"
                        aria-haspopup="listbox"
                        aria-expanded={configPop?.option.id === option.id}
                        onClick={(e) => openConfigPop(option, e.currentTarget)}
                      >
                        <span className="qs-key">{option.label}:</span>
                        <span className="qs-val">{current ? current.label : '—'}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}
        <div className="composer-row">
          <button
            type="button"
            className="composer-attach hit"
            aria-label="添加图片"
            aria-haspopup="menu"
            aria-expanded={attachOpen}
            onClick={() => setAttachOpen((open) => !open)}
          >
            <Icon size={20}>{ICON_IMAGE}</Icon>
          </button>
          <textarea
            ref={inputRef}
            className="composer-input"
            rows={1}
            value={text}
            placeholder={placeholder}
            disabled={guard || busy}
            aria-label="消息输入框,Enter 发送,Shift+Enter 换行"
            onChange={handleInputChange}
            onCompositionEnd={() => queueDraftSave()}
            onBlur={() => flushDraft()}
            onKeyDown={handleKeyDown}
          />
          <button
            type="button"
            className={sendClass}
            disabled={!busy && !hasContent}
            aria-label={busy ? '长按停止' : '发送'}
            onPointerDown={handleSendPointerDown}
            onPointerUp={handleSendPointerUp}
            onPointerCancel={disarmHold}
            onPointerLeave={disarmHold}
            onClick={handleSendClick}
          >
            <Icon size={busy ? 16 : 18}>{busy ? ICON_STOP : ICON_UP}</Icon>
          </button>
        </div>
        <div
          className={`composer-hint${armed ? ' composer-hint-show' : ''}`}
          role="status"
          aria-hidden={!armed}
        >
          松开以停止
        </div>
      </div>
      {attachOpen && (
        <>
          <div className="composer-scrim" aria-hidden="true" onClick={() => setAttachOpen(false)} />
          <div
            className="composer-att-pop"
            role="menu"
            aria-label="选择图片来源"
            style={keyboardOffset > 0 ? { bottom: `calc(100% + ${keyboardOffset + 6}px)` } : undefined}
          >
            <button type="button" className="composer-att-item" role="menuitem" onClick={notifyAttachPlaceholder}>
              <span className="composer-att-ico">
                <Icon size={15}>{ICON_CAMERA}</Icon>
              </span>
              拍照
            </button>
            <button type="button" className="composer-att-item" role="menuitem" onClick={notifyAttachPlaceholder}>
              <span className="composer-att-ico">
                <Icon size={15}>{ICON_ALBUM}</Icon>
              </span>
              相册
            </button>
            <button
              type="button"
              className="composer-att-item composer-att-cancel"
              role="menuitem"
              onClick={() => setAttachOpen(false)}
            >
              <span className="composer-att-ico">
                <Icon size={15}>{ICON_X}</Icon>
              </span>
              取消
            </button>
          </div>
        </>
      )}
      {configPop && (
        <div
          ref={popRef}
          className="qs-pop"
          role="listbox"
          aria-label={`选择${configPop.option.label}`}
          style={{ left: configPop.left, bottom: configPop.bottom }}
        >
          {configPop.option.values.map((value) => {
            const selected = value.id === configPop.option.currentId;
            return (
              <button
                key={value.id}
                type="button"
                className={`qs-pop-item${selected ? ' qs-pop-sel' : ''}`}
                role="option"
                aria-selected={selected}
                onClick={() => selectConfigValue(configPop.option, value.id)}
              >
                <span className="qs-pop-label">{value.label}</span>
                {selected && (
                  <span className="qs-pop-check">
                    <Icon size={14}>{ICON_CHECK}</Icon>
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export default ChatComposer;
