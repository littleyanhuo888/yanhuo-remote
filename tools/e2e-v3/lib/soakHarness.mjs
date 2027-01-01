// s12 soak 专用装配(独立新文件,不修改任何既有 lib)。
// 组合:controld + 真实 host-service(隔离 app-home)+ workspace 夹具 + mock LLM
// 驱动的 yanhuo-coder-acp chat-v3 链路 + 进程树精确清理。
// 诚实声明:
//  - workspace 行是直接写进真实 host.db 的夹具(host-service 无"无项目 session
//    工作区"的公开创建 API;与 s08 的 org membership 夹具同模式),除此之外一切
//    被测行为(terminal/filesystem/chat-v3/health)全部走真实 隧道+tRPC+PTU/PTY。
//  - mock LLM 仅替代外部付费模型 API(本仓 e2e 惯例,同 s01);yanhuo CLI、
//    host-service、controld、pty-daemon 全部真实进程零 mock。
import { execFileSync, execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureDir, freePort, makeTempRoot, sleep, waitFor } from './env.mjs';
import { buildControldBinary, startControld, allocateControlPort, createControlIdentity } from './controlRuntime.mjs';
import { startHostService, waitForTunnelConnected } from './hostService.mjs';
import { ensureYanhuoCli } from './binaries.mjs';

/** 从 host-service 日志提取 machineId(registered as host (machine): X)。 */
export function extractMachineId(proc) {
  const out = proc.stdout() + proc.stderr();
  const match = out.match(/registered as host \(machine\):\s*(\S+)/);
  return match?.[1] ?? null;
}

/**
 * 复刻 DaemonSupervisor.ptyDaemonSocketPath 的 Windows 命名管道哈希:
 * key = SUPERSET_HOME_DIR 非默认时 `${orgId}:${path.resolve(home)}`,
 * 取 sha256 hex 前 12 位拼成 \\.\pipe\superset-ptyd-<hash>。
 * 用于精确识别/清理本 run 的孤儿 pty-daemon(不误杀其它测试的 daemon)。
 */
export function ptyDaemonPipeHash(organizationId, supersetHomeDir) {
  const key = `${organizationId}:${resolve(supersetHomeDir)}`;
  return createHash('sha256').update(key).digest('hex').slice(0, 12);
}

/**
 * 只杀 host-service 进程本身(不带 /T 子树):pty-daemon 按生产设计存活为孤儿,
 * 重启的 host-service 会 adopt 它——这是真实的"进程重启/隧道重连"路径。
 */
export async function killProcessTreeLess(pid) {
  if (process.platform === 'win32') {
    try { execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore' }); } catch { /* already dead */ }
  } else {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already dead */ }
  }
}

/** 按命令行碎片精确查找进程 pid 列表(Windows CIM / Linux ps)。 */
export function findPidsByCommandLine(fragment) {
  if (process.platform === 'win32') {
    const script = `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${fragment.replace(/'/g, "''")}') } | Select-Object -ExpandProperty ProcessId`;
    try {
      const out = execFileSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8', timeout: 15000 });
      return out.split(/\r?\n/).map((line) => Number(line.trim())).filter((n) => Number.isInteger(n) && n > 0);
    } catch {
      return [];
    }
  }
  try {
    const out = execFileSync('bash', ['-c', `ps -eo pid,args | grep -F '${fragment.replace(/'/g, "'\\''")}' | grep -v grep | awk '{print $1}'`], { encoding: 'utf8', timeout: 8000 });
    return out.split(/\r?\n/).map((line) => Number(line.trim())).filter((n) => Number.isInteger(n) && n > 0);
  } catch {
    return [];
  }
}

/** 强杀一组 pid(整树),忽略已退出错误。 */
export function forceKillPids(pids) {
  for (const pid of pids) {
    try {
      if (process.platform === 'win32') execSync(`taskkill /T /F /PID ${pid}`, { stdio: 'ignore' });
      else process.kill(pid, 'SIGKILL');
    } catch { /* best effort */ }
  }
}

