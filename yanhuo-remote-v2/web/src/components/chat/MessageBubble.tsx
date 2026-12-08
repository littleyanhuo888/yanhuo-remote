import type { AgentMessageItem, UserMessageItem } from '../../lib/viewModels';
import { renderMarkdownLite } from './markdown';

export interface MessageBubbleProps {
  item: UserMessageItem | AgentMessageItem;
}

/**
 * 消息气泡:
 *  - user   右对齐,var(--secondary) 底圆角气泡,纯文本(pre-wrap)
 *  - agent  左对齐,var(--card) 底 + var(--border) 边框气泡,内容走 renderMarkdownLite;
 *           streaming 时容器带 msg-streaming 修饰类,::after 渲染 2px 流式光标
 */
export function MessageBubble({ item }: MessageBubbleProps) {
  if (item.type === 'user_message') {
    return (
      <div className="msg-row msg-user">
        <div className="msg-bubble">{item.text}</div>
      </div>
    );
  }
  return (
    <div className="msg-row msg-agent">
      <div className={item.streaming ? 'msg-bubble msg-md msg-streaming' : 'msg-bubble msg-md'}>
        {renderMarkdownLite(item.text)}
      </div>
    </div>
  );
}
