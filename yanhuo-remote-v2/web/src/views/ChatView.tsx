import { useCallback, useEffect, useRef, useState } from 'react';
import { ApprovalCard } from '../components/approval/ApprovalCard';
import {
  ElicitationCard,
  type ElicitationDecision,
} from '../components/approval/ElicitationCard';
import { PendingApprovalBanner } from '../components/attention/PendingApprovalBanner';
import { ChatComposer } from '../components/composer/ChatComposer';
import { ChatStream } from '../components/chat/ChatStream';
import { TurnStatusBar } from '../components/turn/TurnStatusBar';
import type { SourceStatus } from '../lib/engine';
import type { ImageAttachment } from '../lib/media';
import type { HostSummary, SessionRecord } from '../lib/types';
import type { ApprovalItem, ChatViewModel, ConfigOption, ToolItem, UserMessageImage, UserMessageItem } from '../lib/viewModels';

export interface ChatViewProps {
  host: HostSummary;
  session: SessionRecord;
  vm: ChatViewModel;
  status: SourceStatus;
  responding: boolean;
  modes: { id: string; label: string }[];
  /** P1-7:可覆盖 vm.configOptions(子代理会话由 App 合成模型/推理力度项)。 */
  configOptions?: ConfigOption[];
  onBack: () => void;
  onOpenSession?: (sessionId: string) => void;
  /** 返回主代理会话专用:P2-2 要求 replaceState 改写历史条目,避免返回键循环。 */
  onOpenParentSession?: (sessionId: string) => void;
  onOpenSettings: () => void;
  onSend: (text: string, images?: ImageAttachment[]) => void;
  onStop: () => void;
  onSetMode: (modeId: string) => void;
  onSetConfig: (optionId: string, valueId: string) => void;
  onRespond: (item: ApprovalItem, optionId: string) => void;
  /** elicitation(带 form 的审批)回答回调;缺省时 form 审批降级走 ApprovalCard(多数选项不适用,但绝不丢卡)。 */
  onRespondElicitation?: (item: ApprovalItem, decision: ElicitationDecision) => void;
  /** 队列操作条(PromptQueueBar)渲染槽,由 App 构造后传入;渲染于 composer 正上方。 */
  queueBar?: React.ReactNode;
  onNotify: (message: string) => void;
  /* ═══════ SA-26 接线:分页/blob/审批栈/工具入口 ═══════ */
  /** 时间线最旧 seq 之前是否还有更早历史(journal.before 翻页按钮依据)。 */
  hasEarlier?: boolean;
  /** 向上翻页进行中;为 true 时 ChatStream 显示骨架并禁用重复点击。 */
  loadingEarlier?: boolean;
  /** 向上翻一页:journal.before 结果由 App prepend 进聚合器。 */
  onLoadEarlier?: () => void;
  /** blob-backed 工具输出的按需物化(journal.blob 分页拉取后由 App 水化聚合器)。 */
  onLoadBlob?: (item: ToolItem) => void | Promise<void>;
  /** 失败图片/失败用户消息的重试回调。 */
  onRetryImage?: (item: UserMessageItem, image: UserMessageImage) => void;
  /** 取消审批请求(hostd approvals.cancel)。 */
  onCancelApproval?: (item: ApprovalItem) => void;
  /** 深链传入的审批定位目标;一旦出现于时间线即滚动定位并闪烁高亮。 */
  deepLinkApprovalId?: string;
  /** 头部 Git Diff 入口;缺省时按钮不渲染(演示降级由 App 决定给提示或不传)。 */
  onOpenGitDiff?: () => void;
  /** 头部终端入口(CloudTerminalSheet);缺省时按钮不渲染。 */
  onOpenTerminal?: () => void;
  /** 头部文件浏览入口(CloudFilesSheet);缺省时按钮不渲染。 */
  onOpenFiles?: () => void;
  /** 头部子代理检查器入口(SubagentInspectorSheet);缺省时按钮不渲染。 */
  onOpenSubagents?: () => void;
  /** 透传给 composer 的外部文本插入请求(文件 sheet 路径引用)。 */
  composerInsertion?: { text: string; nonce: number };
  /** 插入消费确认透传(composer 追加后上层应清除 composerInsertion,防 remount 重放)。 */
  onInsertionConsumed?: () => void;
  /** 头部通知设置入口;同上。 */
  onOpenNotifySettings?: () => void;
  /** 为 true 时(如展示本地缓存快照期间)禁用审批按钮与取消审批。 */
  approvalsDisabled?: boolean;
}

