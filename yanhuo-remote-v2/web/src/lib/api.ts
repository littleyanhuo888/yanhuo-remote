import type { HostCredentials, HostSummary, PairingCode, RPCResponse, RpcMethod } from './types';
import { callCloudHostRpc, deleteCloudHost, listCloudHosts, renameCloudHost } from './cloudChatTransport';

export type ConnectionAuthMode = 'relay' | 'cloud';

/**
 * 连接设置。relay 模式沿用 relayUrl+ownerToken;cloud 模式把云端控制面
 * 地址放在 relayUrl(同为连接根 URL),云端凭证/身份单独存放,避免把
 * Control JWT 错当成桌面 relay Owner Token 使用。
 */
export interface ConnectionSettings {
  relayUrl: string;
  ownerToken: string;
  authMode?: ConnectionAuthMode;
  cloudSessionToken?: string;
  cloudControlToken?: string;
  cloudUserId?: string;
  cloudUserName?: string;
  cloudOrganizationId?: string;
  cloudOrganizationIds?: string[];
  cloudExpiresAt?: number;
}

export class ApiError extends Error {
  readonly status?: number;
  readonly url?: string;

  constructor(message: string, status?: number, url?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.url = url;
  }
}

/* ═══════════════════════════════════════════════════════════════════════
 * 分方法 RPC 超时(对齐 Go internal/protocol/types.go 的 RPCTimeoutForMethod):
 *   subagents.run/read → 6m30s(子代理引擎自身封顶 5 分钟,隧道不得提前切断)
 *   sessions.spawn/load → 90s(ACP 进程启动 + 握手 + resume 回落)
 *   其余全部默认 25s —— M1.1/M2 新增移动 RPC(journal.before/fs.list/stats.usage
 *   等)均为轻量读写,落在默认档。
 * relayd 自身在方法预算之外还多等 15s 才判定往返超时,因此客户端按方法预算
 * 切断时,服务端错误多半已在路上;超时错误文案两侧一致,均为中文结构化错误。
 * ═══════════════════════════════════════════════════════════════════════ */

export const RPC_TIMEOUT_SUBAGENTS_MS = 6 * 60_000 + 30_000;
export const RPC_TIMEOUT_SPAWN_LOAD_MS = 90_000;
export const RPC_TIMEOUT_DEFAULT_MS = 25_000;

/** 按 RPC 方法分级超时(毫秒);调用方仍可显式覆盖。 */
export function rpcTimeoutForMethod(method: RpcMethod | string): number {
  switch (method) {
    case 'subagents.run':
    case 'subagents.read':
      return RPC_TIMEOUT_SUBAGENTS_MS;
    case 'sessions.spawn':
    case 'sessions.load':
      return RPC_TIMEOUT_SPAWN_LOAD_MS;
    default:
      return RPC_TIMEOUT_DEFAULT_MS;
  }
}

