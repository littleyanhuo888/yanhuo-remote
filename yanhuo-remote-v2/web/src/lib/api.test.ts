import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  callHostRpc,
  createCommandId,
  deleteHost,
  probeRelay,
  renameHost,
  rpcTimeoutForMethod,
  withCommandId,
  type ConnectionSettings,
} from './api';

const SETTINGS: ConnectionSettings = { relayUrl: 'http://127.0.0.1:4735', ownerToken: 'yh_owner_secret' };

function jsonResponse(body: unknown, init: { status?: number; statusText?: string } = {}): Response {
  const status = init.status ?? 200;
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: init.statusText ?? '',
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  } as Response;
}

function fetchMock(): ReturnType<typeof vi.fn> {
  const mock = vi.fn();
  vi.stubGlobal('fetch', mock);
  return mock;
}

/** 提取 fetch 调用的 url 与 init,便于断言方法与头部。 */
function callArgs(mock: ReturnType<typeof vi.fn>, index = 0): { url: string; init: RequestInit; headers: Headers } {
  const call = mock.mock.calls[index];
  if (!call) {
    throw new Error('fetch 未被调用');
  }
  const [url, init] = call as [string, RequestInit];
  return { url, init, headers: new Headers(init.headers) };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('rpcTimeoutForMethod 分级超时', () => {
  it('subagents.run/read 对齐 Go 的 6m30s', () => {
    expect(rpcTimeoutForMethod('subagents.run')).toBe(390_000);
    expect(rpcTimeoutForMethod('subagents.read')).toBe(390_000);
  });

  it('sessions.spawn/load 对齐 Go 的 90s', () => {
    expect(rpcTimeoutForMethod('sessions.spawn')).toBe(90_000);
    expect(rpcTimeoutForMethod('sessions.load')).toBe(90_000);
  });

  it('其余方法(含 M1.1/M2 移动 RPC)默认 25s', () => {
    expect(rpcTimeoutForMethod('host.info')).toBe(25_000);
    expect(rpcTimeoutForMethod('journal.since')).toBe(25_000);
    expect(rpcTimeoutForMethod('journal.before')).toBe(25_000);
    expect(rpcTimeoutForMethod('fs.list')).toBe(25_000);
    expect(rpcTimeoutForMethod('stats.usage')).toBe(25_000);
    expect(rpcTimeoutForMethod('notify.config.save')).toBe(25_000);
  });
});

describe('commandId 辅助', () => {
  it('createCommandId 生成非空且互异的 id', () => {
    const a = createCommandId();
    const b = createCommandId();
    expect(a).toBeTruthy();
    expect(b).toBeTruthy();
    expect(a).not.toBe(b);
  });

  it('withCommandId 为缺失 commandId 的 params 注入且不修改原对象', () => {
    const params = { sessionId: 's-1' };
    const injected = withCommandId(params);
    expect(typeof injected.commandId).toBe('string');
    expect(injected.commandId.length).toBeGreaterThan(0);
    expect(injected.sessionId).toBe('s-1');
    expect('commandId' in params).toBe(false);
  });

  it('withCommandId 保留调用方已有 commandId(重试语义)', () => {
    const injected = withCommandId({ sessionId: 's-1', commandId: 'retry-fixed-id' });
    expect(injected.commandId).toBe('retry-fixed-id');
  });

  it('withCommandId 支持缺省 params', () => {
    const injected = withCommandId();
    expect(typeof injected.commandId).toBe('string');
  });
});

describe('callHostRpc', () => {
  it('POST 正确 RPC 信封,token 只在 Authorization header 且不进 URL', async () => {
    const mock = fetchMock();
    mock.mockResolvedValueOnce(jsonResponse({ id: 'x', result: { ok: true } }));
    const result = await callHostRpc(SETTINGS, 'host-1', 'host.info');
    expect(result).toEqual({ ok: true });

    const { url, init, headers } = callArgs(mock);
    expect(url).toBe('http://127.0.0.1:4735/api/hosts/host-1/rpc');
    expect(url).not.toContain('yh_owner_secret');
    expect(init.method).toBe('POST');
    expect(headers.get('Authorization')).toBe('Bearer yh_owner_secret');
    const body = JSON.parse(String(init.body)) as { kind: string; method: string; id: string };
    expect(body.kind).toBe('rpc');
    expect(body.method).toBe('host.info');
    expect(body.id).toBeTruthy();
  });

  it('hostId 进行 URL 编码', async () => {
    const mock = fetchMock();
    mock.mockResolvedValueOnce(jsonResponse({ id: 'x', result: 1 }));
    await callHostRpc(SETTINGS, 'host/with space', 'host.info');
    expect(callArgs(mock).url).toContain('/api/hosts/host%2Fwith%20space/rpc');
  });

  it('RPC error 字段转换为中文结构化 ApiError,不泄露 token', async () => {
    const mock = fetchMock();
    mock.mockResolvedValueOnce(jsonResponse({ id: 'x', error: { code: 'session_not_found', message: 'session not found' } }));
    await expect(callHostRpc(SETTINGS, 'host-1', 'sessions.get')).rejects.toThrow('RPC session_not_found');
    await expect(callHostRpc(SETTINGS, 'host-1', 'sessions.get')).rejects.not.toThrow('yh_owner_secret');
  });

  it('默认方法 25s 超时(分级表默认值生效)', async () => {
    const mock = fetchMock();
    // fetch 永不 resolve,由内部 AbortController 超时中止 —— 用可感知 signal 的 mock 模拟。
    mock.mockImplementation((_url: string, init: RequestInit) => {
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')));
      });
    });
    const promise = callHostRpc(SETTINGS, 'host-1', 'host.info');
    const assertion = expect(promise).rejects.toThrow('25 秒');
    await vi.advanceTimersByTimeAsync(25_000);
    await assertion;
  });

  it('sessions.spawn 使用 90s 档(25s 时未超时)', async () => {
    const mock = fetchMock();
    mock.mockImplementation((_url: string, init: RequestInit) => {
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')));
      });
    });
    const promise = callHostRpc(SETTINGS, 'host-1', 'sessions.spawn', { agentId: 'claude' });
    const assertion = expect(promise).rejects.toThrow('90 秒');
    await vi.advanceTimersByTimeAsync(25_000);
    // 25s 时 promise 仍未 settle —— 再推进到 90s 才超时。
    let settled = false;
    void promise.then(() => { settled = true; }, () => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(65_000);
    await assertion;
  });

  it('调用方显式 timeoutMs 覆盖分级默认', async () => {
    const mock = fetchMock();
    mock.mockImplementation((_url: string, init: RequestInit) => {
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError')));
      });
    });
    const promise = callHostRpc(SETTINGS, 'host-1', 'subagents.run', { roleId: 'coder' }, undefined, 3_000);
    const assertion = expect(promise).rejects.toThrow('3 秒');
    await vi.advanceTimersByTimeAsync(3_000);
    await assertion;
  });

  it('HTTP 401 产生中文认证错误且不含 token', async () => {
    const mock = fetchMock();
    mock.mockResolvedValue(jsonResponse({ error: 'invalid owner token' }, { status: 401 }));
    await expect(callHostRpc(SETTINGS, 'h', 'host.info')).rejects.toThrow('HTTP 401');
    try {
      await callHostRpc(SETTINGS, 'h', 'host.info');
      expect.unreachable();
    } catch (error) {
      expect(String(error)).not.toContain('yh_owner_secret');
    }
  });
});

