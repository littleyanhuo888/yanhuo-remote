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
import {
  AttentionInboxView,
  createCloudAttentionInboxSource,
} from './AttentionInboxView';
import { PromptQueueBar } from '../components/composer/PromptQueueBar';
import type { ElicitationDecision } from '../components/approval/ElicitationCard';
import { CloudTerminalSheet } from './CloudTerminalSheet';
import { CloudFilesSheet } from './CloudFilesSheet';
import { SubagentInspectorSheet } from '../components/sheets/SubagentInspectorSheet';
import { HostDiagnosticsSheet } from '../components/sheets/HostDiagnosticsSheet';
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
  CloudChatAgent,
  CloudWorkspace,
} from '../lib/transport/types';
import { ChatV3Projection, modesFromState } from '../lib/transport/chatV3';
import { cloudCache } from '../lib/transport/cloudCache';
import {
  createOfflineOutbox,
  createPromptOutboxSender,
  pruneOutboxNamespacesExcept,
  type OfflineOutbox,
  type OutboxRecord,
} from '../lib/transport/offlineOutbox';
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
  | { name: 'inbox' }
  | { name: 'sessions'; hostId: string }
  | { name: 'chat'; hostId: string; sessionId: string; approvalId?: string };

const HOST_POLL_MS = 20_000;