export function normalizeRelayUrl(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error('请输入 Relay URL，例如 http://127.0.0.1:4735。');
  }

  const withScheme = /^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(trimmed) ? trimmed : `http://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new Error('Relay URL 格式不正确。示例：http://127.0.0.1:4735 或 https://relay.example.com。');
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Relay URL 只支持 http:// 或 https://。');
  }
  if (url.username || url.password) {
    throw new Error('Relay URL 不应包含用户名或密码。');
  }
  if (url.search || url.hash) {
    throw new Error('Relay URL 不应包含查询参数或 # 片段。');
  }

  const path = url.pathname.replace(/\/+$/, '');
  return `${url.origin}${path}`;
}

export function defaultRelayUrl(): string {
  if (typeof window === 'undefined') {
    return 'http://127.0.0.1:4735';
  }
  return window.location.origin;
}

export async function listHosts(settings: ConnectionSettings): Promise<HostSummary[]> {
  if (settings.authMode === 'cloud') {
    return listCloudHosts(settings);
  }
  const payload = await request<unknown>(settings.relayUrl, '/api/hosts', {
    method: 'GET',
    token: settings.ownerToken,
  });
  if (!Array.isArray(payload)) {
    throw new ApiError('GET /api/hosts 返回格式不正确：预期为主机数组。');
  }
  return payload as HostSummary[];
}

/**
 * PATCH /api/hosts/{id}:重命名主机。name 服务端校验(非空、≤80 rune、无控制字符);
 * 这里仅做非空预检以尽早给出中文反馈。token 只走 Authorization header。
 */
export async function renameHost(settings: ConnectionSettings, hostId: string, name: string): Promise<HostSummary> {
  const trimmed = name.trim();
  if (settings.authMode === 'cloud') {
    return renameCloudHost(settings, hostId, trimmed);
  }
  if (!trimmed) {
    throw new ApiError('主机名称不能为空。');
  }
  const payload = await request<unknown>(settings.relayUrl, `/api/hosts/${encodeURIComponent(hostId)}`, {
    method: 'PATCH',
    token: settings.ownerToken,
    body: { name: trimmed },
  });
  if (!payload || typeof payload !== 'object' || typeof (payload as HostSummary).id !== 'string') {
    throw new ApiError('PATCH /api/hosts/{id} 返回格式不正确。');
  }
  return payload as HostSummary;
}

export interface DeleteHostResult {
  ok: boolean;
  hostId: string;
  /** true 表示本次请求真正移除了主机;重复删除幂等成功且 deleted=false。 */
  deleted: boolean;
}

/** DELETE /api/hosts/{id}:解除配对并断开隧道;重复删除幂等成功。 */
export async function deleteHost(settings: ConnectionSettings, hostId: string): Promise<DeleteHostResult> {
  if (settings.authMode === 'cloud') {
    return deleteCloudHost(settings, hostId);
  }
  const payload = await request<unknown>(settings.relayUrl, `/api/hosts/${encodeURIComponent(hostId)}`, {
    method: 'DELETE',
    token: settings.ownerToken,
  });
  if (!payload || typeof payload !== 'object' || typeof (payload as DeleteHostResult).ok !== 'boolean') {
    throw new ApiError('DELETE /api/hosts/{id} 返回格式不正确。');
  }
  return payload as DeleteHostResult;
}

/** probeRelay 的结构化结果;探测永不抛异常,网络/HTTP 错误折叠进 error 字段。 */
export interface RelayProbeResult {
  ok: boolean;
  latencyMs: number;
  /** 服务端自报服务名(当前为 "yanhuo-relayd")。 */
  service?: string;
  /** 服务端自报协议版本号(healthz 的 proto 字段)。 */
  proto?: number;
  /** 服务端自报版本字符串(未来 healthz 增加 version 字段时透传)。 */
  version?: string;
  /** ok=false 时的 HTTP 状态码(网络层失败时缺省)。 */
  status?: number;
  /** ok=false 时的中文结构化错误,绝不包含 token。 */
  error?: string;
}

export const PROBE_RELAY_TIMEOUT_MS = 5_000;

/**
 * GET /healthz 活性探测:短超时、不携带 token(该端点本就不需要认证,
 * 少一处凭据暴露面)。用于连接前自检与断线恢复探测;永不抛异常。
 */
export async function probeRelay(settings: ConnectionSettings, timeoutMs: number = PROBE_RELAY_TIMEOUT_MS): Promise<RelayProbeResult> {
  const startedAt = Date.now();
  try {
    const payload = await request<unknown>(settings.relayUrl, '/healthz', {
      method: 'GET',
      timeoutMs,
    });
    const latencyMs = Date.now() - startedAt;
    if (!payload || typeof payload !== 'object') {
      return { ok: false, latencyMs, error: 'GET /healthz 返回格式不正确：预期为 JSON 对象。' };
    }
    const body = payload as { ok?: unknown; service?: unknown; proto?: unknown; version?: unknown };
    if (body.ok !== true) {
      return { ok: false, latencyMs, error: 'GET /healthz 返回 ok=false 或缺失。' };
    }
    return {
      ok: true,
      latencyMs,
      service: typeof body.service === 'string' ? body.service : undefined,
      proto: typeof body.proto === 'number' ? body.proto : undefined,
      version: typeof body.version === 'string' ? body.version : undefined,
    };
  } catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      status: error instanceof ApiError ? error.status : undefined,
      error: toErrorMessage(error),
    };
  }
}

export async function createPairingCode(settings: ConnectionSettings): Promise<PairingCode> {
  const payload = await request<unknown>(settings.relayUrl, '/api/pairing-codes', {
    method: 'POST',
    token: settings.ownerToken,
  });
  if (!payload || typeof payload !== 'object' || typeof (payload as PairingCode).code !== 'string') {
    throw new ApiError('POST /api/pairing-codes 返回格式不正确。');
  }
  return payload as PairingCode;
}

export async function pairHost(relayUrl: string, code: string, name: string): Promise<HostCredentials> {
  const payload = await request<unknown>(relayUrl, '/api/pair', {
    method: 'POST',
    body: { code: code.trim(), name: name.trim() },
  });
  if (
    !payload ||
    typeof payload !== 'object' ||
    typeof (payload as HostCredentials).hostId !== 'string' ||
    typeof (payload as HostCredentials).deviceToken !== 'string'
  ) {
    throw new ApiError('POST /api/pair 返回格式不正确。');
  }
  return payload as HostCredentials;
}

/* ═══════════════════════════════════════════════════════════════════════
 * 幂等写 commandId 辅助(M1.1 CommandMeta 契约):
 * 每次新用户操作生成一个 UUID;网络结果不确定时用同一 commandId 重试,
 * hostd 按 method+session 去重。crypto.randomUUID 缺失时(旧 WebView/非安全
 * 上下文)回落时间戳+随机数形态 —— 仅为不透明去重键,无安全语义。
 * ═══════════════════════════════════════════════════════════════════════ */

export function createCommandId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID();
  }
  return `cmd-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

