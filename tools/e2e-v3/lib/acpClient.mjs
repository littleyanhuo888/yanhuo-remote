// ACP JSON-RPC stdio 测试客户端(移植自 yanhuo-coder/tests/helpers/acpClient.ts)。
// newline-delimited JSON-RPC;自动应答 permission/elicitation 可配置。
import { spawn, execSync } from 'node:child_process';
import readline from 'node:readline';
import { registerCleanup } from './env.mjs';

export class AcpE2EClient {
  constructor(command, args, options = {}) {
    this.options = options;
    this.updates = [];
    this.frames = [];
    this.stderrLines = [];
    this.pending = new Map();
    this.nextId = 1;
    this.closed = false;
    const env = { ...process.env };
    delete env.YANHUO_CODER_PROVIDERS;
    delete env.YANHUO_CODER_PROVIDERS_PATH;
    delete env.YANHUO_MODEL_PROXY_PROVIDERS;
    delete env.YANHUO_MODEL_PROXY_PROVIDERS_PATH;
    this.child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...env, ...(options.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => this.#handleLine(line));
    const err = readline.createInterface({ input: this.child.stderr, crlfDelay: Infinity });
    err.on('line', (line) => {
      this.stderrLines.push(line);
      this.options.stderr?.(line);
    });
    this.child.on('exit', () => {
      this.closed = true;
      for (const [id, pending] of this.pending) {
        this.pending.delete(id);
        clearTimeout(pending.timer);
        pending.reject(new Error('agent process exited'));
      }
    });
    registerCleanup(() => this.kill());
  }

  #handleLine(line) {
    let frame;
    try { frame = JSON.parse(line); } catch { return; }
    this.frames.push(frame);
    if (frame.id !== undefined && frame.id !== null && !frame.method && this.pending.has(frame.id)) {
      const pending = this.pending.get(frame.id);
      this.pending.delete(frame.id);
      clearTimeout(pending.timer);
      if (frame.error) pending.reject(new Error(frame.error.message ?? 'JSON-RPC error'));
      else pending.resolve(frame.result);
      return;
    }
    if (frame.method === 'session/update') {
      const params = frame.params ?? {};
      this.updates.push({ ...(params.sessionId ? { sessionId: params.sessionId } : {}), update: params.update ?? {} });
      return;
    }
    if (frame.method === 'session/request_permission' && frame.id != null) {
      this.options.onServerRequest?.(frame);
      if (this.options.manualPermissions) return;
      const params = frame.params ?? {};
      const preferred = this.options.permissionOption ?? 'allow_once';
      const option = params.options?.find((item) => item.optionId === preferred) ?? params.options?.[0];
      this.respond(frame.id, this.options.autoApprovePermissions === false
        ? { outcome: { outcome: 'cancelled' } }
        : { outcome: { outcome: 'selected', optionId: option?.optionId ?? 'allow_once' } });
      return;
    }
    if (frame.method === 'elicitation/create' && frame.id != null) {
      this.options.onServerRequest?.(frame);
      if (this.options.manualElicitations) return;
      this.respond(frame.id, { action: 'accept', content: { answer: this.options.elicitationAnswer ?? 'test answer' } });
      return;
    }
    if (frame.method && frame.id != null) {
      this.respondError(frame.id, -32601, `test client does not implement ${frame.method}`);
    }
  }

  send(frame) {
    if (this.closed) throw new Error('agent process is closed');
    this.child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  respond(id, result) {
    this.send({ jsonrpc: '2.0', id, result });
  }

  respondError(id, code, message) {
    this.send({ jsonrpc: '2.0', id, error: { code, message } });
  }

  approvePermission(id, optionId = 'allow_once') {
    this.respond(id, { outcome: { outcome: 'selected', optionId } });
  }

  request(method, params = {}, timeoutMs = 15000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.send({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  notify(method, params = {}) {
    this.send({ jsonrpc: '2.0', method, params });
  }

  updatesOfKind(kind) {
    return this.updates.map((row) => row.update).filter((update) => update.sessionUpdate === kind);
  }

  async waitForUpdate(kind, predicate = () => true, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = this.updatesOfKind(kind).find(predicate);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    throw new Error(`timed out waiting for session update ${kind}`);
  }

  async waitForIdle(predicate = () => true, timeoutMs = 15000) {
    return this.waitForUpdate('state_update', (update) => update.state === 'idle' && predicate(update), timeoutMs);
  }

  async waitForFrame(predicate, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = this.frames.find(predicate);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    throw new Error('timed out waiting for JSON-RPC frame');
  }

  kill() {
    if (this.closed) return;
    // Windows:直接 kill 留孤儿(daemon 子树);taskkill /T 整树。
    if (process.platform === 'win32') {
      try { execSync(`taskkill /T /F /PID ${this.child.pid}`, { stdio: 'ignore' }); } catch { /* already dead */ }
      return;
    }
    try { this.child.kill('SIGKILL'); } catch { /* already dead */ }
  }

  destroy() {
    this.kill();
  }
}
