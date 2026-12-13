import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ErrorBoundary } from './components/ErrorBoundary';
import { UpdateBanner } from './components/UpdateBanner';
import { NewSessionSheet } from './components/sheets/NewSessionSheet';
import { SubagentRolesSheet } from './components/sheets/SubagentRolesSheet';
import { SettingsSheet } from './components/sheets/SettingsSheet';
import { GitDiffSheet } from './components/sheets/GitDiffSheet';
import { NotifySettingsSheet } from './components/sheets/NotifySettingsSheet';
import { UsageStatsSheet } from './components/sheets/UsageStatsSheet';
import { callHostRpc, deleteHost, listHosts, renameHost, toErrorMessage, type ConnectionSettings } from './lib/api';
import { MockEventSource, type ChatEventSource, type ChatSourceCallbacks, type SourceStatus } from './lib/engine';
import { HistoryLoader } from './lib/historyLoader';
import { getSharedSessionCache } from './lib/idbCache';
import { RealtimeEventSource } from './lib/realtime';
import { clearCloudChatCursor, CloudChatEventSource, type CloudLiveTextUpdate } from './lib/cloudChatTransport';
import { CloudUserEventsClient, cloudSettingsFromAccount, consumeOAuthCallbackFromLocation, exchangeOAuthTicketAuto, isCloudSettings, signOutCloud } from './lib/controlCloud';
import { AppUpdater, emptyAppUpdateSnapshot, type AppUpdateSnapshot } from './lib/appUpdater';
import { readDeepLinkTarget } from './lib/deepLink';
import type { ImageAttachment } from './lib/media';
import { clearConnectionSettings, listRelayProfiles, loadConnectionSettings, saveConnectionSettings, saveLastCwd } from './lib/storage';
import type {
  AgentStatus,
  FSListResult,
  GitDiffFileSummary,
  HostSummary,
  JournalEvent,
  NotifyConfig,
  NotifyConfigPatch,
  NotifyTestResult,
  ProviderSummary,
  ProvidersResult,
  RpcMethod,
  SessionRecord,
  SessionsDebugResult,
  StatsUsageResult,
  SubagentRole,
  SubagentRolesResult,
  WorkspaceGitDiffResult,
  WorkspaceGitStatusResult,
  WorkspaceSummary,
} from './lib/types';
import { isAgentStatusArray, isSessionRecordArray } from './lib/types';
import {
  ChatAggregator,
  emptyChatViewModel,
  type AgentMessageItem,
  type ApprovalItem,
  type ChatViewModel,
  type ConfigOption,
  type ThoughtItem,
  type ToolItem,
  type UserMessageImage,
  type UserMessageItem,
  type UserMessageSendState,
} from './lib/viewModels';
import { useEdgeSwipeBack } from './hooks/useEdgeSwipeBack';
import ChatView from './views/ChatView';
import ConnectSheet from './views/ConnectSheet';
import HostsView from './views/HostsView';
import PairSheet from './views/PairSheet';
import SessionsView from './views/SessionsView';

/* ═══════════════════════════ 常量与演示数据 ═══════════════════════════ */

const MODES = [
  { id: 'default', label: '默认' },
  { id: 'plan', label: '计划' },
  { id: 'acceptEdits', label: '接受编辑' },
  { id: 'bypassPermissions', label: '免审批' },
];

const DEMO_HOSTS: HostSummary[] = [
  { id: 'demo-host-1', name: '演示主机 · 本机', online: true, lastSeen: new Date().toISOString() },
  { id: 'demo-host-2', name: '演示主机 · 离线样例', online: false, lastSeen: new Date(Date.now() - 3_600_000).toISOString() },
];

const DEMO_AGENTS: AgentStatus[] = [
  { id: 'claude', label: 'Claude Code', binary: 'claude', installed: true, driverTier: 1 },
  { id: 'codex', label: 'Codex CLI', binary: 'codex', installed: true, driverTier: 1 },
  { id: 'gemini', label: 'Gemini CLI', binary: 'gemini', installed: true, driverTier: 1 },
  { id: 'opencode', label: 'OpenCode', binary: 'opencode', installed: false, driverTier: 2 },
];

const DEMO_PROVIDERS: ProviderSummary[] = [
  { id: 'demo-openai', name: '演示 OpenAI 网关', protocol: 'openai', baseUrl: 'https://api.example.com', enabled: true, defaultModel: 'gpt-demo', models: [{ id: 'gpt-demo' }, { id: 'gpt-demo-mini' }], hasApiKey: true, apiKeyHint: 'demo' },
  { id: 'demo-anthropic', name: '演示 Anthropic 网关', protocol: 'anthropic', baseUrl: 'https://anthropic.example.com', enabled: true, defaultModel: 'claude-demo', models: [{ id: 'claude-demo' }], hasApiKey: true, apiKeyHint: 'demo' },
];
function demoRolesSeed(): SubagentRole[] {
  const base = { systemPrompt: '', defaultEffort: 'medium', maxSteps: 20, builtin: true, enabled: true, updatedAt: Date.now() };
  return [
    { ...base, id: 'explore', name: '代码检索与调研', description: '搜索代码库、追踪调用链。', defaultModel: 'demo-openai::gpt-demo-mini', toolPolicy: 'read_only', allowedTools: ['read_file','list_dir','glob_files','grep_files'] },
    { ...base, id: 'coder', name: '编码实现与重构', description: '独立实现、重构并验证。', defaultModel: 'demo-openai::gpt-demo', toolPolicy: 'workspace_write', allowedTools: ['read_file','edit_file','write_file','run_command'] },
    { ...base, id: 'reviewer', name: '代码审查与验证', description: '交叉审查改动与缺陷。', defaultModel: 'demo-anthropic::claude-demo', defaultEffort: 'high', toolPolicy: 'read_only', allowedTools: ['read_file','git_inspect'] },
  ];
}
function demoSessionsSeed(): Record<string, SessionRecord[]> {
  const now = Date.now();
  return {
    'demo-host-1': [
      {
        id: 'demo-s-1',
        workspaceId: 'default',
        profileId: 'claude',
        title: '远程调试会话',
        status: 'active',
        lastSeq: 0,
        createdAt: now - 7_200_000,
        updatedAt: now - 600_000,
      },
      {
        id: 'demo-s-2',
        workspaceId: 'default',
        profileId: 'codex',
        title: '构建产物清理',
        status: 'interrupted',
        lastSeq: 0,
        createdAt: now - 86_400_000,
        updatedAt: now - 7_200_000,
      },
    ],
    'demo-host-2': [],
  };
}

