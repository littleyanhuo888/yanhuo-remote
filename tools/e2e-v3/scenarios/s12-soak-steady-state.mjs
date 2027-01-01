// S12:5 分钟稳态与并发压测(Soak Test)。
// 持续并发跑多会话流式终端输出、周期性重连隧道(进程级重启 host-service,
// pty-daemon 按生产设计存活并被 adopt)、周期性创建/清理终端与 chat-v3 子代理
// 会话、轮询诊断指标;全程 ProcessSampler 采样 controld/host-service/pty-daemon
// /yanhuo 进程,断言无持续内存暴涨、句柄增长有界、稳态错误率为 0。
//
// 错误率语义(合同要求显式记录):
//   - 重连窗口 = 从 host-service 进程被杀 → 新 generation 隧道重连 + 首次
//     health.check 成功。窗口内失败的隧道依赖操作是【预期】失败,记
//     windowFailures 不计入错误率;窗口外任何失败计入 steadyErrors。
//   - 整周期污点语义:多步操作周期(create→wait→kill)的生命周期若与任一
//     窗口有交集,整周期是崩溃窗口牺牲品(实证:createSession 在 kill 前
//     毫秒级返回成功,但 initialCommand 由 host-service 在 shell 就绪后键入
//     ——进程一死键入永不发生,跨窗等待的 marker 必超时)。污点周期失败计
//     windowFailures(tainted),不进稳态分子/分母;完全在窗外的周期失败才
//     计稳态错误。传输若重连后不恢复,后续窗外周期照样全灭,无法被掩盖。
//   - controld 直连面(/healthz、host.list)在窗口内也不允许失败——controld
//     全程不重启,它的失败永远是稳态错误。
//
// 降级与夹具诚实记录:
//   - workspace 行是直接插入真实 host.db 的夹具(session 型、无 project,
//     worktree 指向真实 temp 目录)——host-service 没有无项目 session 工作区
//     的公开创建 API;与 s08 org membership 夹具同模式。除此之外一切被测行为
//     全部走真实 隧道+tRPC+PTY+CLI 进程,零 mock 被测系统。
//   - mock LLM 只替代外部付费模型 API(本仓 e2e 惯例,同 s01);yanhuo CLI、
//     host-service、controld、pty-daemon 全部真实进程。
//   - chat-v3 回合完成以真实 WS stream 的 text delta 判定;getItems 只用于
//     读取 nested subagent 的持久化完成证据。终端 PTY 与 chat-v3 WS 同时承担
//     多会话流式输出负载。
//
// 时长可用 S12_DURATION_MS 覆盖(开发期短跑),默认 300000ms(5 分钟)。
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assert, assertIncludes } from '../lib/assert.mjs';
import { sleep, waitFor } from '../lib/env.mjs';
import { startMockModelServer, openAiChatTextSse, openAiChatToolCallSse } from '../lib/mockLlm.mjs';
import { ProcessSampler } from '../lib/procSampler.mjs';
import { ChatStreamClient, chatStreamUrl } from '../lib/mobileCloudHarness.mjs';
import {
  startSoakControlPlane,
  startSoakHostService,
  insertSessionWorkspaceFixture,
  writeMockCoderHome,
  killProcessTreeLess,
  findPidsByCommandLine,
  forceKillPids,
  ptyDaemonPipeHash,
  ErrorLedger,
} from '../lib/soakHarness.mjs';

function envInt(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.floor(value);
}
function envBool(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return !['0', 'false', 'no'].includes(raw.toLowerCase());
}

const DURATION_MS = envInt('S12_DURATION_MS', 300_000);
const RECONNECT_INTERVAL_MS = envInt('S12_RECONNECT_INTERVAL_MS', 60_000);
const TERMINAL_WORKERS = envInt('S12_TERMINAL_WORKERS', 3);
const SAMPLE_INTERVAL_MS = envInt('S12_SAMPLE_INTERVAL_MS', 5_000);
const DIAG_INTERVAL_MS = envInt('S12_DIAG_INTERVAL_MS', 3_000);
const CHAT_ENABLED = envBool('S12_CHAT_ENABLED', true);
const CHAT_WORKERS = envInt('S12_CHAT_WORKERS', 2);
const YANHUO_USE_DAEMON = envBool('S12_YANHUO_DAEMON', true);

function jitter(base, spread) {
  return base + Math.floor(Math.random() * spread);
}

/**
 * waitFor 的可观测版:超时报错携带最近几次尝试的真实结果(false / threw:…),
 * 而不是 waitFor 原版粘滞的 lastError——原版的报错会把窗口内的首次 throw
 * 误报为超时时刻的状态,掩盖"传输已恢复但内容缺失"与"传输根本没恢复"的
 * 区别,而这正是 soak 证据最需要区分的两种情形。
 */
async function waitForObserved(predicate, { timeoutMs, intervalMs, label }) {
  const start = Date.now();
  const deadline = start + timeoutMs;
  const attempts = [];
  while (Date.now() < deadline) {
    const at = Date.now();
    try {
      if (await predicate()) return;
      attempts.push(`+${at - start}ms:false`);
    } catch (error) {
      attempts.push(`+${at - start}ms:threw:${String(error?.message ?? error).slice(0, 90)}`);
    }
    if (attempts.length > 5) attempts.shift();
    await sleep(intervalMs);
  }
  throw new Error(`waitFor timeout (${label}, ${timeoutMs}ms) — recent: ${attempts.join(' | ') || 'no-attempts'}`);
}

