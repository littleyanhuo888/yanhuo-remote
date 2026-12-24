import { spawn, type ChildProcessByStdio } from "node:child_process";
import crypto from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import type { Readable } from "node:stream";
import { shellInvocation, stopProcessTree, type CommandShell } from "./command";

export type BackgroundTaskStatus = "running" | "stopping" | "completed" | "failed" | "timed_out" | "cancelled" | "spawn_failed";

export interface BackgroundTaskSnapshot {
  id: string;
  sessionId: string;
  cwd: string;
  command: string;
  shell: string;
  label?: string;
  pid?: number;
  status: BackgroundTaskStatus;
  startedAt: string;
  endedAt?: string;
  exitCode?: number | null;
  signal?: string | null;
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  spawnError?: string;
}

interface StartBackgroundTaskInput {
  command: string;
  cwd: string;
  shell?: CommandShell;
  timeoutMs?: number;
  maxOutputChars?: number;
  sessionId?: string;
  label?: string;
}

class CappedOutput {
  private head = "";
  private tail = "";
  private readonly headChars: number;
  private readonly tailChars: number;
  truncated = false;

  constructor(maxChars: number) {
    this.headChars = Math.max(512, Math.floor(maxChars * 0.55));
    this.tailChars = Math.max(512, maxChars - this.headChars);
  }

  append(text: string): void {
    if (!text) return;
    const remainingHead = this.headChars - this.head.length;
    if (remainingHead > 0) this.head += text.slice(0, remainingHead);
    this.tail = `${this.tail}${text}`.slice(-this.tailChars);
    if (this.head.length >= this.headChars || text.length > remainingHead) this.truncated = true;
  }

  text(): string {
    if (!this.truncated) return this.tail;
    return `${this.head}\n… [middle output omitted] …\n${this.tail}`;
  }
}

interface InternalTask {
  snapshot: BackgroundTaskSnapshot;
  child?: ChildProcessByStdio<null, Readable, Readable>;
  stdout: CappedOutput;
  stderr: CappedOutput;
  closePromise: Promise<void>;
  timer?: NodeJS.Timeout;
  stopReason?: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function clampInteger(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function taskError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class BackgroundTaskManager {
  private readonly tasks = new Map<string, InternalTask>();

  start(input: StartBackgroundTaskInput): BackgroundTaskSnapshot {
    const sessionId = input.sessionId?.trim() || "sessionless";
    const runningForSession = [...this.tasks.values()].filter((task) => task.snapshot.sessionId === sessionId && ["running", "stopping"].includes(task.snapshot.status));
    if (runningForSession.length >= 16) throw new Error(`too many running background tasks for this session (${runningForSession.length}); stop one before starting another`);
    const timeoutMs = clampInteger(input.timeoutMs, 1, 10 * 60_000, 10 * 60_000);
    const maxOutputChars = clampInteger(input.maxOutputChars, 2048, 512 * 1024, 96 * 1024);
    const shell = input.shell ?? "auto";
    const invocation = shellInvocation(input.command, shell);
    const id = `bg-${crypto.randomBytes(6).toString("hex")}`;
    const stdout = new CappedOutput(maxOutputChars);
    const stderr = new CappedOutput(maxOutputChars);
    const snapshot: BackgroundTaskSnapshot = {
      id,
      sessionId,
      cwd: input.cwd,
      command: input.command,
      shell: invocation.display,
      ...(input.label?.trim() ? { label: input.label.trim().slice(0, 120) } : {}),
      status: "running",
      startedAt: nowIso(),
      timedOut: false,
      cancelled: false,
      durationMs: 0,
      stdout: "",
      stderr: "",
      stdoutTruncated: false,
      stderrTruncated: false,
    };

    let child: ChildProcessByStdio<null, Readable, Readable>;
    try {
      child = spawn(invocation.executable, invocation.args, {
        cwd: input.cwd,
        env: process.env,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      }) as ChildProcessByStdio<null, Readable, Readable>;
    } catch (error) {
      snapshot.status = "spawn_failed";
      snapshot.spawnError = taskError(error);
      snapshot.endedAt = nowIso();
      snapshot.durationMs = Date.now() - Date.parse(snapshot.startedAt);
      const failed: InternalTask = { snapshot, stdout, stderr, closePromise: Promise.resolve() };
      this.tasks.set(id, failed);
      this.prune(sessionId);
      return this.refresh(failed);
    }

    if (typeof child.pid === "number") snapshot.pid = child.pid;
    const internal: InternalTask = {
      snapshot,
      child,
      stdout,
      stderr,
      closePromise: Promise.resolve(),
    };
    const startedMs = Date.now();
    let settled = false;
    let exitFallbackTimer: NodeJS.Timeout | undefined;
    let stdioDestroyTimer: NodeJS.Timeout | undefined;

    const attach = (stream: Readable, output: CappedOutput): (() => void) => {
      const decoder = new StringDecoder("utf8");
      stream.on("data", (chunk: Buffer) => output.append(decoder.write(chunk)));
      return () => output.append(decoder.end());
    };
    const flushStdout = attach(child.stdout, stdout);
    const flushStderr = attach(child.stderr, stderr);

    internal.closePromise = new Promise<void>((resolve) => {
      const finish = (exitCode: number | null, signal: string | null = null) => {
        if (settled) return;
        settled = true;
        if (internal.timer) clearTimeout(internal.timer);
        if (exitFallbackTimer) clearTimeout(exitFallbackTimer);
        if (stdioDestroyTimer) clearTimeout(stdioDestroyTimer);
        flushStdout();
        flushStderr();
        snapshot.exitCode = exitCode;
        snapshot.signal = signal;
        snapshot.endedAt = nowIso();
        snapshot.durationMs = Date.now() - startedMs;
        if (snapshot.status === "running" || snapshot.status === "stopping") {
          if (snapshot.timedOut) snapshot.status = "timed_out";
          else if (snapshot.cancelled) snapshot.status = "cancelled";
          else if (exitCode === 0) snapshot.status = "completed";
          else snapshot.status = "failed";
        }
        this.refresh(internal);
        this.prune(sessionId);
        resolve();
      };

      internal.timer = setTimeout(() => {
        snapshot.timedOut = true;
        snapshot.status = "stopping";
        void stopProcessTree(child.pid);
        this.destroyPipesSoon(internal);
      }, timeoutMs);
      if (internal.timer.unref) internal.timer.unref();

      child.once("error", (error) => {
        snapshot.spawnError = error.message;
        snapshot.status = "spawn_failed";
        finish(null);
      });
      child.once("exit", (code, signal) => {
        exitFallbackTimer = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          finish(code, signal);
        }, 300);
        if (exitFallbackTimer.unref) exitFallbackTimer.unref();
      });
      child.once("close", (code, signal) => finish(code, signal));
    });
    internal.closePromise.catch(() => undefined);

    this.tasks.set(id, internal);
    return this.refresh(internal);
  }

