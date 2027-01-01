import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type {
  ChangeEvent as ReactChangeEvent,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
} from 'react';
import type { ConfigOption } from '../../lib/viewModels';
import { clearDraft, loadDraft, saveDraft } from '../../lib/storage';
import {
  ImageMediaError,
  compressImageFile,
  revokePreview,
  revokePreviews,
  SUPPORTED_IMAGE_MIME_TYPES,
} from '../../lib/media';
import type { CompressImageResult, ImageAttachment } from '../../lib/media';
import { useVisualViewport } from '../../hooks/useVisualViewport';
import './composer.css';

export interface ChatComposerProps {
  sessionId: string;
  busy: boolean;
  offline: boolean;
  modeId: string | null;
  modes: { id: string; label: string }[];
  configOptions: ConfigOption[];
  /**
   * 发送回调。images 为已压缩完成的图片附件(裸 base64 在 media.ts 契约内);
   * 无图片时为 undefined。图片-only(空文本 + 至少一张图)是合法输入。
   * 注意:移交后 composer 会立即 revoke 各 image.previewUrl——预览 URL 属
   * composer 内部资源,下游回显请使用 base64 自行构造,不要持有 previewUrl。
   */
  onSend: (text: string, images?: ImageAttachment[]) => void;
  onStop: () => void;
  onSetMode: (modeId: string) => void;
  onSetConfig: (optionId: string, valueId: string) => void;
  onNotify?: (message: string) => void;
  /** 当前会话可用斜杠指令(可带或不带前导 `/`,组件内会归一化);缺省/空数组时补全不启用。 */
  availableCommands?: string[];
  /**
   * 外部文本插入请求(如文件 sheet 的路径引用)。nonce 变化即消费一次:
   * 追加到当前草稿尾部(必要处补空格/换行),聚焦输入框并走常规草稿持久化。
   * 同一 nonce 重复渲染不重复插入。
   */
  insertion?: { text: string; nonce: number };
  /** 插入消费确认:composer 实际追加一次后回调,上层据此清除 insertion state(防 remount 重放)。 */
  onInsertionConsumed?: () => void;
}

/* ── 规格常量(补丁 03)── */
const TA_MIN = 36; // 1 行 = 行高 22 + 上下 padding 14
const TA_MAX = 234; // 10 行 × 22 + 14,超出内部滚动
const DRAFT_DEBOUNCE_MS = 350; // 草稿防抖
const HOLD_MS = 500; // 长按停止:armed 阈值
const PULSE_REMOVE_MS = 80; // 发送脉冲类的移除延迟(动画本身 60ms)
const QS_POP_WIDTH = 216; // 配置值弹层固定宽(钳位计算与 CSS 保持一致)
const MAX_IMAGES = 4; // 图片附件上限
const SLASH_LIST_ID = 'composer-slash-list';
const IMAGE_ACCEPT = SUPPORTED_IMAGE_MIME_TYPES.join(',');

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

const ICON_ALERT = (
  <>
    <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
    <path d="M12 9v4" />
    <path d="M12 17h.01" />
  </>
);

/** 配置值弹层状态(option + 视口测量出的落点) */
interface ConfigPopState {
  option: ConfigOption;
  left: number;
  bottom: number;
}

/* ── 图片附件条目状态机:compressing(压缩中,可移除=放弃)→ ready / error ── */
interface CompressingEntry {
  key: string;
  status: 'compressing';
  name: string;
  file: File;
}

interface ReadyEntry {
  key: string;
  status: 'ready';
  image: ImageAttachment;
}

interface ErrorEntry {
  key: string;
  status: 'error';
  name: string;
  message: string;
}

