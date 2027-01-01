import type {ImageAttachment} from '../media';
import type {CloudItem} from './types';
import { createCommandId } from '../api';
import type { NotifyConfig, NotifyConfigPatch, NotifyTestResult } from '../types';
import { WebSocketReconnectSupervisor } from './reconnectSupervisor';
import type {
  CloudApprovalDecision,
  CloudAttachmentPart,
  CloudCursor,
  CloudEnvelope,
  CloudForkResult,
  CloudHost,
  CloudOutlineResult,
  CloudPageResult,
  CloudQueueState,
  CloudSession,
  CloudSessionRecord,
  CloudTextPart,
  CloudTurnChanges,
  CloudTurnUndoResult,
  CloudUsageLimitAction,
  CloudUserEvent,
  CloudChatAgent,
  CloudWorkspace,
  RemoteTransport,
} from './types';

const CLOUD_SESSION_KEY = 'yanhuo-remote-v2.cloudSession.v1';
const CLOUD_ENABLED_KEY = 'yanhuo-remote-v2.cloudEnabled.v1';
const CLOUD_RETURN_TO_KEY = 'yanhuo-remote-v2.cloudReturnTo.v1';
const OAUTH_TICKET_PARAM = 'oauth_ticket';
const OAUTH_ERROR_PARAM = 'oauth_error';

type CloudAuthExpiredListener = (reason: string) => void;
const authExpiredListeners = new Set<CloudAuthExpiredListener>();

type CloudHostForbiddenListener = (reason: string) => void;
const hostForbiddenListeners = new Set<CloudHostForbiddenListener>();

export const HOST_FORBIDDEN_MESSAGE = '主机已删除或没有权限';

function safeSessionStorageGet(key: string): string | null {
  try {
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSessionStorageSet(key: string, value: string): void {
  try {
    window.sessionStorage.setItem(key, value);
  } catch {
    // ignore
  }
}

function safeSessionStorageRemove(key: string): void {
  try {
    window.sessionStorage.removeItem(key);
  } catch {
    // ignore
  }
}

function isSafeRelativeReturnTo(value: string): boolean {
  return value.startsWith('/') && !value.startsWith('//') && !value.includes('\\');
}

export function saveCloudReturnTo(raw?: string): void {
  try {
    const candidate = raw
      ? new URL(raw, window.location.origin)
      : new URL(window.location.href);
    const cleaned = stripOAuthParams(candidate);
    const withoutHash = cleaned.split('#')[0] || '/';
    if (isSafeRelativeReturnTo(withoutHash)) {
      safeSessionStorageSet(CLOUD_RETURN_TO_KEY, withoutHash);
    }
  } catch {
    // ignore
  }
}

export function onCloudAuthExpired(listener: CloudAuthExpiredListener): () => void {
  authExpiredListeners.add(listener);
  return () => {
    authExpiredListeners.delete(listener);
  };
}

export function notifyCloudAuthExpired(reason = '登录已过期，请重新登录。'): void {
  saveCloudReturnTo();
  clearCloudSession();
  for (const listener of authExpiredListeners) {
    listener(reason);
  }
}

export class CloudAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CloudAuthError';
  }
}

export function onCloudHostForbidden(listener: CloudHostForbiddenListener): () => void {
  hostForbiddenListeners.add(listener);
  return () => {
    hostForbiddenListeners.delete(listener);
  };
}

export function notifyCloudHostForbidden(reason = HOST_FORBIDDEN_MESSAGE): void {
  for (const listener of hostForbiddenListeners) {
    listener(reason);
  }
}

export class CloudHostForbiddenError extends Error {
  constructor(message = HOST_FORBIDDEN_MESSAGE) {
    super(message);
    this.name = 'CloudHostForbiddenError';
  }
}

/**
 * The connected host does not implement the requested chat-v3 procedure
 * (old host build, or the whole chat-v3 endpoint missing). Feature surfaces
 * must catch this and degrade honestly — never retry-loop it, because the
 * procedure will not appear on retry.
 */
export class CloudProcedureMissingError extends Error {
  readonly procedure?: string;
  constructor(message: string, procedure?: string) {
    super(message);
    this.name = 'CloudProcedureMissingError';
    this.procedure = procedure;
  }
}

// Real tRPC servers word a missing procedure "No procedure found on path \"x\""
// (older minors: "No \"query\"-procedure found on path \"x\""); the control
// plane's own mirror reuses the same sentence with code NOT_IMPLEMENTED.
const MISSING_PROCEDURE_MESSAGE = /no\s+.*procedure\s+found\s+on\s+path/i;

interface TrpcErrorDetails {
  message?: string;
  code?: string;
  path?: string;
}

