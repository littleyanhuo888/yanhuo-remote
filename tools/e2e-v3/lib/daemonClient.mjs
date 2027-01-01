// 原生 daemon 控制面客户端(e2e 独立新增文件,不改动共享基座)。
// 移植 yanhuo-coder/packages/daemon 的线协议:NDJSON over Windows named pipe /
// POSIX unix socket,daemon/hello 认证握手,request/response/event 三类帧。
// 用途:在真实 daemon 控制面上直接观察/操作(approval/respond 竞态语义、
// daemon/shutdown 清理),与被测 ACP stdio 客户端并列的真实系统边界。
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { registerCleanup, sleep } from './env.mjs';

const DAEMON_PROTOCOL_VERSION = 1;

function realpathSafe(resolved) {
  try {
    return fs.realpathSync(resolved);
  } catch {
    return null;
  }
}

/** 与 packages/daemon/src/endpoint.ts 逐字节一致的 endpoint 推导。 */
export function daemonEndpointForHome(homeDir, platform = process.platform) {
  const resolved = path.resolve(homeDir);
  const real = realpathSafe(resolved) ?? resolved;
  const normalized = path.normalize(real);
  const canonical = platform === 'win32' ? normalized.toLowerCase() : normalized;
  const suffix = crypto.createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16);
  if (platform === 'win32') return `\\\\.\\pipe\\yanhuo-coder-daemon-${suffix}`;
  return path.join(path.resolve(homeDir), 'daemon.sock');
}

export function readDaemonToken(homeDir) {
  const file = path.join(path.resolve(homeDir), 'daemon.token');
  const token = fs.readFileSync(file, 'utf8');
  if (token.length < 32 || token.length > 512 || /\s/.test(token)) {
    throw new Error(`invalid daemon token in ${file}`);
  }
  return token;
}

/**
 * 最小 daemon 客户端。事件回调收到的是 envelope 本体
 * ({sessionId, kind, transient, data, ...}),与 DaemonClient 一致。
 */
export class RawDaemonClient {
  constructor(socket) {
    this.socket = socket;
    this.pending = new Map();
    this.eventListeners = new Set();
    this.nextRequestId = 1;
    this.buffer = Buffer.alloc(0);
    this.closed = false;
    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('error', (error) => this.#failAll(error));
    socket.on('close', () => this.#failAll(new Error('daemon connection closed')));
    socket.on('end', () => this.#failAll(new Error('daemon connection closed')));
  }

  static async connect({ endpoint, token, clientName = 'e2e-raw-daemon-client', timeoutMs = 4000 }) {
    const socket = net.createConnection(endpoint);
    socket.setNoDelay?.(true);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error(`timed out connecting to daemon endpoint ${endpoint}`));
      }, timeoutMs);
      timer.unref?.();
      socket.once('connect', () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    const client = new RawDaemonClient(socket);
    try {
      client.hello = await client.request('daemon/hello', {
        token,
        clientName,
        protocolVersion: DAEMON_PROTOCOL_VERSION,
      }, timeoutMs);
    } catch (error) {
      socket.destroy();
      throw error;
    }
    registerCleanup(() => client.close());
    return client;
  }

  #onData(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : Buffer.from(chunk);
    for (;;) {
      const newline = this.buffer.indexOf(0x0a);
      if (newline < 0) return;
      const line = this.buffer.subarray(0, newline);
      this.buffer = this.buffer.subarray(newline + 1);
      let frame;
      try {
        frame = JSON.parse(line.toString('utf8'));
      } catch {
        continue;
      }
      if (frame.type === 'response') {
        const pending = this.pending.get(frame.id);
        if (!pending) continue;
        this.pending.delete(frame.id);
        clearTimeout(pending.timer);
        if (frame.error) pending.reject(new Error(`${frame.error.code ?? 'DAEMON_ERROR'}: ${frame.error.message ?? 'daemon error'}`));
        else pending.resolve(frame.result);
        continue;
      }
      if (frame.type === 'event') {
        for (const listener of [...this.eventListeners]) {
          try {
            listener(frame.event, frame.subscriptionId);
          } catch {
            // 观察者与协议读取隔离。
          }
        }
      }
    }
  }

  #failAll(error) {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  onEvent(listener) {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  waitForEvent(predicate, timeoutMs = 8000, label = 'daemon event') {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        unsubscribe();
        reject(new Error(`timed out waiting for ${label}`));
      }, timeoutMs);
      const unsubscribe = this.onEvent((event, subscriptionId) => {
        if (!predicate(event, subscriptionId)) return;
        clearTimeout(timer);
        unsubscribe();
        resolve(event);
      });
    });
  }

  request(method, params = {}, timeoutMs = 10000) {
    if (this.closed) return Promise.reject(new Error('daemon client is closed'));
    const id = `req-${this.nextRequestId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`daemon request timed out: ${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.socket.write(`${JSON.stringify({ type: 'request', id, method, params })}\n`);
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket.end();
    } catch { /* already closed */ }
    setImmediate(() => {
      try {
        if (!this.socket.destroyed) this.socket.destroy();
      } catch { /* ignore */ }
    });
  }
}

/** 等待 daemon 在 endpoint 上可用(配合 token 就绪)。 */
export async function connectDaemonWhenReady(homeDir, { timeoutMs = 10000, clientName } = {}) {
  const endpoint = daemonEndpointForHome(homeDir);
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const token = readDaemonToken(homeDir);
      return await RawDaemonClient.connect({ endpoint, token, clientName, timeoutMs: 1200 });
    } catch (error) {
      lastError = error;
      await sleep(150);
    }
  }
  throw new Error(`daemon not ready at ${endpoint}: ${lastError?.message ?? 'unknown'}`);
}

/**
 * 尽力而为关停 daemon:优先 daemon/shutdown RPC;失败则按 status 报的 pid 整树强杀。
 * 幂等;守护进程已经不存在时静默返回。
 */
export async function shutdownDaemonForHome(homeDir, { timeoutMs = 6000 } = {}) {
  let client = null;
  let daemonPid = null;
  try {
    client = await connectDaemonWhenReady(homeDir, { timeoutMs: 1500, clientName: 'e2e-daemon-cleanup' });
    try {
      const status = await client.request('daemon/status', {}, 2000);
      if (status && typeof status.pid === 'number') daemonPid = status.pid;
    } catch { /* best effort */ }
    try {
      await client.request('daemon/shutdown', { mode: 'now' }, 2000);
    } catch { /* 关停途中连接断开属正常 */ }
  } catch {
    return; // daemon 不在运行——无需清理
  } finally {
    try {
      client?.close();
    } catch { /* ignore */ }
  }
  // 等它真的退出;超时则强杀。
  const endpoint = daemonEndpointForHome(homeDir);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let alive = false;
    try {
      const token = readDaemonToken(homeDir);
      const probe = await RawDaemonClient.connect({ endpoint, token, clientName: 'e2e-daemon-probe', timeoutMs: 500 });
      probe.close();
      alive = true;
    } catch {
      alive = false;
    }
    if (!alive) return;
    await sleep(120);
  }
  if (daemonPid && process.platform === 'win32') {
    try {
      execSync(`taskkill /T /F /PID ${daemonPid}`, { stdio: 'ignore' });
    } catch { /* already dead */ }
  } else if (daemonPid) {
    try {
      process.kill(daemonPid, 'SIGKILL');
    } catch { /* already dead */ }
  }
}
