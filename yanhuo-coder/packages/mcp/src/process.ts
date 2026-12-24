import { spawn, type ChildProcess } from "node:child_process";

export interface ChildCloseTiming {
  stdinGraceMs?: number;
  termGraceMs?: number;
  killGraceMs?: number;
}

export function childHasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

export function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (childHasExited(child)) return Promise.resolve(true);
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
    const timer = setTimeout(() => finish(false), Math.max(1, timeoutMs));
    const interval = setInterval(() => {
      if (childHasExited(child)) finish(true);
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

function killPosixProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (typeof child.pid !== "number") return;
  try {
    process.kill(-child.pid, signal);
    return;
  } catch {}
  try {
    child.kill(signal);
  } catch {}
}

export async function closeChildProcess(child: ChildProcess, timing: ChildCloseTiming = {}): Promise<void> {
  if (childHasExited(child)) return;
  const stdinGraceMs = Math.max(50, timing.stdinGraceMs ?? 700);
  const termGraceMs = Math.max(50, timing.termGraceMs ?? 900);
  const killGraceMs = Math.max(50, timing.killGraceMs ?? 900);

  try {
    child.stdin?.end();
  } catch {}
  if (await waitForChildExit(child, stdinGraceMs)) return;

  if (process.platform === "win32") {
    if (typeof child.pid === "number") await runWindowsTaskkill(child.pid);
    else {
      try {
        child.kill();
      } catch {}
    }
    await waitForChildExit(child, killGraceMs);
    return;
  }

  killPosixProcessTree(child, "SIGTERM");
  if (await waitForChildExit(child, termGraceMs)) return;
  killPosixProcessTree(child, "SIGKILL");
  await waitForChildExit(child, killGraceMs);
}
