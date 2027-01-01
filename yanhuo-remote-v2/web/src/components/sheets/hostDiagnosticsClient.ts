import { ensureFreshCloudJWT, notifyCloudAuthExpired } from '../../lib/transport/cloud';

/**
 * controld REST 诊断端点(RFC §3.3)的最小客户端。
 *
 * 注意:cloud.ts 的 cloudFetch 目前不是导出 API,而本端点不是 host-service tRPC
 * (不能走 hostTrpc)。这里只复制其认证头核心逻辑:ensureFreshCloudJWT() +
 * Bearer JWT + same-origin credentials。若 cloudFetch 未来导出,lead 应优先去重。
 */

export interface HostDiagnosticsMetrics {
  connectionsTotal: number;
  replacementsTotal: number;
  lastHandshakeStage: string;
  lastConnectedAt: number;
  lastDisconnectAt: number;
  lastDisconnectReason: string;
  rttMs: number;
  rttSamples: number;
  activeStreams: number;
  drainingConnections: number;
  streamOpenFailures: number;
  drainTimeoutsTotal: number;
  drainedReplacedTotal: number;
  connectionsRefusedDrain: number;
}

export interface HostDiagnosticsConnection {
  connId: string;
  instanceId?: string;
  state: string;
  connectedAt: number;
  disconnectedAt?: number;
  disconnectReason?: string;
  replaced?: boolean;
}

export interface HostDiagnosticsGuardOrg {
  state: string;
  pid: number;
  adopted: boolean;
  consecutiveFailures: number;
  failuresInWindow: number;
  givenUp: boolean;
  lastError?: string;
  runningSessions: number;
  awaitingApprovalSessions: number;
  updatedAt: number;
}

export interface HostDiagnosticsGuard {
  paused: boolean;
  pausedUntil?: number;
  pauseReason?: string;
  keepAwakeActive: boolean;
  version?: string;
  org?: HostDiagnosticsGuardOrg;
}

export interface HostDiagnostics {
  hostId: string;
  online: boolean;
  metrics: HostDiagnosticsMetrics;
  recentConnections: HostDiagnosticsConnection[];
  activeStreams: number;
  guard?: HostDiagnosticsGuard;
}

export type HostDiagnosticsFetcher = (hostId: string) => Promise<HostDiagnostics>;

export class HostDiagnosticsFetchError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'HostDiagnosticsFetchError';
    this.status = status;
  }
}

