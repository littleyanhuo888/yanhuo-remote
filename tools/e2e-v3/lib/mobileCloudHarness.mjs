// s10/s11 手机云端链路公共装配(独立新文件,不修改既有 lib)。
// 组合:controld + 真实 host-service + 随机/固定 machineId + 隔离 HOME/app-home/
// coder-home + 真实 yanhuo CLI(CLI engine 模式)+ 本地 mock OpenAI-chat provider。
// 诚实边界:mock 只替代外部付费模型 API;controld、relay、tunnel、host-service、
// yanhuo.exe、ACP、git/filesystem/terminal 全部是真实进程与真实 OS 资源。
import { execFileSync, execSync } from 'node:child_process';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { join, resolve } from 'node:path';
import { ensureDir, sleep } from './env.mjs';
import { startControldRuntime, signUpSignInAndJwt } from './controlPlaneHarness.mjs';
import { ensureYanhuoCli } from './binaries.mjs';
import { startHostService, waitForTunnelConnected } from './hostService.mjs';
import { waitFor } from './env.mjs';

/** 从 host-service 日志提取 registered machineId。 */
export function extractMachineId(proc) {
  const out = proc.stdout() + proc.stderr();
  return out.match(/registered as host \(machine\):\s*(\S+)/)?.[1] ?? null;
}

/** 与 DaemonSupervisor 相同的 Windows pty-daemon 命名管道哈希,用于精确孤儿清理。 */
export function ptyDaemonPipeHash(organizationId, supersetHomeDir) {
  return createHash('sha256')
    .update(`${organizationId}:${resolve(supersetHomeDir)}`)
    .digest('hex')
    .slice(0, 12);
}

