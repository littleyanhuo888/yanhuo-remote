// S2:双客户端并发审批竞态(daemon 模式多客户端 attach 同一 session)。
// 合同:两个客户端都收到 permission request 竞答;先答生效,后答返回明确
// 已决状态,无重复工具执行。
// 实现形态:
//   - 两个独立 acp --daemon stdio 客户端 attach 同一 daemon session;
//   - mock LLM 返回 run_command(Add-Content 追加一行,文件行数=真实执行次数);
//   - 客户端 A 先答 allow,客户端 B 在 daemon 已决后答 reject(冲突决定);
//   - 原生 daemon 控制面客户端 C 直接 attach 观察 approval.requested/resolved,
//     并以第三响应者身份验证 approval/respond 返回 already_resolved 明确已决状态。
import { mkdirSync, readFileSync, existsSync } from 'node:fs';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempRoot, ensureDir, waitFor } from '../lib/env.mjs';
import { startMockModelServer, openAiChatTextSse, openAiChatToolCallSse } from '../lib/mockLlm.mjs';
import { ensureYanhuoCli } from '../lib/binaries.mjs';
import { AcpE2EClient } from '../lib/acpClient.mjs';
import { assert, assertEqual, assertIncludes } from '../lib/assert.mjs';
import { connectDaemonWhenReady, shutdownDaemonForHome } from '../lib/daemonClient.mjs';

