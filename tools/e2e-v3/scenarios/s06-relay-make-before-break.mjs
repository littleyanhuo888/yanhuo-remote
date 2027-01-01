// S6: relay make-before-break 隧道热切换。
// 真实 controld/SQLite/WS/HTTP;host 侧是严格按 /v2/control + /v2/dial 帧协议实现的
// 测试 bridge。核心断言:旧 generation 的在途长响应跨 replacement 完整完成,
// replacement 后的新请求只由新 generation derivation;break-before-make 空窗期
// 实现语义是诚实 503(no-host),不是排队或静默丢失。
import { join } from 'node:path';
import { makeTempRoot, waitFor } from '../lib/env.mjs';
import { assert, assertEqual, assertIncludes } from '../lib/assert.mjs';
import {
  RelayHostBridge,
  readRelayHttpRequest,
  writeRelayHttpResponse,
  relayHttpResponseHead,
  RELAY_HTTP_END,
  concatBytes,
} from '../lib/wsBridge.mjs';
import {
  buildControldBinary,
  startControld,
  allocateControlPort,
  createControlIdentity,
  ensureHost,
  waitHostOnline,
} from '../lib/controlRuntime.mjs';

function patternedChunk(tag, size) {
  const pattern = new TextEncoder().encode(`${tag}:`);
  const out = new Uint8Array(size);
  for (let index = 0; index < size; index++) out[index] = pattern[index % pattern.length];
  return out;
}

const SLOW_CHUNKS = [
  patternedChunk('first', 4096),
  patternedChunk('second', 65536),
  patternedChunk('third', 32768),
];
const SLOW_BODY = concatBytes(SLOW_CHUNKS);

function bytesEqual(actual, expected) {
  if (actual.byteLength !== expected.byteLength) return false;
  for (let index = 0; index < actual.byteLength; index++) {
    if (actual[index] !== expected[index]) return false;
  }
  return true;
}

class SlowHttpService {
  constructor() {
    this.requests = [];
    this.releaseSlow = false;
    this.releasePromise = new Promise((resolve) => { this.resolveRelease = resolve; });
    this.slowStarted = 0;
    this.slowCompleted = 0;
  }

  release() {
    if (this.releaseSlow) return;
    this.releaseSlow = true;
    this.resolveRelease();
  }

  async handleHttpDial(conn, _dialRequest, bridge) {
    const { request } = await readRelayHttpRequest(conn);
    if (!request?.path) return;
    const path = request.path;
    this.requests.push({ path, method: request.method, instanceId: bridge.instanceId, at: Date.now() });
    if (path.startsWith('/slow-response')) {
      this.slowStarted++;
      // text/plain 使 controld 走真正的渐进转发路径(不像 tRPC/JSON 那样末端聚合)。
      conn.sendText(relayHttpResponseHead(200, { 'content-type': 'text/plain; charset=utf-8', 'x-s06-fixture': 'slow' }));
      conn.sendBinary(SLOW_CHUNKS[0]);
      await Promise.race([this.releasePromise, conn.waitClosed()]);
      if (!conn.isOpen || !this.releaseSlow) return;
      conn.sendBinary(SLOW_CHUNKS[1]);
      conn.sendBinary(SLOW_CHUNKS[2]);
      conn.sendText(RELAY_HTTP_END);
      this.slowCompleted++;
      return;
    }
    const payload = JSON.stringify({ ok: true, path, instanceId: bridge.instanceId });
    await writeRelayHttpResponse(conn, {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: payload,
    });
  }

  async handleStreamDial(conn) {
    // s06 不使用 WS kind;保持连接直到 relay 关闭,避免误报协议错误。
    try { for (;;) await conn.read(); } catch { /* normal close */ }
  }
}

async function collectWithProgress(response, progress) {
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    progress.bytesReceived += value.byteLength;
    progress.chunks.push(value);
  }
  return concatBytes(progress.chunks);
}

