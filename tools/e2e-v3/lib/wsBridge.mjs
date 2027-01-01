// Host-side /v2/control WebSocket bridge for e2e-v3.
// 这是测试 fixture,但帧协议严格按 controld relay.go 与 host_workspace_test.go 的
// test-side relay bridge 实现:control WS 收 stream:dial,host 再用 ticket 回拨
// /v2/dial;HTTP 流使用 http:request/binary/http:end 与 http:response/binary/http:end。
import { randomUUID } from 'node:crypto';

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function wsBaseFromHttp(baseUrl) {
  const trimmed = String(baseUrl).replace(/\/$/, '');
  if (trimmed.startsWith('https://')) return `wss://${trimmed.slice('https://'.length)}`;
  if (trimmed.startsWith('http://')) return `ws://${trimmed.slice('http://'.length)}`;
  if (trimmed.startsWith('ws://') || trimmed.startsWith('wss://')) return trimmed;
  throw new Error(`cannot convert ${baseUrl} to a websocket base URL`);
}

export class WSClosedError extends Error {
  constructor(code, reason, label = 'websocket') {
    super(`${label} closed (code=${code}${reason ? `, reason=${reason}` : ''})`);
    this.code = code;
    this.reason = reason;
  }
}

/** 小封装:把浏览器风格 WebSocket 事件适配成可 await 的帧流。 */
export class WSConn {
  constructor(ws, label = 'websocket') {
    this.ws = ws;
    this.label = label;
    this.queue = [];
    this.waiters = [];
    this.closed = false;
    this.closeInfo = { code: 0, reason: '' };
    this.closePromise = new Promise((resolve) => {
      this.resolveClose = resolve;
    });

    ws.addEventListener('message', (event) => {
      void this.#enqueueMessage(event.data);
    });
    ws.addEventListener('close', (event) => {
      this.#finishClose(event.code ?? 0, event.reason ?? '');
    });
    ws.addEventListener('error', () => {
      // undici 的 error 后通常紧跟 close;若没有 close,这里也不抢先丢弃队列。
      // 读循环最终由 close 结束,避免把正常尾部帧误判成错误。
    });
  }

  static connect(url, { timeoutMs = 10000, label = 'websocket' } = {}) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';
      const conn = new WSConn(ws, label);
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch { /* best effort */ }
        reject(new Error(`${label} connect timeout after ${timeoutMs}ms`));
      }, timeoutMs);
      ws.addEventListener('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(conn);
      }, { once: true });
      ws.addEventListener('error', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`${label} connect failed`));
      }, { once: true });
      ws.addEventListener('close', (event) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new WSClosedError(event.code ?? 0, event.reason ?? '', label));
      }, { once: true });
    });
  }

  async #enqueueMessage(data) {
    if (typeof data === 'string') {
      this.#push({ type: 'text', data });
      return;
    }
    if (data instanceof ArrayBuffer) {
      this.#push({ type: 'binary', data: new Uint8Array(data) });
      return;
    }
    if (ArrayBuffer.isView(data)) {
      this.#push({ type: 'binary', data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) });
      return;
    }
    if (typeof Blob !== 'undefined' && data instanceof Blob) {
      this.#push({ type: 'binary', data: new Uint8Array(await data.arrayBuffer()) });
      return;
    }
    if (typeof Buffer !== 'undefined' && Buffer.isBuffer(data)) {
      this.#push({ type: 'binary', data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) });
    }
  }

  #push(frame) {
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve(frame);
      return;
    }
    this.queue.push(frame);
  }

  #finishClose(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this.closeInfo = { code, reason };
    const error = new WSClosedError(code, reason, this.label);
    for (const waiter of this.waiters.splice(0)) {
      waiter.reject(error);
    }
    this.resolveClose(this.closeInfo);
  }

  /** 读取下一帧;连接关闭且队列耗尽后抛 WSClosedError。 */
  read() {
    if (this.queue.length > 0) {
      return Promise.resolve(this.queue.shift());
    }
    if (this.closed) {
      return Promise.reject(new WSClosedError(this.closeInfo.code, this.closeInfo.reason, this.label));
    }
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  sendText(text) {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      throw new WSClosedError(this.closeInfo.code, this.closeInfo.reason, this.label);
    }
    this.ws.send(String(text));
  }

  sendBinary(bytes) {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      throw new WSClosedError(this.closeInfo.code, this.closeInfo.reason, this.label);
    }
    if (typeof bytes === 'string') {
      this.ws.send(new TextEncoder().encode(bytes));
      return;
    }
    this.ws.send(bytes);
  }

  get isOpen() {
    return !this.closed && this.ws.readyState === WebSocket.OPEN;
  }

  waitClosed() {
    return this.closePromise;
  }

  close(code = 1000, reason = 'done') {
    if (this.closed) return;
    try {
      this.ws.close(code, reason);
    } catch {
      this.#finishClose(code, reason);
    }
  }
}

