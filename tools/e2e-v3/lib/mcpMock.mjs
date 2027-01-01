// 真实本地 MCP server fixtures(e2e 独立新增文件,不改动共享基座)。
// 移植 yanhuo-coder/tests/helpers/mockHttpMcpServer.ts 的两种 transport:
//   - MockStreamableHttpMcpServer:Streamable HTTP(2025-06-18),session 严格校验,
//     未识 session 返回 404 以驱动客户端 re-initialize。
//   - MockLegacySseMcpServer:legacy HTTP+SSE(2024-11-05),GET /sse 事件流 +
//     POST /messages?sessionId=。
// 两个实现都绑定调用方指定的固定端口——这是 kill/restart 语义的关键:
// close() 销毁全部 socket 模拟进程死亡,之后同端口重新 start 即等价于进程重启
// (全部内存 session 丢失)。全部流量为真实 loopback HTTP,无任何被测系统替身。
import http from 'node:http';
import { registerCleanup } from './env.mjs';

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function echoToolResult(text) {
  return {
    content: [{ type: 'text', text: `echo:${text}` }],
    structuredContent: { echoed: text },
  };
}

const ECHO_TOOL = {
  name: 'echo',
  description: 'Echo text verbatim',
  inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
};

/**
 * Streamable HTTP MCP server。responseMode 固定 JSON(规范允许的合法形态);
 * initialize 分配 Mcp-Session-Id,后续请求必须携带且已识,否则 400/404。
 */
export class MockStreamableHttpMcpServer {
  constructor() {
    this.requests = [];
    this.initializeCount = 0;
    this.toolCallCount = 0;
    this.server = null;
    this.sockets = new Set();
    this.sessions = new Map();
    this.sessionCounter = 0;
    this.port = 0;
  }