/** 定位闪烁驻留:略长于 ApprovalCard 的 1.5s 驻留期,过期回落 false 以便再次触发。 */
const HIGHLIGHT_DWELL_MS = 1800;
/** 深链目标等待时间线出现的上限;历史分页很长时审批可能确实不在已加载窗口内。 */
const LOCATE_TIMEOUT_MS = 12_000;

/** 选择器转义:CSS.escape 缺失的老 WebView 退化为一以致不可能命中的查询(放弃定位,不抛异常)。 */
function escapeSelector(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\\]\[]/g, '');
}

function smoothScrollBehavior(): ScrollBehavior {
  if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    return 'auto';
  }
  return 'smooth';
}

const gitIcon = (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="6" cy="6" r="3" />
    <circle cx="6" cy="18" r="3" />
    <circle cx="18" cy="6" r="3" />
    <path d="M6 9v6" />
    <path d="M15.5 6.5 8 14" />
  </svg>
);

const bellIcon = (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
    <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
  </svg>
);

const terminalIcon = (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M4 17l6-5-6-5" />
    <path d="M12 19h8" />
  </svg>
);

const filesIcon = (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
  </svg>
);

const subagentsIcon = (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="12" cy="5" r="2.5" />
    <circle cx="5" cy="18" r="2.5" />
    <circle cx="19" cy="18" r="2.5" />
    <path d="M12 7.5v4l-5.5 4.5M12 11.5l5.5 4.5" />
  </svg>
);

