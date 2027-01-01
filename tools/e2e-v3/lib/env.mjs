// e2e-v3 环境基建:temp dirs、随机端口、进程清理注册表。
// 红线:全部产物在 temp dirs;随机空闲端口;零生产路径;退出前必须清场。
import { mkdtempSync, rmSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';

export const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

const cleanupTasks = [];
let cleanupInstalled = false;

export function installCleanupHandler() {
  if (cleanupInstalled) return;
  cleanupInstalled = true;
  const run = () => {
    for (const task of cleanupTasks.splice(0)) {
      try { task(); } catch { /* 清理尽力而为,不遮蔽主失败 */ }
    }
  };
  process.on('exit', run);
  process.on('SIGINT', () => { run(); process.exit(130); });
  process.on('SIGTERM', () => { run(); process.exit(143); });
}

export function registerCleanup(task) {
  installCleanupHandler();
  cleanupTasks.push(task);
}

/** 创建独立 temp 工作根,e2e 全程的一切 home/db/workspace 都必须在其内。 */
export function makeTempRoot(label) {
  const dir = mkdtempSync(join(tmpdir(), `e2ev3-${label}-`));
  registerCleanup(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 句柄延迟释放容忍 */ }
  });
  return dir;
}

export function ensureDir(path) {
  if (!existsSync(path)) mkdirSync(path, { recursive: true });
  return path;
}

/** 借 OS 分配空闲端口后释放——存在理论竞态但实测足够;调用方需立即占用。 */
export function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

export async function freePorts(count) {
  const ports = [];
  for (let i = 0; i < count; i++) ports.push(await freePort());
  return ports;
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 轮询断言条件,超时即失败——e2e 里禁止裸 sleep 等状态。 */
export async function waitFor(predicate, { timeoutMs = 15000, intervalMs = 100, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      if (await predicate()) return;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(`waitFor timeout (${label}, ${timeoutMs}ms)${lastError ? ` — last error: ${lastError.message}` : ''}`);
}
