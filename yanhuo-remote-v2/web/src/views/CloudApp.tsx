import { createCommandId } from '../lib/api';
import type { ImageAttachment } from '../lib/media';
import { CloudChanges } from './CloudChanges';
import { ThemeSelect } from '../components/ThemeSelect';
type Outgoing = {
  id: string;
  text: string;
  images: ImageAttachment[];
  ts: number;
  failed: boolean;
};
import { useSplitViewport } from '../lib/navigation';
import './cloud-login.css';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import ChatView from './ChatView';
import HostsView from './HostsView';
import SessionsView from './SessionsView';
import { SettingsSheet } from '../components/sheets/SettingsSheet';
import { NotifySettingsSheet } from '../components/sheets/NotifySettingsSheet';
import { UpdateBanner } from '../components/UpdateBanner';
import { useAppUpdater } from '../lib/appUpdater';
import type { ChatViewModel, ConfigOption } from '../lib/viewModels';
import { emptyChatViewModel } from '../lib/viewModels';
import type { SourceStatus } from '../lib/engine';
import type { HostSummary, NotifyConfig, NotifyConfigPatch, SessionRecord } from '../lib/types';
import type {
  CloudCursor,
  CloudEnvelope,
  CloudHost,
  CloudSessionRecord,
  CloudUserEvent,
  CloudWorkspace,
} from '../lib/transport/types';
import { ChatV3Projection, modesFromState } from '../lib/transport/chatV3';
import { cloudCache } from '../lib/transport/cloudCache';
import {
  CloudAuthError,
  CloudHostForbiddenError,
  HOST_FORBIDDEN_MESSAGE,
  clearCloudSession,
  cloudTransport,
  loadCloudSession,
  onCloudAuthExpired,
  onCloudHostForbidden,
  requestCloudLogin,
  saveCloudReturnTo,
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
      return {
        name: 'chat',
        hostId,
        sessionId,
        approvalId: params.get('approvalId') ?? undefined,
      };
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
  return error instanceof Error && error.message
    ? error.message
    : '操作失败，请稍后重试。';
}

