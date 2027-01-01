// controld 客户端:auth(email sign-up/sign-in/JWT)、relay tRPC(chat-v3 plain /
// 实证(2026-12-31 proof-cross-stack2 全链路 200):
//  - sign-up 不返 token,必须 sign-in 拿 opaque session token(32 字符)
//  - /api/auth/token 以 session bearer 换 RS256 JWT(765 字符,eyJ 开头)
//  - relay /hosts/ 面【只】接受 RS256 JWT(verifyControlJWT 硬要求);
//    direct API 两种 token 都接受 → 跨栈场景应 signUp 后 ensureJwt()+useBearer(jwt)
//  - hostId = orgId:machineId;machineId 从 host 日志 registered as host 提取
// host superjson)、ws-ticket、REST 辅助。零依赖,node fetch。
// 线协议权威来源:web/src/lib/transport/cloud.ts(Wave 3 实现,R3 审查通过)。

export class ControlClient {
  constructor(baseUrl) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.jwt = null;
    this.user = null;
  }

  async api(path, { method = 'GET', body, headers = {}, auth = true } = {}) {
    const finalHeaders = { ...headers };
    if (body !== undefined) finalHeaders['content-type'] = 'application/json';
    if (auth && this.jwt && !finalHeaders.authorization && !finalHeaders.Authorization) finalHeaders['authorization'] = `Bearer ${this.jwt}`;
    const response = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: finalHeaders,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: response.status, ok: response.ok, json, text };
  }

  /**
   * 邮箱注册并登录。实证(2026-12-31 probe):sign-up 响应只有 user 无 token,
   * 必须随后 sign-in 拿 session token。signUp 自动串联两步。
   */
  async signUp(email, password, name = 'e2e-user') {
    const res = await this.api('/api/auth/sign-up/email', {
      method: 'POST',
      body: { email, password, name },
      auth: false,
    });
    if (!res.ok) throw new Error(`sign-up failed (${res.status}): ${res.text.slice(0, 200)}`);
    const user = res.json?.user ?? null;
    await this.signIn(email, password);
    if (user && !this.user) this.user = user;
    return res.json;
  }

  async signIn(email, password) {
    const res = await this.api('/api/auth/sign-in/email', {
      method: 'POST',
      body: { email, password },
      auth: false,
    });
    if (!res.ok) throw new Error(`sign-in failed (${res.status}): ${res.text.slice(0, 200)}`);
    this.#captureSession(res.json);
    return res.json;
  }

  #captureSession(payload) {
    const token = payload?.token ?? payload?.jwt ?? payload?.session?.token ?? null;
    if (token) this.jwt = token;
    if (payload?.user) this.user = payload.user;
  }

  /**
   * 获取 RS256 JWT(隧道 /v2/control 与部分面用)。
   * 实证:this.jwt 是 sign-in 的 opaque session token(bearer 可用于 REST/tRPC);
   * /api/auth/token 以 session bearer 交换真正的 RS256 JWT。
   */
  async ensureJwt() {
    const res = await this.api('/api/auth/token', { method: 'POST' });
    if (!res.ok) throw new Error(`token exchange failed (${res.status}): ${res.text.slice(0, 160)}`);
    const token = res.json?.token ?? res.json?.jwt;
    if (!token) throw new Error('token endpoint returned no token');
    return token;
  }

  /** 当前用户的组织列表(实证:sign-up 自动创建 "X's Team")— 返回数组。 */
  async organizations() {
    const res = await this.api('/api/auth/organization/list');
    if (!res.ok) throw new Error(`org list failed (${res.status}): ${res.text.slice(0, 160)}`);
    return Array.isArray(res.json) ? res.json : [];
  }

  /** 首个 org 的 id(测试便捷)。 */
  async firstOrgId() {
    const orgs = await this.organizations();
    if (!orgs[0]?.id) throw new Error('no organization found for user');
    return orgs[0].id;
  }

  /** 显式切换默认 bearer(relay 面需要 RS256 JWT 时用)。 */
  useBearer(token) {
    this.jwt = token;
  }

  async wsTicket() {
    const res = await this.api('/api/auth/ws-ticket', { method: 'POST' });
    if (!res.ok || typeof res.json?.ticket !== 'string') {
      throw new Error(`ws-ticket failed (${res.status}): ${res.text.slice(0, 160)}`);
    }
    return res.json.ticket;
  }

  /**
   * relay tRPC 调用(host 经 controld 透传)。
   * prefix '/chat-v3' → plain JSON;'' → superjson。query=GET / mutation=POST。
   */
  async hostTrpc(hostId, prefix, procedure, input, { query = false } = {}) {
    const path = `/hosts/${encodeURIComponent(hostId)}${prefix}/trpc/${procedure}?batch=1`;
    const payload = JSON.stringify({ '0': prefix === '/chat-v3' ? input : { json: input } });
    const res = query
      ? await this.apiRaw(`${path}&input=${encodeURIComponent(payload)}`, { method: 'GET' })
      : await this.apiRaw(path, { method: 'POST', body: payload, rawBody: true });
    if (res.status !== 200) {
      throw new Error(`hostTrpc ${procedure} HTTP ${res.status}: ${res.text.slice(0, 200)}`);
    }
    const parsed = JSON.parse(res.text);
    const record = Array.isArray(parsed) ? parsed[0] : parsed;
    if (record?.error) {
      throw new Error(`hostTrpc ${procedure} error: ${record.error?.json?.message ?? record.error?.message ?? JSON.stringify(record.error).slice(0, 200)}`);
    }
    const data = record?.result?.data;
    if (data && typeof data === 'object' && 'json' in data) return data.json;
    return data;
  }

  /** chat-v3 便捷封装。 */
  async chatV3(hostId, procedure, input, { query = false } = {}) {
    return this.hostTrpc(hostId, '/chat-v3', procedure, input, { query });
  }

  /** host router(superjson)便捷封装。 */
  async hostRouter(hostId, procedure, input, { query = false } = {}) {
    return this.hostTrpc(hostId, '', procedure, input, { query });
  }

  /** 原始请求(自定义 body/headers),WS ticket 以外的边缘面用。 */
  async apiRaw(path, { method = 'GET', body, rawBody = false, headers = {}, auth = true } = {}) {
    const finalHeaders = { ...headers };
    if (!rawBody && body !== undefined) finalHeaders['content-type'] = 'application/json';
    if (rawBody) finalHeaders['content-type'] = 'application/json';
    if (auth && this.jwt && !finalHeaders.authorization && !finalHeaders.Authorization) finalHeaders['authorization'] = `Bearer ${this.jwt}`;
    const response = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: finalHeaders,
      body: body !== undefined ? (rawBody ? body : JSON.stringify(body)) : undefined,
    });
    return { status: response.status, ok: response.ok, text: await response.text() };
  }

  /** controld 直连 tRPC(org/apiKey/automation/chatHistory 等 36 过程面)。 */
  async controlTrpc(procedure, input, { query = false } = {}) {
    const path = `/api/trpc/${procedure}?batch=1`;
    const payload = JSON.stringify({ '0': input });
    const res = query
      ? await this.apiRaw(`${path}&input=${encodeURIComponent(payload)}`, { method: 'GET' })
      : await this.apiRaw(path, { method: 'POST', body: payload, rawBody: true });
    const parsed = (() => { try { return JSON.parse(res.text); } catch { return null; } })();
    const record = Array.isArray(parsed) ? parsed[0] : parsed;
    if (res.status !== 200 || record?.error) {
      const err = new Error(`controlTrpc ${procedure} failed (${res.status}): ${record?.error?.json?.message ?? record?.error?.message ?? res.text.slice(0, 160)}`);
      err.status = res.status;
      err.trpcError = record?.error ?? null;
      throw err;
    }
    const data = record?.result?.data;
    if (data && typeof data === 'object' && 'json' in data) return data.json;
    return data;
  }
}
