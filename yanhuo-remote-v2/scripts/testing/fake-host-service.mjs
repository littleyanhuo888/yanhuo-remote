#!/usr/bin/env node
/**
 * M3 E2E fake desktop host-service.
 *
 * Speaks the controld reverse-tunnel protocol (/v2/control + /v2/dial) and a
 * compact, protocol-faithful subset of desktop chat-v3 tRPC/websocket stream.
 * It intentionally keeps all chat data in memory only.
 */

const controlUrl = process.env.CONTROL_URL;
const dialBaseUrl = process.env.DIAL_BASE_URL;
if (!controlUrl || !dialBaseUrl) {
  console.error('CONTROL_URL and DIAL_BASE_URL are required');
  process.exit(2);
}

const encoder = new TextEncoder();
const sessions = new Map();
const streams = new Set();
const decisions = [];
const attachments = new Map();
let nextSession = 1;
let nextAttachment = 1;

function trpcResult(data) {
  return JSON.stringify({ result: { data } });
}

function trpcError(code, message, httpStatus = 400) {
  return {
    status: httpStatus,
    body: JSON.stringify({
      error: {
        message,
        code: -32600,
        data: { code, httpStatus },
      },
    }),
  };
}

function ensureSession(sessionId) {
  return sessions.get(sessionId) ?? null;
}

function appendEvent(session, event) {
  session.seq += 1;
  const envelope = {
    v: 1,
    sessionId: session.row.sessionId,
    ts: Date.now(),
    cursor: { epoch: session.epoch, seq: session.seq },
    event,
  };
  session.journal.push(envelope);
  for (const stream of [...streams]) {
    if (stream.sessionId === session.row.sessionId && stream.ws.readyState === WebSocket.OPEN) {
      stream.ws.send(JSON.stringify(envelope));
    }
  }
  return envelope;
}

function sessionSnapshot(session) {
  return {
    type: 'session',
    session: {
      status: 'idle',
      harness: session.row.harness,
      title: session.row.title,
      modeId: 'bypassPermissions',
      availableModes: [
        { id: 'default', label: '默认' },
        { id: 'bypassPermissions', label: '免审批' },
      ],
      availableCommands: [{ name: 'review', description: '审查代码' }],
      configOptions: [
        { id: 'model', label: '模型', currentValue: 'fake-sonnet', options: [{ id: 'fake-sonnet', label: 'Fake Sonnet' }] },
      ],
    },
  };
}

function createSession(input) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(input?.commandId ?? ''))) {
    return trpcError('BAD_REQUEST', 'commandId must be a UUID');
  }
  if (!input.workspaceId || !input.harness) {
    return trpcError('BAD_REQUEST', 'workspaceId and harness are required');
  }
  const sessionId = `fake-session-${nextSession++}`;
  const row = {
    sessionId,
    scopeId: input.workspaceId,
    harness: input.harness,
    harnessSessionId: `native-${sessionId}`,
    agentConfigId: input.agentConfigId ?? null,
    status: 'idle',
    title: 'Fake desktop chat',
    queuedCount: 0,
    updatedAt: Date.now(),
    closedAt: 0,
    closedByUser: false,
    live: true,
    terminalId: null,
  };
  const session = { row, epoch: 'fake-epoch', seq: 0, journal: [], turnId: null, approvalId: null };
  sessions.set(sessionId, session);
  appendEvent(session, sessionSnapshot(session));
  return { status: 200, body: trpcResult({ sessionId, epoch: session.epoch }) };
}