export function CloudApp({ initialError }: { initialError?: string }) {
  const [session, setSession] = useState(() => loadCloudSession());
  const [loginError, setLoginError] = useState<string | null>(initialError ?? null);
  const [view, setView] = useState<View>(initialView);
  const [hosts, setHosts] = useState<CloudHost[]>([]);
  const [hostsLoading, setHostsLoading] = useState(false);
  const [hostsError, setHostsError] = useState<string | null>(null);
  const [before, setBefore] = useState<CloudCursor | null>(null);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [outgoing, setOutgoing] = useState<Outgoing[]>([]);
  const [changes, setChanges] = useState(false);
  const [sessionsHost, setSessionsHost] = useState('');
  const requestSeq = useRef(0);
  const [sessions, setSessions] = useState<CloudSessionRecord[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [vm, setVm] = useState<ChatViewModel>(() => emptyChatViewModel());
  const [historyHint, setHistoryHint] = useState('');
  const [offline, setOffline] = useState(!navigator.onLine);
  const [status, setStatus] = useState<SourceStatus>('stopped');
  const [responding, setResponding] = useState(false);
  const [approvalsFromCache, setApprovalsFromCache] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [notifyOpen, setNotifyOpen] = useState(false);
  const [notifyConfig, setNotifyConfig] = useState<NotifyConfig | null>(null);
  const [notifyLoading, setNotifyLoading] = useState(false);
  const [notifySaving, setNotifySaving] = useState(false);
  const [notifyTesting, setNotifyTesting] = useState(false);
  const [notifyError, setNotifyError] = useState<string | null>(null);
  const lastUserIdRef = useRef<string | null>(session?.user?.id ?? null);
  const activeUserIdRef = useRef<string | null>(session?.user?.id ?? null);
  activeUserIdRef.current = session?.user?.id ?? null;
  const [newSessionOpen, setNewSessionOpen] = useState(false);
  const operation = useRef(0);
  useEffect(() => {
    operation.current++;
    setNewSessionOpen(false);
    setWorkspaces([]);
    setSettingsOpen(false);
  }, [view]);
  const [workspaces, setWorkspaces] = useState<CloudWorkspace[]>([]);
  const [workspacesLoading, setWorkspacesLoading] = useState(false);
  const [newSessionError, setNewSessionError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const projectionRef = useRef(new ChatV3Projection());
  const streamCloseRef = useRef<(() => void) | null>(null);
  const {
    state: updateState,
    check: checkUpdates,
    refresh: refreshApp,
    dismiss: dismissUpdate,
  } = useAppUpdater(Boolean(session));

  const notify = useCallback((message: string) => {
    setToast(message);
    window.setTimeout(
      () => setToast((current) => (current === message ? null : current)),
      2600,
    );
  }, []);

  const handleAuthExpired = useCallback((reason: string) => {
    activeUserIdRef.current = null;
    saveCloudReturnTo();
    clearCloudSession();
    streamCloseRef.current?.();
    streamCloseRef.current = null;
    setNotifyOpen(false);
    setNotifyConfig(null);
    setNotifyError(null);
    setSettingsOpen(false);
    setNewSessionOpen(false);
    setChanges(false);
    setLoginError(reason || '登录已过期，请重新登录。');
    setSession(null);
  }, []);

  useEffect(() => onCloudAuthExpired(handleAuthExpired), [handleAuthExpired]);

  const navigateView = useCallback((next: View, replace = false) => {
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
      const path = url.pathname + url.search + url.hash;
      if (replace) window.history.replaceState({ cloud: true }, '', path);
      else
        window.history.pushState({ cloud: true, cloudParent: true }, '', path);
    } catch {
      // History API unavailable; state still drives the view.
    }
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
      if (error instanceof CloudAuthError) {
        handleAuthExpired(errorText(error));
        return;
      }
      setHostsError(errorText(error));
    } finally {
      setHostsLoading(false);
    }
  }, [session, handleAuthExpired]);

  const handleHostForbidden = useCallback(
    (reason: string) => {
      streamCloseRef.current?.();
      streamCloseRef.current = null;
      setNewSessionOpen(false);
      setSettingsOpen(false);
      setChanges(false);
      setSessionsHost('');
      setSessions([]);
      setSessionsError(null);
      setHistoryHint('');
      setHostsError(null);
      navigateView({ name: 'hosts' }, true);
      notify(reason || HOST_FORBIDDEN_MESSAGE);
      void loadHosts();
    },
    [navigateView, notify, loadHosts],
  );

  useEffect(() => onCloudHostForbidden(handleHostForbidden), [handleHostForbidden]);

  const loadSessions = useCallback(async (hostId: string, quiet = false) => {
    const seq = ++requestSeq.current;
    if (!quiet) {
      setSessionsLoading(true);
    }
    try {
      const rows = await cloudTransport.listSessions(hostId);
      if (seq !== requestSeq.current) return;
      setSessionsHost(hostId);
      setSessions(rows);
      setSessionsError(null);
    } catch (error) {
      if (error instanceof CloudAuthError) {
        handleAuthExpired(errorText(error));
        return;
      }
      if (error instanceof CloudHostForbiddenError) {
        handleHostForbidden(errorText(error));
        return;
      }
      if (seq === requestSeq.current) setSessionsError(errorText(error));
    } finally {
      if (seq === requestSeq.current) setSessionsLoading(false);
    }
  }, [handleAuthExpired, handleHostForbidden]);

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

  const applyEnvelope = useCallback(
    (envelope: Parameters<ChatV3Projection['apply']>[0]) => {
      const item = envelope.event?.type === 'item' ? envelope.event.item : null;
      if (item?.kind === 'user_message' && 'clientId' in item && item.clientId)
        setOutgoing((prev) => prev.filter((row) => row.id !== item.clientId));
      projectionRef.current.apply(envelope);
      setVm(projectionRef.current.viewModel());
    },
    [],
  );

  useEffect(() => {
    const nextUserId = session?.user?.id ?? null;
    activeUserIdRef.current = nextUserId;
    if (nextUserId) {
      void cloudCache.pruneOtherUsers(nextUserId);
    }
    if (lastUserIdRef.current && nextUserId && lastUserIdRef.current !== nextUserId) {
      void cloudCache.clearAll();
      setNotifyConfig(null);
      setNotifyError(null);
    }
    lastUserIdRef.current = nextUserId;
  }, [session?.user?.id]);

  useEffect(() => {
    streamCloseRef.current?.();
    streamCloseRef.current = null;
    setBefore(null);
    setLoadingEarlier(false);
    setOutgoing([]);
    setChanges(false);
    setResponding(false);
    setApprovalsFromCache(false);
    projectionRef.current = new ChatV3Projection();
    if (!session || view.name !== 'chat') {
      setStatus('stopped');
      return undefined;
    }
    const { hostId, sessionId } = view;
    const userId = session.user.id;
    const projection = projectionRef.current;
    projection.reset();
    setVm(emptyChatViewModel());
    setStatus('backoff');
    let cancelled = false;
    let timer: number | undefined;
    let cacheWriteTimer: number | undefined;
    let attempts = 0;
    let loading = false;
    let finished = false;
    let liveResolved = false;
    let streamGen = 0;
    let cachedEnvelopes: CloudEnvelope[] = [];
    let latestBefore: CloudCursor | null = null;

    const flushCache = () => {
      if (cacheWriteTimer !== undefined) {
        window.clearTimeout(cacheWriteTimer);
        cacheWriteTimer = undefined;
      }
      if (!liveResolved || activeUserIdRef.current !== userId) {
        return;
      }
      void cloudCache.write(hostId, sessionId, userId, cachedEnvelopes, latestBefore);
    };

    const scheduleCacheWrite = () => {
      if (!liveResolved || cancelled || activeUserIdRef.current !== userId) {
        return;
      }
      if (cacheWriteTimer !== undefined) {
        window.clearTimeout(cacheWriteTimer);
      }
      cacheWriteTimer = window.setTimeout(() => {
        cacheWriteTimer = undefined;
        if (!cancelled && liveResolved && activeUserIdRef.current === userId) {
          void cloudCache.write(hostId, sessionId, userId, cachedEnvelopes, latestBefore);
        }
      }, 500);
    };

    void cloudCache.read(hostId, sessionId, userId).then((snapshot) => {
      if (cancelled || liveResolved || !snapshot || snapshot.envelopes.length === 0) {
        return;
      }
      projection.reset();
      for (const envelope of snapshot.envelopes) {
        projection.apply(envelope);
      }
      setBefore(snapshot.nextBefore ?? null);
      setVm(projection.viewModel());
      setApprovalsFromCache(true);
      setHistoryHint('');
    });

    const load = async () => {
      if (cancelled || loading || finished) return;
      window.clearTimeout(timer);
      loading = true;
      setHistoryHint('正在加载会话历史…');
      try {
        const page = await cloudTransport.getItems(hostId, sessionId);
        if (cancelled) {
          return;
        }
        streamCloseRef.current?.();
        streamCloseRef.current = null;
        const myStreamGen = ++streamGen;
        liveResolved = true;
        setApprovalsFromCache(false);
        projection.reset();
        if (!page.ok) {
          setStatus('backoff');
          notify('会话历史已重置，正在重新同步。');
        }
        const envelopes = page.envelopes ?? [];
        latestBefore = page.nextBefore ?? null;
        cachedEnvelopes = [...envelopes];
        setBefore(latestBefore);
        for (const envelope of envelopes) {
          projection.apply(envelope);
        }
        setVm(projection.viewModel());
        if (activeUserIdRef.current === userId) {
          void cloudCache.write(hostId, sessionId, userId, cachedEnvelopes, latestBefore);
        }
        const last =
          envelopes.length > 0
            ? (envelopes[envelopes.length - 1].cursor ?? null)
            : null;
        setHistoryHint('');
        const close = cloudTransport.openStream(
          hostId,
          sessionId,
          last as CloudCursor | null,
          (envelope) => {
            if (cancelled || myStreamGen !== streamGen) return;
            if (envelope.reset) {
              streamCloseRef.current?.();
              streamCloseRef.current = null;
              streamGen += 1;
              liveResolved = false;
              finished = false;
              loading = false;
              cachedEnvelopes = [];
              latestBefore = null;
              projection.reset();
              setVm(emptyChatViewModel());
              setBefore(null);
              setApprovalsFromCache(false);
              setStatus('backoff');
              notify('会话历史已重置，正在重新同步。');
              void cloudCache.remove(hostId, sessionId);
              void load();
              return;
            }
            applyEnvelope(envelope);
            cachedEnvelopes.push(envelope);
            scheduleCacheWrite();
            setStatus('running');
          },
          () => {
            if (!cancelled && myStreamGen === streamGen) setStatus('backoff');
          },
          () => {
            if (!cancelled && myStreamGen === streamGen) setStatus('running');
          },
        );
        if (cancelled || myStreamGen !== streamGen) {
          close();
          return;
        }
        streamCloseRef.current = close;
        finished = true;
      } catch (error) {
        if (cancelled) return;
        setStatus('backoff');
        if (error instanceof CloudAuthError) {
          finished = true;
          handleAuthExpired(errorText(error));
          return;
        }
        if (error instanceof CloudHostForbiddenError) {
          finished = true;
          handleHostForbidden(errorText(error));
          return;
        }
        setHistoryHint(`加载失败（${errorText(error)}），正在等待重试…`);
        const delay = Math.min(15000, 1000 * 2 ** attempts++) * (0.5 + Math.random() / 2);
        timer = window.setTimeout(load, delay);
      } finally {
        loading = false;
      }
    };
    const online = () => { setOffline(false); void load(); };
    const disconnected = () => setOffline(true);
    const visible = () => {
      if (document.visibilityState === 'visible') void load();
    };
    setOffline(!navigator.onLine);
    window.addEventListener('online', online);
    window.addEventListener('offline', disconnected);
    document.addEventListener('visibilitychange', visible);
    void load();
    return () => {
      cancelled = true;
      flushCache();
      window.clearTimeout(timer);
      window.removeEventListener('online', online);
      window.removeEventListener('offline', disconnected);
      document.removeEventListener('visibilitychange', visible);
      streamCloseRef.current?.();
      streamCloseRef.current = null;
    };
  }, [session, view, applyEnvelope, notify, handleAuthExpired, handleHostForbidden]);

  useEffect(() => {
    if (!session) {
      return undefined;
    }
    return cloudTransport.subscribeUserEvents(
      (event: CloudUserEvent) => {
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
            if (
              view.name !== 'hosts' &&
              typeof event.hostId === 'string' &&
              event.hostId === view.hostId
            ) {
              void loadSessions(view.hostId, true);
            }
            break;
          default:
            break;
        }
      },
      () => {
        cloudTransport.reconnectActiveStreams?.();
      },
    );
  }, [session, view, checkUpdates, loadHosts, loadSessions]);

  useEffect(() => {
    const onPop = () => setView(initialView());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const wide = useSplitViewport();

  const currentHost = useMemo(() => {
    const hostId = view.name === 'hosts' ? '' : view.hostId;
    return hosts.find((host) => host.hostId === hostId) ?? null;
  }, [hosts, view]);
  const currentSessions = useMemo(
    () =>
      view.name !== 'hosts' && view.hostId === sessionsHost
        ? sessions.map(toSessionRecord)
        : [],
    [sessions, sessionsHost, view],
  );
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
      navigateView({ name: 'sessions', hostId });
    },
    [navigateView],
  );

  const openSession = useCallback(
    (sessionId: string) => {
      if (view.name === 'hosts') {
        return;
      }
      navigateView({ name: 'chat', hostId: view.hostId, sessionId });
    },
    [navigateView, view],
  );

  const handleBack = useCallback(() => {
    try {
      if (window.history.state?.cloudParent) {
        window.history.back();
        return;
      }
    } catch {
      /* fall through for restricted webviews */
    }
    navigateView(
      view.name === 'chat'
        ? { name: 'sessions', hostId: view.hostId }
        : { name: 'hosts' },
      true,
    );
  }, [navigateView, view]);

  const loadEarlier = async () => {
    if (view.name !== 'chat' || !before || loadingEarlier) return;
    const projection = projectionRef.current;
    setLoadingEarlier(true);
    try {
      const page = await cloudTransport.getItems(
        view.hostId,
        view.sessionId,
        before,
      );
      if (projection !== projectionRef.current) return;
      if (!page.ok) throw new Error('历史记录已更新，请重新打开会话');
      projection.prepend(page.envelopes ?? []);
      setBefore(page.nextBefore ?? null);
      setVm(projection.viewModel());
    } catch (error) {
      if (error instanceof CloudAuthError) {
        handleAuthExpired(errorText(error));
        return;
      }
      if (error instanceof CloudHostForbiddenError) {
        handleHostForbidden(errorText(error));
        return;
      }
      if (projection === projectionRef.current) notify(errorText(error));
    } finally {
      if (projection === projectionRef.current) setLoadingEarlier(false);
    }
  };

  const handleSend = async (
    text: string,
    images: ImageAttachment[] = [],
    id = createCommandId(),
  ) => {
    if (view.name !== 'chat' || (!text.trim() && !images.length)) return;
    const projection = projectionRef.current;
    setOutgoing((prev) => [
      ...prev.filter((row) => row.id !== id),
      { id, text, images, failed: false, ts: Date.now() },
    ]);
    setResponding(true);
    try {
      await cloudTransport.prompt(
        view.hostId,
        view.sessionId,
        text,
        images,
        id,
      );
    } catch (error) {
      if (error instanceof CloudAuthError) {
        handleAuthExpired(errorText(error));
        return;
      }
      if (error instanceof CloudHostForbiddenError) {
        handleHostForbidden(errorText(error));
        return;
      }
      if (projection === projectionRef.current) {
        setOutgoing((prev) =>
          prev.map((row) => (row.id === id ? { ...row, failed: true } : row)),
        );
        notify(errorText(error));
      }
    } finally {
      if (projection === projectionRef.current) setResponding(false);
    }
  };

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
    async (
      item: {
        approvalId: string;
        options: { optionId: string; kind: string }[];
      },
      optionId: string,
    ) => {
      if (view.name !== 'chat') {
        return;
      }
      const option = item.options.find(
        (candidate) => candidate.optionId === optionId,
      );
      try {
        await cloudTransport.respondToApproval(
          view.hostId,
          view.sessionId,
          item.approvalId,
          optionId,
          option?.kind,
        );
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
        await cloudTransport.setConfigOption(
          view.hostId,
          view.sessionId,
          optionId,
          valueId,
        );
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
    const generation = ++operation.current;
    setWorkspaces([]);
    setNewSessionOpen(true);
    setNewSessionError(null);
    setWorkspacesLoading(true);
    try {
      const rows = await cloudTransport.listWorkspaces(view.hostId);
      if (generation === operation.current) setWorkspaces(rows);
    } catch (error) {
      if (generation === operation.current)
        setNewSessionError(errorText(error));
    } finally {
      if (generation === operation.current) setWorkspacesLoading(false);
    }
  }, [view]);

  const createSession = useCallback(
    async (workspaceId: string, harness: string) => {
      if (view.name === 'hosts') {
        return;
      }
      const generation = operation.current;
      setResponding(true);
      try {
        const created = await cloudTransport.createSession(
          view.hostId,
          workspaceId,
          harness,
        );
        if (generation !== operation.current) return;
        setNewSessionOpen(false);
        await loadSessions(view.hostId, true);
        if (generation === operation.current)
          navigateView({
            name: 'chat',
            hostId: view.hostId,
            sessionId: created.sessionId,
          });
      } catch (error) {
        if (generation === operation.current)
          setNewSessionError(errorText(error));
      } finally {
        setResponding(false);
      }
    },
    [loadSessions, navigateView, view],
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

  const openNotifySettings = useCallback(() => {
    setNotifyOpen(true);
    setNotifyError(null);
    setNotifyLoading(true);
    void cloudTransport
      .getNotifyConfig()
      .then((cfg) => {
        setNotifyConfig(cfg);
      })
      .catch((error) => {
        setNotifyError(errorText(error));
      })
      .finally(() => {
        setNotifyLoading(false);
      });
  }, []);

  const handleSaveNotify = useCallback(async (patch: NotifyConfigPatch) => {
    setNotifySaving(true);
    setNotifyError(null);
    try {
      const updated = await cloudTransport.saveNotifyConfig(patch);
      setNotifyConfig(updated);
    } finally {
      setNotifySaving(false);
    }
  }, []);

  const handleTestNotify = useCallback(async () => {
    setNotifyTesting(true);
    setNotifyError(null);
    try {
      const result = await cloudTransport.testNotify();
      setNotifyConfig((prev) =>
        prev
          ? {
              ...prev,
              lastTestAt: result.sentAt,
              lastTestOk: result.ok,
              lastTestError: result.error,
            }
          : prev,
      );
      return result;
    } finally {
      setNotifyTesting(false);
    }
  }, []);

  const logout = useCallback(() => {
    activeUserIdRef.current = null;
    void cloudCache.clearAll();
    setNotifyOpen(false);
    setNotifyConfig(null);
    setNotifyError(null);
    setLoginError(null);
    clearCloudSession();
    setSession(null);
  }, []);

  if (!session) {
    return (
      <div className="app-frame">
        <div className="cloud-login">
          <div className="cloud-login-card">
            <div className="cloud-login-title">烟火远程 · 云端</div>
            <div className="pair-tip">
              使用烟火社区账号登录，即可查看并控制你名下所有已连接云端的电脑。
            </div>
            {loginError ? (
              <div role="alert" className="app-sheet-error">
                {loginError}
              </div>
            ) : null}
            <button
              type="button"
              className="app-btn"
              onClick={() => {
                requestCloudLogin();
              }}
            >
              使用烟火账号登录
            </button>
            <ThemeSelect />
          </div>
        </div>
      </div>
    );
  }

  const currentHostSummary = currentHost
    ? toHostSummary(currentHost)
    : view.name === 'chat'
      ? { id: view.hostId, name: view.hostId, online: !offline }
      : null;

  const split = wide && !!currentHostSummary;
  const list =
    view.name !== 'hosts' && currentHostSummary ? (
      <SessionsView
        host={currentHostSummary}
        sessions={currentSessions}
        loading={sessionsLoading}
        error={sessionsError ?? undefined}
        onBack={
          view.name === 'chat'
            ? () => navigateView({ name: 'hosts' }, true)
            : handleBack
        }
        onOpenSession={openSession}
        onNewSession={openNewSession}
        onRefresh={() => loadSessions(view.hostId)}
        onDeleteSession={handleDeleteSession}
      />
    ) : null;
  const chat =
    view.name === 'chat' && currentHostSummary && currentSession ? (
      <>
        {!vm.items.length && !outgoing.length && (offline || status === 'backoff') && (
          <div className="pair-tip" role="status">
            {offline ? '网络离线，等待恢复…' : historyHint || '正在连接实时会话…'}
          </div>
        )}
        {outgoing
          .filter((row) => row.failed)
          .map((row) => (
            <button
              className="app-btn"
              key={row.id}
              onClick={() => void handleSend(row.text, row.images, row.id)}
            >
              发送失败，点此重试
            </button>
          ))}
        <ChatView
          key={JSON.stringify([view.hostId, view.sessionId])}
          hasEarlier={!!before}
          loadingEarlier={loadingEarlier}
          onLoadEarlier={() => void loadEarlier()}
          onLoadBlob={async (tool) => {
            const projection = projectionRef.current;
            const item = await cloudTransport.loadBody(
              view.hostId,
              view.sessionId,
              tool.toolCallId,
            );
            if (projection !== projectionRef.current) return;
            projection.hydrate(item);
            setVm(projection.viewModel());
          }}
          onCancelApproval={(item) =>
            void cloudTransport
              .cancelApproval(view.hostId, view.sessionId, item.approvalId)
              .catch((error) => notify(errorText(error)))
          }
          onOpenGitDiff={
            currentSession.workspaceId ? () => setChanges(true) : undefined
          }
          host={currentHostSummary}
          session={currentSession}
          vm={
            outgoing.length
              ? {
                  ...vm,
                  items: [
                    ...vm.items,
                    ...outgoing.map((row) => ({
                      type: 'user_message' as const,
                      key: row.id,
                      messageId: row.id,
                      text: [
                        row.text,
                        ...row.images.map((i) => '📎 ' + i.name),
                      ].join('\n'),
                      ts: row.ts,
                      sendState: row.failed
                        ? ('failed' as const)
                        : ('sending' as const),
                    })),
                  ],
                }
              : vm
          }
          status={status}
          responding={responding}
          modes={modes}
          configOptions={configOptions}
          onBack={handleBack}
          onOpenSession={openSession}
          onOpenSettings={() => setSettingsOpen(true)}
          onOpenNotifySettings={openNotifySettings}
          approvalsDisabled={approvalsFromCache}
          onSend={handleSend}
          onStop={handleStop}
          onSetMode={handleSetMode}
          onSetConfig={handleSetConfig}
          onRespond={(item, optionId) => void handleRespond(item, optionId)}
          onNotify={notify}
          deepLinkApprovalId={view.approvalId}
        />
        {changes && (
          <CloudChanges
            key={view.sessionId}
            host={view.hostId}
            workspace={currentSession.workspaceId}
            close={() => setChanges(false)}
          />
        )}
      </>
    ) : null;

  return (
    <div className="app-frame" data-layout={split ? 'split' : undefined}>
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
          onOpenNotifySettings={openNotifySettings}
        />
      ) : null}

      {split ? (
        <div className="app-split-body">
          <aside className="app-split-sidebar">{list}</aside>
          <div className="app-split-content">
            {chat ?? (
              <div className="app-split-empty">从左侧选择会话或新建会话</div>
            )}
          </div>
        </div>
      ) : view.name === 'chat' ? (
        chat
      ) : (
        list
      )}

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
        onSetConfig={(optionId, valueId) =>
          void handleSetConfig(optionId, valueId)
        }
      />

      <NotifySettingsSheet
        open={notifyOpen}
        onClose={() => setNotifyOpen(false)}
        config={notifyConfig}
        loading={notifyLoading}
        saving={notifySaving}
        testing={notifyTesting}
        error={notifyError}
        hideWebPush={true}
        onSave={handleSaveNotify}
        onTest={handleTestNotify}
      />

      {newSessionOpen ? (
        <NewCloudSessionDialog
          key={currentHostSummary?.id}
          agentsHost={view.name === 'hosts' ? '' : view.hostId}
          workspaces={workspaces}
          loading={workspacesLoading}
          error={newSessionError}
          busy={responding}
          onClose={() => {
            operation.current++;
            setNewSessionOpen(false);
          }}
          onCreate={(workspaceId, harness) =>
            void createSession(workspaceId, harness)
          }
        />
      ) : null}

      <UpdateBanner
        state={updateState}
        onRefresh={refreshApp}
        onDismiss={dismissUpdate}
      />

      {toast ? (
        <div className="app-toasts" aria-live="polite">
          <div className="app-toast show">{toast}</div>
        </div>
      ) : null}
    </div>
  );
}

