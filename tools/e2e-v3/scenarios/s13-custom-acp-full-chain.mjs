// S13 — custom external CLI via ACP full chain.
// Real host-service (via real controld tunnel) + deterministic Fake third-party
// ACP CLI. No paid LLM. Asserts custom-acp:<configId>, probeAcpAgent, session
// create/prompt/approval/model switch/resume, and zero leftover child processes.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { assert, assertEqual, assertIncludes } from '../lib/assert.mjs';
import { ensureDir, waitFor } from '../lib/env.mjs';
import { startMockModelServer } from '../lib/mockLlm.mjs';
import {
  ChatStreamClient,
  chatStreamUrl,
  createMobileProjectWorkspace,
  findPidsByCommandLine,
  startMobileCloudStack,
} from '../lib/mobileCloudHarness.mjs';
import {
  FAKE_ACP_APPROVED_REPLY,
  FAKE_ACP_RESUME_REPLY,
  fakeAcpRecordPath,
  fakeAcpSpawnsPath,
  writeFakeThirdPartyAcpCli,
} from '../lib/fakeThirdPartyAcp.mjs';
import {
  agentText,
  itemsOfKind,
  pidAlive,
  readJsonIfExists,
  readSpawnRecords,
  waitForCompletedTurn,
  waitUntilDead,
} from '../lib/chatWait.mjs';

async function mintWsTicket(baseUrl, jwt) {
  const response = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
    method: 'POST',
    headers: { authorization: `Bearer ${jwt}` },
  });
  const json = await response.json();
  assert(response.status === 200, `ws-ticket must return 200, got ${response.status}`);
  assert(typeof json?.ticket === 'string', 'ws-ticket must carry ticket');
  return json.ticket;
}

async function assertSpawnTreeDead(spawnsPath, label) {
  const spawns = readSpawnRecords(spawnsPath);
  assert(spawns.length > 0, `${label}: Fake ACP must have spawned at least once`);
  for (const spawn of spawns) {
    assert(await waitUntilDead(spawn.pid, 8000), `${label}: Fake ACP pid ${spawn.pid} still alive`);
    if (spawn.childPid) {
      assert(await waitUntilDead(spawn.childPid, 8000), `${label}: Fake ACP child pid ${spawn.childPid} still alive`);
    }
  }
  return spawns;
}

