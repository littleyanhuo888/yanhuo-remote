// host-service 真实进程 harness:bun 直跑 TypeScript 源码,对接 controld。
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { supervise } from './procs.mjs';
import { freePort, waitFor } from './env.mjs';

const HOST_SERVICE_DIR = fileURLToPath(
  new URL('../../../yanhuo-desktop/packages/host-service', import.meta.url),
);

/** bun 可执行文件解析:PATH 优先,回退 npm-global 安装位。 */
function resolveBun() {
  const candidates = process.platform === 'win32'
    ? ['C:/npm-global/node_modules/bun/bin/bun.exe']
    : [];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return process.platform === 'win32' ? 'bun.exe' : 'bun';
}

/**
 * 启动真实 host-service。
 * options: { apiUrl, relayUrl, authToken, organizationId, dbDir, logLabel, extraEnv? }
 * 返回 { port, baseUrl, proc, hostDbPath }
 */
export async function startHostService(options) {
  const port = await freePort();
  const hostDbPath = join(options.dbDir, 'host.db');
  const env = {
    SUPERSET_HOST_AUTO_UPDATE: 'false',
    ORGANIZATION_ID: options.organizationId,
    HOST_DB_PATH: hostDbPath,
    HOST_MIGRATIONS_FOLDER: join(HOST_SERVICE_DIR, 'drizzle'),
    SUPERSET_API_URL: options.apiUrl,
    RELAY_URL: options.relayUrl,
    PORT: String(port),
    SUPERSET_HOST_RUN_MODE: 'local',
    SUPERSET_SSH_BRIDGE: 'false',
    // supervise 会 spread process.env;空串覆盖继承的 ELECTRON_RUN_AS_NODE
    // (electron 按 truthiness 判定,空串即关闭;undefined 会被序列化成 "undefined")。
    ELECTRON_RUN_AS_NODE: '',
    ...(options.extraEnv ?? {}),
  };
  if (options.authToken) env.AUTH_TOKEN = options.authToken;

  const proc = supervise({
    command: resolveBun(),
    args: [join(HOST_SERVICE_DIR, 'src', 'serve.ts')],
    cwd: HOST_SERVICE_DIR,
    env,
    label: options.logLabel ?? 'host-service',
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  await waitFor(async () => {
    try {
      const res = await fetch(baseUrl + '/', { signal: AbortSignal.timeout(800) });
      return res.status > 0;
    } catch {
      return false;
    }
  }, 20000, 400).catch(() => false);

  return { port, baseUrl, proc, hostDbPath };
}

/** 等待 host-service 日志出现注册/隧道连接成功标志。 */
export async function waitForTunnelConnected(proc, timeoutMs = 30000) {
  await waitFor(() => {
    const out = proc.stdout() + proc.stderr();
    return out.includes('registered as host') && out.includes('relay:');
  }, timeoutMs, 500);
}
