import { spawn, type ChildProcessByStdio } from "node:child_process";
import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";
import type { Readable, Writable } from "node:stream";

export type CommandShell = "auto" | "powershell" | "cmd" | "sh";

export interface ExecuteCommandOptions {
  command: string;
  cwd: string;
  signal: AbortSignal;
  shell?: CommandShell;
  timeoutMs?: number;
  maxOutputChars?: number;
  onProgress?: (text: string) => void;
  env?: Record<string, string>;
  superviseParentDeath?: boolean;
}

export const POSIX_PARENT_DEATH_SUPERVISOR = [
  "pgid=$$",
  "exec 3<&0",
  "IFS= read -r _ <&3 || exit 143",
  "(",
  "  IFS= read -r _ <&3 || true",
  '  kill -KILL -"$pgid" 2>/dev/null || true',
  ") >/dev/null 2>&1 &",
  "watcher=$!",
  "exec 3<&-",
  '"$@" </dev/null',
  "rc=$?",
  'kill -KILL "$watcher" 2>/dev/null || true',
  'wait "$watcher" 2>/dev/null || true',
  'exit "$rc"',
].join("\n");

export function buildCommandSpawnSpec(
  invocation: { executable: string; args: string[]; display: string },
  options: { platform?: NodeJS.Platform | undefined; superviseParentDeath?: boolean | undefined; hasPosixSh?: boolean | undefined } = {},
): { executable: string; args: string[]; supervised: boolean } {
  const platform = options.platform ?? process.platform;
  const shouldSupervise =
    platform !== "win32" &&
    options.superviseParentDeath !== false &&
    (options.hasPosixSh ?? fs.existsSync("/bin/sh"));
  if (!shouldSupervise) {
    return { executable: invocation.executable, args: invocation.args, supervised: false };
  }
  return {
    executable: "/bin/sh",
    args: ["-c", POSIX_PARENT_DEATH_SUPERVISOR, "yanhuo-cmd-supervisor", invocation.executable, ...invocation.args],
    supervised: true,
  };
}

export interface CommandExecutionOutcome {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  cancelled: boolean;
  spawnError?: string;
  durationMs: number;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  stdoutOmittedChars: number;
  stderrOmittedChars: number;
  shell: string;
}

class CappedText {
  private value = "";
  omittedChars = 0;

  constructor(private readonly maxChars: number) {}

  append(text: string): void {
    if (!text) return;
    const remaining = this.maxChars - this.value.length;
    if (remaining > 0) {
      this.value += text.slice(0, remaining);
      if (text.length > remaining) this.omittedChars += text.length - remaining;
    } else {
      this.omittedChars += text.length;
    }
  }

  text(): string {
    return this.value;
  }

  get truncated(): boolean {
    return this.omittedChars > 0;
  }
}

function clampInteger(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

export function shellInvocation(command: string, shell: CommandShell): { executable: string; args: string[]; display: string } {
  const platform = process.platform;
  const effective = shell === "auto" ? (platform === "win32" ? "powershell" : "sh") : shell;
  if (effective === "powershell") {
    const executable = platform === "win32" ? "powershell.exe" : "pwsh";
    const utf8Prefix = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8";
    return {
      executable,
      args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `${utf8Prefix}; ${command}`],
      display: `${executable} -NoProfile -ExecutionPolicy Bypass -Command`,
    };
  }
  if (effective === "cmd") {
    if (platform !== "win32") throw new Error("shell 'cmd' is only supported on Windows");
    return {
      executable: process.env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", command],
      display: "cmd.exe /d /s /c",
    };
  }
  return {
    executable: platform === "win32" ? "sh" : "/bin/sh",
    args: ["-c", command],
    display: `${platform === "win32" ? "sh" : "/bin/sh"} -c`,
  };
}

export async function stopProcessTree(pid: number | undefined): Promise<void> {
  if (!pid || !Number.isSafeInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      const killer = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], {
        windowsHide: true,
        stdio: "ignore",
      });
      const finish = () => resolve();
      killer.once("exit", finish);
      killer.once("error", finish);
      setTimeout(finish, 1500).unref();
    });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The process may already have exited.
    }
  }
}

function safeProgress(callback: ((text: string) => void) | undefined, text: string): void {
  if (!callback || !text) return;
  try {
    callback(text);
  } catch {
    // Progress reporting must not change command behavior.
  }
}

function attachCappedStream(
  stream: NodeJS.ReadableStream,
  output: CappedText,
  onProgress: ((text: string) => void) | undefined,
): () => void {
  const decoder = new StringDecoder("utf8");
  stream.on("data", (chunk: Buffer) => {
    const text = decoder.write(chunk);
    output.append(text);
    safeProgress(onProgress, text);
  });
  return () => {
    const rest = decoder.end();
    output.append(rest);
    safeProgress(onProgress, rest);
  };
}

