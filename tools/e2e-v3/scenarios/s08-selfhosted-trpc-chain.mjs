// S8:自托管新增 tRPC 全链路。
// apiKey 创建/使用/吊销、chatHistory.push→search、host.ensure→addMember、
// automation.create→runNow(无 host 在线时诚实 skipped_offline)→orgRunStats。
// 全部断言均打到真实 controld 进程、真实 SQLite、真实 HTTP/tRPC。
import { randomUUID } from 'node:crypto';
import { assert, assertEqual, assertIncludes } from '../lib/assert.mjs';
import {
  startControldRuntime,
  signUpSignInAndJwt,
  captureControlError,
  insertOrganizationMembershipFixture,
} from '../lib/controlPlaneHarness.mjs';

async function expectControlError(promise, expected, label) {
  const { value, error, details } = await captureControlError(promise);
  assert(error, `${label} must fail, got success: ${JSON.stringify(value)}`);
  if (expected.code) assertEqual(details.code, expected.code, `${label} tRPC error code`);
  if (expected.httpStatus) assertEqual(details.httpStatus, expected.httpStatus, `${label} tRPC HTTP status`);
  if (expected.transportStatus) assertEqual(details.transportStatus, expected.transportStatus, `${label} transport HTTP status`);
  return details;
}

function rfc3339Future(msFromNow) {
  return new Date(Date.now() + msFromNow).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function cloudChatPushInput(sessionId, workspaceId, marker) {
  return {
    sessionId,
    workspaceId,
    harness: 'claude',
    harnessSessionId: `harness-${marker}`,
    epoch: 'epoch-1',
    events: [
      { seq: 1, ts: 1000, event: { type: 'turn', turn: { id: 'turn-1', status: 'running', startedAtMs: 1000 } } },
      { seq: 2, ts: 1001, event: { type: 'item', turnId: 'turn-1', item: { id: 'user-1', kind: 'user_message', startedAtMs: 1001, content: [{ type: 'text', text: `Investigate ${marker} in the relay` }] } } },
      { seq: 3, ts: 1002, event: { type: 'item', turnId: 'turn-1', item: { id: 'agent-1', kind: 'agent_message', startedAtMs: 1002, text: `The ${marker} regression is fixed` } } },
      { seq: 4, ts: 1003, event: { type: 'session', session: { status: 'idle', harness: 'claude', harnessSessionId: `harness-${marker}`, title: `S08 ${marker}`, availableCommands: [] } } },
    ],
  };
}

export default async function s08() {
  const runtime = await startControldRuntime('s08');
  try {
    const password = `e2e-test-${randomUUID()}`;
    const suffix = randomUUID().slice(0, 8);
    const owner = runtime.client();
    const ownerIdentity = await signUpSignInAndJwt(owner, {
      email: `s08-owner-${suffix}@example.com`,
      password,
      name: 'S08 Owner',
    });
    assert(ownerIdentity.user?.id, 'owner sign-in must return user.id');

    const orgs = await owner.controlTrpc('organization.list', undefined, { query: true });
    assert(Array.isArray(orgs) && orgs.length === 1, `owner must have exactly one auto-created org, got ${JSON.stringify(orgs)}`);
    const orgId = orgs[0].id;
    assert(orgId, 'owner org id missing');
    const machineId = `s08-machine-${suffix}`;
    const hostId = `${orgId}:${machineId}`;

    // host.ensure 是真实 host-service 注册入口:它创建 hosts + owner user_hosts。
    const ensured = await owner.controlTrpc('host.ensure', {
      organizationId: orgId,
      machineId,
      name: 'S08 owner workstation',
      version: 'e2e-v3',
      platform: process.platform === 'win32' ? 'windows' : process.platform,
      installSource: 'dev',
    });
    assertEqual(ensured?.machineId, machineId, 'host.ensure must persist machineId');
    assertEqual(ensured?.organizationId, orgId, 'host.ensure must persist organizationId');

    // host.addMember 的目标必须已是同 org 成员。当前 controld 没有公开的
    // organization invite/addMember API(源码事实),因此这里只插入 membership
    // 夹具行;后续 host.addMember / checkAccess 全部仍是真实 HTTP/tRPC。
    const member = runtime.client();
    const memberIdentity = await signUpSignInAndJwt(member, {
      email: `s08-member-${suffix}@example.com`,
      password,
      name: 'S08 Member',
    });
    assert(memberIdentity.user?.id, 'member sign-in must return user.id');
    await insertOrganizationMembershipFixture(runtime.dbPath, {
      organizationId: orgId,
      userId: memberIdentity.user.id,
      role: 'member',
    });
    const memberOrgs = await member.controlTrpc('organization.list', undefined, { query: true });
    assert(memberOrgs.some((org) => org.id === orgId), 'membership fixture must be visible through organization.list');

    const added = await owner.controlTrpc('host.addMember', {
      hostId: machineId,
      userId: memberIdentity.user.id,
      role: 'member',
    });
    assertEqual(added?.hostId, machineId, 'host.addMember hostId');
    assertEqual(added?.userId, memberIdentity.user.id, 'host.addMember userId');
    assertEqual(added?.role, 'member', 'host.addMember default/requested role');
    const memberAccess = await member.controlTrpc('host.checkAccess', { hostId });
    assertEqual(memberAccess?.allowed, true, 'member must gain real host access after host.addMember');
    const hostMembers = await owner.controlTrpc('host.listMembers', undefined, { query: true });
    assert(hostMembers.some((row) => row.hostId === machineId && row.userId === memberIdentity.user.id && row.role === 'member'),
      `host.listMembers must include added member: ${JSON.stringify(hostMembers)}`);

    // ── apiKey:创建 → 用 key 调 user.me/apiKey.list → 吊销 → 调用 401 ──
    const keyName = `s08-key-${suffix}`.slice(0, 32);
    const createdKey = await owner.controlTrpc('apiKey.create', {
      name: keyName,
      scopes: ['trpc:*'],
    });
    assert(typeof createdKey?.key === 'string' && createdKey.key.startsWith('yhr_'), 'apiKey.create must return plaintext yhr_ key once');
    const plaintextKey = createdKey.key;
    const keysBeforeUse = await owner.controlTrpc('apiKey.list', undefined, { query: true });
    assertEqual(keysBeforeUse.length, 1, 'exactly one api key must be listed');
    const keyId = keysBeforeUse[0].id;
    assert(keyId, 'apiKey.list row must expose id');
    assert(!('key' in keysBeforeUse[0]), 'apiKey.list must never leak plaintext key');

    const keyClient = runtime.client();
    keyClient.jwt = plaintextKey;
    const meByKey = await keyClient.controlTrpc('user.me', undefined, { query: true });
    assertEqual(meByKey?.id, ownerIdentity.user.id, 'API key must authenticate as its owner');
    // 用 owner JWT 而不是同一把 key 读 list,避免“apiKey.list 自身认证更新
    // lastRequest”造成循环证据;随后仍单独验证 key 可调 apiKey.list。
    const keysAfterMeUse = await owner.controlTrpc('apiKey.list', undefined, { query: true });
    assert(keysAfterMeUse[0]?.lastRequest, 'API key user.me use must update lastRequest/last_used_at');
    const keysByKey = await keyClient.controlTrpc('apiKey.list', undefined, { query: true });
    assertEqual(keysByKey.length, 1, 'API key must be usable for apiKey.list');

    await owner.controlTrpc('apiKey.revoke', { id: keyId });
    const revokedUse = await expectControlError(
      keyClient.controlTrpc('user.me', undefined, { query: true }),
      { code: 'UNAUTHORIZED', httpStatus: 401, transportStatus: 401 },
      'revoked API key user.me',
    );
    assertIncludes(revokedUse.message, 'UNAUTHORIZED', 'revoked API key failure must be unauthorized');
    const keysAfterRevoke = await owner.controlTrpc('apiKey.list', undefined, { query: true });
    assertEqual(keysAfterRevoke.length, 0, 'revoked API key must be hard-deleted from list');

    // ── chatHistory:真实 ingest API push,然后 search 命中同一条内容 ──
    const marker = `wave4s08${suffix.replace(/[^a-z0-9]/gi, '').toLowerCase()}`;
    const chatSessionId = randomUUID();
    const workspaceId = randomUUID();
    const pushed = await owner.controlTrpc('chatHistory.push', cloudChatPushInput(chatSessionId, workspaceId, marker));
    assertEqual(pushed?.ackedSeq, 4, 'chatHistory.push must ack all four events');
    const search = await owner.controlTrpc('chatHistory.search', { query: marker, limit: 5 }, { query: true });
    assert(Array.isArray(search), `chatHistory.search must return array, got ${JSON.stringify(search)}`);
    const hit = search.find((row) => row.sessionId === chatSessionId);
    assert(hit, `chatHistory.search must find pushed session ${chatSessionId}: ${JSON.stringify(search)}`);
    assertIncludes(hit.snippet ?? '', marker, 'search snippet must contain pushed marker');
    assert(hit.itemId && hit.kind && typeof hit.score === 'number', `cloud search hit must expose itemId/kind/score: ${JSON.stringify(hit)}`);

    // ── automation:create → runNow → offline skipped run → orgRunStats ──
    const automation = await owner.controlTrpc('automation.create', {
      name: `S08 automation ${suffix}`,
      prompt: `Review ${marker} honestly.`,
      agent: 'claude',
      targetHostId: machineId,
      rrule: 'FREQ=DAILY',
      dtstart: rfc3339Future(60 * 60 * 1000),
      timezone: 'UTC',
      tags: ['automation', 'e2e-v3'],
    });
    const automationId = automation?.id;
    assert(automationId, `automation.create must return id: ${JSON.stringify(automation)}`);
    assertEqual(automation?.targetHostId, machineId, 'automation.create targetHostId');
    assertEqual(automation?.enabled, true, 'automation.create enabled');

    const runNowError = await expectControlError(
      owner.controlTrpc('automation.runNow', { id: automationId }),
      { code: 'PRECONDITION_FAILED', httpStatus: 412, transportStatus: 412 },
      'automation.runNow without online host',
    );
    assertEqual(runNowError.data?.automationErrorCode, 'host_offline', 'offline runNow must expose host_offline automationErrorCode');

    const runs = await owner.controlTrpc('automation.listRuns', { automationId, limit: 10 }, { query: true });
    assertEqual(runs.length, 1, `runNow must persist exactly one run row: ${JSON.stringify(runs)}`);
    assertEqual(runs[0].status, 'skipped_offline', 'offline host run status');
    assertEqual(runs[0].errorCode, 'host_offline', 'offline host run errorCode');
    assertEqual(runs[0].automationId, automationId, 'run row automationId');
    const stats = await owner.controlTrpc('automation.orgRunStats', undefined, { query: true });
    assertEqual(stats?.missed, 1, `orgRunStats missed count must reflect skipped_offline run: ${JSON.stringify(stats)}`);
    assertEqual(stats?.succeeded, 0, 'orgRunStats succeeded count');
    assertEqual(stats?.failed, 0, 'orgRunStats failed count');
    assert(Array.isArray(stats?.buckets) && stats.buckets.length === 28 && stats.buckets.reduce((a, b) => a + b, 0) === 1,
      `orgRunStats buckets must contain the single missed run: ${JSON.stringify(stats)}`);

    return {
      baseUrl: runtime.baseUrl,
      orgId,
      hostId,
      hostSharing: 'host.ensure -> fixture org membership -> host.addMember -> member host.checkAccess allowed=true',
      apiKey: {
        createUseRevoke: 'verified',
        keyId,
        revokedStatus: revokedUse.httpStatus,
        lastRequestObserved: true,
      },
      chatHistory: {
        pushAckedSeq: pushed.ackedSeq,
        searchHitSessionId: hit.sessionId,
        searchHitKind: hit.kind,
      },
      automation: {
        automationId,
        runNow: 'PRECONDITION_FAILED/host_offline honestly asserted; no fake success',
        runStatus: runs[0].status,
        orgRunStats: { missed: stats.missed, succeeded: stats.succeeded, failed: stats.failed },
      },
      fixtureNote: 'organization membership row was inserted directly into real SQLite only because controld exposes no invite/add-org-member API; all asserted feature behavior used real HTTP/tRPC',
    };
  } finally {
    await runtime.close();
  }
}