function writeMockProviderConfig(home, baseUrl) {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    version: 3,
    active: { providerId: 'mock', model: 'm', reasoningEffort: 'medium' },
    providers: [{
      id: 'mock',
      name: 'Deterministic local mock',
      protocol: 'openai-chat',
      baseUrl,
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

function startDaemonAcpClient(yanhuo, home, cwd, options) {
  return new AcpE2EClient(yanhuo, ['acp', '--daemon'], {
    cwd,
    env: {
      YANHUO_CODER_HOME: home,
      YANHUO_CODER_MAX_STEPS: '8',
    },
    ...options,
  });
}

function execCountLines(cwd) {
  const file = join(cwd, 'race-count.txt');
  if (!existsSync(file)) return 0;
  return readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => line.trim()).length;
}

export default async function s02() {
  const root = makeTempRoot('s02');
  const cwd = ensureDir(join(root, 'cwd'));
  const home = ensureDir(join(root, 'home'));
  mkdirSync(join(root, 'bin-out'), { recursive: true });
  const yanhuo = ensureYanhuoCli(join(root, 'bin-out'));

  const modelServer = await startMockModelServer((request) => {
    const messages = request.body?.messages ?? [];
    const hasToolResult = messages.some((message) => message.role === 'tool');
    if (!hasToolResult) {
      return {
        sse: openAiChatToolCallSse([{
          id: 'call-race-append',
          name: 'run_command',
          arguments: { command: "Add-Content -Path 'race-count.txt' -Value 'x'", timeout_ms: 15000 },
        }], { usage: { prompt_tokens: 12, completion_tokens: 5 } }),
      };
    }
    return { sse: openAiChatTextSse('race turn complete', { usage: { prompt_tokens: 24, completion_tokens: 5 } }) };
  });
  writeMockProviderConfig(home, modelServer.baseUrl);

  // ── 客户端 A:创建 session ──
  const permissionsA = [];
  const clientA = startDaemonAcpClient(yanhuo, home, cwd, {
    manualPermissions: true,
    onServerRequest: (frame) => {
      if (frame.method === 'session/request_permission') permissionsA.push(frame);
    },
  });
  const initA = await clientA.request('initialize', { protocolVersion: 2, clientCapabilities: {} }, 20000);
  assertEqual(initA?._meta?.yanhuo?.daemon?.available, true, 'client A must be daemon-backed');
  const created = await clientA.request('session/new', { cwd, mcpServers: [] }, 15000);
  const sessionId = created.sessionId;
  assert(typeof sessionId === 'string', 'session/new must return sessionId');

  // ── 客户端 B:独立进程 attach 同一 session ──
  const permissionsB = [];
  const clientB = startDaemonAcpClient(yanhuo, home, cwd, {
    manualPermissions: true,
    onServerRequest: (frame) => {
      if (frame.method === 'session/request_permission') permissionsB.push(frame);
    },
  });
  await clientB.request('initialize', { protocolVersion: 2, clientCapabilities: {} }, 20000);
  const resumed = await clientB.request('session/resume', { sessionId, cwd }, 15000);
  assertEqual(resumed?.sessionId, sessionId, 'client B must resume the same session');

  // ── 原生 daemon 控制面客户端 C:attach 观察审批事件流 ──
  const raw = await connectDaemonWhenReady(home, { clientName: 'e2e-s02-observer' });
  const daemonEvents = [];
  raw.onEvent((event) => daemonEvents.push(event));
  const attach = await raw.request('session/attach', { sessionId, includeLive: true }, 10000);
  assert(typeof attach?.subscriptionId === 'string', 'raw client must attach the session');
  const findDaemonEvent = (predicate) => daemonEvents.find(predicate);
  const waitDaemonEvent = async (predicate, label, timeoutMs = 15000) => {
    await waitFor(() => Boolean(findDaemonEvent(predicate)), { label, timeoutMs, intervalMs: 25 });
    return findDaemonEvent(predicate);
  };

  // ── A 发起 prompt;等待双方 permission request 都到齐(真 fanout) ──
  await clientA.request('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: 'S02_RACE append one line and wait for approval' }],
  }, 15000);
  await waitFor(() => permissionsA.length === 1, { label: 'client A permission request', timeoutMs: 20000 });
  await waitFor(() => permissionsB.length === 1, { label: 'client B permission request', timeoutMs: 20000 });
  const requestedEvent = await waitDaemonEvent(
    (event) => event.kind === 'approval.requested' && event.sessionId === sessionId,
    'approval.requested broadcast',
  );
  const requestId = requestedEvent.data?.requestId;
  assert(typeof requestId === 'string', 'approval.requested must carry requestId');

  // ── 先答(A allow)生效;C 观察到 resolved 后 B 再答 reject(冲突决定,必输) ──
  clientA.approvePermission(permissionsA[0].id, 'allow_once');
  const resolvedEvent = await waitDaemonEvent(
    (event) => event.kind === 'approval.resolved' && event.data?.requestId === requestId,
    'approval.resolved broadcast',
  );
  assertEqual(resolvedEvent.data?.resolution?.allowed, true, 'winning resolution must be the allow decision');
  assertEqual(resolvedEvent.data?.resolution?.scope, 'once', 'winning resolution scope must be once');

  // B 的后答:reject_once——若竞态串行化破损,该决定会撤销/阻断已批准执行。
  clientB.respond(permissionsB[0].id, { outcome: { outcome: 'selected', optionId: 'reject_once' } });

  // ── 第三响应者 C 直接问 daemon:必须拿到明确 already_resolved 已决状态 ──
  const lateRespond = await raw.request('approval/respond', {
    requestId,
    decision: { allowed: false, scope: 'rejected', reason: 'e2e late third responder' },
  }, 10000);
  assertEqual(lateRespond?.status, 'already_resolved', 'late respond must return the explicit already_resolved status');
  assertEqual(lateRespond?.resolution?.allowed, true, 'already_resolved must carry the winning resolution (allowed)');
  assertEqual(lateRespond?.resolution?.scope, 'once', 'already_resolved resolution scope must be once');
  assertEqual(lateRespond?.resolution?.status, 'resolved', 'resolution status must be resolved');

  // ── 双方都看到 turn 完成;工具只执行一次 ──
  await clientA.waitForIdle((update) => update.stopReason === 'end_turn', 25000);
  await clientB.waitForIdle((update) => update.stopReason === 'end_turn', 25000);
  const lines = execCountLines(cwd);
  assertEqual(lines, 1, `tool must execute exactly once despite two answers (race-count.txt lines=${lines})`);
  assertEqual(modelServer.requests.length, 2, 'exactly two model round trips (tool call + final text)');

  // 每个客户端各自只观察到一次工具完成(无双跑双报)。
  for (const [label, client] of [['A', clientA], ['B', clientB]]) {
    const completed = client.updatesOfKind('tool_call_update')
      .filter((update) => update.status === 'completed' && update.name === 'run_command');
    assertEqual(completed.length, 1, `client ${label} must observe exactly one completed run_command`);
  }

  // 冲突的 reject 后答没有改变结果:文件内容仍是单次执行产物。
  const finalContent = readFileSync(join(cwd, 'race-count.txt'), 'utf8');
  assertIncludes(finalContent, 'x', 'execution artifact must exist');

  clientA.kill();
  clientB.kill();
  raw.close();
  await shutdownDaemonForHome(home);
  // 等进程真正退出再返回:Windows 上运行中的 exe 持有文件锁,
  // 提前返回会让 exit 期清理撞上句柄延迟释放。
  await waitFor(() => clientA.closed && clientB.closed, { label: 'acp clients exited', timeoutMs: 8000 }).catch(() => undefined);
  await modelServer.close();
  return {
    sessionId,
    fanout: 'both ACP clients received the same permission request',
    winnerDecision: 'A allow_once',
    loserDecision: 'B reject_once (post-resolution, no effect)',
    lateRespondStatus: lateRespond.status,
    toolExecutions: lines,
    modelRequests: modelServer.requests.length,
    note: 'ACP stdio 层不直接暴露后答方已决状态(facade 吞掉 already_resolved);已决状态在 daemon 控制面 approval/respond 明确返回,scenario 以真实第三客户端验证',
  };
}
