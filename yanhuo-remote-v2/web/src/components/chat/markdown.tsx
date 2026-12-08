import { useEffect, useRef, useState, type ReactNode } from 'react';

/**
 * markdown-lite 渲染器(镜像 demo renderMdLite,React 元素树版)。
 *
 * React 文本节点天然做 HTML 转义,等价于 demo 的「先 esc 再解析」;
 * 全程不出现 innerHTML / dangerouslySetInnerHTML。
 *
 * 支持子集:
 *  - **粗体**
 *  - `行内码`(占位符保护,内容不再被粗体/链接规则二次解析)
 *  - ``` 围栏代码块(--bg-deep 底、右上 44px 复制钮;未闭合围栏渲染到结尾)
 *  - - 无序列表 / 1. 有序列表(连续行聚合)
 *  - [文字](链接):仅 http/https 协议渲染为 <a>,javascript: 等一律按纯文本保留
 *  - # 与 ## 标题
 * 其余语法保持原字符。
 */

/** 行级判定(非全局正则,可安全共享) */
const FENCE_LINE_RE = /^\s*```/;
const UL_ITEM_RE = /^\s*[-•]\s+(.*)$/;
const OL_ITEM_RE = /^\s*\d+\.\s+(.*)$/;
const HEADING_RE = /^\s*(#{1,2})\s+(.*)$/;

/** 复制成功后图标回落时间(补丁 01:600-800ms,取下限) */
const COPY_RESET_MS = 600;

/* ═══════════════ 行内解析 ═══════════════ */

/** 行内码占位符:把 `code` 摘出为 \u0000N\u0000,防止其内容被粗体/链接规则误解析。 */
function protectInlineCodes(src: string, codes: string[]): string {
  return src.replace(/`([^`]+)`/g, (_match: string, code: string): string => {
    codes.push(code);
    return `\u0000${codes.length - 1}\u0000`;
  });
}

/** 回填被保护的行内码为 <code> 元素;无占位符时原样返回纯文本。 */
function restoreInlineCodes(text: string, codes: string[], keyBase: string): ReactNode[] {
  if (!text.includes('\u0000')) {
    return [text];
  }
  const nodes: ReactNode[] = [];
  const placeholderRe = /\u0000(\d+)\u0000/g;
  let cursor = 0;
  let seq = 0;
  let match: RegExpExecArray | null;
  while ((match = placeholderRe.exec(text)) !== null) {
    if (match.index > cursor) {
      nodes.push(text.slice(cursor, match.index));
    }
    nodes.push(
      <code key={`${keyBase}${seq++}`} className="chat-md-ic">
        {codes[Number(match[1])] ?? ''}
      </code>,
    );
    cursor = placeholderRe.lastIndex;
  }
  if (cursor < text.length) {
    nodes.push(text.slice(cursor));
  }
  return nodes;
}

/** 单行行内解析:摘码 → **粗体** / [文字](http(s) 链接) → 回填行内码。 */
function renderInline(src: string, keyBase: string): ReactNode[] {
  const codes: string[] = [];
  const text = protectInlineCodes(src, codes);
  const nodes: ReactNode[] = [];
  const tokenRe = /\*\*([^*]+)\*\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
  let cursor = 0;
  let seq = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > cursor) {
      for (const node of restoreInlineCodes(text.slice(cursor, match.index), codes, `${keyBase}t${seq++}-`)) {
        nodes.push(node);
      }
    }
    if (match[1] !== undefined) {
      nodes.push(
        <b key={`${keyBase}b${seq++}`}>{restoreInlineCodes(match[1], codes, `${keyBase}bc${seq}-`)}</b>,
      );
    } else {
      nodes.push(
        <a
          key={`${keyBase}a${seq++}`}
          className="chat-md-link"
          href={match[3]}
          target="_blank"
          rel="noopener noreferrer"
        >
          {restoreInlineCodes(match[2] ?? '', codes, `${keyBase}ac${seq}-`)}
        </a>,
      );
    }
    cursor = tokenRe.lastIndex;
  }
  if (cursor < text.length) {
    for (const node of restoreInlineCodes(text.slice(cursor), codes, `${keyBase}t${seq++}-`)) {
      nodes.push(node);
    }
  }
  return nodes;
}

/* ═══════════════ 复制 ═══════════════ */

const COPY_ICON = (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
    <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
  </svg>
);

const CHECK_ICON = (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M20 6 9 17l-5-5" />
  </svg>
);