/** 聊天视图:顶栏 + 审批横幅 + 消息流 + turn 状态条 + 输入区(设计 §6.1 单栏结构)。 */
export function ChatView(props: ChatViewProps) {
  const {
    host,
    session,
    vm,
    status,
    responding,
    modes,
    configOptions,
    onBack,
    onOpenSession,
    onOpenParentSession,
    onOpenSettings,
    onSend,
    onStop,
    onSetMode,
    onSetConfig,
    onRespond,
    onRespondElicitation,
    queueBar,
    onNotify,
    hasEarlier = false,
    loadingEarlier = false,
    onLoadEarlier,
    onLoadBlob,
    onRetryImage,
    onCancelApproval,
    deepLinkApprovalId,
    onOpenGitDiff,
    onOpenTerminal,
    onOpenFiles,
    onOpenSubagents,
    composerInsertion,
    onInsertionConsumed,
    onOpenNotifySettings,
    approvalsDisabled = false,
  } = props;

  const rootRef = useRef<HTMLDivElement | null>(null);

  /* ═══════ 审批定位器:横幅「点击定位」与深链 approvalId 共用的滚动+闪烁状态机 ═══════
   * locateTarget 是待定位标识(approvalId 或 item.key);一旦目标出现在已渲染时间线,
   * scrollIntoView 并把 highlightedId 置为它在驻留期内闪烁,随后回落 undefined
   * (ApprovalCard 需要 false→true 沿才能重触发)。目标迟迟不出现(深链审批不在
   * 已加载历史窗口)时 12s 后放弃,不无限等待。 */
  const [locateTarget, setLocateTarget] = useState<string | undefined>(undefined);
  const [highlightedId, setHighlightedId] = useState<string | undefined>(undefined);
  const locateDeadlineRef = useRef(0);
  const highlightTimerRef = useRef<number | undefined>(undefined);
  const deepLinkConsumedRef = useRef<string | undefined>(undefined);

  const clearHighlightTimer = useCallback(() => {
    if (highlightTimerRef.current !== undefined) {
      window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = undefined;
    }
  }, []);

  useEffect(() => clearHighlightTimer, [clearHighlightTimer]);

  /* 深链目标进入定位器:同一次会话内同一 approvalId 只自动消费一次(用户随后可手动再定位)。 */
  useEffect(() => {
    if (!deepLinkApprovalId || deepLinkConsumedRef.current === deepLinkApprovalId) {
      return;
    }
    deepLinkConsumedRef.current = deepLinkApprovalId;
    locateDeadlineRef.current = Date.now() + LOCATE_TIMEOUT_MS;
    setLocateTarget(deepLinkApprovalId);
  }, [deepLinkApprovalId]);

  /* 定位执行:目标出现即滚动+闪烁;未出现则等下一批事件重试。 */
  useEffect(() => {
    if (!locateTarget) {
      return undefined;
    }
    const match = vm.items.find(
      (item): item is ApprovalItem => item.type === 'approval' && (item.approvalId === locateTarget || item.key === locateTarget),
    );
    if (!match) {
      if (locateDeadlineRef.current !== 0 && Date.now() > locateDeadlineRef.current) {
        setLocateTarget(undefined);
      }
      return undefined;
    }
    const root = rootRef.current;
    let element: Element | null = null;
    try {
      // key 始终唯一;legacy approvalId 为空时若先查 data-approval-id,可能命中另一张空 id 审批卡。
      element = root?.querySelector(`[data-approval-key="${escapeSelector(match.key)}"]`) ?? null;
    } catch {
      element = null;
    }
    if (!element) {
      // 长列表窗口裁剪可能暂未挂载该行;下次渲染再试,同一 deadline 约束。
      if (locateDeadlineRef.current !== 0 && Date.now() > locateDeadlineRef.current) {
        setLocateTarget(undefined);
      }
      return undefined;
    }
    element.scrollIntoView({ block: 'center', behavior: smoothScrollBehavior() });
    clearHighlightTimer();
    // legacy 审批可能无 approvalId:回退 key(ChatStream 按 approvalId 或 key 双路匹配高亮)。
    setHighlightedId(match.approvalId || match.key);
    setLocateTarget(undefined);
    highlightTimerRef.current = window.setTimeout(() => {
      highlightTimerRef.current = undefined;
      setHighlightedId(undefined);
    }, HIGHLIGHT_DWELL_MS);
    return undefined;
  }, [locateTarget, vm.items, clearHighlightTimer]);

  /* 横幅点击:定位最近一条待决审批(数组尾=最新);无待决时横幅本就不渲染。 */
  const handleLocatePending = useCallback(() => {
    const pending = vm.pendingApprovals;
    const latest = pending.length > 0 ? pending[pending.length - 1] : null;
    if (!latest) {
      return;
    }
    locateDeadlineRef.current = Date.now() + LOCATE_TIMEOUT_MS;
    // 同一目标重复定位:先清空再高亮,靠 highlightedId 的回落沿重触发闪烁。
    clearHighlightTimer();
    setHighlightedId(undefined);
    setLocateTarget(latest.approvalId || latest.key);
  }, [vm.pendingApprovals, clearHighlightTimer]);

  /* 回调稳定化(M1-b):ChatStream 已 memo 化,传给它的回调引用不变时,
     未受事件影响的整棵消息流子树可跳过重渲染。
     - handleLoadEarlier / renderApproval 均按依赖记忆化;
     - renderApproval 内 ApprovalCard 的 item 引用来自聚合器(未受影响时不变),
       busy/onRespond 引用稳定,审批卡在流式期间不必重渲染。
     ChatStream 会把 queueCount/highlighted/onCancel 经 clone 透传注入该卡片,
     因此这里只需渲染基础三件套。 */
  const handleLoadEarlier = useCallback(() => {
    if (onLoadEarlier) {
      onLoadEarlier();
    }
  }, [onLoadEarlier]);

  const renderApproval = useCallback(
    (item: ApprovalItem) =>
      item.form && onRespondElicitation ? (
        <ElicitationCard
          item={item}
          disabled={responding || approvalsDisabled}
          queueCount={vm.pendingApprovals.length > 1 ? vm.pendingApprovals.length : undefined}
          onRespond={onRespondElicitation}
        />
      ) : (
        <ApprovalCard item={item} busy={responding || approvalsDisabled} onRespond={onRespond} />
      ),
    [responding, approvalsDisabled, onRespond, onRespondElicitation, vm.pendingApprovals.length],
  );

  const pendingCount = vm.pendingApprovals.length;

  return (
    <div className="chat-root" ref={rootRef}>
      <header className="chat-head">
        <button type="button" className="chat-head-btn" aria-label="返回会话列表" onClick={onBack}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M19 12H5M12 19l-7-7 7-7" />
          </svg>
        </button>
        <div className="chat-head-main">
          <div className="chat-head-title">{vm.sessionTitle ?? session.title ?? '未命名会话'}</div>
          {session.parentSessionId && (onOpenParentSession ?? onOpenSession) ? <button type="button" className="chat-parent-link" onClick={() => (onOpenParentSession ?? onOpenSession)!(session.parentSessionId!)}>返回主代理会话</button> : null}
          <div className="chat-head-sub">
            {session.profileId.startsWith('subagent:') ? `子代理 · ${session.subagentRoleId ?? session.profileId.slice(9)} · ${session.activeModel ?? '默认模型'}` : host.name}
            {host.online ? '' : ' · 离线'}
          </div>
        </div>
        {onOpenGitDiff ? (
          <button type="button" className="chat-head-btn" aria-label="Git 变更" title="Git 变更" onClick={onOpenGitDiff}>
            {gitIcon}
          </button>
        ) : null}
        {onOpenTerminal ? (
          <button type="button" className="chat-head-btn" aria-label="终端" title="终端" onClick={onOpenTerminal}>
            {terminalIcon}
          </button>
        ) : null}
        {onOpenFiles ? (
          <button type="button" className="chat-head-btn" aria-label="文件" title="文件" onClick={onOpenFiles}>
            {filesIcon}
          </button>
        ) : null}
        {onOpenSubagents ? (
          <button type="button" className="chat-head-btn" aria-label="子代理" title="子代理" onClick={onOpenSubagents}>
            {subagentsIcon}
          </button>
        ) : null}
        {onOpenNotifySettings ? (
          <button type="button" className="chat-head-btn" aria-label="通知设置" title="通知设置" onClick={onOpenNotifySettings}>
            {bellIcon}
          </button>
        ) : null}
        <button type="button" className="chat-head-btn" aria-label="会话设置" onClick={onOpenSettings}>
          <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06-.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
          </svg>
        </button>
      </header>
      <PendingApprovalBanner count={pendingCount} onClick={handleLocatePending} />
      <ChatStream
        key={session.id}
        items={vm.items}
        hasEarlier={hasEarlier}
        loadingEarlier={loadingEarlier}
        turnActive={vm.turnActive}
        onLoadEarlier={handleLoadEarlier}
        onOpenSubagent={onOpenSession}
        renderApproval={renderApproval}
        onLoadBlob={onLoadBlob}
        onRetryImage={onRetryImage}
        highlightedApprovalId={highlightedId}
        approvalQueueCount={pendingCount > 0 ? pendingCount : undefined}
        onCancelApproval={approvalsDisabled ? undefined : onCancelApproval}
      />
      <TurnStatusBar
        turnActive={vm.turnActive}
        awaitingApproval={Boolean(vm.pendingApproval)}
        backoff={status === 'backoff'}
        usage={vm.usage}
        interrupted={session.status === 'interrupted'}
      />
      {queueBar}
      <ChatComposer
        sessionId={session.id}
        busy={vm.turnActive}
        offline={!host.online}
        modeId={vm.modeId}
        modes={modes}
        configOptions={configOptions ?? vm.configOptions}
        availableCommands={vm.availableCommands}
        insertion={composerInsertion}
        onInsertionConsumed={onInsertionConsumed}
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
