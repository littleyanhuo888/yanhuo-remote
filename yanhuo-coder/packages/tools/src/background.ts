import { spawn, type ChildProcess, type ChildProcessByStdio } from "node:child_process";
import crypto from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import type { Readable, Writable } from "node:stream";
import { buildCommandSpawnSpec, buildWindowsParentDeathWatcherSpec, filterCommandEnvironment, invalidateProcessRowCache, mergeRememberedProcessRows, shellInvocation, snapshotProcessRows, stopProcessTree, type CommandResourceLimits, type CommandShell, type ProcessRow } from "./command";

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
  processTreeCleanupVerified?: boolean;
  processTreeSurvivingPids?: number[];
  processTreeCleanupErrors?: string[];
}

interface StartBackgroundTaskInput {
  command: string;
  cwd: string;
  shell?: CommandShell;
  timeoutMs?: number;
  maxOutputChars?: number;
  sessionId?: string;
  label?: string;
  resourceLimits?: CommandResourceLimits;
  filterSensitiveEnv?: boolean;
  sensitiveEnvAllowlist?: string[];
  allowLegacyProcessExecution?: boolean;
  windowsParentDeathWatcher?: boolean;
}

class CappedOutput {
  private head = "";
  private tail = "";
  private totalChars = 0;
  private readonly headChars: number;
  private readonly tailChars: number;
  truncated = false;

  constructor(private readonly maxChars: number) {
    this.headChars = Math.max(512, Math.floor(maxChars * 0.55));
    this.tailChars = Math.max(512, maxChars - this.headChars);
  }

  append(text: string): void {
    if (!text) return;
    this.totalChars += text.length;
    let offset = 0;
    const remainingHead = this.headChars - this.head.length;
    if (remainingHead > 0) {
      const headTake = Math.min(remainingHead, text.length);
      this.head += text.slice(0, headTake);
      offset = headTake;
    }
    if (offset < text.length) {
      this.tail = `${this.tail}${text.slice(offset)}`.slice(-this.tailChars);
    }
    // Until total output exceeds the exact head+tail budget, those two windows
    // are adjacent rather than overlapping. Once it does exceed the budget the
    // middle marker is honest and no bytes are duplicated in the snapshot.
    if (this.totalChars > this.maxChars) this.truncated = true;
  }

  text(): string {
    if (!this.truncated) return `${this.head}${this.tail}`;
    return `${this.head}\n… [middle output omitted] …\n${this.tail}`;
  }
}

