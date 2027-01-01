import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketReconnectSupervisor } from './reconnectSupervisor';

class FakeSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  readonly url: string;
  readyState = FakeSocket.CONNECTING;
  sent: string[] = [];
  closeCount = 0;

  constructor(url: string) {
    super();
    this.url = url;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.readyState === FakeSocket.CLOSED) {
      return;
    }
    this.closeCount += 1;
    this.readyState = FakeSocket.CLOSED;
    this.dispatchEvent(new Event('close'));
  }

  emitOpen(): void {
    this.readyState = FakeSocket.OPEN;
    this.dispatchEvent(new Event('open'));
  }

  emitMessage(data: string): void {
    this.dispatchEvent(new MessageEvent('message', { data }));
  }

  emitError(): void {
    this.dispatchEvent(new Event('error'));
  }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe('WebSocketReconnectSupervisor', () => {
  let sockets: FakeSocket[];
  let visibilityState: DocumentVisibilityState;

  beforeEach(() => {
    vi.useFakeTimers();
    sockets = [];
    visibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibilityState,
    });
    vi.stubGlobal('WebSocket', FakeSocket);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('starts a parallel dial after >10s hidden and promotes the replacement when it opens first', async () => {
    const received: string[] = [];
    let urlCalls = 0;
    const supervisor = new WebSocketReconnectSupervisor({
      buildUrl: async () => `ws://test/${++urlCalls}`,
      onMessage: (data) => received.push(data),
      createSocket: (url) => {
        const s = new FakeSocket(url);
        sockets.push(s);
        return s as unknown as WebSocket;
      },
    });

    supervisor.start();
    await flushMicrotasks();
    expect(sockets).toHaveLength(1);
    const first = sockets[0];
    first.emitOpen();

    // Hidden for 11 seconds -> return to foreground.
    visibilityState = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(11_000);
    visibilityState = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();

    expect(sockets).toHaveLength(2);
    const replacement = sockets[1];
    replacement.emitOpen();

    expect(first.closeCount).toBe(1);
    first.emitMessage('stale-from-old');
    replacement.emitMessage('fresh-from-new');
    expect(received).toEqual(['fresh-from-new']);

    supervisor.stop();
  });

  it('cancels the parallel replacement if the existing socket delivers data first', async () => {
    const received: string[] = [];
    let urlCalls = 0;
    const supervisor = new WebSocketReconnectSupervisor({
      buildUrl: async () => `ws://test/${++urlCalls}`,
      onMessage: (data) => received.push(data),
      createSocket: (url) => {
        const s = new FakeSocket(url);
        sockets.push(s);
        return s as unknown as WebSocket;
      },
    });

    supervisor.start();
    await flushMicrotasks();
    const first = sockets[0];
    first.emitOpen();

    window.dispatchEvent(new Event('online'));
    await flushMicrotasks();
    expect(sockets).toHaveLength(2);
    const replacement = sockets[1];

    first.emitMessage('alive');
    expect(replacement.closeCount).toBe(1);
    replacement.emitOpen();
    replacement.emitMessage('duplicate');
    expect(received).toEqual(['alive']);

    supervisor.stop();
  });

  it('does not start a parallel dial when hidden for <=10s', async () => {
    let urlCalls = 0;
    const supervisor = new WebSocketReconnectSupervisor({
      buildUrl: async () => `ws://test/${++urlCalls}`,
      onMessage: () => {},
      createSocket: (url) => {
        const s = new FakeSocket(url);
        sockets.push(s);
        return s as unknown as WebSocket;
      },
    });

    supervisor.start();
    await flushMicrotasks();
    sockets[0].emitOpen();

    visibilityState = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(9_000);
    visibilityState = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    await flushMicrotasks();

    expect(sockets).toHaveLength(1);
    supervisor.stop();
  });

  it('reconnects when heartbeat receives no pong within 8 seconds', async () => {
    const received: string[] = [];
    let urlCalls = 0;
    const supervisor = new WebSocketReconnectSupervisor({
      buildUrl: async () => `ws://test/${++urlCalls}`,
      onMessage: (data) => received.push(data),
      heartbeat: {
        intervalMs: 25_000,
        timeoutMs: 8_000,
        pingPayload: 'ping',
        pongPayload: 'pong',
      },
      createSocket: (url) => {
        const s = new FakeSocket(url);
        sockets.push(s);
        return s as unknown as WebSocket;
      },
    });

    supervisor.start();
    await flushMicrotasks();
    const first = sockets[0];
    first.emitOpen();

    // First ping answered -> stays alive.
    await vi.advanceTimersByTimeAsync(25_000);
    expect(first.sent).toEqual(['ping']);
    first.emitMessage('pong');
    expect(received).toEqual([]);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(sockets).toHaveLength(1);

    // Second ping unanswered -> closed and reconnected after 8s.
    await vi.advanceTimersByTimeAsync(17_000);
    expect(first.sent).toEqual(['ping', 'ping']);
    await vi.advanceTimersByTimeAsync(8_000);
    await flushMicrotasks();

    expect(first.closeCount).toBe(1);
    expect(sockets).toHaveLength(2);

    supervisor.stop();
  });

  it('forceReconnect starts a parallel dial while active', async () => {
    let urlCalls = 0;
    const supervisor = new WebSocketReconnectSupervisor({
      buildUrl: async () => `ws://test/${++urlCalls}`,
      onMessage: () => {},
      createSocket: (url) => {
        const s = new FakeSocket(url);
        sockets.push(s);
        return s as unknown as WebSocket;
      },
    });

    supervisor.start();
    await flushMicrotasks();
    const first = sockets[0];
    first.emitOpen();

    supervisor.forceReconnect();
    await flushMicrotasks();
    expect(sockets).toHaveLength(2);
    sockets[1].emitOpen();
    expect(first.closeCount).toBe(1);

    supervisor.stop();
  });
});
