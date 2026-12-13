import type { ConnectionSettings } from './api';

function normalizeCloudUrl(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new CloudApiError('bad_url', '请输入云端服务地址。');
  }
  const withScheme = /^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(trimmed) ? trimmed : `https://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new CloudApiError('bad_url', '云端服务地址格式不正确。');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new CloudApiError('bad_url', '云端服务地址只支持 http:// 或 https://。');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new CloudApiError('bad_url', '云端服务地址不应包含凭据、查询参数或片段。');
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/* ═══════════════════════════════════════════════════════════════════════
 * 云端账号控制面(controlCloud)
 *
 * 与 legacy relay 模式的边界:
 *  - 本模块只访问 controld 的用户级云 API(/api/mobile/*、/auth/*、/v2/user/events);
 *  - 桌面 host-service 的 /hosts/{org:machine}/chat-v3/* 访问在 cloudChatTransport;
 *  - session/control token 只进 Authorization header 或浏览器 WebSocket 不得己的
 *    query 参数,绝不写日志、错误消息或 history。
 * ═══════════════════════════════════════════════════════════════════════ */

export interface CloudUser {
  id: string;
  name: string;
  email?: string;
  avatarUrl?: string;
}

export interface CloudAccount {
  serverUrl: string;
  sessionToken: string;
  controlToken: string;
  expiresAt?: number;
  user: CloudUser;
  organizationId: string;
  organizationIds: string[];
}

export interface CloudMobileHost {
  hostId: string;
  organizationId: string;
  machineId: string;
  name: string;
  online: boolean;
  lastSeenAt?: number;
  platform?: string;
  version?: string;
  installSource?: string;
  allowCloudWorkspaces?: boolean;
  createdAt?: number;
  updatedAt?: number;
}

export interface CloudMobileMe {
  user: CloudUser;
  userId: string;
  organizationId: string;
  authenticated: boolean;
  mode?: string;
}

export interface CloudReleaseInfo {
  webVersion: string;
  apk?: {
    versionCode: number;
    versionName: string;
    minSupportedVersionCode?: number;
    mandatory?: boolean;
    downloadUrl?: string;
    sha256?: string;
    changelog?: string;
    publishedAt?: number | string;
  };
}

export interface CloudUserEvent {
  type: string;
  [key: string]: unknown;
}

export class CloudApiError extends Error {
  readonly status?: number;
  readonly code: string;

  constructor(code: string, message: string, status?: number) {
    super(message);
    this.name = 'CloudApiError';
    this.code = code;
    this.status = status;
  }
}

export function isCloudSettings(settings: ConnectionSettings): boolean {
  return settings.authMode === 'cloud' && typeof settings.cloudSessionToken === 'string' && settings.cloudSessionToken.length > 0;
}

export function cloudToken(settings: ConnectionSettings): string {
  return settings.cloudSessionToken || settings.cloudControlToken || '';
}

function cloudBaseUrl(settingsOrUrl: ConnectionSettings | string): string {
  return normalizeCloudUrl(typeof settingsOrUrl === 'string' ? settingsOrUrl : settingsOrUrl.relayUrl);
}

function safeErrorCode(payload: unknown): string {
  if (!payload || typeof payload !== 'object') {
    return '';
  }
  const code = (payload as { error?: unknown }).error;
  return typeof code === 'string' && /^[a-z0-9_.-]{1,80}$/i.test(code) ? code : '';
}

function cloudErrorMessage(status: number, payload: unknown, fallback: string): string {
  const code = safeErrorCode(payload);
  if (status === 401 || code === 'unauthorized' || code === 'expired_or_invalid_ticket') {
    return '云端登录已失效，请重新使用烟火账号登录。';
  }
  if (status === 403) {
    return '当前烟火账号没有权限执行该操作。';
  }
  if (status === 404) {
    return '云端资源不存在或已被移除。';
  }
  if (status === 429) {
    return '云端请求过于频繁，请稍后重试。';
  }
  if (status >= 500) {
    return '云端服务暂时不可用，请稍后重试。';
  }
  return fallback;
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

export async function cloudControlFetch<T>(
  settingsOrUrl: ConnectionSettings | string,
  path: string,
  options: {
    method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    token?: string;
    body?: unknown;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<T> {
  const baseUrl = cloudBaseUrl(settingsOrUrl);
  const timeoutMs = options.timeoutMs ?? 15_000;
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  if (options.signal) {
    if (options.signal.aborted) {
      controller.abort();
    } else {
      options.signal.addEventListener('abort', () => controller.abort(), { once: true });
    }
  }
  const headers = new Headers();
  if (options.body !== undefined) {
    headers.set('Content-Type', 'application/json');
  }
  if (options.token) {
    headers.set('Authorization', `Bearer ${options.token}`);
  }
  let response: Response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      method: options.method ?? 'GET',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      cache: 'no-store',
      credentials: 'include',
      signal: controller.signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new CloudApiError('timeout', `云端请求超时（${Math.round(timeoutMs / 1000)} 秒），请检查网络后重试。`);
    }
    throw new CloudApiError('network', '无法连接云端服务。请检查网络或云端地址后重试。');
  } finally {
    window.clearTimeout(timer);
  }
  const payload = await readJson(response);
  if (!response.ok) {
    const code = safeErrorCode(payload) || (response.status === 401 ? 'unauthorized' : `http_${response.status}`);
    throw new CloudApiError(code, cloudErrorMessage(response.status, payload, `云端请求失败（HTTP ${response.status}）。`), response.status);
  }
  return payload as T;
}

function stringField(record: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return '';
}

function numberField(record: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === 'string' && value.trim()) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }
  return undefined;
}

function parseCloudUser(value: unknown, fallbackId = ''): CloudUser | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const record = value as Record<string, unknown>;
  const id = stringField(record, ['id', 'userId', 'user_id']) || fallbackId;
  if (!id) {
    return null;
  }
  const name = stringField(record, ['name', 'username', 'displayName']) || '烟火用户';
  const user: CloudUser = { id, name };
  const email = stringField(record, ['email']);
  const avatarUrl = stringField(record, ['avatarUrl', 'avatar_url', 'avatar']);
  if (email) user.email = email;
  if (avatarUrl) user.avatarUrl = avatarUrl;
  return user;
}

export function cloudSettingsFromAccount(account: CloudAccount): ConnectionSettings {
  return {
    relayUrl: account.serverUrl,
    ownerToken: '',
    authMode: 'cloud',
    cloudSessionToken: account.sessionToken,
    cloudControlToken: account.controlToken,
    cloudUserId: account.user.id,
    cloudUserName: account.user.name,
    cloudOrganizationId: account.organizationId,
    cloudOrganizationIds: [...account.organizationIds],
    cloudExpiresAt: account.expiresAt,
  };
}

/* ═══════════════════════════ OAuth 回跳消费 ═══════════════════════════ */

export interface CloudOAuthLocationResult {
  ticket?: string;
  error?: string;
}

const OAUTH_ERROR_TEXT: Record<string, string> = {
  oauth_state: '烟火登录状态已过期，请重新发起登录。',
  oauth_expired: '烟火登录状态已过期，请重新发起登录。',
  oauth_cancelled: '你已取消烟火账号授权。',
  oauth_failed: '烟火社区没有返回有效登录结果，请重试。',
  oauth_upstream: '无法从烟火社区获取登录结果，请稍后重试。',
  oauth_account: '烟火账号登录成功，但云端创建本地账号失败，请稍后重试。',
  oauth_config: '云端未完成烟火 OAuth 配置，请联系管理员。',
  oauth_denied: '你已取消烟火账号授权。',
};

/** 读取并立即剥离 ?oauth_ticket=/?oauth_error=;返回的票据只存在内存中。 */
export function consumeOAuthCallbackFromLocation(): CloudOAuthLocationResult {
  try {
    const url = new URL(window.location.href);
    const ticket = url.searchParams.get('oauth_ticket') ?? undefined;
    const rawError = url.searchParams.get('oauth_error') ?? undefined;
    if (!ticket && !rawError) {
      return {};
    }
    url.searchParams.delete('oauth_ticket');
    url.searchParams.delete('oauth_error');
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
    const result: CloudOAuthLocationResult = {};
    if (ticket) result.ticket = ticket;
    if (rawError) result.error = OAUTH_ERROR_TEXT[rawError] ?? '烟火登录失败，请稍后重试。';
    return result;
  } catch {
    return {};
  }
}

/** POST /api/auth/mobile/yanhuo/exchange;所有错误都不回显 ticket/token/响应原文。 */
export async function exchangeMobileOAuthTicket(serverUrl: string, ticket: string, signal?: AbortSignal): Promise<CloudAccount> {
  const baseUrl = normalizeCloudUrl(serverUrl);
  const payload = await cloudControlFetch<unknown>(baseUrl, '/api/auth/mobile/yanhuo/exchange', {
    method: 'POST',
    body: { ticket },
    timeoutMs: 10_000,
    signal,
  });
  if (!payload || typeof payload !== 'object') {
    throw new CloudApiError('bad_response', '云端登录响应格式不正确。');
  }
  const record = payload as Record<string, unknown>;
  const sessionToken = stringField(record, ['sessionToken', 'token']);
  const controlToken = stringField(record, ['controlToken', 'controlJwt']) || sessionToken;
  if (!sessionToken || !controlToken) {
    throw new CloudApiError('bad_response', '云端登录响应缺少有效凭证。');
  }
  const user = parseCloudUser(record.user, stringField(record, ['userId', 'user_id']));
  if (!user) {
    throw new CloudApiError('bad_response', '云端登录响应缺少用户信息。');
  }
  const organizationIds = Array.isArray(record.organizationIds)
    ? record.organizationIds.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : [];
  const organizationId = stringField(record, ['organizationId']) || organizationIds[0] || '';
  if (!organizationId) {
    throw new CloudApiError('bad_response', '云端登录响应缺少组织信息。');
  }
  if (!organizationIds.includes(organizationId)) {
    organizationIds.unshift(organizationId);
  }
  return {
    serverUrl: baseUrl,
    sessionToken,
    controlToken,
    expiresAt: numberField(record, ['expiresAt', 'expires_at']),
    user,
    organizationId,
    organizationIds,
  };
}

export type CloudOAuthExchangeOutcome =
  | { kind: 'cloud'; account: CloudAccount }
  | { kind: 'relay'; relayUrl: string; ownerToken: string; name?: string };

async function exchangeLegacyRelayOAuthTicket(serverUrl: string, ticket: string, signal?: AbortSignal): Promise<CloudOAuthExchangeOutcome> {
  const payload = await cloudControlFetch<unknown>(serverUrl, '/api/oauth/exchange', {
    method: 'POST',
    body: { ticket },
    timeoutMs: 10_000,
    signal,
  });
  if (!payload || typeof payload !== 'object') {
    throw new CloudApiError('bad_response', '烟火登录响应格式不正确。');
  }
  const record = payload as Record<string, unknown>;
  const token = stringField(record, ['token']);
  if (!token) {
    throw new CloudApiError('bad_response', '烟火登录响应缺少有效凭证。');
  }
  return {
    kind: 'relay',
    relayUrl: normalizeCloudUrl(serverUrl),
    ownerToken: token,
    name: stringField(record, ['name']) || undefined,
  };
}

/**
 * 同源 OAuth 票据自动分发:cloud controld 的 /api/auth-config 带 mode 字段;
 * legacy relayd 只返回 yanhuoOAuth 布尔。前者兑换用户级 cloud session/control
 * token,后者严格保持 Owner Token 直连模式行为。
 */
export async function exchangeOAuthTicketAuto(serverUrl: string, ticket: string, signal?: AbortSignal): Promise<CloudOAuthExchangeOutcome> {
  const baseUrl = normalizeCloudUrl(serverUrl);
  let mode = '';
  try {
    const config = await cloudControlFetch<unknown>(baseUrl, '/api/auth-config', { timeoutMs: 5_000, signal });
    if (config && typeof config === 'object' && typeof (config as { mode?: unknown }).mode === 'string') {
      mode = (config as { mode: string }).mode;
    }
  } catch {
    mode = '';
  }
  if (mode === 'cloud' || mode === 'local') {
    return { kind: 'cloud', account: await exchangeMobileOAuthTicket(baseUrl, ticket, signal) };
  }
  return exchangeLegacyRelayOAuthTicket(baseUrl, ticket, signal);
}

export function startCloudOAuth(serverUrl: string): void {
  const baseUrl = normalizeCloudUrl(serverUrl);
  const sameOrigin = baseUrl === window.location.origin;
  window.location.assign(sameOrigin ? '/auth/yanhuo/start?redirect=/' : `${baseUrl}/auth/yanhuo/start?redirect=/`);
}

/** 显式登出:撤销服务端 session 并让 controld 清掉 HttpOnly WebSocket cookie。 */
export async function signOutCloud(settings: ConnectionSettings): Promise<void> {
  if (!isCloudSettings(settings)) {
    return;
  }
  try {
    await cloudControlFetch<unknown>(settings, '/api/auth/sign-out', {
      method: 'POST',
      token: cloudToken(settings),
      body: {},
      timeoutMs: 5_000,
    });
  } catch {
    // 本地清理必须始终成功;网络失败时 cookie/session 由服务端过期兜底。
  }
}

/* ═══════════════════════════ 用户级云 API ═══════════════════════════ */

export async function fetchMobileMe(settings: ConnectionSettings, signal?: AbortSignal): Promise<CloudMobileMe> {
  const payload = await cloudControlFetch<unknown>(settings, '/api/mobile/me', { token: cloudToken(settings), signal });
  if (!payload || typeof payload !== 'object') {
    throw new CloudApiError('bad_response', '云端用户信息响应格式不正确。');
  }
  const record = payload as Record<string, unknown>;
  const userId = stringField(record, ['userId', 'user_id']);
  const user = parseCloudUser(record.user, userId);
  if (!userId || !user) {
    throw new CloudApiError('bad_response', '云端用户信息响应缺少用户。');
  }
  return {
    user,
    userId,
    organizationId: stringField(record, ['organizationId']),
    authenticated: record.authenticated === true,
    mode: typeof record.mode === 'string' ? record.mode : undefined,
  };
}

function parseMobileHost(value: unknown): CloudMobileHost | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const record = value as Record<string, unknown>;
  const hostId = stringField(record, ['hostId', 'id']);
  const organizationId = stringField(record, ['organizationId']);
  const machineId = stringField(record, ['machineId']);
  if (!hostId || !organizationId || !machineId) {
    return null;
  }
  return {
    hostId,
    organizationId,
    machineId,
    name: stringField(record, ['name']) || machineId,
    online: record.online === true,
    lastSeenAt: numberField(record, ['lastSeenAt']),
    platform: stringField(record, ['platform']) || undefined,
    version: stringField(record, ['version']) || undefined,
    installSource: stringField(record, ['installSource']) || undefined,
    allowCloudWorkspaces: typeof record.allowCloudWorkspaces === 'boolean' ? record.allowCloudWorkspaces : undefined,
    createdAt: numberField(record, ['createdAt']),
    updatedAt: numberField(record, ['updatedAt']),
  };
}

export async function fetchMobileHosts(settings: ConnectionSettings, signal?: AbortSignal): Promise<CloudMobileHost[]> {
  const payload = await cloudControlFetch<unknown>(settings, '/api/mobile/hosts', { token: cloudToken(settings), signal });
  const rows = payload && typeof payload === 'object' ? (payload as { hosts?: unknown }).hosts : undefined;
  if (!Array.isArray(rows)) {
    throw new CloudApiError('bad_response', '云端主机列表响应格式不正确。');
  }
  return rows.map(parseMobileHost).filter((host): host is CloudMobileHost => host !== null);
}

export async function renameMobileHost(settings: ConnectionSettings, hostId: string, name: string): Promise<void> {
  await cloudControlFetch<unknown>(settings, `/api/mobile/hosts/${encodeURIComponent(hostId)}`, {
    method: 'PATCH',
    token: cloudToken(settings),
    body: { name },
  });
}

export async function deleteMobileHost(settings: ConnectionSettings, hostId: string): Promise<void> {
  await cloudControlFetch<unknown>(settings, `/api/mobile/hosts/${encodeURIComponent(hostId)}`, {
    method: 'DELETE',
    token: cloudToken(settings),
  });
}

export async function fetchMobileRelease(settings: ConnectionSettings | string, signal?: AbortSignal): Promise<CloudReleaseInfo> {
  const token = typeof settings === 'string' ? '' : cloudToken(settings);
  const payload = await cloudControlFetch<unknown>(settings, '/api/mobile/release', { token, signal, timeoutMs: 8_000 });
  if (!payload || typeof payload !== 'object') {
    throw new CloudApiError('bad_response', '云端版本信息响应格式不正确。');
  }
  const record = payload as Record<string, unknown>;
  const apkRecord = record.apk && typeof record.apk === 'object' ? (record.apk as Record<string, unknown>) : undefined;
  return {
    webVersion: stringField(record, ['webVersion', 'web_version']),
    apk: apkRecord
      ? {
          versionCode: numberField(apkRecord, ['versionCode', 'version_code']) ?? 0,
          versionName: stringField(apkRecord, ['versionName', 'version_name']),
          minSupportedVersionCode: numberField(apkRecord, ['minSupportedVersionCode', 'min_supported_version_code']),
          mandatory: apkRecord.mandatory === true,
          downloadUrl: stringField(apkRecord, ['downloadUrl', 'download_url']) || undefined,
          sha256: stringField(apkRecord, ['sha256']) || undefined,
          changelog: stringField(apkRecord, ['changelog']) || undefined,
          publishedAt: typeof apkRecord.publishedAt === 'number' || typeof apkRecord.publishedAt === 'string' ? apkRecord.publishedAt : undefined,
        }
      : undefined,
  };
}


export async function publishUserEvent(settings: ConnectionSettings, event: CloudUserEvent, userId?: string): Promise<number> {
  const targetUserId = userId || settings.cloudUserId || '';
  if (!targetUserId) {
    throw new CloudApiError('bad_request', '缺少云端用户 ID，无法发布用户事件。');
  }
  const payload = await cloudControlFetch<{ delivered?: unknown }>(settings, '/v2/users/publish', {
    method: 'POST',
    token: cloudToken(settings),
    body: { userIds: [targetUserId], event },
  });
  return typeof payload.delivered === 'number' ? payload.delivered : 0;
}

/* ═══════════════════════════ 云端登录状态机 ═══════════════════════════ */

export type CloudAuthPhase = 'signed_out' | 'restoring' | 'authenticated' | 'expired' | 'error';

export interface CloudAuthState {
  phase: CloudAuthPhase;
  settings: ConnectionSettings;
  user?: CloudUser;
  error?: string;
}

type CloudAuthListener = (state: CloudAuthState) => void;

const EMPTY_SETTINGS: ConnectionSettings = { relayUrl: '', ownerToken: '' };

/**
 * 小型显式状态机:App/测试都能订阅同一份云端登录态。
 * restoring → authenticated/expired/error;401 一律进入 expired,绝不静默沿用旧凭证。
 */
export class CloudAuthController {
  private stateValue: CloudAuthState;
  private readonly listeners = new Set<CloudAuthListener>();

  constructor(initialSettings: ConnectionSettings = EMPTY_SETTINGS) {
    this.stateValue = {
      phase: isCloudSettings(initialSettings) ? 'restoring' : 'signed_out',
      settings: initialSettings,
    };
  }

  get state(): CloudAuthState {
    return this.stateValue;
  }

  subscribe(listener: CloudAuthListener): () => void {
    this.listeners.add(listener);
    listener(this.stateValue);
    return () => this.listeners.delete(listener);
  }

  private setState(next: CloudAuthState): void {
    this.stateValue = next;
    for (const listener of this.listeners) {
      listener(next);
    }
  }

  async restore(signal?: AbortSignal): Promise<CloudAuthState> {
    const settings = this.stateValue.settings;
    if (!isCloudSettings(settings)) {
      this.setState({ phase: 'signed_out', settings: EMPTY_SETTINGS });
      return this.stateValue;
    }
    this.setState({ ...this.stateValue, phase: 'restoring', error: undefined });
    try {
      const me = await fetchMobileMe(settings, signal);
      this.setState({ phase: 'authenticated', settings, user: me.user });
    } catch (error) {
      if (error instanceof CloudApiError && (error.status === 401 || error.code === 'unauthorized')) {
        this.setState({ phase: 'expired', settings, error: error.message });
      } else {
        this.setState({ phase: 'error', settings, error: error instanceof Error ? error.message : '云端登录状态恢复失败。' });
      }
    }
    return this.stateValue;
  }

  authenticated(settings: ConnectionSettings, user: CloudUser): void {
    this.setState({ phase: 'authenticated', settings, user });
  }

  expire(message = '云端登录已失效，请重新登录。'): void {
    this.setState({ phase: 'expired', settings: this.stateValue.settings, error: message });
  }

  signOut(): void {
    this.setState({ phase: 'signed_out', settings: EMPTY_SETTINGS });
  }
}

/* ═══════════════════════════ /v2/user/events 客户端 ═══════════════════════════ */

export type CloudUserEventsStatus = 'stopped' | 'connecting' | 'running' | 'backoff';

export interface CloudUserEventsCallbacks {
  onEvent?: (event: CloudUserEvent) => void;
  onStatus?: (status: CloudUserEventsStatus) => void;
}

const USER_EVENTS_BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 20_000];

function websocketUrl(baseUrl: string, path: string): string {
  const url = new URL(path, baseUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.toString();
}

function reportPresence(ws: WebSocket): void {
  if (ws.readyState !== WebSocket.OPEN) {
    return;
  }
  const status = typeof document !== 'undefined' && document.visibilityState === 'visible' ? 'active' : 'background';
  try {
    ws.send(JSON.stringify({ type: 'presence', status }));
  } catch {
    // presence 是 best-effort 活性信号,发送失败不中断事件流。
  }
}

/**
 * 用户级实时事件客户端。浏览器 WebSocket 不能附加 Authorization header;
 * controld 明确支持 WS query token,本模块只在 WS URL 中使用,绝不写入 history。
 */
export class CloudUserEventsClient {
  private readonly settings: ConnectionSettings;
  private readonly callbacks: CloudUserEventsCallbacks;
  private ws: WebSocket | null = null;
  private stopped = true;
  private attempts = 0;
  private reconnectTimer: number | undefined;
  private generation = 0;

  constructor(settings: ConnectionSettings, callbacks: CloudUserEventsCallbacks = {}) {
    this.settings = settings;
    this.callbacks = callbacks;
  }

  start(): void {
    if (!this.stopped) {
      return;
    }
    this.stopped = false;
    this.open();
  }

  close(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.generation += 1;
    if (this.reconnectTimer !== undefined) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close();
    } catch {
      // close 幂等。
    }
    this.callbacks.onStatus?.('stopped');
  }

  private open(): void {
    if (this.stopped) {
      return;
    }
    const generation = ++this.generation;
    this.callbacks.onStatus?.(this.attempts === 0 ? 'connecting' : 'backoff');
    const base = cloudBaseUrl(this.settings);
    const url = new URL(websocketUrl(base, '/v2/user/events'));
    // 同源云端部署使用登录时写入的 HttpOnly yh_token cookie;只有显式跨源
    // 调试连接才退回 query token(浏览器 WebSocket 无 Authorization header)。
    if (base !== window.location.origin) {
      url.searchParams.set('token', cloudToken(this.settings));
    }
    let ws: WebSocket;
    try {
      ws = new WebSocket(url.toString());
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    const stale = () => this.stopped || generation !== this.generation || this.ws !== ws;
    ws.onopen = () => {
      if (stale()) return;
      this.attempts = 0;
      this.callbacks.onStatus?.('running');
      reportPresence(ws);
    };
    ws.onmessage = (event) => {
      if (stale() || typeof event.data !== 'string') {
        return;
      }
      if (event.data === 'pong') {
        return;
      }
      try {
        const parsed: unknown = JSON.parse(event.data);
        if (parsed && typeof parsed === 'object' && typeof (parsed as CloudUserEvent).type === 'string') {
          this.callbacks.onEvent?.(parsed as CloudUserEvent);
        }
      } catch {
        // 单帧损坏不代表连接损坏,直接丢弃。
      }
    };
    ws.onclose = () => {
      if (stale()) return;
      this.ws = null;
      this.scheduleReconnect();
    };
    ws.onerror = () => {
      // 让 onclose 统一走退避重连,避免双路径。
    };
  }

  private scheduleReconnect(): void {
    if (this.stopped) {
      return;
    }
    this.attempts += 1;
    const step = USER_EVENTS_BACKOFF_MS[Math.min(this.attempts - 1, USER_EVENTS_BACKOFF_MS.length - 1)];
    const delay = Math.round(step * (0.7 + Math.random() * 0.6));
    this.callbacks.onStatus?.('backoff');
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = undefined;
      this.open();
    }, delay);
  }

  reportActive(): void {
    if (this.ws) {
      reportPresence(this.ws);
    }
  }
}