  list(sessionId?: string): BackgroundTaskSnapshot[] {
    const owner = sessionId?.trim() || "sessionless";
    return [...this.tasks.values()]
      .filter((task) => task.snapshot.sessionId === owner)
      .sort((a, b) => a.snapshot.startedAt.localeCompare(b.snapshot.startedAt))
      .map((task) => this.refresh(task));
  }

  read(id: string, sessionId?: string): BackgroundTaskSnapshot {
    return this.refresh(this.owned(id, sessionId));
  }

  async stop(id: string, sessionId?: string, timeoutMs = 5000): Promise<BackgroundTaskSnapshot> {
    const task = this.owned(id, sessionId);
    if (["running", "stopping"].includes(task.snapshot.status)) {
      task.snapshot.cancelled = true;
      task.snapshot.status = "stopping";
      task.stopReason = "stopped by user or agent";
      if (task.child) {
        await stopProcessTree(task.child.pid);
        this.destroyPipesSoon(task);
      }
      let fallbackTimer: NodeJS.Timeout | undefined;
      const fallback = new Promise<void>((resolve) => {
        fallbackTimer = setTimeout(resolve, timeoutMs);
        fallbackTimer.unref?.();
      });
      try {
        await Promise.race([task.closePromise, fallback]);
      } finally {
        if (fallbackTimer) clearTimeout(fallbackTimer);
      }
    }
    return this.refresh(task);
  }

  async closeSession(sessionId: string): Promise<void> {
    const running = this.list(sessionId).filter((task) => ["running", "stopping"].includes(task.status));
    await Promise.all(running.map((task) => this.stop(task.id, sessionId).catch(() => undefined)));
  }

  async closeAll(): Promise<void> {
    const owners = new Set([...this.tasks.values()].map((task) => task.snapshot.sessionId));
    await Promise.all([...owners].map((owner) => this.closeSession(owner)));
  }

  private owned(id: string, sessionId?: string): InternalTask {
    const task = this.tasks.get(id);
    if (!task) throw new Error(`unknown background task: ${id}`);
    const owner = sessionId?.trim() || "sessionless";
    if (task.snapshot.sessionId !== owner) throw new Error(`background task ${id} belongs to a different session`);
    return task;
  }

  private refresh(task: InternalTask): BackgroundTaskSnapshot {
    task.snapshot.stdout = task.stdout.text();
    task.snapshot.stderr = task.stderr.text();
    task.snapshot.stdoutTruncated = task.stdout.truncated;
    task.snapshot.stderrTruncated = task.stderr.truncated;
    if (!task.snapshot.endedAt) task.snapshot.durationMs = Date.now() - Date.parse(task.snapshot.startedAt);
    return { ...task.snapshot };
  }

  private destroyPipesSoon(task: InternalTask): void {
    if (!task.child) return;
    const child = task.child;
    setTimeout(() => {
      child.stdout.destroy();
      child.stderr.destroy();
    }, 500).unref();
  }

  private prune(sessionId: string): void {
    const rows = [...this.tasks.values()].filter((task) => task.snapshot.sessionId === sessionId);
    const finished = rows
      .filter((task) => !["running", "stopping"].includes(task.snapshot.status))
      .sort((a, b) => (a.snapshot.endedAt ?? "").localeCompare(b.snapshot.endedAt ?? ""));
    while (finished.length > 80) {
      const oldest = finished.shift();
      if (!oldest) break;
      this.tasks.delete(oldest.snapshot.id);
    }
  }
}

export const backgroundTaskManager = new BackgroundTaskManager();
