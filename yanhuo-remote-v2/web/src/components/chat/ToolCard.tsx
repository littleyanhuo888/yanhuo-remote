import { Fragment, memo, useEffect, useMemo, useRef, useState } from 'react';
import type { ToolItem } from '../../lib/viewModels';
import './ToolGroupCard.css';

/** 预览截断阈值(补丁 02:超 40 行时预览截断,amber 胶囊单向展开) */
const PREVIEW_LINES = 40;
/** 展开瞬间整行背景 #1a1a1a 微闪的停留时长(补丁 02 编辑 3:650ms 后摘除,160ms 淡出) */
const FLASH_MS = 650;
/** 复制成功绿勾反馈停留时长(对齐 markdown 代码块的 600ms 下限) */
const COPY_RESET_MS = 600;
/** 复制失败中文降级提示的停留时长 */
const COPY_ERR_MS = 2000;

export interface ToolCardProps {
  item: ToolItem;
  /**
   * 按需物化 blob 完整输出的回调(SA-26 接线:journal.blob 分页拉取后水化聚合器)。
   * 可同步返回 void(火后即忘)或返回 Promise;返回 Promise 期间按钮 busy 且不可重复点击,
   * reject 后按钮进入「加载失败,点按重试」降级态。
   */
  onLoadBlob?: (item: ToolItem) => void | Promise<void>;
}

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** interrupted 判定:聚合器标记为准;旧 hostd 直接把 status 写成 interrupted/cancelled 时兜底。 */
function isInterruptedItem(item: ToolItem): boolean {
  if (item.interrupted === true) {
    return true;
  }
  const status = item.status.trim().toLowerCase();
  return status === 'interrupted' || status === 'cancelled' || status === 'canceled';
}

/**
 * 头部 aria-label 的状态中文标注(补丁 02 R1 欠账):
 * 与 ToolStatusIcon 的分支一一对应(pending/in_progress 均为旋转圈 → 执行中);
 * interrupted 优先于其他状态(中断时 status 常仍停留在 in_progress)。
 */
function toolStatusLabel(status: string, interrupted: boolean): string {
  if (interrupted) {
    return '已中断';
  }
  if (status === 'completed') {
    return '已完成';
  }
  if (status === 'failed') {
    return '失败';
  }
  if (status === 'declined' || status === 'rejected') {
    return '已拒绝';
  }
  return '执行中';
}

/**
 * 工具卡:整行可点的头部(状态图标 + name + title + interrupted 徽章 + chevron),
 * 展开区 grid-template-rows 0fr→1fr 160ms;展开瞬间整行 #1a1a1a 微闪 650ms(reduced-motion 关闭);
 * rawInput / 实时输出 / rawOutput 各一块等宽区,按行首特征着色 diff;
 * 每块右上角一键复制(成功绿勾 600ms,失败给中文降级提示);
 * 超 40 行给「+N 行已折叠 · 点击展开全部」amber 胶囊(单向展开);
 * hasBlob 且接线 onLoadBlob 时追加「加载完整输出」钮(Promise busy / 失败重试)。
 * memo:工具补丁只换受影响工具卡的引用,流式期间其余工具卡不重渲染。
 */
