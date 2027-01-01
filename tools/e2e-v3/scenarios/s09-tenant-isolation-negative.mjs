// S9:租户隔离负向安全测试。
// 双用户/双 org;Org A 播种 host/apiKey/automation/chatHistory 真实资源,
// Org B 逐端点负向断言;Org A 正向对照。/hosts/ 正向使用真实 bun host-service
// 进程(隔离 HOME + 固定 HOST_CLIENT_ID)穿过 /v2/control + /v2/dial relay。
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { assert, assertEqual, assertIncludes, assertNotIncludes } from '../lib/assert.mjs';
import { waitFor } from '../lib/env.mjs';
import {
  startControldRuntime,
  signUpSignInAndJwt,
  captureControlError,
} from '../lib/controlPlaneHarness.mjs';
import { startHostService } from '../lib/hostService.mjs';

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
      { seq: 2, ts: 1001, event: { type: 'item', turnId: 'turn-1', item: { id: 'user-1', kind: 'user_message', startedAtMs: 1001, content: [{ type: 'text', text: `Tenant secret ${marker}` }] } } },
      { seq: 3, ts: 1002, event: { type: 'item', turnId: 'turn-1', item: { id: 'agent-1', kind: 'agent_message', startedAtMs: 1002, text: `Secret answer for ${marker}` } } },
      { seq: 4, ts: 1003, event: { type: 'session', session: { status: 'idle', harness: 'claude', harnessSessionId: `harness-${marker}`, title: `S09 ${marker}`, availableCommands: [] } } },
    ],
  };
}

async function expectHttpStatus(response, expected, label) {
  assertEqual(response.status, expected, `${label} HTTP status — body: ${response.text?.slice?.(0, 240) ?? ''}`);
  return response;
}

