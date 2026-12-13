import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AgentMessageItem, UserMessageImage, UserMessageItem } from '../../lib/viewModels';
import { dataUrlFromBase64 } from '../../lib/media';
import { formatRelativeTime } from '../../lib/format';
import { ErrorBoundary, messagePlainTextFallback } from '../ErrorBoundary';
import { renderMarkdownLite } from './markdown';
import { ImageLightbox } from './ImageLightbox';
// 气泡侧图片预览条/操作行样式与灯箱样式同在 ImageLightbox.css(chat.css 归其他子代理,见该文件头注释)
import './ImageLightbox.css';

export interface MessageBubbleProps {
  item: UserMessageItem | AgentMessageItem;
  /**
   * 失败图片 / 失败消息点按重试回调(SA-20/SA-26 接线)。
   * 缺省时重试入口安全无操作:失败缩略图点按无任何效果,消息级失败提示退化为纯文本。
   */
  onRetryImage?: (item: UserMessageItem, image: UserMessageImage) => void;
}

/**
 * 消息气泡(memo:item 引用来自增量聚合器,未受新事件影响的气泡直接跳过重渲染):
 *  - user   右对齐,var(--secondary) 底圆角气泡,纯文本(pre-wrap);
 *           带 images 时气泡内渲染 96px 缩略图预览条(msg-image-strip/msg-image-thumb),
 *           点按缩略图打开全屏 ImageLightbox;失败图/失败消息点按调 onRetryImage;
 *           sendState 为 pending/sending/retrying/failed 时气泡下方有中文状态提示
 *  - agent  左对齐,var(--card) 底 + var(--border) 边框气泡,内容走 renderMarkdownLite;
 *           markdown 解析按 item.text 记忆化,流式期间只有当前气泡重解析;
 *           streaming 时容器带 msg-streaming 修饰类,::after 渲染 2px 流式光标;
 *           非流式时气泡下方渲染操作行(msg-actions):复制全文(成功绿勾 600ms)+ 相对时间
 */
/**
 * markdown 渲染必须发生在独立子组件内部:错误边界只能捕获子树渲染异常,
 * 在父组件 useMemo 里求值抛出会绕过边界直接拖垮整页。
 */
function MarkdownContent({ text }: { text: string }) {
  const rendered = useMemo(() => renderMarkdownLite(text), [text]);
  return <>{rendered}</>;
}

/* ═══════════════ 复制(镜像 markdown.tsx 的剪贴板 API + execCommand 兜底) ═══════════════ */

/** 复制成功绿勾回落时长(与围栏代码块复制一致,补丁 01 取下限 600ms) */
const COPY_RESET_MS = 600;

const COPY_ICON = (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
    <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
  </svg>
);

const CHECK_ICON = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M20 6 9 17l-5-5" />
  </svg>
);

const IMAGE_PLACEHOLDER_ICON = (
  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect width="18" height="18" x="3" y="3" rx="2" ry="2" />
    <circle cx="9" cy="9" r="2" />
    <path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21" />
  </svg>
);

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

/* ═══════════════ 图片契约辅助(viewModels.UserMessageImage ↔ 预览 src) ═══════════════ */

/** data: URL 兜底只允许明确的 image/* 具体子类型;`image/*` 或空 MIME 无法构造有效 data URL。 */
function isConcreteImageMime(mimeType: string): boolean {
  return mimeType.startsWith('image/') && !mimeType.includes('*') && mimeType.length > 'image/'.length;
}

/**
 * 缩略图/灯箱共用的预览地址解析:
 * 优先 previewUrl(通常是 composer 压缩产物持有的 blob: URL,本组件绝不 revoke),
 * 缺省按 `data:${mimeType};base64,${base64}` 构造(走 media.ts 的 dataUrlFromBase64);
 * 两者皆无返回 null,调用方渲染深色占位而非破图。
 */
export function imagePreviewSrc(image: UserMessageImage): string | null {
  if (typeof image.previewUrl === 'string' && image.previewUrl) {
    return image.previewUrl;
  }
  if (typeof image.base64 === 'string' && image.base64 && isConcreteImageMime(image.mimeType)) {
    return dataUrlFromBase64(image.mimeType, image.base64);
  }
  return null;
}

/** 失败判定:图片自身 status/error 标记,或所属消息整体 sendState==='failed'(发送未成功,所有图视同失败)。 */
function imageFailed(item: UserMessageItem, image: UserMessageImage): boolean {
  if (image.status === 'failed') {
    return true;
  }
  if (typeof image.error === 'string' && image.error) {
    return true;
  }
  return item.sendState === 'failed';
}

const NO_IMAGES: UserMessageImage[] = [];

interface ViewerTarget {
  src: string;
  alt: string;
}

/* ═══════════════ 用户消息气泡 ═══════════════ */

