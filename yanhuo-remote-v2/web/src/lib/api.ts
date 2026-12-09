import type { HostCredentials, HostSummary, PairingCode, RPCResponse, RpcMethod } from './types';

export interface ConnectionSettings {
  relayUrl: string;
  ownerToken: string;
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
  const payload = await request<unknown>(settings.relayUrl, '/api/hosts', {
    method: 'GET',
    token: settings.ownerToken,
  });
  if (!Array.isArray(payload)) {
    throw new ApiError('GET /api/hosts 返回格式不正确：预期为主机数组。');
  }
  return payload as HostSummary[];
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

/**
 * 调用主机 RPC。params 可选:M0 的 host.info/agents.list 不带参数;
 * journal.since、sessions.* 等新方法通过 params 传参(M1 设计 §6.3 准入依赖)。
 */
export async function callHostRpc(
  settings: ConnectionSettings,
  hostId: string,
  method: RpcMethod,
  params?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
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
    timeoutMs: 35_000,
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
    method: 'GET' | 'POST';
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
