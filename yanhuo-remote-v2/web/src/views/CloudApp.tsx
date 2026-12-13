import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import ChatView from './ChatView';
import HostsView from './HostsView';
import SessionsView from './SessionsView';
import { SettingsSheet } from '../components/sheets/SettingsSheet';
import { UpdateBanner } from '../components/UpdateBanner';
import { useAppUpdater } from '../lib/appUpdater';
import type { ChatViewModel, ConfigOption } from '../lib/viewModels';
import { emptyChatViewModel } from '../lib/viewModels';
import type { SourceStatus } from '../lib/engine';
import type { HostSummary, SessionRecord } from '../lib/types';
import type { CloudCursor, CloudHost, CloudSessionRecord, CloudUserEvent, CloudWorkspace } from '../lib/transport/types';
import { ChatV3Projection, modesFromState } from '../lib/transport/chatV3';
import {
  clearCloudSession,
  cloudTransport,
  loadCloudSession,
  requestCloudLogin,
  startCloudLogin,
} from '../lib/transport/cloud';

type View =
  | { name: 'hosts' }
  | { name: 'sessions'; hostId: string }
  | { name: 'chat'; hostId: string; sessionId: string; approvalId?: string };

const HOST_POLL_MS = 20_000;

function initialView(): View {
  try {
    const params = new URLSearchParams(window.location.search);
    const hostId = params.get('hostId');
    const sessionId = params.get('sessionId');
    if (hostId && sessionId) {
      return { name: 'chat', hostId, sessionId, approvalId: params.get('approvalId') ?? undefined };
    }
    if (hostId) {
      return { name: 'sessions', hostId };
    }
  } catch {
    // ignore
  }
  return { name: 'hosts' };
}

function toHostSummary(host: CloudHost): HostSummary {
  return {
    id: host.hostId,
    name: host.name || host.hostId,
    online: host.online,
  };
}

function toSessionRecord(session: CloudSessionRecord): SessionRecord {
  return {
    id: session.sessionId,
    workspaceId: session.scopeId,
    profileId: 'cloud',
    title: session.title ?? undefined,
    status: session.status,
    lastSeq: 0,
    createdAt: session.updatedAt,
    updatedAt: session.updatedAt,
    closedAt: session.closedAt ?? undefined,
  };
}

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : '操作失败，请稍后重试。';
}

