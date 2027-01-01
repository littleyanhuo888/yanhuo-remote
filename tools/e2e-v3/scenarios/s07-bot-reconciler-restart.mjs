// S7: durable bot reconciler 在 controld 崩溃/重启后的恢复矩阵。
// 一次真实 crash 同时覆盖两条 host-workspace turn:
//  (a) 远端在 controld down 期间 completed → 重启只恢复终态,不重发;
//  (b) 远端仍 running → 重启 reattach 到同一 chat-v3 stream/journal 并 mirror completion,不重发;
//  (c) 终态后用同一 prompt_id retry/duplicate → durable dedupe,零重复 host side effect。
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { makeTempRoot, waitFor } from '../lib/env.mjs';
import { assert, assertEqual, assertIncludes } from '../lib/assert.mjs';
import { RelayHostBridge } from '../lib/wsBridge.mjs';
import { FakeHostService } from '../lib/fakeHostService.mjs';
import {
  buildControldBinary,
  startControld,
  allocateControlPort,
  createControlIdentity,
  ensureHost,
  waitHostOnline,
  hardKillAndWait,
  readBotSqliteState,
} from '../lib/controlRuntime.mjs';

function parseMetadata(row) {
  if (!row?.executor_metadata) return null;
  try { return JSON.parse(row.executor_metadata); } catch { return null; }
}

async function readStateWhen(dbPath, promptIds, predicate, label, timeoutMs = 12000) {
  let latest = null;
  await waitFor(() => {
    latest = readBotSqliteState(dbPath, promptIds);
    return predicate(latest);
  }, { timeoutMs, intervalMs: 60, label });
  return latest;
}

function bothRowsReadyForCrash(state, promptAId, promptBId) {
  for (const promptId of [promptAId, promptBId]) {
    const pair = state[promptId];
    const metadata = parseMetadata(pair?.turn);
    if (pair?.inbox?.status !== 'executing') return false;
    if (pair?.turn?.status !== 'running') return false;
    if (metadata?.hostPromptStarted !== true) return false;
    if (!metadata?.chatSessionId || !metadata?.hostPromptItemId || !metadata?.hostTurnId) return false;
  }
  return true;
}

function bothTerminal(state, promptAId, promptBId) {
  return state[promptAId]?.turn?.status === 'completed'
    && state[promptBId]?.turn?.status === 'completed'
    && state[promptAId]?.inbox?.status === 'completed'
    && state[promptBId]?.inbox?.status === 'completed';
}

function promptRpcCount(service) {
  return service.httpRequests.filter((request) => request.procedure === 'prompt').length;
}

async function createBotSession(client, orgId, name) {
  const agent = await client.controlTrpc('agent.create', {
    organizationId: orgId,
    name,
    description: 's07 durable reconciler fixture bot',
  });
  const dm = await client.controlTrpc('agent.openDirectMessage', { agentId: agent.id });
  return { agent, dm };
}

async function waitControldDown(baseUrl) {
  await waitFor(async () => {
    try {
      const response = await fetch(`${baseUrl}/healthz`);
      return !response.ok;
    } catch {
      return true;
    }
  }, { timeoutMs: 5000, intervalMs: 50, label: 'controld is really down' });
}