export async function executeCommand(options: ExecuteCommandOptions): Promise<CommandExecutionOutcome> {
  const started = Date.now();
  const shell = options.shell ?? "auto";
  const timeoutMs = clampInteger(options.timeoutMs, 1, 10 * 60_000, 120_000);
  const maxOutputChars = clampInteger(options.maxOutputChars, 1024, 512 * 1024, 64 * 1024);
  const stdout = new CappedText(maxOutputChars);
  const stderr = new CappedText(maxOutputChars);
  let invocation: { executable: string; args: string[]; display: string };
  try {
    invocation = shellInvocation(options.command, shell);
  } catch (error) {
    return {
      stdout: "",
      stderr: "",
      exitCode: null,
      timedOut: false,
      cancelled: false,
      spawnError: error instanceof Error ? error.message : String(error),
      durationMs: Date.now() - started,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutOmittedChars: 0,
      stderrOmittedChars: 0,
      shell: String(shell),
    };
  }

  if (options.signal.aborted) {
    return {
      stdout: "",
      stderr: "",
      exitCode: null,
      timedOut: false,
      cancelled: true,
      durationMs: Date.now() - started,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutOmittedChars: 0,
      stderrOmittedChars: 0,
      shell: invocation.display,
    };
  }

  const spawnSpec = buildCommandSpawnSpec(invocation, { superviseParentDeath: options.superviseParentDeath });

  return new Promise<CommandExecutionOutcome>((resolve) => {
    let child: ChildProcessByStdio<Writable | null, Readable, Readable>;
    try {
      child = spawn(spawnSpec.executable, spawnSpec.args, {
        cwd: options.cwd,
        env: { ...process.env, ...(options.env ?? {}) },
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: [spawnSpec.supervised ? "pipe" : "ignore", "pipe", "pipe"],
      }) as ChildProcessByStdio<Writable | null, Readable, Readable>;
      if (spawnSpec.supervised && child.stdin) {
        child.stdin.on("error", () => {
          // Sentinel pipe may already be closed if the supervisor exited early.
        });
        child.stdin.write("go\n");
      }
    } catch (error) {
      resolve({
        stdout: "",
        stderr: "",
        exitCode: null,
        timedOut: false,
        cancelled: false,
        spawnError: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - started,
        stdoutTruncated: false,
        stderrTruncated: false,
        stdoutOmittedChars: 0,
        stderrOmittedChars: 0,
        shell: invocation.display,
      });
      return;
    }

    let timedOut = false;
    let cancelled = false;
    let spawnError: string | undefined;
    let settled = false;
    let stdioDestroyTimer: NodeJS.Timeout | undefined;
    let exitFallbackTimer: NodeJS.Timeout | undefined;
    const progressLimit = maxOutputChars * 2;
    let progressChars = 0;
    let progressOmittedChars = 0;
    const emitProgress = (text: string) => {
      if (!text) return;
      const remaining = progressLimit - progressChars;
      if (remaining > 0) {
        safeProgress(options.onProgress, text.slice(0, remaining));
        progressChars += Math.min(text.length, remaining);
      }
      if (text.length > Math.max(0, remaining)) progressOmittedChars += text.length - Math.max(0, remaining);
    };
    const flushStdout = attachCappedStream(child.stdout, stdout, emitProgress);
    const flushStderr = attachCappedStream(child.stderr, stderr, emitProgress);

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (stdioDestroyTimer) clearTimeout(stdioDestroyTimer);
      if (exitFallbackTimer) clearTimeout(exitFallbackTimer);
      options.signal.removeEventListener("abort", onAbort);
      child.stdin?.destroy();
      flushStdout();
      flushStderr();
      if (progressOmittedChars > 0) safeProgress(options.onProgress, `\n… [progress output truncated, ${progressOmittedChars} chars omitted]\n`);
      resolve({
        stdout: stdout.text(),
        stderr: stderr.text(),
        exitCode,
        timedOut,
        cancelled: cancelled || options.signal.aborted,
        ...(spawnError ? { spawnError } : {}),
        durationMs: Date.now() - started,
        stdoutTruncated: stdout.truncated,
        stderrTruncated: stderr.truncated,
        stdoutOmittedChars: stdout.omittedChars,
        stderrOmittedChars: stderr.omittedChars,
        shell: invocation.display,
      });
    };

    const terminateProcessTree = () => {
      void stopProcessTree(child.pid);
      child.stdin?.destroy();
      if (!stdioDestroyTimer) {
        stdioDestroyTimer = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
        }, 500);
        stdioDestroyTimer.unref();
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminateProcessTree();
    }, timeoutMs);

    const onAbort = () => {
      cancelled = true;
      terminateProcessTree();
    };
    options.signal.addEventListener("abort", onAbort, { once: true });

    child.once("error", (error) => {
      spawnError = error.message;
      finish(null);
    });
    child.once("exit", (code) => {
      exitFallbackTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(code);
      }, 300);
      exitFallbackTimer.unref();
    });
    child.once("close", (code) => finish(code));
  });
}