/**
 * 写 workspace 夹具行进真实 host.db(session 型、无 project、worktree 指向真实
 * temp 目录)。host-service 对 session 工作区不要求 project 行,terminal 与
 * filesystem 两面的全部后续操作都走真实现。
 */
export function insertSessionWorkspaceFixture(hostDbPath, { worktreePath, name }) {
  const workspaceId = randomUUID();
  const db = new DatabaseSync(hostDbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const now = Date.now();
    db.prepare('INSERT INTO workspaces(id,project_id,worktree_path,branch,name,type,created_at,updated_at,last_activity_at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(workspaceId, null, worktreePath, 'main', name, 'session', now, now, now);
  } finally {
    db.close();
  }
  return workspaceId;
}

/** 写 yanhuo-coder 的 mock provider config(s01 同款,指向本地确定性 mock LLM)。 */
export function writeMockCoderHome(coderHome, mockBaseUrl) {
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
      }],
    }],
  }, null, 2));
}

/**
 * 启动 soak 全栈:controld + 身份 + 隔离 app-home 的 host-service 环境参数。
 * 返回的对象带 hostEnvFactory(),用于每次(重)启动 host-service——重启必须
 * 复用同一 dbDir/appHome/engineConfig,保证 host.ensure 幂等重注册、daemon
 * adopt 路径与 fixture 工作区持续有效。
 */
export async function startSoakControlPlane(label) {
  const root = makeTempRoot(label);
  const binary = buildControldBinary(root);
  const port = await allocateControlPort();
  const control = await startControld({
    binary,
    dataDir: join(root, 'data'),
    homeDir: join(root, 'home'),
    port,
    label: `${label}-controld`,
  });
  const identity = await createControlIdentity(control.baseUrl, label);
  const binDir = ensureDir(join(root, 'bin'));
  const yanhuo = ensureYanhuoCli(binDir);
  const appHome = ensureDir(join(root, 'app-home'));
  const coderHome = ensureDir(join(root, 'coder-home'));
  const engineConfigPath = join(root, 'engine-config.json');
  const dbDir = ensureDir(join(root, 'hostdb'));
  const worktree = ensureDir(join(root, 'worktree'));

  return {
    root,
    control,
    identity,
    yanhuo,
    appHome,
    coderHome,
    engineConfigPath,
    dbDir,
    worktree,
    hostDbPath: join(dbDir, 'host.db'),
    /** chat-v3 可用时的环境(engine config 在写好后调用)。 */
    hostExtraEnv({ useDaemon }) {
      writeFileSync(engineConfigPath, JSON.stringify({
        mode: 'cli',
        customCliPath: yanhuo,
        useDaemon,
      }));
      return {
        // 隔离 app-home:严禁碰真实 ~/.yanhuo-desktop(仓库红线)。
        // 两个名字都写:socket 哈希读 SUPERSET_HOME_DIR,app-home 解析读 YANHUO_DESKTOP_HOME_DIR。
        YANHUO_DESKTOP_HOME_DIR: appHome,
        SUPERSET_HOME_DIR: appHome,
        YANHUO_CODER_CLI_PATH: yanhuo,
        YANHUO_CODER_ENGINE_CONFIG_PATH: engineConfigPath,
        YANHUO_CODER_HOME: coderHome,
        YANHUO_CODER_MAX_STEPS: '4',
      };
    },
  };
}

/** 启动/重启一个 host-service 实例并等隧道就绪;返回 { hs, machineId, hostId }。 */
export async function startSoakHostService(stack, { logLabel, useDaemon, tunnelTimeoutMs = 45000 }) {
  const hs = await startHostService({
    apiUrl: stack.control.baseUrl,
    relayUrl: stack.control.baseUrl,
    authToken: stack.identity.jwt,
    organizationId: stack.identity.orgId,
    dbDir: stack.dbDir,
    logLabel,
    extraEnv: stack.hostExtraEnv({ useDaemon }),
  });
  await waitForTunnelConnected(hs.proc, tunnelTimeoutMs);
  const machineId = extractMachineId(hs.proc);
  if (!machineId) throw new Error('host-service did not log machineId after tunnel connect');
  return { hs, machineId, hostId: `${stack.identity.orgId}:${machineId}` };
}