// Reads a tRPC error object in either wire shape: flat (no transformer, the
// chat-v3 style) or superjson-wrapped under .json (host-router style). Returns
// null when the payload is not a tRPC error at all.
function readTrpcError(error: unknown): TrpcErrorDetails | null {
  if (!error || typeof error !== 'object') {
    return null;
  }
  const wrapped = (error as { json?: unknown }).json;
  const source = (wrapped && typeof wrapped === 'object' ? wrapped : error) as {
    message?: unknown;
    data?: { code?: unknown; path?: unknown };
  };
  const message = typeof source.message === 'string' ? source.message : undefined;
  const code = typeof source.data?.code === 'string' ? source.data.code : undefined;
  const path = typeof source.data?.path === 'string' ? source.data.path : undefined;
  if (!message && !code) {
    return null;
  }
  return { message, code, path };
}

function trpcErrorIsMissingProcedure(details: TrpcErrorDetails): boolean {
  if (details.code === 'NOT_IMPLEMENTED') {
    return true;
  }
  return details.code === 'NOT_FOUND' && typeof details.message === 'string' && MISSING_PROCEDURE_MESSAGE.test(details.message);
}

function missingProcedureError(details: TrpcErrorDetails | null, procedure: string, status: number): CloudProcedureMissingError {
  const path = details?.path ?? procedure;
  const reason = details?.message ?? `HTTP ${status}`;
  return new CloudProcedureMissingError(`主机不支持该功能（${path}）：${reason}`, path);
}

function safeStorageGet(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeStorageSet(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Private mode: the session stays in memory for this page only.
  }
}

function safeStorageRemove(key: string): void {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

export function loadCloudSession(): CloudSession | null {
  const raw = safeStorageGet(CLOUD_SESSION_KEY);
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<CloudSession>;
    if (
      typeof parsed.token !== 'string' ||
      typeof parsed.jwt !== 'string' ||
      typeof parsed.expiresAt !== 'string' ||
      !parsed.user ||
      typeof parsed.user.id !== 'string'
    ) {
      return null;
    }
    if (!(Date.parse(parsed.expiresAt) > Date.now())) {
      safeStorageRemove(CLOUD_SESSION_KEY);
      return null;
    }
    return parsed as CloudSession;
  } catch {
    return null;
  }
}

export function saveCloudSession(session: CloudSession): void {
  safeStorageSet(CLOUD_SESSION_KEY, JSON.stringify(session));
  safeStorageSet(CLOUD_ENABLED_KEY, '1');
}

export function clearCloudSession(): void {
  safeStorageRemove(CLOUD_SESSION_KEY);
}

export function cloudLoginRequested(): boolean {
  return safeStorageGet(CLOUD_ENABLED_KEY) === '1';
}

export function requestCloudLogin(): void {
  safeStorageSet(CLOUD_ENABLED_KEY, '1');
  startCloudLogin();
}

export function startCloudLogin(): void {
  let target = '/';
  const saved = safeSessionStorageGet(CLOUD_RETURN_TO_KEY);
  if (saved && isSafeRelativeReturnTo(saved)) {
    target = saved;
  } else {
    try {
      const cleaned = stripOAuthParams(new URL(window.location.href)).split('#')[0] || '/';
      if (isSafeRelativeReturnTo(cleaned)) {
        target = cleaned;
      }
    } catch {
      target = '/';
    }
  }
  window.location.assign(`/auth/yanhuo/start?redirect=${encodeURIComponent(target)}`);
}

function stripOAuthParams(url: URL): string {
  url.searchParams.delete(OAUTH_TICKET_PARAM);
  url.searchParams.delete(OAUTH_ERROR_PARAM);
  return `${url.pathname}${url.search}${url.hash}`;
}

export function readOAuthErrorFromLocation(): string | null {
  try {
    const url = new URL(window.location.href);
    const error = url.searchParams.get(OAUTH_ERROR_PARAM);
    if (!error) {
      return null;
    }
    window.history.replaceState(window.history.state, '', stripOAuthParams(url));
    return oauthErrorMessage(error);
  } catch {
    return null;
  }
}

function oauthErrorMessage(code: string): string {
  switch (code) {
    case 'access_denied':
      return '烟火账号登录已取消。';
    case 'exchange_failed':
      return '烟火账号验证失败，请重新登录。';
    case 'invalid_state':
      return '登录请求已过期，请重新发起。';
    default:
      return '烟火账号登录失败，请稍后重试。';
  }
}

export interface OAuthCallbackOutcome {
  handled: boolean;
  session?: CloudSession;
  error?: string;
}