interface InternalTask {
  snapshot: BackgroundTaskSnapshot;
  child?: ChildProcessByStdio<Writable | null, Readable, Readable>;
  parentDeathWatcher?: ChildProcess;
  rememberedRows?: ProcessRow[] | null;
  snapshotTimer?: NodeJS.Timeout;
  snapshotInFlight?: boolean;
  treeStopPromise?: Promise<Awaited<ReturnType<typeof stopProcessTree>>>;
  stdout: CappedOutput;
  stderr: CappedOutput;
  closePromise: Promise<void>;
  timer?: NodeJS.Timeout;
  stopReason?: string;
  forceFinishSoon?: () => void;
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

const CLEANUP_PENDING_NOTE = "process tree cleanup verification was still in progress when stop returned";

function recordProcessTreeReport(snapshot: BackgroundTaskSnapshot, report: Awaited<ReturnType<typeof stopProcessTree>>): void {
  snapshot.processTreeCleanupVerified = report.verified;
  if (report.survivingPids.length) snapshot.processTreeSurvivingPids = report.survivingPids;
  else delete snapshot.processTreeSurvivingPids;
  const withoutPendingNote = (snapshot.processTreeCleanupErrors ?? []).filter((error) => error !== CLEANUP_PENDING_NOTE);
  const errors = [...withoutPendingNote, ...report.errors];
  if (errors.length) snapshot.processTreeCleanupErrors = errors;
  else delete snapshot.processTreeCleanupErrors;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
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

    const spawnSpec = buildCommandSpawnSpec(invocation, {
      ...(input.resourceLimits ? { resourceLimits: input.resourceLimits } : {}),
      ...(input.allowLegacyProcessExecution !== undefined ? { allowLegacyProcessExecution: input.allowLegacyProcessExecution } : {}),
    });
    const commandEnvironment = filterCommandEnvironment(process.env, {}, {
      ...(input.filterSensitiveEnv !== undefined ? { filterSensitive: input.filterSensitiveEnv } : {}),
      ...(input.sensitiveEnvAllowlist ? { allowlist: input.sensitiveEnvAllowlist } : {}),
    });
    let child: ChildProcessByStdio<Writable | null, Readable, Readable>;
    let spawnedChildForCleanup: ChildProcessByStdio<Writable | null, Readable, Readable> | undefined;
    try {
      if (spawnSpec.sandboxError) throw new Error(spawnSpec.sandboxError);
      child = spawn(spawnSpec.executable, spawnSpec.args, {
        cwd: input.cwd,
        env: commandEnvironment.env,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: [spawnSpec.requiresStdinSentinel ? "pipe" : "ignore", "pipe", "pipe"],
      }) as ChildProcessByStdio<Writable | null, Readable, Readable>;
      spawnedChildForCleanup = child;
      if (spawnSpec.requiresStdinSentinel && child.stdin) {
        child.stdin.on("error", () => undefined);
        child.stdin.write("go\n");
      }
    } catch (error) {
      if (spawnedChildForCleanup?.pid) {
        try { spawnedChildForCleanup.stdin?.destroy(); } catch {}
        void stopProcessTree(spawnedChildForCleanup.pid).catch(() => undefined);
      }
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
      rememberedRows: null,
    };
    const captureTreeSnapshot = () => {
      if (internal.snapshotInFlight) return;
      internal.snapshotInFlight = true;
      void snapshotProcessRows().then((rows) => {
        if (rows) internal.rememberedRows = mergeRememberedProcessRows(internal.rememberedRows ?? null, rows);
      }).catch(() => undefined).finally(() => {
        internal.snapshotInFlight = false;
      });
    };
    captureTreeSnapshot();
    internal.snapshotTimer = setInterval(captureTreeSnapshot, 200);
    internal.snapshotTimer.unref?.();
    if (process.platform === "win32" && input.windowsParentDeathWatcher === true && typeof child.pid === "number") {
      const watcherSpec = buildWindowsParentDeathWatcherSpec(child.pid, process.pid);
      try {
        internal.parentDeathWatcher = spawn(watcherSpec.executable, watcherSpec.args, {
          env: commandEnvironment.env,
          windowsHide: true,
          stdio: "ignore",
        });
        internal.parentDeathWatcher.unref();
        internal.parentDeathWatcher.once("error", (error) => {
          snapshot.spawnError = `Windows parent-death watcher failed to start: ${error.message}`;
          void stopProcessTree(child.pid);
        });
      } catch (error) {
        snapshot.spawnError = `Windows parent-death watcher failed to start: ${taskError(error)}`;
        void stopProcessTree(child.pid);
      }
    }
    const startedMs = Date.now();
    let settled = false;
    let exitFallbackTimer: NodeJS.Timeout | undefined;
    let stdioDestroyTimer: NodeJS.Timeout | undefined;
    let forceSettleTimer: NodeJS.Timeout | undefined;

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
        if (internal.snapshotTimer) clearInterval(internal.snapshotTimer);
        if (exitFallbackTimer) clearTimeout(exitFallbackTimer);
        if (stdioDestroyTimer) clearTimeout(stdioDestroyTimer);
        if (forceSettleTimer) clearTimeout(forceSettleTimer);
        child.stdin?.destroy();
        if (internal.parentDeathWatcher) {
          try { internal.parentDeathWatcher.kill(); } catch {}
        }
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
        const finishAfterCleanup = (report?: Awaited<ReturnType<typeof stopProcessTree>>) => {
          if (report) recordProcessTreeReport(snapshot, report);
          this.refresh(internal);
          this.prune(sessionId);
          resolve();
        };
        if (child.pid) {
          const cleanup = internal.treeStopPromise ?? Promise.resolve().then(async () => {
            invalidateProcessRowCache();
            const rows = await snapshotProcessRows().catch(() => null);
            if (rows) internal.rememberedRows = mergeRememberedProcessRows(internal.rememberedRows ?? null, rows);
            return stopProcessTree(child.pid, internal.rememberedRows ?? null);
          });
          internal.treeStopPromise = cleanup;
          void cleanup.then(
            (report) => finishAfterCleanup(report),
            (error) => {
              snapshot.processTreeCleanupErrors = [taskError(error)];
              finishAfterCleanup();
            },
          );
        } else {
          finishAfterCleanup();
        }
      };

      internal.forceFinishSoon = () => {
        if (forceSettleTimer || settled) return;
        forceSettleTimer = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          // Even an unkillable/unreapable leader must not leave the public
          // background-task state stuck in "stopping" forever. Null exit state
          // plus cleanup metadata truthfully reflects the uncertainty.
          finish(null);
        }, 1500);
        forceSettleTimer.unref?.();
      };

      internal.timer = setTimeout(() => {
        snapshot.timedOut = true;
        snapshot.status = "stopping";
        child.stdin?.destroy();
        internal.treeStopPromise ??= stopProcessTree(child.pid, internal.rememberedRows ?? null);
        void internal.treeStopPromise.then(
          (report) => recordProcessTreeReport(snapshot, report),
          (error) => { snapshot.processTreeCleanupErrors = [taskError(error)]; },
        );
        this.destroyPipesSoon(internal);
        internal.forceFinishSoon?.();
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
        task.child.stdin?.destroy();
        let cleanupFinished = false;
        task.treeStopPromise ??= stopProcessTree(task.child.pid, task.rememberedRows ?? null);
        const stopPromise = task.treeStopPromise;
        const cleanupObserver = stopPromise.then(
          (report) => {
            cleanupFinished = true;
            recordProcessTreeReport(task.snapshot, report);
          },
          (error) => {
            cleanupFinished = true;
            task.snapshot.processTreeCleanupErrors = [taskError(error)];
          },
        );
        void cleanupObserver;
        this.destroyPipesSoon(task);
        task.forceFinishSoon?.();
        // The caller-visible timeout must bound tree enumeration as well as the
        // child close wait. Give cleanup most of the deadline (normally enough
        // for the two WMI snapshots), but return truthfully with a pending note
        // rather than hanging stop() behind a slow or broken OS enumerator.
        const cleanupWaitMs = Math.max(250, timeoutMs - 2000);
        await Promise.race([cleanupObserver, delay(cleanupWaitMs)]);
        if (!cleanupFinished) {
          const errors = task.snapshot.processTreeCleanupErrors ?? [];
          if (!errors.includes(CLEANUP_PENDING_NOTE)) {
            task.snapshot.processTreeCleanupErrors = [...errors, CLEANUP_PENDING_NOTE];
          }
        }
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