/**
 * 稳态/重连窗口错误台账。
 * 语义(合同要求显式记录):重连窗口内失败的隧道依赖操作是【预期】失败,
 * 记 windowFailures 不计入错误率;窗口外任何操作失败计入 steadyErrors——
 * 错误率分母只含稳态操作总数。窗口边界按失败发生时刻判定;
 * 窗口关闭的判定是"隧道重连 + 第一次 health.check 成功",之后失败的
 * 操作一律计为稳态错误(系统自称健康,失败即真错)。
 */
export class ErrorLedger {
  constructor() {
    this.windows = [];
    this.steadyErrors = [];
    this.windowFailures = [];
    this.steadyOps = 0;
  }
  openWindow(reason) {
    const win = { reason, openedAt: Date.now(), closedAt: null, failures: 0 };
    this.windows.push(win);
    return win;
  }
  closeWindow(win) {
    win.closedAt = Date.now();
  }
  inWindow(at = Date.now()) {
    return this.windows.some((win) => win.openedAt <= at && (win.closedAt === null || at <= win.closedAt));
  }
  /** 操作成功计一次稳态操作(窗口内的成功也计数——分母是全量稳态尝试)。 */
  recordSuccess() {
    this.steadyOps += 1;
  }
  /**
   * 操作失败归类。返回 'window' | 'steady'。
   * 调用方负责把 error 截短;这里只存 message 头 160 字符。
   */
  recordFailure(operation, error, at = Date.now()) {
    const message = String(error?.message ?? error).slice(0, 320);
    if (this.inWindow(at)) {
      this.windowFailures.push({ operation, at, message });
      const win = this.windows[this.windows.length - 1];
      if (win) win.failures += 1;
      return 'window';
    }
    this.steadyErrors.push({ operation, at, message });
    return 'steady';
  }
  /**
   * 整周期失败归类(多步操作的诚实语义):若周期生命周期 [cycleStart, at]
   * 与任一重连窗口有交集,整周期是崩溃窗口牺牲品——createSession 在 kill 前
   * 几毫秒返回成功,但 initialCommand 由 host-service 在 shell 就绪后键入,
   * 进程一死键入永远不发生;等待跨窗的超时因此不可能成功。这类失败记
   * windowFailures(tainted)且不进稳态分子/分母。完全在窗口外的周期失败
   * 才计稳态错误——若重连后传输根本不恢复,后续在窗外启动的周期全部失败,
   * 照样暴露,无法被窗口语义掩盖。
   */
  recordCycleFailure(operation, error, cycleStart, at = Date.now()) {
    const message = String(error?.message ?? error).slice(0, 320);
    const win = this.windows.find((w) => w.openedAt <= at && (w.closedAt === null || w.closedAt >= cycleStart));
    if (win) {
      this.windowFailures.push({ operation, at, message, tainted: true });
      win.failures += 1;
      return 'window';
    }
    this.steadyErrors.push({ operation, at, message });
    return 'steady';
  }
  summary() {
    return {
      steadyOps: this.steadyOps,
      steadyErrors: this.steadyErrors.length,
      steadyErrorRate: this.steadyOps > 0 ? +(this.steadyErrors.length / this.steadyOps).toFixed(5) : null,
      windowFailures: this.windowFailures.length,
      windows: this.windows.map((win) => ({
        reason: win.reason,
        openedAt: win.openedAt,
        closedAt: win.closedAt,
        durationMs: win.closedAt === null ? null : win.closedAt - win.openedAt,
        failures: win.failures,
      })),
      steadyErrorSample: this.steadyErrors.slice(0, 10),
    };
  }
}
