import { normalizeRelayUrl } from './api';

/* ═══════════════════════════════════════════════════════════════════════
 * Wave 2:深链/扫码一键绑定解析(SA-13)。
 *
 * 两类入口:
 *   1. URL query 深链:?hostId=..&sessionId=..&approvalId=..(均可缺省)
 *      —— 只读不改 URL;query 不含 token,无需清除;
 *      —— 含空白/控制字符的值视为不安全,按字段丢弃。
 *   2. hash 一键绑定:#connect=<base64url(JSON)>
 *      —— canonical shape:{"v":1,"relayUrl":"https://...","ownerToken":"...","name":"...","hostId":"..."}
 *      —— 兼容别名:{relay, token}(无 v 字段);
 *      —— base64url 可无 padding,容错标准 base64 字符集;
 *      —— token 是敏感凭据:consumeConnectHash 第一件事先剥离整个 hash
 *         (即使 JSON 非法也先剥离),且绝不把 payload/token 写进 URL、
 *         history 或错误消息。
 * ═══════════════════════════════════════════════════════════════════════ */

/** query 深链目标;三个字段均可缺省,非法值按字段丢弃。 */
export interface DeepLinkTarget {
  hostId?: string;
  sessionId?: string;
  approvalId?: string;
}

/** #connect= 一键绑定载荷(校验/规范化后的安全形态)。 */
export interface ConnectPayload {
  /** 规范化后的绝对 http/https URL(无尾 slash、无 userinfo)。 */
  relayUrl: string;
  /** Owner Token(已 trim,非空,无控制字符)。 */
  ownerToken: string;
  /** 可选显示名(已 trim,≤80 字符)。 */
  name?: string;
  /** 可选目标主机 id(无空白/控制字符)。 */
  hostId?: string;
}

/** consume/parse 的统一返回形态:绝不携带原始 hash 或 token 原文。 */
export interface ConnectConsumeResult {
  ok: boolean;
  payload?: ConnectPayload;
  error?: string;
}

const CONNECT_HASH_PREFIX = '#connect=';
/** id/令牌类输入的长度上限,防御异常超长输入。 */
const ID_MAX_LENGTH = 512;
/** base64 载荷长度上限(8KiB,正常绑定载荷仅数百字节)。 */
const ENCODED_MAX_LENGTH = 8192;
/** Profile 显示名长度上限。 */
const NAME_MAX_LENGTH = 80;

/** id 合法性:非空、无空白、无 C0/C1 控制字符、长度有限。 */
function isSafeId(value: string): boolean {
  return value.length <= ID_MAX_LENGTH && /^[^\s\x00-\x1F\x7F-\x9F]+$/.test(value);
}

/** token 合法性:trim 后非空、无控制字符(允许 inner 可打印字符)。 */
function isSafeToken(value: string): boolean {
  return value.length > 0 && value.length <= ID_MAX_LENGTH && !/[\x00-\x1F\x7F-\x9F]/.test(value);
}

/**
 * 解析当前 URL query 的 hostId/sessionId/approvalId(均可缺省)。
 * 只读不改 URL;含空白/控制字符的值按字段丢弃;任何异常都返回空目标。
 * search 参数仅供测试注入,缺省取 window.location.search。
 */
export function readDeepLinkTarget(search?: string): DeepLinkTarget {
  let raw = search;
  if (raw === undefined) {
    try {
      raw = window.location.search;
    } catch {
      return {};
    }
  }
  try {
    const params = new URLSearchParams(raw);
    const target: DeepLinkTarget = {};
    const hostId = params.get('hostId');
    if (hostId && isSafeId(hostId)) {
      target.hostId = hostId;
    }
    const sessionId = params.get('sessionId');
    if (sessionId && isSafeId(sessionId)) {
      target.sessionId = sessionId;
    }
    const approvalId = params.get('approvalId');
    if (approvalId && isSafeId(approvalId)) {
      target.approvalId = approvalId;
    }
    return target;
  } catch {
    return {};
  }
}

/**
 * 若当前 URL hash 携带 #connect= 载荷,立即用 history.replaceState 剥离
 * 整个 hash(保留 path+search 与 history.state),返回是否执行了剥离。
 * 非 connect hash 不动。本函数不读取、不返回载荷内容。
 */