function prompt(session, input) {
  const text = (Array.isArray(input.content) ? input.content : [])
    .filter((part) => part?.type === 'text')
    .map((part) => String(part.text ?? ''))
    .join('');
  const turnId = `turn-${session.seq + 1}`;
  const approvalId = `approval-${session.seq + 2}`;
  session.turnId = turnId;
  session.approvalId = approvalId;
  session.row.status = 'running';
  session.row.updatedAt = Date.now();
  appendEvent(session, {
    type: 'item',
    turnId,
    item: {
      id: `user-${session.seq + 1}`,
      kind: 'user_message',
      startedAtMs: Date.now(),
      clientId: input.clientId,
      content: [{ type: 'text', text }],
    },
  });
  appendEvent(session, { type: 'turn', turn: { id: turnId, status: 'running', startedAtMs: Date.now() } });
  appendEvent(session, {
    type: 'item',
    turnId,
    item: {
      id: approvalId,
      kind: 'approval_request',
      status: 'pending',
      title: '允许 Fake Agent 修改文件?',
      reason: '端到端测试审批',
      options: [
        { optionId: 'accept', label: '允许一次', kind: 'allow_once' },
        { optionId: 'decline', label: '拒绝', kind: 'reject_once' },
      ],
    },
  });
  return { status: 200, body: trpcResult({ status: 'started', turnId }) };
}

function respondToApproval(session, input) {
  if (!session.turnId || !session.approvalId) {
    return trpcError('NOT_FOUND', 'approval not found', 404);
  }
  decisions.push({ sessionId: session.row.sessionId, approvalId: input.approvalId, decision: input.decision });
  appendEvent(session, {
    type: 'item',
    turnId: session.turnId,
    item: {
      id: session.approvalId,
      kind: 'approval_request',
      status: 'answered',
      decision: input.decision,
    },
  });
  appendEvent(session, {
    type: 'turn',
    turn: {
      id: session.turnId,
      status: 'completed',
      completedAtMs: Date.now(),
      sessionUsage: { contextUsed: 42, contextSize: 1000, costUsd: 0 },
    },
  });
  session.row.status = 'idle';
  session.row.updatedAt = Date.now();
  return { status: 200, body: trpcResult(null) };
}

function pageItems(session, input) {
  const limit = Math.max(1, Math.min(200, Number(input?.limit ?? 50)));
  const before = input?.before;
  if (before && before.epoch !== session.epoch) {
    return { status: 200, body: trpcResult({ ok: false, reset: 'epoch_changed' }) };
  }
  let rows = session.journal;
  if (before && Number.isInteger(before.seq)) {
    if (before.seq > session.seq) {
      return { status: 200, body: trpcResult({ ok: false, reset: 'invalid_cursor' }) };
    }
    rows = rows.filter((envelope) => envelope.cursor.seq < before.seq);
  }
  const page = rows.slice(-limit);
  const hasMore = rows.length > page.length;
  return {
    status: 200,
    body: trpcResult({
      ok: true,
      envelopes: page,
      nextBefore: hasMore && page.length > 0 ? { epoch: session.epoch, seq: page[0].cursor.seq } : null,
    }),
  };
}

function routeChatTrpc(method, procedure, input) {
  if (procedure === 'listSessions') {
    return { status: 200, body: trpcResult([...sessions.values()].map((session) => ({ ...session.row }))) };
  }
  if (procedure === 'createSession' && method === 'POST') {
    return createSession(input);
  }
  if (procedure === 'debugState') {
    return { status: 200, body: trpcResult({ decisions, sessions: [...sessions.values()].map((session) => session.row) }) };
  }
  const session = ensureSession(String(input?.sessionId ?? ''));
  if (!session) {
    return trpcError('NOT_FOUND', 'session not found', 404);
  }
  if (procedure === 'getSession') {
    return { status: 200, body: trpcResult({ live: true, session: session.row, cursor: { epoch: session.epoch, seq: session.seq } }) };
  }
  if (procedure === 'getItems') {
    return pageItems(session, input);
  }
  if (procedure === 'prompt' && method === 'POST') {
    return prompt(session, input);
  }
  if (procedure === 'respondToApproval' && method === 'POST') {
    return respondToApproval(session, input);
  }
  if (procedure === 'setMode' && method === 'POST') {
    appendEvent(session, { type: 'session', session: { ...sessionSnapshot(session).session, modeId: input.modeId } });
    return { status: 200, body: trpcResult(null) };
  }
  if (procedure === 'setConfigOption' && method === 'POST') {
    return { status: 200, body: trpcResult(null) };
  }
  return trpcError('NOT_FOUND', `unknown procedure ${procedure}`, 404);
}