export default async function s07() {
  const root = makeTempRoot('s07');
  const binary = buildControldBinary(root);
  const dataDir = join(root, 'data');
  const homeDir = join(root, 'home');
  const dbPath = join(dataDir, 'control.db');
  const port = await allocateControlPort();
  const controldEnv = {
    YH_BOT_RECONCILE_INTERVAL_MS: '80',
    YH_BOT_RUNNER_GRACE_MS: '250',
    YH_BOT_HOST_OFFLINE_GRACE_MS: '10000',
    YH_BOT_INBOX_CLAIM_GRACE_MS: '1000',
    YH_BOT_INBOX_BACKOFF_BASE_MS: '100',
    YH_BOT_INBOX_BACKOFF_CAP_MS: '500',
    YH_BOT_RESUME_WATCH_MS: '10000',
    YH_CONTROLD_DRAIN_TIMEOUT_MS: '500',
  };
  let control = await startControld({
    binary,
    dataDir,
    homeDir,
    port,
    label: 'controld-s07-boot1',
    extraEnv: controldEnv,
  });
  const identity = await createControlIdentity(control.baseUrl, 's07');
  const client = identity.client;
  const machineId = `machine-s07-${Date.now().toString(36)}`;
  await ensureHost(client, identity.orgId, machineId, 's07-host');
  const hostId = `${identity.orgId}:${machineId}`;

  const service = new FakeHostService({ workspaceId: 'ws-1', projectId: 'project-1' });
  const bridge = new RelayHostBridge({
    controlUrl: control.baseUrl,
    hostId,
    token: identity.jwt,
    instanceId: 's07-host-instance',
    service,
    label: 's07-host',
  });

  let crashEvidence = null;
  try {
    await bridge.connect();
    await waitHostOnline(client, identity.orgId, machineId, true);

    const botA = await createBotSession(client, identity.orgId, 's07 bot A');
    const botB = await createBotSession(client, identity.orgId, 's07 bot B');
    const target = {
      kind: 'host-workspace',
      machineId,
      projectId: 'project-1',
      workspaceId: 'ws-1',
      harness: 'yanhuo-coder-acp',
    };
    const promptAId = `s07-a-${randomUUID()}`;
    const promptBId = `s07-b-${randomUUID()}`;
    const textA = 's07 case A wait-for-completion';
    const textB = 's07 case B wait-for-completion';
    const submitA = await client.controlTrpc('agent.promptSession', {
      sessionId: botA.dm.sessionId,
      promptId: promptAId,
      text: textA,
      executionTarget: target,
    });
    // 串行点燃两个独立 bot turn,只是为了 fixture 的 prompt/item 编号可重复;
    // 两个 host turn 都由 wait-for-completion 保持 running,不影响并发/恢复语义。
    await waitFor(() => service.promptInputs.length === 1, {
      timeoutMs: 8000,
      intervalMs: 30,
      label: 'case A initial host prompt reached the stateful host fixture',
    });
    const submitB = await client.controlTrpc('agent.promptSession', {
      sessionId: botB.dm.sessionId,
      promptId: promptBId,
      text: textB,
      executionTarget: target,
    });
    assert(submitA.turnId && submitB.turnId, 'both initial submissions must mint durable agent turns');
    const clientIdA = `yanhuo-bot-${submitA.turnId}`;
    const clientIdB = `yanhuo-bot-${submitB.turnId}`;

    await waitFor(() => service.promptInputs.length === 2, {
      timeoutMs: 8000,
      intervalMs: 30,
      label: 'both initial host prompts reached the stateful host fixture',
    });
    const preCrash = await readStateWhen(
      dbPath,
      [promptAId, promptBId],
      (state) => bothRowsReadyForCrash(state, promptAId, promptBId),
      'durable running turns and host linkage before crash',
    );
    const metadataA0 = parseMetadata(preCrash[promptAId].turn);
    const metadataB0 = parseMetadata(preCrash[promptBId].turn);
    assert(metadataA0.chatSessionId !== metadataB0.chatSessionId, 'the two bots must use independent host chat sessions');
    const streamAttemptsAtCrash = service.streamAttempts;
    const promptExecutionsAtCrash = service.promptInputs.length;
    const promptRpcAtCrash = promptRpcCount(service);
    assertEqual(promptExecutionsAtCrash, 2, 'exactly two host prompt executions before crash');
    assertEqual(promptRpcAtCrash, 2, 'exactly two host prompt RPCs before crash');

    // 强制杀掉真实 controld 进程树(不是 graceful drain)。SQLite 与 RSA key 留在同一 -data。
    await hardKillAndWait(control.proc);
    await waitControldDown(control.baseUrl);
    await waitFor(() => bridge.control.closed, {
      timeoutMs: 5000,
      intervalMs: 30,
      label: 'host control socket observed controld death',
    });

    // (a) controld 确认 down 之后,远端 host turn A 才完成。这个完成事件只存在于
    // host durable journal;重启后的 reconciler 必须读回它,而不是重发 prompt。
    const answerA = 'case A completed while controld was down';
    assert(service.completeTurnByClientId(clientIdA, answerA), 'host fixture must contain pending turn A at crash time');
    const hostLinkAAtCrash = service.turnByClientId(clientIdA);
    const hostLinkBAtCrash = service.turnByClientId(clientIdB);
    assert(hostLinkAAtCrash?.turn?.status === 'completed', 'host fixture turn A must be completed while controld is down');
    assert(hostLinkBAtCrash?.turn?.status === 'running', 'host fixture turn B must still be running through restart');

    crashEvidence = {
      streamAttemptsAtCrash,
      promptExecutionsAtCrash,
      promptRpcAtCrash,
      chatSessionA: metadataA0.chatSessionId,
      chatSessionB: metadataB0.chatSessionId,
      hostTurnA: metadataA0.hostTurnId,
      hostTurnB: metadataB0.hostTurnId,
    };

    // 同一 data/home/端口重启:DB、JWT key、issuer/audience 全部延续,进程内存 runner 全部消失。
    control = await startControld({
      binary,
      dataDir,
      homeDir,
      port,
      label: 'controld-s07-boot2',
      extraEnv: controldEnv,
    });
    await bridge.connect();
    await waitHostOnline(client, identity.orgId, machineId, true);

    // (a) 先等 A 被恢复成 completed。若实现错误地重发,这里通常仍会变成 completed,
    // 因此关键排重断言在后面的 host prompt 计数/attempts 上,而不是只看终态。
    const recoveredA = await readStateWhen(
      dbPath,
      [promptAId, promptBId],
      (state) => state[promptAId]?.turn?.status === 'completed' && state[promptAId]?.inbox?.status === 'completed',
      'case A completed-down recovery mirrored to bot_inbox and agent_turns',
    );
    assertEqual(recoveredA[promptAId].turn.response_text, answerA, 'case A must recover the exact host answer');
    assertEqual(service.promptInputs.length, promptExecutionsAtCrash, 'case A recovery must not re-execute the host prompt');
    assertEqual(promptRpcCount(service), promptRpcAtCrash, 'case A recovery must not even re-call host prompt RPC');

    // (b) B 仍然 running。等待重启后的 runner 真正重新打开 chat-v3 stream 后再完成,
    // 防止它提前 completed 而退化到 matrix row (a)。stream 计数递增是 reattach 的直接证据。
    await waitFor(() => service.streamAttempts > streamAttemptsAtCrash, {
      timeoutMs: 10000,
      intervalMs: 40,
      label: 'case B reattached to host chat stream after restart',
    });
    const reattachQuery = service.streamQueries[service.streamQueries.length - 1] ?? '';
    assertIncludes(reattachQuery, 'since=', 'reattached stream must resume from a durable cursor');
    assertEqual(service.promptInputs.length, promptExecutionsAtCrash, 'case B reattach must not re-execute the host prompt');
    assertEqual(promptRpcCount(service), promptRpcAtCrash, 'case B reattach must not re-call host prompt RPC');

    // (c 的第一条腿)在执行中/inbox executing 状态重试同一 prompt_id。此时不是终态
    // dedupe 的 trivial case:durable inbox 必须仍命中原 row/turn,不得再 dispatch。
    const inFlightDuplicateB = await client.controlTrpc('agent.promptSession', {
      sessionId: botB.dm.sessionId,
      promptId: promptBId,
      text: textB,
      executionTarget: target,
    });
    assertEqual(inFlightDuplicateB.deduplicated, true, 'in-flight duplicate B must be deduplicated');
    assertEqual(inFlightDuplicateB.turnId, submitB.turnId, 'in-flight duplicate B must return the original running turn id');
    const duringDuplicateState = readBotSqliteState(dbPath, [promptAId, promptBId]);
    assertEqual(duringDuplicateState[promptBId].inbox.attempts, 1, 'in-flight duplicate B must not increment inbox attempts');
    assertEqual(service.promptInputs.length, promptExecutionsAtCrash, 'in-flight duplicate B must cause no duplicate host prompt execution');
    assertEqual(promptRpcCount(service), promptRpcAtCrash, 'in-flight duplicate B must not reach the host prompt RPC');

    const answerB = 'case B reattached and completed after restart';
    assert(service.completeTurnByClientId(clientIdB, answerB), 'host fixture must still contain pending turn B before completion');
    const finalState = await readStateWhen(
      dbPath,
      [promptAId, promptBId],
      (state) => bothTerminal(state, promptAId, promptBId),
      'both cases reached terminal bot_inbox/agent_turns state',
      15000,
    );
    assertEqual(finalState[promptBId].turn.response_text, answerB, 'case B must mirror the exact live-stream completion answer');
    assertEqual(finalState[promptAId].inbox.attempts, 1, 'case A inbox attempts must remain exactly one');
    assertEqual(finalState[promptBId].inbox.attempts, 1, 'case B inbox attempts must remain exactly one');
    assertIncludes(finalState[promptAId].inbox.history, 'terminal_mirror', 'case A inbox history must record terminal mirroring');
    assertIncludes(finalState[promptBId].inbox.history, 'terminal_mirror', 'case B inbox history must record terminal mirroring');

    const finalMetaA = parseMetadata(finalState[promptAId].turn);
    const finalMetaB = parseMetadata(finalState[promptBId].turn);
    const hostLinkA = service.turnByClientId(clientIdA);
    const hostLinkB = service.turnByClientId(clientIdB);
    assert(hostLinkA && hostLinkB, 'host fixture must retain both turn linkages');
    assertEqual(finalMetaA.chatSessionId, hostLinkA.session.id, 'case A control metadata must point at the same host chat session');
    assertEqual(finalMetaB.chatSessionId, hostLinkB.session.id, 'case B control metadata must point at the same host chat session');
    assertEqual(finalMetaA.hostPromptItemId, hostLinkA.turn.promptItemId, 'case A prompt item linkage must match host journal');
    assertEqual(finalMetaB.hostPromptItemId, hostLinkB.turn.promptItemId, 'case B prompt item linkage must match host journal');
    assertEqual(finalMetaB.hostTurnId, hostLinkB.turnId, 'case B host turn id linkage must survive reattach');
    assertEqual(finalMetaA.hostPromptStarted, true, 'case A prompt-started marker must remain durable');
    assertEqual(finalMetaB.hostPromptStarted, true, 'case B prompt-started marker must remain durable');

    // (c) 终态后按同一 prompt_id retry/duplicate。durable inbox 必须直接命中原行,
    // 不创建 turn、不增加 attempts、不触碰 host prompt RPC。
    const duplicateA = await client.controlTrpc('agent.promptSession', {
      sessionId: botA.dm.sessionId,
      promptId: promptAId,
      text: textA,
      executionTarget: target,
    });
    const duplicateB = await client.controlTrpc('agent.promptSession', {
      sessionId: botB.dm.sessionId,
      promptId: promptBId,
      text: textB,
      executionTarget: target,
    });
    assertEqual(duplicateA.deduplicated, true, 'duplicate A must be deduplicated');
    assertEqual(duplicateB.deduplicated, true, 'duplicate B must be deduplicated');
    assertEqual(duplicateA.turnId, submitA.turnId, 'duplicate A must return the original turn id');
    assertEqual(duplicateB.turnId, submitB.turnId, 'duplicate B must return the original turn id');
    assertEqual(duplicateA.inboxFinished, true, 'duplicate A must report the finished original inbox row');
    assertEqual(duplicateB.inboxFinished, true, 'duplicate B must report the finished original inbox row');

    const afterDuplicates = readBotSqliteState(dbPath, [promptAId, promptBId]);
    assertEqual(afterDuplicates[promptAId].turn.id, submitA.turnId, 'duplicate A must not create/replace the durable turn');
    assertEqual(afterDuplicates[promptBId].turn.id, submitB.turnId, 'duplicate B must not create/replace the durable turn');
    assertEqual(afterDuplicates[promptAId].inbox.attempts, 1, 'duplicate A must not increment inbox attempts');
    assertEqual(afterDuplicates[promptBId].inbox.attempts, 1, 'duplicate B must not increment inbox attempts');
    assertEqual(service.promptInputs.length, promptExecutionsAtCrash, 'duplicates must cause zero duplicate host prompt side effects');
    assertEqual(promptRpcCount(service), promptRpcAtCrash, 'duplicates must not reach the host prompt RPC at all');
    assertEqual(service.createInputs.length, 2, 'no duplicate/retry path may create extra host chat sessions');

    return {
      restartPersistence: {
        sameDataDir: true,
        sameHomeDir: true,
        samePort: true,
        crashMethod: 'taskkill /T /F via existing supervised kill path',
      },
      caseACompletedWhileDown: {
        promptId: promptAId,
        turnId: submitA.turnId,
        inboxStatus: finalState[promptAId].inbox.status,
        turnStatus: finalState[promptAId].turn.status,
        answer: finalState[promptAId].turn.response_text,
        attempts: finalState[promptAId].inbox.attempts,
        chatSessionId: finalMetaA.chatSessionId,
        hostTurnId: hostLinkA.turnId,
        hostPromptItemId: finalMetaA.hostPromptItemId,
        inputTokens: finalState[promptAId].turn.input_tokens,
        outputTokens: finalState[promptAId].turn.output_tokens,
      },
      caseBRunningReattached: {
        promptId: promptBId,
        turnId: submitB.turnId,
        inboxStatus: finalState[promptBId].inbox.status,
        turnStatus: finalState[promptBId].turn.status,
        answer: finalState[promptBId].turn.response_text,
        attempts: finalState[promptBId].inbox.attempts,
        chatSessionId: finalMetaB.chatSessionId,
        hostTurnId: finalMetaB.hostTurnId,
        hostPromptItemId: finalMetaB.hostPromptItemId,
        streamAttemptsBeforeCrash: streamAttemptsAtCrash,
        streamAttemptsAfterReattach: service.streamAttempts,
        reattachQuery,
        inputTokens: finalState[promptBId].turn.input_tokens,
        outputTokens: finalState[promptBId].turn.output_tokens,
      },
      promptIdDuplicates: {
        inFlightDuplicateBResponse: inFlightDuplicateB,
        duplicateAResponse: duplicateA,
        duplicateBResponse: duplicateB,
        hostPromptExecutionCount: service.promptInputs.length,
        hostPromptRpcCount: promptRpcCount(service),
        hostCreateSessionCount: service.createInputs.length,
        expectedHostPromptExecutions: promptExecutionsAtCrash,
      },
      hostJournalLinkage: {
        a: { clientId: clientIdA, hostTurnId: hostLinkA.turnId, promptItemId: hostLinkA.turn.promptItemId },
        b: { clientId: clientIdB, hostTurnId: hostLinkB.turnId, promptItemId: hostLinkB.turn.promptItemId },
      },
      crashEvidence,
    };
  } finally {
    await bridge.close();
    if (control?.proc) await control.proc.kill();
  }
}
