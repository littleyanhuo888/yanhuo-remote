import { beforeEach, describe, expect, it, vi } from 'vitest';
import { saveCloudSession } from './cloud';

function jsonResponse(body: unknown, init: { status?: number } = {}): Response {
  const status = init.status ?? 200;
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: '',
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

function fakeJwt(expSeconds: number): string {
  const payload = btoa(JSON.stringify({ exp: expSeconds }));
  const encoded = payload.split('+').join('-').split('/').join('_').replace(/=+$/, '');
  return ['eyJhbGciOiJSUzI1NiJ9', encoded, 'sig'].join('.');
}

function seedSession(): void {
  saveCloudSession({
    token: 'session-token',
    jwt: fakeJwt(Math.floor(Date.now() / 1000) + 3600),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    user: { id: 'user-1', name: 'alice' },
  } as never);
}

function lastCall(fetchMock: ReturnType<typeof vi.fn>): { url: URL; init: RequestInit } {
  const calls = fetchMock.mock.calls as unknown as Array<[unknown, RequestInit?]>;
  const call = calls[calls.length - 1];
  return { url: new URL(String(call?.[0]), 'http://localhost'), init: (call?.[1] ?? {}) as RequestInit };
}

describe('ControlCloudTransport chat-v3 Wave 3 procedures', () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.unstubAllGlobals();
    seedSession();
  });

  it('getQueue travels as a GET query with plain-JSON input', async () => {
    const queue = { paused: false, prompts: [], live: true };
    const fetchMock = vi.fn(async () => jsonResponse([{ result: { data: queue } }]));
    vi.stubGlobal('fetch', fetchMock);
    const { cloudTransport } = await import('./cloud');
    const result = await cloudTransport.getQueue('org:h', 's1');
    expect(result).toEqual(queue);
    const { url, init } = lastCall(fetchMock);
    expect(url.pathname).toBe('/hosts/org%3Ah/chat-v3/trpc/getQueue');
    expect(init.method ?? 'GET').toBe('GET');
    expect(JSON.parse(url.searchParams.get('input')!)).toEqual({ 0: { sessionId: 's1' } });
  });

  it('queue mutations POST plain JSON and preserve an explicit commandId for outbox replay', async () => {
    const fetchMock = vi.fn(async () => jsonResponse([{ result: { data: null } }]));
    vi.stubGlobal('fetch', fetchMock);
    const { cloudTransport } = await import('./cloud');
    await cloudTransport.removeQueuedPrompt('org:h', 's1', 'item-1', 'cmd-stable');
    let body = JSON.parse(String(lastCall(fetchMock).init.body))['0'];
    expect(body).toEqual({ commandId: 'cmd-stable', sessionId: 's1', itemId: 'item-1' });
    expect(lastCall(fetchMock).url.pathname).toBe('/hosts/org%3Ah/chat-v3/trpc/removeQueuedPrompt');

    await cloudTransport.steerQueuedPrompt('org:h', 's1', 'item-2');
    body = JSON.parse(String(lastCall(fetchMock).init.body))['0'];
    expect(body.itemId).toBe('item-2');
    expect(typeof body.commandId).toBe('string');

    await cloudTransport.updateQueuedPrompt('org:h', 's1', 'item-3', [{ type: 'text', text: 'edited' }], 'cmd-edit');
    body = JSON.parse(String(lastCall(fetchMock).init.body))['0'];
    expect(body).toEqual({ commandId: 'cmd-edit', sessionId: 's1', itemId: 'item-3', content: [{ type: 'text', text: 'edited' }] });

    await cloudTransport.resumeQueue('org:h', 's1', 'cmd-resume');
    body = JSON.parse(String(lastCall(fetchMock).init.body))['0'];
    expect(body).toEqual({ commandId: 'cmd-resume', sessionId: 's1' });
  });

  it('respondToUsageLimit sends the action verbatim', async () => {
    const fetchMock = vi.fn(async () => jsonResponse([{ result: { data: null } }]));
    vi.stubGlobal('fetch', fetchMock);
    const { cloudTransport } = await import('./cloud');
    await cloudTransport.respondToUsageLimit('org:h', 's1', 'resume_at_reset');
    const body = JSON.parse(String(lastCall(fetchMock).init.body))['0'];
    expect(body.action).toBe('resume_at_reset');
    expect(lastCall(fetchMock).url.pathname).toBe('/hosts/org%3Ah/chat-v3/trpc/respondToUsageLimit');
  });

  it('stopBackgroundTask returns the raw boolean; steer/background return result unions', async () => {
    const responses: unknown[] = [
      [{ result: { data: true } }],
      [{ result: { data: { result: 'steered' } } }],
      [{ result: { data: { result: 'refused' } } }],
    ];
    let index = 0;
    const fetchMock = vi.fn(async () => jsonResponse(responses[Math.min(index++, responses.length - 1)]));
    vi.stubGlobal('fetch', fetchMock);
    const { cloudTransport } = await import('./cloud');

    expect(await cloudTransport.stopBackgroundTask('org:h', 's1', 'task-1')).toBe(true);
    expect(JSON.parse(String(lastCall(fetchMock).init.body))['0'].taskId).toBe('task-1');

    const steered = await cloudTransport.steerSubagent('org:h', 's1', 'task-2', [{ type: 'text', text: 'focus on tests' }]);
    expect(steered).toEqual({ result: 'steered' });
    const steerBody = JSON.parse(String(lastCall(fetchMock).init.body))['0'];
    expect(steerBody.content).toEqual([{ type: 'text', text: 'focus on tests' }]);

    expect(await cloudTransport.backgroundSubagent('org:h', 's1', 'task-3')).toEqual({ result: 'refused' });
  });

  it('respondToApprovalForm sends a form decision with structured values', async () => {
    const fetchMock = vi.fn(async () => jsonResponse([{ result: { data: null } }]));
    vi.stubGlobal('fetch', fetchMock);
    const { cloudTransport } = await import('./cloud');
    await cloudTransport.respondToApprovalForm('org:h', 's1', 'elicitation:1', { choice: 'a', notes: ['x', 'y'] }, 'cmd-form');
    const body = JSON.parse(String(lastCall(fetchMock).init.body))['0'];
    expect(body).toEqual({
      commandId: 'cmd-form',
      sessionId: 's1',
      approvalId: 'elicitation:1',
      decision: { type: 'form', values: { choice: 'a', notes: ['x', 'y'] } },
    });
    expect(lastCall(fetchMock).url.pathname).toBe('/hosts/org%3Ah/chat-v3/trpc/respondToApproval');
  });

  it('respondToApprovalDecision passes any decision union member through verbatim', async () => {
    const fetchMock = vi.fn(async () => jsonResponse([{ result: { data: null } }]));
    vi.stubGlobal('fetch', fetchMock);
    const { cloudTransport } = await import('./cloud');
    await cloudTransport.respondToApprovalDecision('org:h', 's1', 'ap-1', { type: 'decline' }, 'cmd-decline');
    const body = JSON.parse(String(lastCall(fetchMock).init.body))['0'];
    expect(body).toEqual({ commandId: 'cmd-decline', sessionId: 's1', approvalId: 'ap-1', decision: { type: 'decline' } });
    await cloudTransport.respondToApprovalDecision('org:h', 's1', 'ap-2', { type: 'accept_for_session' });
    const second = JSON.parse(String(lastCall(fetchMock).init.body))['0'];
    expect(second.decision).toEqual({ type: 'accept_for_session' });
  });

  it('forkSession/rewindSession carry workspaceId and return sessionId+epoch', async () => {
    const fetchMock = vi.fn(async () => jsonResponse([{ result: { data: { sessionId: 's2', epoch: 'e2' } } }]));
    vi.stubGlobal('fetch', fetchMock);
    const { cloudTransport } = await import('./cloud');
    const forked = await cloudTransport.forkSession('org:h', 's1', 'w1', { fromItemId: 'item-9' });
    expect(forked).toEqual({ sessionId: 's2', epoch: 'e2' });
    const forkBody = JSON.parse(String(lastCall(fetchMock).init.body))['0'];
    expect(forkBody).toMatchObject({ sessionId: 's1', workspaceId: 'w1', fromItemId: 'item-9' });

    const rewound = await cloudTransport.rewindSession('org:h', 's1', 'w1', { itemId: 'item-3', prompt: 'try again', handoffPrompt: 'hidden' });
    expect(rewound).toEqual({ sessionId: 's2', epoch: 'e2' });
    const rewindBody = JSON.parse(String(lastCall(fetchMock).init.body))['0'];
    expect(rewindBody).toMatchObject({ workspaceId: 'w1', itemId: 'item-3', prompt: 'try again', handoffPrompt: 'hidden' });
  });

  it('undoTurnFiles is a mutation and getTurnChanges a query, both workspace-scoped', async () => {
    const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return jsonResponse([{ result: { data: { root: '/w', before: 'a', after: 'b', files: [], shared: false, live: true, undone: false, committed: [] } } }]);
      }
      return jsonResponse([{ result: { data: { status: 'undone', restored: ['a.ts'], skipped: [] } } }]);
    });
    vi.stubGlobal('fetch', fetchMock);
    const { cloudTransport } = await import('./cloud');

    const undo = await cloudTransport.undoTurnFiles('org:h', 's1', 'w1', 't1', ['a.ts'], { anchorItemIds: ['i1'] }, 'cmd-undo');
    expect(undo).toEqual({ status: 'undone', restored: ['a.ts'], skipped: [] });
    const undoCall = lastCall(fetchMock);
    expect(undoCall.init.method).toBe('POST');
    expect(JSON.parse(String(undoCall.init.body))['0']).toMatchObject({ commandId: 'cmd-undo', workspaceId: 'w1', turnId: 't1', paths: ['a.ts'], anchorItemIds: ['i1'] });

    const changes = await cloudTransport.getTurnChanges('org:h', 's1', 'w1', 't1', { live: true });
    expect(changes?.root).toBe('/w');
    const queryCall = lastCall(fetchMock);
    expect(queryCall.init.method ?? 'GET').toBe('GET');
    expect(JSON.parse(queryCall.url.searchParams.get('input')!)['0']).toMatchObject({ sessionId: 's1', workspaceId: 'w1', turnId: 't1', live: true });
  });

  it('getOutline queries with nestedSubagents passthrough', async () => {
    const outline = { ok: true, outline: { session: null, turns: [], items: [], cursor: null } };
    const fetchMock = vi.fn(async () => jsonResponse([{ result: { data: outline } }]));
    vi.stubGlobal('fetch', fetchMock);
    const { cloudTransport } = await import('./cloud');
    const result = await cloudTransport.getOutline('org:h', 's1', { nestedSubagents: true });
    expect(result).toEqual(outline);
    const { url } = lastCall(fetchMock);
    expect(JSON.parse(url.searchParams.get('input')!)['0']).toEqual({ sessionId: 's1', nestedSubagents: true });
  });
});