function superjsonResult(data) {
  return JSON.stringify({ result: { data: { json: data } } });
}

function unwrapSuperjsonInput(input) {
  return input && typeof input === 'object' && Object.prototype.hasOwnProperty.call(input, 'json') ? input.json : input;
}

function routeMainTrpc(method, procedure, rawInput) {
  const input = unwrapSuperjsonInput(rawInput) ?? {};
  if (procedure === 'attachments.upload' && method === 'POST') {
    const data = typeof input.data?.data === 'string' ? input.data.data : '';
    if (!data) return trpcError('BAD_REQUEST', 'Attachment is empty');
    const attachmentId = `00000000-0000-4000-8000-${String(nextAttachment++).padStart(12, '0')}`;
    const row = {
      attachmentId,
      mediaType: typeof input.mediaType === 'string' ? input.mediaType : 'application/octet-stream',
      originalFilename: input.originalFilename,
      data,
      sizeBytes: Math.floor((data.length * 3) / 4),
    };
    attachments.set(attachmentId, row);
    return {
      status: 200,
      body: superjsonResult({
        attachmentId,
        originalFilename: row.originalFilename,
        mediaType: row.mediaType,
        sizeBytes: row.sizeBytes,
      }),
    };
  }
  if (procedure === 'attachments.read') {
    const row = attachments.get(String(input.attachmentId ?? ''));
    if (!row) return trpcError('NOT_FOUND', 'Attachment not found', 404);
    return { status: 200, body: superjsonResult({ mediaType: row.mediaType, data: row.data }) };
  }
  if (procedure === 'debugState') {
    return { status: 200, body: superjsonResult({ decisions, sessions: [...sessions.values()].map((session) => session.row), attachments: [...attachments.keys()] }) };
  }
  return trpcError('NOT_FOUND', `unknown main procedure ${procedure}`, 404);
}

async function messageData(value) {
  if (typeof value === 'string') return { text: value, binary: null };
  if (value instanceof ArrayBuffer) return { text: null, binary: Buffer.from(value) };
  if (ArrayBuffer.isView(value)) return { text: null, binary: Buffer.from(value.buffer, value.byteOffset, value.byteLength) };
  if (value && typeof value.arrayBuffer === 'function') {
    return { text: null, binary: Buffer.from(await value.arrayBuffer()) };
  }
  return { text: null, binary: null };
}

function sendHttpResponse(ws, status, body, contentType = 'application/json') {
  ws.send(JSON.stringify({ type: 'http:response', status, headers: { 'content-type': contentType } }));
  ws.send(encoder.encode(body));
  ws.send(JSON.stringify({ type: 'http:end' }));
}

function replayStream(stream) {
  const session = sessions.get(stream.sessionId);
  if (!session) {
    stream.ws.send(JSON.stringify({ v: 1, sessionId: stream.sessionId, ts: Date.now(), reset: { reason: 'session_not_found' } }));
    return;
  }
  if (stream.since && stream.since.epoch !== session.epoch) {
    stream.ws.send(JSON.stringify({ v: 1, sessionId: stream.sessionId, ts: Date.now(), reset: { reason: 'epoch_changed' } }));
    return;
  }
  const sinceSeq = stream.since?.seq ?? 0;
  for (const envelope of session.journal.filter((item) => item.cursor.seq > sinceSeq)) {
    stream.ws.send(JSON.stringify(envelope));
  }
}

