import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { NewSessionSheet } from './components/sheets/NewSessionSheet';
import { SettingsSheet } from './components/sheets/SettingsSheet';
import { callHostRpc, listHosts, toErrorMessage, type ConnectionSettings } from './lib/api';
import { JournalPoller, MockEventSource, type ChatEventSource, type ChatSourceCallbacks, type SourceStatus } from './lib/engine';
import { clearConnectionSettings, loadConnectionSettings, saveConnectionSettings } from './lib/storage';
import type { AgentStatus, HostSummary, JournalEvent, SessionRecord } from './lib/types';
import { isAgentStatusArray, isSessionRecordArray } from './lib/types';
import { buildChatViewModel } from './lib/viewModels';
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

interface Toast {
  id: number;
  text: string;
  show: boolean;
}

/* ═══════════════════════════ App 外壳 ═══════════════════════════ */

export default function App() {
  const [settings, setSettings] = useState<ConnectionSettings>(() => loadConnectionSettings());
  const [mode, setMode] = useState<'demo' | 'real'>(() => {
    const saved = loadConnectionSettings();
    return saved.relayUrl && saved.ownerToken ? 'real' : 'demo';
  });

  const [view, setView] = useState<View>({ name: 'hosts' });
  const [hosts, setHosts] = useState<HostSummary[]>([]);
  const [hostsLoading, setHostsLoading] = useState(false);
  const [hostsError, setHostsError] = useState<string | undefined>(undefined);

  const [sessionsByHost, setSessionsByHost] = useState<Record<string, SessionRecord[]>>(() => demoSessionsSeed());
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionsError, setSessionsError] = useState<string | undefined>(undefined);

  const [events, setEvents] = useState<JournalEvent[]>([]);
  const [sourceStatus, setSourceStatus] = useState<SourceStatus>('stopped');
  const [responding, setResponding] = useState(false);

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

  const openHost = useCallback(
    (hostId: string) => {
      setView({ name: 'sessions', hostId });
      void loadSessions(hostId);
    },
    [loadSessions],
  );

  const openSession = useCallback((hostId: string, sessionId: string) => {
    setView({ name: 'chat', hostId, sessionId });
  }, []);

  /* ═══════ 事件源生命周期(进入聊天视图时启动,离开时停止) ═══════ */
  useEffect(() => {
    if (!chatSessionId || !chatHostId) {
      return undefined;
    }
    setEvents([]);
    setSourceStatus('running');
    const callbacks: ChatSourceCallbacks = {
      onEvents: (batch) => setEvents((previous) => [...previous, ...batch]),
      onStatus: (status) => setSourceStatus(status),
    };
    const source: ChatEventSource =
      mode === 'demo'
        ? new MockEventSource({ sessionId: chatSessionId, callbacks })
        : new JournalPoller({ settings, hostId: chatHostId, sessionId: chatSessionId, callbacks });
    sourceRef.current = source;
    source.start();
    return () => {
      source.stop();
      sourceRef.current = null;
    };
  }, [chatSessionId, chatHostId, mode, settings]);

  const vm = useMemo(() => buildChatViewModel(events), [events]);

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

  const handleStop = useCallback(() => {
    const mock = mockSource();
    if (mock) {
      mock.cancelTurn(vm.pendingApproval ? String(vm.pendingApproval.requestId) : null);
      return;
    }
    if (!chatHostId || !chatSessionId) {
      return;
    }
    void (async () => {
      try {
        await callHostRpc(settings, chatHostId, 'turns.cancel', { sessionId: chatSessionId });
      } catch (error) {
        notify(toErrorMessage(error));
      }
    })();
  }, [vm, mode, settings, chatHostId, chatSessionId, notify]);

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
      void (async () => {
        try {
          await callHostRpc(settings, chatHostId, 'sessions.mode', { sessionId: chatSessionId, modeId });
        } catch (error) {
          notify(toErrorMessage(error));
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
      void (async () => {
        try {
          await callHostRpc(settings, chatHostId, 'sessions.config', { sessionId: chatSessionId, optionId, valueId });
        } catch (error) {
          notify(toErrorMessage(error));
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
        setView({ name: 'chat', hostId, sessionId: record.id });
        return;
      }
      setCreating(true);
      setNewSessionError(undefined);
      void (async () => {
        try {
          const result = await callHostRpc(settings, hostId, 'sessions.create', {
            workspaceId: 'default',
            profileId: agentId,
            title: title || undefined,
          });
          const record = result as SessionRecord;
          if (!record || typeof record.id !== 'string') {
            throw new Error('sessions.create 返回格式不正确。');
          }
          setSessionsByHost((previous) => ({ ...previous, [hostId]: [...(previous[hostId] ?? []), record] }));
          setNewSessionOpen(false);
          setView({ name: 'chat', hostId, sessionId: record.id });
        } catch (error) {
          setNewSessionError(toErrorMessage(error));
        } finally {
          setCreating(false);
        }
      })();
    },
    [mode, settings, view.hostId],
  );

  /* ═══════ 连接与配对 ═══════ */
  const handleSaveConnection = useCallback((relayUrl: string, ownerToken: string) => {
    const next: ConnectionSettings = { relayUrl, ownerToken };
    saveConnectionSettings(next);
    setSettings(next);
    setMode('real');
    setConnectOpen(false);
    setView({ name: 'hosts' });
  }, []);

  const handleUseDemo = useCallback(() => {
    clearConnectionSettings();
    setSettings({ relayUrl: '', ownerToken: '' });
    setMode('demo');
    setConnectOpen(false);
    setView({ name: 'hosts' });
  }, []);

  const handlePair = useCallback(() => {
    if (mode === 'demo') {
      notify('演示模式无需配对;连接真实 Relay 后可生成配对码。');
      return;
    }
    setPairOpen(true);
  }, [mode, notify]);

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
        <button type="button" className="app-strip-btn hit" onClick={() => setConnectOpen(true)}>
          连接
        </button>
      </div>

      <div key={viewKey} className="app-view">
        {view.name === 'hosts' ? (
          <HostsView
            hosts={displayedHosts}
            loading={mode === 'real' && hostsLoading}
            error={mode === 'real' ? hostsError : undefined}
            onOpenHost={openHost}
            onPair={handlePair}
            onRefresh={() => (mode === 'demo' ? notify('演示模式下主机列表是固定的。') : void refreshHosts())}
          />
        ) : null}

        {view.name === 'sessions' && view.hostId && currentHost ? (
          <SessionsView
            host={currentHost}
            sessions={currentSessions}
            loading={sessionsLoading}
            error={sessionsError}
            onBack={() => setView({ name: 'hosts' })}
            onOpenSession={(sessionId) => openSession(view.hostId!, sessionId)}
            onNewSession={openNewSession}
            onRefresh={() => (mode === 'demo' ? notify('演示模式下会话列表是本地数据。') : void loadSessions(view.hostId!))}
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
            onBack={() => setView({ name: 'sessions', hostId: chatHostId })}
            onOpenSettings={() => setSettingsOpen(true)}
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
        onClose={() => setNewSessionOpen(false)}
        onCreate={handleCreateSession}
      />

      <SettingsSheet
        open={settingsOpen}
        session={currentSession}
        modeId={vm.modeId}
        modes={MODES}
        configOptions={vm.configOptions}
        availableCommands={vm.availableCommands}
        busy={responding}
        onClose={() => setSettingsOpen(false)}
        onSetMode={handleSetMode}
        onSetConfig={handleSetConfig}
      />

      <ConnectSheet
        open={connectOpen}
        settings={settings}
        onClose={() => setConnectOpen(false)}
        onSave={handleSaveConnection}
        onUseDemo={handleUseDemo}
      />

      <PairSheet open={pairOpen} settings={settings} onClose={() => setPairOpen(false)} />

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