function ToolCardInner({ item, onLoadBlob }: ToolCardProps) {
  const [open, setOpen] = useState(false);
  // 微闪必须走 React state 而非 classList:展开同一次的 re-render 会按 JSX 重写 className,
  // 手工 add 的类会在同一帧被抹掉
  const [flash, setFlash] = useState(false);
  const flashTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    return () => window.clearTimeout(flashTimerRef.current);
  }, []);

  const interrupted = isInterruptedItem(item);
  const hasDetail = item.rawInput !== '' || item.rawOutput !== '' || item.contentLines.length > 0;
  const canLoadBlob = item.hasBlob === true && typeof onLoadBlob === 'function';
  // blob 占位的工具卡可能完全没有 inline 内容:此时 blob 钮本身就是唯一详情,必须可展开
  const expandable = hasDetail || canLoadBlob;
  // contentLines 各 chunk 可能内嵌换行:合并后按行拆开,尾部空行收敛
  const liveLines = useMemo(
    () => item.contentLines.join('').replace(/\n+$/, '').split('\n'),
    [item.contentLines],
  );
  const showLive = liveLines.length > 0 && liveLines[0] !== '';
  // P2-3 标题去重:name === title 时只显示一次;title 已内嵌 name 前缀
  // (如子代理上报的 "read_file: hello.txt")时不再重复拼接工具名。
  const headTitle = (() => {
    const name = item.name ?? '';
    const title = item.title ?? '';
    if (!title || title === name) {
      return name || title;
    }
    if (name && (title.startsWith(`${name}:`) || title.startsWith(`${name} `))) {
      return title;
    }
    if (!name) {
      return title;
    }
    return `${name} — ${title}`;
  })();
  const headName = item.name && item.title ? `${item.name}: ${item.title}` : item.name || item.title;
  // 头部 aria-label = 工具名 + 状态 + 展开意图(如"工具 Bash: rm -rf,执行中,点按展开详情")
  const headLabel = `工具${headName ? ` ${headName}` : ''},${toolStatusLabel(item.status, interrupted)}${
    expandable ? `,${open ? '点按折叠详情' : '点按展开详情'}` : ''
  }`;

  const handleToggle = (): void => {
    if (!expandable) {
      return;
    }
    const next = !open;
    setOpen(next);
    // 展开瞬间整行背景短暂 #1a1a1a(补丁 02 编辑 3);reduced-motion 用户不加类,零闪烁
    if (next && !prefersReducedMotion()) {
      setFlash(true);
      window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = window.setTimeout(() => {
        setFlash(false);
        flashTimerRef.current = undefined;
      }, FLASH_MS);
    }
  };

  const rowClass = `tool-row${open ? ' tool-open' : ''}${flash ? ' tool-flash' : ''}`;
  return (
    <div className={rowClass}>
      <button
        type="button"
        className="tool-head hit"
        disabled={!expandable}
        aria-expanded={open}
        aria-label={headLabel}
        onClick={handleToggle}
      >
        <ToolStatusIcon status={item.status} interrupted={interrupted} />
        <span className="tool-title">{headTitle}</span>
        {interrupted && <span className="tool-badge-int">已中断</span>}
        {expandable && (
          <svg
            className="tool-chev"
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="m6 9 6 6 6-6" />
          </svg>
        )}
      </button>
      <div className="tool-body">
        <div className="tool-clip">
          {expandable && (
            <div className="tool-pad">
              {item.rawInput !== '' && (
                <ToolIoBlock key={`${item.key}:in`} lines={item.rawInput.split('\n')} caption="输入" copyLabel="输入内容" />
              )}
              {showLive && (
                <ToolIoBlock key={`${item.key}:live`} lines={liveLines} caption="实时输出" copyLabel="实时输出" />
              )}
              {item.rawOutput !== '' && (
                <ToolIoBlock key={`${item.key}:out`} lines={item.rawOutput.split('\n')} caption="输出" copyLabel="输出内容" />
              )}
              {canLoadBlob && typeof onLoadBlob === 'function' && <ToolBlobButton item={item} onLoadBlob={onLoadBlob} />}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** memo 包裹:仅当 item 引用变化(tool_call 状态/输出补丁命中)时重渲染。 */
export const ToolCard = memo(ToolCardInner);

/**
 * 状态图标:pending/in_progress 旋转圈;completed 绿勾;failed 红叉;declined/rejected 灰点;
 * interrupted 时替换旋转圈为 amber 静态「禁止」图标(中断的工具不应再 spinner)。
 */
function ToolStatusIcon({ status, interrupted }: { status: string; interrupted: boolean }) {
  if (interrupted) {
    return (
      <svg
        className="tool-st tool-st-int"
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <circle cx="12" cy="12" r="10" />
        <path d="m4.9 4.9 14.2 14.2" />
      </svg>
    );
  }
  if (status === 'completed') {
    return (
      <svg
        className="tool-st tool-st-done"
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M20 6 9 17l-5-5" />
      </svg>
    );
  }
  if (status === 'failed') {
    return (
      <svg
        className="tool-st tool-st-fail"
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <circle cx="12" cy="12" r="10" />
        <path d="m15 9-6 6" />
        <path d="m9 9 6 6" />
      </svg>
    );
  }
  if (status === 'declined' || status === 'rejected') {
    return (
      <svg className="tool-st tool-st-off" width="14" height="14" viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="4.5" fill="currentColor" />
      </svg>
    );
  }
  return (
    <svg
      className="tool-st tool-st-run"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M21 12a9 9 0 1 1-9-9" />
    </svg>
  );
}

/* ═══════════════ 复制(clipboard API + execCommand 兜底,结果可查) ═══════════════ */

const COPY_ICON = (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
    <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
  </svg>
);

const CHECK_ICON = (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M20 6 9 17l-5-5" />
  </svg>
);

/** execCommand 兜底复制(老 WebView / 非 secure context)。 */
function fallbackCopyText(text: string): boolean {
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.left = '-9999px';
    textarea.style.top = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    textarea.remove();
    return ok;
  } catch {
    return false;
  }
}

/** 复制文本,resolve 成功与否;两层通道都失败时调用方给中文降级提示。 */
async function copyTextReport(text: string): Promise<boolean> {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return fallbackCopyText(text);
    }
  }
  return fallbackCopyText(text);
}