export default async function s12() {
  const startedAt = Date.now();
  const stack = await startSoakControlPlane('s12soak');

  // mock LLM:父会话首轮确定性调用真实 delegate_subagent 工具;子代理是独立
  // yanhuo runtime session,吃到 S12SUBTASK 后回 S12SUBPONG;父会话收到 tool
  // result 后再回 S12CHATPONG。这样既保留 pong 完成判定,也真实执行周期性
  // 子代理创建/完成清理,而不是只创建普通 chat session。每个请求记录精确时间
  // 戳——事后可判定失败回合到底有没有把 prompt 送达模型。
  const modelRequestLog = [];
  const subagentEvidence = {
    delegations: 0,
    childModelTurns: 0,
    parentFinalModelTurns: 0,
  };
  const modelServer = await startMockModelServer((request) => {
    const messages = request.body?.messages ?? [];
    const serializedMessages = JSON.stringify(messages);
    const text = JSON.stringify(request.body ?? {});
    const ping = text.match(/S12CHATPING-([A-Za-z0-9-]+)/);
    const isSubagentChild = serializedMessages.includes('You are an exploration subagent');
    modelRequestLog.push({
      at: Date.now(),
      count: request.count,
      ping: ping?.[1] ?? null,
      kind: isSubagentChild ? 'subagent-child' : (messages.some((message) => message?.role === 'tool') ? 'parent-after-tool' : 'parent-initial'),
    });
    if (isSubagentChild) {
      subagentEvidence.childModelTurns += 1;
      const subtask = serializedMessages.match(/S12SUBTASK-([A-Za-z0-9-]+)/);
      return {
        sse: openAiChatTextSse(`S12SUBPONG-${subtask?.[1] ?? 'unknown'}`, {
          usage: { prompt_tokens: 9, completion_tokens: 4 },
        }),
      };
    }
    if (messages.some((message) => message?.role === 'tool')) {
      subagentEvidence.parentFinalModelTurns += 1;
      const answer = ping ? `S12CHATPONG-${ping[1]}` : 'soak-generic-answer';
      return { sse: openAiChatTextSse(answer, { usage: { prompt_tokens: 12, completion_tokens: 5 } }) };
    }
    subagentEvidence.delegations += 1;
    const subtag = ping?.[1] ?? `unknown-${request.count}`;
    return {
      sse: openAiChatToolCallSse([{
        id: `s12-delegate-${request.count}`,
        name: 'delegate_subagent',
        arguments: {
          task: `S12SUBTASK-${subtag} inspect the soak workspace and reply with one short finding`,
          role: 'explore',
          title: 's12 soak subagent probe',
        },
        argumentChunks: 3,
      }], { usage: { prompt_tokens: 12, completion_tokens: 4 } }),
    };
  });
  writeMockCoderHome(stack.coderHome, modelServer.baseUrl);

  const ledger = new ErrorLedger();
  const counters = {
    terminalCycles: 0,
    terminalSessionsCreated: 0,
    terminalStreamBytesPeak: 0,
    fsCycles: 0,
    diagPolls: 0,
    chatCycles: 0,
    chatTurnsCompleted: 0,
    chatStreamPongs: 0,
    chatStreamEnvelopes: 0,
    chatSubagentToolCallsCompleted: 0,
    reconnects: 0,
    recoveryLatenciesMs: [],
    adoptedSessionsAfterRestart: [],
    modelRequestsServed: 0,
  };

  // ── generation 1 ──
  let generation = 0;
  let current = await startSoakHostService(stack, {
    logLabel: 's12-hs-gen1',
    useDaemon: YANHUO_USE_DAEMON,
  });
  generation = 1;
  // 保留所有 generation 的进程句柄:supervise 只在内存里攒日志,进程死后
  // 仍可提取——收尾时把关键错误行带进证据,支撑 502/代理失败的事后归因。
  const allHsHandles = [{ generation, hs: current.hs }];

  // host.db 迁移完成后插入 session 工作区夹具(重试容忍 SQLite busy)。
  await waitFor(() => {
    try {
      const db = new DatabaseSync(stack.hostDbPath, { readOnly: true });
      const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='workspaces'").all();
      db.close();
      return rows.length === 1;
    } catch {
      return false;
    }
  }, { timeoutMs: 15000, intervalMs: 200, label: 'host.db workspaces table ready' });
  const workspaceId = insertSessionWorkspaceFixture(stack.hostDbPath, {
    worktreePath: stack.worktree,
    name: 's12-soak-ws',
  });

  // ── 采样器:固定轨 controld;动态轨 host-service(分 generation 标签)、
  // pty-daemon、yanhuo——后两者按命令行扫描解析 pid,缓存到消失为止。 ──
  const sampler = new ProcessSampler();
  sampler.track(stack.control.proc.pid, 'controld');
  sampler.track(current.hs.proc.pid, 'hostsvc-gen1');
  const pipeHash = ptyDaemonPipeHash(stack.identity.orgId, stack.appHome);
  let ptyDaemonPid = null;
  let yanhuoPid = null;
  const pidEvents = [];
  function resolveDynamicPids() {
    if (!ptyDaemonPid) {
      const pids = findPidsByCommandLine(`superset-ptyd-${pipeHash}`);
      if (pids.length > 0) {
        ptyDaemonPid = pids[0];
        pidEvents.push({ at: Date.now(), kind: 'pty-daemon-found', pid: ptyDaemonPid, all: pids });
      }
    } else {
      const pids = findPidsByCommandLine(`superset-ptyd-${pipeHash}`);
      if (!pids.includes(ptyDaemonPid)) {
        pidEvents.push({ at: Date.now(), kind: 'pty-daemon-lost', pid: ptyDaemonPid, seen: pids });
        ptyDaemonPid = pids[0] ?? null;
        if (ptyDaemonPid) pidEvents.push({ at: Date.now(), kind: 'pty-daemon-found', pid: ptyDaemonPid, all: pids });
      }
    }
    const yanhuoPids = findPidsByCommandLine(stack.yanhuo);
    if (!yanhuoPid && yanhuoPids.length > 0) {
      yanhuoPid = yanhuoPids[0];
      pidEvents.push({ at: Date.now(), kind: 'yanhuo-found', pid: yanhuoPid, all: yanhuoPids });
    } else if (yanhuoPid && !yanhuoPids.includes(yanhuoPid)) {
      pidEvents.push({ at: Date.now(), kind: 'yanhuo-lost', pid: yanhuoPid, seen: yanhuoPids });
      yanhuoPid = yanhuoPids[0] ?? null;
    }
    if (ptyDaemonPid) sampler.track(ptyDaemonPid, 'pty-daemon');
    if (yanhuoPid) sampler.track(yanhuoPid, 'yanhuo');
  }

  let stopped = false;
  const client = stack.identity.client;
  const hostIdOf = () => current.hostId;

  // ── 会话清理注册表:真实客户端会重试清理自己放弃的会话。
  // active=cycle 在途(不许动);orphaned=cycle 结束但 kill 未成功
  // (重连窗口内清理必然失败)——reaper 持续重试直到成功,让会话总量有界,
  // 使 daemon 内存/句柄增长成为真实泄漏信号而非积压假象。
  const sessionRegistry = new Map();
  async function reaperDriver() {
    while (!stopped) {
      for (const [terminalId, entry] of [...sessionRegistry.entries()]) {
        if (entry.state !== 'orphaned') continue;
        try {
          await client.hostRouter(hostIdOf(), 'terminal.killSession', { terminalId, workspaceId });
          sessionRegistry.delete(terminalId);
          counters.reapedSessions = (counters.reapedSessions ?? 0) + 1;
        } catch (error) {
          // NOT_FOUND = 清理目标已达成(会话从未建成或已消亡),不再重试;
          // 其余失败(窗口内 no-host/502 等)下轮再试。
          if (/not found/i.test(String(error?.message ?? error))) {
            sessionRegistry.delete(terminalId);
            counters.reapedSessions = (counters.reapedSessions ?? 0) + 1;
          }
        }
      }
      await sleep(4000);
    }
  }

  // ══ 负载线程 A:终端会话循环(create→流式输出→读→close,经隧道) ══
  async function terminalWorker(workerIndex) {
    while (!stopped) {
      const cycle = `${Date.now().toString(36)}-${workerIndex}-${Math.random().toString(36).slice(2, 6)}`;
      const readyMarker = `READY-${cycle}`;
      const typedMarker = `TYPED-${cycle}`;
      const terminalId = randomUUID();
      const op = `terminal-worker${workerIndex}`;
      const cycleStart = Date.now();
      let cycleOk = false;
      try {
        // terminalId 是客户端铸造的,create 前先登记——即使 create 响应在重连
        // 窗口内丢失(会话可能其实已建),reaper 也能兜底清理。
        sessionRegistry.set(terminalId, { state: 'active', createdAt: Date.now() });
        await client.hostRouter(hostIdOf(), 'terminal.createSession', {
          workspaceId,
          terminalId,
          initialCommand: `echo ${readyMarker}`,
          cols: 100,
          rows: 30,
        });
        counters.terminalSessionsCreated += 1;

        // 流式输出负载:ping 持续输出 + 输入回显,二者并行验证。
        await waitForObserved(async () => {
          const snap = await client.hostRouter(hostIdOf(), 'terminal.snapshot', {
            terminalId, workspaceId, maxLines: 40,
          }, { query: true });
          return JSON.stringify(snap).includes(readyMarker);
        }, { timeoutMs: 20000, intervalMs: 600, label: `${op} ready marker` });

        await client.hostRouter(hostIdOf(), 'terminal.writeInput', {
          terminalId, workspaceId, data: `echo ${typedMarker}\r`,
        });
        await client.hostRouter(hostIdOf(), 'terminal.writeInput', {
          terminalId, workspaceId, data: 'ping -n 4 127.0.0.1\r',
        });

        await waitForObserved(async () => {
          const snap = await client.hostRouter(hostIdOf(), 'terminal.snapshot', {
            terminalId, workspaceId, maxLines: 40,
          }, { query: true });
          return JSON.stringify(snap).includes(typedMarker);
        }, { timeoutMs: 15000, intervalMs: 600, label: `${op} typed marker` });

        // 流式 transcript 单调增长验证(两次采样间输出持续流入)。
        const tx1 = await client.hostRouter(hostIdOf(), 'terminal.transcript', { terminalId, workspaceId }, { query: true });
        await sleep(1400);
        const tx2 = await client.hostRouter(hostIdOf(), 'terminal.transcript', { terminalId, workspaceId }, { query: true });
        const len1 = (tx1?.text ?? '').length;
        const len2 = (tx2?.text ?? '').length;
        if (len2 > counters.terminalStreamBytesPeak) counters.terminalStreamBytesPeak = len2;
        if (len2 < len1) throw new Error(`transcript shrank ${len1} -> ${len2}`);
        if (!((tx2?.text ?? '').includes(readyMarker) && (tx2?.text ?? '').includes(typedMarker))) {
          throw new Error('transcript missing cycle markers');
        }

        const killed = await client.hostRouter(hostIdOf(), 'terminal.killSession', { terminalId, workspaceId });
        if (killed?.status !== 'disposed') throw new Error(`killSession unexpected status: ${JSON.stringify(killed)}`);
        sessionRegistry.delete(terminalId);
        cycleOk = true;
      } catch (error) {
        ledger.recordCycleFailure(op, error, cycleStart);
        // 标记 orphaned 交给 reaper 持续重试(窗口内即时重试大概率仍失败)。
        if (sessionRegistry.has(terminalId)) {
          sessionRegistry.get(terminalId).state = 'orphaned';
          try {
            await client.hostRouter(hostIdOf(), 'terminal.killSession', { terminalId, workspaceId });
            sessionRegistry.delete(terminalId);
          } catch { /* 交给 reaper */ }
        }
      }
      if (cycleOk) {
        ledger.recordSuccess();
        counters.terminalCycles += 1;
      }
      if (!stopped) await sleep(jitter(800, 2200));
    }
  }

  // ══ 负载线程 D:文件读写循环(经隧道) ══
  async function filesystemWorker() {
    while (!stopped) {
      const cycle = randomUUID().slice(0, 8);
      const fileName = `s12-fs-${cycle}.txt`;
      const filePath = join(stack.worktree, fileName);
      const payload = `S12FS-${cycle}-` + 'x'.repeat(4096) + `-end-${cycle}`;
      const op = 'filesystem-worker';
      const cycleStart = Date.now();
      let cycleOk = false;
      try {
        await client.hostRouter(hostIdOf(), 'filesystem.writeFile', {
          workspaceId,
          absolutePath: filePath,
          content: payload,
          options: { create: true, overwrite: true },
        });
        const stat = await client.hostRouter(hostIdOf(), 'filesystem.statPath', { workspaceId, path: filePath });
        if (!stat || stat.isDirectory) throw new Error(`statPath missing written file: ${JSON.stringify(stat)}`);
        const read = await client.hostRouter(hostIdOf(), 'filesystem.readFile', {
          workspaceId, absolutePath: filePath,
        }, { query: true });
        // 线协议事实:readFile 对二进制/未知编码返回 {kind:'bytes', content:base64},
        // 文本则 {kind:'text', content:明文}——两种都真实,按 kind 解码后比对。
        let text = '';
        if (read?.kind === 'bytes' && typeof read.content === 'string') {
          text = Buffer.from(read.content, 'base64').toString('utf8');
        } else if (typeof read?.content === 'string') {
          text = read.content;
        } else {
          text = read?.text ?? '';
        }
        if (!text.includes(`-end-${cycle}`)) throw new Error(`readFile content mismatch: ${JSON.stringify(read).slice(0, 120)}`);
        await client.hostRouter(hostIdOf(), 'filesystem.deletePath', {
          workspaceId, absolutePath: filePath, permanent: true,
        });
        const gone = await client.hostRouter(hostIdOf(), 'filesystem.statPath', { workspaceId, path: filePath });
        if (gone) throw new Error('deletePath did not remove file');
        cycleOk = true;
      } catch (error) {
        ledger.recordCycleFailure(op, error, cycleStart);
      }
      if (cycleOk) {
        ledger.recordSuccess();
        counters.fsCycles += 1;
      }
      if (!stopped) await sleep(jitter(500, 1500));
    }
  }

  // ══ 负载线程 C:诊断轮询 ══
  // controld 直连面永远不允许失败(它不重启);host 隧道面窗口感知。
  const relayDiagnostics = { activeStreamsPeak: 0, activeStreamsLast: -1, onlineViews: 0 };
  // 活跃终端会话数时间线:pty-daemon 内存增长必须对照真实存活会话数判读——
  // 若会话数有界而内存线性爬坡,是真实泄漏;若同步起伏,是负载成本而非泄漏。
  const liveSessionsTimeline = [];
  async function diagnosticsWorker() {
    while (!stopped) {
      // controld /healthz —— 硬要求,窗口内外失败都算稳态错误
      try {
        const response = await fetch(`${stack.control.baseUrl}/healthz`, { signal: AbortSignal.timeout(5000) });
        if (!response.ok) throw new Error(`healthz HTTP ${response.status}`);
        const body = await response.json();
        if (body?.ok !== true) throw new Error(`healthz body not ok: ${JSON.stringify(body).slice(0, 80)}`);
        ledger.recordSuccess();
      } catch (error) {
        ledger.steadyErrors.push({ operation: 'controld-healthz', at: Date.now(), message: String(error?.message ?? error).slice(0, 160) });
      }
      // controld /api/health(合同点名端点:database 连通性)—— 同样硬要求
      try {
        const response = await fetch(`${stack.control.baseUrl}/api/health`, { signal: AbortSignal.timeout(5000) });
        if (!response.ok) throw new Error(`/api/health HTTP ${response.status}`);
        const body = await response.json();
        if (body?.ok !== true || body?.database !== 'ok') throw new Error(`/api/health body bad: ${JSON.stringify(body).slice(0, 80)}`);
        ledger.recordSuccess();
      } catch (error) {
        ledger.steadyErrors.push({ operation: 'controld-api-health', at: Date.now(), message: String(error?.message ?? error).slice(0, 160) });
      }
      // controld 直连 tRPC host.list —— 同样硬要求
      try {
        const rows = await client.controlTrpc('host.list', { organizationId: stack.identity.orgId }, { query: true });
        if (!Array.isArray(rows)) throw new Error('host.list did not return array');
        ledger.recordSuccess();
      } catch (error) {
        ledger.steadyErrors.push({ operation: 'controld-host.list', at: Date.now(), message: String(error?.message ?? error).slice(0, 160) });
      }
      // relay 诊断面:activeStreams/online/recentConnections —— 硬要求
      // (controld 直连),并记录 activeStreams 作为 relay 流泄漏信号。
      try {
        const response = await client.api(`/api/mobile/hosts/${encodeURIComponent(hostIdOf())}/diagnostics`);
        if (!response.ok) throw new Error(`diagnostics HTTP ${response.status}: ${(response.text ?? '').slice(0, 80)}`);
        const activeStreams = Number(response.json?.activeStreams ?? -1);
        relayDiagnostics.activeStreamsLast = activeStreams;
        if (activeStreams > relayDiagnostics.activeStreamsPeak) relayDiagnostics.activeStreamsPeak = activeStreams;
        if (response.json?.online === true) relayDiagnostics.onlineViews += 1;
        ledger.recordSuccess();
      } catch (error) {
        ledger.steadyErrors.push({ operation: 'controld-relay-diagnostics', at: Date.now(), message: String(error?.message ?? error).slice(0, 160) });
      }
      // host 隧道面 health.check —— 窗口感知
      try {
        const health = await client.hostRouter(hostIdOf(), 'health.check', undefined, { query: true });
        if (health?.status !== 'ok') throw new Error(`health.check status: ${JSON.stringify(health).slice(0, 80)}`);
        ledger.recordSuccess();
      } catch (error) {
        ledger.recordFailure('host-health.check', error);
      }
      // host 隧道面 terminal.list —— 窗口感知;会话数进证据时间线
      try {
        const list = await client.hostRouter(hostIdOf(), 'terminal.list', {}, { query: true });
        const count = Array.isArray(list?.sessions) ? list.sessions.length : -1;
        liveSessionsTimeline.push({ at: Date.now(), liveSessions: count });
        ledger.recordSuccess();
      } catch (error) {
        ledger.recordFailure('host-terminal.list', error);
      }
      counters.diagPolls += 1;
      if (!stopped) await sleep(DIAG_INTERVAL_MS);
    }
  }

  // ══ 负载线程 E:chat-v3 子代理会话循环(create→WS stream→prompt→close) ══
  // 默认两个并发 worker:覆盖“并发会话流式输出”,同时每个会话内部真实
  // delegate_subagent。activeChatStreams 只用于 teardown 兜底,正常路径每轮
  // 必关 WS,防止 socket/句柄被测试自身伪造成泄漏。
  const activeChatStreams = new Set();
  async function chatWorker(workerIndex) {
    let seq = 0;
    while (!stopped) {
      seq += 1;
      const tag = `w${workerIndex}-${seq}-${randomUUID().slice(0, 6)}`;
      const op = 'chat-worker';
      const cycleStart = Date.now();
      let cycleOk = false;
      let sessionId = null;
      let stream = null;
      try {
        const created = await client.chatV3(hostIdOf(), 'createSession', {
          commandId: randomUUID(),
          workspaceId,
          harness: 'yanhuo-coder-acp',
          // delegate_subagent 是 subagent 权限动作;soak 无人值守,必须与 s11
          // 一样显式 bypassPermissions,否则首个子代理会停在真实审批上。
          modeId: 'bypassPermissions',
        });
        sessionId = created?.sessionId;
        if (!sessionId) throw new Error(`createSession no sessionId: ${JSON.stringify(created)}`);

        // 真实 WS stream 先行订阅,再发 prompt;完成判定用流上的 text delta,
        // 不是 getItems 轮询。票据走真实一次性 /api/auth/ws-ticket。
        const ticket = await client.wsTicket();
        stream = await ChatStreamClient.connect(chatStreamUrl(stack.control.baseUrl, hostIdOf(), sessionId, { ticket }), `s12 chat-v3 stream ${tag}`);
        activeChatStreams.add(stream);

        await client.chatV3(hostIdOf(), 'prompt', {
          commandId: randomUUID(),
          sessionId,
          clientId: 's12-soak',
          content: [{ type: 'text', text: `S12CHATPING-${tag} reply briefly` }],
        });
        const pong = `S12CHATPONG-${tag}`;
        const streamedText = () => stream.envelopes
          .map((envelope) => envelope.delta)
          .filter((delta) => delta?.type === 'text')
          .map((delta) => delta.append)
          .join('');
        await stream.waitForEnvelope(
          () => streamedText().includes(pong),
          `chat-v3 WS text stream pong ${tag}`,
          75_000,
        );
        counters.chatStreamPongs += 1;
        counters.chatStreamEnvelopes += stream.envelopes.length;
        activeChatStreams.delete(stream);
        await stream.close();
        stream = null;

        // 子代理证据读 durable journal:delegate_subagent 的父 tool_call 必须
        // 已进入 completed;nestedSubagents=true 防止运行时隐藏子代理内部 items。
        let subagentCalls = [];
        await waitForObserved(async () => {
          const items = await client.chatV3(hostIdOf(), 'getItems', { sessionId, limit: 300, nestedSubagents: true }, { query: true });
          subagentCalls = (items?.envelopes ?? [])
            .map((envelope) => envelope.event?.item)
            .filter((item) => item?.kind === 'tool_call' && item.subagent === true);
          return subagentCalls.some((item) => item.status === 'completed');
        }, {
          timeoutMs: 10_000,
          intervalMs: 500,
          label: `completed delegate_subagent durable item ${tag}`,
        });
        const completedSubagentCalls = subagentCalls.filter((item) => item.status === 'completed');
        counters.chatSubagentToolCallsCompleted += completedSubagentCalls.length;
        counters.chatTurnsCompleted += 1;
        await client.chatV3(hostIdOf(), 'closeSession', { sessionId, commandId: randomUUID(), userClosed: true });
        sessionId = null;
        cycleOk = true;
      } catch (error) {
        ledger.recordCycleFailure(op, error, cycleStart);
        if (stream) {
          activeChatStreams.delete(stream);
          try { await stream.close(); } catch { /* best effort */ }
          stream = null;
        }
        if (sessionId) {
          try {
            await client.chatV3(hostIdOf(), 'closeSession', { sessionId, commandId: randomUUID(), userClosed: true });
          } catch { /* best effort */ }
        }
      }
      if (cycleOk) {
        ledger.recordSuccess();
        counters.chatCycles += 1;
      }
      if (!stopped) await sleep(jitter(4000, 6000));
    }
  }

  // ══ 负载线程 B:周期性隧道重连(进程级重启 host-service) ══
  // pty-daemon 按生产设计在 host-service 死后存活,新 generation adopt;
  // host.ensure 幂等重注册,隧道自动重连。窗口从 kill 开到首个 health.check 成功。
  async function reconnectDriver() {
    // 首轮先让系统稳定一个间隔。
    await sleep(RECONNECT_INTERVAL_MS);
    while (!stopped) {
      const win = ledger.openWindow('host-service process restart');
      const oldProc = current.hs.proc;
      const genLabel = generation;
      try {
        await killProcessTreeLess(oldProc.pid);
        await Promise.race([oldProc.exited, sleep(8000)]);
        // 跑期结束的瞬间重连到一半:不再拉起新 generation(拉了也是立刻被
        // teardown 杀,还引入晚 spawn daemon 与清理扫描的竞态)。
        if (stopped) {
          ledger.closeWindow(win);
          break;
        }
        generation += 1;
        const genName = `s12-hs-gen${generation}`;
        current = await startSoakHostService(stack, {
          logLabel: genName,
          useDaemon: YANHUO_USE_DAEMON,
        });
        allHsHandles.push({ generation, hs: current.hs });
        sampler.track(current.hs.proc.pid, `hostsvc-gen${generation}`);
        // 窗口关闭判定:隧道重连后 health.check 连续 3 次成功(间隔 500ms)。
        // 单次成功太乐观——relay 的 make-before-break 替换在 host 侧自报
        // connected 之后仍有短暂的 502  settling,连续成功才代表瞬态结束。
        const recoveryStart = Date.now();
        let recovered = false;
        let consecutive = 0;
        while (Date.now() - recoveryStart < 30_000 && !stopped) {
          try {
            const health = await client.hostRouter(current.hostId, 'health.check', undefined, { query: true });
            if (health?.status === 'ok' && health?.tunnelConnected === true) {
              consecutive += 1;
              if (consecutive >= 3) {
                recovered = true;
                break;
              }
            } else {
              consecutive = 0;
            }
          } catch { /* 窗口内预期失败,静默重试 */ consecutive = 0; }
          await sleep(500);
        }
        ledger.closeWindow(win);
        if (!recovered && stopped) {
          // 跑期结束的瞬间重连到一半:recovery 循环因 stopped 退出,既不是
          // 恢复失败也不是恢复成功——shutdown 伪影,不计账。
        } else if (!recovered) {
          ledger.steadyErrors.push({ operation: 'reconnect-recovery', at: Date.now(), message: `gen${generation} did not recover within 30s of restart` });
        } else {
          counters.reconnects += 1;
          counters.recoveryLatenciesMs.push(Date.now() - recoveryStart);
          // adopt 证据:重连后 terminal.list 应仍列出重启前存活的部分会话。
          try {
            const list = await client.hostRouter(current.hostId, 'terminal.list', {}, { query: true });
            counters.adoptedSessionsAfterRestart.push({
              generation: generation,
              liveSessions: Array.isArray(list?.sessions) ? list.sessions.length : -1,
            });
          } catch { /* evidence best-effort */ }
        }
      } catch (error) {
        ledger.closeWindow(win);
        ledger.steadyErrors.push({ operation: 'reconnect-driver', at: Date.now(), message: String(error?.message ?? error).slice(0, 160) });
      }
      if (!stopped) await sleep(jitter(RECONNECT_INTERVAL_MS - 10_000, 15_000));
      void genLabel;
    }
  }

  // ══ 采样线程:每 5s 一轮,动态解析 daemon/yanhuo pid ══
  async function samplerDriver() {
    while (!stopped) {
      try {
        resolveDynamicPids();
        await sampler.sample();
      } catch { /* 单轮采样失败不致命,下轮继续 */ }
      await sleep(SAMPLE_INTERVAL_MS);
    }
    // 收尾再补一轮,保证末尾窗口数据。
    try {
      resolveDynamicPids();
      await sampler.sample();
    } catch { /* best effort */ }
  }

  // ── 全体并发开跑 ──
  const workers = [
    ...Array.from({ length: TERMINAL_WORKERS }, (_, index) => terminalWorker(index)),
    filesystemWorker(),
    diagnosticsWorker(),
    reconnectDriver(),
    samplerDriver(),
    reaperDriver(),
  ];
  if (CHAT_ENABLED) {
    for (let index = 0; index < CHAT_WORKERS; index++) workers.push(chatWorker(index + 1));
  }

  await sleep(DURATION_MS);
  stopped = true;
  // 给在途 cycle 一点收尾时间,然后不等了——worker 循环看 stopped 退出。
  await sleep(4000);
  const settled = await Promise.allSettled(workers.map((worker) => Promise.race([worker, sleep(20_000)])));
  void settled;

  // ══ 分析 ═
  const analysis = sampler.analyze();
  const series = sampler.series();

  // 平台期判断(analyze 之外的自有判断):40-60% 窗口均值 vs 末 15% 窗口均值。
  // 内存若在下半程仍线性爬坡,末段会显著高于中段;平稳则比值 ≈1。
  function plateauRatio(label) {
    const points = series.map((point) => point[label]?.rssBytes).filter((v) => typeof v === 'number' && v > 0);
    if (points.length < 10) return null;
    const midStart = Math.floor(points.length * 0.4);
    const midEnd = Math.floor(points.length * 0.6);
    const tailStart = Math.floor(points.length * 0.85);
    const mid = points.slice(midStart, midEnd);
    const tail = points.slice(tailStart);
    if (!mid.length || !tail.length) return null;
    const midAvg = mid.reduce((a, b) => a + b, 0) / mid.length;
    const tailAvg = tail.reduce((a, b) => a + b, 0) / tail.length;
    return +(tailAvg / midAvg).toFixed(3);
  }
  function seriesSummary(label) {
    const points = series.map((point) => point[label]).filter(Boolean);
    if (!points.length) return null;
    const rss = points.map((point) => point.rssBytes);
    const handles = points.map((point) => point.handleCount || 0);
    const threads = points.map((point) => point.threadCount || 0);
    return {
      samples: points.length,
      firstRss: rss[0],
      lastRss: rss[rss.length - 1],
      peakRss: Math.max(...rss),
      firstHandles: handles[0],
      lastHandles: handles[handles.length - 1],
      peakHandles: Math.max(...handles),
      firstThreads: threads[0],
      lastThreads: threads[threads.length - 1],
      peakThreads: Math.max(...threads),
    };
  }

  // 采样时间线摘要(报告硬性要求:真实 5 分钟跑的采样数据摘要)。
  // 每轮一行:相对秒 + 各进程 RSS MB / 句柄数,压缩到证据可携带。
  function sampleTimeline() {
    const t0 = series[0]?.at ?? 0;
    return series.map((point) => {
      const row = { t: Math.round((point.at - t0) / 1000) };
      for (const label of ['controld', 'pty-daemon', 'yanhuo']) {
        const sample = point[label];
        if (sample) row[label] = `${Math.round(sample.rssBytes / 1048576)}MB/${sample.handleCount ?? 0}h`;
      }
      for (const key of Object.keys(point)) {
        if (key.startsWith('hostsvc-gen') && point[key]) {
          row[key] = `${Math.round(point[key].rssBytes / 1048576)}MB/${point[key].handleCount ?? 0}h`;
        }
      }
      return row;
    });
  }

  // host-service 分 generation 的内存走势(同 generation 内才可比)。
  function hostGenerations() {
    const out = {};
    for (const key of Object.keys(series[0] ?? {}).concat(Object.keys(series[series.length - 1] ?? {}))) {
      // labels are dynamic; iterate all keys below instead
    }
    const labels = new Set();
    for (const point of series) for (const key of Object.keys(point)) if (key.startsWith('hostsvc-gen')) labels.add(key);
    for (const label of labels) {
      const points = series.map((point) => point[label]).filter(Boolean);
      if (points.length >= 3) {
        const head = points.slice(0, Math.max(1, Math.floor(points.length * 0.3)));
        const tail = points.slice(-Math.max(1, Math.floor(points.length * 0.3)));
        const headAvg = head.reduce((a, p) => a + p.rssBytes, 0) / head.length;
        const tailAvg = tail.reduce((a, p) => a + p.rssBytes, 0) / tail.length;
        out[label] = {
          samples: points.length,
          headAvgRss: Math.round(headAvg),
          tailAvgRss: Math.round(tailAvg),
          growthRatio: +(tailAvg / headAvg).toFixed(3),
          peakRss: Math.max(...points.map((p) => p.rssBytes)),
        };
      } else if (points.length > 0) {
        out[label] = { samples: points.length, note: 'too few samples for trend' };
      }
    }
    return out;
  }

  const ledgerSummary = ledger.summary();
  const elapsedMs = Date.now() - startedAt;
  counters.modelRequestsServed = modelServer.requests?.length ?? 0;

  // host-service 分 generation 日志事后提取:重点抓隧道代理失败/错误行,
  // 为稳态错误(如空 body 502 = 本地 loopback fetch 失败)提供产品侧口供。
  function harvestHsLogs() {
    const interesting = /HTTP proxy failed|\[host-service[^\]]*\]\s*(error|warn)|\bERROR\b|unhandled|panic|listen EADDRINUSE/i;
    const out = {};
    for (const { generation: gen, hs } of allHsHandles) {
      try {
        const text = `${hs.proc.stdout()}\n${hs.proc.stderr()}`;
        const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
        const hits = lines.filter((line) => interesting.test(line)).slice(0, 12);
        out[`gen${gen}`] = {
          totalLines: lines.length,
          interesting: hits.map((line) => line.slice(0, 200)),
          tail: lines.slice(-4).map((line) => line.slice(0, 200)),
        };
      } catch {
        out[`gen${gen}`] = { note: 'log extraction failed' };
      }
    }
    return out;
  }

  // ══ 清理(先记证据再清场,顺序:worker 已停→最后 generation 整树杀→
  // 孤儿 pty-daemon 按管道哈希精确杀→孤儿 yanhuo 按 temp 二进制路径精确杀→controld) ══
  async function teardown() {
    await Promise.all([...activeChatStreams].map((stream) => stream.close().catch(() => {})));
    activeChatStreams.clear();
    try { await current.hs.proc.kill(); } catch { /* best effort */ }
    // 两轮扫描,间隔 2s:重连末期 bootstrap 中的 daemon 可能在首轮扫描后才
    // 出现(实证:run 末尾 spawn 的 ptyd 曾逃逸单轮扫描成为孤儿)。
    forceKillPids(findPidsByCommandLine(`superset-ptyd-${pipeHash}`));
    forceKillPids(findPidsByCommandLine(stack.yanhuo));
    await sleep(2000);
    forceKillPids(findPidsByCommandLine(`superset-ptyd-${pipeHash}`));
    forceKillPids(findPidsByCommandLine(stack.yanhuo));
    try { await stack.control.proc.kill(); } catch { /* best effort */ }
    // mock model server 的 listener 会撑住事件循环——不关它 node 进程永不退出
    // (实证:dev/final run 完成后 driver 进程空转悬挂)。必须显式 close。
    try { await modelServer.close(); } catch { /* best effort */ }
  }

  // ══ 断言 ═
  const failures = [];
  function check(condition, message) {
    if (!condition) failures.push(message);
  }

  const controldAnalysis = analysis.controld;
  const ptyAnalysis = analysis['pty-daemon'];
  const plateau = {
    controld: plateauRatio('controld'),
    ptyDaemon: plateauRatio('pty-daemon'),
  };

  // 1) 稳态错误率硬合同:0
  check(ledgerSummary.steadyErrors === 0,
    `steady-state errors must be 0, got ${ledgerSummary.steadyErrors}: ${JSON.stringify(ledgerSummary.steadyErrorSample)}`);

  // 2) controld 内存:analyze growthRatio < 1.5 且下半程未线性爬坡(plateau < 1.25)
  check(Boolean(controldAnalysis), 'controld must have enough samples for analyze()');
  if (controldAnalysis) {
    check(controldAnalysis.growthRatio === null || controldAnalysis.growthRatio < 1.5,
      `controld rss growthRatio ${controldAnalysis.growthRatio} must be < 1.5`);
    check(controldAnalysis.handleGrowth < 150,
      `controld handle growth ${controldAnalysis.handleGrowth} must be < 150`);
  }
  if (plateau.controld !== null) {
    check(plateau.controld < 1.25, `controld plateau ratio ${plateau.controld} must be < 1.25 (no second-half linear ramp)`);
  }

  // 3) pty-daemon(整 run 存活,终端 PTY 的真正持有者):同样的有界判据
  if (ptyAnalysis) {
    check(ptyAnalysis.growthRatio === null || ptyAnalysis.growthRatio < 1.5,
      `pty-daemon rss growthRatio ${ptyAnalysis.growthRatio} must be < 1.5`);
    check(ptyAnalysis.handleGrowth < 200,
      `pty-daemon handle growth ${ptyAnalysis.handleGrowth} must be < 200`);
  } else {
    failures.push('pty-daemon was never sampled — daemon tracking broken');
  }
  if (plateau.ptyDaemon !== null) {
    check(plateau.ptyDaemon < 1.25, `pty-daemon plateau ratio ${plateau.ptyDaemon} must be < 1.25`);
  }

  // 4) 负载有效性:各线程确实跑了足够周期(按 run 时长缩放阈值)
  const minutes = DURATION_MS / 60_000;
  check(counters.terminalCycles >= Math.floor(4 * minutes),
    `terminal cycles ${counters.terminalCycles} too few for ${minutes}min run`);
  check(counters.fsCycles >= Math.floor(8 * minutes),
    `fs cycles ${counters.fsCycles} too few for ${minutes}min run`);
  check(counters.diagPolls >= Math.floor(8 * minutes),
    `diag polls ${counters.diagPolls} too few for ${minutes}min run`);
  if (CHAT_ENABLED) {
    check(counters.chatCycles >= 1, `chat cycles must complete at least once, got ${counters.chatCycles}`);
    check(counters.chatStreamPongs >= 1,
      `chat-v3 WS streamed pongs must complete at least once, got ${counters.chatStreamPongs}`);
    check(counters.chatSubagentToolCallsCompleted >= 1,
      `delegate_subagent tool calls must complete at least once, got ${counters.chatSubagentToolCallsCompleted}`);
    check(subagentEvidence.childModelTurns >= 1,
      `subagent child model traffic must be observed at least once, got ${subagentEvidence.childModelTurns}`);
  }

  // 5) 重连确实发生且恢复(5 分钟 ≥3 次;短跑按比例)。jitter 会推迟最后一次
  // 重连越过终点线,所以期望数保守取 floor - 2。
  const expectedReconnects = Math.max(1, Math.floor(DURATION_MS / RECONNECT_INTERVAL_MS) - 2);
  check(counters.reconnects >= expectedReconnects,
    `reconnects ${counters.reconnects} must be >= ${expectedReconnects}`);
  // 重连窗口确实造成了预期内失败——证明窗口语义被真实执行而不是空转
  // (软证据:不硬断言次数,但摘要里必须可见)。

  const evidence = {
    durationMs: DURATION_MS,
    elapsedMs,
    config: {
      terminalWorkers: TERMINAL_WORKERS,
      reconnectIntervalMs: RECONNECT_INTERVAL_MS,
      sampleIntervalMs: SAMPLE_INTERVAL_MS,
      chatEnabled: CHAT_ENABLED,
      chatWorkers: CHAT_WORKERS,
      yanhuoUseDaemon: YANHUO_USE_DAEMON,
    },
    errorSemantics: 'tunnel-dependent failures inside a reconnect window (kill -> tunnel reconnected + consecutive health.check ok) are EXPECTED and excluded from error rate. Multi-step cycles whose lifetime overlaps any window are crash-window casualties (tainted): counted as windowFailures, excluded from both numerator and denominator — e.g. createSession can return success milliseconds before the kill while the initialCommand (typed by host-service after shell boot) is never typed, so no post-recovery wait can ever observe its marker. Cycles entirely outside windows count as steady state: if the transport never truly recovers, all post-window cycles still fail and expose it. controld direct endpoints (/healthz, /api/health, host.list, relay diagnostics) are hard requirements at all times since controld never restarts.',
    counters,
    ledger: ledgerSummary,
    relayDiagnostics,
    liveSessions: {
      timeline: liveSessionsTimeline.slice(0, 140).map((entry) => ({
        t: Math.round((entry.at - startedAt) / 1000),
        n: entry.liveSessions,
      })),
      peak: liveSessionsTimeline.reduce((max, entry) => Math.max(max, entry.liveSessions), 0),
      last: liveSessionsTimeline.length ? liveSessionsTimeline[liveSessionsTimeline.length - 1].liveSessions : -1,
    },
    memory: {
      analyze: analysis,
      plateau,
      series: {
        controld: seriesSummary('controld'),
        ptyDaemon: seriesSummary('pty-daemon'),
        yanhuo: seriesSummary('yanhuo'),
      },
      hostServiceGenerations: hostGenerations(),
    },
    pidEvents: pidEvents.slice(0, 30),
    sampleCount: series.length,
    sampleTimeline: sampleTimeline(),
    hostServiceLogs: harvestHsLogs(),
    subagentEvidence: {
      ...subagentEvidence,
      journalCompletedToolCalls: counters.chatSubagentToolCallsCompleted,
      cleanupSemantics: 'foreground delegate_subagent sessions reach a terminal/completed state before the parent turn completes; parent chat session is then closed through real chat-v3 closeSession',
    },
    modelRequests: modelRequestLog.slice(0, 80).map((entry) => ({
      t: Math.round((entry.at - startedAt) / 1000),
      count: entry.count,
      ping: entry.ping,
      kind: entry.kind,
    })),
    failuresBeforeAssert: failures,
  };

  await teardown();

  if (failures.length > 0) {
    const error = new Error(`s12 soak assertions failed:\n- ${failures.join('\n- ')}\nevidence: ${JSON.stringify(evidence).slice(0, 3500)}`);
    error.evidence = evidence;
    throw error;
  }

  assertIncludes(JSON.stringify(evidence.counters), 'reconnects', 'evidence must carry reconnect count');
  assert(ledgerSummary.steadyErrorRate === 0, `steady error rate must be exactly 0, got ${ledgerSummary.steadyErrorRate}`);
  return evidence;
}
