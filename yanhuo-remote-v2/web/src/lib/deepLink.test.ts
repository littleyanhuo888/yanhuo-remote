import { beforeEach, describe, expect, it } from 'vitest';
import { consumeConnectHash, parseConnectPayload, readDeepLinkTarget, stripConnectHash } from './deepLink';

/** UTF-8 安全的标准 base64 编码(无 @types/node 依赖,走浏览器原语)。 */
function encodeStandardBase64(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return window.btoa(binary);
}

/** base64url(无 padding)编码 JSON,模拟扫码/深链生成器。 */
function encodeBase64Url(value: unknown): string {
  return encodeStandardBase64(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const CANONICAL = {
  v: 1,
  relayUrl: 'https://relay.example.com/',
  ownerToken: 'tok-secret-123',
  name: '  书房主机  ',
  hostId: 'host-1',
};

beforeEach(() => {
  window.history.replaceState(null, '', '/');
});

describe('readDeepLinkTarget', () => {
  it('解析 hostId/sessionId/approvalId,可缺省', () => {
    expect(readDeepLinkTarget('?hostId=h1&sessionId=s1&approvalId=a1')).toEqual({ hostId: 'h1', sessionId: 's1', approvalId: 'a1' });
    expect(readDeepLinkTarget('?hostId=h1')).toEqual({ hostId: 'h1' });
    expect(readDeepLinkTarget('?sessionId=s1&approvalId=a1')).toEqual({ sessionId: 's1', approvalId: 'a1' });
    expect(readDeepLinkTarget('')).toEqual({});
    expect(readDeepLinkTarget('?other=x')).toEqual({});
  });

  it('含空白/控制字符的值按字段丢弃', () => {
    // %01 = 控制字符,%20 = 空格,%7F = DEL
    expect(readDeepLinkTarget('?hostId=ab%01cd&sessionId=s1')).toEqual({ sessionId: 's1' });
    expect(readDeepLinkTarget('?hostId=ab%20cd')).toEqual({});
    expect(readDeepLinkTarget('?approvalId=%7Fx')).toEqual({});
  });

  it('只读不改 URL', () => {
    window.history.replaceState(null, '', '/?hostId=h1');
    const before = window.location.href;
    expect(readDeepLinkTarget()).toEqual({ hostId: 'h1' });
    expect(window.location.href).toBe(before);
  });
});

describe('parseConnectPayload(纯函数)', () => {
  it('canonical base64url 无 padding 往返', () => {
    const result = parseConnectPayload(encodeBase64Url(CANONICAL));
    expect(result.ok).toBe(true);
    expect(result.payload?.relayUrl).toBe('https://relay.example.com');
    expect(result.payload?.ownerToken).toBe('tok-secret-123');
    expect(result.payload?.name).toBe('书房主机');
    expect(result.payload?.hostId).toBe('host-1');
  });

  it('容错标准 base64(带 padding、+/ 字符集)', () => {
    const result = parseConnectPayload(encodeStandardBase64(CANONICAL));
    expect(result.ok).toBe(true);
    expect(result.payload?.ownerToken).toBe('tok-secret-123');
  });

  it('兼容别名 {relay, token}', () => {
    const result = parseConnectPayload(encodeBase64Url({ relay: 'https://relay.example.com', token: 'tok-alias' }));
    expect(result.ok).toBe(true);
    expect(result.payload?.relayUrl).toBe('https://relay.example.com');
    expect(result.payload?.ownerToken).toBe('tok-alias');
    expect(result.payload?.name).toBeUndefined();
    expect(result.payload?.hostId).toBeUndefined();
  });

  it('拒绝:userinfo / 非 http(s) / 空 token / 缺 token / v≠1 / 非 JSON / 非法 base64', () => {
    const bad = [
      { v: 1, relayUrl: 'https://user:pw@relay.example.com', ownerToken: 'tok' },
      { v: 1, relayUrl: 'ftp://relay.example.com', ownerToken: 'tok' },
      { v: 1, relayUrl: 'https://relay.example.com', ownerToken: '   ' },
      { v: 1, relayUrl: 'https://relay.example.com' },
      { v: 2, relayUrl: 'https://relay.example.com', ownerToken: 'tok' },
    ];
    for (const item of bad) {
      expect(parseConnectPayload(encodeBase64Url(item)).ok).toBe(false);
    }
    expect(parseConnectPayload(encodeBase64Url('not-an-object')).ok).toBe(false);
    expect(parseConnectPayload('!!!not-base64!!!').ok).toBe(false);
    expect(parseConnectPayload('').ok).toBe(false);
  });

  it('拒绝含控制字符的 token（控制字符经 JSON 往返仍在）', () => {
    const result = parseConnectPayload(encodeBase64Url({ v: 1, relayUrl: 'https://relay.example.com', ownerToken: 'tok\u0001x' }));
    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();
  });

  it('hostId 非法时丢弃但 payload 仍可用;name 截断到 80 字符', () => {
    const result = parseConnectPayload(
      encodeBase64Url({ relayUrl: 'https://relay.example.com', ownerToken: 'tok', hostId: 'bad id', name: 'x'.repeat(120) }),
    );
    expect(result.ok).toBe(true);
    expect(result.payload?.hostId).toBeUndefined();
    expect(result.payload?.name).toHaveLength(80);
  });

  it('错误消息绝不回显 token', () => {
    const secret = 'tok-super-secret-999';
    const result = parseConnectPayload(encodeBase64Url({ relayUrl: 'https://user:pw@relay.example.com', ownerToken: secret }));
    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();
    expect(result.error).not.toContain(secret);
  });
});

describe('consumeConnectHash', () => {
  it('第一件事剥离 hash,再返回解析结果', () => {
    const secret = 'tok-consume-secret';
    window.location.hash = `#connect=${encodeBase64Url({ ...CANONICAL, ownerToken: secret })}`;
    const result = consumeConnectHash();
    expect(result.ok).toBe(true);
    expect(result.payload?.ownerToken).toBe(secret);
    expect(result.payload?.relayUrl).toBe('https://relay.example.com');
    // hash 已被剥离,token 不滞留 URL/history
    expect(window.location.hash).toBe('');
    expect(window.location.href).not.toContain(secret);
    expect(window.location.href).not.toContain('connect=');
  });

  it('载荷非法也先剥离 hash,再报错', () => {
    window.location.hash = '#connect=!!!broken!!!';
    const result = consumeConnectHash();
    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();
    expect(window.location.hash).toBe('');
  });

  it('非法 JSON(可 base64 解码但非对象)同样先剥离', () => {
    window.location.hash = `#connect=${encodeBase64Url('plain-string')}`;
    const result = consumeConnectHash();
    expect(result.ok).toBe(false);
    expect(window.location.hash).toBe('');
  });

  it('无 connect hash 时不动 URL、不报错', () => {
    window.location.hash = '#other-fragment';
    const result = consumeConnectHash();
    expect(result.ok).toBe(false);
    expect(result.error).toBeUndefined();
    expect(window.location.hash).toBe('#other-fragment');
  });

  it('剥离后二次调用幂等返回 ok:false', () => {
    window.location.hash = `#connect=${encodeBase64Url(CANONICAL)}`;
    expect(consumeConnectHash().ok).toBe(true);
    const again = consumeConnectHash();
    expect(again.ok).toBe(false);
    expect(again.error).toBeUndefined();
  });

  it('stripConnectHash 只剥 connect hash', () => {
    window.location.hash = '#other';
    expect(stripConnectHash()).toBe(false);
    expect(window.location.hash).toBe('#other');
    window.location.hash = `#connect=${encodeBase64Url(CANONICAL)}`;
    expect(stripConnectHash()).toBe(true);
    expect(window.location.hash).toBe('');
  });

  it('剥离 hash 时保留 path+query(深链 query 目标不受影响)', () => {
    window.history.replaceState(null, '', '/?hostId=h1&sessionId=s1');
    window.location.hash = `#connect=${encodeBase64Url(CANONICAL)}`;
    const result = consumeConnectHash();
    expect(result.ok).toBe(true);
    expect(window.location.hash).toBe('');
    expect(window.location.search).toBe('?hostId=h1&sessionId=s1');
    expect(readDeepLinkTarget()).toEqual({ hostId: 'h1', sessionId: 's1' });
  });

  it('容错百分号编码的标准 base64 载荷(生成器 encodeURIComponent 场景)', () => {
    const percentEncoded = encodeURIComponent(encodeStandardBase64(CANONICAL));
    window.location.hash = `#connect=${percentEncoded}`;
    const result = consumeConnectHash();
    expect(result.ok).toBe(true);
    expect(result.payload?.ownerToken).toBe('tok-secret-123');
    expect(result.payload?.relayUrl).toBe('https://relay.example.com');
  });
});
