// s11 — 手机 Git / Files / Terminal / checkpoint undo 全链路。
// 所有操作都通过真实 controld relayed host tRPC;workspace 是由
// project.createEmptyCommitFreeWorkspace 创建的真实 commit-free git repo。
// mock 只替代外部模型 API;yanhuo.exe ACP、PTU/PTY、git 与文件系统全部真实。
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assert, assertEqual, assertIncludes } from '../lib/assert.mjs';
import { sleep, waitFor } from '../lib/env.mjs';
import { openAiChatTextSse, openAiChatToolCallSse, startMockModelServer } from '../lib/mockLlm.mjs';
import { createMobileProjectWorkspace, startMobileCloudStack } from '../lib/mobileCloudHarness.mjs';

const BASELINE_FILE = 'baseline.txt';
const BASELINE_DRAFT = 'baseline draft before revision check\n';
const BASELINE_BEFORE_TURN = 'baseline before checkpoint\n';
const BASELINE_AFTER_TURN = 'baseline rewritten by checkpointed turn\n';
const ADDED_FILE = 'checkpoint-added.txt';
const ADDED_CONTENT = 'file added by checkpointed turn\n';
const FINAL_TEXT = 'checkpoint writes complete';
const TERMINAL_INITIAL_OUT = 'term-initial.out';
const TERMINAL_SECOND_OUT = 'term-second.out';

function terminalCommand(kind) {
  // In addition to writing a visible marker, each command creates a tiny file
  // in the workspace.  The file is the unambiguous proof that the shell really
  // executed the submitted line (a terminal snapshot also echoes typed input).
  if (process.platform === 'win32') {
    return kind === 'initial'
      ? `echo S11_INITIAL_MARKER& echo initial-executed>${TERMINAL_INITIAL_OUT}`
      : `echo S11_SECOND_OUTPUT_MARKER& echo second-executed>${TERMINAL_SECOND_OUT}`;
  }
  return kind === 'initial'
    ? `echo S11_INITIAL_MARKER; printf initial-executed > ${TERMINAL_INITIAL_OUT}`
    : `echo S11_SECOND_OUTPUT_MARKER; printf second-executed > ${TERMINAL_SECOND_OUT}`;
}

async function waitForCompletedTurn(client, hostId, sessionId, promptItemId, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  let seen = [];
  while (Date.now() < deadline) {
    const page = await client.chatV3(hostId, 'getItems', { sessionId, limit: 500 }, { query: true });
    assert(page?.ok === true, `getItems while waiting for turn must succeed: ${JSON.stringify(page)}`);
    const turns = page.envelopes
      .map((envelope) => envelope.event?.turn)
      .filter(Boolean);
    seen = turns.map((turn) => `${turn.id}:${turn.status}${turn.error ? `:${turn.error.message}` : ''}`);

    // chat-v3 的 user_message 先按本地 pending turnId 落一行,harness 真正
    // 开始后再按真实 ACP turnId 落 delivered 行;journal 还可能含有零时长
    // 初始化/恢复 completed turn。必须反向找本条 prompt 的 delivered 行并
    // 只接受同一 turnId 的完成事件,否则会把无关 completed turn 当作
    // checkpoint turn,随后 getTurnChanges 永远 null(实证:早期 completed
    // e7c7… 先于真实 checkpoint turn b1bc…)。
    const promptEvents = page.envelopes.filter(
      (envelope) => envelope.event?.type === 'item'
        && envelope.event.item.kind === 'user_message'
        && envelope.event.item.id === promptItemId,
    );
    const deliveredPrompt = [...promptEvents].reverse().find((envelope) => envelope.event?.turnId);
    const promptTurnId = deliveredPrompt?.event?.turnId;
    if (!promptTurnId) {
      await sleep(160);
      continue;
    }
    const targetTurns = turns.filter((turn) => turn.id === promptTurnId);
    const failed = targetTurns.find((turn) => turn.status === 'failed' || turn.status === 'interrupted');
    if (failed) {
      throw new Error(`checkpointed chat turn did not complete: ${failed.status} ${failed.error?.message ?? ''}\nseen=${seen.join(',')}`);
    }
    const completed = targetTurns.find((turn) => turn.status === 'completed');
    // flake 加固:completed tool_call 也必须属于同一 turn,而不是页面上任意
    // 旧 turn 的 tool_call。
    const hasCompletedToolCall = page.envelopes.some(
      (envelope) => envelope.event?.type === 'item'
        && envelope.event.turnId === promptTurnId
        && envelope.event.item.kind === 'tool_call'
        && envelope.event.item.status === 'completed',
    );
    if (completed && hasCompletedToolCall) return { turn: completed, envelopes: page.envelopes };
    await sleep(160);
  }
  throw new Error(`timeout waiting for checkpointed turn completion; seen=${seen.join(',')}`);
}

