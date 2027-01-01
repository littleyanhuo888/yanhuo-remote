// Deterministic host-service fixture behind the relay bridge.
// 复刻 yanhuo-remote-v2/internal/control/host_workspace_test.go 的 fake host:
// chat-v3 plain JSON、主 router superjson、commandId 去重、durable journal、
// stream since replay。它不是被测系统 mock——controld 仍以真实进程/DB/relay 运行;
// 这里只扮演网络另一端的真实 host 执行面。
import { readRelayHttpRequest, writeRelayHttpResponse } from './wsBridge.mjs';

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function asInt(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

export class FakeHostTRPCError extends Error {
  constructor(status, code, message, jsonrpcCode = -32603) {
    super(message);
    this.status = status;
    this.code = code;
    this.jsonrpcCode = jsonrpcCode;
  }
}

function envelopeFor(session, seq, event) {
  return JSON.stringify({
    v: 1,
    sessionId: session.id,
    cursor: { epoch: session.epoch, seq },
    ts: Date.now(),
    event,
  });
}

function parseSince(raw) {
  if (!raw) return null;
  const index = raw.lastIndexOf(':');
  if (index <= 0) return null;
  const seq = Number(raw.slice(index + 1));
  if (!Number.isFinite(seq)) return null;
  return { epoch: raw.slice(0, index), seq: Math.trunc(seq) };
}

export class FakeHostService {
  constructor({ workspaceId = 'ws-1', projectId = 'project-1', worktreePath = 'C:\\work\\project', emitUsage = true } = {}) {
    this.workspace = {
      id: workspaceId,
      projectId,
      worktreePath,
      worktreeExists: true,
      archivedAt: 0,
    };
    this.emitUsage = emitUsage;
    this.sessions = new Map();
    this.nextSession = 0;
    this.nextPrompt = 0;
    this.createInputs = [];
    this.promptInputs = [];
    this.approvalInputs = [];
    this.cancelInputs = [];
    this.removeQueuedInputs = [];
    this.listInputs = [];
    this.httpRequests = [];
    this.streamQueries = [];
    this.streamAttempts = 0;
    this.commandResults = new Map();
    this.hiddenJournalClientIds = new Set();
    this.queuePrompts = false;
    this.launchDeadSessions = false;
    this.failNextCancels = 0;
  }

  sessionRow(session) {
    return {
      sessionId: session.id,
      scopeId: session.scopeId,
      harness: session.harness,
      harnessSessionId: session.harnessSessionId,
      agentConfigId: session.agentConfigId,
      epoch: session.epoch,
      status: session.status,
      title: 'fake host chat',
      queuedCount: session.queuedCount,
      updatedAt: Date.now(),
      closedAt: session.closedAt,
      closedByUser: false,
    };
  }

  appendEvent(session, event) {
    session.seq += 1;
    const data = envelopeFor(session, session.seq, event);
    session.events.push({ seq: session.seq, data });
    for (const subscriber of [...session.subscribers]) {
      try { subscriber(data); } catch { /* subscriber is closing */ }
    }
  }

  appendTurn(session, turnId, status, turnError = null) {
    const turn = {
      id: turnId,
      status,
      startedAtMs: 1000,
    };
    const terminal = status === 'completed' || status === 'failed' || status === 'interrupted';
    if (terminal) {
      turn.completedAtMs = 2000;
      if (this.emitUsage) {
        turn.usage = {
          inputTokens: 1234,
          cachedInputTokens: 200,
          outputTokens: 56,
          costUsd: 0.0123,
          granularity: 'turn',
        };
      }
    }
    if (turnError) {
      turn.error = { message: turnError.message ?? String(turnError), kind: turnError.kind ?? 'error' };
    }
    const existing = session.turns.get(turnId) ?? {};
    session.turns.set(turnId, { ...existing, id: turnId, status });
    this.appendEvent(session, { type: 'turn', turn });
  }

  completeTurn(sessionOrId, turnId, text) {
    const session = typeof sessionOrId === 'string' ? this.sessions.get(sessionOrId) : sessionOrId;
    if (!session || !turnId || !session.pendingTurns.has(turnId)) return false;
    session.pendingTurns.delete(turnId);
    session.currentTurnId = '';
    const itemId = `agent-${turnId}`;
    this.appendEvent(session, {
      type: 'item',
      turnId,
      item: {
        id: itemId,
        kind: 'agent_message',
        text,
        startedAtMs: 1100,
        completedAtMs: 1900,
      },
    });
    this.appendTurn(session, turnId, 'completed');
    session.status = 'idle';
    return true;
  }

  completePendingTurns(text) {
    let count = 0;
    for (const session of this.sessions.values()) {
      for (const turnId of [...session.pendingTurns]) {
        if (this.completeTurn(session, turnId, text)) count++;
      }
    }
    return count;
  }

  completeTurnByClientId(clientId, text) {
    for (const session of this.sessions.values()) {
      for (const [turnId, turn] of session.turns.entries()) {
        if (turn.clientId === clientId && session.pendingTurns.has(turnId)) {
          return this.completeTurn(session, turnId, text);
        }
      }
    }
    return false;
  }

  turnByClientId(clientId) {
    for (const session of this.sessions.values()) {
      for (const [turnId, turn] of session.turns.entries()) {
        if (turn.clientId === clientId) return { session, turnId, turn };
      }
    }
    return null;
  }

  promptExecutionCount(matchText = null) {
    if (matchText == null) return this.promptInputs.length;
    return this.promptInputs.filter((input) => JSON.stringify(input.content ?? []).includes(matchText)).length;
  }

  handleCreateSession(input) {
    this.createInputs.push(clone(input));
    this.nextSession += 1;
    const sessionId = `chat-${this.nextSession}`;
    const epoch = `epoch-${this.nextSession}`;
    let harnessSessionId = '';
    let replacesSessionId = '';
    if (input.resume && typeof input.resume === 'object') {
      harnessSessionId = String(input.resume.harnessSessionId ?? '');
      replacesSessionId = String(input.resume.replacesSessionId ?? '');
    }
    if (!harnessSessionId) harnessSessionId = `harness-session-${this.nextSession}`;
    const replaced = this.sessions.get(replacesSessionId);
    if (replaced) replaced.live = false;
    const session = {
      id: sessionId,
      epoch,
      scopeId: String(input.workspaceId ?? ''),
      harness: String(input.harness ?? ''),
      harnessSessionId,
      agentConfigId: String(input.agentConfigId ?? ''),
      live: !this.launchDeadSessions,
      status: this.launchDeadSessions ? 'dead' : 'idle',
      closedAt: 0,
      seq: 0,
      events: [],
      subscribers: new Set(),
      currentTurnId: '',
      pendingApprovals: new Map(),
      pendingTurns: new Set(),
      turns: new Map(),
      queuedCount: 0,
    };
    this.sessions.set(sessionId, session);
    return { sessionId, epoch };
  }

  promptText(input) {
    for (const part of input.content ?? []) {
      if (part?.type === 'text') return String(part.text ?? '');
    }
    return '';
  }

  handlePrompt(input) {
    this.promptInputs.push(clone(input));
    this.nextPrompt += 1;
    const session = this.sessions.get(String(input.sessionId ?? ''));
    const itemId = `prompt-item-${this.nextPrompt}`;
    if (!session) return { itemId, queued: false };
    const turnId = `host-turn-${this.nextPrompt}`;
    const placeholderTurnId = `pending-turn-${this.nextPrompt}`;
    const started = 1000 + this.nextPrompt;
    const clientId = String(input.clientId ?? '');
    const text = this.promptText(input);

    if (this.queuePrompts) {
      session.queuedCount += 1;
      this.appendEvent(session, {
        type: 'item',
        turnId: placeholderTurnId,
        item: {
          id: itemId,
          kind: 'user_message',
          clientId,
          content: input.content,
          queued: true,
          startedAtMs: started,
        },
      });
      session.turns.set(turnId, { id: turnId, status: 'queued', clientId, promptItemId: itemId, text, queued: true });
      return { itemId, queued: true };
    }

    session.currentTurnId = turnId;
    session.pendingTurns.add(turnId);
    session.turns.set(turnId, { id: turnId, status: 'running', clientId, promptItemId: itemId, text });
    session.status = 'running';
    this.appendEvent(session, {
      type: 'item',
      turnId: placeholderTurnId,
      item: {
        id: itemId,
        kind: 'user_message',
        clientId,
        content: input.content,
        startedAtMs: started,
      },
    });
    this.appendTurn(session, turnId, 'running');
    this.appendEvent(session, {
      type: 'item',
      turnId,
      item: {
        id: itemId,
        kind: 'user_message',
        clientId,
        content: input.content,
        startedAtMs: started + 1,
      },
    });
    if (text.includes('approval-needed')) {
      const approvalId = `approval-${turnId}`;
      session.pendingApprovals.set(approvalId, turnId);
      this.appendEvent(session, {
        type: 'item',
        turnId,
        item: {
          id: approvalId,
          kind: 'approval_request',
          title: 'Approve dangerous command?',
          status: 'pending',
          startedAtMs: started + 1,
        },
      });
    } else if (!text.includes('wait-for-completion')) {
      this.completeTurn(session, turnId, `host answer: ${text}`);
    }
    return { itemId, queued: false };
  }

  handleTRPC(procedure, input) {
    const commandId = typeof input?.commandId === 'string' ? input.commandId : '';
    const commandKey = `${procedure}:${commandId}`;
    if (commandId && this.commandResults.has(commandKey)) {
      return clone(this.commandResults.get(commandKey));
    }
    let result;
    try {
      result = this.handleTRPCLocked(procedure, input ?? {});
    } catch (error) {
      result = error;
    }
    if (commandId && !(result instanceof Error)) {
      this.commandResults.set(commandKey, clone(result));
    }
    if (result instanceof Error) throw result;
    return result;
  }

  handleTRPCLocked(procedure, input) {
    switch (procedure) {
      case 'settings.agentConfigs.list':
        return [{
          id: 'config-yanhuo', presetId: 'yanhuo-coder', iconId: null, label: 'Yanhuo Coder',
          command: 'yanhuo-coder-acp', args: [], promptTransport: 'stdin', promptArgs: [],
          resumeArgs: [], forkArgs: [], env: {}, order: 0,
        }];
      case 'agents.models':
        return {
          models: [{
            id: 'test-model', label: 'Test Model',
            efforts: [{ id: 'low', label: 'Low' }, { id: 'medium', label: 'Medium' }],
            defaultEffort: { id: 'medium', label: 'Medium' },
          }],
          availability: 'reported',
          defaultModel: { id: 'test-model', label: 'Test Model' },
          efforts: [{ id: 'low', label: 'Low' }, { id: 'medium', label: 'Medium' }],
          defaultEffort: { id: 'medium', label: 'Medium' },
        };
      case 'workspace.get':
        return clone(this.workspace);
      case 'workspace.list':
        return [clone(this.workspace)];
      case 'createSession':
        return this.handleCreateSession(input);
      case 'getSession': {
        const session = this.sessions.get(String(input.sessionId ?? ''));
        if (!session) return { live: false, session: null, cursor: null };
        return {
          live: session.live,
          session: this.sessionRow(session),
          cursor: { epoch: session.epoch, seq: session.seq },
        };
      }
      case 'listSessions': {
        this.listInputs.push(clone(input));
        const rows = [];
        for (const session of this.sessions.values()) {
          rows.push({ ...this.sessionRow(session), live: session.live, terminalId: null });
        }
        return rows;
      }
      case 'prompt':
        return this.handlePrompt(input);
      case 'respondToApproval': {
        this.approvalInputs.push(clone(input));
        const session = this.sessions.get(String(input.sessionId ?? ''));
        const approvalId = String(input.approvalId ?? '');
        const turnId = session?.pendingApprovals.get(approvalId);
        if (session && turnId) {
          this.appendEvent(session, {
            type: 'item',
            turnId,
            item: {
              id: approvalId,
              kind: 'approval_request',
              title: 'Approve dangerous command?',
              status: 'answered',
              decision: input.decision,
              startedAtMs: 1200,
              completedAtMs: 1300,
            },
          });
          session.pendingApprovals.delete(approvalId);
          this.completeTurn(session, turnId, 'approval rejected; host completed');
        }
        return {};
      }
      case 'removeQueuedPrompt': {
        this.removeQueuedInputs.push(clone(input));
        const session = this.sessions.get(String(input.sessionId ?? ''));
        const itemId = String(input.itemId ?? '');
        if (session) {
          for (let index = session.events.length - 1; index >= 0; index--) {
            const envelope = JSON.parse(session.events[index].data);
            const item = envelope.event?.item;
            if (!item || item.id !== itemId) continue;
            if (item.queued !== true) {
              throw new FakeHostTRPCError(404, 'NOT_FOUND', `prompt ${itemId} is not queued`, -32004);
            }
            delete item.queued;
            item.discarded = true;
            session.queuedCount = Math.max(0, session.queuedCount - 1);
            this.appendEvent(session, { type: 'item', turnId: envelope.event.turnId, item });
            return {};
          }
        }
        throw new FakeHostTRPCError(404, 'NOT_FOUND', `prompt ${itemId} is not queued`, -32004);
      }
      case 'cancelTurn': {
        this.cancelInputs.push(clone(input));
        if (this.failNextCancels > 0) {
          this.failNextCancels--;
          throw new FakeHostTRPCError(502, 'INTERNAL_SERVER_ERROR', 'injected cancel failure');
        }
        const session = this.sessions.get(String(input.sessionId ?? ''));
        const turnId = String(input.turnId ?? '');
        if (session && turnId) {
          session.pendingTurns.delete(turnId);
          this.appendTurn(session, turnId, 'interrupted');
          session.status = 'idle';
        }
        return {};
      }
      case 'closeSession': {
        const session = this.sessions.get(String(input.sessionId ?? ''));
        if (session) {
          session.live = false;
          session.closedAt = Date.now();
        }
        return {};
      }
      case 'getItems':
        return this.getItems(input);
      default:
        return {};
    }
  }

  getItems(input) {
    const session = this.sessions.get(String(input.sessionId ?? ''));
    const limit = Math.max(1, asInt(input.limit, 100));
    const beforeSeq = input.before && typeof input.before === 'object' ? asInt(input.before.seq, 0) : 0;
    const events = [];
    if (session) {
      for (const event of session.events) {
        if (beforeSeq > 0 && event.seq >= beforeSeq) continue;
        events.push(event);
      }
    }
    const start = events.length > limit ? events.length - limit : 0;
    const page = events.slice(start);
    const envelopes = [];
    for (const event of page) {
      const envelope = JSON.parse(event.data);
      const clientId = envelope.event?.item?.clientId;
      if (clientId && this.hiddenJournalClientIds.has(clientId)) continue;
      envelopes.push(envelope);
    }
    let nextBefore = null;
    if (start > 0 && page.length > 0 && session) {
      nextBefore = { epoch: session.epoch, seq: page[0].seq };
    }
    return { ok: true, envelopes, nextBefore };
  }

  decodeTRPCInput(bodyBytes, query, chatV3) {
    let raw = new TextDecoder().decode(bodyBytes);
    if (!raw && query.get('input')) raw = query.get('input');
    if (!raw) return {};
    let indexed;
    try { indexed = JSON.parse(raw); } catch { return {}; }
    const entry = indexed?.['0'];
    if (chatV3) {
      return entry && typeof entry === 'object' ? entry : {};
    }
    return entry && typeof entry === 'object' && entry.json && typeof entry.json === 'object' ? entry.json : {};
  }

  writeTRPCError(conn, error, chatV3) {
    const status = error.status || 500;
    const errorBody = {
      message: error.message || 'host error',
      code: error.jsonrpcCode ?? -32603,
      data: { code: error.code ?? 'INTERNAL_SERVER_ERROR', httpStatus: status },
    };
    const errorValue = chatV3 ? errorBody : { json: errorBody };
    const payload = JSON.stringify([{ error: errorValue }]);
    return writeRelayHttpResponse(conn, {
      status,
      headers: { 'content-type': 'application/json' },
      body: payload,
    });
  }

  async handleHttpDial(conn) {
    const { request, body } = await readRelayHttpRequest(conn);
    if (!request?.path) return;
    const url = new URL(request.path, 'http://fake-host.local');
    const pathOnly = url.pathname;
    let procedure = '';
    if (pathOnly.startsWith('/chat-v3/trpc/')) {
      procedure = pathOnly.slice('/chat-v3/trpc/'.length);
    } else if (pathOnly.startsWith('/trpc/')) {
      procedure = pathOnly.slice('/trpc/'.length);
    }
    this.httpRequests.push({ method: request.method, path: pathOnly, query: url.search, procedure, at: Date.now() });
    if (!procedure) {
      await writeRelayHttpResponse(conn, {
        status: 404,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ error: 'not found' }),
      });
      return;
    }
    const chatV3 = pathOnly.startsWith('/chat-v3/');
    const input = this.decodeTRPCInput(body, url.searchParams, chatV3);
    try {
      const result = this.handleTRPC(procedure, input);
      const data = chatV3 ? result : { json: result };
      await writeRelayHttpResponse(conn, {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify([{ result: { data } }]),
      });
    } catch (error) {
      if (error instanceof FakeHostTRPCError || error instanceof Error) {
        await this.writeTRPCError(conn, error, chatV3);
      } else {
        throw error;
      }
    }
  }

  async handleStreamDial(conn, dialRequest) {
    const parts = String(dialRequest.path ?? '').split('/');
    // /chat-v3/sessions/{sessionId}/stream
    const sessionId = parts.length >= 5 ? parts[3] : '';
    const query = new URLSearchParams(dialRequest.query ?? '');
    this.streamAttempts += 1;
    this.streamQueries.push(dialRequest.query ?? '');
    const session = this.sessions.get(sessionId);
    if (!session) return;

    const since = parseSince(query.get('since') ?? '');
    const subscriber = (data) => {
      try { conn.sendText(data); } catch { /* stream is closing */ }
    };
    session.subscribers.add(subscriber);
    try {
      if (since && since.epoch !== session.epoch) {
        conn.sendText(JSON.stringify({
          v: 1,
          sessionId,
          ts: Date.now(),
          reset: { reason: 'epoch_changed' },
        }));
      } else {
        for (const event of session.events) {
          if (!since || event.seq > since.seq) conn.sendText(event.data);
        }
      }
      // host-side stream 是纯推送;仍持续读,等待客户端/relay 关闭以便精确清订阅。
      for (;;) {
        await conn.read();
      }
    } catch {
      // close is the normal termination path
    } finally {
      session.subscribers.delete(subscriber);
    }
  }
}