  static async start({ port = 0 } = {}) {
    const mock = new MockStreamableHttpMcpServer();
    const server = http.createServer();
    mock.server = server;
    server.on('connection', (socket) => {
      mock.sockets.add(socket);
      socket.on('close', () => mock.sockets.delete(socket));
    });
    server.on('request', (req, res) => {
      res.on('error', () => undefined);
      void mock.#handleRequest(req, res).catch(() => {
        try {
          if (!res.headersSent) res.writeHead(500);
          res.end();
        } catch { /* ignore */ }
      });
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve());
    });
    mock.port = server.address().port;
    registerCleanup(() => { void mock.close(); });
    return mock;
  }

  get url() {
    return `http://127.0.0.1:${this.port}/mcp`;
  }

  requestsWithMethod(rpcMethod) {
    return this.requests.filter((entry) => entry.rpcMethod === rpcMethod);
  }

  /** 模拟进程死亡:销毁全部在飞 socket,关闭 listener。 */
  async close() {
    for (const socket of [...this.sockets]) {
      try {
        socket.destroy();
      } catch { /* ignore */ }
    }
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    await new Promise((resolve) => {
      server.close(() => resolve());
      setTimeout(() => resolve(), 500).unref();
    });
  }

  #writeJson(res, status, payload, extraHeaders = {}) {
    res.writeHead(status, { 'content-type': 'application/json', ...extraHeaders });
    res.end(JSON.stringify(payload));
  }

  #rpcResult(id, result) {
    return { jsonrpc: '2.0', id, result };
  }

  #rpcError(id, code, message) {
    return { jsonrpc: '2.0', id, error: { code, message } };
  }

  #respondToRpc(method, params, id) {
    if (method === 'initialize') {
      this.initializeCount += 1;
      return this.#rpcResult(id, {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'e2e-streamable-http-mcp', version: '1.0.0' },
      });
    }
    if (method === 'ping') return this.#rpcResult(id, {});
    if (method === 'tools/list') {
      return this.#rpcResult(id, { tools: [ECHO_TOOL] });
    }
    if (method === 'tools/call') {
      const name = isRecord(params) ? params.name : undefined;
      const args = isRecord(params) && isRecord(params.arguments) ? params.arguments : {};
      if (name !== 'echo') return this.#rpcError(id, -32602, `unknown tool ${String(name)}`);
      this.toolCallCount += 1;
      return this.#rpcResult(id, echoToolResult(String(args.text ?? '')));
    }
    return this.#rpcError(id, -32601, `method not found: ${method}`);
  }

  async #handleRequest(req, res) {
    const recorded = {
      method: req.method ?? '',
      url: req.url ?? '/',
      bodyText: '',
      isNotification: false,
      isResponse: false,
    };
    if (req.method === 'DELETE') {
      const sessionId = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'] : '';
      if (sessionId) this.sessions.delete(sessionId);
      this.requests.push(recorded);
      res.writeHead(200);
      res.end();
      return;
    }
    if (req.method !== 'POST') {
      this.requests.push(recorded);
      res.writeHead(405);
      res.end();
      return;
    }
    const bodyText = await readBody(req);
    recorded.bodyText = bodyText;
    let frame;
    try {
      frame = JSON.parse(bodyText);
    } catch {
      this.requests.push(recorded);
      this.#writeJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
      return;
    }
    if (!isRecord(frame)) {
      this.requests.push(recorded);
      this.#writeJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } });
      return;
    }
    const id = typeof frame.id === 'string' || typeof frame.id === 'number' ? frame.id : undefined;
    const method = typeof frame.method === 'string' ? frame.method : undefined;
    if (method) recorded.rpcMethod = method;
    if (id !== undefined) recorded.rpcId = id;
    recorded.isNotification = id === undefined && Boolean(method);
    this.requests.push(recorded);

    // session 严格校验(initialize 豁免)——404 是客户端 re-initialize 的驱动信号。
    const sessionId = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'] : '';
    if (method !== 'initialize') {
      if (!sessionId) {
        res.writeHead(400);
        res.end();
        return;
      }
      if (!this.sessions.has(sessionId)) {
        res.writeHead(404);
        res.end();
        return;
      }
    }
    if (recorded.isNotification) {
      res.writeHead(202);
      res.end();
      return;
    }
    if (id === undefined || !method) {
      res.writeHead(202);
      res.end();
      return;
    }
    const extraHeaders = {};
    if (method === 'initialize') {
      this.sessionCounter += 1;
      const assigned = `http-sess-${this.sessionCounter}`;
      this.sessions.set(assigned, { id: assigned });
      extraHeaders['mcp-session-id'] = assigned;
    }
    const reply = this.#respondToRpc(method, frame.params, id);
    this.#writeJson(res, 200, reply, extraHeaders);
  }
}

/**
 * Legacy HTTP+SSE MCP server(2024-11-05)。GET /sse 开事件流并下发 endpoint
 * 事件;POST /messages?sessionId= 接收 JSON-RPC,响应经事件流异步下发。
 */
export class MockLegacySseMcpServer {
  constructor() {
    this.posts = [];
    this.initializeCount = 0;
    this.toolCallCount = 0;
    this.server = null;
    this.sockets = new Set();
    this.sessions = new Map();
    this.sessionCounter = 0;
    this.port = 0;
  }

