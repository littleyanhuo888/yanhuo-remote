// Wave 4 controld 场景专用基建(新增独立文件,不改既有 lib)。
// 启动真实 controld 二进制 + 真实 SQLite + 随机 loopback 端口,并提供
//  sign-up/sign-in/JWT 交换与 tRPC 错误解构辅助。
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { makeTempRoot, ensureDir, freePort, waitFor, sleep } from './env.mjs';
import { buildGoBinary } from './binaries.mjs';
import { supervise, tailLog } from './procs.mjs';
import { ControlClient } from './controlClient.mjs';

/**
 * 启动真实 controld。flags 形状来自 yanhuo-remote-v2/cmd/controld/main.go:
 * -addr/-data/-public-url/-relay-url/-mode(local)。
 */
export async function startControldRuntime(label) {
  const root = makeTempRoot(label);
  const dataDir = ensureDir(join(root, 'controld-data'));
  const binDir = ensureDir(join(root, 'bin'));
  const binary = buildGoBinary('controld', binDir);
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const proc = supervise({
    command: binary,
    args: [
      '-addr', `127.0.0.1:${port}`,
      '-data', dataDir,
      '-public-url', baseUrl,
      '-relay-url', baseUrl,
      '-mode', 'local',
    ],
    env: {
      // 本地模式总会 seed admin;显式随机密码避免依赖/记录进程生成的随机密码。
      YH_CONTROLD_ADMIN_PASSWORD: `e2e-admin-${randomUUID()}`,
      // 场景退出 kill 时不让 graceful drain 预算拖慢;运行路径仍是真实 HTTP/SQLite。
      YH_CONTROLD_DRAIN_TIMEOUT_MS: '500',
    },
    label: `${label}-controld`,
  });

  try {
    await waitFor(async () => {
      try {
        const response = await fetch(`${baseUrl}/healthz`);
        if (!response.ok) return false;
        const body = await response.json();
        return body?.ok === true && body?.service === 'yanhuo-control';
      } catch {
        return false;
      }
    }, { timeoutMs: 15000, intervalMs: 100, label: `${label} controld healthz` });
  } catch (error) {
    await proc.kill();
    throw new Error(`${error.message}\ncontrold stdout tail:\n${tailLog(proc.stdout())}\ncontrold stderr tail:\n${tailLog(proc.stderr())}`);
  }

  return {
    root,
    dataDir,
    dbPath: join(dataDir, 'control.db'),
    port,
    baseUrl,
    proc,
    client() { return new ControlClient(baseUrl); },
    async close() { await proc.kill(); },
  };
}

/**
 * controld 事实:sign-up/email 只创建用户(不带 token),必须再 sign-in;
 * sign-in 返回的是 opaque session token。/v2/control 与 /hosts/ 的用户身份
 * 路径校验 RS256 control JWT(另存在独立 chat-relay HMAC 凭证),所以这里
 * 再用 /api/auth/token 真实兑换 JWT 并切换 client.jwt。
 */
export async function signUpSignInAndJwt(client, { email, password, name }) {
  const signUp = await client.signUp(email, password, name);
  const signIn = await client.signIn(email, password);
  const sessionToken = client.jwt;
  const tokenResponse = await client.api('/api/auth/token', { method: 'POST' });
  if (!tokenResponse.ok || typeof tokenResponse.json?.token !== 'string') {
    throw new Error(`JWT exchange failed (${tokenResponse.status}): ${tokenResponse.text.slice(0, 200)}`);
  }
  client.jwt = tokenResponse.json.token;
  return {
    user: signIn?.user ?? signUp?.user,
    signUpUser: signUp?.user ?? null,
    sessionToken,
    jwt: client.jwt,
  };
}

/** 解析 controlClient.controlTrpc 抛出的 tRPC/HTTP 错误为可断言形状。 */
export function controlErrorDetails(error) {
  const json = error?.trpcError?.json ?? {};
  const data = json?.data ?? {};
  return {
    transportStatus: error?.status ?? null,
    code: data?.code ?? null,
    httpStatus: data?.httpStatus ?? null,
    message: json?.message ?? error?.message ?? '',
    data,
    raw: error?.trpcError ?? null,
  };
}

export async function captureControlError(promise) {
  try {
    const value = await promise;
    return { value, error: null, details: null };
  } catch (error) {
    return { value: null, error, details: controlErrorDetails(error) };
  }
}

/**
 * 测试夹具写入:controld 当前没有组织邀请/添加成员公开 API(Wave 2 只有
 * updateMemberRole/removeMember),host.addMember 又要求目标已是同 org 成员。
 * 因此 s08 只能在真实 SQLite 中插入这一条 membership 夹具行;被测状态变迁
 * (host.addMember/host.checkAccess)仍全部走真实 HTTP/tRPC。
 */
export async function insertOrganizationMembershipFixture(dbPath, { organizationId, userId, role = 'member' }) {
  let lastError = null;
  for (let attempt = 0; attempt < 30; attempt++) {
    let db = null;
    try {
      db = new DatabaseSync(dbPath);
      db.exec('PRAGMA busy_timeout = 5000');
      db.prepare('INSERT INTO organization_members(organization_id,user_id,role,created_at) VALUES(?,?,?,?)')
        .run(organizationId, userId, role, Date.now());
      db.close();
      return;
    } catch (error) {
      lastError = error;
      try { db?.close(); } catch { /* ignore close failure */ }
      if (!/locked|busy/i.test(String(error?.message ?? error))) throw error;
      await sleep(100);
    }
  }
  throw lastError ?? new Error('insert organization membership fixture failed');
}