describe('CloudProcedureMissingError honesty', () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.unstubAllGlobals();
    seedSession();
  });

  function trpcErrorBody(message: string, code: string, httpStatus: number, path: string) {
    return [{ error: { message, code: -32004, data: { code, httpStatus, path } } }];
  }

  it('maps tRPC "No procedure found on path" 404s to CloudProcedureMissingError', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(trpcErrorBody('No procedure found on path "getQueue"', 'NOT_FOUND', 404, 'getQueue'), { status: 404 })));
    const { cloudTransport, CloudProcedureMissingError } = await import('./cloud');
    const failure = await cloudTransport.getQueue('org:h', 's1').catch((error) => error);
    expect(failure).toBeInstanceOf(CloudProcedureMissingError);
    expect((failure as InstanceType<typeof CloudProcedureMissingError>).procedure).toBe('getQueue');
  });

  it('maps plain non-tRPC 404s (old host without the endpoint) to CloudProcedureMissingError', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 404,
      json: async () => { throw new Error('not json'); },
      text: async () => '404 Not Found',
    } as unknown as Response)));
    const { cloudTransport, CloudProcedureMissingError } = await import('./cloud');
    const failure = await cloudTransport.getOutline('org:h', 's1').catch((error) => error);
    expect(failure).toBeInstanceOf(CloudProcedureMissingError);
  });

  it('maps 501s to CloudProcedureMissingError', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(trpcErrorBody('No procedure found on path "undoTurnFiles"', 'NOT_IMPLEMENTED', 501, 'undoTurnFiles'), { status: 501 })));
    const { cloudTransport, CloudProcedureMissingError } = await import('./cloud');
    const failure = await cloudTransport.undoTurnFiles('org:h', 's1', 'w1', 't1', ['a.ts']).catch((error) => error);
    expect(failure).toBeInstanceOf(CloudProcedureMissingError);
  });

  it('does NOT misclassify semantic NOT_FOUNDs (workspace not found) as missing procedures', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(trpcErrorBody('Workspace not found: w9', 'NOT_FOUND', 404, 'forkSession'), { status: 404 })));
    const { cloudTransport, CloudProcedureMissingError } = await import('./cloud');
    const failure = await cloudTransport.forkSession('org:h', 's1', 'w9').catch((error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(CloudProcedureMissingError);
    expect((failure as Error).message).toBe('Workspace not found: w9');
  });

  it('does NOT misclassify session-not-running NOT_FOUNDs as missing procedures', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(trpcErrorBody('session s1 is not running', 'NOT_FOUND', 404, 'prompt'), { status: 404 })));
    const { cloudTransport, CloudProcedureMissingError } = await import('./cloud');
    const failure = await cloudTransport.prompt('org:h', 's1', 'hi').catch((error) => error);
    expect(failure).not.toBeInstanceOf(CloudProcedureMissingError);
    expect((failure as Error).message).toBe('session s1 is not running');
  });

  it('detects missing procedures inside HTTP-200 batch error payloads', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse([{ error: { message: 'No procedure found on path "getTurnChanges"', code: -32004, data: { code: 'NOT_FOUND', httpStatus: 404, path: 'getTurnChanges' } } }])));
    const { cloudTransport, CloudProcedureMissingError } = await import('./cloud');
    const failure = await cloudTransport.getTurnChanges('org:h', 's1', 'w1', 't1').catch((error) => error);
    expect(failure).toBeInstanceOf(CloudProcedureMissingError);
  });

  it('keeps ordinary batch errors as plain Errors with the host message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse([{ error: { message: 'prompt item-1 is not queued', code: -32004, data: { code: 'NOT_FOUND', httpStatus: 404, path: 'removeQueuedPrompt' } } }])));
    const { cloudTransport, CloudProcedureMissingError } = await import('./cloud');
    const failure = await cloudTransport.removeQueuedPrompt('org:h', 's1', 'item-1').catch((error) => error);
    expect(failure).not.toBeInstanceOf(CloudProcedureMissingError);
    expect((failure as Error).message).toBe('prompt item-1 is not queued');
  });

  it('keeps non-404/501 HTTP failures as plain Errors', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: 'upstream exploded' }, { status: 502 })));
    const { cloudTransport, CloudProcedureMissingError } = await import('./cloud');
    const failure = await cloudTransport.getQueue('org:h', 's1').catch((error) => error);
    expect(failure).not.toBeInstanceOf(CloudProcedureMissingError);
    expect((failure as Error).message).toBe('upstream exploded');
  });
});