function initialView(): View {
  try {
    const params = new URLSearchParams(window.location.search);
    const hostId = params.get('hostId');
    const sessionId = params.get('sessionId');
    if (!hostId && params.get('inbox') === '1') {
      return { name: 'inbox' };
    }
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
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const [subagentsOpen, setSubagentsOpen] = useState(false);
  const [diagnosticsHost, setDiagnosticsHost] = useState<string | null>(null);
  const [composerInsertion, setComposerInsertion] = useState<{ text: string; nonce: number } | undefined>(undefined);
  // nonce 必须单调递增且独立于 state 生命周期:state 消费后清成 undefined,
  // 若从 prev 推导,下一次插入 nonce 会重置回 1——而同一 composer 实例的
  // consumedInsertionRef 仍是 1,插入被当成已消费静默丢弃(R3b 验证轮揭发的回归)。
  const composerInsertionNonceRef = useRef(0);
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
  const outboxRef = useRef<OfflineOutbox | null>(null);
  const [outboxRecords, setOutboxRecords] = useState<OutboxRecord[]>([]);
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
        url.searchParams.delete('inbox');
      } else if (next.name === 'inbox') {
        url.searchParams.delete('hostId');
        url.searchParams.delete('sessionId');
        url.searchParams.delete('approvalId');
        url.searchParams.set('inbox', '1');
      } else if (next.name === 'sessions') {
        url.searchParams.set('hostId', next.hostId);
        url.searchParams.delete('sessionId');
        url.searchParams.delete('approvalId');
        url.searchParams.delete('inbox');
      } else {
        url.searchParams.set('hostId', next.hostId);
        url.searchParams.delete('inbox');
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

  // ── RFC §5.2 offline outbox 生命周期 ─────────────────────────────────
  // 每 userId 一个 IndexedDB namespace;logout/切换用户由调用方负责
  // clearNamespace,这里只保证实例随用户切换重建并退订。
  useEffect(() => {
    const userId = session?.user?.id;
    if (!userId) {
      outboxRef.current?.close();
      outboxRef.current = null;
      setOutboxRecords([]);
      return undefined;
    }
    // 跨用户竞态守卫:用户切换时旧 box 的 in-flight list() 可能在新 effect
    // 落地后才 resolve——不设防会把 A 用户的记录写进 B 用户的 UI 状态。
    let cancelled = false;
    const box = createOfflineOutbox({ userId });
    outboxRef.current = box;
    const refresh = () => {
      void box.list().then((rows) => {
        if (!cancelled) setOutboxRecords(rows);
      });
    };
    const unsubscribe = box.subscribe(refresh);
    refresh();
    void pruneOutboxNamespacesExcept(userId);
    return () => {
      cancelled = true;
      unsubscribe();
      box.close();
      if (outboxRef.current === box) outboxRef.current = null;
    };
  }, [session?.user?.id]);

  // 投递通道:鉴权/主机禁用错误必须穿透到全局处理(登出/回主机列表),
  // 其余错误由 outbox 落进记录 failed 状态,等待用户 retry 或网络恢复。
  const inboxSource = useMemo(
    () => createCloudAttentionInboxSource(cloudTransport),
    [],
  );

  const outboxSender = useMemo(() => {
    const base = createPromptOutboxSender(cloudTransport);
    return async (record: OutboxRecord) => {
      try {
        await base(record);
      } catch (error) {
        if (error instanceof CloudAuthError) {
          handleAuthExpired(errorText(error));
        } else if (error instanceof CloudHostForbiddenError) {
          handleHostForbidden(errorText(error));
        }
        throw error;
      }
    };
  }, [handleAuthExpired, handleHostForbidden]);

  const retryTimerRef = useRef<number | undefined>(undefined);
  const flushOutbox = useCallback(() => {
    const box = outboxRef.current;
    if (!box) return;
    void box
      .flush(outboxSender)
      .then(async () => {
        // 在线瞬时失败闭环:flush 后仍有 queued 记录(本次投递瞬时失败、
        // 留在队中等恢复)时,安排一次延迟重投。attempts 预算(5)与
        // attemptedThisFlush 分别约束总量与单 flush 内循环,最坏情况
        // 每分钟级重试数次后停靠 failed,绝不 tight-loop。
        if (retryTimerRef.current !== undefined) return;
        const rows = await box.list().catch(() => []);
        const hasPendingRetry = rows.some(
          (row) => row.state === 'queued' && row.lastError,
        );
        if (!hasPendingRetry) return;
        retryTimerRef.current = window.setTimeout(() => {
          retryTimerRef.current = undefined;
          flushOutbox();
        }, 10_000);
      })
      .catch(() => {
        // flush 本身不抛(逐条处理);兜底防御,绝不未捕获拒绝。
      });
  }, [outboxSender]);

  // unmount 清理重投定时器:残留 timer 会在组件销毁后触发 flushOutbox
  // (无害空转但无谓);user 切换由 box 关闭天然兜底,这里只管组件生命周期。
  useEffect(
    () => () => {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = undefined;
    },
    [],
  );

  // outbox 记录 ↔ outgoing 乐观道桥接:
  //  1. 失败道派生——记录进 failed(不再 queued/inflight)时,乐观行同步 failed,
  //     用户据此看到"发送失败,点此重试";记录消失(已送达)但回声未至时不动作,
  //     回声 clientId 匹配仍负责最终清除(见 applyEnvelope)。
  //  2. 重载水化——刷新/重进后,当前会话未送达记录重建乐观道,丢失的"正在发送"
  //     不再是易失内存。已存在于道的行(同 clientId)以在道状态为准,避免抖动。
  useEffect(() => {
    if (view.name !== 'chat') return;
    const { hostId, sessionId } = view;
    const relevant = outboxRecords.filter(
      (record) => record.hostId === hostId && record.sessionId === sessionId && record.kind === 'prompt',
    );
    setOutgoing((prev) => {
      let next = prev;
      // 失败道派生
      for (const record of relevant) {
        if (!record.clientId) continue;
        const row = next.find((candidate) => candidate.id === record.clientId);
        if (!row) continue;
        const shouldFail = record.state === 'failed';
        if (row.failed !== shouldFail) {
          if (next === prev) next = [...prev];
          next = next.map((candidate) =>
            candidate.id === record.clientId ? { ...candidate, failed: shouldFail } : candidate,
          );
        }
      }
      // 记录消失(投递成功删除)后的回落:行上残留的 failed 标志必须随记录
      // 消失复位为 sending——否则 retry 成功投递后"发送失败"按钮永远挂着。
      // 回声 clientId 匹配仍负责最终的行清除(见 applyEnvelope),此处只管标志位。
      for (const row of next) {
        if (!row.failed) continue;
        const record = relevant.find((candidate) => candidate.clientId === row.id);
        if (record && record.state === 'failed') continue;
        if (next === prev) next = [...prev];
        next = next.map((candidate) =>
          candidate.id === row.id ? { ...candidate, failed: false } : candidate,
        );
      }
      // 重载水化
      for (const record of relevant) {
        if (!record.clientId) continue;
        if (next.some((candidate) => candidate.id === record.clientId)) continue;
        const payload = record.payload as { text?: string; images?: Array<{ name: string; mimeType: string; size: number; base64: string; width?: number; height?: number }> } | null;
        if (!payload || typeof payload.text !== 'string') continue;
        if (next === prev) next = [...prev];
        next.push({
          id: record.clientId,
          text: payload.text,
          images: (payload.images ?? []).map((image, index) => ({
            id: `${record.outboxId}:${index}`,
            name: image.name,
            width: image.width ?? 0,
            height: image.height ?? 0,
            size: image.size,
            mimeType: image.mimeType as ImageAttachment['mimeType'],
            base64: image.base64,
            previewUrl: '',
          })),
          failed: record.state === 'failed',
          ts: record.createdAt,
        });
      }
      return next;
    });
  }, [outboxRecords, view]);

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
    if (view.name === 'hosts' || view.name === 'inbox' || !session) {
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
        // 流恢复是 RFC §5.2 的 replay 触发点之一:连接重建后立即尝试投递。
        flushOutbox();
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
    const online = () => { setOffline(false); flushOutbox(); void load(); };
    const disconnected = () => setOffline(true);
    const visible = () => {
      // 后台标签页 timer 被浏览器节流(可至分钟级):恢复可见时 load() 可能
      // 因 finished 提前返回,flush 必须独立触发,否则 replay 拖延。
      if (document.visibilityState === 'visible') {
        flushOutbox();
        void load();
      }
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
  }, [session, view, applyEnvelope, notify, handleAuthExpired, handleHostForbidden, flushOutbox]);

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
              view.name !== 'inbox' &&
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
    const hostId = view.name === 'hosts' || view.name === 'inbox' ? '' : view.hostId;
    return hosts.find((host) => host.hostId === hostId) ?? null;
  }, [hosts, view]);
  const currentSessions = useMemo(
    () =>
      view.name !== 'hosts' && view.name !== 'inbox' && view.hostId === sessionsHost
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
      if (view.name === 'hosts' || view.name === 'inbox') {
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
    const { hostId, sessionId } = view;
    setOutgoing((prev) => [
      ...prev.filter((row) => row.id !== id),
      { id, text, images, failed: false, ts: Date.now() },
    ]);
    setResponding(true);
    try {
      const box = outboxRef.current;
      if (box) {
        // RFC §5.2:先 durable write 再投递。enqueue 落库后 flush 立即尝试;
        // 失败不在这里呈现——outbox 记录状态驱动失败道(见 outboxRecords 派生),
        // 网络/流恢复时再次 flush。auth/forbidden 由 outboxSender 穿透处理。
        await box.enqueuePrompt({
          hostId,
          sessionId,
          text,
          images: images.map((image) => ({
            name: image.name,
            mimeType: image.mimeType,
            size: image.size,
            base64: image.base64,
            width: image.width,
            height: image.height,
          })),
          clientId: id,
        });
        flushOutbox();
      } else {
        // 无 outbox 实例(理论上登录后总是存在)时退化为直接发送,语义与 outbox
        // 之前的旧行为一致。
        await cloudTransport.prompt(hostId, sessionId, text, images, id);
      }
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

  const handleRespondElicitation = useCallback(
    async (
      item: { approvalId: string },
      decision: ElicitationDecision,
    ) => {
      if (view.name !== 'chat') {
        return;
      }
      try {
        if (decision.type === 'form') {
          await cloudTransport.respondToApprovalForm(
            view.hostId,
            view.sessionId,
            item.approvalId,
            decision.values,
          );
        } else if (decision.type === 'decline') {
          await cloudTransport.respondToApprovalDecision(
            view.hostId,
            view.sessionId,
            item.approvalId,
            { type: 'decline' },
          );
        } else {
          await cloudTransport.cancelApproval(
            view.hostId,
            view.sessionId,
            item.approvalId,
          );
        }
      } catch (error) {
        notify(errorText(error));
      }
    },
    [notify, view],
  );

  /* 队列操作:steer/remove/resume 为透传;update 必须用结构化 content 重组——
   * 只用新文本重建会把附件静默丢弃(投影修复后 content 携带原始 parts)。 */
  const handleSteerQueued = useCallback(
    async (itemId: string) => {
      if (view.name !== 'chat') return;
      await cloudTransport.steerQueuedPrompt(view.hostId, view.sessionId, itemId);
    },
    [view],
  );

  const handleRemoveQueued = useCallback(
    async (itemId: string) => {
      if (view.name !== 'chat') return;
      await cloudTransport.removeQueuedPrompt(view.hostId, view.sessionId, itemId);
    },
    [view],
  );

  const handleUpdateQueued = useCallback(
    async (itemId: string, newText: string) => {
      if (view.name !== 'chat') return;
      const queued = vm.queuedPrompts?.find((entry) => entry.itemId === itemId);
      if (!queued) {
        // vm 投影缺该 prompt(流刷新/会话重载窗口)时,content 不可得——
        // 降级为 text-only 写入会把附件在 host 端静默清除。诚实拒绝:
        // 错误经 PromptQueueBar 留在条内呈现,用户重新打开编辑即可。
        throw new Error('队列数据已刷新,请关闭编辑后重试(附件内容不可用,拒绝降级写入)。');
      }
      const attachments = queued.content.filter(
        (part) => part.type === 'attachment',
      );
      const content = [
        ...(newText.trim() ? [{ type: 'text' as const, text: newText }] : []),
        ...attachments,
      ];
      await cloudTransport.updateQueuedPrompt(
        view.hostId,
        view.sessionId,
        itemId,
        content,
      );
    },
    [view, vm.queuedPrompts],
  );

  const handleResumeQueue = useCallback(async () => {
    if (view.name !== 'chat') return;
    await cloudTransport.resumeQueue(view.hostId, view.sessionId);
  }, [view]);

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
    if (view.name === 'hosts' || view.name === 'inbox') {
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
    async (workspaceId: string, harness: string, agentConfigId?: string) => {
      if (view.name === 'hosts' || view.name === 'inbox') {
        return;
      }
      const generation = operation.current;
      setResponding(true);
      try {
        const created = await cloudTransport.createSession(
          view.hostId,
          workspaceId,
          harness,
          agentConfigId,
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
      if (view.name === 'hosts' || view.name === 'inbox') {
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
    // RFC §5.2:logout 清空该 user namespace——未送达草稿属于账号隐私,
    // 不得留在共享设备上供下一账号重放。auth 过期不走这里:重新登录后
    // 同一用户的未送达记录应当存活。
    void outboxRef.current?.clearNamespace();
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
    view.name !== 'hosts' && view.name !== 'inbox' && currentHostSummary ? (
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
        onOpenDiagnostics={() => setDiagnosticsHost(view.hostId)}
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
              onClick={() => {
                // 优先走 outbox retry(复用原记录,不产生重复 durable 行);
                // 无对应记录(陈旧乐观行)退化为原样重发——同 clientId 重放
                // 仍命中服务端幂等,不会双倍生效。
                const box = outboxRef.current;
                const record = outboxRecords.find(
                  (candidate) => candidate.clientId === row.id && candidate.kind === 'prompt',
                );
                if (box && record) {
                  void box.retry(record.outboxId).then(() => flushOutbox());
                } else {
                  void handleSend(row.text, row.images, row.id);
                }
              }}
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
          onOpenTerminal={
            currentSession.workspaceId ? () => setTerminalOpen(true) : undefined
          }
          onOpenFiles={
            currentSession.workspaceId ? () => setFilesOpen(true) : undefined
          }
          onOpenSubagents={() => setSubagentsOpen(true)}
          composerInsertion={composerInsertion}
          onInsertionConsumed={() => setComposerInsertion(undefined)}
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
          onRespondElicitation={(item, decision) =>
            void handleRespondElicitation(item, decision)
          }
          queueBar={
            (vm.queuedPrompts?.length ?? 0) > 0 ||
            vm.queuePaused ||
            vm.queuePausedByLimit ||
            vm.queuePausedByShutdown ? (
              <PromptQueueBar
                prompts={vm.queuedPrompts ?? []}
                paused={vm.queuePaused}
                pausedByLimit={vm.queuePausedByLimit}
                pausedByShutdown={vm.queuePausedByShutdown}
                actionable={vm.queueControls !== false}
                disabled={!currentHostSummary.online}
                onSteer={vm.queueControls !== false ? handleSteerQueued : undefined}
                onRemove={vm.queueControls !== false ? handleRemoveQueued : undefined}
                onUpdate={vm.queueControls !== false ? handleUpdateQueued : undefined}
                onResume={vm.queueControls !== false ? handleResumeQueue : undefined}
              />
            ) : undefined
          }
          onNotify={notify}
          deepLinkApprovalId={view.approvalId}
        />
        {changes && (
          <CloudChanges
            key={view.sessionId}
            hostId={view.hostId}
            workspaceId={currentSession.workspaceId}
            sessionId={view.sessionId}
            onClose={() => setChanges(false)}
            onRewound={(newSessionId) => {
              // rewind 产出替换会话:导航过去,让流/投影按新会话重建。
              setChanges(false);
              navigateView({
                name: 'chat',
                hostId: view.hostId,
                sessionId: newSessionId,
              });
            }}
          />
        )}
        {terminalOpen && currentSession.workspaceId ? (
          <CloudTerminalSheet
            open={terminalOpen}
            onClose={() => setTerminalOpen(false)}
            hostId={view.hostId}
            workspaceId={currentSession.workspaceId}
          />
        ) : null}
        {currentSession.workspaceId ? (
          <CloudFilesSheet
            open={filesOpen}
            onClose={() => setFilesOpen(false)}
            hostId={view.hostId}
            workspaceId={currentSession.workspaceId}
            onInsertPathReference={(reference) => {
              // 经 ChatView 透传到 composer 的 nonce 消费口:追加而非覆盖草稿。
              composerInsertionNonceRef.current += 1;
              setComposerInsertion({
                text: reference,
                nonce: composerInsertionNonceRef.current,
              });
              setFilesOpen(false);
            }}
          />
        ) : null}
        <SubagentInspectorSheet
          open={subagentsOpen}
          onClose={() => setSubagentsOpen(false)}
          hostId={view.hostId}
          sessionId={view.sessionId}
        />
      </>
    ) : null;

  return (
    <div className="app-frame" data-layout={split ? 'split' : undefined}>
      <div className="app-strip">
        <span className={`app-strip-dot ${hostsError ? 'warn' : ''}`} />
        <span className="app-strip-text">
          云端已连接 · <b>{session.user.name || '烟火用户'}</b>
        </span>
        {view.name !== 'inbox' ? (
          <button
            type="button"
            className="app-strip-btn hit"
            onClick={() => navigateView({ name: 'inbox' })}
          >
            收件箱
          </button>
        ) : null}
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

      {view.name === 'inbox' ? (
        <AttentionInboxView
          source={inboxSource}
          onBack={() => navigateView({ name: 'hosts' })}
          onOpenSession={(hostId, sessionId, approvalId) =>
            navigateView({ name: 'chat', hostId, sessionId, approvalId })
          }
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

      {diagnosticsHost ? (
        <HostDiagnosticsSheet
          open={true}
          onClose={() => setDiagnosticsHost(null)}
          hostId={diagnosticsHost}
          hostLabel={
            hosts.find((host) => host.hostId === diagnosticsHost)?.name ??
            diagnosticsHost
          }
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
          agentsHost={
            view.name === 'hosts' || view.name === 'inbox' ? '' : view.hostId
          }
          workspaces={workspaces}
          loading={workspacesLoading}
          error={newSessionError}
          busy={responding}
          onClose={() => {
            operation.current++;
            setNewSessionOpen(false);
          }}
          onCreate={(workspaceId, harness, agentConfigId) =>
            void createSession(workspaceId, harness, agentConfigId)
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
  onCreate: (workspaceId: string, harness: string, agentConfigId?: string) => void;
}) {
  const [workspaceId, setWorkspaceId] = useState(workspaces[0]?.id ?? '');
  const [selectedAgentId, setSelectedAgentId] = useState('');
  const [agents, setAgents] = useState<CloudChatAgent[]>([]);
  const [agentStatus, setAgentStatus] = useState('正在读取主机代理…');
  const selectedAgent = agents.find((agent) => agent.id === selectedAgentId) ?? null;
  useEffect(() => {
    let active = true;
    if (!agentsHost) return;
    cloudTransport
      .listAgents(agentsHost)
      .then((rows) => {
        if (!active) return;
        setAgents(rows);
        const preferred =
          rows.find((agent) => agent.available !== false && agent.harness === 'yanhuo-coder-acp') ??
          rows.find((agent) => agent.available !== false) ??
          rows[0];
        setSelectedAgentId(preferred?.id ?? '');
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
              value={selectedAgentId}
              onChange={(event) => setSelectedAgentId(event.target.value)}
            >
              {agents.map((agent) => (
                <option key={agent.id} value={agent.id} disabled={agent.available === false}>
                  {agent.label}
                  {agent.custom ? ' · 自定义 ACP' : ''}
                  {agent.available === false
                    ? ` · 不可用${agent.unavailableReason ? `：${agent.unavailableReason}` : ''}`
                    : ''}
                </option>
              ))}
            </select>
            {selectedAgent ? (
              <p className="pair-tip" role="status">
                {selectedAgent.available === false
                  ? `不可用${selectedAgent.unavailableReason ? `：${selectedAgent.unavailableReason}` : ''}`
                  : `可用 · ${selectedAgent.harness}`}
              </p>
            ) : null}
            <button
              type="button"
              className="app-btn"
              disabled={
                busy ||
                !workspaceId ||
                !selectedAgent ||
                selectedAgent.available === false ||
                !selectedAgent.harness
              }
              onClick={() =>
                selectedAgent &&
                onCreate(
                  workspaceId,
                  selectedAgent.harness,
                  selectedAgent.agentConfigId,
                )
              }
            >
              {busy ? '创建中…' : '创建会话'}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