  static async start({ port = 0 } = {}) {
    const mock = new MockLegacySseMcpServer();
    const server = http.createServer();
    mock.server = server;
    server.on('connection', (socket) => {
      mock.sockets.add(socket);
      socket.on('close', () => mock.sockets.delete(socket));
    });
    server.on('request', (req, res) => {
      res.on('error', () => undefined);
      void mock.#handleRequest(req, res).catch(() => {
        try {
          if (!res.headersSent) res.writeHead(500);
          res.end();
        } catch { /* ignore */ }
      });
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve());
    });
    mock.port = server.address().port;
    registerCleanup(() => { void mock.close(); });
    return mock;
  }

  get url() {
    return `http://127.0.0.1:${this.port}/sse`;
  }

  get connectionCount() {
    return [...this.sessions.values()].filter((session) => session.response).length;
  }

  sessionIds() {
    return [...this.sessions.keys()];
  }

  postsWithMethod(rpcMethod) {
    return this.posts.filter((post) => post.rpcMethod === rpcMethod);
  }

  /** 模拟进程死亡:销毁全部在飞 socket(含 SSE 长连接),关闭 listener。 */
  async close() {
    for (const session of this.sessions.values()) {
      try {
        session.response?.socket?.destroy();
      } catch { /* ignore */ }
      session.response = null;
    }
    for (const socket of [...this.sockets]) {
      try {
        socket.destroy();
      } catch { /* ignore */ }
    }
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    await new Promise((resolve) => {
      server.close(() => resolve());
      setTimeout(() => resolve(), 500).unref();
    });
  }

  #frame(type, data, id) {
    return `${id !== undefined ? `id: ${id}\n` : ''}event: ${type}\ndata: ${data}\n\n`;
  }

  #sendMessage(session, message) {
    const response = session.response;
    if (!response) return;
    session.eventCounter += 1;
    try {
      response.write(this.#frame('message', JSON.stringify(message), `${session.id}:${session.eventCounter}`));
    } catch { /* ignore */ }
  }

  #rpcResult(id, result) {
    return { jsonrpc: '2.0', id, result };
  }

  #rpcError(id, code, message) {
    return { jsonrpc: '2.0', id, error: { code, message } };
  }

  #respondToRpc(method, params, id) {
    if (method === 'initialize') {
      this.initializeCount += 1;
      return this.#rpcResult(id, {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'e2e-legacy-sse-mcp', version: '1.0.0' },
      });
    }
    if (method === 'ping') return this.#rpcResult(id, {});
    if (method === 'tools/list') {
      return this.#rpcResult(id, { tools: [ECHO_TOOL] });
    }
    if (method === 'tools/call') {
      const name = isRecord(params) ? params.name : undefined;
      const args = isRecord(params) && isRecord(params.arguments) ? params.arguments : {};
      if (name !== 'echo') return this.#rpcError(id, -32602, `unknown tool ${String(name)}`);
      this.toolCallCount += 1;
      return this.#rpcResult(id, {
        content: [{ type: 'text', text: `legacy-echo:${String(args.text ?? '')}` }],
        structuredContent: { echoed: args.text ?? '' },
      });
    }
    return this.#rpcError(id, -32601, `method not found: ${method}`);
  }

  #openEventStream(req, res) {
    this.sessionCounter += 1;
    const session = { id: `legacy-${this.sessionCounter}`, response: null, eventCounter: 0 };
    this.sessions.set(session.id, session);
    session.response = res;
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    res.write(': legacy keepalive\n\n');
    res.write(this.#frame('endpoint', `/messages?sessionId=${encodeURIComponent(session.id)}`, `${session.id}:endpoint`));
    res.socket?.on('close', () => {
      if (session.response === res) session.response = null;
    });
  }

  async #handlePost(req, res) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const sessionId = url.searchParams.get('sessionId') ?? '';
    const session = this.sessions.get(sessionId);
    const bodyText = await readBody(req);
    const recorded = { sessionId, bodyText, isNotification: false, isResponse: false };
    this.posts.push(recorded);
    if (!session) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('unknown legacy MCP session');
      return;
    }
    let frame;
    try {
      frame = JSON.parse(bodyText);
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }));
      return;
    }
    if (!isRecord(frame)) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } }));
      return;
    }
    const id = typeof frame.id === 'string' || typeof frame.id === 'number' ? frame.id : undefined;
    const method = typeof frame.method === 'string' ? frame.method : undefined;
    if (method) recorded.rpcMethod = method;
    if (id !== undefined) recorded.rpcId = id;
    recorded.isNotification = id === undefined && Boolean(method);
    if (recorded.isNotification || id === undefined || !method) {
      res.writeHead(202);
      res.end();
      return;
    }
    const reply = this.#respondToRpc(method, frame.params, id);
    this.#sendMessage(session, reply);
    res.writeHead(202, { 'content-type': 'application/json' });
    res.end();
  }

  async #handleRequest(req, res) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/sse') {
      this.#openEventStream(req, res);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/messages') {
      await this.#handlePost(req, res);
      return;
    }
    res.writeHead(405, { 'content-type': 'text/plain' });
    res.end('method not allowed');
  }
}
