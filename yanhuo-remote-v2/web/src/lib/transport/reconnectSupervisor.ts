export interface HeartbeatOptions {
  intervalMs: number;
  timeoutMs: number;
  pingPayload: string;
  pongPayload: string;
}

export interface WebSocketReconnectSupervisorOptions {
  buildUrl: () => Promise<string>;
  onOpen?: () => void;
  onMessage: (data: string) => void;
  onError?: () => void;
  onClose?: () => void;
  hiddenThresholdMs?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  heartbeat?: HeartbeatOptions;
  createSocket?: (url: string) => WebSocket;
}

interface SocketEntry {
  generation: number;
  socket: WebSocket;
  opened: boolean;
}

/**
 * Shared WebSocket reconnect supervisor modeled on t3code's supervisor pattern:
 * - Exponential backoff with jitter after close.
 * - Parallel replacement dial on `online` or returning from >10s background:
 *   if the replacement opens first, it is promoted and the old socket is closed;
 *   if the existing socket delivers data first, the replacement is cancelled.
 * - Strictly one active socket generation forwards messages to the UI so
 *   overlapping sockets cannot duplicate text.
 * - Optional ping/pong heartbeat with a configurable pong timeout (e.g. 8s on
 *   /v2/user/events).
 */
export class WebSocketReconnectSupervisor {
  private readonly options: WebSocketReconnectSupervisorOptions;
  private readonly hiddenThresholdMs: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly createSocket: (url: string) => WebSocket;

  private started = false;
  private closed = false;
  private nextGeneration = 1;
  private active: SocketEntry | null = null;
  private candidate: SocketEntry | null = null;
  private retry = 0;
  private hiddenAt: number | null = null;
  private reconnectTimer: number | null = null;
  private heartbeatTimer: number | null = null;
  private pongTimeoutTimer: number | null = null;
  private dialingActive = false;
  private dialingCandidate = false;

  private readonly handleOnline = () => {
    if (this.closed) {
      return;
    }
    this.handleResumeTrigger();
  };

  private readonly handleVisibilityChange = () => {
    if (this.closed) {
      return;
    }
    if (document.visibilityState === 'hidden') {
      this.hiddenAt = Date.now();
      return;
    }
    if (document.visibilityState === 'visible') {
      const hiddenFor = this.hiddenAt !== null ? Date.now() - this.hiddenAt : 0;
      this.hiddenAt = null;
      if (hiddenFor > this.hiddenThresholdMs) {
        this.handleResumeTrigger();
      }
    }
  };

  constructor(options: WebSocketReconnectSupervisorOptions) {
    this.options = options;
    this.hiddenThresholdMs = options.hiddenThresholdMs ?? 10_000;
    this.baseDelayMs = options.baseDelayMs ?? 1_000;
    this.maxDelayMs = options.maxDelayMs ?? 15_000;
    this.createSocket = options.createSocket ?? ((url: string) => new WebSocket(url));
  }

  start(): void {
    if (this.started || this.closed) {
      return;
    }
    this.started = true;
    window.addEventListener('online', this.handleOnline);
    document.addEventListener('visibilitychange', this.handleVisibilityChange);
    this.connectPrimary();
  }

  stop(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    window.removeEventListener('online', this.handleOnline);
    document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    this.clearReconnectTimer();
    this.clearHeartbeatTimers();
    const oldCandidate = this.candidate;
    this.candidate = null;
    oldCandidate?.socket.close();
    const oldActive = this.active;
    this.active = null;
    oldActive?.socket.close();
  }