/** 按命令行碎片查找 pid;只用于精确清理本 run 的临时进程。 */
export function findPidsByCommandLine(fragment) {
  if (!fragment) return [];
  if (process.platform === 'win32') {
    const escaped = fragment.replace(/'/g, "''");
    const script = `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains('${escaped}') } | Select-Object -ExpandProperty ProcessId`;
    try {
      const out = execFileSync('powershell', ['-NoProfile', '-Command', script], {
        encoding: 'utf8',
        timeout: 15000,
      });
      return out.split(/\r?\n/).map((line) => Number(line.trim())).filter((pid) => Number.isInteger(pid) && pid > 0);
    } catch {
      return [];
    }
  }
  try {
    const out = execFileSync('bash', ['-c', `ps -eo pid,args | grep -F '${fragment.replace(/'/g, "'\\''")}' | grep -v grep | awk '{print $1}'`], {
      encoding: 'utf8',
      timeout: 8000,
    });
    return out.split(/\r?\n/).map((line) => Number(line.trim())).filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    return [];
  }
}

/** 强杀 pid 树,忽略已退出竞态。 */
export function forceKillPids(pids) {
  for (const pid of pids) {
    try {
      if (process.platform === 'win32') execSync(`taskkill /T /F /PID ${pid}`, { stdio: 'ignore' });
      else process.kill(pid, 'SIGKILL');
    } catch {
      // best effort cleanup
    }
  }
}

/**
 * 清理本 run 特有的 pty-daemon/yanhuo 子进程。管道哈希绑定 orgId+隔离 appHome,
 * 不会误杀其它测试或真实桌面的 daemon。
 */
export function cleanupMobileCloudProcesses({ root, organizationId, appHome }) {
  const pipeFragment = `superset-ptyd-${ptyDaemonPipeHash(organizationId, appHome)}`;
  forceKillPids(findPidsByCommandLine(pipeFragment));
  forceKillPids(findPidsByCommandLine(join(root, 'bin')));
}

/** 写 yanhuo-coder 的确定性本地 mock provider 配置。 */
export function writeMobileMockCoderHome(coderHome, mockBaseUrl, {
  supportsImages = false,
  permissionMode = 'default',
} = {}) {
  mkdirSync(coderHome, { recursive: true });
  writeFileSync(join(coderHome, 'config.json'), JSON.stringify({
    version: 3,
    active: { providerId: 'mock', model: 'm', reasoningEffort: 'medium' },
    providers: [{
      id: 'mock',
      name: 'Deterministic local mock',
      protocol: 'openai-chat',
      baseUrl: mockBaseUrl,
      apiKey: 'local-test-key',
      maxRetries: 0,
      models: [{
        id: 'm',
        contextWindow: 128000,
        maxOutputTokens: 4096,
        supportsReasoning: true,
        supportsTools: true,
        supportsParallelToolCalls: false,
        ...(supportsImages ? { supportsImages: true } : {}),
      }],
    }],
    mcpServers: {},
    hooks: [],
    memory: { files: [], enabled: false },
    trustedProjects: [],
    permissionDefaults: { mode: permissionMode, allow: [], deny: [], ask: [] },
    ui: { theme: 'system' },
  }, null, 2));
}

/**
 * 启动手机云端全栈。返回 close();调用方必须先关闭自己打开的 WS/session,
 * 然后 await close(),确保 host-service/controld/pty/yanhuo 子树不泄漏。
 */
export async function startMobileCloudStack(label, {
  modelBaseUrl,
  tunnelTimeoutMs = 45000,
  useDaemon = false,
  supportsImages = false,
  permissionMode = 'default',
} = {}) {
  if (!modelBaseUrl) throw new Error('startMobileCloudStack requires modelBaseUrl');
  const control = await startControldRuntime(label);
  let host = null;
  try {
    const client = control.client();
    const identity = await signUpSignInAndJwt(client, label);
    const orgs = await client.controlTrpc('organization.list', undefined, { query: true });
    const orgId = orgs?.[0]?.id;
    if (!orgId) throw new Error('organization.list returned no organization');

    const root = control.root;
    const hostUserHome = ensureDir(join(root, 'host-user-home'));
    // The host worker runs real git.  Give only this isolated HOME a normal
    // user-level git identity; never read or mutate the developer's real
    // ~/.gitconfig.  Without it `git.commit` correctly fails with
    // "Author identity unknown" because USERPROFILE/HOME are isolated.
    writeFileSync(join(hostUserHome, '.gitconfig'), [
      '[user]',
      '\tname = Yanhuo E2E',
      '\temail = yanhuo-e2e@example.invalid',
      '[core]',
      // Keep checkpoint byte restoration deterministic across Windows machines
      // whose real global config may enable autocrlf.  This is still real git;
      // it is only the isolated test user's normal git configuration.
      '\tautocrlf = false',
      '',
    ].join('\n'));
    const appHome = ensureDir(join(root, 'app-home'));
    const coderHome = ensureDir(join(root, 'coder-home'));
    const dbDir = ensureDir(join(root, 'hostdb'));
    const binDir = ensureDir(join(root, 'bin'));
    const yanhuoCli = ensureYanhuoCli(binDir);
    const engineConfigPath = join(root, 'engine-config.json');
    const sessionEnginesPath = join(root, 'session-engines.json');
    writeMobileMockCoderHome(coderHome, modelBaseUrl, { supportsImages, permissionMode });
    writeFileSync(engineConfigPath, JSON.stringify({
      mode: 'cli',
      customCliPath: yanhuoCli,
      useDaemon: useDaemon === true,
    }));
    writeFileSync(sessionEnginesPath, '{}');

    const machineId = `mob${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    host = await startHostService({
      apiUrl: control.baseUrl,
      relayUrl: control.baseUrl,
      authToken: identity.jwt,
      organizationId: orgId,
      dbDir,
      logLabel: `${label}-host`,
      extraEnv: {
        HOST_CLIENT_ID: machineId,
        HOME: hostUserHome,
        USERPROFILE: hostUserHome,
        YANHUO_DESKTOP_HOME_DIR: appHome,
        SUPERSET_HOME_DIR: appHome,
        YANHUO_ISOLATED_TEST_MODE: '1',
        SENTRY_DSN: '',
        YANHUO_CODER_CLI_PATH: yanhuoCli,
        YANHUO_CODER_ENGINE_CONFIG_PATH: engineConfigPath,
        YANHUO_CODER_SESSION_ENGINES_PATH: sessionEnginesPath,
        YANHUO_CODER_HOME: coderHome,
        // Keep the terminal scenario deterministic on Windows while still using
        // a real ConPTY shell.  Without the override the first terminal can race
        // the host's asynchronous pwsh probe; this machine has no pwsh, but an
        // explicit cmd.exe removes that platform-dependent race entirely.
        ...(process.platform === 'win32'
          ? { SUPERSET_TERMINAL_SHELL: process.env.ComSpec ?? 'C:\\Windows\\System32\\cmd.exe' }
          : {}),
      },
    });
    await waitForTunnelConnected(host.proc, tunnelTimeoutMs);
    const loggedMachineId = extractMachineId(host.proc);
    if (!loggedMachineId) throw new Error('host-service connected but did not log machineId');
    if (loggedMachineId !== machineId) {
      throw new Error(`host-service machineId mismatch: env ${machineId}, logged ${loggedMachineId}`);
    }
    const hostId = `${orgId}:${machineId}`;
    await waitFor(async () => {
      const response = await client.api(`/presence?hostIds=${encodeURIComponent(hostId)}`);
      return response.json?.hosts?.[hostId]?.online === true;
    }, { timeoutMs: 10000, intervalMs: 100, label: `${label} host presence` });

    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      if (host) await host.proc.kill().catch(() => {});
      cleanupMobileCloudProcesses({ root, organizationId: orgId, appHome });
      await control.close();
    };

    return {
      label,
      root,
      control,
      client,
      identity,
      orgId,
      machineId,
      hostId,
      host,
      hostUserHome,
      appHome,
      coderHome,
      dbDir,
      hostDbPath: join(dbDir, 'host.db'),
      yanhuoCli,
      close,
    };
  } catch (error) {
    if (host) await host.proc.kill().catch(() => {});
    await control.close().catch(() => {});
    throw error;
  }
}

/** 通过真实 relayed host tRPC 创建 commit-free project+local workspace。 */
export async function createMobileProjectWorkspace(client, hostId, { parentDir, name, dirName }) {
  mkdirSync(parentDir, { recursive: true });
  return client.hostRouter(hostId, 'project.createEmptyCommitFreeWorkspace', {
    name,
    dirName,
    parentDir,
    requestId: randomUUID(),
  });
}

/** 生成 chat-v3 relay WebSocket URL;credential 只放 query ticket,与手机端一致。 */
export function chatStreamUrl(baseUrl, hostId, sessionId, {
  ticket,
  since,
  deltas = 'text,tool_input',
  nestedSubagents = true,
} = {}) {
  const wsBase = baseUrl.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:');
  const params = new URLSearchParams();
  params.set('deltas', deltas);
  if (nestedSubagents) params.set('nestedSubagents', '1');
  if (since) params.set('since', since);
  if (ticket) params.set('ticket', ticket);
  return `${wsBase}/hosts/${encodeURIComponent(hostId)}/chat-v3/sessions/${encodeURIComponent(sessionId)}/stream?${params.toString()}`;
}

/** 一个小型 chat-v3 WS 收集器,支持按 envelope 谓词等待。 */
export class ChatStreamClient {
  constructor(url) {
    if (typeof WebSocket !== 'function') throw new Error('Node global WebSocket is unavailable');
    this.url = url;
    this.envelopes = [];
    this.errors = [];
    this.closeInfo = null;
    this.ws = new WebSocket(url);
    this.opened = new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => reject(new Error(`chat stream open timeout: ${url.replace(/ticket=[^&]+/, 'ticket=<redacted>')}`)), 10000);
      this.ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolvePromise();
      }, { once: true });
      this.ws.addEventListener('error', (event) => {
        clearTimeout(timer);
        reject(new Error(`chat stream websocket error before open: ${event?.message ?? 'error'}`));
      }, { once: true });
    });
    this.closed = new Promise((resolvePromise) => {
      this.ws.addEventListener('close', (event) => {
        this.closeInfo = { code: event.code, reason: event.reason ?? '', wasClean: event.wasClean === true };
        resolvePromise(this.closeInfo);
      }, { once: true });
    });
    this.ws.addEventListener('message', async (event) => {
      try {
        let raw = event.data;
        if (raw && typeof raw !== 'string' && typeof raw.text === 'function') raw = await raw.text();
        const parsed = JSON.parse(String(raw));
        this.envelopes.push(parsed);
      } catch (error) {
        this.errors.push(`bad message: ${String(error?.message ?? error)}`);
      }
    });
    this.ws.addEventListener('error', () => {
      this.errors.push('websocket error');
    });
  }

  static async connect(url, label = 'chat stream') {
    const client = new ChatStreamClient(url);
    try {
      await client.opened;
      return client;
    } catch (error) {
      try { client.ws.close(); } catch {}
      throw new Error(`${label}: ${error.message}`);
    }
  }

  durableEnvelopes() {
    return this.envelopes.filter((envelope) => envelope?.event && envelope?.cursor);
  }

  latestCursor() {
    return this.durableEnvelopes().at(-1)?.cursor ?? null;
  }

  async waitForEnvelope(predicate, label, timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = this.envelopes.find(predicate);
      if (found) return found;
      if (this.closeInfo) {
        throw new Error(`chat stream closed while waiting for ${label}: code=${this.closeInfo.code} reason=${this.closeInfo.reason}`);
      }
      await sleep(40);
    }
    const tail = JSON.stringify(this.envelopes.slice(-12)).slice(0, 1600);
    throw new Error(`waitForEnvelope timeout (${label}, ${timeoutMs}ms); tail=${tail}`);
  }

  async close() {
    try {
      if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) this.ws.close();
    } catch {}
    await Promise.race([this.closed, sleep(1200)]);
  }
}

/**
 * 手工执行一次 WebSocket HTTP Upgrade 并返回 HTTP 状态/响应体。
 * 成功 upgrade 也立即销毁 socket;本 helper 专用于 401/403 负面断言。
 */
export function probeWebSocketHandshake(url, timeoutMs = 8000) {
  return new Promise((resolvePromise, reject) => {
    const target = new URL(url.replace(/^ws:/, 'http:').replace(/^wss:/, 'https:'));
    const transport = target.protocol === 'https:' ? https : http;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolvePromise(value);
    };
    const req = transport.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
        'Sec-WebSocket-Version': '13',
      },
    }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        if (body.length < 2048) body += chunk;
      });
      response.on('end', () => finish({ status: response.statusCode ?? 0, body }));
    });
    req.on('upgrade', (response, socket) => {
      socket.destroy();
      finish({ status: response.statusCode ?? 101, body: '' });
    });
    req.on('error', (error) => {
      if (!settled) reject(error);
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`websocket handshake probe timeout after ${timeoutMs}ms`));
    });
    req.end();
  });
}
