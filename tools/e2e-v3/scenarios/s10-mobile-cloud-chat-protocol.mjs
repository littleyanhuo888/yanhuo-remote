// s10 — 手机云端协议全链路:WS ticket、relayed chat-v3 stream、审批、cursor
// resync 与离线 command resend dedupe。
// 真实边界:controld/relay/host-service/yanhuo.exe/ACP/git workspace 全真实;
// 只有外部模型 API 由本地确定性 mock OpenAI-chat server 替代(本仓 e2e 惯例)。
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assert, assertEqual, assertIncludes } from '../lib/assert.mjs';
import { sleep, waitFor } from '../lib/env.mjs';
import { openAiChatTextSse, openAiChatToolCallSse, startMockModelServer } from '../lib/mockLlm.mjs';
import { signUpSignInAndJwt } from '../lib/controlPlaneHarness.mjs';
import { ControlClient } from '../lib/controlClient.mjs';
import { startHttpFaultProxy } from '../lib/faultProxy.mjs';
import {
  ChatStreamClient,
  chatStreamUrl,
  createMobileProjectWorkspace,
  probeWebSocketHandshake,
  startMobileCloudStack,
} from '../lib/mobileCloudHarness.mjs';

const TARGET_FILE = 's10-approval-target.txt';
const TARGET_CONTENT = 'created through the mobile approval path\n';
const FINAL_TEXT = 'created s10 approval file';
const OFFLINE_TEXT_A = 'S10_OFFLINE_OUTBOX_A: replay after reconnect';
const OFFLINE_TEXT_B = 'S10_OFFLINE_OUTBOX_B: replay after reconnect';
const OFFLINE_PONG_A = 'S10_OFFLINE_PONG_A';
const OFFLINE_PONG_B = 'S10_OFFLINE_PONG_B';

function messageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === 'string' ? part : part?.text ?? '')).join('');
  }
  return content == null ? '' : String(content);
}

function lastUserText(messages) {
  const last = [...(messages ?? [])].reverse().find((message) => message?.role === 'user');
  return messageText(last?.content);
}

/**
 * offlineOutbox 是浏览器模块,只在 timer 上使用 window.setTimeout。Node 宿主
 * 直 import 时补最小 window timer bridge;不替换 IndexedDB 判定、存储、重试
 * 或 FIFO 逻辑。若宿主已有 window(未来 jsdom/electron 驱动),原样保留。
 */
function installWindowTimerBridge() {
  if (globalThis.window) return () => {};
  const bridged = {
    setTimeout: (...args) => setTimeout(...args),
    clearTimeout: (...args) => clearTimeout(...args),
  };
  Object.defineProperty(globalThis, 'window', {
    value: bridged,
    configurable: true,
    writable: true,
  });
  return () => {
    if (globalThis.window === bridged) delete globalThis.window;
  };
}

async function mintWsTicket(baseUrl, jwt) {
  const response = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
    method: 'POST',
    headers: { authorization: `Bearer ${jwt}` },
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* handled below */ }
  assert(response.status === 200, `ws-ticket must return 200, got ${response.status}: ${text.slice(0, 160)}`);
  assert(typeof json?.ticket === 'string' && json.ticket.length >= 32, 'ws-ticket response must carry a random ticket');
  assert(typeof json?.expiresAt === 'string', 'ws-ticket response must carry expiresAt');
  return {
    ticket: json.ticket,
    expiresAt: json.expiresAt,
    cacheControl: response.headers.get('cache-control') ?? '',
  };
}

function serializeCursor(cursor) {
  return `${cursor.epoch}:${cursor.seq}`;
}

