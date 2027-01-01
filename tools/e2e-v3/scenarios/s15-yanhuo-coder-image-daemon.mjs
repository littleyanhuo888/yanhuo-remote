// S15 — yanhuo-coder v0.3.x image via acp --daemon.
// Real compiled yanhuo.exe + real host-service/AcpAdapter + local mock provider.
// Asserts promptCapabilities.image, lossless image payload at the mock, persisted
// reply, and disconnect + incremental resume.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { assert, assertEqual, assertIncludes, assertNotIncludes } from '../lib/assert.mjs';
import { waitFor } from '../lib/env.mjs';
import { openAiChatTextSse, startMockModelServer } from '../lib/mockLlm.mjs';
import { AcpE2EClient } from '../lib/acpClient.mjs';
import { shutdownDaemonForHome } from '../lib/daemonClient.mjs';
import {
  ChatStreamClient,
  chatStreamUrl,
  createMobileProjectWorkspace,
  findPidsByCommandLine,
  startMobileCloudStack,
} from '../lib/mobileCloudHarness.mjs';
import { agentText, waitForCompletedTurn } from '../lib/chatWait.mjs';

const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const IMAGE_PROMPT = 'S15_IMAGE_PROMPT describe the attached pixel';
const IMAGE_REPLY = 's15 mock saw the image';
const SECOND_PROMPT = 'S15_SECOND_PROMPT after incremental resume';
const SECOND_REPLY = 's15 second turn after resume';

function imagePayloadFromBody(body) {
  const messages = body?.messages ?? [];
  for (const message of messages) {
    if (message?.role !== 'user' || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part?.type === 'image_url' && typeof part.image_url?.url === 'string') {
        return part.image_url.url;
      }
    }
  }
  return undefined;
}

function serializeCursor(cursor) {
  return `${cursor.epoch}:${cursor.seq}`;
}

async function mintWsTicket(baseUrl, jwt) {
  const response = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
    method: 'POST',
    headers: { authorization: `Bearer ${jwt}` },
  });
  const json = await response.json();
  assert(response.status === 200, `ws-ticket must return 200, got ${response.status}`);
  return json.ticket;
}