function NewCloudSessionDialog({
  agentsHost,
  workspaces,
  loading,
  error,
  busy,
  onClose,
  onCreate,
}: {
  agentsHost: string;
  workspaces: CloudWorkspace[];
  loading: boolean;
  error: string | null;
  busy: boolean;
  onClose: () => void;
  onCreate: (workspaceId: string, harness: string) => void;
}) {
  const [workspaceId, setWorkspaceId] = useState(workspaces[0]?.id ?? '');
  const [harness, setHarness] = useState('');
  const [agents, setAgents] = useState<
    Awaited<ReturnType<typeof cloudTransport.listAgents>>
  >([]);
  const [agentStatus, setAgentStatus] = useState('正在读取主机代理…');
  useEffect(() => {
    let active = true;
    if (!agentsHost) return;
    cloudTransport
      .listAgents(agentsHost)
      .then((rows) => {
        if (!active) return;
        setAgents(rows);
        setHarness(rows[0]?.harness ?? '');
        setAgentStatus(
          rows.length ? '' : '此主机没有可用代理，请先在电脑上安装或启用。',
        );
      })
      .catch(() => {
        if (active)
          setAgentStatus('无法读取代理，请检查连接。旧版主机需升级主机服务。');
      });
    return () => {
      active = false;
    };
  }, [agentsHost]);
  useEffect(() => {
    if (!workspaceId && workspaces.length > 0) {
      setWorkspaceId(workspaces[0].id);
    }
  }, [workspaceId, workspaces]);
  return (
    <div className="app-sheet-backdrop" onClick={onClose}>
      <div
        className="app-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="新建云端会话"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="app-sheet-head">
          <span className="app-sheet-title">新建会话</span>
          <button
            type="button"
            className="app-sheet-close hit"
            aria-label="关闭"
            onClick={onClose}
          >
            ×
          </button>
        </div>
        {error ? (
          <p className="app-sheet-error" role="alert">
            {error}
          </p>
        ) : null}
        {loading ? (
          <p className="pair-tip">正在读取桌面端工作区…</p>
        ) : workspaces.length === 0 ? (
          <p className="pair-tip">
            桌面端还没有工作区。请先在电脑上创建或打开一个工作区。
          </p>
        ) : (
          <>
            <label className="pair-tip" htmlFor="cloud-workspace">
              工作区
            </label>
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
            <label className="pair-tip" htmlFor="cloud-harness">
              代理
            </label>
            <span role="status">{agentStatus}</span>
            <select
              disabled={!agents.length}
              id="cloud-harness"
              className="ctx-input"
              value={harness}
              onChange={(event) => setHarness(event.target.value)}
            >
              {agents.map((agent) => (
                <option key={agent.id} value={agent.harness}>
                  {agent.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="app-btn"
              disabled={busy || !workspaceId || !harness}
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