export function CloudApp({ initialError }: { initialError?: string }) {
  const [session, setSession] = useState(() => loadCloudSession());
  const [loginError] = useState<string | null>(initialError ?? null);
  const [view, setView] = useState<View>(initialView);
  const [hosts, setHosts] = useState<CloudHost[]>([]);
  const [hostsLoading, setHostsLoading] = useState(false);
  const [hostsError, setHostsError] = useState<string | null>(null);
  const [sessions, setSessions] = useState<CloudSessionRecord[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [vm, setVm] = useState<ChatViewModel>(() => emptyChatViewModel());
  const [status, setStatus] = useState<SourceStatus>('stopped');
  const [responding, setResponding] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [newSessionOpen, setNewSessionOpen] = useState(false);
  const [workspaces, setWorkspaces] = useState<CloudWorkspace[]>([]);
  const [workspacesLoading, setWorkspacesLoading] = useState(false);
  const [newSessionError, setNewSessionError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const projectionRef = useRef(new ChatV3Projection());
  const streamCloseRef = useRef<(() => void) | null>(null);
  const { state: updateState, check: checkUpdates, refresh: refreshApp, dismiss: dismissUpdate } = useAppUpdater(Boolean(session));

  const notify = useCallback((message: string) => {
    setToast(message);
    window.setTimeout(() => setToast((current) => (current === message ? null : current)), 2600);
  }, []);

  const loadHosts = useCallback(async () => {
    if (!session) {
      return;
    }
    setHostsLoading(true);
    try {
      const rows = await cloudTransport.listHosts();
      setHosts(rows);
      setHostsError(null);
    } catch (error) {
      setHostsError(errorText(error));
    } finally {
      setHostsLoading(false);
    }
  }, [session]);

  const loadSessions = useCallback(async (hostId: string, quiet = false) => {
    if (!quiet) {
      setSessionsLoading(true);
    }
    try {
      const rows = await cloudTransport.listSessions(hostId);
      setSessions(rows);
      setSessionsError(null);
    } catch (error) {
      setSessionsError(errorText(error));
    } finally {
      setSessionsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!session) {
      return undefined;
    }
    void loadHosts();
    const timer = window.setInterval(() => void loadHosts(), HOST_POLL_MS);
    return () => window.clearInterval(timer);
  }, [session, loadHosts]);

  useEffect(() => {
    if (view.name === 'hosts' || !session) {
      return;
    }
    void loadSessions(view.hostId);
    return undefined;
  }, [view, session, loadSessions]);

  const applyEnvelope = useCallback((envelope: Parameters<ChatV3Projection['apply']>[0]) => {
    projectionRef.current.apply(envelope);
    setVm(projectionRef.current.viewModel());
  }, []);

  useEffect(() => {
    streamCloseRef.current?.();
    streamCloseRef.current = null;
    if (!session || view.name !== 'chat') {
      setStatus('stopped');
      return undefined;
    }
    const { hostId, sessionId } = view;
    const projection = projectionRef.current;
    projection.reset();
    setVm(emptyChatViewModel());
    setStatus('backoff');
    let cancelled = false;
    void (async () => {
      try {
        const page = await cloudTransport.getItems(hostId, sessionId);
        if (cancelled) {
          return;
        }
        if (!page.ok) {
          setStatus('backoff');
          notify('会话历史已重置，正在重新同步。');
          projection.reset();
        }
        for (const envelope of page.envelopes ?? []) {
          projection.apply(envelope);
        }
        setVm(projection.viewModel());
        const envelopes = page.envelopes ?? [];
        const last = envelopes.length > 0 ? envelopes[envelopes.length - 1].cursor ?? null : null;
        const close = cloudTransport.openStream(
          hostId,
          sessionId,
          last as CloudCursor | null,
          (envelope) => {
            applyEnvelope(envelope);
            setStatus('running');
          },
          () => setStatus('backoff'),
        );
        if (cancelled) {
          close();
          return;
        }
        streamCloseRef.current = close;
        setStatus('running');
      } catch (error) {
        if (!cancelled) {
          setStatus('backoff');
          notify(errorText(error));
        }
      }
    })();
    return () => {
      cancelled = true;
      streamCloseRef.current?.();
      streamCloseRef.current = null;
    };
  }, [session, view, applyEnvelope, notify]);

  useEffect(() => {
    if (!session) {
      return undefined;
    }
    return cloudTransport.subscribeUserEvents((event: CloudUserEvent) => {
      switch (event.type) {
        case 'app.update_available':
          void checkUpdates();
          break;
        case 'host.presence':
        case 'host.online':
        case 'host.offline':
        case 'presence':
          void loadHosts();
          break;
        case 'session.changed':
          if (view.name !== 'hosts' && typeof event.hostId === 'string' && event.hostId === view.hostId) {
            void loadSessions(view.hostId, true);
          }
          break;
        default:
          break;
      }
    });
  }, [session, view, checkUpdates, loadHosts, loadSessions]);

  useEffect(() => {
    const onPop = () => setView(initialView());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const pushView = useCallback((next: View) => {
    setView(next);
    try {
      const url = new URL(window.location.href);
      if (next.name === 'hosts') {
        url.searchParams.delete('hostId');
        url.searchParams.delete('sessionId');
        url.searchParams.delete('approvalId');
      } else if (next.name === 'sessions') {
        url.searchParams.set('hostId', next.hostId);
        url.searchParams.delete('sessionId');
        url.searchParams.delete('approvalId');
      } else {
        url.searchParams.set('hostId', next.hostId);
        url.searchParams.set('sessionId', next.sessionId);
        if (next.approvalId) {
          url.searchParams.set('approvalId', next.approvalId);
        } else {
          url.searchParams.delete('approvalId');
        }
      }
      window.history.pushState({ cloud: true }, '', `${url.pathname}${url.search}`);
    } catch {
      // History API unavailable; state still drives the view.
    }
  }, []);

  const currentHost = useMemo(() => {
    const hostId = view.name === 'hosts' ? '' : view.hostId;
    return hosts.find((host) => host.hostId === hostId) ?? null;
  }, [hosts, view]);
  const currentSessions = useMemo(() => sessions.map(toSessionRecord), [sessions]);
  const currentSession = useMemo(() => {
    if (view.name !== 'chat') {
      return null;
    }
    const found = currentSessions.find((item) => item.id === view.sessionId);
    return (
      found ?? {
        id: view.sessionId,
        workspaceId: '',
        profileId: 'cloud',
        status: 'running',
        lastSeq: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
    );
  }, [currentSessions, view]);

  const modes = useMemo(() => {
    const list = modesFromState(projectionRef.current.currentState());
    return list.length > 0 ? list : [{ id: 'default', label: '默认' }];
  }, [vm]);

  const configOptions: ConfigOption[] = vm.configOptions;

  const openHost = useCallback(
    (hostId: string) => {
      pushView({ name: 'sessions', hostId });
    },
    [pushView],
  );

  const openSession = useCallback(
    (sessionId: string) => {
      if (view.name === 'hosts') {
        return;
      }
      pushView({ name: 'chat', hostId: view.hostId, sessionId });
    },
    [pushView, view],
  );

  const handleBack = useCallback(() => {
    if (view.name === 'chat') {
      pushView({ name: 'sessions', hostId: view.hostId });
      return;
    }
    if (view.name === 'sessions') {
      pushView({ name: 'hosts' });
      return;
    }
    try {
      window.history.back();
    } catch {
      // ignore
    }
  }, [pushView, view]);

  const handleSend = useCallback(
    async (text: string) => {
      if (view.name !== 'chat' || !text.trim()) {
        return;
      }
      setResponding(true);
      try {
        await cloudTransport.prompt(view.hostId, view.sessionId, text);
      } catch (error) {
        notify(errorText(error));
      } finally {
        setResponding(false);
      }
    },
    [notify, view],
  );

  const handleStop = useCallback(async () => {
    if (view.name !== 'chat') {
      return;
    }
    const turnId = projectionRef.current.currentTurnId();
    if (!turnId) {
      notify('当前没有可取消的回合。');
      return;
    }
    try {
      await cloudTransport.cancelTurn(view.hostId, view.sessionId, turnId);
    } catch (error) {
      notify(errorText(error));
    }
  }, [notify, view]);

  const handleRespond = useCallback(
    async (item: { approvalId: string; options: { optionId: string; kind: string }[] }, optionId: string) => {
      if (view.name !== 'chat') {
        return;
      }
      const option = item.options.find((candidate) => candidate.optionId === optionId);
      try {
        await cloudTransport.respondToApproval(view.hostId, view.sessionId, item.approvalId, optionId, option?.kind);
      } catch (error) {
        notify(errorText(error));
      }
    },
    [notify, view],
  );

  const handleSetMode = useCallback(
    async (modeId: string) => {
      if (view.name !== 'chat') {
        return;
      }
      try {
        await cloudTransport.setMode(view.hostId, view.sessionId, modeId);
      } catch (error) {
        notify(errorText(error));
      }
    },
    [notify, view],
  );

  const handleSetConfig = useCallback(
    async (optionId: string, valueId: string) => {
      if (view.name !== 'chat') {
        return;
      }
      try {
        await cloudTransport.setConfigOption(view.hostId, view.sessionId, optionId, valueId);
      } catch (error) {
        notify(errorText(error));
      }
    },
    [notify, view],
  );

  const openNewSession = useCallback(async () => {
    if (view.name === 'hosts') {
      return;
    }
    setNewSessionOpen(true);
    setNewSessionError(null);
    setWorkspacesLoading(true);
    try {
      setWorkspaces(await cloudTransport.listWorkspaces(view.hostId));
    } catch (error) {
      setNewSessionError(errorText(error));
    } finally {
      setWorkspacesLoading(false);
    }
  }, [view]);

  const createSession = useCallback(
    async (workspaceId: string, harness: string) => {
      if (view.name === 'hosts') {
        return;
      }
      setResponding(true);
      try {
        const created = await cloudTransport.createSession(view.hostId, workspaceId, harness);
        setNewSessionOpen(false);
        await loadSessions(view.hostId, true);
        pushView({ name: 'chat', hostId: view.hostId, sessionId: created.sessionId });
      } catch (error) {
        setNewSessionError(errorText(error));
      } finally {
        setResponding(false);
      }
    },
    [loadSessions, pushView, view],
  );

  const handleDeleteSession = useCallback(
    async (sessionId: string) => {
      if (view.name === 'hosts') {
        return;
      }
      try {
        await cloudTransport.closeSession(view.hostId, sessionId);
        await loadSessions(view.hostId, true);
      } catch (error) {
        notify(errorText(error));
      }
    },
    [loadSessions, notify, view],
  );

  const handleRenameHost = useCallback(
    async (hostId: string, name: string) => {
      await cloudTransport.renameHost(hostId, name);
      await loadHosts();
    },
    [loadHosts],
  );

  const handleDeleteHost = useCallback(
    async (hostId: string) => {
      await cloudTransport.deleteHost(hostId);
      await loadHosts();
    },
    [loadHosts],
  );

  const logout = useCallback(() => {
    clearCloudSession();
    setSession(null);
  }, []);

  if (!session) {
    return (
      <div className="app-frame">
        <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '24px' }}>
          <div
            style={{
              width: '100%',
              maxWidth: '360px',
              background: 'var(--elev)',
              border: '1px solid var(--border)',
              borderRadius: '18px',
              padding: '24px',
              display: 'flex',
              flexDirection: 'column',
              gap: '14px',
            }}
          >
            <div style={{ fontSize: '20px', fontWeight: 700 }}>烟火远程 · 云端</div>
            <div style={{ color: 'var(--muted)', fontSize: '13px', lineHeight: 1.6 }}>
              使用烟火社区账号登录，即可查看并控制你名下所有已连接云端的电脑。
            </div>
            {loginError ? (
              <div role="alert" style={{ color: 'var(--danger, #f87171)', fontSize: '13px', lineHeight: 1.5 }}>
                {loginError}
              </div>
            ) : null}
            <button
              type="button"
              className="app-btn"
              onClick={() => {
                requestCloudLogin();
                startCloudLogin();
              }}
            >
              使用烟火账号登录
            </button>
          </div>
        </div>
      </div>
    );
  }

  const currentHostSummary = currentHost ? toHostSummary(currentHost) : null;

  return (
    <div className="app-frame">
      <div className="app-strip">
        <span className={`app-strip-dot ${hostsError ? 'warn' : ''}`} />
        <span className="app-strip-text">
          云端已连接 · <b>{session.user.name || '烟火用户'}</b>
        </span>
        <button type="button" className="app-strip-btn hit" onClick={logout}>
          退出
        </button>
      </div>

      {view.name === 'hosts' ? (
        <HostsView
          hosts={hosts.map(toHostSummary)}
          loading={hostsLoading}
          error={hostsError ?? undefined}
          onOpenHost={openHost}
          onPair={() => notify('请先在桌面端登录同一烟火账号并启用云端中继。')}
          onRefresh={loadHosts}
          onRenameHost={handleRenameHost}
          onDeleteHost={handleDeleteHost}
        />
      ) : null}

      {view.name === 'sessions' && currentHostSummary ? (
        <SessionsView
          host={currentHostSummary}
          sessions={currentSessions}
          loading={sessionsLoading}
          error={sessionsError ?? undefined}
          onBack={handleBack}
          onOpenSession={openSession}
          onNewSession={openNewSession}
          onRefresh={() => loadSessions(view.hostId)}
          onDeleteSession={handleDeleteSession}
        />
      ) : null}

      {view.name === 'chat' && currentHostSummary && currentSession ? (
        <ChatView
          host={currentHostSummary}
          session={currentSession}
          vm={vm}
          status={status}
          responding={responding || vm.turnActive}
          modes={modes}
          configOptions={configOptions}
          onBack={handleBack}
          onOpenSession={openSession}
          onOpenSettings={() => setSettingsOpen(true)}
          onSend={handleSend}
          onStop={handleStop}
          onSetMode={handleSetMode}
          onSetConfig={handleSetConfig}
          onRespond={(item, optionId) => void handleRespond(item, optionId)}
          onNotify={notify}
          deepLinkApprovalId={view.approvalId}
        />
      ) : null}

      <SettingsSheet
        open={settingsOpen}
        session={currentSession}
        modeId={vm.modeId}
        modes={modes}
        configOptions={configOptions}
        availableCommands={vm.availableCommands}
        busy={responding}
        onClose={() => setSettingsOpen(false)}
        onSetMode={(modeId) => void handleSetMode(modeId)}
        onSetConfig={(optionId, valueId) => void handleSetConfig(optionId, valueId)}
      />

      {newSessionOpen ? (
        <NewCloudSessionDialog
          workspaces={workspaces}
          loading={workspacesLoading}
          error={newSessionError}
          busy={responding}
          onClose={() => setNewSessionOpen(false)}
          onCreate={(workspaceId, harness) => void createSession(workspaceId, harness)}
        />
      ) : null}

      <UpdateBanner state={updateState} onRefresh={refreshApp} onDismiss={dismissUpdate} />

      {toast ? (
        <div className="app-toasts" aria-live="polite">
          <div className="app-toast show">{toast}</div>
        </div>
      ) : null}
    </div>
  );
}

function NewCloudSessionDialog({
  workspaces,
  loading,
  error,
  busy,
  onClose,
  onCreate,
}: {
  workspaces: CloudWorkspace[];
  loading: boolean;
  error: string | null;
  busy: boolean;
  onClose: () => void;
  onCreate: (workspaceId: string, harness: string) => void;
}) {
  const [workspaceId, setWorkspaceId] = useState(workspaces[0]?.id ?? '');
  const [harness, setHarness] = useState('claude-code');
  useEffect(() => {
    if (!workspaceId && workspaces.length > 0) {
      setWorkspaceId(workspaces[0].id);
    }
  }, [workspaceId, workspaces]);
  return (
    <div className="app-sheet-backdrop" onClick={onClose} aria-hidden="true">
      <div className="app-sheet" role="dialog" aria-modal="true" aria-label="新建云端会话" onClick={(event) => event.stopPropagation()}>
        <div className="app-sheet-head">
          <span className="app-sheet-title">新建会话</span>
          <button type="button" className="app-sheet-close hit" aria-label="关闭" onClick={onClose}>
            ×
          </button>
        </div>
        {error ? <p className="app-sheet-error" role="alert">{error}</p> : null}
        {loading ? (
          <p className="pair-tip">正在读取桌面端工作区…</p>
        ) : workspaces.length === 0 ? (
          <p className="pair-tip">桌面端还没有工作区。请先在电脑上创建或打开一个工作区。</p>
        ) : (
          <>
            <label className="pair-tip" htmlFor="cloud-workspace">工作区</label>
            <select
              id="cloud-workspace"
              className="ctx-input"
              value={workspaceId}
              onChange={(event) => setWorkspaceId(event.target.value)}
            >
              {workspaces.map((workspace) => (
                <option key={workspace.id} value={workspace.id}>
                  {workspace.name || workspace.id}
                </option>
              ))}
            </select>
            <label className="pair-tip" htmlFor="cloud-harness">代理</label>
            <select id="cloud-harness" className="ctx-input" value={harness} onChange={(event) => setHarness(event.target.value)}>
              <option value="claude-code">Claude Code</option>
              <option value="codex">Codex</option>
            </select>
            <button
              type="button"
              className="app-btn"
              disabled={busy || !workspaceId}
              onClick={() => onCreate(workspaceId, harness)}
            >
              {busy ? '创建中…' : '创建会话'}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