function handleDialWs(ws, meta) {
  ws.addEventListener('open', () => {
    if (meta.kind === 'ws') {
      const match = /^\/chat-v3\/sessions\/([^/]+)\/stream$/.exec(meta.path);
      if (!match) {
        ws.close(1008, 'unknown stream');
        return;
      }
      const params = new URLSearchParams(meta.query);
      let since = null;
      const rawSince = params.get('since');
      if (rawSince) {
        const splitAt = rawSince.lastIndexOf(':');
        since = splitAt > 0 ? { epoch: rawSince.slice(0, splitAt), seq: Number(rawSince.slice(splitAt + 1)) } : null;
      }
      const stream = { ws, sessionId: decodeURIComponent(match[1]), since };
      streams.add(stream);
      setTimeout(() => {
        if (ws.readyState === WebSocket.OPEN) replayStream(stream);
      }, 10);
    }
  });

  let httpRequest = null;
  let bodyParts = [];
  let messageChain = Promise.resolve();
  const handleMessage = async (event) => {
    if (meta.kind === 'ws') {
      // chat-v3 stream is server-to-client only; commands use tRPC.
      return;
    }
    const data = await messageData(event.data);
    if (data.binary) {
      bodyParts.push(data.binary);
      return;
    }
    if (!data.text) return;
    let frame;
    try {
      frame = JSON.parse(data.text);
    } catch {
      return;
    }
    if (frame.type === 'http:request') {
      httpRequest = frame;
      bodyParts = [];
      return;
    }
    if (frame.type !== 'http:end' || !httpRequest) {
      return;
    }
    const url = new URL(httpRequest.path, 'http://fake-host');
    const chatProcedureMatch = /^\/chat-v3\/trpc\/([^/]+)$/.exec(url.pathname);
    const mainProcedureMatch = /^\/trpc\/([^/]+)$/.exec(url.pathname);
    const procedureMatch = chatProcedureMatch ?? mainProcedureMatch;
    if (!procedureMatch) {
      sendHttpResponse(ws, 404, trpcError('NOT_FOUND', 'not found', 404).body);
      httpRequest = null;
      return;
    }
    let input = {};
    if (httpRequest.method === 'GET') {
      const rawInput = url.searchParams.get('input');
      input = rawInput ? JSON.parse(rawInput) : {};
    } else {
      const raw = Buffer.concat(bodyParts).toString('utf8');
      input = raw ? JSON.parse(raw) : {};
    }
    const procedure = decodeURIComponent(procedureMatch[1]);
    const response = chatProcedureMatch
      ? routeChatTrpc(httpRequest.method, procedure, input)
      : routeMainTrpc(httpRequest.method, procedure, input);
    sendHttpResponse(ws, response.status, response.body);
    httpRequest = null;
  };
  ws.addEventListener('message', (event) => {
    // Blob binary frames await asynchronously in Node; serialize the handler so
    // a following text http:end frame can never overtake the body chunk.
    messageChain = messageChain.then(() => handleMessage(event)).catch((error) => {
      console.error('fake host dial message failed', error);
    });
  });

  ws.addEventListener('close', () => {
    for (const stream of [...streams]) {
      if (stream.ws === ws) streams.delete(stream);
    }
  });
}

const control = new WebSocket(controlUrl);
control.addEventListener('open', () => {
  console.log('fake-host-ready');
});
control.addEventListener('message', async (event) => {
  const data = await messageData(event.data);
  if (!data.text) return;
  let message;
  try {
    message = JSON.parse(data.text);
  } catch {
    return;
  }
  if (message.type === 'stream:dial') {
    const url = `${dialBaseUrl}?ticket=${encodeURIComponent(message.ticket)}`;
    const dial = new WebSocket(url);
    dial.addEventListener('error', () => {
      control.send(JSON.stringify({ type: 'stream:dial-failed', ticket: message.ticket }));
    });
    handleDialWs(dial, { kind: message.kind, path: message.path || '/', query: message.query || '' });
  }
});
control.addEventListener('close', () => {
  process.exit(0);
});