export function stripConnectHash(): boolean {
  try {
    if (!window.location.hash.startsWith(CONNECT_HASH_PREFIX)) {
      return false;
    }
    window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
    return true;
  } catch {
    return false;
  }
}

/**
 * 消费 #connect= 一键绑定 hash:
 *   1. 第一件事先剥离整个 hash —— 即使载荷非法也先剥离,
 *      token 绝不滞留在 URL/history(日志更不会有,本模块无日志);
 *   2. 然后 decode/validate,返回 {ok,payload?,error?};
 *   3. 错误消息只含静态描述,不回显载荷任何片段。
 * 无 connect hash 时返回 {ok:false}(不动 URL,也不报错)。
 */
export function consumeConnectHash(): ConnectConsumeResult {
  let hash: string;
  try {
    hash = window.location.hash;
  } catch {
    return { ok: false };
  }
  if (!hash.startsWith(CONNECT_HASH_PREFIX)) {
    return { ok: false };
  }
  // 先剥离,后解码 —— 安全顺序不可颠倒。
  stripConnectHash();
  const encoded = hash.slice(CONNECT_HASH_PREFIX.length);
  if (!encoded) {
    return { ok: false, error: '连接载荷为空。' };
  }
  return parseConnectPayload(encoded);
}

/**
 * 解析 base64url(JSON) 连接载荷(纯函数,不触碰 URL)。
 * 容错:无 padding 的 base64url、标准 base64 字符集、百分号编码的外衣;
 * 校验:v 缺省或 1;relayUrl 绝对 http/https 且无 userinfo;ownerToken 非空。
 */
export function parseConnectPayload(encoded: string): ConnectConsumeResult {
  if (!encoded || encoded.length > ENCODED_MAX_LENGTH) {
    return { ok: false, error: '连接载荷长度不正确。' };
  }
  // 部分生成器会对 fragment 做百分号编码;解码失败则按原文继续。
  let text = encoded;
  try {
    text = decodeURIComponent(encoded);
  } catch {
    text = encoded;
  }
  // 容错首尾空白(复制粘贴/生成器换行等场景);内部空白仍按非法 base64 拒绝。
  text = text.trim();
  if (!/^[A-Za-z0-9\-_/+]+={0,2}$/.test(text)) {
    return { ok: false, error: '连接载荷不是合法的 base64 编码。' };
  }

  let json: string;
  try {
    // base64url → 标准 base64:字符集归一,剥掉旧 padding 后按长度重补。
    const normalized = text.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
    const binary = window.atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    json = new TextDecoder().decode(bytes);
  } catch {
    return { ok: false, error: '连接载荷 base64 解码失败。' };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return { ok: false, error: '连接载荷不是合法的 JSON。' };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '连接载荷不是 JSON 对象。' };
  }

  const record = raw as Record<string, unknown>;
  if (record.v !== undefined && record.v !== 1) {
    return { ok: false, error: '连接载荷版本不受支持。' };
  }

  // canonical: relayUrl/ownerToken;别名: relay/token。
  const relayInput = typeof record.relayUrl === 'string' ? record.relayUrl : typeof record.relay === 'string' ? record.relay : '';
  let relayUrl: string;
  try {
    relayUrl = normalizeRelayUrl(relayInput);
  } catch (error) {
    // normalizeRelayUrl 的错误消息是静态描述,不回显输入,可安全透传。
    return { ok: false, error: error instanceof Error ? error.message : 'Relay URL 不正确。' };
  }

  const tokenInput = typeof record.ownerToken === 'string' ? record.ownerToken : typeof record.token === 'string' ? record.token : '';
  const ownerToken = tokenInput.trim();
  if (!ownerToken) {
    return { ok: false, error: '连接载荷缺少 Owner Token。' };
  }
  if (!isSafeToken(ownerToken)) {
    return { ok: false, error: '连接载荷中的 Owner Token 含非法字符。' };
  }

  const payload: ConnectPayload = { relayUrl, ownerToken };

  if (typeof record.name === 'string') {
    const name = record.name.trim().slice(0, NAME_MAX_LENGTH);
    if (name) {
      payload.name = name;
    }
  }
  if (typeof record.hostId === 'string' && isSafeId(record.hostId)) {
    payload.hostId = record.hostId;
  }

  return { ok: true, payload };
}
