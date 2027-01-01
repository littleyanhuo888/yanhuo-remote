// S3:回合中 Steering——工具真实运行期间注入 steer,下一 step 的 LLM 请求必须
// 带上 steering 指令文本(位置在工具结果之后),且后续产出符合被注入的指令。
// 实现形态:直接(非 daemon)ACP;第一个 step 是真实慢速 run_command
// (powershell Start-Sleep ~2.5s),在 tool_call in_progress 窗口内注入 steering;
// mock LLM 按请求内容分支:只有请求里出现 steering 用户消息才写 steered.txt,
// 否则产出哨兵文本(注入丢失即失败)。
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempRoot, ensureDir, waitFor } from '../lib/env.mjs';
import { startMockModelServer, openAiChatTextSse, openAiChatToolCallSse } from '../lib/mockLlm.mjs';
import { ensureYanhuoCli } from '../lib/binaries.mjs';
import { AcpE2EClient } from '../lib/acpClient.mjs';
import { assert, assertEqual, assertIncludes } from '../lib/assert.mjs';

const STEER_TEXT = 'S03_STEER write steered.txt with exact content';
const STEERED_CONTENT = 'steered output v1\n';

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

function journalEvents(home, sessionId) {
  const file = join(home, 'sessions', sessionId, 'events.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

export default async function s03() {
  const root = makeTempRoot('s03');
  const cwd = ensureDir(join(root, 'cwd'));
  const home = ensureDir(join(root, 'home'));
  mkdirSync(join(root, 'bin-out'), { recursive: true });
  const yanhuo = ensureYanhuoCli(join(root, 'bin-out'));

  const modelServer = await startMockModelServer((request) => {
    const messages = request.body?.messages ?? [];
    const toolResults = messages.filter((message) => message.role === 'tool');
    const steered = messages.some(
      (message) => message.role === 'user' && String(message.content ?? '').startsWith(STEER_TEXT),
    );
    if (toolResults.length === 0) {
      // step 1:真实慢速工具——powershell Start-Sleep,创造真实的"工具运行中"窗口。
      return {
        sse: openAiChatToolCallSse([{
          id: 'call-s03-slow',
          name: 'run_command',
          arguments: { command: "Start-Sleep -Milliseconds 2500; Write-Output 'slow step done'", timeout_ms: 15000 },
        }], { usage: { prompt_tokens: 12, completion_tokens: 5 } }),
      };
    }
    if (toolResults.length === 1) {
      // step 2:只有 steering 文本出现在 wire 上才写文件;否则产出失败哨兵。
      if (steered) {
        return {
          sse: openAiChatToolCallSse([{
            id: 'call-s03-write',
            name: 'write_file',
            arguments: { path: 'steered.txt', content: STEERED_CONTENT },
          }], { usage: { prompt_tokens: 30, completion_tokens: 6 } }),
        };
      }
      return { sse: openAiChatTextSse('STEERING_MISSING_SENTINEL', { usage: { prompt_tokens: 30, completion_tokens: 4 } }) };
    }
    return { sse: openAiChatTextSse(steered ? 'STEERED_PATH_COMPLETE' : 'STEERING_MISSING_SENTINEL', { usage: { prompt_tokens: 40, completion_tokens: 4 } }) };
  });
  writeMockProviderConfig(home, modelServer.baseUrl);

  const client = new AcpE2EClient(yanhuo, ['acp'], {
    cwd,
    env: {
      YANHUO_CODER_HOME: home,
      YANHUO_CODER_MAX_STEPS: '8',
    },
  });
  await client.request('initialize', { protocolVersion: 2, clientCapabilities: {} }, 20000);
  const created = await client.request('session/new', { cwd, mcpServers: [] }, 15000);
  const sessionId = created.sessionId;

  await client.request('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: 'S03_START run the slow step first' }],
  }, 15000);
  const running = await client.waitForUpdate('state_update', (update) => update.state === 'running', 15000);
  const turnId = String(running?._meta?.turnId ?? '');
  assert(turnId, 'running state_update must carry turnId');

  // 等工具真的进入执行态,再在运行窗口内注入 steering。
  await client.waitForUpdate('tool_call', (update) => update.status === 'in_progress' && update.name === 'run_command', 15000);
  const steering = await client.request('_session/steering', {
    sessionId,
    prompt: [{ type: 'text', text: STEER_TEXT }],
    _meta: { steering: { idleBehavior: 'promptRequired', expectedTurnId: turnId } },
  }, 10000);
  assertEqual(steering?.outcome, 'injected', 'mid-turn steering must be injected');
  assertEqual(steering?.turnId, turnId, 'steering must bind to the running turn');
  assert(typeof steering?.injectionId === 'string', 'steering must return injectionId');

  await client.waitForIdle((update) => update.stopReason === 'end_turn', 25000);

  // ── 产物断言:steered.txt 必须按注入指令产出(内容精确) ──
  const steeredFile = join(cwd, 'steered.txt');
  assert(existsSync(steeredFile), 'steered.txt must exist — steering failed to steer' );
  assertEqual(readFileSync(steeredFile, 'utf8'), STEERED_CONTENT, 'steered.txt content must be exactly what the steer ordered');

  // ── wire 断言:第二个 LLM 请求里 steering 用户消息必须位于工具结果之后 ──
  assertEqual(modelServer.requests.length, 3, 'exactly three model round trips');
  const secondMessages = modelServer.requests[1]?.body?.messages ?? [];
  const steeringIndexes = secondMessages.flatMap((message, index) => (
    message.role === 'user' && String(message.content ?? '').startsWith(STEER_TEXT) ? [index] : []
  ));
  assertEqual(steeringIndexes.length, 1, 'steering text must appear exactly once in the post-tool request');
  const toolIndex = secondMessages.findIndex((message) => message.role === 'tool');
  assert(toolIndex >= 0, 'post-tool request must contain the tool result');
  assert(steeringIndexes[0] > toolIndex, `steering message (index ${steeringIndexes[0]}) must come after the tool result (index ${toolIndex})`);

  // ── ACP 面断言:steering echo 恰好一次;turn 只有一次 running(未重开新 turn) ──
  const steeringEchoes = client.updatesOfKind('user_message')
    .filter((update) => JSON.stringify(update.content ?? []).includes('S03_STEER'));
  assertEqual(steeringEchoes.length, 1, 'exactly one steering user_message echo');
  const runningUpdates = client.updatesOfKind('state_update').filter((update) => update.state === 'running');
  assertEqual(runningUpdates.length, 1, 'steering must not start a new turn');

  // ── 最终文本走了 steering 分支(哨兵未触发) ──
  const finalText = client.updatesOfKind('agent_message_chunk').map((update) => String(update?.content?.text ?? '')).join('');
  assertIncludes(finalText, 'STEERED_PATH_COMPLETE', 'final agent text must come from the steered branch');

  // ── 持久化断言:journal 恰好一条 turn.steered 且绑定同一 turn/injection ──
  const rows = journalEvents(home, sessionId);
  const steeredRows = rows.filter((row) => row.kind === 'turn.steered');
  assertEqual(steeredRows.length, 1, 'journal must contain exactly one turn.steered');
  assertEqual(steeredRows[0]?.data?.turnId, turnId, 'journaled steering must bind the running turn');
  assertEqual(steeredRows[0]?.data?.injectionId, steering.injectionId, 'journaled injectionId must match the ack');

  client.kill();
  await waitFor(() => client.closed, { label: 'acp client exited', timeoutMs: 8000 }).catch(() => undefined);
  await modelServer.close();
  return {
    sessionId,
    turnId,
    injectionId: steering.injectionId,
    steeringPosition: `user message index ${steeringIndexes[0]} after tool result index ${toolIndex}`,
    artifact: 'steered.txt written with exact steered content',
    modelRequests: modelServer.requests.length,
  };
}