/**
 * 为写类 RPC params 注入 commandId:已存在(调用方显式传入,通常为重试)时原样保留,
 * 否则生成新 UUID。不修改入参对象,返回浅拷贝;params 缺省时返回仅含 commandId 的对象。
 * 现有 sendPrompt/cancelTurn/respondApproval 等调用点已显式传 commandId,行为不变。
 */
export function withCommandId<T extends Record<string, unknown>>(params?: T): T & { commandId: string } {
  const base = params ?? ({} as T);
  const existing = (base as Record<string, unknown>).commandId;
  if (typeof existing === 'string' && existing) {
    return base as T & { commandId: string };
  }
  return { ...base, commandId: createCommandId() };
}

/**
 * 调用主机 RPC。params 可选:M0 的 host.info/agents.list 不带参数;
 * journal.since、sessions.* 等新方法通过 params 传参(M1 设计 §6.3 准入依赖)。
 * timeoutMs 缺省按方法分级(见 rpcTimeoutForMethod);调用方可显式覆盖。
 */
export async function callHostRpc(
  settings: ConnectionSettings,
  hostId: string,
  method: RpcMethod,
  params?: Record<string, unknown>,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<unknown> {
  if (settings.authMode === 'cloud') {
    return callCloudHostRpc(settings, hostId, method, params, signal);
  }
  const requestId = createRequestId();
  const payload = await request<unknown>(settings.relayUrl, `/api/hosts/${encodeURIComponent(hostId)}/rpc`, {
    method: 'POST',
    token: settings.ownerToken,
    body: {
      id: requestId,
      kind: 'rpc',
      method,
      ...(params === undefined ? {} : { params }),
    },
    timeoutMs: timeoutMs ?? rpcTimeoutForMethod(method),
    signal,
  });

  if (!payload || typeof payload !== 'object') {
    throw new ApiError('RPC 响应不是有效的 JSON 对象。');
  }
  const response = payload as RPCResponse;
  if (response.error) {
    throw new ApiError(`RPC ${response.error.code}：${response.error.message}`);
  }
  if (response.result === undefined) {
    throw new ApiError('RPC 响应缺少 result 字段。');
  }
  return response.result;
}

export function toErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return String(error);
}

async function request<T>(
  relayUrl: string,
  path: string,
  options: {
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
    token?: string;
    body?: unknown;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<T> {
  const baseUrl = normalizeRelayUrl(relayUrl);
  const url = `${baseUrl}${path}`;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), timeoutMs);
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

  try {
    const response = await fetch(url, {
      method: options.method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: controller.signal,
    });
    const payload = await readPayload(response);
    if (!response.ok) {
      throw new ApiError(describeHttpError(response, payload), response.status, url);
    }
    return payload as T;
  } catch (error) {
    if (error instanceof ApiError) {
      throw error;
    }
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new ApiError(`请求超时（${Math.round(timeoutMs / 1000)} 秒）。请确认 Relay 服务在线且网络可访问。`, undefined, url);
    }
    if (error instanceof TypeError) {
      throw new ApiError(
        `无法连接 Relay。请检查 URL、服务状态和网络；如果页面与 Relay 不同源，还要确认 CORS 或使用 Vite 代理/同域部署。浏览器错误：${error.message}`,
        undefined,
        url,
      );
    }
    throw error;
  } finally {
    window.clearTimeout(timeout);
  }
}

async function readPayload(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text.trim()) {
    return undefined;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function describeHttpError(response: Response, payload: unknown): string {
  const detail = extractErrorDetail(payload);
  const statusText = response.statusText || '请求失败';
  if (response.status === 401) {
    return `HTTP 401：认证失败，Owner Token 不正确或已失效。${detail ? `服务端：${detail}` : ''}`;
  }
  if (response.status === 403) {
    return `HTTP 403：${detail ?? '没有权限执行该操作。'}`;
  }
  if (response.status === 404) {
    return `HTTP 404：${detail ?? '接口不存在，请确认 Relay 版本。'}`;
  }
  if (response.status === 502) {
    return `HTTP 502：${detail ?? 'Relay 无法联系目标主机。'}`;
  }
  return `HTTP ${response.status}：${detail ?? statusText}`;
}

function extractErrorDetail(payload: unknown): string | undefined {
  if (typeof payload === 'string') {
    const trimmed = payload.trim();
    return trimmed ? trimmed.slice(0, 240) : undefined;
  }
  if (!payload || typeof payload !== 'object') {
    return undefined;
  }
  const error = (payload as { error?: unknown }).error;
  return typeof error === 'string' && error.trim() ? error.trim() : undefined;
}

function createRequestId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return `web-${crypto.randomUUID()}`;
  }
  return `web-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}
