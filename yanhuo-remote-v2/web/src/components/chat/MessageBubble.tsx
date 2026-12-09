import { memo, useMemo } from 'react';
import type { AgentMessageItem, UserMessageItem } from '../../lib/viewModels';
import { renderMarkdownLite } from './markdown';

export interface MessageBubbleProps {
  item: UserMessageItem | AgentMessageItem;
}

/**
 * 消息气泡(memo:item 引用来自增量聚合器,未受新事件影响的气泡直接跳过重渲染):
 *  - user   右对齐,var(--secondary) 底圆角气泡,纯文本(pre-wrap)
 *  - agent  左对齐,var(--card) 底 + var(--border) 边框气泡,内容走 renderMarkdownLite;
 *           markdown 解析按 item.text 记忆化,流式期间只有当前气泡重解析;
 *           streaming 时容器带 msg-streaming 修饰类,::after 渲染 2px 流式光标
 */
function MessageBubbleInner({ item }: MessageBubbleProps) {
  const rendered = useMemo(
    () => (item.type === 'agent_message' ? renderMarkdownLite(item.text) : null),
    [item.type, item.text],
  );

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
        {rendered}
      </div>
    </div>
  );
}

/** memo 包裹:仅当 item 引用变化(被新事件命中)时重渲染,流式光标/呼吸行只影响受影响气泡。 */
export const MessageBubble = memo(MessageBubbleInner);
