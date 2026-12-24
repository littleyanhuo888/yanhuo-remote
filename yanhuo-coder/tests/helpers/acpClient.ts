import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";

export interface AcpFrame {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

export interface AcpTestClientOptions {
  permissionOption?: string;
  autoApprovePermissions?: boolean;
  manualPermissions?: boolean;
  manualElicitations?: boolean;
  elicitationAnswer?: string;
  stderr?: (line: string) => void;
  onServerRequest?: (frame: AcpFrame) => void;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class AcpTestClient {
  readonly child: ChildProcessWithoutNullStreams;
  readonly updates: Array<{ sessionId?: string; update: Record<string, unknown> }> = [];
  readonly frames: AcpFrame[] = [];
  readonly stderrLines: string[] = [];
  private readonly pending = new Map<string | number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private readonly stdoutNoise: string[] = [];
  private nextId = 1;
  private readonly options: AcpTestClientOptions;
  private closed = false;

  constructor(command: string, args: string[], options: AcpTestClientOptions & { cwd?: string; env?: Record<string, string | undefined> } = {}) {
    this.options = options;
    const baseEnv: Record<string, string | undefined> = { ...process.env };
    delete baseEnv.YANHUO_CODER_PROVIDERS;
    delete baseEnv.YANHUO_CODER_PROVIDERS_PATH;
    delete baseEnv.YANHUO_MODEL_PROXY_PROVIDERS;
    delete baseEnv.YANHUO_MODEL_PROXY_PROVIDERS_PATH;
    this.child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...baseEnv, ...(options.env ?? {}) } as NodeJS.ProcessEnv,
      stdio: ["pipe", "pipe", "pipe"],
    }) as ChildProcessWithoutNullStreams;
    const rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => this.handleLine(line));
    const err = readline.createInterface({ input: this.child.stderr, crlfDelay: Infinity });
    err.on("line", (line) => {
      this.stderrLines.push(line);
      options.stderr?.(line);
    });
    this.child.on("exit", () => {
      this.closed = true;
      for (const [id, pending] of this.pending) {
        this.pending.delete(id);
        clearTimeout(pending.timer);
        pending.reject(new Error("agent process exited"));
      }
    });
  }

  private handleLine(line: string): void {
    let frame: AcpFrame;
    try {
      frame = JSON.parse(line) as AcpFrame;
    } catch {
      this.stdoutNoise.push(line);
      return;
    }
    this.frames.push(frame);
    if (frame.id !== undefined && frame.id !== null && !frame.method && this.pending.has(frame.id)) {
      const pending = this.pending.get(frame.id)!;
      this.pending.delete(frame.id);
      clearTimeout(pending.timer);
      if (frame.error) pending.reject(new Error(frame.error.message ?? "JSON-RPC error"));
      else pending.resolve(frame.result);
      return;
    }
    if (frame.method === "session/update") {
      const params = frame.params as { sessionId?: string; update?: Record<string, unknown> };
      this.updates.push({ ...(params?.sessionId ? { sessionId: params.sessionId } : {}), update: params?.update ?? {} });
      return;
    }
    if (frame.method === "session/request_permission" && frame.id != null) {
      this.options.onServerRequest?.(frame);
      if (this.options.manualPermissions) return;
      const params = frame.params as { options?: Array<{ optionId: string }> };
      const preferred = this.options.permissionOption ?? "allow_once";
      const option = params.options?.find((item) => item.optionId === preferred) ?? params.options?.[0];
      this.respond(frame.id, this.options.autoApprovePermissions === false
        ? { outcome: { outcome: "cancelled" } }
        : { outcome: { outcome: "selected", optionId: option?.optionId ?? "allow_once" } });
      return;
    }
    if (frame.method === "elicitation/create" && frame.id != null) {
      this.options.onServerRequest?.(frame);
      if (this.options.manualElicitations) return;
      this.respond(frame.id, { action: "accept", content: { answer: this.options.elicitationAnswer ?? "test answer" } });
      return;
    }
    if (frame.method && frame.id != null) {
      this.respondError(frame.id, -32601, `test client does not implement ${frame.method}`);
    }
  }

  private send(frame: unknown): void {
    if (this.closed) throw new Error("agent process is closed");
    this.child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  private respond(id: string | number, result: unknown): void {
    this.send({ jsonrpc: "2.0", id, result });
  }

  private respondError(id: string | number, code: number, message: string): void {
    this.send({ jsonrpc: "2.0", id, error: { code, message } });
  }

  request(method: string, params: unknown = {}, timeoutMs = 10000): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.send({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(errorText(error)));
      }
    });
  }

  notify(method: string, params: unknown = {}): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  sendRaw(line: string): void {
    if (this.closed) throw new Error("agent process is closed");
    this.child.stdin.write(`${line}\n`);
  }

  async waitForFrame(predicate: (frame: AcpFrame) => boolean, timeoutMs = 10000): Promise<AcpFrame> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = this.frames.find(predicate);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("timed out waiting for JSON-RPC frame");
  }

  respondResult(id: string | number, result: unknown): void {
    this.respond(id, result);
  }

  approvePermission(id: string | number, optionId = "allow_once"): void {
    this.respond(id, { outcome: { outcome: "selected", optionId } });
  }

  updatesOfKind(kind: string): Array<Record<string, unknown>> {
    return this.updates.map((row) => row.update).filter((update) => update.sessionUpdate === kind);
  }

  async waitForUpdate(kind: string, predicate: (update: Record<string, unknown>) => boolean = () => true, timeoutMs = 10000): Promise<Record<string, unknown>> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = this.updatesOfKind(kind).find(predicate);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`timed out waiting for session update ${kind}`);
  }

  async waitForIdle(predicate: (update: Record<string, unknown>) => boolean = () => true, timeoutMs = 10000): Promise<Record<string, unknown>> {
    return this.waitForUpdate("state_update", (update) => update.state === "idle" && predicate(update), timeoutMs);
  }

  async waitForUpdateCount(kind: string, count: number, predicate: (update: Record<string, unknown>) => boolean = () => true, timeoutMs = 10000): Promise<Array<Record<string, unknown>>> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const matches = this.updatesOfKind(kind).filter(predicate);
      if (matches.length >= count) return matches;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`timed out waiting for ${count} session updates of kind ${kind}`);
  }

  frameIndexOf(predicate: (frame: AcpFrame) => boolean): number {
    return this.frames.findIndex(predicate);
  }

  async close(graceMs = 3000): Promise<void> {
    if (this.closed) return;
    this.child.stdin.end();
    const exited = await Promise.race([
      new Promise<boolean>((resolve) => this.child.once("exit", () => resolve(true))),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), graceMs)),
    ]);
    if (!exited && !this.closed) this.child.kill("SIGKILL");
  }

  validateCleanStdout(): void {
    if (this.stdoutNoise.length) throw new Error(`ACP stdout contained non-protocol output: ${this.stdoutNoise.join("\\n")}`);
  }
}