function UserMessageBubble({ item, onRetryImage }: { item: UserMessageItem; onRetryImage?: (item: UserMessageItem, image: UserMessageImage) => void }) {
  const [viewerOpen, setViewerOpen] = useState(false);
  // 关闭后保留最后一帧内容:灯箱退出动画期间不能闪空(open=false 但仍在淡出)
  const [viewer, setViewer] = useState<ViewerTarget | null>(null);

  const images = item.images ?? NO_IMAGES;
  const sendState = item.sendState;
  const failed = sendState === 'failed';
  const sending = sendState === 'pending' || sendState === 'sending' || sendState === 'retrying';

  const handleCloseViewer = useCallback(() => {
    setViewerOpen(false);
  }, []);

  const openViewer = useCallback((image: UserMessageImage) => {
    const src = imagePreviewSrc(image);
    if (!src) {
      return; // 无预览数据时不开灯箱(缩略图位置已是占位符)
    }
    setViewer({ src, alt: image.name || '消息图片' });
    setViewerOpen(true);
  }, []);

  const bubbleClass = [
    'msg-bubble',
    sending ? 'msg-bubble-sending' : '',
    failed ? 'msg-bubble-failed' : '',
  ]
    .filter(Boolean)
    .join(' ');

  function renderThumb(image: UserMessageImage, index: number) {
    const thumbFailed = imageFailed(item, image);
    const src = imagePreviewSrc(image);
    const retryable = thumbFailed && typeof onRetryImage === 'function';
    const name = image.name || `图片 ${index + 1}`;
    const ariaLabel = thumbFailed
      ? retryable
        ? `点按重试发送${name}`
        : `${name}发送失败`
      : `查看${name}`;
    const className = thumbFailed ? 'msg-image-thumb msg-image-thumb-failed' : 'msg-image-thumb';

    function handleClick() {
      if (thumbFailed) {
        // 无回调时安全无操作(aria-disabled 已向辅助技术声明)
        if (retryable && onRetryImage) {
          onRetryImage(item, image);
        }
        return;
      }
      openViewer(image);
    }

    return (
      <button
        type="button"
        key={image.id || index}
        className={className}
        aria-label={ariaLabel}
        aria-disabled={thumbFailed && !retryable ? true : undefined}
        onClick={handleClick}
      >
        {src ? (
          <img src={src} alt="" draggable={false} loading="lazy" decoding="async" />
        ) : (
          <span className="msg-image-thumb-ph" aria-hidden="true">
            {IMAGE_PLACEHOLDER_ICON}
            <span>图片</span>
          </span>
        )}
        {thumbFailed ? (
          <span className="msg-image-thumb-badge" aria-hidden="true">
            <span className="msg-image-thumb-badge-text">{retryable ? '点按重试' : '发送失败'}</span>
          </span>
        ) : null}
      </button>
    );
  }

  /* 消息级发送状态提示:发送中纯文本;失败且有图可重试时渲染 44px 胶囊重试钮 */
  function renderSendState() {
    if (!sendState || sendState === 'sent') {
      return null;
    }
    if (!failed) {
      const hint = sendState === 'pending' ? '等待发送…' : sendState === 'retrying' ? '重试发送中…' : '发送中…';
      return <div className="msg-send-state">{hint}</div>;
    }
    const firstFailedImage = images.find((image) => imageFailed(item, image));
    const retryImage = firstFailedImage ?? images[0];
    const retryable = typeof onRetryImage === 'function' && retryImage !== undefined;
    const label = item.error ? `发送失败:${item.error}` : '发送失败';
    if (!retryable) {
      return (
        <div className="msg-send-state msg-send-state-failed" title={item.error}>
          {label}
        </div>
      );
    }
    return (
      <button
        type="button"
        className="msg-send-retry"
        title={item.error}
        aria-label={`${label},点按重试`}
        onClick={() => {
          if (onRetryImage && retryImage) {
            onRetryImage(item, retryImage);
          }
        }}
      >
        {label},点按重试
      </button>
    );
  }

  return (
    <div className="msg-row msg-user">
      <div className={bubbleClass}>
        {item.text}
        {images.length > 0 ? (
          <div className={item.text ? 'msg-image-strip' : 'msg-image-strip msg-image-strip-solo'} role="group" aria-label="图片附件">
            {images.map((image, index) => renderThumb(image, index))}
          </div>
        ) : null}
      </div>
      {renderSendState()}
      <ImageLightbox open={viewerOpen} src={viewer?.src ?? ''} alt={viewer?.alt ?? ''} onClose={handleCloseViewer} />
    </div>
  );
}

/* ═══════════════ 代理消息操作行(复制全文 + 相对时间) ═══════════════ */

function AgentActions({ text, ts }: { text: string; ts: number }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    return () => window.clearTimeout(timerRef.current);
  }, []);

  function handleCopy() {
    copyText(text, () => {
      setCopied(true);
      window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), COPY_RESET_MS);
    });
  }

  return (
    <div className="msg-actions">
      <button
        type="button"
        className={copied ? 'msg-action-btn copied' : 'msg-action-btn'}
        aria-label={copied ? '已复制' : '复制全文'}
        title={copied ? '已复制' : '复制全文'}
        disabled={!text}
        onClick={handleCopy}
      >
        {copied ? CHECK_ICON : COPY_ICON}
      </button>
      <span className="msg-action-time">{formatRelativeTime(ts)}</span>
    </div>
  );
}

/* ═══════════════ 代理消息气泡 ═══════════════ */

function AgentMessageBubble({ item }: { item: AgentMessageItem }) {
  return (
    <div className="msg-row msg-agent">
      <div className={item.streaming ? 'msg-bubble msg-md msg-streaming' : 'msg-bubble msg-md'}>
        <ErrorBoundary resetKeys={[item.text]} fallback={messagePlainTextFallback(item.text)}>
          <MarkdownContent text={item.text} />
        </ErrorBoundary>
      </div>
      {!item.streaming ? <AgentActions text={item.text} ts={item.ts} /> : null}
    </div>
  );
}

function MessageBubbleInner({ item, onRetryImage }: MessageBubbleProps) {
  if (item.type === 'user_message') {
    return <UserMessageBubble item={item} onRetryImage={onRetryImage} />;
  }
  return <AgentMessageBubble item={item} />;
}

/** memo 包裹:仅当 item 引用变化(被新事件命中)时重渲染,流式光标/呼吸行只影响受影响气泡。 */
export const MessageBubble = memo(MessageBubbleInner);
