import fs from "node:fs";
import path from "node:path";
import { ensureSecureDirectory, nowIso, randomId, readJsonFile, writeJsonAtomic } from "../../shared/src/index";
import { probeDaemon } from "./client";
import { daemonLockFile } from "./endpoint";
import { DAEMON_PROTOCOL_VERSION } from "./types";

export interface DaemonLockMetadata {
  token: string;
  pid: number;
  createdAt: string;
  heartbeatAt: string;
  instanceId: string;
  protocolVersion: number;
  endpoint: string;
}

export class DaemonAlreadyRunningError extends Error {
  readonly exitCode = 2;
  readonly code = "DAEMON_ALREADY_RUNNING";

  constructor(message = "yanhuo-coder daemon already running") {
    super(message);
    this.name = "DaemonAlreadyRunningError";
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function parseMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function fileAgeMs(file: string): number | null {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return null;
    return Math.max(0, Date.now() - stat.mtimeMs);
  } catch {
    return null;
  }
}

function writeInitialLock(fd: number, metadata: DaemonLockMetadata): void {
  const buffer = Buffer.from(JSON.stringify(metadata), "utf8");
  let written = 0;
  while (written < buffer.length) {
    const chunk = fs.writeSync(fd, buffer, written, buffer.length - written, null);
    if (chunk <= 0) throw new Error("short write creating daemon lock");
    written += chunk;
  }
  fs.fsyncSync(fd);
}

export interface DaemonLockHandle {
  readonly file: string;
  readonly token: string;
  readonly instanceId: string;
  readonly createdAt: string;
  heartbeat(): boolean;
  release(): void;
}

interface AcquireDaemonLockOptions {
  homeDir: string;
  endpoint: string;
  authToken: string;
  staleMs?: number;
  startupGraceMs?: number;
  heartbeatIntervalMs?: number;
  probe?: (endpoint: string, token: string) => Promise<boolean>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Acquire the daemon-wide singleton lock. The lock file is the atomic arbiter;
 * endpoint liveness distinguishes a live daemon from crash residue. A fresh live
 * lock whose endpoint is not yet answering is first treated as a startup race and
 * then respected rather than stolen: writer-lock safety is more important than
 * replacing an unreachable but live daemon.
 */
export async function acquireDaemonLock(options: AcquireDaemonLockOptions): Promise<DaemonLockHandle> {
  const homeDir = path.resolve(options.homeDir);
  ensureSecureDirectory(homeDir);
  const file = daemonLockFile(homeDir);
  const lockToken = randomId("daemon-lock", 12);
  const instanceId = randomId("daemon-instance", 8);
  const createdAt = nowIso();
  const staleMs = Math.max(1000, Math.floor(options.staleMs ?? 15000));
  const startupGraceMs = Math.max(250, Math.floor(options.startupGraceMs ?? 3000));
  const probe = options.probe ?? ((endpoint: string, token: string) => probeDaemon(endpoint, token, 650));
  const waitStarted = Date.now();

  for (;;) {
    try {
      const fd = fs.openSync(file, "wx", 0o600);
      try {
        writeInitialLock(fd, {
          token: lockToken,
          pid: process.pid,
          createdAt,
          heartbeatAt: createdAt,
          instanceId,
          protocolVersion: DAEMON_PROTOCOL_VERSION,
          endpoint: options.endpoint,
        });
      } finally {
        fs.closeSync(fd);
      }
      return createLockHandle(file, lockToken, instanceId, createdAt, options.endpoint, options.heartbeatIntervalMs ?? 1000);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }

    if (await probe(options.endpoint, options.authToken)) {
      throw new DaemonAlreadyRunningError();
    }

    const existing = readJsonFile<Partial<DaemonLockMetadata>>(file);
    if (!existing) {
      const age = fileAgeMs(file);
      if (age !== null && age < 1000 && Date.now() - waitStarted < startupGraceMs) {
        await sleep(75);
        continue;
      }
      fs.rmSync(file, { force: true });
      continue;
    }

    const pid = typeof existing.pid === "number" ? existing.pid : 0;
    const alive = isProcessAlive(pid);
    const heartbeatMs = parseMs(existing.heartbeatAt);
    const heartbeatAge = heartbeatMs === null ? null : Date.now() - heartbeatMs;
    const heartbeatStale = heartbeatAge !== null && heartbeatAge > staleMs;
    const heartbeatFresh = heartbeatAge !== null && !heartbeatStale;

    if (!alive || (heartbeatStale && existing.token !== lockToken)) {
      fs.rmSync(file, { force: true });
      continue;
    }

    if (heartbeatFresh) {
      if (Date.now() - waitStarted < startupGraceMs) {
        await sleep(100);
        continue;
      }
      throw new DaemonAlreadyRunningError("daemon lock is held by a live process but its endpoint did not respond");
    }

    // Legacy/no-heartbeat or internally inconsistent lock: a live pid is respected.
    // A young file may simply belong to a concurrent starter whose metadata write
    // has not become visible yet, so give it the startup window before deciding.
    if (alive) {
      const age = fileAgeMs(file);
      if (age !== null && age < startupGraceMs && Date.now() - waitStarted < startupGraceMs) {
        await sleep(100);
        continue;
      }
      throw new DaemonAlreadyRunningError(`daemon lock is already held by process ${pid}`);
    }

    fs.rmSync(file, { force: true });
  }
}

function createLockHandle(
  file: string,
  token: string,
  instanceId: string,
  createdAt: string,
  endpoint: string,
  heartbeatIntervalMs: number,
): DaemonLockHandle {
  let released = false;
  const metadata = (): DaemonLockMetadata => ({
    token,
    pid: process.pid,
    createdAt,
    heartbeatAt: nowIso(),
    instanceId,
    protocolVersion: DAEMON_PROTOCOL_VERSION,
    endpoint,
  });
  const heartbeat = (): boolean => {
    if (released) return false;
    const existing = readJsonFile<Partial<DaemonLockMetadata>>(file);
    if (existing?.token !== token) return false;
    try {
      writeJsonAtomic(file, metadata(), { mode: 0o600 });
      return true;
    } catch {
      return false;
    }
  };
  const timer = setInterval(heartbeat, Math.max(250, Math.floor(heartbeatIntervalMs)));
  timer.unref?.();
  return {
    file,
    token,
    instanceId,
    createdAt,
    heartbeat,
    release(): void {
      if (released) return;
      released = true;
      clearInterval(timer);
      const existing = readJsonFile<Partial<DaemonLockMetadata>>(file);
      if (existing?.token === token) fs.rmSync(file, { force: true });
    },
  };
}