export function concatBytes(chunks) {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** 读取 relay HTTP 请求帧;返回 {request, body(Uint8Array)}。 */
export async function readRelayHttpRequest(conn) {
  let request = null;
  const chunks = [];
  for (;;) {
    const frame = await conn.read();
    if (frame.type === 'binary') {
      chunks.push(frame.data);
      continue;
    }
    let parsed = null;
    try { parsed = JSON.parse(frame.data); } catch { parsed = null; }
    if (!parsed || typeof parsed.type !== 'string') continue;
    if (parsed.type === 'http:request') {
      request = parsed;
    } else if (parsed.type === 'http:end') {
      return { request, body: concatBytes(chunks) };
    }
  }
}

export function relayHttpResponseHead(status, headers = {}) {
  return JSON.stringify({ type: 'http:response', status, headers });
}

export const RELAY_HTTP_END = '{"type":"http:end"}';

/** 写完整 relay HTTP 响应;body 可为 string/Uint8Array 或它们的数组。 */
export async function writeRelayHttpResponse(conn, { status = 200, headers = { 'content-type': 'application/json' }, body = new Uint8Array() } = {}) {
  conn.sendText(relayHttpResponseHead(status, headers));
  const chunks = Array.isArray(body) ? body : [body];
  for (const chunk of chunks) {
    if (chunk == null) continue;
    conn.sendBinary(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk);
  }
  conn.sendText(RELAY_HTTP_END);
}

/**
 * 一代 host tunnel 连接。instanceId 可显式指定;同一个实例在 controld 重启后
 * 可再次 connect(),s06 则用不同 instanceId 构造 make-before-break replacement。
 */
export class RelayHostBridge {
  constructor({ controlUrl, hostId, token, instanceId = randomUUID(), service, label = 'host-bridge' }) {
    if (!controlUrl || !hostId || !token) throw new Error('RelayHostBridge requires controlUrl/hostId/token');
    if (!service) throw new Error('RelayHostBridge requires a host service implementation');
    this.controlUrl = controlUrl.replace(/\/$/, '');
    this.hostId = hostId;
    this.token = token;
    this.instanceId = instanceId;
    this.service = service;
    this.label = label;
    this.control = null;
    this.dialRequests = [];
    this.controlMessages = [];
    this.dialErrors = [];
    this.activeDials = new Set();
    this.dialTasks = new Set();
    this.closing = false;
    this.controlClosedPromise = null;
  }

  #wsUrl(path, params) {
    const query = new URLSearchParams(params);
    return `${wsBaseFromHttp(this.controlUrl)}${path}?${query.toString()}`;
  }

  async connect() {
    if (this.control?.isOpen) return this;
    this.closing = false;
    const params = { hostId: this.hostId, token: this.token };
    if (this.instanceId) params.instanceId = this.instanceId;
    this.control = await WSConn.connect(this.#wsUrl('/v2/control', params), {
      label: `${this.label}:control`,
      timeoutMs: 10000,
    });
    this.controlClosedPromise = this.#readControlLoop();
    return this;
  }

  async #readControlLoop() {
    try {
      for (;;) {
        const frame = await this.control.read();
        if (frame.type !== 'text') continue;
        let message = null;
        try { message = JSON.parse(frame.data); } catch { message = null; }
        if (!message || typeof message.type !== 'string') continue;
        this.controlMessages.push({ ...message, at: Date.now(), instanceId: this.instanceId });
        if (message.type === 'ping') {
          try { this.control.sendText('{"type":"pong"}'); } catch { /* control is going away */ }
          continue;
        }
        if (message.type !== 'stream:dial') continue;
        const request = {
          ticket: String(message.ticket ?? ''),
          kind: String(message.kind ?? ''),
          path: String(message.path ?? ''),
          query: String(message.query ?? ''),
          instanceId: this.instanceId,
          at: Date.now(),
        };
        this.dialRequests.push(request);
        const task = this.#handleDial(request);
        this.dialTasks.add(task);
        task.finally(() => this.dialTasks.delete(task));
      }
    } catch (error) {
      return error;
    }
  }

  async #handleDial(request) {
    let dial = null;
    try {
      dial = await WSConn.connect(this.#wsUrl('/v2/dial', {
        ticket: request.ticket,
        hostId: this.hostId,
        token: this.token,
      }), { label: `${this.label}:dial:${request.ticket}`, timeoutMs: 10000 });
    } catch (error) {
      this.dialErrors.push({ ticket: request.ticket, error: String(error?.message ?? error), at: Date.now() });
      try { this.control?.sendText(JSON.stringify({ type: 'stream:dial-failed', ticket: request.ticket })); } catch { /* control gone */ }
      return;
    }
    this.activeDials.add(dial);
    try {
      if (request.kind === 'http' && typeof this.service.handleHttpDial === 'function') {
        await this.service.handleHttpDial(dial, request, this);
      } else if (request.kind === 'ws' && typeof this.service.handleStreamDial === 'function') {
        await this.service.handleStreamDial(dial, request, this);
      }
    } catch (error) {
      this.dialErrors.push({ ticket: request.ticket, error: String(error?.stack ?? error), at: Date.now() });
    } finally {
      this.activeDials.delete(dial);
      try { dial.close(1000, 'done'); } catch { /* already closed */ }
    }
  }

  async close() {
    this.closing = true;
    if (this.control) {
      try { this.control.close(1000, 'bridge close'); } catch { /* already closed */ }
    }
    for (const dial of [...this.activeDials]) {
      try { dial.close(1000, 'bridge close'); } catch { /* already closed */ }
    }
    if (this.controlClosedPromise) {
      await Promise.race([this.controlClosedPromise, delay(1500)]);
    }
    if (this.dialTasks.size > 0) {
      await Promise.race([Promise.allSettled([...this.dialTasks]), delay(1500)]);
    }
  }

  countDials(predicate = () => true) {
    return this.dialRequests.filter(predicate).length;
  }
}
