import { spawn, type ChildProcess } from "node:child_process";

export interface ShellCommandOptions {
  command: string;
  cwd: string;
  env: Record<string, string>;
  input: string;
  timeoutMs: number;
  signal?: AbortSignal;
  shell?: string;
}

export interface ShellCommandResult {
  status: "success" | "failed" | "timeout" | "aborted";
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  error?: string;
}

const OUTPUT_CAP = 64 * 1024;

function appendTail(current: string, chunk: string, maxChars = OUTPUT_CAP): string {
  const combined = current + chunk;
  return combined.length <= maxChars ? combined : combined.slice(combined.length - maxChars);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (hasExited(child)) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(interval);
      child.off("exit", onExit);
      child.off("close", onExit);
      resolve(value);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    const interval = setInterval(() => {
      if (hasExited(child)) finish(true);
    }, 40);
    child.once("exit", onExit);
    child.once("close", onExit);
  });
}

async function runWindowsTaskkill(pid: number): Promise<void> {
  await new Promise<void>((resolve) => {
    let killer: ChildProcess;
    try {
      killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } catch {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      try {
        killer.kill("SIGKILL");
      } catch {}
      resolve();
    }, 2500);
    killer.once("error", () => {
      clearTimeout(timer);
      resolve();
    });
    killer.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export async function terminateChildProcessTree(child: ChildProcess): Promise<void> {
  if (hasExited(child)) return;
  if (process.platform === "win32") {
    if (typeof child.pid === "number") await runWindowsTaskkill(child.pid);
    else {
      try {
        child.kill();
      } catch {}
    }
    await waitForExit(child, 1000);
    return;
  }

  const killGroup = (signal: NodeJS.Signals): boolean => {
    if (typeof child.pid !== "number") return false;
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch {
      try {
        return child.kill(signal);
      } catch {
        return false;
      }
    }
  };

  killGroup("SIGTERM");
  if (await waitForExit(child, 900)) return;
  killGroup("SIGKILL");
  await waitForExit(child, 900);
}

export async function runShellCommand(options: ShellCommandOptions): Promise<ShellCommandResult> {
  const started = Date.now();
  if (options.signal?.aborted) {
    return {
      status: "aborted",
      exitCode: null,
      signal: null,
      stdout: "",
      stderr: "",
      durationMs: 0,
      error: "operation aborted before start",
    };
  }

  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(options.command, [], {
        cwd: options.cwd,
        env: options.env,
        shell: options.shell || true,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
      });
    } catch (error) {
      resolve({
        status: "failed",
        exitCode: null,
        signal: null,
        stdout: "",
        stderr: "",
        durationMs: Date.now() - started,
        error: errorMessage(error),
      });
      return;
    }

    let stdout = "";
    let stderr = "";
    let finished = false;
    let forcedStatus: "timeout" | "aborted" | null = null;
    let spawnError: string | null = null;

    const finish = (result: Omit<ShellCommandResult, "durationMs" | "stdout" | "stderr">) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({
        ...result,
        stdout,
        stderr,
        durationMs: Date.now() - started,
      });
    };

    const terminateAndFinish = (status: "timeout" | "aborted", message: string) => {
      if (finished) return;
      forcedStatus = status;
      void terminateChildProcessTree(child).finally(() => {
        finish({
          status,
          exitCode: child.exitCode,
          signal: child.signalCode,
          error: message,
        });
      });
    };

    const onAbort = () => terminateAndFinish("aborted", "operation aborted");
    const timeout = setTimeout(() => {
      terminateAndFinish("timeout", `hook command timed out after ${options.timeoutMs}ms`);
    }, Math.max(100, options.timeoutMs));

    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout = appendTail(stdout, chunk.toString());
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr = appendTail(stderr, chunk.toString());
    });
    child.once("error", (error) => {
      spawnError = errorMessage(error);
      finish({
        status: forcedStatus ?? "failed",
        exitCode: child.exitCode,
        signal: child.signalCode,
        error: spawnError,
      });
    });
    child.once("close", (code, signal) => {
      finish({
        status: forcedStatus ?? (code === 0 ? "success" : "failed"),
        exitCode: code,
        signal,
        ...(code === 0 || forcedStatus ? {} : { error: `hook command exited with code ${code ?? "unknown"}${signal ? ` signal ${signal}` : ""}` }),
      });
    });

    child.stdin?.on("error", () => undefined);
    try {
      child.stdin?.write(options.input);
      child.stdin?.end();
    } catch {
      if (!spawnError) terminateAndFinish("aborted", "failed to write hook input");
    }
  });
}
