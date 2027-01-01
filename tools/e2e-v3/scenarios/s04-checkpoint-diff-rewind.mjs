// S4:Turn Checkpoint 创建→Diff→Rewind 回滚,Git 仓库与非 Git 目录各一组,
// 含外部修改冲突保护。
// 合同事实(源码核验):ACP 协议面不暴露 checkpoint 方法(apps/acp/src/server.ts
// 仅注册 session/* 与 _session/steering);checkpoint 是每个 turn 自动捕获的
// (core:checkpoint.started/completed 先于 turn.completed 落盘),用户面操作为
// CLI `yanhuo checkpoints` / `yanhuo rewind`。因此本场景以真实 ACP turn 驱动
// checkpoint 创建,再以真实 CLI 子进程执行 diff 核查与 rewind 回滚。
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { makeTempRoot, ensureDir, waitFor } from '../lib/env.mjs';
import { startMockModelServer, openAiChatTextSse, openAiChatToolCallSse } from '../lib/mockLlm.mjs';
import { ensureYanhuoCli } from '../lib/binaries.mjs';
import { AcpE2EClient } from '../lib/acpClient.mjs';
import { assert, assertEqual, assertIncludes } from '../lib/assert.mjs';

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

/** 运行真实 yanhuo CLI 子进程并捕获结果(不抛出——exit code 本身是证据)。 */
function runCli(yanhuo, args, env) {
  try {
    const stdout = execFileSync(yanhuo, args, {
      encoding: 'utf8',
      timeout: 30000,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return { code: 0, stdout, stderr: '' };
  } catch (error) {
    return {
      code: typeof error.status === 'number' ? error.status : -1,
      stdout: error.stdout?.toString() ?? '',
      stderr: error.stderr?.toString() ?? '',
    };
  }
}

function runCliJson(yanhuo, args, env) {
  const result = runCli(yanhuo, args, env);
  let json = null;
  try {
    json = JSON.parse(result.stdout.trim());
  } catch { /* 保留 null,由调用方断言 */ }
  return { ...result, json };
}

/** 按 sessionId 过滤的等待——updatesOfKind 会丢失行级 sessionId,多 session 场景必须行级匹配。 */
async function waitForSessionUpdate(client, sessionId, kind, predicate, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = client.updates.find((row) => row.sessionId === sessionId && row.update?.sessionUpdate === kind && predicate(row.update));
    if (found) return found.update;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${kind} in session ${sessionId}`);
}

export default async function s04() {
  const root = makeTempRoot('s04');
  const home = ensureDir(join(root, 'home'));
  mkdirSync(join(root, 'bin-out'), { recursive: true });
  const yanhuo = ensureYanhuoCli(join(root, 'bin-out'));

  const modelServer = await startMockModelServer((request) => {
    const messages = request.body?.messages ?? [];
    const toolResults = messages.filter((message) => message.role === 'tool');
    if (toolResults.length === 0) {
      return {
        sse: openAiChatToolCallSse([{
          id: 'call-s04-modify',
          name: 'write_file',
          arguments: { path: 'existing.txt', content: 'v2 agent content\n' },
        }], { usage: { prompt_tokens: 12, completion_tokens: 5 } }),
      };
    }
    if (toolResults.length === 1) {
      return {
        sse: openAiChatToolCallSse([{
          id: 'call-s04-add',
          name: 'write_file',
          arguments: { path: 'added.txt', content: 'created during turn\n' },
        }], { usage: { prompt_tokens: 20, completion_tokens: 5 } }),
      };
    }
    return { sse: openAiChatTextSse('checkpoint turn complete', { usage: { prompt_tokens: 30, completion_tokens: 4 } }) };
  });
  writeMockProviderConfig(home, modelServer.baseUrl);

  const client = new AcpE2EClient(yanhuo, ['acp'], {
    cwd: root,
    env: {
      YANHUO_CODER_HOME: home,
      YANHUO_CODER_MAX_STEPS: '8',
    },
  });
  await client.request('initialize', { protocolVersion: 2, clientCapabilities: {} }, 20000);

  const cliEnv = { YANHUO_CODER_HOME: home };
  const flows = [];

  // ── 对每种工作区形态跑一次真实 turn,建立 checkpoint ──
  for (const kind of ['plain', 'git']) {
    const cwd = ensureDir(join(root, `cwd-${kind}`));
    writeFileSync(join(cwd, 'existing.txt'), 'v1 baseline content\n');
    writeFileSync(join(cwd, 'keep.txt'), 'untouched control\n');
    if (kind === 'git') {
      execFileSync('git', ['init', '--quiet'], { cwd, stdio: ['ignore', 'ignore', 'ignore'] });
      writeFileSync(join(cwd, '.git', 's04-git-metadata-must-not-move'), 'git internal marker');
    }
    const created = await client.request('session/new', { cwd, mcpServers: [] }, 15000);
    const sessionId = created.sessionId;
    await client.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: `S04_${kind.toUpperCase()} modify existing.txt and create added.txt` }],
    }, 15000);
    const running = await waitForSessionUpdate(client, sessionId, 'state_update', (update) => update.state === 'running' && update?._meta?.turnId, 15000);
    const turnId = String(running._meta.turnId);
    await waitForSessionUpdate(client, sessionId, 'state_update', (update) => update.state === 'idle' && update.stopReason === 'end_turn', 25000);
    // turn.completed 之前 checkpoint.completed 已落盘(core 顺序保证),但 CLI 是独立进程,给文件系统一点一致性窗口。
    flows.push({ kind, cwd, sessionId, turnId });
  }

  // ── 关闭 agent 进程:sessions store 有跨进程 writer-lock 保护
  // (packages/sessions: "session ... is already open by process N"),
  // CLI checkpoints/rewind 要 loadSession 必须等持锁进程退出。
  // 优先 stdin 关闭走优雅退出(释放锁),超时再强杀。 ──
  try {
    client.child.stdin.end();
  } catch { /* already closed */ }
  const gracefulDeadline = Date.now() + 5000;
  while (!client.closed && Date.now() < gracefulDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!client.closed) client.kill();
  await waitFor(() => client.closed, { label: 'acp client exited', timeoutMs: 8000 }).catch(() => undefined);

  // ── checkpoint 创建与 diff 证据(每个工作区) ──
  for (const flow of flows) {
    const { kind, cwd, sessionId, turnId } = flow;
    assertEqual(readFileSync(join(cwd, 'existing.txt'), 'utf8'), 'v2 agent content\n', `${kind}: turn must have written v2`);
    assert(existsSync(join(cwd, 'added.txt')), `${kind}: added.txt must exist after the turn`);

    const listed = runCliJson(yanhuo, ['--home', home, '--cwd', cwd, '--json', 'checkpoints', sessionId], cliEnv);
    assertEqual(listed.code, 0, `${kind}: checkpoints CLI must exit 0 — stderr: ${listed.stderr.slice(0, 300)}`);
    assert(listed.json, `${kind}: checkpoints --json must parse — stdout: ${listed.stdout.slice(0, 300)}`);
    assertEqual(listed.json.count, 1, `${kind}: exactly one checkpoint for the session`);
    const summary = listed.json.checkpoints[0];
    assertEqual(summary.turnId, turnId, `${kind}: checkpoint must be keyed by the turn id`);
    assertEqual(summary.status, 'completed', `${kind}: checkpoint must be completed`);
    assertEqual(summary.diffSummary?.totalChanges, 2, `${kind}: diff must count exactly 2 changes`);
    assertEqual(summary.diffSummary?.modified, 1, `${kind}: diff must count 1 modified`);
    assertEqual(summary.diffSummary?.added, 1, `${kind}: diff must count 1 added`);

    // diff.json 持久化产物:文件级 diff 证据(真实系统落盘 artifact,非 mock)。
    const diffFile = join(summary.checkpointDir, 'diff.json');
    assert(existsSync(diffFile), `${kind}: diff.json must be durable in the checkpoint dir`);
    const diff = JSON.parse(readFileSync(diffFile, 'utf8'));
    assert(diff.modified.includes('existing.txt'), `${kind}: diff.json must list existing.txt as modified`);
    assert(diff.added.includes('added.txt'), `${kind}: diff.json must list added.txt as added`);
    assert(!JSON.stringify(diff.changes).includes('keep.txt'), `${kind}: untouched control file must not be in the diff`);
    flow.checkpointDir = summary.checkpointDir;
  }

  // git 专属:checkpoint 不得触碰 .git 内部。
  const gitFlow = flows.find((flow) => flow.kind === 'git');
  assertEqual(
    readFileSync(join(gitFlow.cwd, '.git', 's04-git-metadata-must-not-move'), 'utf8'),
    'git internal marker',
    'git metadata must be untouched by checkpoint capture',
  );
  assert(!existsSync(join(gitFlow.cwd, '.git', 'objects', 'sha256')), 'checkpoint objects must not be written into .git');

  // ── 每个工作区:dry-run → 外部修改冲突保护 → force 回滚 ──
  for (const flow of flows) {
    const { kind, cwd, sessionId, turnId } = flow;

    // dry-run:报告计划但不改文件。
    const dry = runCliJson(yanhuo, ['--home', home, '--cwd', cwd, '--json', 'rewind', sessionId, turnId, '--dry-run'], cliEnv);
    assertEqual(dry.code, 0, `${kind}: dry-run rewind must exit 0 — stderr: ${dry.stderr.slice(0, 300)}`);
    assertEqual(dry.json?.result?.status, 'planned', `${kind}: dry-run must report planned`);
    assert(dry.json.result.operations.length >= 2, `${kind}: dry-run must plan restore operations`);
    assertEqual(readFileSync(join(cwd, 'existing.txt'), 'utf8'), 'v2 agent content\n', `${kind}: dry-run must not mutate existing.txt`);
    assert(existsSync(join(cwd, 'added.txt')), `${kind}: dry-run must not remove added.txt`);

    // 外部修改:用户对同一文件做了 agent 之外的编辑。
    writeFileSync(join(cwd, 'existing.txt'), 'external user edit\n');

    // 无 force:必须拒绝(conflict),且文件保持外部编辑状态。
    const refused = runCliJson(yanhuo, ['--home', home, '--cwd', cwd, '--json', 'rewind', sessionId, turnId], cliEnv);
    assertEqual(refused.code, 1, `${kind}: conflicted rewind must exit 1`);
    assertEqual(refused.json?.result?.status, 'conflict', `${kind}: rewind after external edit must be conflict`);
    const conflict = refused.json.result.conflicts.find((row) => row.path === 'existing.txt');
    assert(conflict, `${kind}: conflict must name existing.txt`);
    assertEqual(conflict.reason, 'externally_modified', `${kind}: conflict reason must be externally_modified`);
    assertEqual(readFileSync(join(cwd, 'existing.txt'), 'utf8'), 'external user edit\n', `${kind}: refused rewind must not touch the external edit`);
    assert(existsSync(join(cwd, 'added.txt')), `${kind}: refused rewind must not remove added.txt (atomicity)`);

    // force:显式覆盖冲突,恢复 baseline。
    const forced = runCliJson(yanhuo, ['--home', home, '--cwd', cwd, '--json', 'rewind', sessionId, turnId, '--force'], cliEnv);
    assertEqual(forced.code, 0, `${kind}: forced rewind must exit 0 — stderr: ${forced.stderr.slice(0, 300)}`);
    assertEqual(forced.json?.result?.status, 'restored', `${kind}: forced rewind must restore`);
    assertEqual(readFileSync(join(cwd, 'existing.txt'), 'utf8'), 'v1 baseline content\n', `${kind}: rewind must restore baseline content`);
    assert(!existsSync(join(cwd, 'added.txt')), `${kind}: rewind must remove the turn-created file`);
    assertEqual(readFileSync(join(cwd, 'keep.txt'), 'utf8'), 'untouched control\n', `${kind}: control file must survive rewind`);
    flow.rewindStatus = forced.json.result.status;
  }

  // git 专属收尾:.git 在 force rewind 后依然完整。
  assertEqual(
    readFileSync(join(gitFlow.cwd, '.git', 's04-git-metadata-must-not-move'), 'utf8'),
    'git internal marker',
    'git metadata must survive the forced rewind',
  );
  const gitStatus = execFileSync('git', ['status', '--porcelain'], { cwd: gitFlow.cwd, encoding: 'utf8' });
  assertIncludes(gitStatus, 'existing.txt', 'git must still track the workspace as a valid repo after rewind');

  await modelServer.close();
  return {
    flows: flows.map((flow) => ({
      kind: flow.kind,
      sessionId: flow.sessionId,
      turnId: flow.turnId,
      checkpoint: 'created(completed) + diff.json verified (1 modified/1 added)',
      dryRun: 'planned without mutation',
      conflictProtection: 'externally_modified conflict refused without force; files untouched',
      rewind: flow.rewindStatus,
    })),
    note: 'ACP 协议面无 checkpoint 方法(源码事实);checkpoint 自动捕获,CLI checkpoints/rewind 为用户面',
  };
}
