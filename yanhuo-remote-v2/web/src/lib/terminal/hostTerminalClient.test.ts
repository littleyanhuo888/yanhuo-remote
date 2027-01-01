import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHostTerminalClient, TERMINAL_TRANSCRIPT_MAX_CHARS } from './hostTerminalClient';
import { saveCloudSession, clearCloudSession } from '../transport/cloud';

function jsonResponse(body: unknown, status = 200): Response {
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

function installSession(): void {
  saveCloudSession({
    token: 'session-token',
    jwt: fakeJwt(Math.floor(Date.now() / 1000) + 3600),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    user: { id: 'user-1', name: 'alice' },
  });
}

function wireResult(value: unknown): unknown {
  return [{ result: { data: { json: value } } }];
}

function callAt(fetchMock: ReturnType<typeof vi.fn>, index: number): { url: URL; init: RequestInit } {
  const call = fetchMock.mock.calls[index] as [string, RequestInit?];
  return { url: new URL(String(call[0]), 'http://localhost'), init: call[1] ?? {} };
}

describe('createHostTerminalClient wire contract', () => {
  beforeEach(() => {
    window.localStorage.clear();
    clearCloudSession();
    vi.unstubAllGlobals();
    installSession();
  });

  it('classifies terminal.list as a superjson GET query', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(wireResult({
      sessions: [{
        terminalId: 'term-1',
        workspaceId: 'ws-1',
        createdAt: 1,
        exited: false,
        exitCode: 0,
        attached: false,
        title: 'shell',
        customTitle: null,
      }],
    })));
    vi.stubGlobal('fetch', fetchMock);

    const client = createHostTerminalClient('org:machine');
    const sessions = await client.list('ws-1');

    expect(sessions).toHaveLength(1);
    const { url, init } = callAt(fetchMock, 0);
    expect(url.pathname).toBe('/hosts/org%3Amachine/trpc/terminal.list');
    expect(init.method).toBe('GET');
    expect(JSON.parse(url.searchParams.get('input')!)).toEqual({ 0: { json: { workspaceId: 'ws-1' } } });
  });

  it('classifies snapshot and transcript as GET queries and caps transcript maxChars honestly', async () => {
    const fetchMock = vi.fn(async (input: unknown) => {
      const path = String(input);
      if (path.includes('terminal.snapshot')) {
        return jsonResponse(wireResult({ terminalId: 'term-1', cols: 80, rows: 24, text: 'screen' }));
      }
      return jsonResponse(wireResult({ terminalId: 'term-1', text: 'tail', source: 'stream', streamBytes: 20 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = createHostTerminalClient('org:machine');
    await client.snapshot({ terminalId: 'term-1', workspaceId: 'ws-1', maxLines: 50 });
    await client.transcript({ terminalId: 'term-1', workspaceId: 'ws-1', maxChars: TERMINAL_TRANSCRIPT_MAX_CHARS + 10_000 });

    const snapshotCall = callAt(fetchMock, 0);
    expect(snapshotCall.url.pathname).toBe('/hosts/org%3Amachine/trpc/terminal.snapshot');
    expect(snapshotCall.init.method).toBe('GET');
    expect(JSON.parse(snapshotCall.url.searchParams.get('input')!)).toEqual({
      0: { json: { terminalId: 'term-1', workspaceId: 'ws-1', maxLines: 50 } },
    });

    const transcriptCall = callAt(fetchMock, 1);
    expect(transcriptCall.url.pathname).toBe('/hosts/org%3Amachine/trpc/terminal.transcript');
    expect(transcriptCall.init.method).toBe('GET');
    expect(JSON.parse(transcriptCall.url.searchParams.get('input')!)).toEqual({
      0: { json: { terminalId: 'term-1', workspaceId: 'ws-1', maxChars: TERMINAL_TRANSCRIPT_MAX_CHARS } },
    });
  });

  it('classifies create/write/send/kill as superjson POST mutations with actual host procedure names', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(wireResult({ terminalId: 'term-1', status: 'active', success: true, submitted: true })));
    vi.stubGlobal('fetch', fetchMock);

    const client = createHostTerminalClient('org:machine');
    await client.create({ workspaceId: 'ws-1', initialCommand: 'pnpm test', cols: 80, rows: 24 });
    await client.writeInput({ terminalId: 'term-1', workspaceId: 'ws-1', data: '\x1b[A' });
    await client.send({ terminalId: 'term-1', workspaceId: 'ws-1', text: 'hello', submit: true });
    await client.kill({ terminalId: 'term-1', workspaceId: 'ws-1', closePanes: false });

    const expected = [
      ['terminal.createSession', { workspaceId: 'ws-1', initialCommand: 'pnpm test', cols: 80, rows: 24 }],
      ['terminal.writeInput', { terminalId: 'term-1', workspaceId: 'ws-1', data: '\x1b[A' }],
      ['terminal.send', { terminalId: 'term-1', workspaceId: 'ws-1', text: 'hello', submit: true }],
      ['terminal.killSession', { terminalId: 'term-1', workspaceId: 'ws-1', closePanes: false }],
    ] as const;

    expected.forEach(([procedure, input], index) => {
      const { url, init } = callAt(fetchMock, index);
      expect(url.pathname).toBe(`/hosts/org%3Amachine/trpc/${procedure}`);
      expect(init.method).toBe('POST');
      expect(JSON.parse(String(init.body))).toEqual({ 0: { json: input } });
    });
  });
});