/**
 * 「加载完整输出」钮:hasBlob 工具的 blob 正文按需物化入口。
 * onLoadBlob 返回 Promise 期间 busy 禁用(不重复点击);
 * reject/同步抛错进入「加载失败,点按重试」降级态(可再次点击重试);
 * 返回 void(火后即忘)时无 busy 可追踪,直接保持 idle。
 */
function ToolBlobButton({ item, onLoadBlob }: { item: ToolItem; onLoadBlob: (item: ToolItem) => void | Promise<void> }) {
  const [state, setState] = useState<'idle' | 'loading' | 'error'>('idle');

  const handleClick = (): void => {
    if (state === 'loading') {
      return;
    }
    let result: void | Promise<void>;
    try {
      result = onLoadBlob(item);
    } catch {
      setState('error');
      return;
    }
    if (result && typeof (result as Promise<void>).then === 'function') {
      setState('loading');
      (result as Promise<void>).then(
        () => setState('idle'),
        () => setState('error'),
      );
    } else {
      setState('idle');
    }
  };

  const label = state === 'loading' ? '正在加载完整输出…' : state === 'error' ? '加载失败,点按重试' : '加载完整输出';
  return (
    <button
      type="button"
      className={state === 'error' ? 'tool-blob tool-blob-error hit' : 'tool-blob hit'}
      disabled={state === 'loading'}
      aria-label={state === 'loading' ? '正在加载完整输出' : state === 'error' ? '加载完整输出失败,点按重试' : '加载完整输出'}
      aria-busy={state === 'loading'}
      onClick={handleClick}
    >
      {state === 'loading' && (
        <svg
          className="tool-blob-spin"
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.4"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d="M21 12a9 9 0 1 1-9-9" />
        </svg>
      )}
      {state !== 'loading' && state !== 'error' && (
        <svg
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <path d="m7 10 5 5 5-5" />
          <path d="M12 15V3" />
        </svg>
      )}
      {state === 'error' && (
        <svg
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="10" />
          <path d="M12 8v4" />
          <path d="M12 16h.01" />
        </svg>
      )}
      <span>{label}</span>
    </button>
  );
}

