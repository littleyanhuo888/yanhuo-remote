// S14 — phone cloud via controld tunnel.
// Real controld + real host-service + real relay. Lists installedChatAgents
// (claude-acp / codex-acp / custom-acp:<configId>), then creates a custom ACP
// session the way the phone client does (harness + agentConfigId) and completes
// a full turn with approval.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { assert, assertEqual, assertIncludes } from '../lib/assert.mjs';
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
  fakeAcpSpawnsPath,
  writeFakeThirdPartyAcpCli,
} from '../lib/fakeThirdPartyAcp.mjs';
import {
  agentText,
  pidAlive,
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
  return json.ticket;
}

export default async function s14PhoneCloudCustomAcp() {
  const modelServer = await startMockModelServer(() => ({ status: 404, json: { error: 's14 fake ACP does not call a model' } }));
  let stack = null;
  let sessionId = null;
  const streams = [];
  try {
    stack = await startMobileCloudStack('s14cloud', { modelBaseUrl: modelServer.baseUrl });
    const { client, control, hostId } = stack;
    const fakeDir = join(stack.root, 'fake-acp');
    const fakeCli = writeFakeThirdPartyAcpCli(fakeDir, { requireApproval: true, spawnChild: true });
    const spawnsPath = fakeAcpSpawnsPath(fakeDir);

    const added = await client.hostRouter(hostId, 'settings.agentConfigs.add', {
      label: 'S14 Phone Custom ACP',
      command: fakeCli,
      args: [],
      promptTransport: 'argv',
      promptArgs: [],
      env: { CUSTOM_ACP_MARKER: 's14-from-config' },
      presetId: 'custom',
      acpEnabled: true,
      acpCommand: fakeCli,
      acpArgs: [],
      acpProtocolVersion: 'auto',
    });
    const configId = added.id;
    const harness = `custom-acp:${configId}`;
    assertEqual(added.acpEnabled, true, 'custom ACP config enabled');

    const installed = await client.hostRouter(hostId, 'agents.installedChatAgents', {}, { query: true });
    assert(Array.isArray(installed), `installedChatAgents must return an array: ${JSON.stringify(installed)}`);
    const claude = installed.find((agent) => agent.id === 'claude');
    const codex = installed.find((agent) => agent.id === 'codex');
    assert(claude, `Claude must appear in installedChatAgents on this host: ${JSON.stringify(installed)}`);
    assert(codex, `Codex must appear in installedChatAgents on this host: ${JSON.stringify(installed)}`);
    assertEqual(claude.harness, 'claude-acp', 'Claude new-session harness');
    assertEqual(codex.harness, 'codex-acp', 'Codex new-session harness');
    assert(!installed.some((agent) => agent.harness === 'claude-code' || agent.harness === 'codex'), 'legacy harness ids must not be advertised for new sessions');
    const custom = installed.find((agent) => agent.harness === harness);
    assert(custom, `custom ACP CLI must appear as ${harness}: ${JSON.stringify(installed)}`);
    assertEqual(custom.agentConfigId, configId, 'phone listAgents agentConfigId');
    assertEqual(custom.custom, true, 'custom ACP agent flag');

    const workspace = await createMobileProjectWorkspace(client, hostId, {
      parentDir: join(stack.root, 'projects'),
      name: 'S14 Phone Cloud ACP',
      dirName: 's14-phone-cloud-acp',
    });

    // Phone/cloud createSession contract: harness + agentConfigId.
    const created = await client.chatV3(hostId, 'createSession', {
      commandId: randomUUID(),
      workspaceId: workspace.workspaceId,
      harness,
      agentConfigId: configId,
    });
    sessionId = created.sessionId;
    assert(sessionId, `cloud createSession must return sessionId: ${JSON.stringify(created)}`);
    const sessionInfo = await client.chatV3(hostId, 'getSession', { sessionId }, { query: true });
    assertEqual(sessionInfo?.session?.harness, harness, 'cloud session harness');
    assertEqual(sessionInfo?.session?.agentConfigId, configId, 'cloud session agentConfigId');

    const ticket = await mintWsTicket(control.baseUrl, client.jwt);
    const stream = await ChatStreamClient.connect(
      chatStreamUrl(control.baseUrl, hostId, sessionId, { ticket }),
      's14 cloud chat stream',
    );
    streams.push(stream);
    await stream.waitForEnvelope(
      (envelope) => envelope.event?.type === 'session',
      's14 initial session envelope',
      25000,
    );

    const prompt = await client.chatV3(hostId, 'prompt', {
      commandId: randomUUID(),
      sessionId,
      clientId: randomUUID(),
      content: [{ type: 'text', text: 'S14_CLOUD_PROMPT complete a turn' }],
    });
    const approvalEnvelope = await stream.waitForEnvelope(
      (envelope) => envelope.event?.type === 'item'
        && envelope.event.item.kind === 'approval_request'
        && envelope.event.item.status === 'pending',
      's14 pending approval_request',
      30000,
    );
    const approval = approvalEnvelope.event.item;
    await client.chatV3(hostId, 'respondToApproval', {
      commandId: randomUUID(),
      sessionId,
      approvalId: approval.id,
      decision: { type: 'option', optionId: 'allow_once' },
    });
    const turn = await waitForCompletedTurn(client, hostId, sessionId, {
      promptItemId: prompt.itemId,
      timeoutMs: 35000,
    });
    assertIncludes(agentText(turn.envelopes), FAKE_ACP_APPROVED_REPLY, 'cloud approved turn reply');

    await stream.close();
    await client.chatV3(hostId, 'closeSession', { sessionId, commandId: randomUUID(), userClosed: true });
    sessionId = null;

    const spawns = readSpawnRecords(spawnsPath);
    assert(spawns.length > 0, 'Fake ACP must have spawned for the cloud session');
    for (const spawn of spawns) {
      assert(await waitUntilDead(spawn.pid, 8000), `cloud Fake ACP pid ${spawn.pid} still alive`);
      if (spawn.childPid) assert(await waitUntilDead(spawn.childPid, 8000), `cloud Fake ACP child ${spawn.childPid} still alive`);
      assert(!pidAlive(spawn.pid), `cloud Fake ACP pid ${spawn.pid} leaked`);
    }
    assertEqual(findPidsByCommandLine(fakeDir).length, 0, 'no leftover Fake ACP processes after cloud close');

    return {
      hostId,
      configId,
      harness,
      installedHarnesses: installed.map((agent) => ({ id: agent.id, harness: agent.harness, agentConfigId: agent.agentConfigId ?? null })),
      sessionId: created.sessionId,
      turnId: turn.turn.id,
      approvalId: approval.id,
      createSessionWire: { harness, agentConfigId: configId },
    };
  } finally {
    for (const stream of streams.splice(0)) {
      await stream.close().catch(() => {});
    }
    if (stack && sessionId) {
      await Promise.race([
        stack.client.chatV3(stack.hostId, 'closeSession', { sessionId, commandId: randomUUID() }),
        new Promise((resolve) => setTimeout(resolve, 5000)),
      ]).catch(() => {});
    }
    if (stack) await stack.close().catch(() => {});
    await modelServer.close().catch(() => {});
  }
}