export default async function s09() {
  const runtime = await startControldRuntime('s09');
  let hostService = null;
  try {
    const password = `e2e-test-${randomUUID()}`;
    const suffix = randomUUID().slice(0, 8);
    const clientA = runtime.client();
    const identityA = await signUpSignInAndJwt(clientA, {
      email: `s09-a-${suffix}@example.com`,
      password,
      name: 'S09 Tenant A',
    });
    const clientB = runtime.client();
    const identityB = await signUpSignInAndJwt(clientB, {
      email: `s09-b-${suffix}@example.com`,
      password,
      name: 'S09 Tenant B',
    });
    assert(identityA.user?.id && identityB.user?.id, 'both tenant users must be created');

    const orgsA = await clientA.controlTrpc('organization.list', undefined, { query: true });
    const orgsB = await clientB.controlTrpc('organization.list', undefined, { query: true });
    assertEqual(orgsA.length, 1, 'tenant A auto-created org count');
    assertEqual(orgsB.length, 1, 'tenant B auto-created org count');
    const orgA = orgsA[0].id;
    const orgB = orgsB[0].id;
    assert(orgA && orgB && orgA !== orgB, `tenant orgs must be distinct: ${orgA} vs ${orgB}`);

    // organization/set-active 是 persisted-session 面,必须用 sign-in 返回的
    // opaque session token 而不是后来兑换的 RS256 JWT。非成员激活 403 且不改库。
    const clientBOpaque = runtime.client();
    clientBOpaque.jwt = identityB.sessionToken;
    const setActiveInvalidClient = runtime.client();
    setActiveInvalidClient.jwt = 'invalid-token';
    const setActiveInvalid = await setActiveInvalidClient.api('/api/auth/organization/set-active', {
      method: 'POST',
      body: { organizationId: orgA },
    });
    assertEqual(setActiveInvalid.status, 401, 'organization/set-active invalid token status');
    const setActiveBOrgA = await clientBOpaque.api('/api/auth/organization/set-active', {
      method: 'POST',
      body: { organizationId: orgA },
    });
    assertEqual(setActiveBOrgA.status, 403, 'tenant B organization/set-active orgA status');
    const sessionBAfterDeniedSwitch = await clientBOpaque.api('/api/auth/get-session');
    assertEqual(sessionBAfterDeniedSwitch.status, 200, 'tenant B get-session after denied switch status');
    assertEqual(sessionBAfterDeniedSwitch.json?.session?.activeOrganizationId, orgB, 'denied org switch must leave persisted active org unchanged');
    const setActiveBOrgB = await clientBOpaque.api('/api/auth/organization/set-active', {
      method: 'POST',
      body: { organizationId: orgB },
    });
    assertEqual(setActiveBOrgB.status, 200, 'tenant B organization/set-active own org positive');

    // ── Org A 资源播种:host/apiKey/automation/chatHistory 全部走真实 API ──
    const machineId = `s09-machine-${suffix}`;
    const hostId = `${orgA}:${machineId}`;
    await clientA.controlTrpc('host.ensure', {
      organizationId: orgA,
      machineId,
      name: 'Tenant A workstation',
      version: 'e2e-v3',
      platform: process.platform === 'win32' ? 'windows' : process.platform,
      installSource: 'dev',
    });

    const keyName = `s09-key-${suffix}`.slice(0, 32);
    const createdKey = await clientA.controlTrpc('apiKey.create', { name: keyName, scopes: ['trpc:*'] });
    const plaintextKeyA = createdKey?.key;
    assert(typeof plaintextKeyA === 'string' && plaintextKeyA.startsWith('yhr_'), 'tenant A apiKey.create must return plaintext once');
    const keysA = await clientA.controlTrpc('apiKey.list', undefined, { query: true });
    assertEqual(keysA.length, 1, 'tenant A apiKey.list positive count');
    const keyIdA = keysA[0].id;
    const keyClientA = runtime.client();
    keyClientA.jwt = plaintextKeyA;
    const keyMe = await keyClientA.controlTrpc('user.me', undefined, { query: true });
    assertEqual(keyMe?.id, identityA.user.id, 'tenant A api key positive authentication');

    const automation = await clientA.controlTrpc('automation.create', {
      name: `S09 automation ${suffix}`,
      prompt: 'Tenant A private automation prompt.',
      agent: 'claude',
      targetHostId: machineId,
      rrule: 'FREQ=DAILY',
      dtstart: rfc3339Future(60 * 60 * 1000),
      timezone: 'UTC',
    });
    const automationId = automation?.id;
    assert(automationId, 'tenant A automation.create must return id');
    // 在 host 上线前 runNow:真实产生 skipped_offline 运行历史,供 stats 隔离对照。
    const offlineRun = await expectControlError(
      clientA.controlTrpc('automation.runNow', { id: automationId }),
      { code: 'PRECONDITION_FAILED', httpStatus: 412, transportStatus: 412 },
      'tenant A automation seed runNow before host online',
    );
    assertEqual(offlineRun.data?.automationErrorCode, 'host_offline', 'seed run must be host_offline');

    const marker = `wave4s09${suffix.replace(/[^a-z0-9]/gi, '').toLowerCase()}`;
    const chatSessionId = randomUUID();
    const workspaceId = randomUUID();
    const pushed = await clientA.controlTrpc('chatHistory.push', cloudChatPushInput(chatSessionId, workspaceId, marker));
    assertEqual(pushed?.ackedSeq, 4, 'tenant A chatHistory.push ack');

    // ── 真实 host-service 上线:/hosts/ 正向不只是“非 403”,而是穿过真实 relay。
    // HOME/USERPROFILE 与三个 HOME_DIR 前缀全部隔离到 temp root;HOST_CLIENT_ID
    // 固定为上面 host.ensure/automation 使用的 machineId。AUTH_TOKEN 直接给 RS256
    // JWT,host-service 的 JwtApiAuthProvider 会原样用于注册与 tunnel。
    const hostUserHome = join(runtime.root, 'host-user-home');
    const hostDesktopHome = join(runtime.root, 'yanhuo-desktop-home');
    hostService = await startHostService({
      apiUrl: runtime.baseUrl,
      relayUrl: runtime.baseUrl,
      authToken: identityA.jwt,
      organizationId: orgA,
      dbDir: runtime.root,
      logLabel: 's09-host-service',
      extraEnv: {
        HOST_CLIENT_ID: machineId,
        HOME: hostUserHome,
        USERPROFILE: hostUserHome,
        // 代码实际读取 *_HOME_DIR;YANHUO_DESKTOP_HOME / ISOLATED_TEST_MODE
        // 也显式设置,满足桌面仓库隔离测试约定并防止未来解析器回退到真实 home。
        YANHUO_DESKTOP_HOME: hostDesktopHome,
        YANHUO_DESKTOP_HOME_DIR: hostDesktopHome,
        SUPERSET_HOME_DIR: hostDesktopHome,
        PARADEV_HOME_DIR: hostDesktopHome,
        YANHUO_ISOLATED_TEST_MODE: '1',
        SENTRY_DSN: '',
      },
    });
    await waitFor(async () => {
      const presence = await clientA.api(`/presence?hostIds=${encodeURIComponent(hostId)}`);
      return presence.ok && presence.json?.hosts?.[hostId]?.online === true;
    }, { timeoutMs: 30000, intervalMs: 150, label: 'real host-service online' });
    const hostLog = `${hostService.proc.stdout()}\n${hostService.proc.stderr()}`;
    assert(hostLog.includes('registered as host (machine):'), 'real host-service must register through host.ensure');
    assert(hostLog.includes(machineId), 'real host-service must use the fixed HOST_CLIENT_ID machineId');
    const presenceA = await clientA.api(`/presence?hostIds=${encodeURIComponent(hostId)}`);
    assertEqual(presenceA.status, 200, 'tenant A presence positive status');
    assertEqual(presenceA.json?.hosts?.[hostId]?.online, true, 'tenant A presence positive online state');
    const presenceB = await clientB.api(`/presence?hostIds=${encodeURIComponent(hostId)}`);
    assertEqual(presenceB.status, 200, 'tenant B presence status (unauthorized hosts are omitted, not 403)');
    assertNotIncludes(presenceB.text, hostId, 'tenant B presence must omit tenant A hostId');
    assertNotIncludes(presenceB.text, '"online":true', 'tenant B presence must not expose tenant A online=true');

    // ── hosts/mobile 面:显式 Org A query 是 403;item mutation 是 404 非枚举 ──
    const mobileHostsA = await clientA.api(`/api/mobile/hosts?organizationId=${encodeURIComponent(orgA)}`);
    assertEqual(mobileHostsA.status, 200, 'tenant A mobile hosts positive status');
    assertIncludes(mobileHostsA.text, hostId, 'tenant A mobile hosts must include own hostId');
    const mobileHostsBOrgA = await clientB.api(`/api/mobile/hosts?organizationId=${encodeURIComponent(orgA)}`);
    await expectHttpStatus(mobileHostsBOrgA, 403, 'tenant B mobile hosts with organizationId=orgA');
    const mobileHostsBDefault = await clientB.api('/api/mobile/hosts');
    assertEqual(mobileHostsBDefault.status, 200, 'tenant B own mobile hosts status');
    assertNotIncludes(mobileHostsBDefault.text, hostId, 'tenant B default host list must not leak tenant A hostId');
    assertNotIncludes(mobileHostsBDefault.text, machineId, 'tenant B default host list must not leak tenant A machineId');

    const escapedMobileHost = encodeURIComponent(hostId);
    const patchB = await clientB.apiRaw(`/api/mobile/hosts/${escapedMobileHost}`, {
      method: 'PATCH',
      body: JSON.stringify({ name: 'hijacked-by-b' }),
      rawBody: true,
    });
    await expectHttpStatus(patchB, 404, 'tenant B PATCH tenant A mobile host');
    const deleteB = await clientB.apiRaw(`/api/mobile/hosts/${escapedMobileHost}`, { method: 'DELETE' });
    await expectHttpStatus(deleteB, 404, 'tenant B DELETE tenant A mobile host');
    const patchA = await clientA.apiRaw(`/api/mobile/hosts/${escapedMobileHost}`, {
      method: 'PATCH',
      body: JSON.stringify({ name: 'Tenant A workstation renamed' }),
      rawBody: true,
    });
    await expectHttpStatus(patchA, 200, 'tenant A PATCH own mobile host positive');

    // ── /hosts/ relay proxy:B 在控制面边界 403;A 经真实 host-service tRPC 200 ──
    const relayInput = encodeURIComponent(JSON.stringify({ 0: { json: null } }));
    const relayPath = `/hosts/${encodeURIComponent(hostId)}/trpc/health.check?batch=1&input=${relayInput}`;
    const relayB = await clientB.apiRaw(relayPath);
    await expectHttpStatus(relayB, 403, 'tenant B relay proxy /hosts tenant A');
    const relayA = await clientA.apiRaw(relayPath);
    await expectHttpStatus(relayA, 200, 'tenant A relay proxy own /hosts positive through real host-service');
    assertIncludes(relayA.text, '"status":"ok"', 'tenant A relay proxy response must be host-service health.check ok');
    assertIncludes(relayA.text, '"tunnelConnected":true', 'tenant A relay proxy response must prove the host tunnel is connected');

    // ── diagnostics:跨租户和无机台权限均 404 非枚举;owner 200 ──
    const diagnosticsPath = `/api/mobile/hosts/${escapedMobileHost}/diagnostics`;
    const diagB = await clientB.api(diagnosticsPath);
    assertEqual(diagB.status, 404, `tenant B diagnostics must be 404 non-enumeration: ${diagB.text}`);
    const diagA = await clientA.api(diagnosticsPath);
    assertEqual(diagA.status, 200, `tenant A diagnostics positive status: ${diagA.text}`);
    assertEqual(diagA.json?.online, true, 'tenant A diagnostics must reflect online real host-service');
    assert(diagA.json?.metrics && Array.isArray(diagA.json?.recentConnections), 'tenant A diagnostics payload shape');
    // 不把 secret 本身交给 assertNotIncludes:失败消息也会 echo needle。
    assert(!diagA.text.includes(identityA.jwt), 'diagnostics must not leak JWT');
    assert(!diagA.text.includes(plaintextKeyA), 'diagnostics must not leak api key');

    // ── host tRPC 面:B 显式 orgA list/access mutation 403;A 正向成功 ──
    const hostListA = await clientA.controlTrpc('host.list', { organizationId: orgA }, { query: true });
    assert(hostListA.some((host) => host.id === machineId), `tenant A host.list positive missing machine: ${JSON.stringify(hostListA)}`);
    const hostListBError = await expectControlError(
      clientB.controlTrpc('host.list', { organizationId: orgA }, { query: true }),
      { code: 'FORBIDDEN', httpStatus: 403, transportStatus: 403 },
      'tenant B host.list organizationId=orgA',
    );
    const cloudAccessA = await clientA.controlTrpc('host.setCloudWorkspaceAccess', {
      organizationId: orgA,
      machineId,
      allowed: true,
    });
    assertEqual(cloudAccessA?.allowed, true, 'tenant A host.setCloudWorkspaceAccess positive');
    const cloudAccessBError = await expectControlError(
      clientB.controlTrpc('host.setCloudWorkspaceAccess', { organizationId: orgA, machineId, allowed: true }),
      { code: 'FORBIDDEN', httpStatus: 403, transportStatus: 403 },
      'tenant B host.setCloudWorkspaceAccess orgA',
    );

    // ── apiKey:list 不跨用户泄露;跨用户 revoke 404 非枚举 ──
    const keysB = await clientB.controlTrpc('apiKey.list', undefined, { query: true });
    const keysBText = JSON.stringify(keysB);
    assertNotIncludes(keysBText, keyIdA, 'tenant B apiKey.list must not leak tenant A key id');
    assertNotIncludes(keysBText, keyName, 'tenant B apiKey.list must not leak tenant A key name');
    const apiKeyRevokeBError = await expectControlError(
      clientB.controlTrpc('apiKey.revoke', { id: keyIdA }),
      { code: 'NOT_FOUND', httpStatus: 404, transportStatus: 404 },
      'tenant B revoke tenant A apiKey',
    );
    const keysAAfterNegative = await clientA.controlTrpc('apiKey.list', undefined, { query: true });
    assertEqual(keysAAfterNegative.length, 1, 'tenant B failed revoke must not delete tenant A key');

    // ── automation:跨租户 get/runNow 404 非枚举;list/stats 不泄露 ──
    const automationGetA = await clientA.controlTrpc('automation.get', { id: automationId }, { query: true });
    assertEqual(automationGetA?.id, automationId, 'tenant A automation.get positive');
    const automationRunsA = await clientA.controlTrpc('automation.listRuns', { automationId, limit: 5 }, { query: true });
    assertEqual(automationRunsA.length, 1, 'tenant A automation.listRuns positive count');
    assertEqual(automationRunsA[0]?.status, 'skipped_offline', 'tenant A automation.listRuns positive offline run status');
    const automationGetBError = await expectControlError(
      clientB.controlTrpc('automation.get', { id: automationId }, { query: true }),
      { code: 'NOT_FOUND', httpStatus: 404, transportStatus: 404 },
      'tenant B automation.get tenant A id',
    );
    const automationRunNowBError = await expectControlError(
      clientB.controlTrpc('automation.runNow', { id: automationId }),
      { code: 'NOT_FOUND', httpStatus: 404, transportStatus: 404 },
      'tenant B automation.runNow tenant A id',
    );
    const automationListRunsBError = await expectControlError(
      clientB.controlTrpc('automation.listRuns', { automationId, limit: 5 }, { query: true }),
      { code: 'NOT_FOUND', httpStatus: 404, transportStatus: 404 },
      'tenant B automation.listRuns tenant A id',
    );
    const automationListB = await clientB.controlTrpc('automation.list', {}, { query: true });
    assert(!automationListB.some((row) => row.id === automationId), 'tenant B automation.list must not include tenant A automation');
    const statsA = await clientA.controlTrpc('automation.orgRunStats', undefined, { query: true });
    assertEqual(statsA?.missed, 1, 'tenant A orgRunStats positive missed count');
    const statsB = await clientB.controlTrpc('automation.orgRunStats', undefined, { query: true });
    assertEqual(statsB?.missed, 0, 'tenant B orgRunStats must not count tenant A missed run');
    assertEqual(statsB?.succeeded, 0, 'tenant B orgRunStats succeeded isolation');
    assertEqual(statsB?.failed, 0, 'tenant B orgRunStats failed isolation');

    // ── chatHistory:显式 orgA sessions/search 403;session events 404;默认 search 空 ──
    const chatSessionsBOrgAError = await expectControlError(
      clientB.controlTrpc('chatHistory.sessions', { organizationId: orgA, limit: 5 }, { query: true }),
      { code: 'FORBIDDEN', httpStatus: 403, transportStatus: 403 },
      'tenant B chatHistory.sessions organizationId=orgA',
    );
    const searchA = await clientA.controlTrpc('chatHistory.search', { query: marker, limit: 5 }, { query: true });
    const hitA = searchA.find((row) => row.sessionId === chatSessionId);
    assert(hitA, `tenant A chatHistory.search positive missing hit: ${JSON.stringify(searchA)}`);
    assertIncludes(hitA.snippet ?? '', marker, 'tenant A search snippet positive');
    const chatSearchBOrgAError = await expectControlError(
      clientB.controlTrpc('chatHistory.search', { query: marker, organizationId: orgA, limit: 5 }, { query: true }),
      { code: 'FORBIDDEN', httpStatus: 403, transportStatus: 403 },
      'tenant B chatHistory.search organizationId=orgA',
    );
    const searchBDefault = await clientB.controlTrpc('chatHistory.search', { query: marker, limit: 5 }, { query: true });
    assert(!searchBDefault.some((row) => row.sessionId === chatSessionId), 'tenant B default chatHistory.search must not hit tenant A session');
    const chatEventsBError = await expectControlError(
      clientB.controlTrpc('chatHistory.events', { chatSessionId, limit: 5 }, { query: true }),
      { code: 'NOT_FOUND', httpStatus: 404, transportStatus: 404 },
      'tenant B chatHistory.events tenant A session',
    );

    const hostExited = await Promise.race([
      hostService.proc.exited.then(() => true),
      Promise.resolve(false),
    ]);
    assertEqual(hostExited, false, 'real host-service must still be running at the end of the scenario');
    return {
      baseUrl: runtime.baseUrl,
      orgA,
      orgB,
      hostId,
      positive: {
        organizationSetActiveOwnOrg: setActiveBOrgB.status,
        relayProxyHealth: relayA.status,
        presence: { status: presenceA.status, online: presenceA.json?.hosts?.[hostId]?.online === true },
        diagnostics: { status: diagA.status, online: diagA.json?.online },
        hostList: 'tenant A sees own machine',
        apiKey: 'tenant A key authenticates and remains after tenant B revoke 404',
        automation: { get: true, runStatus: automationRunsA[0]?.status, missedRuns: statsA.missed },
        chatHistory: { searchHitSessionId: hitA.sessionId },
      },
      negativeMatrix: {
        'POST /api/auth/organization/set-active invalid token': setActiveInvalid.status,
        'POST /api/auth/organization/set-active orgA as tenant B': setActiveBOrgA.status,
        'GET /api/mobile/hosts?organizationId=orgA': mobileHostsBOrgA.status,
        'PATCH /api/mobile/hosts/{orgA:machine}': patchB.status,
        'DELETE /api/mobile/hosts/{orgA:machine}': deleteB.status,
        'GET /hosts/{orgA:machine}/trpc/health.check': relayB.status,
        'GET /presence?hostIds={orgA:machine}': presenceB.status,
        'GET /api/mobile/hosts/{orgA:machine}/diagnostics': diagB.status,
        'host.list organizationId=orgA': hostListBError.httpStatus,
        'host.setCloudWorkspaceAccess orgA': cloudAccessBError.httpStatus,
        'apiKey.revoke cross-user key': apiKeyRevokeBError.httpStatus,
        'automation.get cross-tenant id': automationGetBError.httpStatus,
        'automation.runNow cross-tenant id': automationRunNowBError.httpStatus,
        'automation.listRuns cross-tenant id': automationListRunsBError.httpStatus,
        'chatHistory.sessions organizationId=orgA': chatSessionsBOrgAError.httpStatus,
        'chatHistory.search organizationId=orgA': chatSearchBOrgAError.httpStatus,
        'chatHistory.events cross-tenant session': chatEventsBError.httpStatus,
      },
      sourceSemantics: 'REST/mobile diagnostics+host item are 404 non-enumeration; explicit org list/search/access checks are 403; owner-scoped apiKey/automation object access is 404 non-enumeration; presence omits unauthorized hosts with HTTP 200',
      relayEvidence: 'positive /hosts/trpc/health.check traversed real controld /v2/control + /v2/dial relay into an isolated real bun host-service process',
    };
  } finally {
    if (hostService) await hostService.proc.kill();
    await runtime.close();
  }
}