export default async function s10MobileCloudChatProtocol() {
  const offlineModelOrder = [];
  const offlineModelUserTexts = [];
  const modelServer = await startMockModelServer((request) => {
    const messages = request.body?.messages ?? [];
    // A/B 判断必须看【最后一条】user:同一 chat session 的后续请求携带完整
    // 历史,序列化全文中先出现 A 并不意味着本轮 prompt 是 A。
    const userText = lastUserText(messages);
    // yanhuo 在 trailing user message 后合并 ephemeral task-state;task-state
    // 的“requirements”摘要会包含早前 A/B 文本。分类只能看状态注入前的当前
    // prompt 本体,否则 B 请求会因摘要提及 A 而被误判成 A。
    const currentPromptText = userText.split('\n\n[Yanhuo task state', 1)[0];
    if (currentPromptText.includes(OFFLINE_TEXT_A)) {
      offlineModelOrder.push('A');
      offlineModelUserTexts.push(userText.slice(0, 500));
      return {
        sse: openAiChatTextSse(OFFLINE_PONG_A, {
          chunks: 2,
          usage: { prompt_tokens: 10, completion_tokens: 4 },
        }),
      };
    }
    if (currentPromptText.includes(OFFLINE_TEXT_B)) {
      offlineModelOrder.push('B');
      offlineModelUserTexts.push(userText.slice(0, 500));
      return {
        sse: openAiChatTextSse(OFFLINE_PONG_B, {
          chunks: 2,
          usage: { prompt_tokens: 10, completion_tokens: 4 },
        }),
      };
    }
    if (messages.some((message) => message.role === 'tool')) {
      return {
        sse: openAiChatTextSse(FINAL_TEXT, {
          chunks: 3,
          usage: { prompt_tokens: 12, completion_tokens: 5 },
        }),
      };
    }
    return {
      sse: openAiChatToolCallSse([{
        id: 'call-mobile-write',
        name: 'write_file',
        arguments: { path: TARGET_FILE, content: TARGET_CONTENT },
        argumentChunks: 4,
      }], { usage: { prompt_tokens: 8, completion_tokens: 3 } }),
    };
  });

  let stack = null;
  let sessionId = null;
  let faultProxy = null;
  let outbox = null;
  let restoreWindowTimerBridge = () => {};
  const streams = [];
  try {
    stack = await startMobileCloudStack('s10mobile', { modelBaseUrl: modelServer.baseUrl });
    const { client, control, hostId } = stack;

    // TTL probe is deliberately started before the expensive chat flow, so the
    // real 60-second server-side expiry is tested in parallel instead of being
    // simulated or shortened.  The session id is irrelevant here: an expired
    // ticket must be rejected by controld before any host/stream lookup.
    const expiryTicket = await mintWsTicket(control.baseUrl, client.jwt);
    assertIncludes(expiryTicket.cacheControl, 'no-store', 'ws-ticket Cache-Control');
    const ttlMs = Date.parse(expiryTicket.expiresAt) - Date.now();
    assert(ttlMs > 55_000 && ttlMs <= 61_000, `ws-ticket TTL must be about 60s, got ${ttlMs}ms`);
    const expiredTicketProbe = (async () => {
      const waitMs = Math.max(0, Date.parse(expiryTicket.expiresAt) - Date.now() + 500);
      await sleep(waitMs);
      const expiredProbe = await probeWebSocketHandshake(chatStreamUrl(
        control.baseUrl,
        hostId,
        randomUUID(),
        { ticket: expiryTicket.ticket },
      ));
      return { waitMs, status: expiredProbe.status, body: expiredProbe.body.trim() };
    })().then(
      (value) => ({ ok: true, ...value }),
      (error) => ({ ok: false, error: String(error?.stack ?? error) }),
    );

    // A second, independent tenant.  No membership fixture is added: the point
    // of the negative check is that a valid ticket for user B is still not a
    // capability for user A's host.
    const clientB = control.client();
    const identityB = await signUpSignInAndJwt(clientB, {
      email: `s10-b-${randomUUID().slice(0, 8)}@example.com`,
      password: `e2e-${randomUUID()}`,
      name: 'S10 Tenant B',
    });
    assert(identityB.jwt, 'tenant B JWT must be minted');

    const workspace = await createMobileProjectWorkspace(client, hostId, {
      parentDir: join(stack.root, 'projects'),
      name: 'S10 Mobile Cloud',
      dirName: 's10-mobile-cloud',
    });
    assert(workspace.projectCreated === true && workspace.workspaceCreated === true, 'project/workspace must really be created');
    assert(existsSync(join(workspace.worktreePath, '.git')), 'workspace must be a real git worktree');

    const createCommandId = randomUUID();
    const createInput = {
      commandId: createCommandId,
      workspaceId: workspace.workspaceId,
      harness: 'yanhuo-coder-acp',
      modeId: 'default',
    };
    const created = await client.chatV3(hostId, 'createSession', createInput);
    sessionId = created.sessionId;
    assert(sessionId && created.epoch, `createSession must return sessionId+epoch, got ${JSON.stringify(created)}`);

    // Offline replay of the original create command must collapse to the same
    // session instead of launching a second ACP child.
    const replayedCreate = await client.chatV3(hostId, 'createSession', createInput);
    assertEqual(replayedCreate.sessionId, sessionId, 'createSession commandId replay sessionId');
    assertEqual(replayedCreate.epoch, created.epoch, 'createSession commandId replay epoch');

    // First use of the first ticket opens the real relayed chat-v3 WebSocket.
    const firstTicket = await mintWsTicket(control.baseUrl, client.jwt);
    const streamUrl = chatStreamUrl(control.baseUrl, hostId, sessionId, { ticket: firstTicket.ticket });
    const stream = await ChatStreamClient.connect(streamUrl, 'initial chat-v3 stream');
    streams.push(stream);
    await stream.waitForEnvelope(
      (envelope) => envelope.event?.type === 'session' && envelope.cursor?.epoch === created.epoch,
      'initial replayed session envelope',
      20000,
    );

    // Reusing the same single-use ticket must be rejected even while the first
    // stream is still open; omitting the ticket is rejected before host access.
    const reuseProbe = await probeWebSocketHandshake(streamUrl);
    assertEqual(reuseProbe.status, 401, 'reused ws ticket handshake status');
    const missingProbe = await probeWebSocketHandshake(chatStreamUrl(control.baseUrl, hostId, sessionId));
    assertEqual(missingProbe.status, 401, 'missing ws ticket handshake status');

    // A valid ticket from an independent tenant is well-formed but not a
    // capability for this host: relay authorization must be 403, not 401/200.
    const ticketB = await mintWsTicket(control.baseUrl, clientB.jwt);
    const crossTenantProbe = await probeWebSocketHandshake(chatStreamUrl(control.baseUrl, hostId, sessionId, { ticket: ticketB.ticket }));
    assertEqual(crossTenantProbe.status, 403, 'cross-tenant ws ticket handshake status');

    const promptInput = {
      commandId: randomUUID(),
      sessionId,
      clientId: randomUUID(),
      content: [{ type: 'text', text: `Create ${TARGET_FILE} with the exact requested content.` }],
    };
    // Simulate a mobile offline outbox retry racing/duplicating the original
    // mutation.  The identical commandId is the mobile contract.
    const [promptFirst, promptDuplicate] = await Promise.all([
      client.chatV3(hostId, 'prompt', promptInput),
      client.chatV3(hostId, 'prompt', promptInput),
    ]);
    assertEqual(promptDuplicate.itemId, promptFirst.itemId, 'concurrent duplicate prompt itemId');
    assertEqual(promptDuplicate.queued, promptFirst.queued, 'concurrent duplicate prompt queued flag');

    const approvalEnvelope = await stream.waitForEnvelope(
      (envelope) => envelope.event?.type === 'item'
        && envelope.event.item.kind === 'approval_request'
        && envelope.event.item.status === 'pending',
      'pending approval_request envelope',
      30000,
    );
    const approval = approvalEnvelope.event.item;
    assert((approval.options ?? []).some((option) => option.optionId === 'allow_once'), `approval must expose allow_once: ${JSON.stringify(approval.options)}`);
    assert(!existsSync(join(workspace.worktreePath, TARGET_FILE)), 'write_file must not execute before approval');
    const cursorBeforeApproval = stream.latestCursor();
    assert(cursorBeforeApproval, 'stream must expose a durable cursor before approval');

    await client.chatV3(hostId, 'respondToApproval', {
      commandId: randomUUID(),
      sessionId,
      approvalId: approval.id,
      decision: { type: 'option', optionId: 'allow_once' },
    });

    const completedTurnEnvelope = await stream.waitForEnvelope(
      (envelope) => envelope.event?.type === 'turn' && envelope.event.turn.status === 'completed',
      'completed turn envelope',
      35000,
    );
    const turnId = completedTurnEnvelope.event.turn.id;
    assert(turnId, 'completed turn must carry turnId');

    await waitFor(async () => existsSync(join(workspace.worktreePath, TARGET_FILE)), {
      timeoutMs: 5000,
      intervalMs: 50,
      label: 'approved write_file target exists',
    });
    assertEqual(readFileSync(join(workspace.worktreePath, TARGET_FILE), 'utf8'), TARGET_CONTENT, 'approved write_file target content');

    const textDeltaCombined = stream.envelopes
      .map((envelope) => envelope.delta)
      .filter((delta) => delta?.type === 'text')
      .map((delta) => delta.append)
      .join('');
    assertIncludes(textDeltaCombined, FINAL_TEXT, 'relayed text delta stream');

    await stream.waitForEnvelope(
      (envelope) => envelope.event?.type === 'item'
        && envelope.event.item.kind === 'approval_request'
        && envelope.event.item.id === approval.id
        && envelope.event.item.status === 'answered'
        && envelope.event.item.decision?.type === 'option'
        && envelope.event.item.decision?.optionId === 'allow_once',
      'answered approval envelope',
      5000,
    );

    // Ack-loss/offline resend after completion must still hit CommandDedupe:
    // same response, exactly one durable user message, and exactly two model
    // turns (tool-call request + post-tool final request), not a duplicated turn.
    const lateDuplicate = await client.chatV3(hostId, 'prompt', promptInput);
    assertEqual(lateDuplicate.itemId, promptFirst.itemId, 'late duplicate prompt itemId');
    assertEqual(lateDuplicate.queued, promptFirst.queued, 'late duplicate prompt queued flag');
    const itemsPage = await client.chatV3(hostId, 'getItems', { sessionId, limit: 200 }, { query: true });
    assert(itemsPage?.ok === true, `getItems must succeed: ${JSON.stringify(itemsPage)}`);
    const userMessages = itemsPage.envelopes
      .map((envelope) => envelope.event?.item)
      .filter((item) => item?.kind === 'user_message' && item.clientId === promptInput.clientId);
    // A single accepted prompt normally has two journal rows for the same
    // logical item: the optimistic row and the delivered row written when the
    // harness turn starts.  Dedupe is therefore about identity/model work, not
    // about suppressing that legitimate lifecycle update.
    const distinctUserMessageIds = new Set(userMessages.map((item) => item.id));
    assertEqual(distinctUserMessageIds.size, 1, 'distinct durable user-message count after duplicate prompt resend');
    assertEqual(modelServer.requests.length, 2, 'mock model request count after duplicate prompt resend');

    // Mobile reconnect/cursor resync: replay strictly after the cursor captured
    // before approval, and observe the completed turn without re-reading older rows.
    const resyncTicket = await mintWsTicket(control.baseUrl, client.jwt);
    const resyncStream = await ChatStreamClient.connect(chatStreamUrl(control.baseUrl, hostId, sessionId, {
      ticket: resyncTicket.ticket,
      since: serializeCursor(cursorBeforeApproval),
    }), 'cursor-resync chat-v3 stream');
    streams.push(resyncStream);
    await resyncStream.waitForEnvelope(
      (envelope) => envelope.event?.type === 'turn' && envelope.event.turn.status === 'completed',
      'cursor-resync completed turn',
      10000,
    );
    const staleDurable = resyncStream.durableEnvelopes()
      .filter((envelope) => envelope.cursor.epoch === cursorBeforeApproval.epoch && envelope.cursor.seq <= cursorBeforeApproval.seq);
    assertEqual(staleDurable.length, 0, 'cursor-resync must not replay rows at/before since cursor');
    assert(resyncStream.durableEnvelopes().length > 0, 'cursor-resync stream must replay durable rows after the cursor');

    // Parseable but impossible cursors are honest reset envelopes, not silent hangs.
    const badCursorTicket = await mintWsTicket(control.baseUrl, client.jwt);
    const badCursorStream = await ChatStreamClient.connect(chatStreamUrl(control.baseUrl, hostId, sessionId, {
      ticket: badCursorTicket.ticket,
      since: `${created.epoch}:999999`,
    }), 'invalid-cursor chat-v3 stream');
    streams.push(badCursorStream);
    await badCursorStream.waitForEnvelope(
      (envelope) => envelope.reset?.reason === 'invalid_cursor',
      'invalid_cursor reset envelope',
      8000,
    );

    // ── 离线发件箱断网重连补发(真实移动客户端 outbox 实现 + 真实 TCP 故障) ──
    // 这不是重复 mutation 的近似:这里直接 import yanhuo-remote-v2/web 的
    // offlineOutbox.ts,先 durable enqueue;再用本地故障注入代理真实切断
    // mobile-client → controld 的 TCP/HTTP 路径。恢复后同一份 commandId/clientId
    // 经同一 chat-v3 wire 形状串行补发。IndexedDB 在 Node 宿主不存在,outbox
    // 自身的诚实降级会报告 memory;断网/重连发生在同一“页面生命周期”内,
    // 因此内存退化不改变本场景语义,并在 evidence 中显式记录。
    faultProxy = await startHttpFaultProxy(control.baseUrl, { label: 's10-outbox-network-partition' });
    const partitionedClient = new ControlClient(faultProxy.baseUrl);
    partitionedClient.useBearer(client.jwt);
    partitionedClient.user = client.user;
    restoreWindowTimerBridge = installWindowTimerBridge();
    const {
      createOfflineOutbox,
      createPromptOutboxSender,
    } = await import('../../../yanhuo-remote-v2/web/src/lib/transport/offlineOutbox.ts');
    const outboxUserId = stack.identity.user?.id ?? client.user?.id ?? 's10-mobile-user';
    outbox = createOfflineOutbox({ userId: outboxUserId });
    const outboxPersistence = await outbox.persistence();
    assert(['memory', 'indexeddb'].includes(outboxPersistence), `unexpected outbox persistence mode ${outboxPersistence}`);
    const promptTransport = {
      // ControlCloudTransport.prompt 的无图片分支:commandId 与 clientId 同值,
      // POST /chat-v3/trpc/prompt,content 只含 text part。图片上传不是本场景路径。
      async prompt(recordHostId, recordSessionId, text, images = [], clientId) {
        if (images.length > 0) throw new Error('s10 outbox test does not use image attachments');
        await partitionedClient.chatV3(recordHostId, 'prompt', {
          commandId: clientId,
          sessionId: recordSessionId,
          clientId,
          content: [{ type: 'text', text }],
        });
      },
    };
    const outboxSender = createPromptOutboxSender(promptTransport);
    const modelRequestsBeforeOutbox = modelServer.requests.length;
    const offlineClientIdA = randomUUID();
    const offlineClientIdB = randomUUID();

    faultProxy.setOffline(true);
    const offlineRecordA = await outbox.enqueuePrompt({
      hostId,
      sessionId,
      text: OFFLINE_TEXT_A,
      clientId: offlineClientIdA,
    });
    // createdAt 是毫秒精度;隔开 3ms 使严格 FIFO 断言不依赖同毫秒 tie-break。
    await sleep(3);
    const offlineRecordB = await outbox.enqueuePrompt({
      hostId,
      sessionId,
      text: OFFLINE_TEXT_B,
      clientId: offlineClientIdB,
    });
    assertEqual(offlineRecordA.commandId, offlineClientIdA, 'offline A commandId must equal clientId');
    assertEqual(offlineRecordB.commandId, offlineClientIdB, 'offline B commandId must equal clientId');
    const durableBeforeSend = await outbox.list();
    assertEqual(durableBeforeSend.length, 2, 'offline outbox must durably list both records before send');
    assert(durableBeforeSend.every((row) => row.state === 'queued' && row.attempts === 0), `offline records must start queued/attempts=0: ${JSON.stringify(durableBeforeSend)}`);

    await outbox.flush(outboxSender);
    const offlineRows = await outbox.list();
    assertEqual(offlineRows.length, 2, 'network-cut records must remain in outbox');
    assert(offlineRows.every((row) => row.state === 'queued' && row.attempts === 1 && row.lastError), `offline rows must be retryable queued with one attempt: ${JSON.stringify(offlineRows)}`);
    assertEqual(modelServer.requests.length, modelRequestsBeforeOutbox, 'no model request may execute while the mobile network is cut');
    assert(faultProxy.stats.offlineCuts >= 2, `fault proxy must really cut offline sends: ${JSON.stringify(faultProxy.stats)}`);

    faultProxy.setOffline(false);
    await outbox.flush(outboxSender);
    assertEqual((await outbox.list()).length, 0, 'successful reconnect replay must delete outbox records');
    await waitFor(() => offlineModelOrder.length >= 2, {
      timeoutMs: 30000,
      intervalMs: 120,
      label: 'offline replayed prompts reach mock model',
    });
    assertEqual(offlineModelOrder.slice(0, 2).join(','), 'A,B', `offline outbox replay order must be FIFO; userTexts=${JSON.stringify(offlineModelUserTexts)}`);
    const streamedText = () => stream.envelopes
      .map((envelope) => envelope.delta)
      .filter((delta) => delta?.type === 'text')
      .map((delta) => delta.append)
      .join('');
    await waitFor(() => streamedText().includes(OFFLINE_PONG_A) && streamedText().includes(OFFLINE_PONG_B), {
      timeoutMs: 30000,
      intervalMs: 120,
      label: 'offline replay pong text deltas on live chat-v3 stream',
    });
    assertEqual(modelServer.requests.length, modelRequestsBeforeOutbox + 2, 'offline reconnect must cause exactly one model turn per replayed prompt');

    const offlineItemsPage = await client.chatV3(hostId, 'getItems', { sessionId, limit: 500 }, { query: true });
    assert(offlineItemsPage?.ok === true, `getItems after offline replay must succeed: ${JSON.stringify(offlineItemsPage)}`);
    const offlineUserMessages = offlineItemsPage.envelopes
      .map((envelope) => envelope.event?.item)
      .filter((item) => item?.kind === 'user_message' && [offlineClientIdA, offlineClientIdB].includes(item.clientId));
    const distinctOfflineItemIds = new Set(offlineUserMessages.map((item) => item.id));
    assertEqual(distinctOfflineItemIds.size, 2, 'exactly two distinct durable offline user messages');
    for (const clientId of [offlineClientIdA, offlineClientIdB]) {
      const rows = offlineUserMessages.filter((item) => item.clientId === clientId);
      assertEqual(new Set(rows.map((item) => item.id)).size, 1, `offline user message ${clientId} must not duplicate durable identity`);
    }
    assert(faultProxy.stats.forwarded >= 2, `fault proxy must forward replayed requests after reconnect: ${JSON.stringify(faultProxy.stats)}`);

    const expiryResult = await expiredTicketProbe;
    assert(expiryResult.ok, `expired-ticket probe errored: ${expiryResult.error ?? 'unknown'}`);
    assertEqual(expiryResult.status, 401, 'expired ws ticket handshake status');

    return {
      hostId,
      workspaceId: workspace.workspaceId,
      sessionId,
      turnId,
      approvalId: approval.id,
      promptItemId: promptFirst.itemId,
      modelRequests: modelServer.requests.length,
      wsTicket: {
        ttlMs,
        cacheControl: expiryTicket.cacheControl,
        firstUse: '101/native-open',
        reuseStatus: reuseProbe.status,
        missingStatus: missingProbe.status,
        crossTenantStatus: crossTenantProbe.status,
        expiredStatus: expiryResult.status,
        expiryWaitMs: expiryResult.waitMs,
      },
      stream: {
        initialEnvelopes: stream.envelopes.length,
        cursorBeforeApproval,
        resyncEnvelopes: resyncStream.envelopes.length,
        invalidCursorResetObserved: true,
        textDeltaCombined,
      },
      offlineResend: {
        createSessionSameSession: replayedCreate.sessionId === sessionId,
        duplicatePromptSameItem: lateDuplicate.itemId === promptFirst.itemId,
        durableUserMessageRows: userMessages.length,
        distinctDurableUserMessages: distinctUserMessageIds.size,
      },
      realMobileOfflineOutbox: {
        module: 'yanhuo-remote-v2/web/src/lib/transport/offlineOutbox.ts (imported directly, not reimplemented)',
        persistence: outboxPersistence,
        networkFaultInjection: 'local HTTP proxy destroyed real TCP connections while offline; upstream controld remained unmocked',
        recordsBeforeSend: durableBeforeSend.length,
        retryableRowsAfterCut: offlineRows.length,
        attemptsAfterCut: offlineRows.map((row) => row.attempts),
        fifoModelOrder: offlineModelOrder.slice(0, 2),
        modelUserTextProbe: offlineModelUserTexts,
        replayedClientIds: [offlineClientIdA, offlineClientIdB],
        durableDistinctUserMessages: distinctOfflineItemIds.size,
        proxyStats: faultProxy?.stats ?? {},
        transportWire: 'ControlCloudTransport.prompt-equivalent chat-v3 mutation, no-image branch',
        nodeHostBridge: 'minimal window.setTimeout/clearTimeout bridge only; outbox storage/replay/idempotency logic unchanged',
      },
      file: {
        path: TARGET_FILE,
        content: TARGET_CONTENT,
      },
      boundary: 'mock replaces only the external paid model API; controld relay/tunnel/host-service/yanhuo.exe ACP/git workspace are real',
    };
  } finally {
    for (const stream of streams.splice(0)) {
      await stream.close().catch(() => {});
    }
    try { outbox?.close(); } catch { /* best effort */ }
    restoreWindowTimerBridge();
    if (faultProxy) await faultProxy.close().catch(() => {});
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
