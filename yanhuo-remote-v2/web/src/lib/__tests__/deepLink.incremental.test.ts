import { beforeEach, describe, expect, it } from 'vitest';
import { consumeConnectHash, parseConnectPayload, readDeepLinkTarget } from '../deepLink';

function encodeStandardBase64(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return window.btoa(binary);
}

function encodeBase64Url(value: unknown): string {
  return encodeStandardBase64(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

beforeEach(() => {
  window.history.replaceState(null, '', '/');
});

describe('deepLink 增量边界 · query 字段级拒绝', () => {
  it('id 长度边界精确:512 字符接受,513 字符仅丢弃该字段', () => {
    const exact = 'x'.repeat(512);
    const over = 'y'.repeat(513);
    expect(readDeepLinkTarget(`?hostId=${exact}&sessionId=s1`)).toEqual({ hostId: exact, sessionId: 's1' });
    expect(readDeepLinkTarget(`?hostId=${over}&sessionId=s1`)).toEqual({ sessionId: 's1' });
  });

  it('Unicode 空白与 C1 控制字符同样按字段拒绝', () => {
    expect(readDeepLinkTarget('?hostId=ab%E3%80%80cd&sessionId=s1')).toEqual({ sessionId: 's1' });
    expect(readDeepLinkTarget('?approvalId=ab%C2%85cd&sessionId=s1')).toEqual({ sessionId: 's1' });
  });
});

describe('deepLink 增量边界 · connect payload 校验', () => {
  it('canonical 字段优先于兼容别名,不会错误采用 alias relay/token', () => {
    const result = parseConnectPayload(
      encodeBase64Url({
        relayUrl: 'https://canonical.example.com',
        relay: 'https://alias.example.com',
        ownerToken: 'token-canonical',
        token: 'token-alias',
      }),
    );
    expect(result.ok).toBe(true);
    expect(result.payload?.relayUrl).toBe('https://canonical.example.com');
    expect(result.payload?.ownerToken).toBe('token-canonical');
  });

  it('token 长度边界精确:512 接受,513 拒绝;C1 控制字符拒绝', () => {
    const exact = parseConnectPayload(encodeBase64Url({ relayUrl: 'https://relay.example.com', ownerToken: 'x'.repeat(512) }));
    expect(exact.ok).toBe(true);
    expect(exact.payload?.ownerToken).toHaveLength(512);

    const over = parseConnectPayload(encodeBase64Url({ relayUrl: 'https://relay.example.com', ownerToken: 'x'.repeat(513) }));
    expect(over.ok).toBe(false);

    const c1 = parseConnectPayload(encodeBase64Url({ relayUrl: 'https://relay.example.com', ownerToken: 'tok\u0085x' }));
    expect(c1.ok).toBe(false);
  });

  it('v 必须是数字 1;非字符串可选字段安全忽略', () => {
    const badVersion = parseConnectPayload(encodeBase64Url({ v: '1', relayUrl: 'https://relay.example.com', ownerToken: 'tok' }));
    expect(badVersion.ok).toBe(false);

    const result = parseConnectPayload(
      encodeBase64Url({ relayUrl: 'https://relay.example.com', ownerToken: 'tok', name: { nested: true }, hostId: 42 }),
    );
    expect(result.ok).toBe(true);
    expect(result.payload?.name).toBeUndefined();
    expect(result.payload?.hostId).toBeUndefined();
  });

  it('encoded 载荷超过 8KiB 在解码前拒绝,错误消息不回显输入', () => {
    const oversized = 'A'.repeat(8193);
    const result = parseConnectPayload(oversized);
    expect(result.ok).toBe(false);
    expect(result.error).toBe('连接载荷长度不正确。');
    expect(result.error).not.toContain(oversized);
  });

  it('畸形百分号编码不会抛出,按原字符串走 base64 校验并静态报错', () => {
    const result = parseConnectPayload('%E0%A4%A');
    expect(result.ok).toBe(false);
    expect(result.error).toBe('连接载荷不是合法的 base64 编码。');
  });
});

describe('deepLink 增量边界 · hash 消费安全细节', () => {
  it('剥离 hash 时保留 history.state、path 与 query', () => {
    const state = { marker: 'keep-me', nested: { n: 1 } };
    const encoded = encodeBase64Url({ relayUrl: 'https://relay.example.com', ownerToken: 'tok-state' });
    // 不能用 location.hash 注入本场景:按 HTML 规范,fragment navigation 会开启无 classic state 的新条目。
    // 这里模拟直接打开深链/ replaceState 后当前条目同时携带 state 与 hash 的情形。
    window.history.replaceState(state, '', `/mobile?hostId=h1#connect=${encoded}`);
    const result = consumeConnectHash();
    expect(result.ok).toBe(true);
    expect(window.location.pathname).toBe('/mobile');
    expect(window.location.search).toBe('?hostId=h1');
    expect(window.location.hash).toBe('');
    expect(window.history.state).toEqual(state);
  });

  it('空 connect 载荷也先剥离 hash,再返回静态错误', () => {
    window.location.hash = '#connect=';
    const result = consumeConnectHash();
    expect(result.ok).toBe(false);
    expect(result.error).toBe('连接载荷为空。');
    expect(window.location.hash).toBe('');
  });
});