function numberValue(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function parseMetrics(value: unknown): HostDiagnosticsMetrics {
  const record = asRecord(value);
  return {
    connectionsTotal: numberValue(record.connectionsTotal),
    replacementsTotal: numberValue(record.replacementsTotal),
    lastHandshakeStage: stringValue(record.lastHandshakeStage),
    lastConnectedAt: numberValue(record.lastConnectedAt),
    lastDisconnectAt: numberValue(record.lastDisconnectAt),
    lastDisconnectReason: stringValue(record.lastDisconnectReason),
    rttMs: numberValue(record.rttMs),
    rttSamples: numberValue(record.rttSamples),
    activeStreams: numberValue(record.activeStreams),
    drainingConnections: numberValue(record.drainingConnections),
    streamOpenFailures: numberValue(record.streamOpenFailures),
    drainTimeoutsTotal: numberValue(record.drainTimeoutsTotal),
    drainedReplacedTotal: numberValue(record.drainedReplacedTotal),
    connectionsRefusedDrain: numberValue(record.connectionsRefusedDrain),
  };
}

function parseConnection(value: unknown): HostDiagnosticsConnection | null {
  const record = asRecord(value);
  if (typeof record.connId !== 'string' || !record.connId) {
    return null;
  }
  return {
    connId: record.connId,
    instanceId: optionalString(record.instanceId),
    state: stringValue(record.state),
    connectedAt: numberValue(record.connectedAt),
    disconnectedAt: numberValue(record.disconnectedAt) || undefined,
    disconnectReason: optionalString(record.disconnectReason),
    replaced: record.replaced === true,
  };
}

function parseGuard(value: unknown): HostDiagnosticsGuard | undefined {
  const record = asRecord(value);
  if (Object.keys(record).length === 0) {
    return undefined;
  }
  const orgRecord = asRecord(record.org);
  const org = Object.keys(orgRecord).length > 0
    ? {
        state: stringValue(orgRecord.state),
        pid: numberValue(orgRecord.pid),
        adopted: orgRecord.adopted === true,
        consecutiveFailures: numberValue(orgRecord.consecutiveFailures),
        failuresInWindow: numberValue(orgRecord.failuresInWindow),
        givenUp: orgRecord.givenUp === true,
        lastError: optionalString(orgRecord.lastError),
        runningSessions: numberValue(orgRecord.runningSessions),
        awaitingApprovalSessions: numberValue(orgRecord.awaitingApprovalSessions),
        updatedAt: numberValue(orgRecord.updatedAt),
      }
    : undefined;
  return {
    paused: record.paused === true,
    pausedUntil: numberValue(record.pausedUntil) || undefined,
    pauseReason: optionalString(record.pauseReason),
    keepAwakeActive: record.keepAwakeActive === true,
    version: optionalString(record.version),
    ...(org ? { org } : {}),
  };
}

export function parseHostDiagnostics(payload: unknown): HostDiagnostics {
  const record = asRecord(payload);
  if (typeof record.hostId !== 'string' || !record.hostId) {
    throw new HostDiagnosticsFetchError('诊断响应格式不正确:缺少 hostId。');
  }
  const guard = parseGuard(record.guard);
  return {
    hostId: record.hostId,
    online: record.online === true,
    metrics: parseMetrics(record.metrics),
    recentConnections: Array.isArray(record.recentConnections)
      ? record.recentConnections.map(parseConnection).filter((entry): entry is HostDiagnosticsConnection => entry !== null)
      : [],
    activeStreams: numberValue(record.activeStreams),
    ...(guard ? { guard } : {}),
  };
}

async function responseError(response: Response): Promise<HostDiagnosticsFetchError> {
  const text = await response.text().catch(() => '');
  let message = `诊断请求失败(HTTP ${response.status})。`;
  try {
    const parsed = text ? JSON.parse(text) as { error?: unknown; message?: unknown } : null;
    const detail = typeof parsed?.error === 'string' ? parsed.error : typeof parsed?.message === 'string' ? parsed.message : '';
    if (detail) {
      message = response.status === 404
        ? '诊断端点不可用,或当前账号没有这台主机的访问权限。'
        : `诊断请求失败:${detail}`;
    }
  } catch {
    if (response.status === 404) {
      message = '诊断端点不可用,或当前账号没有这台主机的访问权限。';
    }
  }
  return new HostDiagnosticsFetchError(message, response.status);
}

/** 默认 fetcher;测试与上层集成可替换,Sheet 本身保持 props-driven。 */
export async function fetchHostDiagnostics(hostId: string): Promise<HostDiagnostics> {
  const session = await ensureFreshCloudJWT();
  const headers = new Headers();
  if (session) {
    headers.set('Authorization', `Bearer ${session.jwt}`);
  }
  const response = await fetch(`/api/mobile/hosts/${encodeURIComponent(hostId)}/diagnostics`, {
    method: 'GET',
    headers,
    credentials: 'same-origin',
    cache: 'no-store',
  });
  if (response.status === 401) {
    const reason = '登录已过期,请重新登录。';
    notifyCloudAuthExpired(reason);
    throw new HostDiagnosticsFetchError(reason, 401);
  }
  if (!response.ok) {
    throw await responseError(response);
  }
  const payload = await response.json().catch(() => null) as unknown;
  return parseHostDiagnostics(payload);
}

/** 404/501 表示重试也不会凭空出现能力;Sheet 用它停止自动轮询。 */
export function isDiagnosticsEndpointGone(error: unknown): boolean {
  return error instanceof HostDiagnosticsFetchError && (error.status === 404 || error.status === 501);
}
