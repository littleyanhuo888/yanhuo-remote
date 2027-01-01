// 本地 HTTP 故障注入代理:在线时逐字节转发到真实 upstream;离线时真实切断
// TCP 连接。它只改变客户端与 controld 之间的网络路径,不替代/模拟任何被测服务器。
import http from 'node:http';
import { registerCleanup } from './env.mjs';

/**
 * startHttpFaultProxy(upstreamBaseUrl)
 * 返回 { baseUrl, setOffline, offline(), stats, close() }。
 * - 在线:支持任意 method/body/header 的普通 HTTP 转发(host tRPC/REST 足够;
 *   WebSocket upgrade 明确不支持,因为本代理只为 mutation 离线发件箱故障注入)。
 * - 离线:destroy 入站 socket,客户端观察到真实 fetch/network failure,而非
 *   业务构造的 500/503。
 */
export async function startHttpFaultProxy(upstreamBaseUrl, { label = 'fault-proxy' } = {}) {
  const upstream = new URL(upstreamBaseUrl);
  if (upstream.protocol !== 'http:' && upstream.protocol !== 'https:') {
    throw new Error(`unsupported fault proxy upstream protocol: ${upstream.protocol}`);
  }
  const transport = upstream.protocol === 'http:' ? http : await import('node:https');
  const stats = {
    requests: 0,
    forwarded: 0,
    offlineCuts: 0,
    upstreamErrors: 0,
    responses: 0,
  };
  let offline = false;
  const sockets = new Set();

  const server = http.createServer((req, res) => {
    stats.requests += 1;
    if (offline) {
      stats.offlineCuts += 1;
      try { req.socket.destroy(); } catch { /* already gone */ }
      return;
    }

    const chunks = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const headers = { ...req.headers };
      delete headers['proxy-connection'];
      delete headers['accept-encoding'];
      headers.host = upstream.host;
      headers.connection = 'close';
      if (body.length > 0) headers['content-length'] = String(body.length);

      const upstreamReq = transport.request({
        protocol: upstream.protocol,
        hostname: upstream.hostname,
        port: upstream.port,
        path: req.url ?? '/',
        method: req.method ?? 'GET',
        headers,
      }, (upstreamRes) => {
        stats.responses += 1;
        const responseHeaders = { ...upstreamRes.headers, connection: 'close' };
        res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders);
        upstreamRes.pipe(res);
      });
      upstreamReq.on('error', (error) => {
        stats.upstreamErrors += 1;
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain', connection: 'close' });
        res.end(`fault proxy upstream error: ${String(error?.message ?? error)}`);
      });
      stats.forwarded += 1;
      if (body.length > 0) upstreamReq.write(body);
      upstreamReq.end();
    });
    req.on('error', () => {
      try { res.destroy(); } catch { /* already gone */ }
    });
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    for (const socket of [...sockets]) {
      try { socket.destroy(); } catch { /* best effort */ }
    }
    await new Promise((resolve) => {
      server.close(() => resolve());
      setTimeout(resolve, 500).unref();
    });
  };
  registerCleanup(() => { void close(); });
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    label,
    stats,
    setOffline(value) { offline = value === true; },
    offline() { return offline; },
    close,
  };
}