export default async function s13CustomAcpFullChain() {
  const modelServer = await startMockModelServer(() => ({ status: 404, json: { error: 's13 fake ACP does not call a model' } }));
  let stack = null;
  let sessionId = null;
  const streams = [];
  try {
    stack = await startMobileCloudStack('s13custom', { modelBaseUrl: modelServer.baseUrl });
    const { client, control, hostId } = stack;
    const fakeDir = join(stack.root, 'fake-acp');
    const fakeCli = writeFakeThirdPartyAcpCli(fakeDir, { requireApproval: true, spawnChild: true });
    const recordPath = fakeAcpRecordPath(fakeDir);
    const spawnsPath = fakeAcpSpawnsPath(fakeDir);

    const added = await client.hostRouter(hostId, 'settings.agentConfigs.add', {
      label: 'S13 Fake Third-Party ACP',
      command: fakeCli,
      args: ['--terminal-only'],
      promptTransport: 'argv',
      promptArgs: [],
      resumeArgs: [],
      forkArgs: [],
      env: { CUSTOM_ACP_MARKER: 's13-from-config' },
      presetId: 'custom',
      acpEnabled: true,
      acpCommand: fakeCli,
      acpArgs: [],
      acpProtocolVersion: '2',
      acpDefaultModeId: 'ask',
    });
    assert(typeof added?.id === 'string' && added.id.length > 0, `agentConfigs.add must return id: ${JSON.stringify(added)}`);
    assertEqual(added.acpEnabled, true, 'added config must persist acpEnabled');
    assertEqual(added.acpProtocolVersion, '2', 'added config must persist acpProtocolVersion');
    const configId = added.id;
    const harness = `custom-acp:${configId}`;

    const listed = await client.hostRouter(hostId, 'settings.agentConfigs.list', undefined, { query: true });
    const stored = (listed ?? []).find((row) => row.id === configId);
    assert(stored, 'added custom ACP config must appear in agentConfigs.list');
    assertEqual(stored.acpEnabled, true, 'listed config acpEnabled');

    const claudeRow = (listed ?? []).find((row) => row.presetId === 'claude');
    if (claudeRow) {
      await client.hostRouter(hostId, 'settings.agentConfigs.update', {
        id: claudeRow.id,
        patch: { acpEnabled: true },
      });
    }

    const probeCwd = ensureDir(join(stack.root, 'probe-cwd'));
    const probe = await client.hostRouter(hostId, 'agents.probeAcpAgent', {
      agentConfigId: configId,
      cwd: probeCwd,
      timeoutMs: 15000,
    });
    assertEqual(probe?.ok, true, `probeAcpAgent must succeed: ${JSON.stringify(probe)}`);
    assertEqual(probe.protocolVersion, 2, 'probe must negotiate protocol 2 when config asks for 2');
    assertEqual(probe.agentInfo?.name, 'fake-third-party-acp', 'probe agentInfo.name');
    assert(Array.isArray(probe.models) && probe.models.some((model) => model.id === 'fake-model'), `probe models: ${JSON.stringify(probe.models)}`);
    assert(probe.models.some((model) => model.id === 'fake-model-2'), 'probe must list fake-model-2');
    assert(Array.isArray(probe.modes) && probe.modes.some((mode) => mode.id === 'ask'), `probe modes: ${JSON.stringify(probe.modes)}`);
    assert(probe.modes.some((mode) => mode.id === 'auto'), 'probe must list auto mode');
    const stepIds = (probe.steps ?? []).map((step) => step.id);
    for (const required of ['resolve-executable', 'spawn', 'initialize', 'session-new', 'cleanup']) {
      assert(stepIds.includes(required), `probe steps missing ${required}: ${JSON.stringify(probe.steps)}`);
    }
    assert((probe.steps ?? []).every((step) => step.ok === true), `probe steps must all succeed: ${JSON.stringify(probe.steps)}`);
    const probeSpawns = await assertSpawnTreeDead(spawnsPath, 'after probeAcpAgent');

    const installed = await client.hostRouter(hostId, 'agents.installedChatAgents', {}, { query: true });
    assert(Array.isArray(installed), `installedChatAgents must return an array: ${JSON.stringify(installed)}`);
    const customAgent = installed.find((agent) => agent.harness === harness);
    assert(customAgent, `installedChatAgents must list ${harness}: ${JSON.stringify(installed)}`);
    assertEqual(customAgent.agentConfigId, configId, 'custom agentConfigId');
    assertEqual(customAgent.id, configId, 'custom agent id');
    const claudeAgent = installed.find((agent) => agent.id === 'claude' || agent.harness === 'claude-acp' || agent.harness === 'claude-code');
    if (claudeAgent) {
      assertEqual(claudeAgent.harness, 'claude-acp', 'builtin Claude must stay claude-acp even if acpEnabled was toggled');
    }
    assert(!installed.some((agent) => agent.harness === 'claude-code' || agent.harness === 'codex'), 'installedChatAgents must not emit legacy claude-code/codex for new sessions');

    const workspace = await createMobileProjectWorkspace(client, hostId, {
      parentDir: join(stack.root, 'projects'),
      name: 'S13 Custom ACP',
      dirName: 's13-custom-acp',
    });
    assert(workspace.workspaceId, 'workspace must be created');

    const created = await client.chatV3(hostId, 'createSession', {
      commandId: randomUUID(),
      workspaceId: workspace.workspaceId,
      harness,
      agentConfigId: configId,
    });
    sessionId = created.sessionId;
    assert(sessionId && created.epoch, `createSession must return sessionId+epoch: ${JSON.stringify(created)}`);

    const sessionInfo = await client.chatV3(hostId, 'getSession', { sessionId }, { query: true });
    assertEqual(sessionInfo?.session?.harness, harness, 'stored session harness must be custom-acp:<configId>');
    assertEqual(sessionInfo?.session?.agentConfigId, configId, 'stored session agentConfigId');

    const ticket = await mintWsTicket(control.baseUrl, client.jwt);
    const stream = await ChatStreamClient.connect(
      chatStreamUrl(control.baseUrl, hostId, sessionId, { ticket }),
      's13 chat stream',
    );
    streams.push(stream);
    await stream.waitForEnvelope(
      (envelope) => envelope.event?.type === 'session',
      's13 initial session envelope',
      25000,
    );

    await waitFor(() => {
      const record = readJsonIfExists(recordPath);
      return record?.env === 's13-from-config';
    }, { timeoutMs: 15000, intervalMs: 100, label: 'fake ACP received config env' });

    const prompt = await client.chatV3(hostId, 'prompt', {
      commandId: randomUUID(),
      sessionId,
      clientId: randomUUID(),
      content: [{ type: 'text', text: 'S13_FIRST_PROMPT please write' }],
    });
    assert(prompt?.itemId, `prompt must return itemId: ${JSON.stringify(prompt)}`);

    const approvalEnvelope = await stream.waitForEnvelope(
      (envelope) => envelope.event?.type === 'item'
        && envelope.event.item.kind === 'approval_request'
        && envelope.event.item.status === 'pending',
      's13 pending approval_request',
      30000,
    );
    const approval = approvalEnvelope.event.item;
    assert((approval.options ?? []).some((option) => option.optionId === 'allow_once'), `approval must expose allow_once: ${JSON.stringify(approval.options)}`);

    await client.chatV3(hostId, 'respondToApproval', {
      commandId: randomUUID(),
      sessionId,
      approvalId: approval.id,
      decision: { type: 'option', optionId: 'allow_once' },
    });

    const firstTurn = await waitForCompletedTurn(client, hostId, sessionId, { promptItemId: prompt.itemId, timeoutMs: 35000 });
    assertIncludes(agentText(firstTurn.envelopes), FAKE_ACP_APPROVED_REPLY, 'approved turn reply');
    const answered = itemsOfKind(firstTurn.envelopes, 'approval_request')
      .find((item) => item.id === approval.id && item.status === 'answered');
    assert(answered, 'approval must be answered after allow_once');

    await client.chatV3(hostId, 'setConfigOption', {
      commandId: randomUUID(),
      sessionId,
      configId: 'model',
      value: 'fake-model-2',
      confirm: true,
    });
    await waitFor(() => readJsonIfExists(recordPath)?.currentModel === 'fake-model-2', {
      timeoutMs: 10000,
      intervalMs: 80,
      label: 'fake ACP current model switched',
    });

    const beforeResume = await client.chatV3(hostId, 'getSession', { sessionId }, { query: true });
    const harnessSessionId = beforeResume?.session?.harnessSessionId;
    assert(typeof harnessSessionId === 'string' && harnessSessionId.length > 0, `session must expose harnessSessionId: ${JSON.stringify(beforeResume)}`);

    await stream.close();
    await client.chatV3(hostId, 'closeSession', { sessionId, commandId: randomUUID() });
    await waitFor(async () => {
      const live = await client.chatV3(hostId, 'getSession', { sessionId }, { query: true });
      return live?.live !== true;
    }, { timeoutMs: 15000, intervalMs: 120, label: 's13 session closed' });

    const resumed = await client.chatV3(hostId, 'createSession', {
      commandId: randomUUID(),
      workspaceId: workspace.workspaceId,
      harness,
      agentConfigId: configId,
      resume: { harnessSessionId, replacesSessionId: sessionId },
    });
    assert(resumed?.sessionId, `resume createSession must return sessionId: ${JSON.stringify(resumed)}`);
    sessionId = resumed.sessionId;

    const resumeTicket = await mintWsTicket(control.baseUrl, client.jwt);
    const resumeStream = await ChatStreamClient.connect(
      chatStreamUrl(control.baseUrl, hostId, sessionId, { ticket: resumeTicket }),
      's13 resume chat stream',
    );
    streams.push(resumeStream);
    await resumeStream.waitForEnvelope(
      (envelope) => envelope.event?.type === 'session',
      's13 resumed session envelope',
      25000,
    );

    const resumePrompt = await client.chatV3(hostId, 'prompt', {
      commandId: randomUUID(),
      sessionId,
      clientId: randomUUID(),
      content: [{ type: 'text', text: 'RESUME_MARKER continue after resume' }],
    });
    const resumeTurn = await waitForCompletedTurn(client, hostId, sessionId, {
      promptItemId: resumePrompt.itemId,
      timeoutMs: 35000,
    });
    assertIncludes(agentText(resumeTurn.envelopes), FAKE_ACP_RESUME_REPLY, 'resume turn reply');
    const resumeRecord = readJsonIfExists(recordPath);
    assert((resumeRecord?.resumeCount ?? 0) >= 1, `Fake ACP must observe session resume: ${JSON.stringify(resumeRecord)}`);
    assertEqual(resumeRecord?.currentModel, 'fake-model-2', 'switched model must survive resume');

    await resumeStream.close();
    await client.chatV3(hostId, 'closeSession', { sessionId, commandId: randomUUID(), userClosed: true });
    sessionId = null;

    const leftoverSpawns = await assertSpawnTreeDead(spawnsPath, 'after close');
    const leftoverCmd = findPidsByCommandLine(fakeDir);
    assertEqual(leftoverCmd.length, 0, `no leftover Fake ACP processes for ${fakeDir}: ${leftoverCmd.join(',')}`);
    for (const spawn of leftoverSpawns) {
      assert(!pidAlive(spawn.pid), `Fake ACP pid ${spawn.pid} leaked`);
      if (spawn.childPid) assert(!pidAlive(spawn.childPid), `Fake ACP child ${spawn.childPid} leaked`);
    }

    return {
      configId,
      harness,
      probe: {
        ok: probe.ok,
        protocolVersion: probe.protocolVersion,
        models: probe.models,
        modes: probe.modes,
        steps: probe.steps,
        probeSpawnCount: probeSpawns.length,
      },
      firstTurnId: firstTurn.turn.id,
      approvalId: approval.id,
      switchedModel: 'fake-model-2',
      resumedSessionId: resumed.sessionId,
      leftoverProcesses: 0,
      spawnCount: leftoverSpawns.length,
    };
  } finally {
    for (const stream of streams.splice(0)) {
      await stream.close().catch(() => {});
    }
    if (stack && sessionId) {
      await clientClose(stack, sessionId);
    }
    if (stack) await stack.close().catch(() => {});
    await modelServer.close().catch(() => {});
  }
}

async function clientClose(stack, sessionId) {
  await Promise.race([
    stack.client.chatV3(stack.hostId, 'closeSession', { sessionId, commandId: randomUUID() }),
    new Promise((resolve) => setTimeout(resolve, 5000)),
  ]).catch(() => {});
}
