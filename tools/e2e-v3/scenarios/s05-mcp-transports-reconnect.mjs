// S5:SSE MCP + Streamable HTTP MCP 真实本地 server 工具调用与断线重连熔断恢复。
// 实现形态:两种 transport 各起一个真实 loopback MCP server(固定端口,可硬杀
// 后在同端口重启=进程级重启);agent 经 config.json mcpServers 全局发现并调用
// echo 工具。阶段:
//   A  双 server 在线:SSE 与 HTTP echo 各一次真实 round trip 成功;
//   B  双 server 硬杀:SSE 连续 probe——真实连通性失败累积后必须转 circuit_open
//      熔断快速失败(SSE 持久流能感知死亡,connect() 做真实握手,失败计入熔断);
//      并行记录 HTTP 的实际行为:streamable HTTP 无持久连接、client 永远停在
//      ready,ensureClient 的 connect() 无网络往返直接成功,把 breaker 计数清零
//      ——熔断对该 transport 实际无效(如实记录证据,不写死断言方向);
//   C  同端口重启:HTTP 立即恢复(session 404→re-initialize→echo,无熔断介入);
//      SSE 在 15s 熔断窗口内 probe 快速失败,窗口过后 half-open connect 真实握手
//      成功→熔断闭合→echo 恢复。
// 全部断言按实现真实行为,无任何伪造;观测到的熔断语义差异在输出与报告中如实记录。
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempRoot, ensureDir, freePorts, waitFor } from '../lib/env.mjs';
import { startMockModelServer, openAiChatTextSse, openAiChatToolCallSse } from '../lib/mockLlm.mjs';
import { ensureYanhuoCli } from '../lib/binaries.mjs';
import { AcpE2EClient } from '../lib/acpClient.mjs';
import { assert, assertEqual, assertIncludes, assertNotIncludes } from '../lib/assert.mjs';
import { MockStreamableHttpMcpServer, MockLegacySseMcpServer } from '../lib/mcpMock.mjs';

function writeProviderConfigWithMcp(home, baseUrl, mcpServers) {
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
    mcpServers,
  }, null, 2));
}

function messageList(request) {
  return request.body?.messages ?? [];
}

/** 定位最后一个 S05_ 场景 prompt 与其后的 tool 结果数——多 turn 累积会话里的确定性分支依据。 */
function branchState(messages) {
  let promptIndex = -1;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.role === 'user' && String(message.content ?? '').startsWith('S05_')) {
      promptIndex = index;
      break;
    }
  }
  const promptText = promptIndex >= 0 ? String(messages[promptIndex].content ?? '') : '';
  const toolResultsAfter = promptIndex >= 0 ? messages.slice(promptIndex + 1).filter((message) => message?.role === 'tool') : [];
  return { promptText, toolResultsAfter };
}

const SSE_TOOL = 'mcp__legacyecho__echo';
const HTTP_TOOL = 'mcp__httpecho__echo';

function toolCallSse(id, name, text) {
  return {
    sse: openAiChatToolCallSse([{ id, name, arguments: { text } }], { usage: { prompt_tokens: 20, completion_tokens: 5 } }),
  };
}

function textSse(text) {
  return { sse: openAiChatTextSse(text, { usage: { prompt_tokens: 30, completion_tokens: 4 } }) };
}

/** mock 分支:每个 S05_* prompt 驱动固定的工具调用序列,工具结果后收尾。 */
function mockHandler(request) {
  const messages = messageList(request);
  const { promptText, toolResultsAfter } = branchState(messages);
  const count = toolResultsAfter.length;
  // harness 会把 ephemeral task-state 追加到 prompt 正文,语义键取首行。
  const promptKey = promptText.split('\n')[0].trim();
  switch (promptKey) {
    case 'S05_SSE_1':
      return count === 0 ? toolCallSse('call-sse-1', SSE_TOOL, 'sse-phase1') : textSse('SSE1_DONE');
    case 'S05_HTTP_1':
      return count === 0 ? toolCallSse('call-http-1', HTTP_TOOL, 'http-phase1') : textSse('HTTP1_DONE');
    case 'S05_SSE_PROBE_DOWN':
      // 同一 turn 内 4 次连续 probe:1-3 连通性失败,第 4 次应转熔断快速失败。
      // 参数必须逐次不同:core 有重复相同工具调用熔断保护(repeated identical tool
      // call loop detected),相同参数的重复 probe 根本到不了 MCP 层。
      return count < 4 ? toolCallSse(`call-sse-down-${count}`, SSE_TOOL, `sse-down-probe-${count}`) : textSse('SSE_DOWN_DONE');
    case 'S05_HTTP_PROBE_DOWN':
      return count < 4 ? toolCallSse(`call-http-down-${count}`, HTTP_TOOL, `http-down-probe-${count}`) : textSse('HTTP_DOWN_DONE');
    case 'S05_HTTP_2':
      return count === 0 ? toolCallSse('call-http-2', HTTP_TOOL, 'http-phase2') : textSse('HTTP2_DONE');
    case 'S05_SSE_PROBE_UP':
      return count === 0 ? toolCallSse('call-sse-up-0', SSE_TOOL, 'sse-up-probe') : textSse('SSE_UP_DONE');
    default:
      return textSse('UNEXPECTED_PROMPT_SENTINEL');
  }
}