export default async function s11MobileGitFilesTerminalCheckpoint() {
  const modelServer = await startMockModelServer((request) => {
    const messages = request.body?.messages ?? [];
    const toolResults = messages.filter((message) => message.role === 'tool').length;
    if (toolResults === 0) {
      return {
        sse: openAiChatToolCallSse([{
          id: 'checkpoint-write-added',
          name: 'write_file',
          arguments: { path: ADDED_FILE, content: ADDED_CONTENT },
          argumentChunks: 3,
        }], { usage: { prompt_tokens: 9, completion_tokens: 3 } }),
      };
    }
    if (toolResults === 1) {
      return {
        sse: openAiChatToolCallSse([{
          id: 'checkpoint-write-baseline',
          name: 'write_file',
          arguments: { path: BASELINE_FILE, content: BASELINE_AFTER_TURN },
          argumentChunks: 3,
        }], { usage: { prompt_tokens: 11, completion_tokens: 3 } }),
      };
    }
    return {
      sse: openAiChatTextSse(FINAL_TEXT, {
        chunks: 2,
        usage: { prompt_tokens: 14, completion_tokens: 4 },
      }),
    };
  });

  let stack = null;
  let sessionId = null;
  let terminalId = null;
  let cleanupWorkspaceId = null;
  try {
    stack = await startMobileCloudStack('s11mobile', { modelBaseUrl: modelServer.baseUrl });
    const { client, hostId } = stack;
    const workspace = await createMobileProjectWorkspace(client, hostId, {
      parentDir: join(stack.root, 'projects'),
      name: 'S11 Mobile Workbench',
      dirName: 's11-mobile-workbench',
    });
    const workspaceId = workspace.workspaceId;
    cleanupWorkspaceId = workspaceId;
    const worktreePath = workspace.worktreePath;
    assert(workspace.projectCreated === true && workspace.workspaceCreated === true, 'project/workspace must really be created');
    assert(existsSync(join(worktreePath, '.git')), 'workspace must be a real git repository');

    // ── Files: workspace-scoped list/read/write + revision precondition ──
    const baselineAbsolutePath = join(worktreePath, BASELINE_FILE);
    const initialWrite = await client.hostRouter(hostId, 'filesystem.writeFile', {
      workspaceId,
      absolutePath: baselineAbsolutePath,
      content: BASELINE_DRAFT,
      encoding: 'utf-8',
      options: { create: true, overwrite: false },
    });
    assert(initialWrite?.ok === true && initialWrite.revision, `initial filesystem.writeFile must succeed: ${JSON.stringify(initialWrite)}`);

    const listing = await client.hostRouter(hostId, 'filesystem.listDirectory', {
      workspaceId,
      absolutePath: worktreePath,
    }, { query: true });
    assert((listing.entries ?? []).some((entry) => entry.name === BASELINE_FILE && entry.kind === 'file'), `workspace root listing must include ${BASELINE_FILE}`);

    const firstRead = await client.hostRouter(hostId, 'filesystem.readFile', {
      workspaceId,
      absolutePath: baselineAbsolutePath,
      encoding: 'utf-8',
    }, { query: true });
    assertEqual(firstRead.kind, 'text', 'filesystem.readFile kind');
    assertEqual(firstRead.content, BASELINE_DRAFT, 'filesystem.readFile initial content');
    assert(firstRead.revision, 'filesystem.readFile must return a revision');

    const staleWrite = await client.hostRouter(hostId, 'filesystem.writeFile', {
      workspaceId,
      absolutePath: baselineAbsolutePath,
      content: 'stale writer must not win\n',
      encoding: 'utf-8',
      precondition: { ifMatch: 'stale-revision' },
    });
    assertEqual(staleWrite.ok, false, 'stale revision write ok flag');
    assertEqual(staleWrite.reason, 'conflict', 'stale revision write reason');
    assertEqual(readFileSync(baselineAbsolutePath, 'utf8'), BASELINE_DRAFT, 'stale revision write must not mutate the file');

    const revisionWrite = await client.hostRouter(hostId, 'filesystem.writeFile', {
      workspaceId,
      absolutePath: baselineAbsolutePath,
      content: BASELINE_BEFORE_TURN,
      encoding: 'utf-8',
      precondition: { ifMatch: firstRead.revision },
    });
    assert(revisionWrite?.ok === true && revisionWrite.revision, `matching revision write must succeed: ${JSON.stringify(revisionWrite)}`);
    const committedRead = await client.hostRouter(hostId, 'filesystem.readFile', {
      workspaceId,
      absolutePath: baselineAbsolutePath,
      encoding: 'utf-8',
    }, { query: true });
    assertEqual(committedRead.content, BASELINE_BEFORE_TURN, 'filesystem.readFile after revision write');
    const metadata = await client.hostRouter(hostId, 'filesystem.getMetadata', {
      workspaceId,
      absolutePath: baselineAbsolutePath,
    }, { query: true });
    assertEqual(metadata.revision, committedRead.revision, 'filesystem metadata revision must match read revision');

    // ── Git: status/diff/stage/unstage/commit/listBranches over relayed tRPC ──
    const statusBefore = await client.hostRouter(hostId, 'git.getStatus', { workspaceId }, { query: true });
    assert((statusBefore.unstaged ?? []).some((file) => file.path === BASELINE_FILE && file.status === 'untracked'), `git status must show ${BASELINE_FILE} as untracked before staging: ${JSON.stringify(statusBefore.unstaged)}`);
    const unstagedDiff = await client.hostRouter(hostId, 'git.getDiff', {
      workspaceId,
      path: BASELINE_FILE,
      category: 'unstaged',
    }, { query: true });
    assertEqual(unstagedDiff.oldFile.contents, '', 'untracked unstaged diff old side');
    assertEqual(unstagedDiff.newFile.contents, BASELINE_BEFORE_TURN, 'untracked unstaged diff new side');

    await client.hostRouter(hostId, 'git.stageFile', { workspaceId, filePath: BASELINE_FILE });
    const statusStaged = await client.hostRouter(hostId, 'git.getStatus', { workspaceId }, { query: true });
    assert((statusStaged.staged ?? []).some((file) => file.path === BASELINE_FILE), `git status must show ${BASELINE_FILE} staged`);
    assert(!(statusStaged.unstaged ?? []).some((file) => file.path === BASELINE_FILE), 'staged file must leave the unstaged list');
    const stagedDiff = await client.hostRouter(hostId, 'git.getDiff', {
      workspaceId,
      path: BASELINE_FILE,
      category: 'staged',
    }, { query: true });
    assertEqual(stagedDiff.newFile.contents, BASELINE_BEFORE_TURN, 'staged diff new side');

    await client.hostRouter(hostId, 'git.unstageFile', { workspaceId, filePath: BASELINE_FILE });
    const statusUnstagedAgain = await client.hostRouter(hostId, 'git.getStatus', { workspaceId }, { query: true });
    assert((statusUnstagedAgain.unstaged ?? []).some((file) => file.path === BASELINE_FILE), 'unstageFile must return the file to unstaged');
    assert(!(statusUnstagedAgain.staged ?? []).some((file) => file.path === BASELINE_FILE), 'unstageFile must empty the staged entry');

    await client.hostRouter(hostId, 'git.stageFile', { workspaceId, filePath: BASELINE_FILE });
    const commit = await client.hostRouter(hostId, 'git.commit', {
      workspaceId,
      message: 'baseline before mobile checkpoint',
      stageAll: false,
    });
    assert(commit?.success === true && /^[0-9a-f]{40}$/i.test(commit.hash ?? ''), `git.commit must return success+hash: ${JSON.stringify(commit)}`);
    const branches = await client.hostRouter(hostId, 'git.listBranches', { workspaceId }, { query: true });
    assert((branches.branches ?? []).some((branch) => branch.isHead === true), `git.listBranches must include a HEAD branch: ${JSON.stringify(branches)}`);
    const statusClean = await client.hostRouter(hostId, 'git.getStatus', { workspaceId }, { query: true });
    assertEqual((statusClean.staged ?? []).length, 0, 'staged list after initial commit');
    assertEqual((statusClean.unstaged ?? []).length, 0, 'unstaged list after initial commit');

    // ── Terminal: real workspace-scoped ConPTY through relayed host tRPC ──
    terminalId = randomUUID();
    const terminalCreated = await client.hostRouter(hostId, 'terminal.createSession', {
      workspaceId,
      terminalId,
      initialCommand: terminalCommand('initial'),
      cwd: worktreePath,
      cols: 100,
      rows: 30,
    });
    assertEqual(terminalCreated.terminalId, terminalId, 'terminal.createSession terminalId');
    assertEqual(terminalCreated.status, 'active', 'terminal.createSession status');
    await waitFor(async () => {
      const snapshot = await client.hostRouter(hostId, 'terminal.snapshot', {
        terminalId,
        workspaceId,
        maxLines: 30,
      }, { query: true });
      const outPath = join(worktreePath, TERMINAL_INITIAL_OUT);
      return typeof snapshot.text === 'string'
        && snapshot.text.includes('S11_INITIAL_MARKER')
        && existsSync(outPath)
        && readFileSync(outPath, 'utf8').includes('initial-executed');
    }, { timeoutMs: 15000, intervalMs: 180, label: 'terminal initial command output' });

    const sendResult = await client.hostRouter(hostId, 'terminal.send', {
      terminalId,
      workspaceId,
      text: terminalCommand('second'),
      submit: true,
    });
    assertEqual(sendResult.terminalId, terminalId, 'terminal.send terminalId');
    assertEqual(sendResult.submitted, true, 'terminal.send submitted');
    let terminalSnapshotText = '';
    await waitFor(async () => {
      const snapshot = await client.hostRouter(hostId, 'terminal.snapshot', {
        terminalId,
        workspaceId,
        maxLines: 40,
      }, { query: true });
      terminalSnapshotText = snapshot.text ?? '';
      const outPath = join(worktreePath, TERMINAL_SECOND_OUT);
      return terminalSnapshotText.includes('S11_SECOND_OUTPUT_MARKER')
        && existsSync(outPath)
        && readFileSync(outPath, 'utf8').includes('second-executed');
    }, { timeoutMs: 15000, intervalMs: 180, label: 'terminal send output' });
    assertEqual((await client.hostRouter(hostId, 'terminal.snapshot', { terminalId, workspaceId, maxLines: 5 }, { query: true })).cols, 100, 'terminal snapshot cols');
    const terminalList = await client.hostRouter(hostId, 'terminal.list', { workspaceId }, { query: true });
    assert((terminalList.sessions ?? []).some((session) => session.terminalId === terminalId), 'terminal.list must include the created terminal');
    const transcript = await client.hostRouter(hostId, 'terminal.transcript', {
      terminalId,
      workspaceId,
      maxChars: 12000,
    }, { query: true });
    assertIncludes(transcript.text ?? '', 'S11_SECOND_OUTPUT_MARKER', 'terminal transcript');
    const killed = await client.hostRouter(hostId, 'terminal.killSession', {
      terminalId,
      workspaceId,
      closePanes: false,
    });
    assertEqual(killed.status, 'disposed', 'terminal.killSession status');

    // Remove the terminal proof files through the same workspace-scoped
    // filesystem router before the checkpoint, returning the repo to its clean
    // committed baseline without any direct out-of-band worktree mutation.
    for (const terminalOut of [TERMINAL_INITIAL_OUT, TERMINAL_SECOND_OUT]) {
      const absolutePath = join(worktreePath, terminalOut);
      const deleted = await client.hostRouter(hostId, 'filesystem.deletePath', {
        workspaceId,
        absolutePath,
        permanent: true,
      });
      assertEqual(deleted.absolutePath, absolutePath, `filesystem.deletePath ${terminalOut}`);
      assert(!existsSync(absolutePath), `filesystem.deletePath must remove ${terminalOut}`);
    }

    // ── Checkpointed agent turn: snapshotWorktree, changes, undo ──
    // 产品事实(host-service gitCheckpoints.ts):prompt 时的 before-快照有 5s 预算,
    // 超时则该 turn 静默降级为无 checkpoint(设计性取舍:不为快照阻塞用户 prompt)。
    // Windows 冷 worker 线程生成 + Defender 扫描下首 capture 偶超 5s。
    // 对策(诚实语义,非粉饰):
    //  1. 预热 worker 池(一次空调用迫使 worker 生成,消除冷启动变量);
    //  2. 有界重试至多 3 个独立 turn,每次仍是全真实管线;证据记录实际尝试数。
    //  若 3 次全部降级,场景 FAIL——那本身就是产品级信号,不容掩盖。
    let turn = null;
    let envelopes = null;
    let changes = null;
    let checkpointAttempts = 0;
    const promptLatencies = [];
    const attemptedTurns = [];
    const MAX_CHECKPOINT_ATTEMPTS = 3;
    while (checkpointAttempts < MAX_CHECKPOINT_ATTEMPTS) {
      checkpointAttempts += 1;
      if (sessionId) {
        await client.chatV3(hostId, 'closeSession', { sessionId, commandId: randomUUID() }).catch(() => {});
        // 重试前经隧道恢复工作区到 turn 前状态(降级 turn 的文件写是真实落盘的,
        // 不重置会污染下一次 turn 的 before-快照与 undo 断言基线)。
        await client.hostRouter(hostId, 'filesystem.writeFile', {
          workspaceId,
          absolutePath: baselineAbsolutePath,
          content: BASELINE_BEFORE_TURN,
          encoding: 'utf-8',
          options: { create: true, overwrite: true },
        }).catch(() => {});
        await client.hostRouter(hostId, 'filesystem.deletePath', {
          workspaceId,
          absolutePath: join(worktreePath, ADDED_FILE),
          permanent: true,
        }).catch(() => {});
      }
      const created = await client.chatV3(hostId, 'createSession', {
        commandId: randomUUID(),
        workspaceId,
        harness: 'yanhuo-coder-acp',
        modeId: 'bypassPermissions',
      });
      sessionId = created.sessionId;
      assert(sessionId && created.epoch, `checkpoint createSession must return sessionId+epoch: ${JSON.stringify(created)}`);
      // worker 预热:真实 sessionId+假 turnId 的 getTurnChanges 会在 worker 池里
      // 真实执行 checkpointChangesTask(repoAt 命中真实 worktree),迫使冷 worker
      // 线程在 capture 5s 预算计时开始前完成生成。(此前用假 sessionId 的预热在
      // 路由 cwd 解析阶段即 throw,从未生效——这是重试仍偶发全降级的原因之一。)
      await client.chatV3(hostId, 'getTurnChanges', {
        workspaceId, sessionId, turnId: 'warmup-no-such-turn',
      }, { query: true }).catch(() => {});
      const promptStartedAt = Date.now();
      const promptResult = await client.chatV3(hostId, 'prompt', {
        commandId: randomUUID(),
        sessionId,
        clientId: randomUUID(),
        snapshotWorktree: true,
        content: [{
          type: 'text',
          text: `Create ${ADDED_FILE} and rewrite ${BASELINE_FILE}, then finish.`,
        }],
      });
      promptLatencies.push(Date.now() - promptStartedAt);
      assertEqual(promptResult.queued, false, 'checkpoint prompt should start immediately');

      const completed = await waitForCompletedTurn(client, hostId, sessionId, promptResult.itemId);
      turn = completed.turn;
      envelopes = completed.envelopes;
      const turnId = turn.id;
      // 文件落盘可见性可能滞后于 turn 状态翻转,带界等待后再做强断言。
      await waitFor(async () => {
        try {
          return readFileSync(join(worktreePath, ADDED_FILE), 'utf8') === ADDED_CONTENT
            && readFileSync(baselineAbsolutePath, 'utf8') === BASELINE_AFTER_TURN;
        } catch { return false; }
      }, { timeoutMs: 15000, intervalMs: 200, label: 'checkpointed files durable on disk' });

      // 快速判定本 turn 的 checkpoint 是否生效(生效时 refs 几秒内落盘);
      // 未生效即重试,不消耗完整 45s。
      let engaged = false;
      await waitFor(async () => {
        changes = await client.chatV3(hostId, 'getTurnChanges', {
          workspaceId,
          sessionId,
          turnId,
        }, { query: true });
        return changes !== null;
      }, { timeoutMs: 12000, intervalMs: 250, label: 'checkpoint getTurnChanges non-null' })
        .then(() => { engaged = true; })
        .catch(() => {});
      if (engaged) break;
    }
    const turnId = turn.id;
    if (changes === null) {
      // 取证:host-service 日志里的 checkpoint 失败warn(capture throw 情形)
      // 与 worker 池痕迹,是区分「capture 抛错」与「capture 超时」的唯一实证。
      const hostOut = (stack.host?.proc?.stdout?.() ?? '') + '\n' + (stack.host?.proc?.stderr?.() ?? '');
      const forensic = hostOut.split('\n')
        .filter((l) => /checkpoint|worker|capture/i.test(l))
        .slice(-15)
        .join(' | ')
        .slice(0, 1500);
      // 决定性取证:快照索引与 turn refs 的磁盘实况,区分
      // 「capture 从未进 git 阶段」vs「capture 执行但 refs 丢失」。
      let diskForensic = '';
      try {
        const { execFileSync } = await import('node:child_process');
        const snapIndexExists = existsSync(join(worktreePath, '.git', 'superset-checkpoint-index'));
        const refs = execFileSync('git', ['for-each-ref', 'refs/superset'], { cwd: worktreePath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
        diskForensic = ` snapIndex=${snapIndexExists} refs=[${refs.split('\n').filter(Boolean).slice(0, 6).join(';') || 'none'}]`;
      } catch (diskError) {
        diskForensic = ` disk-forensic-error:${String(diskError?.message ?? diskError).slice(0, 120)}`;
      }
      throw new Error(`checkpoint pipeline degraded in all ${checkpointAttempts} attempts. promptLatencies=${JSON.stringify(promptLatencies)}ms attemptedTurns=${JSON.stringify(attemptedTurns)}. DISK:${diskForensic} FORENSIC host-log lines: ${forensic || '(none)'}`);
    }
    assertEqual(readFileSync(join(worktreePath, ADDED_FILE), 'utf8'), ADDED_CONTENT, 'checkpointed agent added file content');
    assertEqual(readFileSync(baselineAbsolutePath, 'utf8'), BASELINE_AFTER_TURN, 'checkpointed agent baseline rewrite content');
    assert(envelopes.some((envelope) => envelope.event?.type === 'item' && envelope.event.item.kind === 'tool_call' && envelope.event.item.status === 'completed'), 'checkpoint turn must include completed tool_call items');
    assert(/^[0-9a-f]{40}$/i.test(changes.before ?? ''), `checkpoint before commit must be a sha: ${changes.before}`);
    assert(/^[0-9a-f]{40}$/i.test(changes.after ?? ''), `checkpoint after commit must be a sha: ${changes.after}`);
    assertEqual(changes.live, false, 'checkpoint changes live flag after completion');
    assertEqual(changes.undone, false, 'checkpoint changes undone flag before undo');
    assertEqual(changes.shared, false, 'single checkpointed session must not be shared');
    const changedByPath = new Map((changes.files ?? []).map((file) => [file.path, file]));
    assert(changedByPath.has(ADDED_FILE), `checkpoint changes must include ${ADDED_FILE}: ${JSON.stringify(changes.files)}`);
    assert(changedByPath.has(BASELINE_FILE), `checkpoint changes must include ${BASELINE_FILE}: ${JSON.stringify(changes.files)}`);
    assertEqual(changedByPath.get(ADDED_FILE).status, 'added', 'checkpoint added-file status');
    assert(['modified', 'changed'].includes(changedByPath.get(BASELINE_FILE).status), `baseline checkpoint status must be modified/changed, got ${changedByPath.get(BASELINE_FILE).status}`);

    const undo = await client.chatV3(hostId, 'undoTurnFiles', {
      commandId: randomUUID(),
      workspaceId,
      sessionId,
      turnId,
      paths: [ADDED_FILE, BASELINE_FILE],
    });
    assertEqual(undo.status, 'undone', `undoTurnFiles status: ${JSON.stringify(undo)}`);
    assert((undo.restored ?? []).includes(ADDED_FILE), 'undo must restore/remove the added file');
    assert((undo.restored ?? []).includes(BASELINE_FILE), 'undo must restore the baseline file');
    assertEqual((undo.skipped ?? []).length, 0, `undo skipped paths: ${JSON.stringify(undo.skipped)}`);
    assert(!existsSync(join(worktreePath, ADDED_FILE)), 'undo must remove the file added by the turn');
    assertEqual(readFileSync(baselineAbsolutePath, 'utf8'), BASELINE_BEFORE_TURN, 'undo must restore baseline content');

    const changesAfterUndo = await client.chatV3(hostId, 'getTurnChanges', {
      workspaceId,
      sessionId,
      turnId,
    }, { query: true });
    assert(changesAfterUndo, 'getTurnChanges after undo must still resolve');
    assertEqual(changesAfterUndo.undone, true, 'checkpoint changes undone flag after undo');

    return {
      hostId,
      workspaceId,
      worktreePath,
      sessionId,
      turnId,
      files: {
        baselineRevisionConflict: staleWrite.reason,
        metadataRevisionMatched: metadata.revision === committedRead.revision,
      },
      git: {
        initialCommitHash: commit.hash,
        headBranch: (branches.branches ?? []).find((branch) => branch.isHead)?.name ?? null,
        stagedUnstagedRoundTrip: true,
      },
      terminal: {
        terminalId,
        initialOutputObserved: true,
        sendOutputObserved: true,
        snapshotCols: 100,
        transcriptSource: transcript.source,
        killStatus: killed.status,
      },
      checkpoint: {
        before: changes.before,
        after: changes.after,
        files: changes.files,
        undo,
        undoneVisibleAfterUndo: changesAfterUndo.undone,
        attempts: checkpointAttempts,
        degradationNote: 'before-snapshot has a 5s capture budget in product (gitCheckpoints CAPTURE_TIMEOUT_MS); attempts>1 means environmental degradation occurred and was retried with full real pipeline each time',
      },
      modelRequests: modelServer.requests.length,
      boundary: 'mock replaces only the external paid model API; relayed host tRPC, filesystem, git worker, ConPTY terminal, yanhuo.exe ACP and checkpoint git refs are real',
    };
  } finally {
    if (stack && terminalId && cleanupWorkspaceId) {
      await stack.client.hostRouter(stack.hostId, 'terminal.killSession', {
        terminalId,
        workspaceId: cleanupWorkspaceId,
        closePanes: false,
      }).catch(() => {});
    }
    if (stack && sessionId) {
      await Promise.race([
        stack.client.chatV3(stack.hostId, 'closeSession', { sessionId, commandId: randomUUID() }),
        sleep(5000),
      ]).catch(() => {});
    }
    if (stack) await stack.close().catch(() => {});
    await modelServer.close().catch(() => {});
  }
}