/** execCommand 兜底复制(老浏览器 / 非 secure context)。 */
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

/** 剪贴板 API + execCommand 兜底;成功回调用于图标变绿勾反馈。 */
function copyText(text: string, onDone: () => void): void {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    navigator.clipboard
      .writeText(text)
      .then(onDone)
      .catch(() => {
        if (fallbackCopyText(text)) {
          onDone();
        }
      });
    return;
  }
  if (fallbackCopyText(text)) {
    onDone();
  }
}

/** 围栏代码块:右上 44px 复制钮,复制成功图标变绿勾 600ms 后回落。 */
function CodeBlock({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    return () => window.clearTimeout(timerRef.current);
  }, []);

  const handleCopy = (): void => {
    copyText(code, () => {
      setCopied(true);
      window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), COPY_RESET_MS);
    });
  };

  return (
    <div className="chat-md-code">
      <button
        type="button"
        className={copied ? 'chat-md-copy copied' : 'chat-md-copy'}
        aria-label={copied ? '已复制' : '复制代码'}
        onClick={handleCopy}
      >
        {copied ? CHECK_ICON : COPY_ICON}
      </button>
      <pre>{code}</pre>
    </div>
  );
}

/* ═══════════════ 块级解析 ═══════════════ */

/**
 * 把 markdown-lite 文本解析为 React 元素树。
 * 返回块级元素数组(带 key),由调用方放进带 pre-wrap 的容器;
 * 容器加 streaming 修饰类后,::after 光标自然落在末行行尾。
 */
export function renderMarkdownLite(text: string): ReactNode {
  const lines = text.split('\n');
  const blocks: ReactNode[] = [];
  let paragraph: string[] = [];
  let seq = 0;

  const flushParagraph = (): void => {
    if (paragraph.length === 0) {
      return;
    }
    const base = `md${seq++}`;
    const content: ReactNode[] = [];
    paragraph.forEach((line, index) => {
      if (index > 0) {
        content.push('\n');
      }
      for (const node of renderInline(line, `${base}l${index}-`)) {
        content.push(node);
      }
    });
    blocks.push(<span key={base}>{content}</span>);
    paragraph = [];
  };

  const collectList = (itemRe: RegExp, tag: 'ul' | 'ol'): void => {
    flushParagraph();
    const base = `md${seq++}`;
    const items: ReactNode[] = [];
    let index = 0;
    while (true) {
      const itemMatch = lines[indexCursor].match(itemRe);
      if (!itemMatch) {
        break;
      }
      items.push(<li key={index}>{renderInline(itemMatch[1], `${base}i${index}-`)}</li>);
      index += 1;
      indexCursor += 1;
    }
    blocks.push(
      tag === 'ul' ? (
        <ul key={base} className="chat-md-ul">{items}</ul>
      ) : (
        <ol key={base} className="chat-md-ol">{items}</ol>
      ),
    );
  };

  let indexCursor = 0;
  while (indexCursor < lines.length) {
    const line = lines[indexCursor];

    // 三反引号围栏:未闭合则渲染到结尾(流式中途安全)
    if (FENCE_LINE_RE.test(line)) {
      flushParagraph();
      const buffer: string[] = [];
      indexCursor += 1;
      while (indexCursor < lines.length && !FENCE_LINE_RE.test(lines[indexCursor])) {
        buffer.push(lines[indexCursor]);
        indexCursor += 1;
      }
      if (indexCursor < lines.length) {
        indexCursor += 1; // 跳过闭合围栏
      }
      blocks.push(<CodeBlock key={`md${seq++}`} code={buffer.join('\n')} />);
      continue;
    }

    if (UL_ITEM_RE.test(line)) {
      collectList(UL_ITEM_RE, 'ul');
      continue;
    }

    if (OL_ITEM_RE.test(line)) {
      collectList(OL_ITEM_RE, 'ol');
      continue;
    }

    const heading = line.match(HEADING_RE);
    if (heading) {
      flushParagraph();
      const base = `md${seq++}`;
      blocks.push(
        <div key={base} className={heading[1].length === 1 ? 'chat-md-h1' : 'chat-md-h2'}>
          {renderInline(heading[2], `${base}t-`)}
        </div>,
      );
      indexCursor += 1;
      continue;
    }

    paragraph.push(line);
    indexCursor += 1;
  }
  flushParagraph();
  return blocks;
}