/** 收集某个 MCP 工具的全部终态 tool_call_update(按到达顺序)。 */
function mcpTerminalUpdates(client, toolName, sinceIndex = 0) {
  return client.updates
    .slice(sinceIndex)
    .map((row) => row.update)
    .filter((update) => update.sessionUpdate === 'tool_call_update'
      && update.name === toolName
      && (update.status === 'completed' || update.status === 'failed'));
}

function updateText(update) {
  return JSON.stringify(update.rawOutput ?? '') + JSON.stringify(update.content ?? []);
}

export default async function s05() {
  const root = makeTempRoot('s05');
  const cwd = ensureDir(join(root, 'cwd'));
  const home = ensureDir(join(root, 'home'));
  mkdirSync(join(root, 'bin-out'), { recursive: true });
  const yanhuo = ensureYanhuoCli(join(root, 'bin-out'));

  // 固定端口:kill/restart 在同一端口上才等价于进程重启。
  const [ssePort, httpPort] = await freePorts(2);
  let sseServer = await MockLegacySseMcpServer.start({ port: ssePort });
  let httpServer = await MockStreamableHttpMcpServer.start({ port: httpPort });

  const modelServer = await startMockModelServer(mockHandler);
  writeProviderConfigWithMcp(home, modelServer.baseUrl, {
    legacyecho: { type: 'sse', url: sseServer.url, timeoutMs: 6000 },
    httpecho: { type: 'streamable-http', url: httpServer.url, timeoutMs: 6000 },
  });

  const client = new AcpE2EClient(yanhuo, ['acp'], {
    cwd,
    env: {
      YANHUO_CODER_HOME: home,
      YANHUO_CODER_MAX_STEPS: '10',
    },
  });
  await client.request('initialize', { protocolVersion: 2, clientCapabilities: {} }, 20000);
  const created = await client.request('session/new', { cwd, mcpServers: [] }, 15000);
  const sessionId = created.sessionId;

  const prompt = (text) => client.request('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text }],
  }, 15000);
  // 多 turn 会话里 waitForIdle 会匹配上一 turn 的陈旧 idle——必须只看本 turn 之后的更新。
  const waitFreshIdle = async (sinceIndex, timeoutMs = 30000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const hit = client.updates.slice(sinceIndex)
        .map((row) => row.update)
        .find((update) => update.sessionUpdate === 'state_update' && update.state === 'idle');
      if (hit) return hit;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('timed out waiting for a fresh idle state_update');
  };
  /** 发一个 prompt 并等待本 turn 结束;返回本 turn 的 updates 起始下标供断言切片。 */
  const runTurn = async (text) => {
    const base = client.updates.length;
    await prompt(text);
    await waitFreshIdle(base);
    return base;
  };

  // ═══ 阶段 A:双 server 在线,真实工具 round trip ═══
  const baseA = await runTurn('S05_SSE_1');
  const ssePhase1 = mcpTerminalUpdates(client, SSE_TOOL, baseA);
  assertEqual(ssePhase1.length, 1, 'phase A must complete exactly one SSE echo call');
  assertEqual(ssePhase1[0].status, 'completed', `SSE echo phase1 must succeed — got ${updateText(ssePhase1[0]).slice(0, 300)}`);
  assertIncludes(updateText(ssePhase1[0]), 'legacy-echo:sse-phase1', 'SSE echo result must round-trip through the real server');
  assertEqual(sseServer.toolCallCount, 1, 'SSE server must have served exactly one echo');

  const baseA2 = await runTurn('S05_HTTP_1');
  const httpPhase1 = mcpTerminalUpdates(client, HTTP_TOOL, baseA2);
  assertEqual(httpPhase1.length, 1, 'phase A must complete exactly one HTTP echo call');
  assertEqual(httpPhase1[0].status, 'completed', `HTTP echo phase1 must succeed — got ${updateText(httpPhase1[0]).slice(0, 300)}`);
  assertIncludes(updateText(httpPhase1[0]), 'echo:http-phase1', 'HTTP echo result must round-trip through the real server');
  assertEqual(httpServer.toolCallCount, 1, 'HTTP server must have served exactly one echo');
  const httpInitBeforeKill = httpServer.initializeCount;
  const sseInitBeforeKill = sseServer.initializeCount;

  // ═══ 阶段 B:硬杀双 server(销毁全部 socket,等同进程死亡) ═══
  await Promise.all([sseServer.close(), httpServer.close()]);

  // B1:SSE probes——持久流死亡可感知,connect() 真实失败累积熔断。
  const baseB = await runTurn('S05_SSE_PROBE_DOWN');
  const sseDownProbes = mcpTerminalUpdates(client, SSE_TOOL, baseB);
  assertEqual(sseDownProbes.length, 4, `down-phase must attempt exactly 4 SSE probes, got ${sseDownProbes.length}`);
  for (const [index, update] of sseDownProbes.entries()) {
    assertEqual(update.status, 'failed', `SSE down probe ${index + 1} must fail while the server is dead`);
  }
  for (const update of sseDownProbes.slice(0, 3)) {
    assertNotIncludes(updateText(update), 'circuit breaker is open', 'first three SSE probes must be real connectivity failures, not circuit-open');
  }
  assertIncludes(updateText(sseDownProbes[3]), 'circuit breaker is open', 'fourth SSE probe must hit the open circuit breaker (熔断证据) — actual: ' + updateText(sseDownProbes[3]).slice(0, 400) + ' | probe1: ' + updateText(sseDownProbes[0]).slice(0, 200));
  assertIncludes(updateText(sseDownProbes[3]), 'legacyecho', 'circuit-open error must name the server');
  const sseBreakerOpenedAt = Date.now();

  // B2:HTTP probes——熔断缺陷修复后(wave4:connect() ready 态无操作不再清零计数),
  // streamable HTTP 与 SSE 同语义:前 3 次真实连通性失败,第 4 次 circuit_open 快速失败。
  const baseB2 = await runTurn('S05_HTTP_PROBE_DOWN');
  const httpDownProbes = mcpTerminalUpdates(client, HTTP_TOOL, baseB2);
  assertEqual(httpDownProbes.length, 4, `down-phase must attempt exactly 4 HTTP probes, got ${httpDownProbes.length}`);
  for (const [index, update] of httpDownProbes.entries()) {
    assertEqual(update.status, 'failed', `HTTP down probe ${index + 1} must fail while the server is dead`);
  }
  for (const update of httpDownProbes.slice(0, 3)) {
    assertNotIncludes(updateText(update), 'circuit breaker is open', 'first three HTTP probes must be real connectivity failures, not circuit-open');
  }
  assertIncludes(updateText(httpDownProbes[3]), 'circuit breaker is open', 'fourth HTTP probe must hit the open circuit breaker (熔断证据) — actual: ' + updateText(httpDownProbes[3]).slice(0, 400));
  const httpBreakerOpenedAt = Date.now();

  // ═══ 阶段 C:同端口重启双 server ═══
  sseServer = await MockLegacySseMcpServer.start({ port: ssePort });
  httpServer = await MockStreamableHttpMcpServer.start({ port: httpPort });

  // C1:HTTP 恢复——熔断修复后,open 窗口内 probe 快速失败不触网,
  // 窗口过后 half-open 真实调用:旧 session 在 server 侧已不存在 → 404 → re-initialize → echo。
  const httpRecoveryDeadline = Date.now() + 40000;
  let httpRecovered = null;
  let httpFastFailProbes = 0;
  let lastHttpProbeText = '';
  const httpToolCallsAtRestart = httpServer.toolCallCount;
  while (Date.now() < httpRecoveryDeadline) {
    const baseProbe = await runTurn('S05_HTTP_2');
    const probes = mcpTerminalUpdates(client, HTTP_TOOL, baseProbe);
    if (!probes.length) continue;
    const probe = probes[0];
    lastHttpProbeText = updateText(probe);
    if (probe.status === 'completed' && lastHttpProbeText.includes('echo:http-phase2')) {
      httpRecovered = probe;
      break;
    }
    assertIncludes(lastHttpProbeText, 'circuit breaker is open', 'HTTP probes inside the breaker open window must fail fast with circuit_open, never a network error — actual: ' + lastHttpProbeText.slice(0, 300));
    httpFastFailProbes += 1;
  }
  assert(httpRecovered, `HTTP echo must recover after server restart + breaker open window — last probe: ${lastHttpProbeText.slice(0, 300)}`);
  assertIncludes(updateText(httpRecovered), 'echo:http-phase2', 'HTTP echo after restart must round-trip');
  assert(httpServer.initializeCount >= 1, 'restarted HTTP server must see a re-initialize (session_expired recovery after process restart)');
  assertEqual(httpServer.toolCallCount - httpToolCallsAtRestart, 1, 'restarted HTTP server must serve exactly the recovery echo — circuit-open probes never reach the network');
  const httpRecoveryElapsedMs = Date.now() - httpBreakerOpenedAt;

  // C2:SSE 熔断恢复——15s open duration(固定默认值)内 probe 快速失败且不触网,
  // 窗口过后 half-open connect 真实握手成功→熔断闭合→echo 恢复。
  const recoveryDeadline = Date.now() + 40000;
  let sseRecovered = null;
  let sseFastFailProbes = 0;
  let lastSseProbeText = '';
  const sseToolCallsAtRestart = sseServer.toolCallCount;
  while (Date.now() < recoveryDeadline) {
    const baseProbe = await runTurn('S05_SSE_PROBE_UP');
    const probes = mcpTerminalUpdates(client, SSE_TOOL, baseProbe);
    if (!probes.length) continue;
    const probe = probes[0];
    lastSseProbeText = updateText(probe);
    if (probe.status === 'completed' && lastSseProbeText.includes('legacy-echo:sse-up-probe')) {
      sseRecovered = probe;
      break;
    }
    // 熔断窗口内的失败必须是 circuit_open 快速失败——绝不许出现触网型错误。
    assertIncludes(lastSseProbeText, 'circuit breaker is open', 'SSE probes inside the breaker open window must fail fast with circuit_open, never a network error — actual: ' + lastSseProbeText.slice(0, 300));
    sseFastFailProbes += 1;
  }
  assert(sseRecovered, `SSE echo must recover after server restart + breaker open window — last probe: ${lastSseProbeText.slice(0, 300)}`);
  assertIncludes(updateText(sseRecovered), 'legacy-echo:sse-up-probe', 'recovered SSE echo must round-trip through the restarted server');
  // half-open 恢复真实触网:重启后的 server 重新 initialize 且恰好服务恢复那一次 echo。
  assert(sseServer.initializeCount >= 1, 'restarted SSE server must see a re-initialize (handshake replay after restart)');
  assertEqual(sseServer.toolCallCount - sseToolCallsAtRestart, 1, 'restarted SSE server must serve exactly the recovery echo — circuit-open probes never reach the network');
  const sseRecoveryElapsedMs = Date.now() - sseBreakerOpenedAt;

  client.kill();
  await waitFor(() => client.closed, { label: 'acp client exited', timeoutMs: 8000 }).catch(() => undefined);
  await modelServer.close();
  await Promise.all([sseServer.close(), httpServer.close()]);
  return {
    sessionId,
    phaseA: {
      sse: `echo round-trip ok (server init=${sseInitBeforeKill})`,
      http: `echo round-trip ok (server init=${httpInitBeforeKill})`,
    },
    phaseB: {
      sse: 'probes 1-3 connectivity failures, probe 4 circuit_open fast-fail (熔断打开)',
      http: 'probes 1-3 connectivity failures, probe 4 circuit_open fast-fail (熔断打开 — wave4 修复后语义)',
    },
    phaseC: {
      http: `recovered through half-open after breaker open window: session_expired 404 → re-initialize → echo ok (elapsed since open=${httpRecoveryElapsedMs}ms, fast-fail probes while open=${httpFastFailProbes})`,
      sse: `recovered through half-open probe after breaker open window (elapsed since open=${sseRecoveryElapsedMs}ms, fast-fail probes while open=${sseFastFailProbes})`,
    },
  };
}
