// controld 进程/身份/宿主登记的 e2e 公共装配。只组合既有 lib,不改变任何被测代码。
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureDir, freePort, waitFor, sleep } from './env.mjs';
import { buildGoBinary } from './binaries.mjs';
import { supervise } from './procs.mjs';
import { ControlClient } from './controlClient.mjs';

export function buildControldBinary(root) {
  const binDir = ensureDir(join(root, 'bin'));
  return buildGoBinary('controld', binDir);
}

export async function startControld({
  binary,
  dataDir,
  homeDir,
  port,
  label = 'controld',
  extraEnv = {},
}) {
  ensureDir(dataDir);
  ensureDir(homeDir);
  const publicUrl = `http://127.0.0.1:${port}`;
  const proc = supervise({
    command: binary,
    args: [
      '-addr', `127.0.0.1:${port}`,
      '-data', dataDir,
      '-public-url', publicUrl,
      '-relay-url', publicUrl,
      '-mode', 'local',
    ],
    env: {
      HOME: homeDir,
      USERPROFILE: homeDir,
      // Windows 上 Go 的 os.UserHomeDir 以 USERPROFILE 为准;两个都写,跨平台一致。
      ...extraEnv,
    },
    label,
  });
  const client = new ControlClient(publicUrl);
  try {
    await waitFor(async () => {
      try {
        const response = await fetch(`${publicUrl}/healthz`);
        return response.ok;
      } catch {
        return false;
      }
    }, { timeoutMs: 12000, intervalMs: 80, label: `${label} healthz` });
  } catch (error) {
    // 启动失败不能留下孤儿 controld(尤其 Windows 上 Go 进程不随 node 退出)。
    await proc.kill();
    throw error;
  }
  return { proc, client, baseUrl: publicUrl, port };
}

export async function allocateControlPort() {
  return freePort();
}

/** 注册+登录,并把 client.jwt 换成 controld 签名 JWT(host 隧道必须用它)。 */
export async function createControlIdentity(baseUrl, emailPrefix = 'e2e') {
  const client = new ControlClient(baseUrl);
  const email = `${emailPrefix}-${Date.now()}-${Math.random().toString(16).slice(2)}@example.com`;
  const password = 'e2e-password-123';
  await client.signUp(email, password, 'e2e');
  await client.signIn(email, password);
  const sessionToken = client.jwt;
  const tokenResponse = await client.api('/api/auth/token');
  if (!tokenResponse.ok || typeof tokenResponse.json?.token !== 'string') {
    throw new Error(`/api/auth/token failed (${tokenResponse.status}): ${tokenResponse.text.slice(0, 200)}`);
  }
  client.jwt = tokenResponse.json.token;
  const orgsResponse = await client.api('/api/auth/organization/list');
  if (!orgsResponse.ok || !Array.isArray(orgsResponse.json) || orgsResponse.json.length === 0) {
    throw new Error(`organization list failed (${orgsResponse.status}): ${orgsResponse.text.slice(0, 200)}`);
  }
  return {
    client,
    email,
    sessionToken,
    jwt: tokenResponse.json.token,
    userId: client.user?.id ?? null,
    orgId: orgsResponse.json[0].id,
  };
}

export async function ensureHost(client, orgId, machineId, name = 'e2e-host') {
  return client.controlTrpc('host.ensure', {
    organizationId: orgId,
    machineId,
    name,
    platform: process.platform === 'win32' ? 'win32' : process.platform,
    installSource: 'dev',
  });
}

export async function hostOnline(client, orgId, machineId) {
  const rows = await client.controlTrpc('host.list', { organizationId: orgId }, { query: true });
  const row = Array.isArray(rows) ? rows.find((item) => item.id === machineId) : null;
  return row?.online === true;
}

export async function waitHostOnline(client, orgId, machineId, online = true, timeoutMs = 10000) {
  await waitFor(async () => (await hostOnline(client, orgId, machineId)) === online, {
    timeoutMs,
    intervalMs: 60,
    label: `host ${machineId} online=${online}`,
  });
}

export async function hardKillAndWait(proc) {
  await proc.kill();
  const exited = await Promise.race([
    proc.exited.then(() => true),
    sleep(2500).then(() => false),
  ]);
  if (!exited) throw new Error(`process ${proc.pid} did not exit after forced kill`);
}

/** 以只读 SQLite 快照读取 bot_inbox/agent_turns;这是断言面,不写数据库。 */
export function readBotSqliteState(dbPath, promptIds) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const inboxStmt = db.prepare('SELECT prompt_id,organization_id,agent_id,session_id,user_id,text,status,attempts,next_retry_at,dead_letter_reason,created_at,updated_at,started_at,finished_at,history,replay_count FROM bot_inbox WHERE prompt_id=?');
    const turnStmt = db.prepare('SELECT id,prompt_id,session_id,agent_id,organization_id,status,input_text,response_text,error,created_at,updated_at,finished_at,execution_kind,execution_mode,execution_machine_id,executor_metadata,input_tokens,output_tokens,error_class FROM agent_turns WHERE prompt_id=?');
    const out = {};
    for (const promptId of promptIds) {
      out[promptId] = {
        inbox: inboxStmt.get(promptId) ?? null,
        turn: turnStmt.get(promptId) ?? null,
      };
    }
    return out;
  } finally {
    db.close();
  }
}
