import { useCallback } from 'react';
import { ApprovalCard } from '../components/approval/ApprovalCard';
import { ChatComposer } from '../components/composer/ChatComposer';
import { ChatStream } from '../components/chat/ChatStream';
import { TurnStatusBar } from '../components/turn/TurnStatusBar';
import type { SourceStatus } from '../lib/engine';
import type { HostSummary, SessionRecord } from '../lib/types';
import type { ApprovalItem, ChatViewModel } from '../lib/viewModels';

export interface ChatViewProps {
  host: HostSummary;
  session: SessionRecord;
  vm: ChatViewModel;
  status: SourceStatus;
  responding: boolean;
  modes: { id: string; label: string }[];
  onBack: () => void;
  onOpenSettings: () => void;
  onSend: (text: string) => void;
  onStop: () => void;
  onSetMode: (modeId: string) => void;
  onSetConfig: (optionId: string, valueId: string) => void;
  onRespond: (item: ApprovalItem, optionId: string) => void;
  onNotify: (message: string) => void;
}

/** 聊天视图:顶栏 + 审批横幅 + 消息流 + turn 状态条 + 输入区(设计 §6.1 单栏结构)。 */
export function ChatView(props: ChatViewProps) {
  const { host, session, vm, status, responding, modes, onBack, onOpenSettings, onSend, onStop, onSetMode, onSetConfig, onRespond, onNotify } = props;

  /* 回调稳定化(M1-b):ChatStream 已 memo 化,传给它的回调引用不变时,
     未受事件影响的整棵消息流子树可跳过重渲染。
     - handleLoadEarlier / renderApproval 均按依赖记忆化;
     - renderApproval 内 ApprovalCard 的 item 引用来自聚合器(未受影响时不变),
       busy/onRespond 引用稳定,审批卡在流式期间不必重渲染。 */
  const handleLoadEarlier = useCallback(() => {
    onNotify('没有更早的消息了。');
  }, [onNotify]);

  const renderApproval = useCallback(
    (item: ApprovalItem) => <ApprovalCard item={item} busy={responding} onRespond={onRespond} />,
    [responding, onRespond],
  );

  return (
    <div className="chat-root">
      <header className="chat-head">
        <button type="button" className="chat-head-btn" aria-label="返回会话列表" onClick={onBack}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M19 12H5M12 19l-7-7 7-7" />
          </svg>
        </button>
        <div className="chat-head-main">
          <div className="chat-head-title">{vm.sessionTitle ?? session.title ?? '未命名会话'}</div>
          <div className="chat-head-sub">
            {host.name}
            {host.online ? '' : ' · 离线'}
          </div>
        </div>
        <button type="button" className="chat-head-btn" aria-label="会话设置" onClick={onOpenSettings}>
          <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
          </svg>
        </button>
      </header>
      {vm.pendingApproval ? <div className="chat-approval-bar" role="status" aria-label="代理等待审批" /> : null}
      <ChatStream
        key={session.id}
        items={vm.items}
        hasEarlier={false}
        loadingEarlier={false}
        turnActive={vm.turnActive}
        onLoadEarlier={handleLoadEarlier}
        renderApproval={renderApproval}
      />
      <TurnStatusBar
        turnActive={vm.turnActive}
        awaitingApproval={Boolean(vm.pendingApproval)}
        backoff={status === 'backoff'}
        usage={vm.usage}
        interrupted={session.status === 'interrupted'}
      />
      <ChatComposer
        sessionId={session.id}
        busy={vm.turnActive}
        offline={!host.online}
        modeId={vm.modeId}
        modes={modes}
        configOptions={vm.configOptions}
        onSend={onSend}
        onStop={onStop}
        onSetMode={onSetMode}
        onSetConfig={onSetConfig}
        onNotify={onNotify}
      />
    </div>
  );
}

export default ChatView;
