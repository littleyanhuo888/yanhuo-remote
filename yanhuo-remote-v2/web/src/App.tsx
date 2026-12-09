import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { NewSessionSheet } from './components/sheets/NewSessionSheet';
import { SettingsSheet } from './components/sheets/SettingsSheet';
import { callHostRpc, listHosts, toErrorMessage, type ConnectionSettings } from './lib/api';
import { JournalPoller, MockEventSource, type ChatEventSource, type ChatSourceCallbacks, type SourceStatus } from './lib/engine';
import { clearConnectionSettings, loadConnectionSettings, saveConnectionSettings } from './lib/storage';
import type { AgentStatus, HostSummary, SessionRecord } from './lib/types';
import { isAgentStatusArray, isSessionRecordArray } from './lib/types';
import { ChatAggregator, emptyChatViewModel, type ChatViewModel } from './lib/viewModels';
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
  const [sourceStatus, setSourceStatus] = useState<SourceStatus>('stopped');
  const [responding, setResponding] = useState(false);
  const [updatingSettings, setUpdatingSettings] = useState(false);

  const [newSessionOpen, setNewSessionOpen] = useState(false);
  const [agents, setAgents] = useState<AgentStatus[]>([]);
  const [creating, setCreating] = useState(false);
  const [newSessionError, setNewSessionError] = useState<string | undefined>(undefined);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [connectOpen, setConnectOpen] = useState(false);
  const [pairOpen, setPairOpen] = useState(false);

  const [toasts, setToasts] = useState<Toast[]>([]);
  const toastSeq = useRef(0);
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
    } finally {
      setHostsLoading(false);
    }
  }, [mode, settings]);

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

  const navigate = useCallback((next: View) => {
    window.history.pushState({ root: false, view: next }, '');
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

  // manifest shortcut ?view=sessions:真实模式主机列表异步到达后兑现一次。
  const deepLinkHandledRef = useRef(false);
  useEffect(() => {
    if (mode !== 'real' || deepLinkHandledRef.current || readViewParam() !== 'sessions' || hosts.length === 0) {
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

  /* ═══════ 事件源生命周期(进入聊天视图时启动,离开时停止) ═══════ */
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
    // P2-2:演示模式离线主机不启动 mock 源 —— 聊天流为空、状态条空闲
    // (status=stopped,非 backoff),与 composer 离线守卫、头部"· 离线"标识一致。
    if (mode === 'demo' && DEMO_HOSTS.some((host) => host.id === chatHostId && !host.online)) {
      setSourceStatus('stopped');
      return undefined;
    }
    setSourceStatus('running');
    let active = true;
    const callbacks: ChatSourceCallbacks = {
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
    const source: ChatEventSource =
      mode === 'demo'
        ? new MockEventSource({ sessionId: chatSessionId, callbacks })
        : new JournalPoller({ settings, hostId: chatHostId, sessionId: chatSessionId, callbacks });
    sourceRef.current = source;
    source.start();
    return () => {
      active = false;
      source.stop();
      sourceRef.current = null;
    };
  }, [chatSessionId, chatHostId, mode, settings]);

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

  /* ═══════ 聊天动作(演示模式走 mock 源,真实模式走 RPC) ═══════ */
  const mockSource = (): MockEventSource | null => {
    if (mode === 'demo' && sourceRef.current instanceof MockEventSource) {
      return sourceRef.current;
    }
    return null;
  };

  const handleSend = useCallback(
    (text: string) => {
      const mock = mockSource();
      if (mock) {
        mock.sendPrompt(text);
        return;
      }
      if (!chatHostId || !chatSessionId) {
        return;
      }
      void (async () => {
        try {
          await callHostRpc(settings, chatHostId, 'sessions.prompt', {
            sessionId: chatSessionId,
            prompt: text,
            commandId: createCommandId(),
          });
        } catch (error) {
          notify(toErrorMessage(error));
        }
      })();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [mode, settings, chatHostId, chatSessionId],
  );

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
    (item: { requestId: string | number }, optionId: string) => {
      const mock = mockSource();
      if (mock) {
        mock.resolveApproval(String(item.requestId), optionId);
        return;
      }
      if (!chatHostId || !chatSessionId) {
        return;
      }
      setResponding(true);
      void (async () => {
        try {
          await callHostRpc(settings, chatHostId, 'approvals.respond', {
            sessionId: chatSessionId,
            requestId: item.requestId,
            optionId,
            commandId: createCommandId(),
          });
        } catch (error) {
          notify(toErrorMessage(error));
        } finally {
          setResponding(false);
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
        } catch (error) {
          notify(toErrorMessage(error));
        } finally {
          setUpdatingSettings(false);
        }
      })();
    },
    [mode, settings, chatHostId, chatSessionId, notify],
  );

  /* ═══════ 新建会话 ═══════ */
  const openNewSession = useCallback(() => {
    setNewSessionError(undefined);
    setNewSessionOpen(true);
    if (mode === 'demo') {
      setAgents(DEMO_AGENTS);
      return;
    }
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
  }, [mode, settings, view.hostId]);

  const handleCreateSession = useCallback(
    (agentId: string, cwd: string, title: string) => {
      const hostId = view.hostId;
      if (!hostId) {
        return;
      }
      // P2-3:离线主机上新建会话:先 toast 提示再继续创建(演示/真实模式一致)。
      const pool = mode === 'demo' ? DEMO_HOSTS : hosts;
      if (pool.some((host) => host.id === hostId && !host.online)) {
        notify('主机当前离线:会话已创建,待主机上线后可用');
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
      void (async () => {
        try {
          const result = await callHostRpc(settings, hostId, 'sessions.create', {
            workspaceId: 'default',
            profileId: agentId,
            cwd,
            title: title || undefined,
            commandId: createCommandId(),
          });
          const record = result as SessionRecord;
          if (!record || typeof record.id !== 'string') {
            throw new Error('sessions.create 返回格式不正确。');
          }
          setSessionsByHost((previous) => ({ ...previous, [hostId]: [...(previous[hostId] ?? []), record] }));
          setNewSessionOpen(false);
          navigate({ name: 'chat', hostId, sessionId: record.id });
        } catch (error) {
          setNewSessionError(toErrorMessage(error));
        } finally {
          setCreating(false);
        }
      })();
    },
    [mode, settings, view.hostId, hosts, notify, navigate],
  );

  /* ═══════ 连接与配对 ═══════ */
  const handleSaveConnection = useCallback(
    (relayUrl: string, ownerToken: string) => {
      const next: ConnectionSettings = { relayUrl, ownerToken };
      saveConnectionSettings(next);
      setSettings(next);
      setMode('real');
      setConnectOpen(false);
      resetToHosts();
    },
    [resetToHosts],
  );

  const handleUseDemo = useCallback(() => {
    clearConnectionSettings();
    setSettings({ relayUrl: '', ownerToken: '' });
    setMode('demo');
    setConnectOpen(false);
    resetToHosts();
  }, [resetToHosts]);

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
  const handleCloseNewSession = useCallback(() => setNewSessionOpen(false), []);
  const handleCloseSettings = useCallback(() => setSettingsOpen(false), []);
  const handleCloseConnect = useCallback(() => setConnectOpen(false), []);
  const handleClosePair = useCallback(() => setPairOpen(false), []);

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

  const viewKey = `${view.name}:${view.hostId ?? ''}:${view.sessionId ?? ''}`;

  /* ═══════════════════════════ 渲染 ═══════════════════════════ */
  return (
    <div className="app-frame">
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

      <div key={viewKey} className={navDir === 'back' ? 'app-view app-view-back' : 'app-view'}>
        {view.name === 'hosts' ? (
          <HostsView
            hosts={displayedHosts}
            loading={mode === 'real' && hostsLoading}
            error={mode === 'real' ? hostsError : undefined}
            onOpenHost={openHost}
            onPair={handlePair}
            onRefresh={handleHostsRefresh}
          />
        ) : null}

        {view.name === 'sessions' && view.hostId && currentHost ? (
          <SessionsView
            host={currentHost}
            sessions={currentSessions}
            loading={sessionsLoading}
            error={sessionsError}
            onBack={handleBack}
            onOpenSession={handleOpenSession}
            onNewSession={openNewSession}
            onRefresh={handleSessionsRefresh}
          />
        ) : null}

        {view.name === 'chat' && chatSessionId && currentHost && currentSession ? (
          <ChatView
            host={currentHost}
            session={currentSession}
            vm={vm}
            status={sourceStatus}
            responding={responding}
            modes={MODES}
            onBack={handleBack}
            onOpenSettings={handleOpenSettings}
            onSend={handleSend}
            onStop={handleStop}
            onSetMode={handleSetMode}
            onSetConfig={handleSetConfig}
            onRespond={handleRespond}
            onNotify={notify}
          />
        ) : null}
      </div>

      <NewSessionSheet
        open={newSessionOpen}
        agents={agents}
        creating={creating}
        error={newSessionError}
        onClose={handleCloseNewSession}
        onCreate={handleCreateSession}
      />

      <SettingsSheet
        open={settingsOpen}
        session={currentSession}
        modeId={vm.modeId}
        modes={MODES}
        configOptions={vm.configOptions}
        availableCommands={vm.availableCommands}
        busy={responding || updatingSettings}
        onClose={handleCloseSettings}
        onSetMode={handleSetMode}
        onSetConfig={handleSetConfig}
      />

      <ConnectSheet
        open={connectOpen}
        settings={settings}
        onClose={handleCloseConnect}
        onSave={handleSaveConnection}
        onUseDemo={handleUseDemo}
      />

      <PairSheet open={pairOpen} settings={settings} onClose={handleClosePair} />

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