describe('probeRelay', () => {
  it('健康端点返回 ok/version 信息/latency 且不携带 token', async () => {
    const mock = fetchMock();
    mock.mockResolvedValueOnce(jsonResponse({ ok: true, service: 'yanhuo-relayd', proto: 3 }));
    const result = await probeRelay(SETTINGS);
    expect(result.ok).toBe(true);
    expect(result.service).toBe('yanhuo-relayd');
    expect(result.proto).toBe(3);
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);

    const { url, headers } = callArgs(mock);
    expect(url).toBe('http://127.0.0.1:4735/healthz');
    expect(headers.get('Authorization')).toBeNull();
  });

  it('网络错误返回结构化 error 而不抛出', async () => {
    const mock = fetchMock();
    mock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const result = await probeRelay(SETTINGS);
    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();
    expect(result.error).not.toContain('yh_owner_secret');
  });

  it('HTTP 错误返回结构化 error 与 status', async () => {
    const mock = fetchMock();
    mock.mockResolvedValueOnce(jsonResponse('not found', { status: 404 }));
    const result = await probeRelay(SETTINGS);
    expect(result.ok).toBe(false);
    expect(result.status).toBe(404);
  });

  it('ok 字段缺失时判为失败', async () => {
    const mock = fetchMock();
    mock.mockResolvedValueOnce(jsonResponse({ service: 'yanhuo-relayd' }));
    const result = await probeRelay(SETTINGS);
    expect(result.ok).toBe(false);
  });

  it('非法 relayUrl 同样折叠为结构化错误', async () => {
    const result = await probeRelay({ relayUrl: 'not a url at all ::', ownerToken: '' });
    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();
  });
});

describe('renameHost / deleteHost', () => {
  it('renameHost 发 PATCH 且 body 携带 trim 后名称', async () => {
    const mock = fetchMock();
    mock.mockResolvedValueOnce(jsonResponse({ id: 'host-1', name: '新名字', online: true }));
    const result = await renameHost(SETTINGS, 'host-1', '  新名字  ');
    expect(result.name).toBe('新名字');

    const { url, init, headers } = callArgs(mock);
    expect(url).toBe('http://127.0.0.1:4735/api/hosts/host-1');
    expect(init.method).toBe('PATCH');
    expect(headers.get('Authorization')).toBe('Bearer yh_owner_secret');
    expect(JSON.parse(String(init.body))).toEqual({ name: '新名字' });
  });

  it('renameHost 空名称直接拒绝且不发请求', async () => {
    const mock = fetchMock();
    await expect(renameHost(SETTINGS, 'host-1', '   ')).rejects.toThrow('主机名称不能为空');
    expect(mock).not.toHaveBeenCalled();
  });

  it('deleteHost 发 DELETE 并解析幂等结果', async () => {
    const mock = fetchMock();
    mock.mockResolvedValueOnce(jsonResponse({ ok: true, hostId: 'host-1', deleted: true }));
    const result = await deleteHost(SETTINGS, 'host-1');
    expect(result).toEqual({ ok: true, hostId: 'host-1', deleted: true });

    const { url, init, headers } = callArgs(mock);
    expect(url).toBe('http://127.0.0.1:4735/api/hosts/host-1');
    expect(init.method).toBe('DELETE');
    expect(headers.get('Authorization')).toBe('Bearer yh_owner_secret');
  });

  it('deleteHost 重复删除幂等成功 deleted=false', async () => {
    const mock = fetchMock();
    mock.mockResolvedValueOnce(jsonResponse({ ok: true, hostId: 'host-1', deleted: false }));
    const result = await deleteHost(SETTINGS, 'host-1');
    expect(result.deleted).toBe(false);
  });
});
