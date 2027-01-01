import net from "node:net";
import { encodeDaemonFrame, NdjsonFrameDecoder, parseDaemonFrame } from "./frames";
import {
  DAEMON_PROTOCOL_VERSION,
  DEFAULT_HANDSHAKE_TIMEOUT_MS,
  DEFAULT_MAX_FRAME_BYTES,
  type DaemonEventFrame,
  type DaemonFrame,
  type DaemonHelloResult,
} from "./types";

export interface DaemonClientOptions {
  endpoint: string;
  token: string;
  clientName?: string;
  timeoutMs?: number;
  maxFrameBytes?: number;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class DaemonClientError extends Error {
  constructor(message: string, readonly code = "DAEMON_CLIENT_ERROR") {
    super(message);
    this.name = "DaemonClientError";
  }
}

export async function connectRawDaemonSocket(endpoint: string, timeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS): Promise<net.Socket> {
  const socket = net.createConnection(endpoint);
  socket.setNoDelay?.(true);
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off("connect", onConnect);
      socket.off("error", onError);
      if (error) reject(error);
      else resolve();
    };
    const onConnect = () => finish();
    const onError = (error: Error) => finish(error);
    const timer = setTimeout(() => {
      socket.destroy();
      finish(new DaemonClientError(`timed out connecting to daemon endpoint ${endpoint}`, "CONNECT_TIMEOUT"));
    }, timeoutMs);
    timer.unref?.();
    socket.once("connect", onConnect);
    socket.once("error", onError);
  });
  return socket;
}

export function writeDaemonFrame(socket: net.Socket, frame: DaemonFrame, maxFrameBytes = DEFAULT_MAX_FRAME_BYTES): void {
  socket.write(encodeDaemonFrame(frame, maxFrameBytes));
}

export type DaemonClientEventListener = (event: Record<string, unknown>, subscriptionId: string) => void;

export class DaemonClient {
  private readonly decoder: NdjsonFrameDecoder;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly eventListeners = new Set<DaemonClientEventListener>();
  private readonly closeListeners = new Set<(error: Error | null) => void>();
  private nextRequestId = 1;
  private ended = false;
  private closeError: Error | null = null;
  readonly closed: Promise<void>;

  private constructor(
    private readonly socket: net.Socket,
    readonly hello: DaemonHelloResult,
    private readonly maxFrameBytes: number,
  ) {
    this.decoder = new NdjsonFrameDecoder(maxFrameBytes);
    this.closed = new Promise<void>((resolve) => {
      this.closeListeners.add(() => resolve());
    });
    socket.on("data", (chunk: Buffer) => this.handleData(chunk));
    socket.on("error", (error) => {
      this.closeError = error;
      this.rejectAll(error);
    });
    socket.on("end", () => {
      // A half-close means the daemon will never send another frame. In particular
      // do not leave requests outstanding until their application-level timeout
      // when the transport has already told us they cannot be answered.
      this.ended = true;
      this.rejectAll(new DaemonClientError("daemon connection closed", "CONNECTION_CLOSED"));
      if (!socket.destroyed) socket.destroy();
    });
    socket.on("close", () => {
      this.ended = true;
      const error = this.closeError ?? new DaemonClientError("daemon connection closed", "CONNECTION_CLOSED");
      this.rejectAll(error);
      for (const listener of [...this.closeListeners]) {
        try {
          listener(this.closeError);
        } catch {
          // Client event observers must not keep the socket or process alive.
        }
      }
    });
  }