async function fetchRaw(baseUrl, jwt, hostId, path) {
  const response = await fetch(`${baseUrl}/hosts/${encodeURIComponent(hostId)}${path}`, {
    headers: { authorization: `Bearer ${jwt}` },
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, text, json };
}

export default async function s06() {
  const root = makeTempRoot('s06');
  const binary = buildControldBinary(root);
  const dataDir = join(root, 'data');
  const homeDir = join(root, 'home');
  const port = await allocateControlPort();
  const control = await startControld({
    binary,
    dataDir,
    homeDir,
    port,
    label: 'controld-s06',
    extraEnv: {
      // 只收紧测试边界;实现默认 30s,5s 足够覆盖慢响应完成后的 clean drain。
      YH_RELAY_REPLACE_DRAIN_MS: '5000',
    },
  });
  const identity = await createControlIdentity(control.baseUrl, 's06');
  const client = identity.client;
  const machineId = `machine-s06-${Date.now().toString(36)}`;
  await ensureHost(client, identity.orgId, machineId, 's06-host');
  const hostId = `${identity.orgId}:${machineId}`;

  const service = new SlowHttpService();
  const bridgeA = new RelayHostBridge({
    controlUrl: control.baseUrl,
    hostId,
    token: identity.jwt,
    instanceId: 's06-gen-a',
    service,
    label: 's06-a',
  });
  let bridgeB = null;
  let bridgeC = null;
  try {
    await bridgeA.connect();
    await waitHostOnline(client, identity.orgId, machineId, true);

    // 1) generation A 上启动慢速在途响应,并确认首块已经穿过 relay 到达客户端。
    const slowPromise = fetch(`${control.baseUrl}/hosts/${encodeURIComponent(hostId)}/slow-response?case=mbb`, {
      headers: { authorization: `Bearer ${identity.jwt}` },
    });
    const slowResponse = await slowPromise;
    assertEqual(slowResponse.status, 200, 'slow response must enter the relay successfully');
    const progress = { bytesReceived: 0, chunks: [] };
    const slowBodyPromise = collectWithProgress(slowResponse, progress);
    await waitFor(() => bridgeA.dialRequests.some((item) => item.path.includes('/slow-response')), {
      timeoutMs: 5000,
      intervalMs: 20,
      label: 'slow stream derived on generation A',
    });
    await waitFor(() => progress.bytesReceived >= SLOW_CHUNKS[0].byteLength, {
      timeoutMs: 5000,
      intervalMs: 20,
      label: 'first slow chunk reached the client before replacement',
    });
    assert(!bridgeA.control.closed, 'generation A control connection must be open before replacement');
    const aDialCountAtReplacement = bridgeA.dialRequests.length;

    // 2) 同 hostId、新 instanceId 建立 generation B:make-before-break replacement。
    bridgeB = new RelayHostBridge({
      controlUrl: control.baseUrl,
      hostId,
      token: identity.jwt,
      instanceId: 's06-gen-b',
      service,
      label: 's06-b',
    });
    await bridgeB.connect();

    // replacement 后立刻发新请求;它必须由 B derivation 且由 B 的 dial-back 应答。
    const echoAfter = await fetchRaw(control.baseUrl, identity.jwt, hostId, '/echo-after-replacement?x=1');
    assertEqual(echoAfter.status, 200, `post-replacement echo failed: ${echoAfter.text.slice(0, 160)}`);
    assertEqual(echoAfter.json?.instanceId, 's06-gen-b', 'post-replacement response must be served by generation B');
    await waitFor(() => bridgeB.dialRequests.some((item) => item.path.includes('/echo-after-replacement')), {
      timeoutMs: 5000,
      intervalMs: 20,
      label: 'post-replacement derivation arrived on generation B',
    });
    assertEqual(
      bridgeA.dialRequests.length,
      aDialCountAtReplacement,
      'draining generation A must receive no post-replacement stream derivation',
    );

    // 3) 放开慢响应后半段;A 不得在在途流未完成前被 break,最终字节必须完全一致。
    service.release();
    const actualSlowBody = await slowBodyPromise;
    assert(bytesEqual(actualSlowBody, SLOW_BODY), `slow response bytes truncated/corrupted: got ${actualSlowBody.byteLength}, want ${SLOW_BODY.byteLength}`);
    assertEqual(service.slowCompleted, 1, 'host fixture must complete exactly one slow response');

    // clean drain 的协议级证据:A 的在途 gauge 归零后 controld 用 4409 关闭旧 control connection。
    await waitFor(() => bridgeA.control.closed, {
      timeoutMs: 7000,
      intervalMs: 30,
      label: 'generation A replaced control close after in-flight drain',
    });
    assertEqual(bridgeA.control.closeInfo.code, 4409, 'generation A must close with relayCloseReplaced after clean drain');
    assert(bridgeB.control.isOpen, 'generation B must remain online after generation A drained');

    // 4) 反向顺序边界:break-before-make。先断 B,等 host 确实离线;空窗期请求
    // 的真实实现语义是快速 503(no-host),不是排队。
    await bridgeB.close();
    await waitHostOnline(client, identity.orgId, machineId, false);
    const gap = await fetchRaw(control.baseUrl, identity.jwt, hostId, '/echo-during-gap');
    assertEqual(gap.status, 503, 'break-before-make gap request must fail fast with 503');
    assertIncludes(gap.text, 'no-host', 'gap failure must honestly report no-host');

    // 5) make 后恢复:generation C 接管,新请求恢复并由 C 应答。
    bridgeC = new RelayHostBridge({
      controlUrl: control.baseUrl,
      hostId,
      token: identity.jwt,
      instanceId: 's06-gen-c',
      service,
      label: 's06-c',
    });
    await bridgeC.connect();
    await waitHostOnline(client, identity.orgId, machineId, true);
    const recovered = await fetchRaw(control.baseUrl, identity.jwt, hostId, '/echo-after-remake');
    assertEqual(recovered.status, 200, `post-remake echo failed: ${recovered.text.slice(0, 160)}`);
    assertEqual(recovered.json?.instanceId, 's06-gen-c', 'post-remake response must be served by generation C');
    await waitFor(() => bridgeC.dialRequests.some((item) => item.path.includes('/echo-after-remake')), {
      timeoutMs: 5000,
      intervalMs: 20,
      label: 'post-remake derivation arrived on generation C',
    });

    return {
      slowBytes: actualSlowBody.byteLength,
      slowIntegrity: 'byte-exact',
      firstChunkBeforeReplacementBytes: SLOW_CHUNKS[0].byteLength,
      replacementEvidence: {
        postReplacementServedBy: echoAfter.json.instanceId,
        generationANewDerivationsAfterReplacement: bridgeA.dialRequests.length - aDialCountAtReplacement,
        generationACloseCode: bridgeA.control.closeInfo.code,
      },
      breakBeforeMake: {
        gapStatus: gap.status,
        gapBody: gap.text.trim(),
        recoveredBy: recovered.json.instanceId,
      },
      dialCounts: {
        a: bridgeA.dialRequests.length,
        b: bridgeB.dialRequests.length,
        c: bridgeC.dialRequests.length,
      },
    };
  } finally {
    service.release();
    await Promise.allSettled([bridgeA.close(), bridgeB?.close(), bridgeC?.close()]);
    await control.proc.kill();
  }
}