  send(data: string): boolean {
    if (this.closed || !this.active || this.active.socket.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.active.socket.send(data);
    return true;
  }

  /**
   * Triggers an immediate reconnect attempt (parallel replacement dial if a
   * socket is currently active, or cancelling backoff to dial right away).
   */
  forceReconnect(): void {
    if (this.closed || !this.started) {
      return;
    }
    this.handleResumeTrigger();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearHeartbeatTimers(): void {
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.clearPongTimeout();
  }

  private clearPongTimeout(): void {
    if (this.pongTimeoutTimer !== null) {
      window.clearTimeout(this.pongTimeoutTimer);
      this.pongTimeoutTimer = null;
    }
  }

  private startHeartbeat(entry: SocketEntry): void {
    this.clearHeartbeatTimers();
    const heartbeat = this.options.heartbeat;
    if (!heartbeat) {
      return;
    }
    this.heartbeatTimer = window.setInterval(() => {
      if (this.closed || this.active !== entry) {
        this.clearHeartbeatTimers();
        return;
      }
      this.sendHeartbeatPing(entry);
    }, heartbeat.intervalMs);
  }

  private sendHeartbeatPing(entry: SocketEntry): void {
    const heartbeat = this.options.heartbeat;
    if (!heartbeat || this.active !== entry || entry.socket.readyState !== WebSocket.OPEN) {
      return;
    }
    entry.socket.send(heartbeat.pingPayload);
    if (this.pongTimeoutTimer !== null) {
      return;
    }
    this.pongTimeoutTimer = window.setTimeout(() => {
      this.pongTimeoutTimer = null;
      if (this.closed || this.active !== entry) {
        return;
      }
      this.clearHeartbeatTimers();
      this.active = null;
      entry.socket.close();
      this.options.onError?.();
      this.options.onClose?.();
      if (!this.candidate && !this.dialingCandidate) {
        this.retry = 0;
        this.connectPrimary();
      }
    }, heartbeat.timeoutMs);
  }

  private cancelCandidate(): void {
    const stale = this.candidate;
    this.candidate = null;
    if (stale) {
      stale.socket.close();
    }
  }

  private handleResumeTrigger(): void {
    if (this.active) {
      if (this.active.socket.readyState === WebSocket.OPEN && this.options.heartbeat) {
        this.sendHeartbeatPing(this.active);
      }
      this.startParallelDial();
      return;
    }
    this.clearReconnectTimer();
    this.retry = 0;
    this.connectPrimary();
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer !== null || this.active || this.dialingActive) {
      return;
    }
    const base = Math.min(this.baseDelayMs * 2 ** this.retry, this.maxDelayMs);
    this.retry += 1;
    const delay = Math.round(base * (0.5 + Math.random()));
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connectPrimary();
    }, delay);
  }

  private connectPrimary(): void {
    if (this.closed || this.active || this.dialingActive) {
      return;
    }
    this.dialingActive = true;
    const generation = this.nextGeneration++;
    void this.options.buildUrl().then(
      (url) => {
        this.dialingActive = false;
        if (this.closed || this.active) {
          return;
        }
        const socket = this.createSocket(url);
        const entry: SocketEntry = { generation, socket, opened: false };
        this.active = entry;
        this.attachListeners(entry);
      },
      () => {
        this.dialingActive = false;
        if (!this.closed && !this.active) {
          this.options.onError?.();
          this.scheduleReconnect();
        }
      },
    );
  }

  private startParallelDial(): void {
    if (this.closed || !this.active || this.candidate || this.dialingCandidate) {
      return;
    }
    this.dialingCandidate = true;
    const generation = this.nextGeneration++;
    void this.options.buildUrl().then(
      (url) => {
        this.dialingCandidate = false;
        if (this.closed || !this.active || this.candidate) {
          return;
        }
        const socket = this.createSocket(url);
        const entry: SocketEntry = { generation, socket, opened: false };
        this.candidate = entry;
        this.attachListeners(entry);
      },
      () => {
        this.dialingCandidate = false;
      },
    );
  }

  private attachListeners(entry: SocketEntry): void {
    entry.socket.addEventListener('open', () => {
      if (this.closed) {
        entry.socket.close();
        return;
      }
      if (this.candidate === entry) {
        const previous = this.active;
        this.candidate = null;
        this.active = entry;
        entry.opened = true;
        this.retry = 0;
        this.clearReconnectTimer();
        this.clearHeartbeatTimers();
        previous?.socket.close();
        this.startHeartbeat(entry);
        this.options.onOpen?.();
        return;
      }
      if (this.active !== entry) {
        entry.socket.close();
        return;
      }
      entry.opened = true;
      this.retry = 0;
      this.clearReconnectTimer();
      this.startHeartbeat(entry);
      this.options.onOpen?.();
    });

    entry.socket.addEventListener('message', (event) => {
      if (this.closed || typeof event.data !== 'string') {
        return;
      }
      if (this.active !== entry) {
        return;
      }
      // Existing socket proved alive first: drop any parallel replacement dial.
      this.clearPongTimeout();
      if (this.candidate) {
        this.cancelCandidate();
      }
      if (this.options.heartbeat && event.data === this.options.heartbeat.pongPayload) {
        return;
      }
      this.options.onMessage(event.data);
    });

    entry.socket.addEventListener('error', () => {
      if (this.closed || this.active !== entry) {
        return;
      }
      this.options.onError?.();
    });

    entry.socket.addEventListener('close', () => {
      if (this.candidate === entry) {
        this.candidate = null;
        return;
      }
      if (this.active !== entry) {
        return;
      }
      this.clearHeartbeatTimers();
      this.active = null;
      if (this.closed) {
        return;
      }
      this.options.onError?.();
      this.options.onClose?.();
      if (this.candidate) {
        const replacement = this.candidate;
        this.candidate = null;
        this.active = replacement;
        if (replacement.socket.readyState === WebSocket.OPEN) {
          replacement.opened = true;
          this.retry = 0;
          this.startHeartbeat(replacement);
          this.options.onOpen?.();
        }
        return;
      }
      this.scheduleReconnect();
    });
  }
}