function createCommandId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID();
  }
  return `web-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

interface View {
  name: 'hosts' | 'sessions' | 'chat';
  hostId?: string;
  sessionId?: string;
}

/** history.pushState 携带的视图快照(应用内导航写入历史条目的 state)。 */
interface HistoryState {
  root?: boolean;
  view?: View;
  prevView?: View;
}

/** 视图层级深度:主机 0 / 会话 1 / 聊天 2;popstate 回放时据此判定进入动画方向。 */
function viewDepth(candidate: View): number {
  if (candidate.name === 'chat') {
    return 2;
  }
  if (candidate.name === 'sessions') {
    return 1;
  }
  return 0;
}

/** 启动模式:有完整 Relay 配置走真实模式,否则演示(行为与旧内联初始化一致)。 */
function initialMode(): 'demo' | 'real' {
  const saved = loadConnectionSettings();
  if (isCloudSettings(saved) && saved.relayUrl) {
    return 'real';
  }
  return saved.relayUrl && saved.ownerToken ? 'real' : 'demo';
}

/** manifest shortcuts 声明的 ?view= 参数(挂载时解析一次)。 */
function readViewParam(): string | null {
  try {
    return new URLSearchParams(window.location.search).get('view');
  } catch {
    return null;
  }
}

/**
 * 初始视图:仅 hosts/sessions 两种合法值,其他一律忽略回落 hosts
 * (刷新后落在当前 URL 的兜底;chat 不可深链)。
 * sessions 快捷方式在挂载时用可解析的主机进入会话列表:
 * 演示模式取首个在线演示主机;真实模式主机尚未加载(空列表),回落 hosts。
 */
function initialView(startMode: 'demo' | 'real'): View {
  if (readViewParam() !== 'sessions') {
    return { name: 'hosts' };
  }
  const pool = startMode === 'demo' ? DEMO_HOSTS : [];
  const host = pool.find((item) => item.online) ?? pool[0];
  return host ? { name: 'sessions', hostId: host.id } : { name: 'hosts' };
}

interface Toast {
  id: number;
  text: string;
  show: boolean;
}

interface HostSubagentConfig {
  roles: SubagentRole[];
  providers: ProviderSummary[];
  fallback: string;
  busy?: boolean;
  error?: string;
  /** 首次成功拉取后置位:进入子代理会话时据此决定是否需要补载。 */
  loaded?: boolean;
}

const EMPTY_SUBAGENT_CONFIG: HostSubagentConfig = { roles: [], providers: [], fallback: '' };

/* ═══════════════════════════ SA-26 接线辅助类型 ═══════════════════════════ */

/**
 * 乐观发送条目:文本+图片在 RPC 往返期间先上屏。
 * commandId 在重试间保持稳定 —— 网络结果不确定时用同一 commandId 重发,
 * hostd dedupe 保证不会重复落 journal;echo(user_prompt 事件)到达后按
 * 文本+图片数匹配,乐观条目随即退场。
 */
interface OptimisticSend {
  localId: string;
  commandId: string;
  hostId: string;
  sessionId: string;
  text: string;
  images: UserMessageImage[];
  ts: number;
  sendState: UserMessageSendState;
  error?: string;
  /**
   * 发送时刻 loader 时间线的连续游标(host journal seq 单调递增):
   * 该消息的 echo 落盘 seq 必然大于它;≤ baseSeq 的历史行绝不可能是本次回声。
   * 没有它,重复发送"继续/好的"这类与历史相同的文本时,旧回声会提前吃掉新乐观条目。
   */
  baseSeq: number;
}

/** 每个聊天会话的运行时句柄:加载器(分页/blob/缓存)与归属键,切会话时随 effect 重建。 */
interface ChatRuntime {
  key: string;
  loader: HistoryLoader;
  /** 已发起过 blob 物化的 user_prompt seq(成败都不重复打 RPC;重进会话自然重置)。 */
  blobRequested: Set<number>;
}

/**
 * 该 user_prompt 事件是否需要主动物化 blob 才能渲染:携带图片/超长文本的
 * 用户消息必然 blob-backed,而冻结的视图模型只对 text/images 可解析的行
 * 建卡片,没有任何"加载用户消息正文"的 UI 通路 —— App 层必须对这类行
 * 主动水化,否则图片消息在 echo/重载后彻底消失。
 */
function userPromptNeedsBlob(event: JournalEvent): boolean {
  if (event.eventType !== 'user_prompt' || event.hasBlob !== true) {
    return false;
  }
  const inline = event.payloadJson.trim();
  if (inline === '') {
    return true;
  }
  // journal.since 大 blob 占位(带 preview 但非完整正文)同样需要物化。
  return inline.includes('"blobPlaceholder"');
}

function chatRuntimeKey(hostId: string, sessionId: string): string {
  return `${hostId}/${sessionId}`;
}

/** echo 匹配:同一 user_prompt 的乐观条目与 journal 渲染行按文本+图片数对齐。 */
function echoMatchesOptimistic(itemText: string, itemImageCount: number, optimistic: OptimisticSend): boolean {
  return itemText === optimistic.text && itemImageCount === optimistic.images.length;
}

/** 视图模型 user_message 行 key 形如 `prompt:${seq}`;解析失败返回 0(非 journal 回声行)。 */
function promptKeySeq(key: string): number {
  if (!key.startsWith('prompt:')) {
    return 0;
  }
  const parsed = Number(key.slice('prompt:'.length));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * echo reconciliation 的唯一匹配实现(effect 清退与 renderVm 隐藏共用,保证绝不分叉):
 * 按时间线顺序扫描 user_message 行,每行优先消耗最早的"在途"乐观条目,
 * 其次才是失败条目 —— echo 是权威真相,即使 RPC 曾报错,echo 到达即证明已落盘。
 * 返回被命中清退的 localId 集合。
 */
function matchEchoedOptimistic(items: ChatViewModel['items'], entries: OptimisticSend[]): Set<string> {
  const consumed = new Set<string>();
  for (const item of items) {
    if (item.type !== 'user_message') {
      continue;
    }
    const imageCount = item.images?.length ?? 0;
    // seq 防线:journal 行 seq ≤ 乐观条目 baseSeq 时绝不可能是它的回声
    // (回声落盘晚于 baseSeq 快照);key 无法解析(seq=0)时保守放行,退化为纯内容匹配。
    const itemSeq = promptKeySeq(item.key);
    const eligible = (entry: OptimisticSend) => itemSeq === 0 || itemSeq > entry.baseSeq;
    const matchesClient = (entry: OptimisticSend) => !item.clientId || item.clientId === entry.commandId;
    const inflight = entries.find(
      (entry) =>
        !consumed.has(entry.localId) && entry.sendState !== 'failed' && eligible(entry) && matchesClient(entry) && echoMatchesOptimistic(item.text, imageCount, entry),
    );
    const candidate =
      inflight ??
      entries.find(
        (entry) =>
          !consumed.has(entry.localId) && entry.sendState === 'failed' && eligible(entry) && matchesClient(entry) && echoMatchesOptimistic(item.text, imageCount, entry),
      );
    if (candidate) {
      consumed.add(candidate.localId);
    }
  }
  return consumed;
}

/** 读取当前 URL 的 #connect= 是否待消费(仅判断存在性,不触碰内容;token 永不日志)。 */
function hasConnectHash(): boolean {
  try {
    return window.location.hash.startsWith('#connect=');
  } catch {
    return false;
  }
}

/** split 双栏断点:≥900px 宽且 ≥600px 高(平板/折叠屏/桌面窗口)。 */
const SPLIT_MEDIA_QUERY = '(min-width: 900px) and (min-height: 600px)';

function detectSplitViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  try {
    return window.matchMedia(SPLIT_MEDIA_QUERY).matches;
  } catch {
    return false;
  }
}

interface LiveTextOverlay {
  itemId: string;
  kind: 'agent_message' | 'thought';
  text: string;
  ts: number;
}

/** chat-v3 delta 是纯瞬态覆盖:只改渲染副本,绝不写 journal/IndexedDB/游标。 */
function applyLiveTextOverlays(vm: ChatViewModel, overlays: Record<string, LiveTextOverlay>): ChatViewModel {
  const active = Object.values(overlays).filter((overlay) => overlay.text !== '');
  if (active.length === 0) {
    return vm;
  }
  const remaining = new Map(active.map((overlay) => [overlay.itemId, overlay]));
  const items = vm.items.map((item) => {
    if ((item.type !== 'agent_message' && item.type !== 'thought') || !remaining.has(item.messageId)) {
      return item;
    }
    const overlay = remaining.get(item.messageId) as LiveTextOverlay;
    remaining.delete(item.messageId);
    if ((overlay.kind === 'thought') !== (item.type === 'thought')) {
      return item;
    }
    if (item.text === overlay.text && item.streaming) {
      return item;
    }
    return { ...item, text: overlay.text, streaming: true };
  });
  for (const overlay of remaining.values()) {
    if (overlay.kind === 'thought') {
      const item: ThoughtItem = {
        type: 'thought', key: `live:${overlay.itemId}`, messageId: overlay.itemId,
        text: overlay.text, streaming: true, ts: overlay.ts,
      };
      items.push(item);
    } else {
      const item: AgentMessageItem = {
        type: 'agent_message', key: `live:${overlay.itemId}`, messageId: overlay.itemId,
        text: overlay.text, streaming: true, ts: overlay.ts,
      };
      items.push(item);
    }
  }
  return { ...vm, items };
}

interface CloudAttachmentData {
  base64?: string;
  mimeType?: string;
  failed?: boolean;
}

function cloudAttachmentKey(hostId: string, attachmentId: string): string {
  return `${hostId}|${attachmentId}`;
}

/** 图片字节按需回读后只改渲染副本;journal/IndexedDB 仍保存附件 ID 元数据。 */
function applyCloudAttachmentData(vm: ChatViewModel, dataByKey: Record<string, CloudAttachmentData>, hostId: string): ChatViewModel {
  let changed = false;
  const items = vm.items.map((item) => {
    if (item.type !== 'user_message' || !item.images) {
      return item;
    }
    let imageChanged = false;
    const images = item.images.map((image) => {
      if (!image.attachmentId || image.base64) {
        return image;
      }
      const data = dataByKey[cloudAttachmentKey(hostId, image.attachmentId)];
      if (!data?.base64) {
        return image;
      }
      imageChanged = true;
      return { ...image, base64: data.base64, mimeType: data.mimeType || image.mimeType };
    });
    if (!imageChanged) {
      return item;
    }
    changed = true;
    return { ...item, images };
  });
  return changed ? { ...vm, items } : vm;
}

function isCloudUnauthorized(error: unknown): boolean {
  return typeof error === 'object' && error !== null && ((error as { status?: unknown }).status === 401 || (error as { code?: unknown }).code === 'unauthorized');
}

/* ═══════════════════════════ App 外壳 ═══════════════════════════ */

export default function App() {
  const [settings, setSettings] = useState<ConnectionSettings>(() => loadConnectionSettings());
  const [mode, setMode] = useState<'demo' | 'real'>(initialMode);

  const [view, setView] = useState<View>(() => initialView(initialMode()));
  /** 导航方向:前进/返回,决定视图进入动画的滑入方向(app-view / app-view-back)。 */
  const [navDir, setNavDir] = useState<'fwd' | 'back'>('fwd');
  const [hosts, setHosts] = useState<HostSummary[]>([]);
  const [hostsLoading, setHostsLoading] = useState(false);
  const [hostsError, setHostsError] = useState<string | undefined>(undefined);

  const [sessionsByHost, setSessionsByHost] = useState<Record<string, SessionRecord[]>>(() => demoSessionsSeed());
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionsError, setSessionsError] = useState<string | undefined>(undefined);

  /* ═══════ 数据流:增量聚合器 + vm 状态 ═══════
   * 聚合器跨渲染持有(ref 非状态):事件源 effect 启动时 reset,
   * 每批 journal 事件在 onEvents 里增量折叠进新 vm(未受影响的 item 引用不变,
   * React.memo 的列表条目可跳过重渲染),替代旧的 events 数组 + 全量 useMemo。 */
  const [vm, setVm] = useState<ChatViewModel>(() => emptyChatViewModel());
  const [liveTextById, setLiveTextById] = useState<Record<string, LiveTextOverlay>>({});
  const [cloudAttachmentData, setCloudAttachmentData] = useState<Record<string, CloudAttachmentData>>({});
  const cloudAttachmentRequestsRef = useRef<Set<string>>(new Set());
  const [sourceStatus, setSourceStatus] = useState<SourceStatus>('stopped');
  const [responding, setResponding] = useState(false);
  const [updatingSettings, setUpdatingSettings] = useState(false);

  const [newSessionOpen, setNewSessionOpen] = useState(false);
  const [agents, setAgents] = useState<AgentStatus[]>([]);
  const [creating, setCreating] = useState(false);
  const [newSessionError, setNewSessionError] = useState<string | undefined>(undefined);
  const [demoRoles, setDemoRoles] = useState<SubagentRole[]>(() => demoRolesSeed());
  const [demoProviders, setDemoProviders] = useState<ProviderSummary[]>(DEMO_PROVIDERS);
  const [demoFallback, setDemoFallback] = useState('demo-openai::gpt-demo-mini');
  const [connectionEpoch, setConnectionEpoch] = useState(0);
  const [subagentConfigs, setSubagentConfigs] = useState<Record<string, HostSubagentConfig>>({});
  const subagentRequests = useRef(new Map<string, symbol>());
  const subagentMutations = useRef(new Set<string>());
  const subagentKey = mode === 'real' && view.hostId ? `${connectionEpoch}/${view.hostId}` : undefined;
  const hostSubagents = (subagentKey && subagentConfigs[subagentKey]) || EMPTY_SUBAGENT_CONFIG;
  const subagentRoles = mode === 'demo' ? demoRoles : hostSubagents.roles;
  const providers = mode === 'demo' ? demoProviders : hostSubagents.providers;
  const fallbackDefaultModel = mode === 'demo' ? demoFallback : hostSubagents.fallback;
  const [rolesSheetOpen, setRolesSheetOpen] = useState(false);

  const [settingsOpen, setSettingsOpen] = useState(false);
  // 一键绑定:#connect= 随页面加载到达时直接打开连接弹层,由弹层在初始化第一时间剥离并消费 hash。
  const [connectOpen, setConnectOpen] = useState(hasConnectHash);
  const [pairOpen, setPairOpen] = useState(false);

  /* ═══════ SA-26:聊天历史分页/blob/乐观发送 ═══════ */
  const [hasEarlier, setHasEarlier] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [optimistic, setOptimistic] = useState<OptimisticSend[]>([]);
  const chatRuntimeRef = useRef<ChatRuntime | null>(null);
  /** invalid_cursor 后递增以整棵重建历史加载器/事件源;普通断线重连不经过它。 */
  const [realtimeResetNonce, setRealtimeResetNonce] = useState(0);

  /* ═══════ SA-26:深链审批定位 ═══════ */
  const [deepLinkApproval, setDeepLinkApproval] = useState<{ sessionId: string; approvalId: string } | null>(null);
  /** 挂载时解析一次的 query 深链目标(hostId/sessionId/approvalId);query 只读不写。 */
  const deepLinkTargetRef = useRef(readDeepLinkTarget());

  /* ═══════ SA-26:新建会话 spawn 进度与工作区/目录桥 ═══════ */
  const [spawnProgress, setSpawnProgress] = useState<string | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const spawnTimersRef = useRef<number[]>([]);

  // 卸载兜底:spawn 阶段计时器绝不泄漏到组件生命周期之外。
  useEffect(
    () => () => {
      for (const timer of spawnTimersRef.current) {
        window.clearTimeout(timer);
      }
      spawnTimersRef.current = [];
    },
    [],
  );

  /* ═══════ SA-26:Git Diff 弹层状态机 ═══════ */
  const [gitDiffOpen, setGitDiffOpen] = useState(false);
  const [gitScope, setGitScope] = useState<'unstaged' | 'staged'>('unstaged');
  const [gitStatus, setGitStatus] = useState<WorkspaceGitStatusResult | null>(null);
  const [gitDiff, setGitDiff] = useState<WorkspaceGitDiffResult | null>(null);
  const [gitListFiles, setGitListFiles] = useState<GitDiffFileSummary[] | undefined>(undefined);
  const [gitSelectedPath, setGitSelectedPath] = useState<string | undefined>(undefined);
  const [gitLoading, setGitLoading] = useState(false);
  const [gitDiffLoading, setGitDiffLoading] = useState(false);
  const [gitError, setGitError] = useState<string | null>(null);
  const gitRequestRef = useRef(0);

  /* ═══════ SA-26:通知设置弹层状态机 ═══════ */
  const [notifyOpen, setNotifyOpen] = useState(false);
  const [notifyConfig, setNotifyConfig] = useState<NotifyConfig | null>(null);
  const [notifyLoading, setNotifyLoading] = useState(false);
  const [notifySaving, setNotifySaving] = useState(false);
  const [notifyTesting, setNotifyTesting] = useState(false);
  const [notifyError, setNotifyError] = useState<string | null>(null);

  /* ═══════ SA-26:用量统计弹层状态机 ═══════ */
  const [usageOpen, setUsageOpen] = useState(false);
  const [usageHostId, setUsageHostId] = useState<string | null>(null);
  const [usageData, setUsageData] = useState<StatsUsageResult | null>(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const [usageError, setUsageError] = useState<string | null>(null);
  const usageRequestRef = useRef(0);

  const [toasts, setToasts] = useState<Toast[]>([]);
  const toastSeq = useRef(0);
  const [updateSnapshot, setUpdateSnapshot] = useState<AppUpdateSnapshot>(emptyAppUpdateSnapshot);
  const appUpdaterRef = useRef<AppUpdater | null>(null);
  const sourceRef = useRef<ChatEventSource | null>(null);
  /** 当前历史条目是否根条目:挂载 replaceState / popstate 回放时更新;
   * 根条目上按返回没有更早的应用历史,handleBack 就地回落主机列表。 */
  const isRootRef = useRef(true);
  // 聚合器懒初始化:等价 useRef(new ChatAggregator()),避免每次渲染重建实例。
  const aggregatorRef = useRef<ChatAggregator | null>(null);
  if (aggregatorRef.current === null) {
    aggregatorRef.current = new ChatAggregator();
  }

  const chatHostId = view.name === 'chat' ? view.hostId : undefined;
  const chatSessionId = view.name === 'chat' ? view.sessionId : undefined;

  // 深链审批只自动定位一次:离开目标会话即失效,之后重进该会话不再强行滚动闪烁。
  useEffect(() => {
    setDeepLinkApproval((current) => (current && current.sessionId !== chatSessionId ? null : current));
  }, [chatSessionId]);

  /* ═══════ toast ═══════ */
  const notify = useCallback((text: string) => {
    toastSeq.current += 1;
    const id = toastSeq.current;
    setToasts((previous) => [...previous.slice(-1), { id, text, show: false }]);
    window.setTimeout(() => {
      setToasts((previous) => previous.map((toast) => (toast.id === id ? { ...toast, show: true } : toast)));
    }, 30);
    window.setTimeout(() => {
      setToasts((previous) => previous.filter((toast) => toast.id !== id));
    }, 2_700);
  }, []);

  /* ═══════ M3:云端 OAuth 回跳在 App 挂载层消费 ═══════
   * 不能依赖 ConnectSheet 碰巧打开:首次回跳、StrictMode 重放和用户未打开弹层
   * 都必须完成同一个一次性票据兑换;消费函数第一步先 replaceState 剥离 query。 */
  useEffect(() => {
    const callback = consumeOAuthCallbackFromLocation();
    if (callback.error) {
      notify(callback.error);
      setConnectOpen(true);
      return;
    }
    if (!callback.ticket) {
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const outcome = await exchangeOAuthTicketAuto(window.location.origin, callback.ticket as string);
        if (cancelled) {
          return;
        }
        const next: ConnectionSettings = outcome.kind === 'cloud'
          ? cloudSettingsFromAccount(outcome.account)
          : { relayUrl: outcome.relayUrl, ownerToken: outcome.ownerToken };
        saveConnectionSettings(next);
        setSettings(next);
        setConnectionEpoch((epoch) => epoch + 1);
        setMode('real');
        setConnectOpen(false);
        resetToHosts();
        const displayName = outcome.kind === 'cloud' ? outcome.account.user.name : outcome.name;
        notify(displayName ? `烟火账号 ${displayName} 登录成功。` : '烟火账号登录成功。');
      } catch (error) {
        if (!cancelled) {
          notify(toErrorMessage(error));
          setConnectOpen(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // 一次性消费 URL 状态;resetToHosts/notify 都是稳定回调,依赖加入会无谓重放。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ═══════ 主机列表(真实模式轮询,演示模式固定) ═══════ */
  const refreshHosts = useCallback(async () => {
    if (mode !== 'real') {
      return;
    }
    setHostsLoading(true);
    try {
      const items = await listHosts(settings);
      setHosts(items);
      setHostsError(undefined);
    } catch (error) {
      setHostsError(toErrorMessage(error));
      if (settings.authMode === 'cloud' && isCloudUnauthorized(error)) {
        clearConnectionSettings();
        setSettings({ relayUrl: '', ownerToken: '' });
        setConnectionEpoch((epoch) => epoch + 1);
        setMode('demo');
        setConnectOpen(true);
        notify('云端登录已失效，请重新使用烟火账号登录。');
      }
    } finally {
      setHostsLoading(false);
    }
  }, [mode, settings, notify]);

  useEffect(() => {
    if (mode !== 'real') {
      return undefined;
    }
    void refreshHosts();
    const timer = window.setInterval(() => void refreshHosts(), 10_000);
    return () => window.clearInterval(timer);
  }, [mode, refreshHosts]);

  const displayedHosts = mode === 'demo' ? DEMO_HOSTS : hosts;

  /* ═══════ 导航:History API 集成(M1-b) ═══════
   * 前进一律 pushState(携带视图快照;URL 保持不变,?view= 归 manifest shortcuts 所有);
   * Android 系统返回键触发 popstate,按历史快照回放视图;
   * 应用内返回一律 history.back(),与系统返回键同一条路径;
   * 挂载时 replaceState 把当前历史条目盖成根状态;刷新后落在当前 URL,
   * 初始视图按 URL 参数解析一次(chat 不可深链,回落 hosts)。 */

  const viewRef = useRef<View>(view);
  viewRef.current = view;

  const navigate = useCallback((next: View) => {
    window.history.pushState({ root: false, view: next, prevView: viewRef.current }, '');
    isRootRef.current = false;
    setNavDir('fwd');
    setView(next);
  }, []);

  /** 应用内返回:有应用历史可退时走 history.back();根条目上无历史可退,
   * 就地回落主机列表(深链 ?view=sessions 直达时保证返回键永远有反馈)。 */
  const handleBack = useCallback(() => {
    if (isRootRef.current) {
      const fallback: View = { name: 'hosts' };
      window.history.replaceState({ root: true, view: fallback }, '');
      setNavDir('back');
      setView(fallback);
      return;
    }
    window.history.back();
  }, []);

  /** 连接/模式切换后的导航复位:就地改写当前条目为根状态。
   * (旧模式的深层历史快照在 popstate 回放时解析不了主机,由 sanitize 自动回落 hosts。) */
  const resetToHosts = useCallback(() => {
    const root: View = { name: 'hosts' };
    window.history.replaceState({ root: true, view: root }, '');
    isRootRef.current = true;
    setNavDir('fwd');
    setView(root);
  }, []);

  /** 历史快照守卫:切换演示/真实或主机列表变化后,解析不了主机的深层视图回落 hosts。 */
  const sanitizeHistoryView = useCallback(
    (snapshot: unknown): View => {
      if (!snapshot || typeof snapshot !== 'object') {
        return { name: 'hosts' };
      }
      const record = snapshot as { name?: unknown; hostId?: unknown; sessionId?: unknown };
      const hostId = typeof record.hostId === 'string' ? record.hostId : '';
      if (record.name === 'hosts' || !hostId || !displayedHosts.some((host) => host.id === hostId)) {
        return { name: 'hosts' };
      }
      if (record.name === 'sessions') {
        return { name: 'sessions', hostId };
      }
      const sessionId = typeof record.sessionId === 'string' ? record.sessionId : '';
      if (record.name === 'chat' && sessionId) {
        return { name: 'chat', hostId, sessionId };
      }
      return { name: 'hosts' };
    },
    [displayedHosts],
  );

  // popstate 回放:前进/返回统一由历史快照驱动(浏览器前进键也走这里);
  // 依赖 view 以在回放时对比层级深度,选择前进/返回动画方向。
  useEffect(() => {
    const handlePopState = (event: PopStateEvent) => {
      const state = event.state as HistoryState | null;
      isRootRef.current = Boolean(state?.root);
      const next = sanitizeHistoryView(state?.view);
      setNavDir(viewDepth(next) < viewDepth(view) ? 'back' : 'fwd');
      setView(next);
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [view, sanitizeHistoryView]);

  // 挂载:当前历史条目就地盖成根状态(仅执行一次,view 取首次渲染的初始视图)。
  useEffect(() => {
    isRootRef.current = true;
    window.history.replaceState({ root: true, view }, '');
    // 依赖留空:挂载时把 URL 参数解析出的初始视图写进根条目,之后不再改写。
  }, []);

  /* ═══════ 会话列表加载 ═══════ */
  const loadSessions = useCallback(
    async (hostId: string) => {
      if (mode !== 'real') {
        return;
      }
      setSessionsLoading(true);
      setSessionsError(undefined);
      try {
        const result = await callHostRpc(settings, hostId, 'sessions.list');
        if (isSessionRecordArray(result)) {
          setSessionsByHost((previous) => ({ ...previous, [hostId]: result }));
        } else {
          setSessionsError('sessions.list 返回格式不正确。');
        }
      } catch (error) {
        setSessionsError(toErrorMessage(error));
      } finally {
        setSessionsLoading(false);
      }
    },
    [mode, settings],
  );

  /* ═══════ M4:云端 Web/APK 更新检查器 ═══════
   * Web 外壳更新与登录态无关,因此检查器始终启动;云端账号模式额外使用
   * relayUrl 指向的 release 接口,legacy/演示模式退回同源探测与 waiting SW。 */
  useEffect(() => {
    const baseUrl = mode === 'real' && settings.authMode === 'cloud' ? settings.relayUrl : '';
    const updater = new AppUpdater({
      baseUrl,
      onSnapshot: setUpdateSnapshot,
    });
    appUpdaterRef.current = updater;
    updater.start();
    return () => {
      if (appUpdaterRef.current === updater) {
        appUpdaterRef.current = null;
      }
      updater.stop();
    };
  }, [mode, settings.authMode, settings.relayUrl, connectionEpoch]);

  /* ═══════ M3:云端用户级事件流(主机/会话/审批/更新广播) ═══════ */
  useEffect(() => {
    if (mode !== 'real' || settings.authMode !== 'cloud') {
      return undefined;
    }
    const client = new CloudUserEventsClient(settings, {
      onEvent: (event) => {
        const eventHostId = typeof event.hostId === 'string' ? event.hostId : typeof event.host_id === 'string' ? event.host_id : '';
        const eventSessionId = typeof event.sessionId === 'string' ? event.sessionId : '';
        const currentView = viewRef.current;
        const isCurrentChat = currentView.name === 'chat' && currentView.hostId === eventHostId && currentView.sessionId === eventSessionId;
        if (event.type === 'app.update_available') {
          void appUpdaterRef.current?.checkNow(true);
        } else if (event.type.startsWith('host.') || event.type === 'host.online' || event.type === 'host.offline') {
          void refreshHosts();
        } else if (event.type === 'chat.session.changed' || event.type === 'session.changed' || event.type === 'chat.sessions.changed') {
          // 桌面 host-service 的会话变更经 /v2/users/publish 推到云端;
          // 只有在看对应主机会话列表时才刷新,避免后台高频 journal 变更造成无谓 relay 读取。
          if (eventHostId && currentView.name === 'sessions' && currentView.hostId === eventHostId) {
            void loadSessions(eventHostId);
          }
        } else if (event.type === 'approval.requested') {
          if (!isCurrentChat) {
            notify('桌面端有新的审批请求。');
          }
        } else if (event.type === 'turn.completed' || event.type === 'turn.failed') {
          if (!isCurrentChat) {
            notify(event.type === 'turn.completed' ? '桌面端任务已完成。' : '桌面端任务失败。');
          }
        }
      },
    });
    client.start();
    const reportActive = () => client.reportActive();
    document.addEventListener('visibilitychange', reportActive);
    return () => {
      document.removeEventListener('visibilitychange', reportActive);
      client.close();
    };
  }, [mode, settings, refreshHosts, loadSessions, notify]);


  // manifest shortcut ?view=sessions:真实模式主机列表异步到达后兑现一次。
  // 显式深链(?hostId=…)优先:其导航由专用 effect 兑现,本快捷方式让路,避免两次导航互相覆盖。
  const deepLinkHandledRef = useRef(false);
  useEffect(() => {
    if (mode !== 'real' || deepLinkHandledRef.current || readViewParam() !== 'sessions' || hosts.length === 0) {
      return;
    }
    if (deepLinkTargetRef.current.hostId) {
      deepLinkHandledRef.current = true;
      return;
    }
    deepLinkHandledRef.current = true;
    if (view.name !== 'hosts') {
      return;
    }
    const host = hosts.find((item) => item.online) ?? hosts[0];
    const next: View = { name: 'sessions', hostId: host.id };
    window.history.replaceState({ root: true, view: next }, '');
    setView(next);
    void loadSessions(host.id);
  }, [mode, hosts, view.name, loadSessions]);

  const openHost = useCallback(
    (hostId: string) => {
      navigate({ name: 'sessions', hostId });
      void loadSessions(hostId);
    },
    [navigate, loadSessions],
  );

  const openSession = useCallback(
    (hostId: string, sessionId: string) => {
      navigate({ name: 'chat', hostId, sessionId });
    },
    [navigate],
  );

  /* ═══════ user_prompt blob 主动水化(SA-26) ═══════
   * 图片/超长文本用户消息必然 blob-backed,而冻结视图模型没有"加载用户消息
   * 正文"的通路;App 层对缓存首屏/实时批次/翻页页里的这类行主动物化,
   * 完整事件经 prepend 的同 seq 保真替换进聚合器。用户消息数量少、单张
   * 图片已压到 ≤512KiB,主动拉取的流量有界;工具大输出仍走按需按钮。 */
  const hydrateUserPromptBlobs = useCallback((events: JournalEvent[]) => {
    const runtime = chatRuntimeRef.current;
    if (!runtime) {
      return;
    }
    for (const event of events) {
      if (!userPromptNeedsBlob(event) || event.seq <= 0 || runtime.blobRequested.has(event.seq)) {
        continue;
      }
      runtime.blobRequested.add(event.seq);
      const key = runtime.key;
      void runtime.loader
        .fetchBlobPayload(event.seq)
        .then((blob) => {
          if (chatRuntimeRef.current?.key !== key) {
            return;
          }
          const aggregator = aggregatorRef.current;
          if (aggregator) {
            // 完整 payload(保真分更高)在同 seq 替换中稳赢占位/空帧。
            setVm(aggregator.prepend([blob.event]));
          }
        })
        .catch(() => {
          // 物化失败不打断流:blobRequested 已记,本会话内不再重试打 RPC;
          // 占位 preview 仍尽力渲染,重进会话自然重置重试。
        });
    }
  }, []);

  /* ═══════ 事件源生命周期(进入聊天视图时启动,离开时停止) ═══════
   * 真实模式两阶段加载(SA-12/SA-26):
   *   阶段一:HistoryLoader.openSessionHistory() 只读 IndexedDB 缓存,0ms 首屏;
   *   阶段二:RealtimeEventSource(SSE→WSS→轮询降级)以缓存游标增量追平,
   *     每批先经 ingestEvents 去重/排序,新鲜事件 append、水化升级事件经
   *     prepend 做同 seq 保真替换,绝不把乱序/重复事件交给聚合器。
   * 演示模式保持 MockEventSource 不变。 */
  useEffect(() => {
    if (!chatSessionId || !chatHostId) {
      return undefined;
    }
    const aggregator = aggregatorRef.current;
    if (!aggregator) {
      return undefined;
    }
    // 先复位再启动:StrictMode 双执行(挂载→清理→重挂)下每次都从零聚合,
    // 不会重复折叠旧批;active 标志丢弃旧源的迟到批次(中途被 stop 的在途轮询)。
    aggregator.reset();
    setVm(aggregator.snapshot());
    setLiveTextById({});
    setHasEarlier(false);
    setLoadingEarlier(false);
    const runtimeKey = chatRuntimeKey(chatHostId, chatSessionId);
    // P2-2:演示模式离线主机不启动 mock 源 —— 聊天流为空、状态条空闲
    // (status=stopped,非 backoff),与 composer 离线守卫、头部"· 离线"标识一致。
    if (mode === 'demo' && DEMO_HOSTS.some((host) => host.id === chatHostId && !host.online)) {
      setSourceStatus('stopped');
      return undefined;
    }
    setSourceStatus('running');
    let active = true;

    if (mode === 'demo') {
      const demoCallbacks: ChatSourceCallbacks = {
        onEvents: (batch) => {
          if (!active) {
            return;
          }
          setVm(aggregator.append(batch));
        },
        onStatus: (status) => {
          if (active) {
            setSourceStatus(status);
          }
        },
      };
      const demoSource: ChatEventSource = new MockEventSource({ sessionId: chatSessionId, callbacks: demoCallbacks });
      sourceRef.current = demoSource;
      demoSource.start();
      return () => {
        active = false;
        demoSource.stop();
        sourceRef.current = null;
      };
    }

    const loader = new HistoryLoader({ settings, hostId: chatHostId, sessionId: chatSessionId });
    chatRuntimeRef.current = { key: runtimeKey, loader, blobRequested: new Set<number>() };
    const callbacks: ChatSourceCallbacks = {
      onEvents: (batch) => {
        if (!active) {
          return;
        }
        // ingest 去重/排序是渲染前置防线:只有 freshEvents 进 append;
        // payload 升级(空→非空)走 prepend 的保真替换路径做局部刷新。
        void loader
          .ingestEvents(batch)
          .then(({ freshEvents, upgradedEvents, snapshot }) => {
            if (!active) {
              return;
            }
            let next = aggregator.append(freshEvents);
            if (upgradedEvents.length > 0) {
              next = aggregator.prepend(upgradedEvents);
            }
            setVm(next);
            // 时间线最老 seq 落定后(尤其首次全量追平到 seq=1)刷新翻页按钮依据。
            setHasEarlier(snapshot.hasMore);
            // 图片/长文 user_prompt 的 blob 占位主动物化( echo 落盘即触发)。
            hydrateUserPromptBlobs([...freshEvents, ...upgradedEvents]);
          })
          .catch(() => {
            // ingest 自身不因缓存写失败 reject;此处仅为防御性兜底,渲染永不中断。
          });
      },
      onStatus: (status) => {
        if (active) {
          setSourceStatus(status);
        }
      },
    };
    let source: ChatEventSource | null = null;
    void (async () => {
      // 阶段一:缓存首屏。await 不阻塞网络之外的任何东西 —— openSessionHistory
      // 只读 IndexedDB,绝不等待网络;期间视图为空流而不是错误/骨架假象。
      const snapshot = await loader.openSessionHistory();
      if (!active) {
        return;
      }
      if (snapshot.events.length > 0) {
        setVm(aggregator.append(snapshot.events));
        // 缓存首屏里的 blob 占位用户消息同样主动物化(缓存只存元数据)。
        hydrateUserPromptBlobs(snapshot.events);
      }
      setHasEarlier(snapshot.hasMore);
      if (!active) {
        return;
      }
      // 阶段二:实时事件源以缓存游标启动,补发窗口最小化;重复事件由 ingest 吸收。
      const terminalReset = (code: string) => {
          if (!active || !['invalid_cursor', 'epoch_changed', 'journal_missing', 'session_not_found'].includes(code)) {
            return;
          }
          // 游标越界意味着宿主 durable journal 已分歧/重建。立刻停掉旧源并冻结
          // 本代回调,先等旧 loader 已排队缓存写落地、再清空该会话缓存,最后经
          // nonce 整棵重建 loader/aggregator/source;否则旧写入可能在 clear 之后
          // 才落盘,把分叉事件重新污染进全量重放。
          active = false;
          source?.stop();
          clearCloudChatCursor(chatHostId, chatSessionId);
          void (async () => {
            try {
              await loader.flush();
              const cache = await getSharedSessionCache();
              await cache.clearSession(chatHostId, chatSessionId);
            } finally {
              if (chatRuntimeRef.current?.key === runtimeKey) {
                setRealtimeResetNonce((value) => value + 1);
              }
            }
          })();
        };
      source = settings.authMode === 'cloud'
        ? new CloudChatEventSource({
            settings,
            hostId: chatHostId,
            sessionId: chatSessionId,
            callbacks,
            initialSinceSeq: snapshot.lastSeq,
            onTerminalError: terminalReset,
            onLiveText: (update: CloudLiveTextUpdate) => {
              if (!active) {
                return;
              }
              setLiveTextById((previous) => {
                if (update.clear) {
                  if (!(update.itemId in previous)) {
                    return previous;
                  }
                  const next = { ...previous };
                  delete next[update.itemId];
                  return next;
                }
                return {
                  ...previous,
                  [update.itemId]: { itemId: update.itemId, kind: update.kind, text: update.text, ts: update.ts },
                };
              });
            },
          })
        : new RealtimeEventSource({
            settings,
            hostId: chatHostId,
            sessionId: chatSessionId,
            callbacks,
            initialSinceSeq: snapshot.lastSeq,
            onTerminalError: terminalReset,
          });
      sourceRef.current = source;
      source.start();
    })();
    return () => {
      active = false;
      source?.stop();
      loader.dispose();
      if (chatRuntimeRef.current?.key === runtimeKey) {
        chatRuntimeRef.current = null;
      }
      sourceRef.current = null;
    };
  }, [chatSessionId, chatHostId, mode, settings, hydrateUserPromptBlobs, realtimeResetNonce]);

  const currentHost = useMemo(() => {
    const target = chatHostId ?? (view.name === 'sessions' ? view.hostId : undefined);
    return displayedHosts.find((host) => host.id === target);
  }, [chatHostId, view, displayedHosts]);

  const currentSessions = useMemo(() => {
    const hostId = chatHostId ?? (view.name === 'sessions' ? view.hostId : undefined);
    return hostId ? (sessionsByHost[hostId] ?? []) : [];
  }, [chatHostId, view, sessionsByHost]);

  const currentSession = useMemo(() => {
    if (!chatSessionId) {
      return null;
    }
    return (
      currentSessions.find((session) => session.id === chatSessionId) ?? {
        id: chatSessionId,
        workspaceId: 'default',
        profileId: '',
        status: 'active',
        lastSeq: 0,
        createdAt: 0,
        updatedAt: 0,
      }
    );
  }, [chatSessionId, currentSessions]);

  /* ═══════ P1-7:子代理会话的设置项合成 ═══════
   * 子代理不支持 ACP 模式(后端会明确拒绝),前端直接隐藏模式 chips;
   * 模型/推理力度以合成的 configOptions 注入会话设置与底部快捷条,
   * 走既有的 sessions.config RPC(后端严格校验 model/effort)。 */
  const isSubagentSession = Boolean(currentSession?.profileId.startsWith('subagent:'));
  const effectiveModes = useMemo(
    () => {
      if (isSubagentSession) {
        return [];
      }
      // chat-v3 的 harness  authoritative modes 随 session durable 快照到达;
      // legacy relay hostd 不下发该字段,继续使用静态 ACP 模式集合。
      return settings.authMode === 'cloud' && vm.availableModes.length > 0 ? vm.availableModes : MODES;
    },
    [isSubagentSession, settings.authMode, vm.availableModes],
  );
  const effectiveConfigOptions = useMemo((): ConfigOption[] => {
    if (!isSubagentSession) {
      return vm.configOptions;
    }
    const modelValues: ConfigOption['values'] = [];
    for (const provider of providers) {
      if (!provider.enabled || !provider.hasApiKey) {
        continue;
      }
      const models = provider.models && provider.models.length > 0
        ? provider.models.map((m) => m.id)
        : provider.defaultModel
          ? [provider.defaultModel]
          : [];
      for (const model of models) {
        modelValues.push({ id: `${provider.id}::${model}`, label: `${provider.name || provider.id} · ${model}` });
      }
    }
    return [
      {
        id: 'model',
        label: '模型',
        values: modelValues,
        currentId: currentSession?.activeModel ?? null,
      },
      {
        id: 'effort',
        label: '推理力度',
        values: [
          { id: 'low', label: 'low' },
          { id: 'medium', label: 'medium' },
          { id: 'high', label: 'high' },
        ],
        currentId: currentSession?.activeEffort ?? null,
      },
    ];
  }, [isSubagentSession, vm.configOptions, providers, currentSession?.activeModel, currentSession?.activeEffort]);

  /* ═══════ 聊天动作(演示模式走 mock 源,真实模式走 RPC) ═══════ */
  const mockSource = (): MockEventSource | null => {
    if (mode === 'demo' && sourceRef.current instanceof MockEventSource) {
      return sourceRef.current;
    }
    return null;
  };

  /* ═══════ 乐观发送(SA-26) ═══════
   * 发送即上屏:RPC 往返期间气泡先以 sending 态出现;失败转 failed 可点按重试,
   * 重试复用同一 commandId(hostd dedupe 吸收不确定重发,绝不双发)。
   * echo(user_prompt journal 事件)经实时流到达后按文本+图片数匹配退场,
   * 渲染侧同时也做匹配过滤,已回显的消息绝不出现"乐观+正式"两行。 */
  const performSend = useCallback(
    async (entry: OptimisticSend) => {
      const content = entry.images.map((image) => ({
        type: 'image',
        data: image.base64 ?? '',
        mimeType: image.mimeType,
        name: image.name,
        width: image.width,
        height: image.height,
        size: image.size,
      }));
      const params: Record<string, unknown> = {
        sessionId: entry.sessionId,
        prompt: entry.text,
        commandId: entry.commandId,
      };
      if (content.length > 0) {
        params.content = content;
      }
      try {
        await callHostRpc(settings, entry.hostId, 'sessions.prompt', params);
        // RPC 成功 = journal 已落 user_prompt(echo 经事件流即到);转 sent 撤掉发送中提示,
        // 乐观条目保留到 echo 匹配清退,期间渲染与普通已发消息一致。
        setOptimistic((previous) =>
          previous.map((item) => (item.localId === entry.localId && item.sendState !== 'failed' ? { ...item, sendState: 'sent' } : item)),
        );
      } catch (error) {
        const message = toErrorMessage(error);
        setOptimistic((previous) =>
          previous.map((item) => (item.localId === entry.localId ? { ...item, sendState: 'failed', error: message } : item)),
        );
      }
    },
    [settings],
  );

  const handleSend = useCallback(
    (text: string, images?: ImageAttachment[]) => {
      const mock = mockSource();
      if (mock) {
        // 演示模式 mock 源没有图片回显通道:诚实降级,绝不静默吞图。
        if (images && images.length > 0) {
          if (!text) {
            notify('演示模式不支持图片附件。');
            return;
          }
          notify('演示模式不支持图片附件,已仅发送文字。');
        }
        mock.sendPrompt(text);
        return;
      }
      if (!chatHostId || !chatSessionId) {
        return;
      }
      // 子代理引擎当前是纯文本管线:图片若继续发送会在后端被静默降级掉,
      // 宁可发送前明确拒绝,也不制造“已发出但代理看不到”的假回声。
      if (isSubagentSession && images && images.length > 0) {
        notify('子代理会话暂不支持图片附件,请移除图片后再发送。');
        return;
      }
      // baseSeq 快照:loader 连续游标。运行时未就位(理论上 composer 不早于事件源挂载)
      // 时退化为 0 —— 不做 seq 防线,回到纯内容匹配,行为与引入防线前一致。
      let baseSeq = 0;
      const runtime = chatRuntimeRef.current;
      if (runtime && runtime.key === chatRuntimeKey(chatHostId, chatSessionId)) {
        baseSeq = runtime.loader.snapshot().lastSeq;
      }
      const entry: OptimisticSend = {
        localId: createCommandId(),
        commandId: createCommandId(),
        hostId: chatHostId,
        sessionId: chatSessionId,
        baseSeq,
        text,
        // 回声渲染用 base64 而非 previewUrl:composer 移交后立即 revoke 预览 URL。
        images: (images ?? []).map((image, index) => ({
          id: image.id || `img-${index}`,
          name: image.name,
          width: image.width,
          height: image.height,
          size: image.size,
          mimeType: image.mimeType,
          base64: image.base64,
        })),
        ts: Date.now(),
        sendState: 'sending',
      };
      setOptimistic((previous) => [...previous, entry]);
      void performSend(entry);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [mode, settings, chatHostId, chatSessionId, performSend, notify, isSubagentSession],
  );

  /** 失败重试:复用同一 commandId 重发(幂等);命中非乐观/非失败条目时安全无操作。 */
  const handleRetryImage = useCallback(
    (item: UserMessageItem, _image: UserMessageImage) => {
      if (!item.key.startsWith('optimistic:')) {
        return;
      }
      const localId = item.key.slice('optimistic:'.length);
      const target = optimistic.find((entry) => entry.localId === localId);
      if (!target || target.sendState !== 'failed') {
        return;
      }
      const retrying: OptimisticSend = { ...target, sendState: 'retrying', error: undefined };
      setOptimistic((previous) => previous.map((entry) => (entry.localId === localId ? retrying : entry)));
      void performSend(retrying);
    },
    [optimistic, performSend],
  );

  /* echo reconciliation:命中即清退(匹配实现与渲染层隐藏共用 matchEchoedOptimistic)。 */
  useEffect(() => {
    setOptimistic((previous) => {
      if (previous.length === 0) {
        return previous;
      }
      const consumed = matchEchoedOptimistic(vm.items, previous);
      if (consumed.size === 0) {
        return previous;
      }
      return previous.filter((entry) => !consumed.has(entry.localId));
    });
  }, [vm]);

  /* 渲染层双保险:即使 reconciliation 尚未清退,已被 echo 命中的乐观条目也不再渲染。
   * 乐观条目永远排在流末尾(它们是新消息的先行投影,echo 一到即让位)。 */
  useEffect(() => {
    if (mode !== 'real' || settings.authMode !== 'cloud' || !chatHostId) {
      return undefined;
    }
    let cancelled = false;
    const missing = new Map<string, string>();
    for (const item of vm.items) {
      if (item.type !== 'user_message' || !item.images) {
        continue;
      }
      for (const image of item.images) {
        if (!image.attachmentId || image.base64) {
          continue;
        }
        const key = cloudAttachmentKey(chatHostId, image.attachmentId);
        if (!cloudAttachmentData[key]?.base64 && !cloudAttachmentData[key]?.failed) {
          missing.set(key, image.attachmentId);
        }
      }
    }
    for (const [key, attachmentId] of missing) {
      if (cloudAttachmentRequestsRef.current.has(key)) {
        continue;
      }
      cloudAttachmentRequestsRef.current.add(key);
      void callHostRpc(settings, chatHostId, 'attachments.read', { attachmentId })
        .then((payload) => {
          if (cancelled) return;
          const record = payload && typeof payload === 'object' ? payload as { data?: unknown; mediaType?: unknown } : {};
          const base64 = record.data;
          if (typeof base64 !== 'string' || !base64) {
            throw new Error('empty attachment');
          }
          setCloudAttachmentData((previous) => ({
            ...previous,
            [key]: { base64, mimeType: typeof record.mediaType === 'string' ? record.mediaType : undefined },
          }));
        })
        .catch(() => {
          if (!cancelled) {
            setCloudAttachmentData((previous) => ({ ...previous, [key]: { failed: true } }));
          }
        })
        .finally(() => {
          cloudAttachmentRequestsRef.current.delete(key);
        });
    }
    return () => {
      cancelled = true;
    };
  }, [vm, mode, settings, chatHostId, cloudAttachmentData]);

  const attachmentVm = useMemo(
    () => (settings.authMode === 'cloud' && chatHostId ? applyCloudAttachmentData(vm, cloudAttachmentData, chatHostId) : vm),
    [vm, cloudAttachmentData, chatHostId, settings.authMode],
  );
  const liveVm = useMemo(() => applyLiveTextOverlays(attachmentVm, liveTextById), [attachmentVm, liveTextById]);
  const renderVm = useMemo(() => {
    const relevant = optimistic.filter((entry) => entry.hostId === chatHostId && entry.sessionId === chatSessionId);
    if (relevant.length === 0) {
      return liveVm;
    }
    const consumed = matchEchoedOptimistic(liveVm.items, relevant);
    const visible = relevant.filter((entry) => !consumed.has(entry.localId));
    if (visible.length === 0) {
      return liveVm;
    }
    const items = [...liveVm.items];
    for (const entry of visible) {
      const optimisticItem: UserMessageItem = {
        type: 'user_message',
        key: `optimistic:${entry.localId}`,
        messageId: `optimistic:${entry.localId}`,
        text: entry.text,
        ts: entry.ts,
        sendState: entry.sendState,
        error: entry.error,
      };
      if (entry.images.length > 0) {
        optimisticItem.images = entry.images;
      }
      items.push(optimisticItem);
    }
    return { ...liveVm, items };
  }, [liveVm, optimistic, chatHostId, chatSessionId]);

  // 只依赖 pendingApproval 字段(而非整个 vm):流式期间 vm 每批都变,
  // 收窄依赖可让 onStop 引用保持稳定,memo 化的下游组件不必重渲染。
  const pendingApproval = vm.pendingApproval;
  const handleStop = useCallback(() => {
    const mock = mockSource();
    if (mock) {
      mock.cancelTurn(pendingApproval ? String(pendingApproval.requestId) : null);
      return;
    }
    if (!chatHostId || !chatSessionId) {
      return;
    }
    void (async () => {
      try {
        await callHostRpc(settings, chatHostId, 'turns.cancel', { sessionId: chatSessionId, commandId: createCommandId() });
      } catch (error) {
        notify(toErrorMessage(error));
      }
    })();
  }, [pendingApproval, mode, settings, chatHostId, chatSessionId, notify]);

  const handleRespond = useCallback(
    (item: ApprovalItem, optionId: string) => {
      const mock = mockSource();
      if (mock) {
        mock.resolveApproval(String(item.requestId), optionId);
        return;
      }
      if (!chatHostId || !chatSessionId) {
        return;
      }
      const params: Record<string, unknown> = {
        sessionId: chatSessionId,
        optionId,
        commandId: createCommandId(),
      };
      // 与 approvals.cancel 同一契约:approvalId 与 requestId 必须且只能提供一个;
      // approvalId 是主关联标识,requestId 仅用于无 approvalId 的 legacy 事件。
      if (item.hasExplicitApprovalId && item.approvalId) {
        params.approvalId = item.approvalId;
      } else if (item.requestId !== undefined) {
        params.requestId = item.requestId;
      } else {
        notify('该审批缺少可响应标识。');
        return;
      }
      setResponding(true);
      void (async () => {
        try {
          await callHostRpc(settings, chatHostId, 'approvals.respond', params);
        } catch (error) {
          notify(toErrorMessage(error));
        } finally {
          setResponding(false);
        }
      })();
    },
    [mode, settings, chatHostId, chatSessionId, notify],
  );

  /* ═══════ 向上分页(SA-26):journal.before → aggregator.prepend ═══════
   * 串行化与防死循环由 HistoryLoader 内部保证;这里只管 busy 态与错误提示。
   * key 校验:翻页中途切换会话时,迟到页绝不 prepend 进新会话的聚合器。 */
  const handleLoadEarlier = useCallback(() => {
    const runtime = chatRuntimeRef.current;
    if (!runtime) {
      return;
    }
    const key = runtime.key;
    setLoadingEarlier(true);
    void (async () => {
      try {
        const page = await runtime.loader.loadEarlier();
        if (chatRuntimeRef.current?.key !== key) {
          return;
        }
        const aggregator = aggregatorRef.current;
        if (aggregator && page.events.length > 0) {
          setVm(aggregator.prepend(page.events));
          // 翻页补回的早期 blob 占位用户消息同样主动物化。
          hydrateUserPromptBlobs(page.events);
        }
        setHasEarlier(page.hasMore);
      } catch (error) {
        if (chatRuntimeRef.current?.key === key) {
          notify(`加载更早的消息失败:${toErrorMessage(error)}`);
        }
      } finally {
        if (chatRuntimeRef.current?.key === key) {
          setLoadingEarlier(false);
        }
      }
    })();
  }, [notify, hydrateUserPromptBlobs]);

  /* ═══════ blob 按需物化(SA-26):journal.blob 分页拼接 → 同 seq 保真替换 ═══════
   * 错误 rethrow 给 ToolBlobButton(它自带 busy/失败重试态),这里不再 toast 重复上报。 */
  const handleLoadBlob = useCallback((item: ToolItem): Promise<void> => {
    const runtime = chatRuntimeRef.current;
    const seq = item.blobSeq;
    if (!runtime || typeof seq !== 'number' || seq <= 0) {
      return Promise.reject(new Error('该输出没有可加载的完整内容。'));
    }
    const key = runtime.key;
    return runtime.loader.fetchBlobPayload(seq).then((blob) => {
      if (chatRuntimeRef.current?.key !== key) {
        return;
      }
      const aggregator = aggregatorRef.current;
      if (aggregator) {
        // prepend 的 mergeOlderEvents 按 seq 保真替换:完整 payload(2 分)稳赢占位(1 分)/空帧(0 分)。
        setVm(aggregator.prepend([blob.event]));
      }
    });
  }, []);

  /* ═══════ 取消审批(SA-26):approvalId 优先,requestId 仅 legacy 回退 ═══════ */
  const handleCancelApproval = useCallback(
    (item: ApprovalItem) => {
      if (mode === 'demo') {
        notify('演示模式下审批由本地脚本自动收敛,无需取消。');
        return;
      }
      if (!chatHostId || !chatSessionId) {
        return;
      }
      const params: Record<string, unknown> = {
        sessionId: chatSessionId,
        commandId: createCommandId(),
      };
      // 契约:approvalId 与 requestId 必须且只能提供一个;approvalId 是主关联标识。
      if (item.hasExplicitApprovalId && item.approvalId) {
        params.approvalId = item.approvalId;
      } else if (item.requestId !== undefined) {
        params.requestId = item.requestId;
      } else {
        notify('该审批缺少可取消标识。');
        return;
      }
      void (async () => {
        try {
          await callHostRpc(settings, chatHostId, 'approvals.cancel', params);
        } catch (error) {
          notify(toErrorMessage(error));
        }
      })();
    },
    [mode, settings, chatHostId, chatSessionId, notify],
  );

  const handleSetMode = useCallback(
    (modeId: string) => {
      const mock = mockSource();
      if (mock) {
        mock.setMode(modeId);
        return;
      }
      if (!chatHostId || !chatSessionId) {
        return;
      }
      setUpdatingSettings(true);
      void (async () => {
        try {
          await callHostRpc(settings, chatHostId, 'sessions.mode', { sessionId: chatSessionId, modeId, commandId: createCommandId() });
        } catch (error) {
          notify(toErrorMessage(error));
        } finally {
          setUpdatingSettings(false);
        }
      })();
    },
    [mode, settings, chatHostId, chatSessionId, notify],
  );

  const handleSetConfig = useCallback(
    (optionId: string, valueId: string) => {
      const mock = mockSource();
      if (mock) {
        mock.setConfig(optionId, valueId);
        return;
      }
      if (!chatHostId || !chatSessionId) {
        return;
      }
      setUpdatingSettings(true);
      void (async () => {
        try {
          await callHostRpc(settings, chatHostId, 'sessions.config', { sessionId: chatSessionId, optionId, valueId, commandId: createCommandId() });
          // 子代理会话的配置值来自合成的 configOptions(读 session 记录),
          // 不走 vm 事件流 —— 成功后就地回写,快捷条/设置页立即反映新值。
          if (chatSessionId.startsWith('subagent:') || isSubagentSession) {
            setSessionsByHost((previous) => ({
              ...previous,
              [chatHostId]: (previous[chatHostId] ?? []).map((sess) => {
                if (sess.id !== chatSessionId) {
                  return sess;
                }
                if (optionId === 'model') {
                  return { ...sess, activeModel: valueId };
                }
                if (optionId === 'effort') {
                  return { ...sess, activeEffort: valueId };
                }
                return sess;
              }),
            }));
          }
        } catch (error) {
          notify(toErrorMessage(error));
        } finally {
          setUpdatingSettings(false);
        }
      })();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [mode, settings, chatHostId, chatSessionId, notify, isSubagentSession],
  );

  const patchSubagentConfig = useCallback((key: string, patch: Partial<HostSubagentConfig>) => {
    setSubagentConfigs((previous) => ({ ...previous, [key]: { ...EMPTY_SUBAGENT_CONFIG, ...previous[key], ...patch } }));
  }, []);

  const loadSubagentConfig = useCallback(async () => {
    const hostId = view.hostId;
    if (!subagentKey || !hostId) return;
    const request = Symbol();
    subagentRequests.current.set(subagentKey, request);
    patchSubagentConfig(subagentKey, { busy: true, error: undefined });
    try {
      const [rolesResult, providersResult] = await Promise.all([
        callHostRpc(settings, hostId, 'subagents.roles.list'),
        callHostRpc(settings, hostId, 'providers.list'),
      ]);
      if (subagentRequests.current.get(subagentKey) !== request) return;
      const rolesPayload = rolesResult as SubagentRolesResult;
      const providersPayload = providersResult as ProvidersResult;
      patchSubagentConfig(subagentKey, {
        roles: Array.isArray(rolesPayload?.roles) ? rolesPayload.roles : [],
        fallback: rolesPayload?.fallbackDefaultModel ?? '',
        providers: Array.isArray(providersPayload?.providers) ? providersPayload.providers : [],
        loaded: true,
      });
    } catch (error) {
      if (subagentRequests.current.get(subagentKey) === request) patchSubagentConfig(subagentKey, { error: toErrorMessage(error) });
    } finally {
      if (subagentRequests.current.get(subagentKey) === request) {
        subagentRequests.current.delete(subagentKey);
        patchSubagentConfig(subagentKey, { busy: subagentMutations.current.has(subagentKey) });
      }
    }
  }, [patchSubagentConfig, settings, subagentKey, view.hostId]);

  const saveSubagentConfig = useCallback(async (method: RpcMethod, params: Record<string, unknown>) => {
    const hostId = view.hostId;
    if (!subagentKey || !hostId || subagentMutations.current.has(subagentKey)) return;
    subagentMutations.current.add(subagentKey);
    patchSubagentConfig(subagentKey, { busy: true, error: undefined });
    try {
      await callHostRpc(settings, hostId, method, { ...params, commandId: createCommandId() });
      await loadSubagentConfig();
    } catch (error) {
      patchSubagentConfig(subagentKey, { error: toErrorMessage(error) });
    } finally {
      subagentMutations.current.delete(subagentKey);
      patchSubagentConfig(subagentKey, { busy: subagentRequests.current.has(subagentKey) });
    }
  }, [loadSubagentConfig, patchSubagentConfig, settings, subagentKey, view.hostId]);

  /* P1-7:进入子代理会话时补载角色/网关 —— 会话设置与快捷条的模型下拉
   * 依赖 providers;若用户未曾打开过角色弹层,这里按需拉一次。 */
  useEffect(() => {
    if (mode !== 'real' || !isSubagentSession || view.name !== 'chat') {
      return;
    }
    if (hostSubagents.loaded || hostSubagents.busy) {
      return;
    }
    void loadSubagentConfig();
  }, [mode, isSubagentSession, view.name, hostSubagents.loaded, hostSubagents.busy, loadSubagentConfig]);

  /* ═══════ 新建会话 ═══════ */
  const openNewSession = useCallback(() => {
    setNewSessionError(undefined);
    setNewSessionOpen(true);
    if (mode === 'demo') {
      setAgents(DEMO_AGENTS);
      return;
    }
    void loadSubagentConfig();
    const hostId = view.hostId;
    if (!hostId) {
      return;
    }
    void (async () => {
      try {
        const result = await callHostRpc(settings, hostId, 'agents.list');
        if (isAgentStatusArray(result)) {
          setAgents(result);
        } else {
          setNewSessionError('agents.list 返回格式不正确。');
        }
      } catch (error) {
        setNewSessionError(toErrorMessage(error));
      }
    })();
    // 最近工作区摘要(SA-26):供 cwd 快捷回填;失败静默降级为空(不阻塞建会话主流程)。
    void (async () => {
      try {
        const result = (await callHostRpc(settings, hostId, 'workspaces.list', { limit: 50 })) as { workspaces?: WorkspaceSummary[] } | null;
        if (result && Array.isArray(result.workspaces)) {
          setWorkspaces(result.workspaces);
        }
      } catch {
        setWorkspaces([]);
      }
    })();
  }, [mode, settings, view.hostId, loadSubagentConfig]);

  const handleCreateSession = useCallback(
    (agentId: string, cwd: string, title: string) => {
      const hostId = view.hostId;
      if (!hostId) {
        return;
      }
      // P1-8:真实模式离线主机禁止创建 —— RPC 必然失败,绝不能先弹
      // 「已创建」的假 toast;演示模式的离线样例主机同样拦截并说明。
      const pool = mode === 'demo' ? DEMO_HOSTS : hosts;
      if (pool.some((host) => host.id === hostId && !host.online)) {
        setNewSessionError('主机离线,暂无法创建新会话。请待主机上线后重试。');
        return;
      }
      if (mode === 'demo') {
        const record: SessionRecord = {
          id: `demo-s-${Date.now()}`,
          workspaceId: cwd || 'default',
          profileId: agentId,
          title: title || '新会话',
          status: 'active',
          lastSeq: 0,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        setSessionsByHost((previous) => ({ ...previous, [hostId]: [...(previous[hostId] ?? []), record] }));
        setNewSessionOpen(false);
        navigate({ name: 'chat', hostId, sessionId: record.id });
        return;
      }
      setCreating(true);
      setNewSessionError(undefined);
      /* spawn 阶段提示(SA-26):RPC 是同步的,进度只反映等待阶段的诚实描述,
       * 绝不伪造"创建成功";RPC 结束或弹层关闭即清理。 */
      for (const timer of spawnTimersRef.current) {
        window.clearTimeout(timer);
      }
      spawnTimersRef.current = [
        window.setTimeout(() => setSpawnProgress('正在启动代理进程…'), 1_500),
        window.setTimeout(() => setSpawnProgress('正在与代理握手,首次启动可能较慢…'), 5_000),
      ];
      setSpawnProgress('正在校验参数并创建会话…');
      const clearSpawnProgress = () => {
        for (const timer of spawnTimersRef.current) {
          window.clearTimeout(timer);
        }
        spawnTimersRef.current = [];
        setSpawnProgress(null);
      };
      void (async () => {
        try {
          // M1.1 契约:regular agent 一律走 sessions.spawn(创建+启动+握手一体化),
          // 返回 {session, agent};失败时 hostd 自己回收空会话,列表不留僵尸行。
          const result = await callHostRpc(settings, hostId, 'sessions.spawn', {
            agentId,
            cwd,
            title: title || undefined,
            commandId: createCommandId(),
          });
          const payload = result as { session?: SessionRecord } | null;
          const record = payload && typeof payload === 'object' ? payload.session : undefined;
          if (!record || typeof record.id !== 'string') {
            throw new Error('sessions.spawn 返回格式不正确。');
          }
          if (cwd) {
            saveLastCwd(cwd);
          }
          setSessionsByHost((previous) => ({ ...previous, [hostId]: [...(previous[hostId] ?? []), record] }));
          setNewSessionOpen(false);
          navigate({ name: 'chat', hostId, sessionId: record.id });
        } catch (error) {
          setNewSessionError(toErrorMessage(error));
        } finally {
          clearSpawnProgress();
          setCreating(false);
        }
      })();
    },
    [mode, settings, view.hostId, hosts, notify, navigate],
  );

  const handleCreateSubagent = useCallback((roleId: string, cwd: string, title: string, task: string, effort?: string) => {
    const hostId = view.hostId;
    if (!hostId) return;
    // 重新提交前立即清空上一轮的错误,避免旧报错与新状态叠加。
    setNewSessionError(undefined);
    // 真实模式离线主机直接拦截,不发出虚假的「已创建」反馈。
    const pool = mode === 'demo' ? DEMO_HOSTS : hosts;
    if (pool.some((host) => host.id === hostId && !host.online)) {
      setNewSessionError('主机离线,暂无法创建新会话。请待主机上线后重试。');
      return;
    }
    if (mode === 'demo') {
      const role = subagentRoles.find((item) => item.id === roleId);
      const record: SessionRecord = { id: `demo-sub-${Date.now()}`, workspaceId: cwd || 'default', profileId: `subagent:${roleId}`, subagentRoleId: roleId, title: title || `${role?.name ?? roleId} 子代理`, status: 'active', activeModel: role?.defaultModel || fallbackDefaultModel, activeEffort: effort || role?.defaultEffort || 'medium', lastSeq: 0, createdAt: Date.now(), updatedAt: Date.now() };
      setSessionsByHost((previous) => ({ ...previous, [hostId]: [...(previous[hostId] ?? []), record] }));
      setNewSessionOpen(false);
      navigate({ name: 'chat', hostId, sessionId: record.id });
      return;
    }
    setCreating(true);
    void (async () => {
      try {
        const result = await callHostRpc(settings, hostId, 'subagents.run', { roleId, cwd, title, task, ...(effort ? { effort } : {}), background: true, commandId: createCommandId() }) as { sessionId?: string; subagent_session_id?: string };
        const sessionId = result.sessionId ?? result.subagent_session_id;
        if (!sessionId) throw new Error('subagents.run 未返回 sessionId');
        if (cwd) {
          saveLastCwd(cwd);
        }
        await loadSessions(hostId);
        setNewSessionOpen(false);
        navigate({ name: 'chat', hostId, sessionId });
      } catch (error) { setNewSessionError(toErrorMessage(error)); } finally { setCreating(false); }
    })();
  }, [mode, view.hostId, hosts, subagentRoles, fallbackDefaultModel, navigate, settings, loadSessions]);

  const openRolesSheet = useCallback(() => { setRolesSheetOpen(true); void loadSubagentConfig(); }, [loadSubagentConfig]);
  const closeRolesSheet = useCallback(() => setRolesSheetOpen(false), []);
  const handleSaveRole = useCallback((role: SubagentRole) => {
    if (mode === 'demo') {
      setDemoRoles((previous) => previous.some((item) => item.id === role.id) ? previous.map((item) => item.id === role.id ? role : item) : [...previous, role]);
      return;
    }
    void saveSubagentConfig('subagents.roles.save', { role });
  }, [mode, saveSubagentConfig]);
  const handleDeleteRole = useCallback((id: string) => {
    if (mode === 'demo') setDemoRoles((previous) => previous.filter((item) => item.id !== id));
    else void saveSubagentConfig('subagents.roles.delete', { id });
  }, [mode, saveSubagentConfig]);
  const handleResetRole = useCallback((id: string) => {
    if (mode === 'demo') {
      const original = demoRolesSeed().find((item) => item.id === id);
      if (original) setDemoRoles((previous) => previous.map((item) => item.id === id ? original : item));
      return;
    }
    void saveSubagentConfig('subagents.roles.reset', { id });
  }, [mode, saveSubagentConfig]);

  const handleSaveFallback = useCallback((model: string) => {
    if (mode === 'demo') setDemoFallback(model);
    else void saveSubagentConfig('subagents.fallback.save', { model });
  }, [mode, saveSubagentConfig]);
  const handleSaveProvider = useCallback((input: { id: string; name: string; protocol: string; baseUrl: string; apiKey?: string; defaultModel?: string }) => {
    if (mode === 'demo') { setDemoProviders((previous) => [...previous.filter((item) => item.id !== input.id), { ...input, enabled: true, hasApiKey: Boolean(input.apiKey), models: input.defaultModel ? [{ id: input.defaultModel }] : [], source: 'custom' }]); return; }
    void saveSubagentConfig('providers.save', { ...input, enabled: true });
  }, [mode, saveSubagentConfig]);

  const handleDeleteProvider = useCallback((id: string) => {
    if (mode === 'demo') { setDemoProviders((previous) => previous.filter((item) => item.id !== id)); return; }
    void saveSubagentConfig('providers.delete', { id });
  }, [mode, saveSubagentConfig]);

  /* ═══════ 连接与配对 ═══════ */
  const handleSaveConnection = useCallback(
    (relayUrl: string, ownerToken: string) => {
      const next: ConnectionSettings = { relayUrl, ownerToken };
      saveConnectionSettings(next);
      setSettings(next);
      setConnectionEpoch((epoch) => epoch + 1);
      setMode('real');
      setConnectOpen(false);
      resetToHosts();
    },
    [resetToHosts],
  );

  const handleUseDemo = useCallback(() => {
    void signOutCloud(settings);
    clearConnectionSettings();
    setSettings({ relayUrl: '', ownerToken: '' });
    setConnectionEpoch((epoch) => epoch + 1);
    setMode('demo');
    setConnectOpen(false);
    resetToHosts();
  }, [settings, resetToHosts]);

  const handlePair = useCallback(() => {
    if (mode === 'demo') {
      notify('演示模式无需配对;连接真实 Relay 后可生成配对码。');
      return;
    }
    setPairOpen(true);
  }, [mode, notify]);

  /* ═══════ 回调稳定化(M1-b):传给子视图/弹层的回调引用全部稳定 ═══════
   * 上游 ChatStream 已 memo、ChatView 由批次3 memo;引用稳定是 memo 生效的前提。
   * onBack 类统一走 handleBack(history.back),与系统返回键同路径。 */
  const handleHostsRefresh = useCallback(() => {
    if (mode === 'demo') {
      notify('演示模式下主机列表是固定的。');
      return;
    }
    void refreshHosts();
  }, [mode, notify, refreshHosts]);

  const handleOpenSession = useCallback(
    (sessionId: string) => {
      if (view.hostId) {
        openSession(view.hostId, sessionId);
      }
    },
    [view.hostId, openSession],
  );

  /* P2-2:「返回主代理会话」先检查历史栈上一条是否正是该父会话:
   * 若是(会话列表 → 父会话 → 子代理)直接 history.back(),避免栈中留下相邻重复父会话;
   * 否则(会话列表直进子代理)replaceState 改写当前条目,回退一步即回会话列表。 */
  const handleOpenParentSession = useCallback(
    (sessionId: string) => {
      if (!view.hostId) {
        return;
      }
      const state = window.history.state as HistoryState | null;
      if (
        !state?.root &&
        state?.prevView?.name === 'chat' &&
        state.prevView.hostId === view.hostId &&
        state.prevView.sessionId === sessionId
      ) {
        window.history.back();
        return;
      }
      const next: View = { name: 'chat', hostId: view.hostId, sessionId };
      window.history.replaceState({ root: false, view: next, prevView: state?.prevView }, '');
      setNavDir('back');
      setView(next);
    },
    [view.hostId],
  );

  const handleSessionsRefresh = useCallback(() => {
    if (mode === 'demo') {
      notify('演示模式下会话列表是本地数据。');
      return;
    }
    if (view.hostId) {
      void loadSessions(view.hostId);
    }
  }, [mode, notify, loadSessions, view.hostId]);

  const handleOpenSettings = useCallback(() => setSettingsOpen(true), []);
  const handleOpenConnect = useCallback(() => setConnectOpen(true), []);
  const handleCloseNewSession = useCallback(() => {
    setNewSessionOpen(false);
    // 关闭弹层即清理 spawn 阶段提示与计时器(不伪造成功,也不留陈旧文案)。
    for (const timer of spawnTimersRef.current) {
      window.clearTimeout(timer);
    }
    spawnTimersRef.current = [];
    setSpawnProgress(null);
  }, []);
  const handleClearNewSessionError = useCallback(() => setNewSessionError(undefined), []);
  const handleCloseSettings = useCallback(() => setSettingsOpen(false), []);
  const handleCloseConnect = useCallback(() => setConnectOpen(false), []);
  const handleClosePair = useCallback(() => setPairOpen(false), []);

  /* ═══════ SA-26:目录浏览桥(fs.list) ═══════
   * 固定 directoriesOnly/limit;path===undefined 时省略字段表示用户家目录(契约语义)。 */
  const handleListDirectory = useCallback(
    async (path?: string): Promise<FSListResult> => {
      const hostId = view.hostId;
      if (!hostId || mode !== 'real') {
        throw new Error('当前模式不支持目录浏览。');
      }
      const params: Record<string, unknown> = { directoriesOnly: true, limit: 200 };
      if (path !== undefined) {
        params.path = path;
      }
      return (await callHostRpc(settings, hostId, 'fs.list', params)) as FSListResult;
    },
    [mode, settings, view.hostId],
  );

  /* ═══════ SA-26:会话设置 — 进程诊断/恢复/强杀 ═══════ */
  const handleLoadDebug = useCallback(async (): Promise<SessionsDebugResult> => {
    if (!chatHostId || !chatSessionId || mode !== 'real') {
      throw new Error('当前模式不支持进程诊断。');
    }
    return (await callHostRpc(settings, chatHostId, 'sessions.debug', { sessionId: chatSessionId })) as SessionsDebugResult;
  }, [mode, settings, chatHostId, chatSessionId]);

  const handleRecoverProcess = useCallback(async (): Promise<void> => {
    if (!chatHostId || !chatSessionId || mode !== 'real') {
      throw new Error('当前模式不支持进程恢复。');
    }
    await callHostRpc(settings, chatHostId, 'sessions.load', { sessionId: chatSessionId, commandId: createCommandId() });
  }, [mode, settings, chatHostId, chatSessionId]);

  const handleKillProcess = useCallback(async (): Promise<void> => {
    if (!chatHostId || !chatSessionId || mode !== 'real') {
      throw new Error('当前模式不支持强杀进程。');
    }
    // 组件已做二次确认,这里直接执行(hostd 对本就不在的进程也返回 wasRunning=false 成功)。
    await callHostRpc(settings, chatHostId, 'sessions.kill', { sessionId: chatSessionId, commandId: createCommandId() });
  }, [mode, settings, chatHostId, chatSessionId]);

  /* ═══════ SA-26:Git Diff 弹层 ═══════
   * workspace 定位:优先 session.workspaceId,缺省 cwd fallback;
   * 非 Git 仓库是成功 isRepo=false(workspace_not_repo 错误同样映射),绝不显示普通红色错误。 */
  const gitLocator = useMemo((): Record<string, unknown> => {
    if (!currentSession) {
      return {};
    }
    if (currentSession.workspaceId) {
      return { workspaceId: currentSession.workspaceId };
    }
    if (currentSession.cwd) {
      return { cwd: currentSession.cwd };
    }
    return {};
  }, [currentSession]);

  const loadGitStatus = useCallback(async (): Promise<WorkspaceGitStatusResult | null> => {
    if (!chatHostId || mode !== 'real') {
      return null;
    }
    try {
      const result = (await callHostRpc(settings, chatHostId, 'workspace.gitStatus', gitLocator)) as WorkspaceGitStatusResult;
      return result && typeof result === 'object' ? result : null;
    } catch (error) {
      if (toErrorMessage(error).includes('workspace_not_repo')) {
        return { cwd: '', isRepo: false, detached: false, ahead: 0, behind: 0, clean: true, stagedCount: 0, modifiedCount: 0, untrackedCount: 0, conflictedCount: 0, entries: [], truncated: false, generatedAt: Date.now() };
      }
      throw error;
    }
  }, [mode, settings, chatHostId, gitLocator]);

  const loadGitDiff = useCallback(
    async (scope: 'unstaged' | 'staged', path?: string): Promise<WorkspaceGitDiffResult | null> => {
      if (!chatHostId || mode !== 'real') {
        return null;
      }
      const params: Record<string, unknown> = { ...gitLocator, staged: scope === 'staged' };
      if (path !== undefined) {
        params.path = path;
      }
      try {
        const result = (await callHostRpc(settings, chatHostId, 'workspace.gitDiff', params)) as WorkspaceGitDiffResult;
        return result && typeof result === 'object' ? result : null;
      } catch (error) {
        if (toErrorMessage(error).includes('workspace_not_repo')) {
          return null;
        }
        throw error;
      }
    },
    [mode, settings, chatHostId, gitLocator],
  );

  const refreshGitDiffSheet = useCallback(
    (scope: 'unstaged' | 'staged', path?: string) => {
      const request = ++gitRequestRef.current;
      setGitLoading(true);
      setGitDiffLoading(true);
      setGitError(null);
      void (async () => {
        try {
          const status = await loadGitStatus();
          if (gitRequestRef.current !== request) {
            return;
          }
          setGitStatus(status);
          setGitLoading(false);
          if (!status || status.isRepo !== true) {
            // 非仓库:成功空态,绝不再调 gitDiff。
            setGitDiff(null);
            setGitDiffLoading(false);
            return;
          }
          const diff = await loadGitDiff(scope, path);
          if (gitRequestRef.current !== request) {
            return;
          }
          setGitDiff(diff);
          // listFiles 只在"全量 diff 新鲜"时更新:单文件 diff 的 files[] 只有单文件,不能污染列表。
          if (diff && path === undefined) {
            setGitListFiles(diff.files);
          }
        } catch (error) {
          if (gitRequestRef.current === request) {
            setGitError(toErrorMessage(error));
          }
        } finally {
          if (gitRequestRef.current === request) {
            setGitLoading(false);
            setGitDiffLoading(false);
          }
        }
      })();
    },
    [loadGitStatus, loadGitDiff],
  );

  const handleOpenGitDiff = useCallback(() => {
    if (mode !== 'real') {
      // 演示降级:清晰中文提示,不发真实 RPC,也不打开必然全空的弹层。
      notify('演示模式没有真实工作区,Git 变更不可用。');
      return;
    }
    setGitScope('unstaged');
    setGitSelectedPath(undefined);
    setGitStatus(null);
    setGitDiff(null);
    setGitListFiles(undefined);
    setGitError(null);
    setGitDiffOpen(true);
    refreshGitDiffSheet('unstaged', undefined);
  }, [mode, notify, refreshGitDiffSheet]);

  const handleCloseGitDiff = useCallback(() => {
    setGitDiffOpen(false);
    gitRequestRef.current += 1;
  }, []);

  const handleGitScopeChange = useCallback(
    (scope: 'unstaged' | 'staged') => {
      setGitScope(scope);
      setGitSelectedPath(undefined);
      refreshGitDiffSheet(scope, undefined);
    },
    [refreshGitDiffSheet],
  );

  const handleGitSelectFile = useCallback(
    (path?: string) => {
      setGitSelectedPath(path);
      refreshGitDiffSheet(gitScope, path);
    },
    [gitScope, refreshGitDiffSheet],
  );

  const handleGitRefresh = useCallback(() => {
    refreshGitDiffSheet(gitScope, gitSelectedPath);
  }, [gitScope, gitSelectedPath, refreshGitDiffSheet]);

  /* ═══════ SA-26:通知设置弹层 ═══════
   * secret/patch 绝不日志;save/test 错误 rethrow 给组件内联显示。 */
  const handleOpenNotifySettings = useCallback(() => {
    if (mode !== 'real') {
      // 演示降级:清晰中文提示,不发真实 RPC。
      notify('演示模式不提供通知设置;连接真实主机后可配置通知渠道。');
      return;
    }
    setNotifyConfig(null);
    setNotifyError(null);
    setNotifyOpen(true);
    if (!chatHostId) {
      return;
    }
    setNotifyLoading(true);
    void (async () => {
      try {
        const result = (await callHostRpc(settings, chatHostId, 'notify.config.get')) as { config?: NotifyConfig } | null;
        if (result && result.config) {
          setNotifyConfig(result.config);
        }
      } catch (error) {
        setNotifyError(toErrorMessage(error));
      } finally {
        setNotifyLoading(false);
      }
    })();
  }, [mode, settings, chatHostId, notify]);

  const handleCloseNotifySettings = useCallback(() => setNotifyOpen(false), []);

  const handleNotifySave = useCallback(
    async (patch: NotifyConfigPatch): Promise<void> => {
      if (!chatHostId || mode !== 'real') {
        throw new Error('当前模式不支持通知设置。');
      }
      setNotifySaving(true);
      try {
        const result = (await callHostRpc(settings, chatHostId, 'notify.config.save', {
          commandId: createCommandId(),
          config: patch,
        })) as { config?: NotifyConfig } | null;
        if (result && result.config) {
          setNotifyConfig(result.config);
        }
        setNotifyError(null);
      } catch (error) {
        // rethrow 给组件显示;绝不在这里日志 patch/secret。
        setNotifyError(toErrorMessage(error));
        throw error;
      } finally {
        setNotifySaving(false);
      }
    },
    [mode, settings, chatHostId],
  );

  const handleNotifyTest = useCallback(async (): Promise<NotifyTestResult> => {
    if (!chatHostId || mode !== 'real') {
      throw new Error('当前模式不支持通知测试。');
    }
    setNotifyTesting(true);
    try {
      const result = (await callHostRpc(settings, chatHostId, 'notify.test', { commandId: createCommandId() })) as NotifyTestResult;
      return result;
    } finally {
      setNotifyTesting(false);
    }
  }, [mode, settings, chatHostId]);

  /* ═══════ SA-26:用量统计弹层(主机长按菜单进入) ═══════ */
  const loadUsageStats = useCallback(
    async (hostId: string) => {
      const request = ++usageRequestRef.current;
      setUsageLoading(true);
      setUsageError(null);
      try {
        const result = (await callHostRpc(settings, hostId, 'stats.usage', { days: 14 })) as StatsUsageResult;
        if (usageRequestRef.current === request) {
          setUsageData(result && typeof result === 'object' ? result : null);
        }
      } catch (error) {
        if (usageRequestRef.current === request) {
          setUsageError(toErrorMessage(error));
        }
      } finally {
        if (usageRequestRef.current === request) {
          setUsageLoading(false);
        }
      }
    },
    [settings],
  );

  const handleOpenUsageStats = useCallback(
    (hostId: string) => {
      setUsageHostId(hostId);
      setUsageData(null);
      setUsageError(null);
      setUsageOpen(true);
      void loadUsageStats(hostId);
    },
    [loadUsageStats],
  );

  const handleCloseUsageStats = useCallback(() => {
    setUsageOpen(false);
    usageRequestRef.current += 1;
  }, []);

  const handleUsageRefresh = useCallback(() => {
    if (usageHostId) {
      void loadUsageStats(usageHostId);
    }
  }, [usageHostId, loadUsageStats]);

  /* ═══════ SA-26:主机重命名/解绑(真实模式;演示模式不传回调走组件本地降级提示) ═══════ */
  const handleRenameHost = useCallback(
    async (hostId: string, name: string) => {
      await renameHost(settings, hostId, name);
      await refreshHosts();
    },
    [settings, refreshHosts],
  );

  const handleDeleteHost = useCallback(
    async (hostId: string) => {
      await deleteHost(settings, hostId);
      await refreshHosts();
    },
    [settings, refreshHosts],
  );

  /* ═══════ SA-26:会话置顶/重命名/归档/删除(真实模式;演示降级同上) ═══════ */
  const handleUpdateSession = useCallback(
    async (sessionId: string, patch: { title?: string; pinned?: boolean; archived?: boolean }) => {
      const hostId = view.hostId;
      if (!hostId || mode !== 'real') {
        throw new Error('当前模式不支持会话管理。');
      }
      await callHostRpc(settings, hostId, 'sessions.update', { sessionId, ...patch, commandId: createCommandId() });
      await loadSessions(hostId);
    },
    [mode, settings, view.hostId, loadSessions],
  );

  const handleDeleteSession = useCallback(
    async (sessionId: string) => {
      const hostId = view.hostId;
      if (!hostId || mode !== 'real') {
        throw new Error('当前模式不支持会话管理。');
      }
      await callHostRpc(settings, hostId, 'sessions.delete', { sessionId, commandId: createCommandId() });
      await loadSessions(hostId);
      // 删除的正是当前打开的会话(双栏侧栏可直接删正在看的会话):
      // 会话行已不存在,聊天视图只会落入幽灵合成记录,退回会话列表。
      if (view.name === 'chat' && view.sessionId === sessionId) {
        navigate({ name: 'sessions', hostId });
      }
    },
    [mode, settings, view, loadSessions, navigate],
  );

  /* ═══════ SA-26:连接 Profile 选择/删除回调 ═══════ */
  const applyConnection = useCallback(
    (relayUrl: string, ownerToken: string) => {
      const next: ConnectionSettings = { relayUrl, ownerToken };
      saveConnectionSettings(next);
      setSettings(next);
      setConnectionEpoch((epoch) => epoch + 1);
      setMode('real');
      resetToHosts();
    },
    [resetToHosts],
  );

  const handleSelectProfile = useCallback(
    (profileId: string) => {
      const profile = listRelayProfiles().find((item) => item.id === profileId);
      if (!profile) {
        return;
      }
      setConnectOpen(false);
      applyConnection(profile.relayUrl, profile.ownerToken);
    },
    [applyConnection],
  );

  const handleRemoveProfile = useCallback(
    (_profileId: string, wasActive = false) => {
      // ConnectSheet 在删除前捕获 wasActive;此处绝不能反查 Profile 库,
      // 因为存储层已经同步删除并清掉 legacy 两键(M3 P1 时序 bug)。
      if (mode === 'real' && wasActive && settings.authMode !== 'cloud') {
        clearConnectionSettings();
        setSettings({ relayUrl: '', ownerToken: '' });
        setConnectionEpoch((epoch) => epoch + 1);
        setMode('demo');
        resetToHosts();
      }
    },
    [mode, settings.authMode, resetToHosts],
  );

  const relayLabel = useMemo(() => {
    if (mode === 'demo' || !settings.relayUrl) {
      return '';
    }
    try {
      const url = new URL(settings.relayUrl);
      return url.port ? `${url.hostname}:${url.port}` : url.hostname;
    } catch {
      return settings.relayUrl;
    }
  }, [mode, settings.relayUrl]);

  /* ═══════ SA-26:?hostId/sessionId/approvalId 深链(通知深链/PWA 快捷方式) ═══════
   * 挂载时解析一次;真实模式主机列表到达后兑现:hostId 命中即进入会话列表,
   * 带 sessionId 直进聊天,带 approvalId 交给 ChatView 滚动定位+闪烁。
   * query 只读不写;token 从不走 query(deepLink.ts 契约)。 */
  const deepLinkConsumedinReal = useRef(false);
  useEffect(() => {
    if (mode !== 'real' || deepLinkConsumedinReal.current || hosts.length === 0) {
      return;
    }
    const target = deepLinkTargetRef.current;
    if (!target.hostId) {
      deepLinkConsumedinReal.current = true;
      return;
    }
    const host = hosts.find((item) => item.id === target.hostId);
    if (!host) {
      // 主机列表已到达而目标主机不存在(已解绑/其它账号):消费掉,回落默认视图,不反复重试。
      deepLinkConsumedinReal.current = true;
      return;
    }
    deepLinkConsumedinReal.current = true;
    if (target.sessionId) {
      if (target.approvalId) {
        setDeepLinkApproval({ sessionId: target.sessionId, approvalId: target.approvalId });
      }
      navigate({ name: 'chat', hostId: host.id, sessionId: target.sessionId });
    } else {
      navigate({ name: 'sessions', hostId: host.id });
    }
    void loadSessions(host.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, hosts, navigate, loadSessions]);

  /* ═══════ SA-26:双栏布局(≥900px 宽且 ≥600px 高;sessions/chat 且有 host 时启用) ═══════ */
  const [splitViewport, setSplitViewport] = useState(detectSplitViewport);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return undefined;
    }
    let media: MediaQueryList | null = null;
    try {
      media = window.matchMedia(SPLIT_MEDIA_QUERY);
    } catch {
      return undefined;
    }
    const update = () => setSplitViewport(media?.matches === true);
    update();
    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', update);
      return () => media?.removeEventListener('change', update);
    }
    return undefined;
  }, []);

  const splitActive = splitViewport && (view.name === 'sessions' || view.name === 'chat') && Boolean(currentHost);

  /* ═══════ SA-26:边缘侧滑返回(hook 内已自判 coarse pointer;hosts 根与 split 禁用) ═══════ */
  const edgeSwipe = useEdgeSwipeBack({
    onBack: handleBack,
    enabled: view.name !== 'hosts' && !splitActive,
  });

  const viewKey = `${view.name}:${view.hostId ?? ''}:${view.sessionId ?? ''}`;

  /* ═══════════════════════════ 渲染 ═══════════════════════════ */
  const sessionsViewNode =
    view.hostId && currentHost ? (
      <SessionsView
        host={currentHost}
        sessions={currentSessions}
        loading={sessionsLoading}
        error={sessionsError}
        onBack={handleBack}
        onOpenSession={handleOpenSession}
        onNewSession={openNewSession}
        onOpenSubagentSettings={openRolesSheet}
        onRefresh={handleSessionsRefresh}
        onUpdateSession={mode === 'real' ? handleUpdateSession : undefined}
        onDeleteSession={mode === 'real' ? handleDeleteSession : undefined}
      />
    ) : null;

  const chatViewNode =
    chatSessionId && currentHost && currentSession ? (
      <ChatView
        host={currentHost}
        session={currentSession}
        vm={renderVm}
        status={sourceStatus}
        responding={responding}
        modes={effectiveModes}
        configOptions={effectiveConfigOptions}
        onBack={handleBack}
        onOpenSession={handleOpenSession}
        onOpenParentSession={handleOpenParentSession}
        onOpenSettings={handleOpenSettings}
        onSend={handleSend}
        onStop={handleStop}
        onSetMode={handleSetMode}
        onSetConfig={handleSetConfig}
        onRespond={handleRespond}
        onNotify={notify}
        hasEarlier={hasEarlier}
        loadingEarlier={loadingEarlier}
        onLoadEarlier={handleLoadEarlier}
        onLoadBlob={mode === 'real' ? handleLoadBlob : undefined}
        onRetryImage={mode === 'real' ? handleRetryImage : undefined}
        onCancelApproval={mode === 'real' ? handleCancelApproval : undefined}
        deepLinkApprovalId={deepLinkApproval && deepLinkApproval.sessionId === chatSessionId ? deepLinkApproval.approvalId : undefined}
        onOpenGitDiff={handleOpenGitDiff}
        onOpenNotifySettings={handleOpenNotifySettings}
      />
    ) : null;

  return (
    <div className="app-frame" data-layout={splitActive ? 'split' : undefined}>
      <div className="app-strip">
        <span className={`app-strip-dot ${mode === 'demo' ? 'demo' : hostsError ? 'warn' : ''}`} />
        <span className="app-strip-text">
          {mode === 'demo' ? (
            <>
              <b>演示模式</b>
              {' · 未连接真实 Relay'}
            </>
          ) : hostsError ? (
            <b>连接失败 · 点击右侧"连接"重试</b>
          ) : (
            <>
              已连接 <b>{relayLabel || 'Relay'}</b>
            </>
          )}
        </span>
        <button type="button" className="app-strip-btn hit" onClick={handleOpenConnect}>
          连接
        </button>
      </div>

      {splitActive ? (
        /* 双栏(split):左侧固定宽度会话列表,右侧聊天区;单一数据流仍由 view 驱动,
           侧栏只是同一份 sessions 数据的第二个渲染出口,绝不复制事件源。 */
        <div className="app-split-body">
          <aside className="app-split-sidebar">
            <ErrorBoundary resetKeys={[view.hostId ?? '']}>{sessionsViewNode}</ErrorBoundary>
          </aside>
          <div className="app-split-content" key={`split-content:${view.sessionId ?? 'none'}`}>
            <ErrorBoundary resetKeys={[viewKey]}>
              {view.name === 'chat' && chatViewNode ? (
                chatViewNode
              ) : (
                <div className="app-split-empty">
                  <div className="app-split-empty-title">选择会话…</div>
                  <div className="app-split-empty-sub">从左侧列表选择一个会话,或新建会话开始</div>
                </div>
              )}
            </ErrorBoundary>
          </div>
        </div>
      ) : (
        <div key={viewKey} className={navDir === 'back' ? 'app-view app-view-back' : 'app-view'} style={edgeSwipe.style}>
          <ErrorBoundary resetKeys={[viewKey]}>
          {view.name === 'hosts' ? (
            <HostsView
              hosts={displayedHosts}
              loading={mode === 'real' && hostsLoading}
              error={mode === 'real' ? hostsError : undefined}
              onOpenHost={openHost}
              onPair={handlePair}
              onRefresh={handleHostsRefresh}
              onRenameHost={mode === 'real' ? handleRenameHost : undefined}
              onDeleteHost={mode === 'real' ? handleDeleteHost : undefined}
              onOpenUsageStats={mode === 'real' ? handleOpenUsageStats : undefined}
            />
          ) : null}

          {view.name === 'sessions' && view.hostId && currentHost ? sessionsViewNode : null}

          {view.name === 'chat' && chatSessionId && currentHost && currentSession ? chatViewNode : null}
          </ErrorBoundary>
        </div>
      )}

      <NewSessionSheet
        key={`new-session:${subagentKey ?? mode}`}
        open={newSessionOpen}
        agents={agents}
        roles={subagentRoles}
        creating={creating}
        error={newSessionError}
        onClose={handleCloseNewSession}
        onCreate={handleCreateSession}
        onCreateSubagent={handleCreateSubagent}
        onClearError={handleClearNewSessionError}
        workspaces={mode === 'real' ? workspaces : undefined}
        onListDirectory={mode === 'real' ? handleListDirectory : undefined}
        spawnProgress={spawnProgress}
      />

      <SubagentRolesSheet
        key={`subagent-roles:${subagentKey ?? mode}`}
        open={rolesSheetOpen}
        roles={subagentRoles}
        providers={providers}
        fallbackDefaultModel={fallbackDefaultModel}
        busy={hostSubagents.busy}
        loading={mode === 'real' && Boolean(hostSubagents.busy)}
        error={hostSubagents.error}
        onClose={closeRolesSheet}
        onSaveRole={handleSaveRole}
        onDeleteRole={handleDeleteRole}
        onResetRole={handleResetRole}
        onSaveFallback={handleSaveFallback}
        onSaveProvider={handleSaveProvider}
        onDeleteProvider={handleDeleteProvider}
        onNotify={notify}
      />

      <SettingsSheet
        open={settingsOpen}
        session={currentSession}
        modeId={vm.modeId}
        modes={effectiveModes}
        configOptions={effectiveConfigOptions}
        availableCommands={vm.availableCommands}
        busy={responding || updatingSettings}
        onClose={handleCloseSettings}
        onSetMode={handleSetMode}
        onSetConfig={handleSetConfig}
        onLoadDebug={mode === 'real' ? handleLoadDebug : undefined}
        onRecoverProcess={mode === 'real' ? handleRecoverProcess : undefined}
        onKillProcess={mode === 'real' ? handleKillProcess : undefined}
      />

      <GitDiffSheet
        open={gitDiffOpen}
        onClose={handleCloseGitDiff}
        status={gitStatus}
        diff={gitDiff}
        listFiles={gitListFiles}
        loading={gitLoading}
        diffLoading={gitDiffLoading}
        error={gitError}
        scope={gitScope}
        onScopeChange={handleGitScopeChange}
        onRefresh={handleGitRefresh}
        onSelectFile={handleGitSelectFile}
      />

      <NotifySettingsSheet
        open={notifyOpen}
        onClose={handleCloseNotifySettings}
        config={notifyConfig}
        loading={notifyLoading}
        saving={notifySaving}
        testing={notifyTesting}
        error={notifyError}
        onSave={handleNotifySave}
        onTest={handleNotifyTest}
      />

      <UsageStatsSheet
        open={usageOpen}
        onClose={handleCloseUsageStats}
        data={usageData}
        loading={usageLoading}
        error={usageError}
        onRefresh={handleUsageRefresh}
      />

      <ConnectSheet
        open={connectOpen}
        settings={settings}
        onClose={handleCloseConnect}
        onSave={handleSaveConnection}
        onUseDemo={handleUseDemo}
        onSelectProfile={handleSelectProfile}
        onRemoveProfile={handleRemoveProfile}
      />

      <PairSheet open={pairOpen} settings={settings} hosts={hosts} onHostsRefresh={() => refreshHosts()} onClose={handleClosePair} />

      <UpdateBanner
        snapshot={updateSnapshot}
        onRefreshWeb={() => void appUpdaterRef.current?.refreshWeb()}
        onDismissWeb={() => appUpdaterRef.current?.dismissWebUpdate()}
        onDismissApk={() => appUpdaterRef.current?.dismissApkUpdate()}
      />

      <div className="app-toasts" aria-live="polite">
        {toasts.map((toast) => (
          <div key={toast.id} className={`app-toast ${toast.show ? 'show' : ''}`}>
            {toast.text}
          </div>
        ))}
      </div>
    </div>
  );
}
