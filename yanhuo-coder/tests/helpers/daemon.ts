import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { connectRawDaemonSocket, startYanhuoDaemon, writeDaemonFrame, type YanhuoDaemon, type YanhuoDaemonOptions } from "../../packages/daemon/src/index";
import { NdjsonFrameDecoder, parseDaemonFrame } from "../../packages/daemon/src/frames";
import type { DaemonFrame } from "../../packages/daemon/src/types";

export function writeDaemonTestConfig(home: string, baseUrl: string, overrides: Record<string, unknown> = {}): void {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
    version: 3,
    active: { providerId: "mock", model: "m", reasoningEffort: "medium" },
    providers: [{
      id: "mock",
      name: "Mock Provider",
      protocol: "openai-chat",
      baseUrl,
      apiKey: "test-key",
      models: [{ id: "m", contextWindow: 128000, maxOutputTokens: 4096, supportsReasoning: true, supportsTools: true }],
    }],
    mcpServers: {},
    permissionDefaults: { mode: "default", allow: [], deny: [], ask: [] },
    hooks: [],
    memory: { enabled: false, projectFiles: false },
    trustedProjects: [],
    ui: { theme: "system", showReasoning: true },
    ...overrides,
  }), "utf8");
}

export async function startDaemonForTest(input: {
  home: string;
  cwd: string;
  baseUrl: string;
  configOverrides?: Record<string, unknown>;
  daemonOptions?: Omit<YanhuoDaemonOptions, "homeDir" | "cwd">;
}): Promise<YanhuoDaemon> {
  writeDaemonTestConfig(input.home, input.baseUrl, input.configOverrides ?? {});
  return startYanhuoDaemon({
    homeDir: input.home,
    cwd: input.cwd,
    approvalTimeoutMs: 3000,
    handshakeTimeoutMs: 250,
    drainTimeoutMs: 500,
    startupGraceMs: 1500,
    ...(input.daemonOptions ?? {}),
  });
}

/** Minimal real socket/pipe client used to test malformed and unauthenticated bytes. */
export class RawDaemonConnection {
  private readonly decoder = new NdjsonFrameDecoder();
  private readonly frames: DaemonFrame[] = [];
  private readonly waiters: Array<(frame: DaemonFrame | null) => void> = [];
  readonly closed: Promise<void>;

  private constructor(readonly socket: net.Socket) {
    this.closed = new Promise((resolve) => {
      socket.on("close", () => {
        for (const waiter of this.waiters.splice(0)) waiter(null);
        resolve();
      });
    });
    socket.on("data", (chunk: Buffer) => {
      const decoded = this.decoder.push(chunk);
      if (decoded.oversized) return;
      for (const line of decoded.frames) {
        const parsed = parseDaemonFrame(line);
        if (!parsed.ok) continue;
        const waiter = this.waiters.shift();
        if (waiter) waiter(parsed.frame);
        else this.frames.push(parsed.frame);
      }
    });
  }

  static async connect(endpoint: string, timeoutMs = 1000): Promise<RawDaemonConnection> {
    return new RawDaemonConnection(await connectRawDaemonSocket(endpoint, timeoutMs));
  }

  sendFrame(frame: DaemonFrame): void {
    writeDaemonFrame(this.socket, frame);
  }

  sendText(text: string): void {
    this.socket.write(text);
  }

  sendBytes(bytes: Buffer): void {
    this.socket.write(bytes);
  }

  async nextFrame(timeoutMs = 1500): Promise<DaemonFrame | null> {
    const queued = this.frames.shift();
    if (queued) return queued;
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), timeoutMs);
      timer.unref?.();
      this.waiters.push((frame) => {
        clearTimeout(timer);
        resolve(frame);
      });
    });
  }

  close(): void {
    this.socket.destroy();
  }
}

export async function waitForCondition(predicate: () => boolean | Promise<boolean>, timeoutMs = 5000, intervalMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