  static async connect(options: DaemonClientOptions): Promise<DaemonClient> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    const socket = await connectRawDaemonSocket(options.endpoint, timeoutMs);
    const maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
    const client = new DaemonClient(socket, {
      version: "",
      pid: 0,
      startedAt: "",
      protocolVersion: 0,
      capabilities: { incrementalResume: false, steering: false, approvals: false, input: false, namedPipe: false, unixSocket: false },
    }, maxFrameBytes);
    try {
      const result = await client.request("daemon/hello", {
        token: options.token,
        ...(options.clientName ? { clientName: options.clientName } : {}),
        protocolVersion: DAEMON_PROTOCOL_VERSION,
      }, timeoutMs) as DaemonHelloResult;
      Object.assign(client.hello, result);
      return client;
    } catch (error) {
      socket.destroy();
      throw error;
    }
  }

  get closedNow(): boolean {
    return this.ended;
  }

  onEvent(listener: DaemonClientEventListener): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onClose(listener: (error: Error | null) => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  waitForEvent(predicate: (event: Record<string, unknown>, subscriptionId: string) => boolean, timeoutMs = 5000): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        unsubscribe();
        reject(new DaemonClientError("timed out waiting for daemon event", "EVENT_TIMEOUT"));
      }, timeoutMs);
      timer.unref?.();
      const unsubscribe = this.onEvent((event, subscriptionId) => {
        if (!predicate(event, subscriptionId)) return;
        clearTimeout(timer);
        unsubscribe();
        resolve(event);
      });
    });
  }

  request(method: string, params: Record<string, unknown> = {}, timeoutMs = 30000): Promise<unknown> {
    if (this.ended) return Promise.reject(new DaemonClientError("daemon connection is closed", "CONNECTION_CLOSED"));
    const id = `req-${this.nextRequestId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new DaemonClientError(`daemon request timed out: ${method}`, "REQUEST_TIMEOUT"));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        writeDaemonFrame(this.socket, { type: "request", id, method, params }, this.maxFrameBytes);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close(): void {
    if (this.ended) return;
    this.ended = true;
    this.rejectAll(new DaemonClientError("daemon connection closed by client", "CONNECTION_CLOSED"));
    this.socket.end();
    // Named pipe and unix-socket close ordering is platform-specific; destroy is
    // intentionally deferred one tick so a graceful FIN can flush pending frames.
    setImmediate(() => {
      if (!this.socket.destroyed) this.socket.destroy();
    });
  }

  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private handleData(chunk: Buffer): void {
    const decoded = this.decoder.push(chunk);
    if (decoded.oversized) {
      this.closeError = new DaemonClientError("daemon sent an oversized frame", "OVERSIZED_FRAME");
      this.socket.destroy();
      return;
    }
    for (const line of decoded.frames) {
      const parsed = parseDaemonFrame(line);
      if (!parsed.ok) {
        this.closeError = new DaemonClientError(`daemon sent malformed frame: ${parsed.reason}`, "MALFORMED_FRAME");
        this.socket.destroy();
        return;
      }
      const frame = parsed.frame;
      if (frame.type === "response") {
        const pending = this.pending.get(frame.id);
        if (!pending) continue;
        this.pending.delete(frame.id);
        clearTimeout(pending.timer);
        if (frame.error) {
          pending.reject(new DaemonClientError(frame.error.message, frame.error.code));
        } else {
          pending.resolve(frame.result);
        }
        continue;
      }
      if (frame.type === "event") {
        for (const listener of [...this.eventListeners]) {
          try {
            listener(frame.event, frame.subscriptionId);
          } catch {
            // Event observers are isolated from the protocol reader.
          }
        }
        continue;
      }
      // Clients never send requests to other clients over this connection.
      this.closeError = new DaemonClientError("daemon sent a request frame to a client", "PROTOCOL_VIOLATION");
      this.socket.destroy();
      return;
    }
  }
}

/** Endpoint liveness probe used during startup: hello plus an authenticated ping. */
export async function probeDaemon(endpoint: string, token: string, timeoutMs = 750): Promise<boolean> {
  let client: DaemonClient | null = null;
  try {
    client = await DaemonClient.connect({ endpoint, token, clientName: "daemon-probe", timeoutMs });
    const result = await client.request("daemon/ping", {}, timeoutMs) as { ok?: unknown };
    return result.ok === true;
  } catch {
    return false;
  } finally {
    client?.close();
  }
}