type AttachmentEntry = CompressingEntry | ReadyEntry | ErrorEntry;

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
    availableCommands,
    insertion,
    onInsertionConsumed,
  } = props;

  const [text, setText] = useState('');
  const [armed, setArmed] = useState(false);
  const [pulse, setPulse] = useState(false);
  const [attachOpen, setAttachOpen] = useState(false);
  const [configPop, setConfigPop] = useState<ConfigPopState | null>(null);
  const [entries, setEntries] = useState<AttachmentEntry[]>([]);
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashSuppressed, setSlashSuppressed] = useState(false);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const slashListRef = useRef<HTMLDivElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const albumInputRef = useRef<HTMLInputElement | null>(null);
  const textRef = useRef('');
  const sessionRef = useRef('');
  const draftTimerRef = useRef<number | undefined>(undefined);
  const holdTimerRef = useRef<number | undefined>(undefined);
  const armedRef = useRef(false);
  const holdActiveRef = useRef(false);
  // 被捕获的指针 id;null 表示当前没有捕获
  const holdPointerIdRef = useRef<number | null>(null);
  const suppressClickRef = useRef(false);
  // P2-5:快捷条溢出测量(超宽且未滑到尽头 → 右缘渐隐提示可滑)
  const qsRef = useRef<HTMLDivElement | null>(null);
  const qsMeasureRafRef = useRef<number | undefined>(undefined);
  const [qsOverflow, setQsOverflow] = useState(false);
  const [qsAtEnd, setQsAtEnd] = useState(true);

  // 附件条目在异步压缩回调中必须读到最新值:ref 与 state 同步镜像(applyEntries 唯一入口)
  const entriesRef = useRef<AttachmentEntry[]>([]);
  // 待压缩 key 队列 + 串行 worker 忙标记(逐张压缩,控制移动端内存峰值)
  const compressQueueRef = useRef<string[]>([]);
  const compressBusyRef = useRef(false);
  const attachKeyCounterRef = useRef(0);

  /* ═══ 键盘适配:useVisualViewport 统一测算软键盘占位(iOS Safari/Android Chrome)═══
   * iOS 键盘升起时 layout viewport 不变、visualViewport 缩 → keyboardOffset>0,容器上移;
   * Android Chrome 多半整体 resize,offset 为 0,布局天然在键盘上方。安全区 padding 在 CSS。 */
  const { keyboardOffset } = useVisualViewport();

  const readyImageCount = countReadyImages(entries);
  const compressing = entries.some((entry) => entry.status === 'compressing');
  const hasContent = text.trim().length > 0 || readyImageCount > 0;
  const guard = offline && !busy; // 离线守卫;busy 时让位长按停止通道(demo 同款取舍)
  const stripOpen = hasContent || busy;
  const hasChips = modes.length > 0 || configOptions.length > 0;
  const placeholder = guard ? '主机离线中…' : busy ? 'Turn 运行中…(长按发送键停止)' : '发消息给代理…(Enter 发送)';

  /* ═══ 斜杠指令补全:输入整体为 `/xxx`(无空白)时激活,前缀过滤 ── */

  // 归一化:裸命令名补前导 `/`、去空白、去重(兼容真实 ACP 与旧 mock 两种上报形态)
  const slashCommands: string[] = [];
  if (availableCommands) {
    const seen = new Set<string>();
    for (const raw of availableCommands) {
      if (typeof raw !== 'string') {
        continue;
      }
      const trimmedRaw = raw.trim();
      if (!trimmedRaw) {
        continue;
      }
      const normalized = trimmedRaw.startsWith('/') ? trimmedRaw : `/${trimmedRaw}`;
      if (!seen.has(normalized)) {
        seen.add(normalized);
        slashCommands.push(normalized);
      }
    }
  }

  const slashActive = /^\/\S*$/.test(text);
  const slashQuery = slashActive ? text.slice(1).toLowerCase() : '';
  const slashFiltered = slashActive
    ? slashCommands.filter((command) => command.slice(1).toLowerCase().startsWith(slashQuery))
    : [];
  // attach 气泡带全屏 scrim,同开时补全让位;无匹配项时浮层直接消失(不打扰)
  const slashOpen = slashActive && !slashSuppressed && !attachOpen && slashFiltered.length > 0;

  /* ═══ 附件条目读写收口:ref 先行,state 镜像,异步回调永远读到最新 ═══ */

  function applyEntries(updater: (prev: AttachmentEntry[]) => AttachmentEntry[]): void {
    const next = updater(entriesRef.current);
    entriesRef.current = next;
    setEntries(next);
  }

  /** 丢弃全部附件:ready 的预览立即 revoke;压缩中的产物由 worker 完成后自行 revoke。 */
  function discardAllAttachments(): void {
    const current = entriesRef.current;
    entriesRef.current = [];
    compressQueueRef.current = [];
    revokePreviews(current.map((entry) => (entry.status === 'ready' ? entry.image : null)));
    setEntries([]);
  }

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

  /* ═══ 外部插入消费(文件 sheet 路径引用等):nonce 变化即追加一次。
   * 追加而非替换——用户未发送的草稿神圣不可覆盖;末尾无空白时补一个空格分隔。 */
  const consumedInsertionRef = useRef<number>(0);
  useEffect(() => {
    if (!insertion || insertion.nonce === consumedInsertionRef.current) {
      return;
    }
    consumedInsertionRef.current = insertion.nonce;
    const snippet = insertion.text;
    if (!snippet) {
      return;
    }
    // textRef 是发送/草稿的权威镜像(见 attemptSend/queueDraftSave):
    // 必须与 setText 同步写,否则插入后未再敲键盘时引用被静默丢弃。
    const joiner = textRef.current.length === 0 || /\s$/.test(textRef.current) ? '' : ' ';
    const next = textRef.current + joiner + snippet;
    textRef.current = next;
    setText(next);
    queueDraftSave();
    // 消费确认:上层清除 insertion state——composer remount 时 consumedInsertionRef
    // 归零,若 state 不清,同一 nonce 会跨 remount/跨会话重放(泄漏进另一会话草稿)。
    onInsertionConsumed?.();
    const area = inputRef.current;
    if (area) {
      area.focus();
      window.requestAnimationFrame(() => {
        try {
          area.setSelectionRange(area.value.length, area.value.length);
        } catch {
          /* jsdom/只读输入下静默降级 */
        }
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [insertion?.nonce]);

  // 挂载与 sessionId 变化时恢复草稿;离开本会话(切换/卸载)前把现值落回。
  // 图片附件不跨会话携带(blob 预览无法持久化):cleanup 里统一丢弃并 revoke。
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
      discardAllAttachments();
    };
  }, [sessionId]);

  // 移动端直接杀页也能保住草稿
  useEffect(() => {
    const onHide = (): void => flushDraft();
    window.addEventListener('pagehide', onHide);
    return () => window.removeEventListener('pagehide', onHide);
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

  /* ═══ 图片附件:真实拍照/相册选择 + 串行压缩管线(media.ts)═══ */

  /** 逐张压缩 worker:串行消费队列;条目被移除/清空时产物立即 revoke,绝不泄漏 blob URL。 */
  async function runCompressWorker(): Promise<void> {
    if (compressBusyRef.current) {
      return;
    }
    compressBusyRef.current = true;
    try {
      for (;;) {
        const key = compressQueueRef.current.shift();
        if (!key) {
          break;
        }
        const entry = entriesRef.current.find((item) => item.key === key);
        if (!entry || entry.status !== 'compressing') {
          continue;
        }
        let result: CompressImageResult;
        try {
          result = await compressImageFile(entry.file);
        } catch {
          // compressImageFile 契约上不抛错;此处兜底未知宿主异常,避免 worker 整链死亡
          result = {
            ok: false,
            error: new ImageMediaError('encode_failed', '图片处理失败,请重试。'),
          };
        }
        // 压缩期间用户可能移除了该条目 / 发送 / 切会话 / 卸载:
        // 产物从未上屏,预览 URL 必须立刻 revoke,不能等条目引用自然消失。
        const current = entriesRef.current.find((item) => item.key === key);
        if (!current || current.status !== 'compressing') {
          if (result.ok) {
            revokePreview(result.image);
          }
          continue;
        }
        if (result.ok) {
          const image = result.image;
          applyEntries((prev) =>
            prev.map((item) => (item.key === key && item.status === 'compressing' ? { key, status: 'ready', image } : item)),
          );
          if (result.warnings.length > 0) {
            onNotify?.(result.warnings.join(''));
          }
        } else {
          const message = result.error.message;
          applyEntries((prev) =>
            prev.map((item) =>
              item.key === key && item.status === 'compressing' ? { key, status: 'error', name: entry.name, message } : item,
            ),
          );
          onNotify?.(message);
        }
      }
    } finally {
      compressBusyRef.current = false;
    }
  }

  function handleFilesPicked(files: File[]): void {
    if (files.length === 0) {
      return;
    }
    const remaining = MAX_IMAGES - entriesRef.current.length;
    if (remaining <= 0) {
      onNotify?.(`最多可添加 ${MAX_IMAGES} 张图片,请先移除已有图片`);
      return;
    }
    const accepted = files.slice(0, remaining);
    if (files.length > remaining) {
      onNotify?.(`图片最多 ${MAX_IMAGES} 张,超出的 ${files.length - remaining} 张已忽略`);
    }
    const fresh: CompressingEntry[] = accepted.map((file) => {
      attachKeyCounterRef.current += 1;
      return {
        key: `att-${attachKeyCounterRef.current}`,
        status: 'compressing',
        name: typeof file.name === 'string' && file.name ? file.name : '图片',
        file,
      };
    });
    applyEntries((prev) => [...prev, ...fresh]);
    compressQueueRef.current.push(...fresh.map((entry) => entry.key));
    void runCompressWorker();
  }

  function handleFileInputChange(e: ReactChangeEvent<HTMLInputElement>): void {
    // 先拷出数组再重置 value:FileList 会随 input 复位失效;
    // 复位保证再次选择同一文件仍能触发 change
    const files = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = '';
    handleFilesPicked(files);
  }

  function openCameraPicker(): void {
    setAttachOpen(false);
    cameraInputRef.current?.click();
  }

  function openAlbumPicker(): void {
    setAttachOpen(false);
    albumInputRef.current?.click();
  }

  function removeAttachment(key: string): void {
    const entry = entriesRef.current.find((item) => item.key === key);
    if (!entry) {
      return;
    }
    applyEntries((prev) => prev.filter((item) => item.key !== key));
    if (entry.status === 'ready') {
      revokePreview(entry.image);
    }
    // compressing 条目无需特别处理:worker 完成后按 key 找不到条目,产物立即 revoke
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

  /* ═══ 斜杠指令补全:上屏 / 键盘导航 / 滚动跟随 ═══ */

  function insertSlashCommand(command: string): void {
    // 命令整体替换当前输入(补全激活时输入必然就是命令 token),尾随空格既让
    // 用户直接续写参数,也使 /^\/\S*$/ 不再匹配、浮层自然关闭。
    const next = `${command} `;
    textRef.current = next;
    setText(next);
    queueDraftSave();
    setSlashIndex(0);
    // div 选项本来不抢焦点,这里聚焦主要覆盖桌面端鼠标点击前焦点不在输入框的场景
    inputRef.current?.focus();
    const length = next.length;
    window.requestAnimationFrame(() => {
      const el = inputRef.current;
      if (el) {
        try {
          el.setSelectionRange(length, length);
        } catch {
          // 个别宿主对受控 textarea 选区时序敏感;光标位置不影响功能正确性
        }
      }
    });
  }

  // 输入变化:高亮复位 + Esc 抑制解除(重新输入即恢复补全)
  useEffect(() => {
    setSlashIndex(0);
    setSlashSuppressed(false);
  }, [text]);

  // 上下导航时保证高亮项在浮层可视区内(容器内手动滚动,不牵动页面)
  useEffect(() => {
    if (!slashOpen) {
      return;
    }
    const list = slashListRef.current;
    const active = list?.querySelector(`[data-slash-index="${slashIndex}"]`);
    if (!list || !active) {
      return;
    }
    const optionTop = (active as HTMLElement).offsetTop;
    const optionBottom = optionTop + (active as HTMLElement).offsetHeight;
    if (optionTop < list.scrollTop) {
      list.scrollTop = optionTop;
    } else if (optionBottom > list.scrollTop + list.clientHeight) {
      list.scrollTop = optionBottom - list.clientHeight;
    }
  }, [slashIndex, slashOpen]);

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
    const images = entriesRef.current.filter(isReadyEntry).map((entry) => entry.image);
    const pending = entriesRef.current.some((entry) => entry.status === 'compressing');
    const value = textRef.current.trim();
    if (!value && images.length === 0) {
      return;
    }
    if (pending) {
      // 逐张压缩很快,但大图仍有一两秒窗口;与其发出缺图消息,不如提示稍候
      onNotify?.('图片还在压缩中,请稍候再发送');
      return;
    }
    onSend(value, images.length > 0 ? images : undefined);
    // 发送即清草稿
    if (draftTimerRef.current !== undefined) {
      window.clearTimeout(draftTimerRef.current);
      draftTimerRef.current = undefined;
    }
    clearDraft(sessionId);
    textRef.current = '';
    setText('');
    // 发送成功清空附件:预览 URL 随下屏一并 revoke(composer 不再显示;
    // 下游回显须用 base64 自行构造,见 props 契约注释)
    discardAllAttachments();
    // 发送瞬时反馈:发送钮 60ms scale .98 脉冲
    setPulse(true);
    window.setTimeout(() => setPulse(false), PULSE_REMOVE_MS);
    // 仅非触摸设备重新聚焦;触摸端发送后不强制唤起软键盘
    if (typeof window.matchMedia === 'function' && !window.matchMedia('(pointer: coarse)').matches) {
      inputRef.current?.focus();
    }
  }

  function handleSendPointerDown(e: ReactPointerEvent<HTMLButtonElement>): void {
    if (!busy) {
      return; // 长按只在运行态生效
    }
    // 按下即捕获指针:待触发态会让"松开以停止"细条撑开布局、按钮移位,
    // 捕获后 pointerup 仍回到按钮,手指或鼠标稍移出按钮也不丢。
    holdPointerIdRef.current = e.pointerId;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // 个别环境不支持捕获,退回依赖按钮自身的 pointerup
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

  function releaseHoldCapture(button: HTMLButtonElement): void {
    if (holdPointerIdRef.current === null) {
      return;
    }
    try {
      if (button.hasPointerCapture(holdPointerIdRef.current)) {
        button.releasePointerCapture(holdPointerIdRef.current);
      }
    } catch {
      // 捕获已随指针抬起释放
    }
    holdPointerIdRef.current = null;
  }

  // 浏览器取消指针(来电、滚动手势接管等):按未触发处理,不停止
  function handleSendPointerCancel(e: ReactPointerEvent<HTMLButtonElement>): void {
    releaseHoldCapture(e.currentTarget);
    disarmHold();
  }

  function handleSendPointerUp(e: ReactPointerEvent<HTMLButtonElement>): void {
    releaseHoldCapture(e.currentTarget);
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

  /* ═══ 输入处理:IME 守卫 / Enter 发送 / Shift+Enter 换行 / 补全按键接管 ═══ */

  function handleInputChange(e: ReactChangeEvent<HTMLTextAreaElement>): void {
    const value = e.target.value;
    textRef.current = value;
    setText(value);
    if (!(e.nativeEvent as InputEvent).isComposing) {
      queueDraftSave(); // 中文输入法组词期不落草稿
    }
  }

  function handleKeyDown(e: ReactKeyboardEvent<HTMLTextAreaElement>): void {
    const composing = e.nativeEvent.isComposing || e.keyCode === 229;
    // 补全浮层激活时接管导航键;IME 组词中的按键一律放行(选词 Enter 不算上屏/发送)
    if (slashOpen && !composing) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSlashIndex((index) => (index + 1) % slashFiltered.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSlashIndex((index) => (index - 1 + slashFiltered.length) % slashFiltered.length);
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        const command = slashFiltered[Math.min(slashIndex, slashFiltered.length - 1)];
        if (command) {
          insertSlashCommand(command);
        }
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setSlashSuppressed(true);
        return;
      }
    }
    if (e.key !== 'Enter') {
      return;
    }
    if (e.shiftKey) {
      return; // Shift+Enter 原生换行
    }
    if (composing) {
      return; // IME 选词的 Enter 不发送
    }
    e.preventDefault();
    attemptSend();
  }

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
                    // P1-7:当前值不在候选列表时(如动态模型已下线)仍展示原值的
                    // 模型部分,不再塌陷为「—」让人误以为未设置。
                    const fallbackLabel = (() => {
                      if (!option.currentId) {
                        return '—';
                      }
                      const ref = option.currentId;
                      const sep = ref.indexOf('::');
                      return sep >= 0 ? ref.slice(sep + 2) : ref;
                    })();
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
                        <span className="qs-val">{current ? current.label : fallbackLabel}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}
        {entries.length > 0 && (
          <div className="composer-thumbs" role="group" aria-label={`图片附件,共 ${entries.length} 张`}>
            {entries.map((entry) => (
              <div
                key={entry.key}
                className={`composer-thumb${entry.status === 'compressing' ? ' composer-thumb-busy' : ''}${entry.status === 'error' ? ' composer-thumb-err' : ''}`}
              >
                {entry.status === 'ready' && (
                  <img className="composer-thumb-img" src={entry.image.previewUrl} alt={`图片附件:${entry.image.name}`} />
                )}
                {entry.status === 'compressing' && (
                  <>
                    <span className="composer-thumb-spinner" aria-hidden="true" />
                    <span className="composer-thumb-state">压缩中</span>
                    <span className="composer-sr">图片{entry.name}正在压缩</span>
                  </>
                )}
                {entry.status === 'error' && (
                  <>
                    <span className="composer-thumb-errico" aria-hidden="true">
                      <Icon size={16}>{ICON_ALERT}</Icon>
                    </span>
                    <span className="composer-thumb-state">失败</span>
                    <span className="composer-sr">图片{entry.name}压缩失败:{entry.message}</span>
                  </>
                )}
                <button
                  type="button"
                  className="composer-thumb-x"
                  aria-label={
                    entry.status === 'ready'
                      ? `移除图片:${entry.image.name}`
                      : entry.status === 'compressing'
                        ? `取消并移除图片:${entry.name}`
                        : `移除压缩失败的图片:${entry.name}`
                  }
                  onClick={() => removeAttachment(entry.key)}
                >
                  <Icon size={11}>{ICON_X}</Icon>
                </button>
              </div>
            ))}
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
            aria-autocomplete="list"
            aria-controls={slashOpen ? SLASH_LIST_ID : undefined}
            aria-activedescendant={slashOpen ? `${SLASH_LIST_ID}-opt-${slashIndex}` : undefined}
            aria-expanded={slashOpen ? true : undefined}
            onChange={handleInputChange}
            onCompositionEnd={() => queueDraftSave()}
            onBlur={() => flushDraft()}
            onKeyDown={handleKeyDown}
          />
          <button
            type="button"
            className={sendClass}
            disabled={!busy && (!hasContent || compressing)}
            aria-label={busy ? '长按停止' : '发送'}
            onPointerDown={handleSendPointerDown}
            onPointerUp={handleSendPointerUp}
            onPointerCancel={handleSendPointerCancel}
            onClick={handleSendClick}
            onContextMenu={(e) => {
              // 触控长按不弹系统菜单,否则 pointerup 被吞、长按停止失效
              if (busy) {
                e.preventDefault();
              }
            }}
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
      {/* 隐藏文件输入:视觉隐藏但保持可编程 click(不用 display:none,兼容旧 WebView)。
          触发入口是上方气泡菜单项,输入框自身不对辅助技术暴露。 */}
      <input
        ref={cameraInputRef}
        type="file"
        className="composer-file-input"
        accept={IMAGE_ACCEPT}
        capture="environment"
        tabIndex={-1}
        aria-hidden="true"
        onChange={handleFileInputChange}
      />
      <input
        ref={albumInputRef}
        type="file"
        className="composer-file-input"
        accept={IMAGE_ACCEPT}
        multiple
        tabIndex={-1}
        aria-hidden="true"
        onChange={handleFileInputChange}
      />
      {slashOpen && (
        <div
          ref={slashListRef}
          className="composer-slash-pop"
          role="listbox"
          aria-label="可用指令补全,上下键选择,Enter 上屏,Esc 关闭"
          id={SLASH_LIST_ID}
          style={keyboardOffset > 0 ? { bottom: `calc(100% + ${keyboardOffset + 6}px)` } : undefined}
        >
          {slashFiltered.map((command, index) => {
            const active = index === slashIndex;
            return (
              <div
                key={command}
                className={`composer-slash-item${active ? ' slash-active' : ''}`}
                role="option"
                id={`${SLASH_LIST_ID}-opt-${index}`}
                data-slash-index={index}
                aria-selected={active}
                onClick={() => insertSlashCommand(command)}
                onMouseEnter={() => setSlashIndex(index)}
              >
                <code>{command}</code>
              </div>
            );
          })}
        </div>
      )}
      {attachOpen && (
        <>
          <div className="composer-scrim" aria-hidden="true" onClick={() => setAttachOpen(false)} />
          <div
            className="composer-att-pop"
            role="menu"
            aria-label="选择图片来源"
            style={keyboardOffset > 0 ? { bottom: `calc(100% + ${keyboardOffset + 6}px)` } : undefined}
          >
            <button type="button" className="composer-att-item" role="menuitem" onClick={openCameraPicker}>
              <span className="composer-att-ico">
                <Icon size={15}>{ICON_CAMERA}</Icon>
              </span>
              拍照
            </button>
            <button type="button" className="composer-att-item" role="menuitem" onClick={openAlbumPicker}>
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

function isReadyEntry(entry: AttachmentEntry): entry is ReadyEntry {
  return entry.status === 'ready';
}

function countReadyImages(entries: readonly AttachmentEntry[]): number {
  let count = 0;
  for (const entry of entries) {
    if (entry.status === 'ready') {
      count += 1;
    }
  }
  return count;
}

export default ChatComposer;
