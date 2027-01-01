// S1(重建场景):daemon-backed ACP v2 断连重连增量恢复。
// 原始需求文本因 transcript 截断不可考;按最强证据重建为:
// 客户端断开后用 cursor/afterSeq 重连,只收增量事件(无全量重放、无重复、
// replay-before-response ordering 正确)。
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempRoot, ensureDir, waitFor } from '../lib/env.mjs';
import { startMockModelServer, openAiChatTextSse } from '../lib/mockLlm.mjs';
import { ensureYanhuoCli } from '../lib/binaries.mjs';
import { AcpE2EClient } from '../lib/acpClient.mjs';
import { assert, assertEqual, assertIncludes, assertNotIncludes } from '../lib/assert.mjs';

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

function startDaemonAcpClient(yanhuo, home, cwd) {
  return new AcpE2EClient(yanhuo, ['acp', '--daemon'], {
    cwd,
    env: {
      YANHUO_CODER_HOME: home,
      YANHUO_CODER_MAX_STEPS: '8',
    },
  });
}

export default async function s01() {
  const root = makeTempRoot('s01');
  const cwd = ensureDir(join(root, 'cwd'));
  const home = ensureDir(join(root, 'home'));
  mkdirSync(join(root, 'bin-out'), { recursive: true });
  const yanhuo = ensureYanhuoCli(join(root, 'bin-out'));

  const modelServer = await startMockModelServer((request) => {
    const text = JSON.stringify(request.body);
    const answer = text.includes('SECOND_PROMPT_MARKER') ? 'second answer' : 'first answer';
    return { sse: openAiChatTextSse(answer, { usage: { prompt_tokens: 10, completion_tokens: 4 } }) };
  });
  writeMockProviderConfig(home, modelServer.baseUrl);

  // ── 第一回合:daemon-backed 客户端,跑一个 turn,全量 resume 拿 cursor ──
  const client1 = startDaemonAcpClient(yanhuo, home, cwd);
  const init = await client1.request('initialize', { protocolVersion: 2, clientCapabilities: {} });
  // daemon 模式必须广告增量恢复能力
  assert(
    init?._meta?.yanhuo?.incrementalResume?.afterSeq === true || init?._meta?.yanhuo?.incrementalResume?.cursor === true,
    `daemon ACP must advertise incrementalResume, got: ${JSON.stringify(init?._meta?.yanhuo)}`,
  );
  const created = await client1.request('session/new', { cwd, mcpServers: [] });
  assert(typeof created?.sessionId === 'string', 'session/new must return sessionId');

  await client1.request('session/prompt', {
    sessionId: created.sessionId,
    prompt: [{ type: 'text', text: 'FIRST_PROMPT_MARKER' }],
  });
  await client1.waitForIdle((update) => update.stopReason === 'end_turn', 30000);

  const full = await client1.request('session/resume', { sessionId: created.sessionId, cwd });
  const fullCursor = full?._meta?.yanhuo?.cursor;
  assert(fullCursor, 'full resume must carry cursor meta');
  assertEqual(fullCursor.incremental, false, 'first resume without cursor must be full replay');
  assertEqual(fullCursor.fallback, 'full_replay', 'first resume must declare full_replay fallback');
  assert(typeof fullCursor.lastSeq === 'number', 'cursor must carry numeric lastSeq');
  const firstSeq = fullCursor.lastSeq;

  // ── 第二个 turn 后断开客户端(模拟崩溃/断连) ──
  await client1.request('session/prompt', {
    sessionId: created.sessionId,
    prompt: [{ type: 'text', text: 'SECOND_PROMPT_MARKER' }],
  });
  await client1.waitForIdle((update) => update.stopReason === 'end_turn', 30000);
  client1.kill(); // 硬杀——daemon 必须存活并保持会话状态

  // ── 重连:新客户端进程,cursor 增量 resume ──
  const client2 = startDaemonAcpClient(yanhuo, home, cwd);
  await client2.request('initialize', { protocolVersion: 2, clientCapabilities: {} });
  const incremental = await client2.request('session/resume', {
    sessionId: created.sessionId,
    cwd,
    cursor: { seq: firstSeq },
  });
  const incCursor = incremental?._meta?.yanhuo?.cursor;
  assertEqual(incCursor?.incremental, true, 'cursor resume must be incremental');
  assert(!incCursor?.fallback, 'incremental resume must not declare fallback');
  assert(incCursor?.lastSeq > firstSeq, `lastSeq must advance beyond ${firstSeq}, got ${incCursor?.lastSeq}`);

  // 增量内容断言:只见 SECOND,不见 FIRST(无全量重放)
  const replayedText = JSON.stringify(client2.frames.map((f) => f.params ?? {}));
  assertIncludes(replayedText, 'SECOND_PROMPT_MARKER', 'incremental replay must include post-cursor content');
  assertNotIncludes(replayedText, 'FIRST_PROMPT_MARKER', 'incremental replay must NOT re-replay pre-cursor content');

  // ordering:最后一个 replay update 必须早于 resume response
  let lastReplayIndex = -1;
  let responseIndex = -1;
  client2.frames.forEach((frame, index) => {
    if (frame.method === 'session/update') lastReplayIndex = index;
    if (frame.id != null && !frame.method
      && frame.result?._meta?.yanhuo?.cursor?.incremental === true) {
      if (responseIndex === -1) responseIndex = index;
    }
  });
  assert(lastReplayIndex >= 0, 'must have replay updates');
  assert(responseIndex > lastReplayIndex, `resume response (frame ${responseIndex}) must come AFTER replay (frame ${lastReplayIndex})`);

  // 重复性断言:SECOND 的用户消息在增量里恰好一次
  const secondUserCount = client2.updatesOfKind('user_message')
    .filter((u) => JSON.stringify(u.content ?? []).includes('SECOND_PROMPT_MARKER')).length;
  assertEqual(secondUserCount, 1, 'post-cursor user message must appear exactly once (no duplicates)');

  client2.kill();
  await modelServer.close();
  return {
    firstSeq,
    incrementalLastSeq: incCursor.lastSeq,
    replayOrdering: 'response-after-replay verified',
    duplicates: 'none',
  };
}