export default async function s15YanhuoCoderImageDaemon() {
  const modelServer = await startMockModelServer((request) => {
    const text = JSON.stringify(request.body);
    if (text.includes(SECOND_PROMPT)) {
      return { sse: openAiChatTextSse(SECOND_REPLY, { usage: { prompt_tokens: 16, completion_tokens: 5 } }) };
    }
    return { sse: openAiChatTextSse(IMAGE_REPLY, { usage: { prompt_tokens: 120, completion_tokens: 4 } }) };
  });

  let stack = null;
  let sessionId = null;
  let probeClient = null;
  const streams = [];
  try {
    stack = await startMobileCloudStack('s15image', {
      modelBaseUrl: modelServer.baseUrl,
      useDaemon: true,
      supportsImages: true,
      permissionMode: 'bypassPermissions',
    });
    const { client, control, hostId, yanhuoCli, coderHome } = stack;

    probeClient = new AcpE2EClient(yanhuoCli, ['acp', '--daemon'], {
      cwd: stack.root,
      env: { YANHUO_CODER_HOME: coderHome },
    });
    const init = await probeClient.request('initialize', {
      protocolVersion: 2,
      clientCapabilities: {},
      capabilities: {},
    });
    const imageCap = init?.capabilities?.promptCapabilities?.image
      ?? init?.agentCapabilities?.promptCapabilities?.image;
    assertEqual(imageCap, true, `compiled yanhuo ACP must advertise promptCapabilities.image=true, got ${JSON.stringify(init?.capabilities ?? init?.agentCapabilities)}`);
    assert(
      init?._meta?.yanhuo?.incrementalResume?.afterSeq === true
        || init?._meta?.yanhuo?.incrementalResume?.cursor === true,
      `daemon ACP must advertise incrementalResume, got ${JSON.stringify(init?._meta?.yanhuo)}`,
    );
    probeClient.kill();
    probeClient = null;

    const workspace = await createMobileProjectWorkspace(client, hostId, {
      parentDir: join(stack.root, 'projects'),
      name: 'S15 Image Daemon',
      dirName: 's15-image-daemon',
    });
    const created = await client.chatV3(hostId, 'createSession', {
      commandId: randomUUID(),
      workspaceId: workspace.workspaceId,
      harness: 'yanhuo-coder-acp',
    });
    sessionId = created.sessionId;
    assert(sessionId, `createSession must return sessionId: ${JSON.stringify(created)}`);

    await waitFor(() => findPidsByCommandLine(yanhuoCli).length > 0, {
      timeoutMs: 20000,
      intervalMs: 200,
      label: 'yanhuo acp --daemon process from this run temp bin',
    });
    const daemonAcpPids = findPidsByCommandLine(yanhuoCli);
    assert(daemonAcpPids.length > 0, 'host-service must launch compiled yanhuo.exe for the daemon ACP session');

    const ticket = await mintWsTicket(control.baseUrl, client.jwt);
    const stream = await ChatStreamClient.connect(
      chatStreamUrl(control.baseUrl, hostId, sessionId, { ticket }),
      's15 chat stream',
    );
    streams.push(stream);
    await stream.waitForEnvelope(
      (envelope) => envelope.event?.type === 'session',
      's15 initial session envelope',
      25000,
    );

    const uploaded = await client.hostRouter(hostId, 'attachments.upload', {
      data: { kind: 'base64', data: PNG_1X1 },
      mediaType: 'image/png',
      originalFilename: 's15-pixel.png',
    });
    assert(typeof uploaded?.attachmentId === 'string', `attachments.upload must return attachmentId: ${JSON.stringify(uploaded)}`);

    const prompt = await client.chatV3(hostId, 'prompt', {
      commandId: randomUUID(),
      sessionId,
      clientId: randomUUID(),
      content: [
        { type: 'text', text: IMAGE_PROMPT },
        {
          type: 'attachment',
          attachmentId: uploaded.attachmentId,
          name: 's15-pixel.png',
          mimeType: 'image/png',
          sizeBytes: Buffer.from(PNG_1X1, 'base64').length,
        },
      ],
    });
    const firstTurn = await waitForCompletedTurn(client, hostId, sessionId, {
      promptItemId: prompt.itemId,
      timeoutMs: 45000,
    });
    assertIncludes(agentText(firstTurn.envelopes), IMAGE_REPLY, 'image turn reply persisted');

    const imageRequest = modelServer.requests.find((request) => imagePayloadFromBody(request.body));
    assert(imageRequest, `mock provider must receive an image payload; requests=${modelServer.requests.length} bodies=${JSON.stringify(modelServer.requests.map((row) => row.body)).slice(0, 1200)}`);
    const payload = imagePayloadFromBody(imageRequest.body);
    assertEqual(payload, `data:image/png;base64,${PNG_1X1}`, 'mock provider must receive the complete lossless image payload');
    assertIncludes(imageRequest.rawBody, PNG_1X1, 'raw mock body must contain the original PNG base64');
    assertIncludes(JSON.stringify(imageRequest.body), IMAGE_PROMPT, 'mock provider must also receive the text prompt');

    const cursorAfterFirst = stream.latestCursor();
    assert(cursorAfterFirst, 'stream must expose a durable cursor after the image turn');
    await stream.close();

    const resumeTicket = await mintWsTicket(control.baseUrl, client.jwt);
    const resumeStream = await ChatStreamClient.connect(
      chatStreamUrl(control.baseUrl, hostId, sessionId, {
        ticket: resumeTicket,
        since: serializeCursor(cursorAfterFirst),
      }),
      's15 incremental resume stream',
    );
    streams.push(resumeStream);
    await new Promise((resolve) => setTimeout(resolve, 800));
    const stale = resumeStream.durableEnvelopes()
      .filter((envelope) => envelope.cursor.epoch === cursorAfterFirst.epoch && envelope.cursor.seq <= cursorAfterFirst.seq);
    assertEqual(stale.length, 0, 'incremental resume must not replay rows at/before the since cursor');
    const replayed = JSON.stringify(resumeStream.envelopes);
    assertNotIncludes(replayed, IMAGE_PROMPT, 'incremental resume must not re-replay the pre-cursor image prompt');

    const second = await client.chatV3(hostId, 'prompt', {
      commandId: randomUUID(),
      sessionId,
      clientId: randomUUID(),
      content: [{ type: 'text', text: SECOND_PROMPT }],
    });
    const secondTurn = await waitForCompletedTurn(client, hostId, sessionId, {
      promptItemId: second.itemId,
      timeoutMs: 45000,
    });
    assertIncludes(agentText(secondTurn.envelopes), SECOND_REPLY, 'post-resume reply persisted');
    await resumeStream.waitForEnvelope(
      (envelope) => envelope.event?.type === 'turn' && envelope.event.turn.status === 'completed' && envelope.event.turn.id === secondTurn.turn.id,
      's15 second completed turn on incremental stream',
      15000,
    );

    await resumeStream.close();
    await client.chatV3(hostId, 'closeSession', { sessionId, commandId: randomUUID(), userClosed: true });
    sessionId = null;
    await shutdownDaemonForHome(coderHome);

    return {
      sessionId: created.sessionId,
      firstTurnId: firstTurn.turn.id,
      secondTurnId: secondTurn.turn.id,
      imagePayloadBytes: Buffer.from(PNG_1X1, 'base64').length,
      mockImagePayload: payload,
      cursorAfterFirst,
      incrementalResume: 'no pre-cursor replay; second turn completed',
      daemon: 'yanhuo.exe acp --daemon',
      promptCapabilitiesImage: true,
    };
  } finally {
    if (probeClient) probeClient.kill();
    for (const stream of streams.splice(0)) {
      await stream.close().catch(() => {});
    }
    if (stack && sessionId) {
      await Promise.race([
        stack.client.chatV3(stack.hostId, 'closeSession', { sessionId, commandId: randomUUID() }),
        new Promise((resolve) => setTimeout(resolve, 5000)),
      ]).catch(() => {});
    }
    if (stack) {
      await shutdownDaemonForHome(stack.coderHome).catch(() => {});
      await stack.close().catch(() => {});
    }
    await modelServer.close().catch(() => {});
  }
}
