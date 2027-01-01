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

function normalizeWindowsCreationDate(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const powershellDate = trimmed.match(/^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/?$/);
  return powershellDate?.[1] ?? trimmed;
}

function parseWindowsProcessStartKey(jsonText: string): string | null {
  try {
    const parsed = JSON.parse(jsonText) as unknown;
    const row = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!row || typeof row !== "object") return null;
    const record = row as Record<string, unknown>;
    return normalizeWindowsCreationDate(record.CreationDate ?? record.StartTime);
  } catch {
    return null;
  }
}

async function queryWindowsProcessStartKey(pid: number): Promise<string | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const script = `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { $p | Select-Object -Property Id,StartTime | ConvertTo-Json -Compress }`;
  return new Promise((resolve) => {
    let query: ChildProcess;
    try {
      query = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
    } catch {
      resolve(null);
      return;
    }
    let stdout = "";
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try {
        query.kill("SIGKILL");
      } catch {}
      finish(null);
    }, 1200);
    timer.unref();
    query.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < 64 * 1024) stdout += chunk.toString("utf8");
    });
    query.once("error", () => finish(null));
    query.once("close", () => finish(parseWindowsProcessStartKey(stdout.trim())));
  });
}

const WINDOWS_START_TIME_TOLERANCE_MS = 2000;
const WINDOWS_START_TIME_FUTURE_SKEW_MS = 100;
const windowsChildSpawnedAtMs = new WeakMap<ChildProcess, number>();

/**
 * Directional comparison of an OS-reported process start key with the parent-
 * side spawn timestamp. Creation normally precedes the point at which spawn()
 * returned by milliseconds, so a replacement process started long after the
 * original child (or an implausibly future timestamp) is rejected. Exported
 * for deterministic PID-reuse policy tests; production callers should use
 * closeChildProcess rather than reimplementing this check.
 */
export function windowsStartKeyMatchesSpawnTimestamp(spawnedAtMs: number, currentStartKey: string | null): boolean {
  const currentStartMs = currentStartKey ? Number(currentStartKey) : Number.NaN;
  return (
    Number.isFinite(spawnedAtMs) &&
    Number.isFinite(currentStartMs) &&
    currentStartMs <= spawnedAtMs + WINDOWS_START_TIME_FUTURE_SKEW_MS &&
    spawnedAtMs - currentStartMs <= WINDOWS_START_TIME_TOLERANCE_MS
  );
}

/**
 * Record the parent-side spawn timestamp for later Windows identity validation.
 * A close-time-only creation query would be circular after PID recycling: it
 * would describe the unrelated replacement process. The timestamp is cheap to
 * capture synchronously at spawn time; close compares the OS-reported start
 * time against it with a small tolerance for process creation/clock granularity.
 */
export function trackChildProcessIdentity(child: ChildProcess): void {
  if (process.platform !== "win32" || typeof child.pid !== "number") return;
  windowsChildSpawnedAtMs.set(child, Date.now());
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
    if (typeof child.pid === "number") {
      // The root PID was only a number in a snapshot once the child may have
      // exited. Revalidate its creation token immediately before taskkill so a
      // recycled PID owned by an unrelated process is never tree-killed. The
      // small validation→taskkill race cannot be removed completely from
      // portable Node/Bun; if identity evidence is unavailable or mismatched,
      // fall back to the runtime's child-handle kill (root only) rather than
      // directing a numeric-PID tree kill at the wrong process.
      const spawnedAtMs = windowsChildSpawnedAtMs.get(child);
      const currentStartKey = spawnedAtMs !== undefined ? await queryWindowsProcessStartKey(child.pid) : null;
      if (spawnedAtMs !== undefined && windowsStartKeyMatchesSpawnTimestamp(spawnedAtMs, currentStartKey)) {
        await runWindowsTaskkill(child.pid);
      } else {
        try {
          child.kill();
        } catch {}
      }
    } else {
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