/** Consumes ?oauth_ticket= before React renders and strips it from the address bar first. */
export async function consumeCloudOAuthCallback(): Promise<OAuthCallbackOutcome> {
  let ticket = '';
  let errorCode = '';
  try {
    const url = new URL(window.location.href);
    ticket = url.searchParams.get(OAUTH_TICKET_PARAM) ?? '';
    errorCode = url.searchParams.get(OAUTH_ERROR_PARAM) ?? '';
    if (!ticket && !errorCode) {
      return { handled: false };
    }
    window.history.replaceState(window.history.state, '', stripOAuthParams(url));
  } catch {
    return { handled: false };
  }
  if (errorCode) {
    return { handled: true, error: oauthErrorMessage(errorCode) };
  }
  try {
    const response = await fetch('/api/auth/mobile/yanhuo/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket }),
      credentials: 'same-origin',
    });
    const payload = (await response.json().catch(() => null)) as Partial<CloudSession> | null;
    if (!response.ok || !payload || typeof payload.token !== 'string' || typeof payload.jwt !== 'string' || !payload.user) {
      return { handled: true, error: response.status === 401 ? '登录票据已失效，请重新登录。' : '烟火账号登录失败，请稍后重试。' };
    }
    const session: CloudSession = {
      token: payload.token,
      jwt: payload.jwt,
      expiresAt: typeof payload.expiresAt === 'string' ? payload.expiresAt : new Date(Date.now() + 30 * 24 * 3600_000).toISOString(),
      user: payload.user,
    };
    saveCloudSession(session);
    const savedReturnTo = safeSessionStorageGet(CLOUD_RETURN_TO_KEY);
    if (savedReturnTo && isSafeRelativeReturnTo(savedReturnTo)) {
      safeSessionStorageRemove(CLOUD_RETURN_TO_KEY);
      if (`${window.location.pathname}${window.location.search}` !== savedReturnTo) {
        window.history.replaceState(window.history.state, '', savedReturnTo);
      }
    }
    return { handled: true, session };
  } catch {
    return { handled: true, error: '无法连接云端控制面，请检查网络后重试。' };
  }
}