/**
 * 等宽输出块:pre-wrap、--bg-deep 底、11.5px;
 * 标题行左侧块 caption、右侧一键复制(复制该块全文,不受预览截断影响;
 * 成功图标变绿勾 600ms,失败给「复制失败」中文降级提示 ~2s);
 * 超 40 行时预览截断,底部 amber 胶囊「+N 行已折叠 · 点击展开全部」单向展开。
 */
function ToolIoBlock({ lines, caption, copyLabel }: { lines: string[]; caption?: string; copyLabel?: string }) {
  const [expandedAll, setExpandedAll] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const copyErrTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    return () => {
      window.clearTimeout(copyTimerRef.current);
      window.clearTimeout(copyErrTimerRef.current);
    };
  }, []);

  const over = lines.length - PREVIEW_LINES;
  const showPill = over > 0 && !expandedAll;
  const shown = showPill ? lines.slice(0, PREVIEW_LINES) : lines;
  const copyName = copyLabel ?? caption ?? '内容';

  const handleCopy = (): void => {
    const text = lines.join('\n');
    void copyTextReport(text).then((ok) => {
      if (ok) {
        setCopied(true);
        setCopyFailed(false);
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => {
          setCopied(false);
          copyTimerRef.current = undefined;
        }, COPY_RESET_MS);
      } else {
        setCopyFailed(true);
        window.clearTimeout(copyErrTimerRef.current);
        copyErrTimerRef.current = window.setTimeout(() => {
          setCopyFailed(false);
          copyErrTimerRef.current = undefined;
        }, COPY_ERR_MS);
      }
    });
  };

  return (
    <div className="tool-io-wrap">
      <div className="tool-io-bar">
        {caption !== undefined && <div className="tool-cap">{caption}</div>}
        {copyFailed && (
          <span className="tool-copy-err" role="status">
            复制失败
          </span>
        )}
        <button
          type="button"
          className={copied ? 'tool-copy tool-copied hit' : 'tool-copy hit'}
          aria-label={copied ? `已复制${copyName}` : `复制${copyName}`}
          onClick={handleCopy}
        >
          {copied ? CHECK_ICON : COPY_ICON}
        </button>
      </div>
      <pre className="tool-io">
        {shown.map((line, index) => (
          <Fragment key={index}>
            {index > 0 ? '\n' : null}
            <ToolIoLine line={line} />
          </Fragment>
        ))}
      </pre>
      {showPill && (
        <button type="button" className="tool-more hit" onClick={() => setExpandedAll(true)}>
          +{over} 行已折叠 · 点击展开全部
        </button>
      )}
    </div>
  );
}

/**
 * 行首特征着色(补丁 02):
 *  - 行首 + → var(--idle);行首 - → var(--destructive);行首 @@ → #7ab8ff(任务指定例外)
 *  - 行号前缀(如 12: / 7| / N\t)灰 var(--faint)
 *  - 终端 "$ " 命令行加粗前景色;其余默认 muted
 */
function ToolIoLine({ line }: { line: string }) {
  if (/^\$/.test(line)) {
    return <span className="tool-ln tool-ln-cmd">{line}</span>;
  }
  const numbered = line.match(/^(\s*\d+[:|\t])([\s\S]*)$/);
  if (numbered) {
    return (
      <span className="tool-ln">
        <span className="tool-lnum">{numbered[1]}</span>
        {numbered[2]}
      </span>
    );
  }
  if (/^@@/.test(line)) {
    return <span className="tool-ln tool-ln-hunk">{line}</span>;
  }
  if (/^\+/.test(line)) {
    return <span className="tool-ln tool-ln-add">{line}</span>;
  }
  if (/^-/.test(line)) {
    return <span className="tool-ln tool-ln-del">{line}</span>;
  }
  return <span className="tool-ln">{line}</span>;
}