function jwtExpiresAtMs(jwt: string): number {
  const parts = jwt.split('.');
  if (parts.length !== 3) {
    return 0;
  }
  try {
    const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/'))) as { exp?: unknown };
    return typeof payload.exp === 'number' ? payload.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

// The control JWT is minted with a one-hour lifetime while the opaque session
// token lives much longer. Refresh the JWT through /api/auth/token (which
// accepts the opaque session token) whenever it is expired or about to expire.
let refreshInflight: Promise<CloudSession | null> | null = null;

export async function ensureFreshCloudJWT(): Promise<CloudSession | null> {
  const session = loadCloudSession();
  if (!session) {
    return null;
  }
  if (jwtExpiresAtMs(session.jwt) - Date.now() > 60_000) {
    return session;
  }
  refreshInflight ??= (async () => {
    try {
      const response = await fetch('/api/auth/token', {
        method: 'GET',
        headers: { Authorization: `Bearer ${session.token}` },
        credentials: 'same-origin',
      });
      if (!response.ok) {
        if (response.status === 401) {
          notifyCloudAuthExpired('登录已过期，请重新登录。');
        }
        return null;
      }
      const payload = (await response.json().catch(() => null)) as { token?: unknown; expiresAt?: unknown } | null;
      if (!payload || typeof payload.token !== 'string') {
        return null;
      }
      const nextExpiresAt =
        typeof payload.expiresAt === 'string' && !Number.isNaN(Date.parse(payload.expiresAt))
          ? payload.expiresAt
          : session.expiresAt;
      const refreshed: CloudSession = { ...session, jwt: payload.token, expiresAt: nextExpiresAt };
      saveCloudSession(refreshed);
      return refreshed;
    } catch {
      return null;
    } finally {
      refreshInflight = null;
    }
  })();
  return refreshInflight;
}

async function verifySessionAndRefreshJWT(session: CloudSession): Promise<CloudSession> {
  const response = await fetch('/api/auth/token', {
    method: 'GET',
    headers: { Authorization: `Bearer ${session.token}` },
    credentials: 'same-origin',
  });
  if (response.status === 401) {
    const reason = '登录已过期，请重新登录。';
    notifyCloudAuthExpired(reason);
    throw new CloudAuthError(reason);
  }
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  const payload = (await response.json().catch(() => null)) as { token?: unknown; expiresAt?: unknown } | null;
  if (!payload || typeof payload.token !== 'string') {
    return session;
  }
  const nextExpiresAt =
    typeof payload.expiresAt === 'string' && !Number.isNaN(Date.parse(payload.expiresAt))
      ? payload.expiresAt
      : session.expiresAt;
  const refreshed: CloudSession = { ...session, jwt: payload.token, expiresAt: nextExpiresAt };
  saveCloudSession(refreshed);
  return refreshed;
}

async function cloudFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const isHostPath = path.startsWith('/hosts/');
  const session = await ensureFreshCloudJWT();
  const headers = new Headers(init.headers);
  if (session) {
    // The RS256 control JWT is accepted by both endpoint families: session-aware
    // REST APIs fall back to JWT verification, while relay/realtime routes only
    // verify JWTs. The opaque session token would fail on /hosts/ proxies.
    headers.set('Authorization', `Bearer ${session.jwt}`);
  }
  if (init.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const response = await fetch(path, {
    ...init,
    headers,
    credentials: 'same-origin',
  });
  if (isHostPath && response.status === 403) {
    notifyCloudHostForbidden(HOST_FORBIDDEN_MESSAGE);
    throw new CloudHostForbiddenError(HOST_FORBIDDEN_MESSAGE);
  }
  if (response.status === 401) {
    if (isHostPath && session) {
      const refreshed = await verifySessionAndRefreshJWT(session);
      const retryHeaders = new Headers(headers);
      retryHeaders.set('Authorization', `Bearer ${refreshed.jwt}`);
      const retryResponse = await fetch(path, {
        ...init,
        headers: retryHeaders,
        credentials: 'same-origin',
      });
      if (retryResponse.status === 401 || retryResponse.status === 403) {
        notifyCloudHostForbidden(HOST_FORBIDDEN_MESSAGE);
        throw new CloudHostForbiddenError(HOST_FORBIDDEN_MESSAGE);
      }
      return retryResponse;
    }
    const reason = '登录已过期，请重新登录。';
    notifyCloudAuthExpired(reason);
    throw new CloudAuthError(reason);
  }
  return response;
}

async function readError(response: Response): Promise<string> {
  const text = await response.text().catch(() => '');
  return parseErrorBody(text, response.status);
}

function trpcData<T>(payload: unknown, procedure?: string): T {
  const entry = Array.isArray(payload) ? payload[0] : payload;
  const record = entry as { result?: { data?: unknown }; error?: { json?: { message?: string }; message?: string } } | undefined;
  if (record?.error) {
    const details = readTrpcError(record.error);
    if (details && trpcErrorIsMissingProcedure(details)) {
      throw missingProcedureError(details, procedure ?? details.path ?? '', 200);
    }
    throw new Error(details?.message ?? record.error.json?.message ?? record.error.message ?? '主机 RPC 调用失败。');
  }
  const data = record?.result?.data;
  // host-service routers use the superjson transformer: payloads travel as
  // { json: value, meta? }. Plain JSON values carry no meta, so unwrapping the
  // envelope is enough — Date/Map values are not part of the mobile contract.
  if (data && typeof data === 'object' && 'json' in data) {
    return (data as { json: T }).json;
  }
  return data as T;
}

// hostTrpc is the single low-level primitive every host call flows through.
// query/mutation classification is explicit at each call site because host-service
// treats procedure type as wire contract: queries must travel as GET and mutations
// as POST, or older hosts answer 405. Feature modules outside this file (git,
// filesystem, terminal, diagnostics) call this directly — the typed RemoteTransport
// methods are conveniences layered on top.
export async function hostTrpc<T>(hostId: string, prefix: string, procedure: string, input: unknown, options: { query: boolean }): Promise<T> {
  const path = `/hosts/${encodeURIComponent(hostId)}${prefix}/trpc/${procedure}?batch=1`;
  const query = options.query;
  const payload = JSON.stringify({ '0': prefix === '/chat-v3' ? input : { json: input } });
  const response = query
    ? await cloudFetch(path + '&input=' + encodeURIComponent(payload), { method: 'GET', cache: 'no-store' })
    : await cloudFetch(path, { method: 'POST', body: payload });
  if (!response.ok) {
    // 404/501 need care: a tRPC-shaped body means the endpoint exists and the
    // error is semantic (workspace/session not found — a real failure), while
    // a non-tRPC body means the host build does not expose this procedure at
    // all. Only the latter — and tRPC's own "No procedure found on path" —
    // are CloudProcedureMissingError, so callers can fall back instead of
    // retrying. The body is read once here and parsed for both branches.
    const bodyText = await response.text().catch(() => '');
    if (response.status === 404 || response.status === 501) {
      let details: TrpcErrorDetails | null = null;
      try {
        const parsed = JSON.parse(bodyText) as unknown;
        const entry = Array.isArray(parsed) ? parsed[0] : parsed;
        details = readTrpcError((entry as { error?: unknown } | undefined)?.error);
      } catch {
        details = null;
      }
      if (!details || trpcErrorIsMissingProcedure(details)) {
        throw missingProcedureError(details, procedure, response.status);
      }
      throw new Error(details.message ?? `HTTP ${response.status}`);
    }
    throw new Error(parseErrorBody(bodyText, response.status));
  }
  return trpcData<T>(await response.json(), procedure);
}

function parseErrorBody(text: string, status: number): string {
  if (!text) {
    return `HTTP ${status}`;
  }
  try {
    const parsed = JSON.parse(text) as { error?: unknown; message?: unknown };
    if (typeof parsed.error === 'string') {
      return parsed.error;
    }
    if (typeof parsed.message === 'string') {
      return parsed.message;
    }
  } catch {
    // fall through to the truncated raw body
  }
  return text.slice(0, 200);
}

export class ControlCloudTransport implements RemoteTransport {
  readonly kind = 'control-cloud' as const;
  private streamSupervisors = new Set<WebSocketReconnectSupervisor>();

  reconnectActiveStreams(): void {
    for (const supervisor of this.streamSupervisors) {
      supervisor.forceReconnect();
    }
  }

  async listHosts(): Promise<CloudHost[]> {
    const response = await cloudFetch('/api/mobile/hosts', { cache: 'no-store' });
    if (!response.ok) {
      throw new Error(await readError(response));
    }
    const payload = (await response.json()) as { hosts?: CloudHost[] };
    return Array.isArray(payload.hosts) ? payload.hosts : [];
  }

  async listSessions(hostId: string, limit = 100): Promise<CloudSessionRecord[]> {
    const sessions = await hostTrpc<CloudSessionRecord[]>(hostId, '/chat-v3', 'listSessions', { limit }, { query: true });
    return Array.isArray(sessions) ? sessions : [];
  }

  async getSession(hostId: string, sessionId: string): Promise<{ session: CloudSessionRecord | null; cursor?: CloudCursor | null; live: boolean; lastError?: string }> {
    return hostTrpc(hostId, '/chat-v3', 'getSession', { sessionId }, { query: true });
  }

  async getItems(hostId: string, sessionId: string, before?: CloudCursor): Promise<CloudPageResult> {
    return hostTrpc<CloudPageResult>(hostId, '/chat-v3', 'getItems', {
      sessionId,
      limit: 100, before,
      nestedSubagents: true,
    }, { query: true });
  }

  async listAgents(hostId: string): Promise<CloudChatAgent[]> {
    const agents = await hostTrpc<CloudChatAgent[]>(hostId, '', 'agents.installedChatAgents', {}, { query: true });
    if (!Array.isArray(agents)) throw new Error('代理目录格式错误');
    return agents;
  }

  async listWorkspaces(hostId: string): Promise<CloudWorkspace[]> {
    const rows = await hostTrpc<CloudWorkspace[]>(hostId, '', 'workspace.list', {}, { query: true });
    return Array.isArray(rows) ? rows : [];
  }

  async createSession(hostId: string, workspaceId: string, harness = 'yanhuo-coder-acp', agentConfigId?: string): Promise<{ sessionId: string }> {
    return hostTrpc(hostId, '/chat-v3', 'createSession', {
      commandId: createCommandId(),
      workspaceId,
      harness,
      ...(agentConfigId ? { agentConfigId } : {}),
    }, { query: false });
  }

  async loadBody(hostId:string, sessionId:string, id:string) {
    const page = await hostTrpc<{ok:boolean;items?:CloudItem[]}>(hostId,'/chat-v3','getItemBodies',{sessionId,itemIds:[id],nestedSubagents:true}, { query: true });
    const item = page.items?.find(row=>row.id===id);
    if(!page.ok || !item) throw new Error('无法读取完整输出');
    return item;
  }

  async gitStatus(hostId:string, workspaceId:string) {
    return hostTrpc<Record<'staged'|'unstaged'|'untracked',{path:string}[]>>(hostId,'','git.getStatus',{workspaceId}, { query: true });
  }

  async gitDiff(hostId:string,workspaceId:string,path:string,category:'staged'|'unstaged'){
    return hostTrpc<{oldFile:{contents:string};newFile:{contents:string}}>(hostId,'','git.getDiff',{workspaceId,path,category}, { query: true });
  }

  async cancelApproval(hostId:string, sessionId:string, approvalId:string) {
    await hostTrpc(hostId,'/chat-v3','respondToApproval',{commandId:createCommandId(),sessionId,approvalId,decision:{type:'cancel'}}, { query: false });
  }

  async prompt(hostId: string, sessionId: string, text: string, images:ImageAttachment[]=[], clientId=createCommandId()): Promise<void> {
    const attachments = await Promise.all(images.map(async image=>{
      const {attachmentId}=await hostTrpc<{attachmentId:string}>(hostId,'','attachments.upload',{
        data:{kind:'base64',data:image.base64},mediaType:image.mimeType,originalFilename:image.name,
      }, { query: false });
      return {type:'attachment',attachmentId,name:image.name,mimeType:image.mimeType,sizeBytes:image.size};
    }));
    await hostTrpc(hostId, '/chat-v3', 'prompt', {
      commandId:clientId, sessionId, clientId,
      content: [...(text ? [{type:'text',text}] : []), ...attachments],
    }, { query: false });
  }

  async cancelTurn(hostId: string, sessionId: string, turnId: string): Promise<void> {
    await hostTrpc(hostId, '/chat-v3', 'cancelTurn', {
      commandId: createCommandId(),
      sessionId,
      turnId,
    }, { query: false });
  }

  async respondToApproval(hostId: string, sessionId: string, approvalId: string, optionId: string, _optionKind?: string): Promise<void> {
    // The chat-v3 decision schema carries the picked option verbatim; mapping
    // option kinds onto accept/decline would drop the optionId the host uses
    // to tell which button was pressed.
    await hostTrpc(hostId, '/chat-v3', 'respondToApproval', {
      commandId: createCommandId(),
      sessionId,
      approvalId,
      decision: { type: 'option', optionId },
    }, { query: false });
  }

  async setMode(hostId: string, sessionId: string, modeId: string): Promise<void> {
    await hostTrpc(hostId, '/chat-v3', 'setMode', {
      commandId: createCommandId(),
      sessionId,
      modeId,
    }, { query: false });
  }

  async setConfigOption(hostId: string, sessionId: string, configId: string, value: string): Promise<void> {
    await hostTrpc(hostId, '/chat-v3', 'setConfigOption', {
      commandId: createCommandId(),
      sessionId,
      configId,
      value,
      confirm: true,
    }, { query: false });
  }

  async closeSession(hostId: string, sessionId: string): Promise<void> {
    await hostTrpc(hostId, '/chat-v3', 'closeSession', {
      commandId: createCommandId(),
      sessionId,
    }, { query: false });
  }

  // ── chat-v3 Wave 3 补全 ────────────────────────────────────────────────
  // Every mutation accepts an optional commandId override: the offline outbox
  // must replay the ORIGINAL commandId so the host's CommandDedupe (LRU-500
  // per session) collapses duplicate deliveries instead of double-applying.

  async getQueue(hostId: string, sessionId: string): Promise<CloudQueueState> {
    return hostTrpc<CloudQueueState>(hostId, '/chat-v3', 'getQueue', { sessionId }, { query: true });
  }

  async removeQueuedPrompt(hostId: string, sessionId: string, itemId: string, commandId = createCommandId()): Promise<void> {
    await hostTrpc(hostId, '/chat-v3', 'removeQueuedPrompt', { commandId, sessionId, itemId }, { query: false });
  }

  async steerQueuedPrompt(hostId: string, sessionId: string, itemId: string, commandId = createCommandId()): Promise<void> {
    await hostTrpc(hostId, '/chat-v3', 'steerQueuedPrompt', { commandId, sessionId, itemId }, { query: false });
  }

  async updateQueuedPrompt(hostId: string, sessionId: string, itemId: string, content: Array<CloudTextPart | CloudAttachmentPart>, commandId = createCommandId()): Promise<void> {
    await hostTrpc(hostId, '/chat-v3', 'updateQueuedPrompt', { commandId, sessionId, itemId, content }, { query: false });
  }

  async resumeQueue(hostId: string, sessionId: string, commandId = createCommandId()): Promise<void> {
    await hostTrpc(hostId, '/chat-v3', 'resumeQueue', { commandId, sessionId }, { query: false });
  }

  async respondToUsageLimit(hostId: string, sessionId: string, action: CloudUsageLimitAction, commandId = createCommandId()): Promise<void> {
    await hostTrpc(hostId, '/chat-v3', 'respondToUsageLimit', { commandId, sessionId, action }, { query: false });
  }

  async stopBackgroundTask(hostId: string, sessionId: string, taskId: string, commandId = createCommandId()): Promise<boolean> {
    return hostTrpc<boolean>(hostId, '/chat-v3', 'stopBackgroundTask', { commandId, sessionId, taskId }, { query: false });
  }

  async steerSubagent(hostId: string, sessionId: string, taskId: string, content: Array<CloudTextPart | CloudAttachmentPart>, commandId = createCommandId()): Promise<{ result: 'steered' | 'finished' }> {
    return hostTrpc(hostId, '/chat-v3', 'steerSubagent', { commandId, sessionId, taskId, content }, { query: false });
  }

  async backgroundSubagent(hostId: string, sessionId: string, taskId: string, commandId = createCommandId()): Promise<{ result: 'moved' | 'refused' }> {
    return hostTrpc(hostId, '/chat-v3', 'backgroundSubagent', { commandId, sessionId, taskId }, { query: false });
  }

  async respondToApprovalForm(hostId: string, sessionId: string, approvalId: string, values: Record<string, string | string[]>, commandId = createCommandId()): Promise<void> {
    await hostTrpc(hostId, '/chat-v3', 'respondToApproval', {
      commandId,
      sessionId,
      approvalId,
      decision: { type: 'form', values },
    }, { query: false });
  }

  async respondToApprovalDecision(hostId: string, sessionId: string, approvalId: string, decision: CloudApprovalDecision, commandId = createCommandId()): Promise<void> {
    await hostTrpc(hostId, '/chat-v3', 'respondToApproval', {
      commandId,
      sessionId,
      approvalId,
      decision,
    }, { query: false });
  }

  async forkSession(hostId: string, sessionId: string, workspaceId: string, options: { fromItemId?: string; harness?: string } = {}, commandId = createCommandId()): Promise<CloudForkResult | null> {
    return hostTrpc(hostId, '/chat-v3', 'forkSession', {
      commandId,
      sessionId,
      workspaceId,
      ...(options.fromItemId ? { fromItemId: options.fromItemId } : {}),
      ...(options.harness ? { harness: options.harness } : {}),
    }, { query: false });
  }

  async rewindSession(hostId: string, sessionId: string, workspaceId: string, input: { itemId: string; prompt: string; handoffPrompt?: string; modeId?: string; modelId?: string }, commandId = createCommandId()): Promise<CloudForkResult> {
    return hostTrpc(hostId, '/chat-v3', 'rewindSession', {
      commandId,
      sessionId,
      workspaceId,
      itemId: input.itemId,
      prompt: input.prompt,
      ...(input.handoffPrompt ? { handoffPrompt: input.handoffPrompt } : {}),
      ...(input.modeId ? { modeId: input.modeId } : {}),
      ...(input.modelId ? { modelId: input.modelId } : {}),
    }, { query: false });
  }

  async undoTurnFiles(hostId: string, sessionId: string, workspaceId: string, turnId: string, paths: string[], options: { anchorItemIds?: string[] } = {}, commandId = createCommandId()): Promise<CloudTurnUndoResult> {
    return hostTrpc(hostId, '/chat-v3', 'undoTurnFiles', {
      commandId,
      sessionId,
      workspaceId,
      turnId,
      paths,
      ...(options.anchorItemIds?.length ? { anchorItemIds: options.anchorItemIds } : {}),
    }, { query: false });
  }

  async getTurnChanges(hostId: string, sessionId: string, workspaceId: string, turnId: string, options: { live?: boolean; anchorItemIds?: string[] } = {}): Promise<CloudTurnChanges | null> {
    return hostTrpc(hostId, '/chat-v3', 'getTurnChanges', {
      sessionId,
      workspaceId,
      turnId,
      ...(options.live !== undefined ? { live: options.live } : {}),
      ...(options.anchorItemIds?.length ? { anchorItemIds: options.anchorItemIds } : {}),
    }, { query: true });
  }

  async getOutline(hostId: string, sessionId: string, options: { nestedSubagents?: boolean } = {}): Promise<CloudOutlineResult> {
    return hostTrpc(hostId, '/chat-v3', 'getOutline', {
      sessionId,
      ...(options.nestedSubagents !== undefined ? { nestedSubagents: options.nestedSubagents } : {}),
    }, { query: true });
  }

  async renameHost(hostId: string, name: string): Promise<void> {
    const response = await cloudFetch(`/api/mobile/hosts/${encodeURIComponent(hostId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    });
    if (!response.ok) {
      throw new Error(await readError(response));
    }
  }

  async deleteHost(hostId: string): Promise<void> {
    const response = await cloudFetch(`/api/mobile/hosts/${encodeURIComponent(hostId)}`, { method: 'DELETE' });
    if (!response.ok) {
      throw new Error(await readError(response));
    }
  }

  async getNotifyConfig(): Promise<NotifyConfig> {
    const response = await cloudFetch('/api/mobile/notify/config', { cache: 'no-store' });
    if (!response.ok) {
      throw new Error(await readError(response));
    }
    return (await response.json()) as NotifyConfig;
  }

  async saveNotifyConfig(patch: NotifyConfigPatch): Promise<NotifyConfig> {
    const response = await cloudFetch('/api/mobile/notify/config', {
      method: 'PUT',
      body: JSON.stringify(patch),
    });
    if (!response.ok) {
      throw new Error(await readError(response));
    }
    return (await response.json()) as NotifyConfig;
  }

  async testNotify(): Promise<NotifyTestResult> {
    const response = await cloudFetch('/api/mobile/notify/test', {
      method: 'POST',
    });
    if (!response.ok) {
      throw new Error(await readError(response));
    }
    return (await response.json()) as NotifyTestResult;
  }

  private async requestWSTicket(): Promise<string> {
    const response = await cloudFetch('/api/auth/ws-ticket', {
      method: 'POST',
    });
    if (response.status === 401) {
      throw new CloudAuthError('登录已过期，请重新登录。');
    }
    if (!response.ok) {
      throw new Error('无法获取实时连接票据');
    }
    const payload = (await response.json().catch(() => null)) as { ticket?: unknown } | null;
    if (!payload || typeof payload.ticket !== 'string' || !payload.ticket) {
      throw new Error('无法获取实时连接票据');
    }
    return payload.ticket;
  }

  openStream(
    hostId: string,
    sessionId: string,
    since: CloudCursor | null,
    onEnvelope: (envelope: CloudEnvelope) => void,
    onError?: (error: string) => void,
    onConnected?: () => void,
  ): () => void {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    // Browser WebSocket handshakes cannot carry Authorization headers. Fetch a
    // short-lived, single-use WS ticket for every connect/reconnect so the
    // control JWT never appears in WebSocket URLs or proxy logs.
    const buildUrl = async (): Promise<string> => {
      const params = new URLSearchParams({ deltas: 'text,tool_input', nestedSubagents: '1' });
      if (since) {
        // The host parses the resume cursor in its epoch:seq wire format
        // (chat-protocol parseCursor), not JSON.
        params.set('since', `${since.epoch}:${since.seq}`);
      }
      const ticket = await this.requestWSTicket();
      params.set('ticket', ticket);
      return `${protocol}//${window.location.host}/hosts/${encodeURIComponent(hostId)}/chat-v3/sessions/${encodeURIComponent(sessionId)}/stream?${params.toString()}`;
    };

    const supervisor = new WebSocketReconnectSupervisor({
      buildUrl,
      baseDelayMs: 1_000,
      maxDelayMs: 15_000,
      onOpen: () => {
        onConnected?.();
      },
      onMessage: (data) => {
        try {
          const envelope = JSON.parse(data) as CloudEnvelope;
          if (envelope?.sessionId === sessionId) {
            if (envelope.cursor) {
              since = envelope.cursor;
            }
            onEnvelope(envelope);
          }
        } catch {
          // Ignore malformed frames; the stream reconnects on close.
        }
      },
      onError: () => {
        onError?.('实时连接中断，正在重连…');
      },
    });
    this.streamSupervisors.add(supervisor);
    supervisor.start();
    return () => {
      this.streamSupervisors.delete(supervisor);
      supervisor.stop();
    };
  }

  subscribeUserEvents(onEvent: (event: CloudUserEvent) => void, onDisconnect?: () => void): () => void {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const buildUrl = async (): Promise<string> => {
      const ticket = await this.requestWSTicket();
      return `${protocol}//${window.location.host}/v2/user/events?ticket=${encodeURIComponent(ticket)}`;
    };

    const sendVisibility = () => {
      supervisor.send(JSON.stringify({ type: 'visibility', visible: document.visibilityState === 'visible' }));
    };

    const supervisor = new WebSocketReconnectSupervisor({
      buildUrl,
      baseDelayMs: 1_000,
      maxDelayMs: 20_000,
      heartbeat: {
        intervalMs: 25_000,
        timeoutMs: 8_000,
        pingPayload: 'ping',
        pongPayload: 'pong',
      },
      onOpen: sendVisibility,
      onClose: () => {
        onDisconnect?.();
      },
      onMessage: (data) => {
        try {
          const parsed = JSON.parse(data) as CloudUserEvent;
          if (parsed && typeof parsed.type === 'string') {
            onEvent(parsed);
          }
        } catch {
          // ignore
        }
      },
    });

    document.addEventListener('visibilitychange', sendVisibility);
    supervisor.start();
    return () => {
      document.removeEventListener('visibilitychange', sendVisibility);
      supervisor.stop();
    };
  }
}

export const cloudTransport = new ControlCloudTransport();

export async function detectCloudDeployment(): Promise<boolean> {
  try {
    const response = await fetch('/healthz', { cache: 'no-store' });
    if (!response.ok) {
      return false;
    }
    const payload = (await response.json()) as { service?: unknown; mode?: unknown };
    return payload.service === 'yanhuo-control' && payload.mode === 'cloud';
  } catch {
    return false;
  }
}
