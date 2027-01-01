import { spawn, spawnSync, type ChildProcess, type ChildProcessByStdio } from "node:child_process";
import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";
import type { Readable, Writable } from "node:stream";

export type CommandShell = "auto" | "powershell" | "cmd" | "sh";

export interface CommandResourceLimits {
  /** Maximum open file descriptors (POSIX `ulimit -n`). Minimum supported value: 16. */
  maxFileDescriptors?: number;
  /** Maximum virtual memory in MiB (POSIX `ulimit -v` in KiB). Minimum supported value: 8. */
  maxMemoryMb?: number;
  /** Maximum CPU seconds (POSIX `ulimit -t`). */
  maxCpuSeconds?: number;
}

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
  /** Optional POSIX rlimits. If the platform cannot enforce them, spawning fails closed. */
  resourceLimits?: CommandResourceLimits;
  /** Remove key-sensitive secrets (API keys, tokens, passwords, provider bundles) from the child environment; default true. */
  filterSensitiveEnv?: boolean;
  /** Exact environment key names exempted from sensitive-key filtering. */
  sensitiveEnvAllowlist?: string[];
  /** Explicit escape hatch for platforms without the POSIX isolation shell. */
  allowLegacyProcessExecution?: boolean;
  /**
   * Optional best-effort Windows parent-death watcher. Windows cannot provide
   * true job-object-style containment from pure Node/Bun; this watcher is a
   * fallback only and process-tree cleanup remains the primary mechanism.
   */
  windowsParentDeathWatcher?: boolean;
}

const SENSITIVE_ENV_KEY_PATTERN = /(?:^|[_\-.])(?:api[_\-.]?key|access[_\-.]?key|askpass|auth(?:orization)?|credential(?:s)?|key|pass(?:word|wd|phrase)?|private[_\-.]?key|secret|session[_\-.]?key|token)(?:$|[_\-.])/i;
const SENSITIVE_ENV_SINGLE_WORDS = new Set([
  "askpass",
  "auth",
  "authorization",
  "credential",
  "credentials",
  "key",
  "pass",
  "password",
  "passwd",
  "passphrase",
  "passkey",
  "secret",
  "token",
]);
// CamelCase and concatenated secrets often have no separator before the
// sensitive noun (`accessToken`, `clientSecret`, npm's per-registry
// `_authToken`). Match high-confidence secret nouns at the end of the
// alphanumeric form without banning unrelated words such as MONKEY or
// TOKENIZERS_PARALLELISM. `key` alone is deliberately absent from this suffix
// list; separated/exact KEY words are still covered above.
const SENSITIVE_ENV_COMPOSITE_SUFFIX_PATTERN = /(?:apikey|accesskey|privatekey|sessionkey|secretkey|authkey|token|secret|password|passwd|passphrase|passkey|credentials?|authorization|askpass)$/i;
const SENSITIVE_ENV_EXACT_KEYS = new Set([
  "YANHUO_CODER_PROVIDERS",
  "YANHUO_CODER_PROVIDERS_PATH",
  "YANHUO_MODEL_PROXY_PROVIDERS",
  "YANHUO_MODEL_PROXY_PROVIDERS_PATH",
]);

function environmentKeyWords(key: string): string[] {
  const camelExpanded = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
  return camelExpanded
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
}

export function isSensitiveEnvironmentKey(key: string): boolean {
  if (SENSITIVE_ENV_KEY_PATTERN.test(key) || SENSITIVE_ENV_EXACT_KEYS.has(key.toUpperCase())) return true;
  // Err toward filtering: losing a benign variable is usually recoverable,
  // while forwarding a secret into an arbitrary child process is not. The
  // lexical camel-case pass catches composites in any position; the suffix
  // pass catches their all-uppercase concatenated spellings (ACCESSTOKEN),
  // while still preserving ordinary PATH/HOME-style variables.
  if (environmentKeyWords(key).some((word) => SENSITIVE_ENV_SINGLE_WORDS.has(word))) return true;
  const compact = key.replace(/[^A-Za-z0-9]/g, "");
  return SENSITIVE_ENV_COMPOSITE_SUFFIX_PATTERN.test(compact);
}

export interface FilteredCommandEnvironment {
  env: Record<string, string>;
  filteredKeys: string[];
}

export function filterCommandEnvironment(
  baseEnv: NodeJS.ProcessEnv | Record<string, string | undefined>,
  overrides: Record<string, string> = {},
  options: { filterSensitive?: boolean | undefined; allowlist?: string[] | undefined } = {},
): FilteredCommandEnvironment {
  const filterSensitive = options.filterSensitive !== false;
  const allowlist = new Set((options.allowlist ?? []).map((key) => key.toUpperCase()));
  const filtered = new Set<string>();
  const env: Record<string, string> = {};
  const copy = (source: Record<string, string | undefined>) => {
    for (const [key, value] of Object.entries(source)) {
      if (typeof value !== "string") continue;
      if (filterSensitive && isSensitiveEnvironmentKey(key) && !allowlist.has(key.toUpperCase())) {
        filtered.add(key);
        continue;
      }
      env[key] = value;
    }
  };
  copy(baseEnv);
  copy(overrides);
  return { env, filteredKeys: [...filtered].sort((a, b) => a.localeCompare(b)) };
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

function normalizedResourceLimits(input: CommandResourceLimits | undefined): { limits?: CommandResourceLimits; error?: string } {
  if (!input) return {};
  const limits: CommandResourceLimits = {};
  if (input.maxFileDescriptors !== undefined) {
    if (!Number.isSafeInteger(input.maxFileDescriptors) || input.maxFileDescriptors < 16 || input.maxFileDescriptors > 1_048_576) {
      return { error: "resource limit maxFileDescriptors must be an integer between 16 and 1048576" };
    }
    limits.maxFileDescriptors = input.maxFileDescriptors;
  }
  if (input.maxMemoryMb !== undefined) {
    if (!Number.isSafeInteger(input.maxMemoryMb) || input.maxMemoryMb < 8 || input.maxMemoryMb > 1024 * 1024) {
      return { error: "resource limit maxMemoryMb must be an integer between 8 and 1048576" };
    }
    limits.maxMemoryMb = input.maxMemoryMb;
  }
  if (input.maxCpuSeconds !== undefined) {
    if (!Number.isSafeInteger(input.maxCpuSeconds) || input.maxCpuSeconds < 1 || input.maxCpuSeconds > 24 * 60 * 60) {
      return { error: "resource limit maxCpuSeconds must be an integer between 1 and 86400" };
    }
    limits.maxCpuSeconds = input.maxCpuSeconds;
  }
  return Object.keys(limits).length ? { limits } : {};
}

function posixRlimitSetupLines(limits: CommandResourceLimits | undefined): string[] {
  if (!limits) return [];
  const lines: string[] = [];
  if (limits.maxFileDescriptors !== undefined) {
    lines.push(
      `if ! ulimit -n ${limits.maxFileDescriptors} 2>/dev/null; then echo "sandbox failure: cannot enforce fd rlimit ${limits.maxFileDescriptors}" >&2; exit 126; fi`,
    );
  }
  if (limits.maxMemoryMb !== undefined) {
    const kb = limits.maxMemoryMb * 1024;
    lines.push(
      `if ! ulimit -v ${kb} 2>/dev/null; then echo "sandbox failure: cannot enforce memory rlimit ${limits.maxMemoryMb}MiB" >&2; exit 126; fi`,
    );
  }
  if (limits.maxCpuSeconds !== undefined) {
    lines.push(
      `if ! ulimit -t ${limits.maxCpuSeconds} 2>/dev/null; then echo "sandbox failure: cannot enforce cpu rlimit ${limits.maxCpuSeconds}s" >&2; exit 126; fi`,
    );
  }
  return lines;
}

export function buildPosixParentDeathSupervisor(resourceLimits?: CommandResourceLimits): string {
  const setup = posixRlimitSetupLines(resourceLimits);
  if (!setup.length) return POSIX_PARENT_DEATH_SUPERVISOR;
  const lines = POSIX_PARENT_DEATH_SUPERVISOR.split("\n");
  return [lines[0]!, ...setup, ...lines.slice(1)].join("\n");
}

export function buildPosixRlimitOnlyWrapper(resourceLimits: CommandResourceLimits): string {
  return [...posixRlimitSetupLines(resourceLimits), 'exec "$@" </dev/null'].join("\n");
}

export interface CommandSpawnSpec {
  executable: string;
  args: string[];
  supervised: boolean;
  requiresStdinSentinel?: boolean;
  wrapperKind?: "posix-parent-death" | "posix-rlimits" | "legacy";
  resourceLimits?: CommandResourceLimits;
  sandboxError?: string;
}

export function buildCommandSpawnSpec(
  invocation: { executable: string; args: string[]; display: string },
  options: {
    platform?: NodeJS.Platform | undefined;
    superviseParentDeath?: boolean | undefined;
    hasPosixSh?: boolean | undefined;
    resourceLimits?: CommandResourceLimits | undefined;
    allowLegacyProcessExecution?: boolean | undefined;
  } = {},
): CommandSpawnSpec {
  const platform = options.platform ?? process.platform;
  const normalized = normalizedResourceLimits(options.resourceLimits);
  if (normalized.error) {
    return {
      executable: invocation.executable,
      args: invocation.args,
      supervised: false,
      wrapperKind: "legacy",
      sandboxError: normalized.error,
    };
  }
  const limits = normalized.limits;
  if (platform === "win32") {
    if (limits && options.allowLegacyProcessExecution !== true) {
      return {
        executable: invocation.executable,
        args: invocation.args,
        supervised: false,
        wrapperKind: "legacy",
        resourceLimits: { ...limits },
        sandboxError: "sandbox failure: POSIX resource limits cannot be enforced on Windows; command was not started",
      };
    }
    // An explicit operator-level legacy opt-in may bypass platform isolation,
    // but the spec must not claim that POSIX limits were enforced.
    return { executable: invocation.executable, args: invocation.args, supervised: false, wrapperKind: "legacy" };
  }

  const wantsParentDeath = options.superviseParentDeath !== false;
  const needsWrapper = wantsParentDeath || Boolean(limits);
  const hasPosixSh = options.hasPosixSh ?? fs.existsSync("/bin/sh");
  if (!needsWrapper) {
    return { executable: invocation.executable, args: invocation.args, supervised: false, wrapperKind: "legacy" };
  }
  if (!hasPosixSh) {
    if (options.allowLegacyProcessExecution !== true) {
      return {
        executable: invocation.executable,
        args: invocation.args,
        supervised: false,
        wrapperKind: "legacy",
        ...(limits ? { resourceLimits: { ...limits } } : {}),
        sandboxError: "sandbox failure: /bin/sh is unavailable, so POSIX parent-death/rlimit isolation cannot be enforced; command was not started",
      };
    }
    // Explicit legacy opt-in is the only permitted unwrapped execution path;
    // omit resourceLimits because they were not enforceable.
    return { executable: invocation.executable, args: invocation.args, supervised: false, wrapperKind: "legacy" };
  }

  const script = wantsParentDeath
    ? buildPosixParentDeathSupervisor(limits)
    : buildPosixRlimitOnlyWrapper(limits ?? {});
  return {
    executable: "/bin/sh",
    args: ["-c", script, "yanhuo-cmd-supervisor", invocation.executable, ...invocation.args],
    supervised: true,
    requiresStdinSentinel: wantsParentDeath,
    wrapperKind: wantsParentDeath ? "posix-parent-death" : "posix-rlimits",
    ...(limits ? { resourceLimits: { ...limits } } : {}),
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
  filteredEnvKeys?: string[];
  processIsolation?: string;
  sandboxFailure?: string;
  processTreeCleanupVerified?: boolean;
  processTreeSurvivingPids?: number[];
  processTreeCleanupErrors?: string[];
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

export interface ProcessTreeStopResult {
  rootPid: number;
  verified: boolean;
  enumerationAvailable: boolean;
  usedTaskkill: boolean;
  fallbackUsed: boolean;
  killedPids: number[];
  survivingPids: number[];
  errors: string[];
}

export interface ProcessRow {
  pid: number;
  ppid: number;
  /** OS-reported process creation/start identity, when available. Only equality within one machine is meaningful. */
  startKey?: string;
  /** POSIX process-group id, when available. */
  pgid?: number;
}

interface ProcessCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  error?: string | undefined;
  timedOut: boolean;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runProcessCommand(executable: string, args: string[], timeoutMs: number): Promise<ProcessCommandResult> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(executable, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve({ exitCode: null, stdout: "", stderr: "", error: error instanceof Error ? error.message : String(error), timedOut: false });
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (exitCode: number | null, error?: string, timedOut = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode,
        stdout: stdout.slice(0, 1024 * 1024),
        stderr: stderr.slice(0, 64 * 1024),
        ...(error ? { error } : {}),
        timedOut,
      });
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      finish(null, `${executable} timed out`, true);
    }, timeoutMs);
    timer.unref();
    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < 1024 * 1024) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 64 * 1024) stderr += chunk.toString("utf8");
    });
    child.once("error", (error) => finish(null, error.message));
    child.once("close", (code) => finish(code));
  });
}

function normalizeProcessStartKey(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  // PowerShell's ConvertTo-Json renders DateTime values as /Date(ms)/.
  // Only cross-query equality matters, so the numeric payload is sufficient.
  const powershellDate = trimmed.match(/^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/?$/);
  return powershellDate?.[1] ?? trimmed;
}

function parseWindowsProcessRows(jsonText: string): ProcessRow[] | null {
  try {
    const parsed = JSON.parse(jsonText) as unknown;
    const rows = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" ? [parsed] : [];
    const out: ProcessRow[] = [];
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const record = row as Record<string, unknown>;
      const pid = Number(record.ProcessId ?? record.processId ?? record.pid);
      const ppid = Number(record.ParentProcessId ?? record.parentProcessId ?? record.ppid);
      if (!(Number.isSafeInteger(pid) && pid >= 0 && Number.isSafeInteger(ppid) && ppid >= 0)) continue;
      const startKey = normalizeProcessStartKey(record.CreationDate ?? record.creationDate ?? record.StartTime ?? record.startTime);
      out.push({
        pid,
        ppid,
        ...(startKey ? { startKey } : {}),
      });
    }
    return out.length ? out : null;
  } catch {
    return null;
  }
}

let windowsProcessQueryGeneration = 0;
let windowsProcessQueryCache: { generation: number; at: number; rows: ProcessRow[] | null } | null = null;
let windowsProcessQueryInflight: { generation: number; promise: Promise<ProcessRow[] | null> } | null = null;
const WINDOWS_PROCESS_QUERY_CACHE_MS = 250;

function invalidateWindowsProcessRows(): void {
  windowsProcessQueryGeneration += 1;
  windowsProcessQueryCache = null;
}

async function queryWindowsProcessRows(): Promise<ProcessRow[] | null> {
  const script = "Get-CimInstance Win32_Process | Select-Object -Property ProcessId,ParentProcessId,CreationDate | ConvertTo-Json -Compress";
  const result = await runProcessCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], 2500);
  if (result.error || result.timedOut || result.exitCode !== 0) return null;
  return parseWindowsProcessRows(result.stdout);
}

async function enumerateWindowsProcessRows(options: { fresh?: boolean } = {}): Promise<ProcessRow[] | null> {
  if (options.fresh) invalidateWindowsProcessRows();
  const generation = windowsProcessQueryGeneration;
  if (
    !options.fresh &&
    windowsProcessQueryCache &&
    windowsProcessQueryCache.generation === generation &&
    Date.now() - windowsProcessQueryCache.at < WINDOWS_PROCESS_QUERY_CACHE_MS
  ) {
    return windowsProcessQueryCache.rows;
  }
  if (!options.fresh && windowsProcessQueryInflight && windowsProcessQueryInflight.generation === generation) {
    return windowsProcessQueryInflight.promise;
  }
  const promise = queryWindowsProcessRows().then((rows) => {
    if (generation === windowsProcessQueryGeneration) {
      windowsProcessQueryCache = { generation, at: Date.now(), rows };
    }
    return rows;
  }).finally(() => {
    if (windowsProcessQueryInflight?.promise === promise) windowsProcessQueryInflight = null;
  });
  windowsProcessQueryInflight = { generation, promise };
  return promise;
}

async function snapshotWindowsProcessRowsFresh(): Promise<ProcessRow[] | null> {
  return enumerateWindowsProcessRows({ fresh: true });
}

function liveTreePids(rootPid: number, lineageRows: readonly ProcessRow[], currentRows: readonly ProcessRow[] | null): number[] {
  if (!currentRows) return [];
  const expanded = expandRowsWithCurrentOrphans(rootPid, [...lineageRows], [...currentRows]);
  const tree = descendantsFromRows(rootPid, expanded);
  const live = new Set(currentRows.map((row) => row.pid));
  return [...tree].filter((pid) => pid !== rootPid && live.has(pid)).sort((a, b) => a - b);
}

function treeRowsOnly(rootPid: number, rows: readonly ProcessRow[] | null): ProcessRow[] {
  if (!rows?.length) return [];
  const tree = descendantsFromRows(rootPid, rows);
  tree.add(rootPid);
  return rows.filter((row) => tree.has(row.pid));
}

function adoptOrphansFromSeenParents(
  rootPid: number,
  lineageRows: readonly ProcessRow[],
  currentRows: readonly ProcessRow[] | null,
): ProcessRow[] {
  const byPid = new Map<number, ProcessRow>();
  for (const row of treeRowsOnly(rootPid, lineageRows)) byPid.set(row.pid, row);
  for (const row of lineageRows) {
    if (row.pid === rootPid || row.ppid === rootPid || byPid.has(row.ppid)) byPid.set(row.pid, row);
  }
  for (const row of treeRowsOnly(rootPid, currentRows)) byPid.set(row.pid, row);
  if (!currentRows?.length) return [...byPid.values()];
  const seenParents = new Set<number>([rootPid, ...byPid.keys()]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of currentRows) {
      if (byPid.has(row.pid) || row.pid === process.pid) continue;
      if (seenParents.has(row.ppid)) {
        byPid.set(row.pid, row);
        seenParents.add(row.pid);
        changed = true;
      }
    }
  }
  return [...byPid.values()];
}

function liveAdoptedPids(rootPid: number, lineageRows: readonly ProcessRow[], currentRows: readonly ProcessRow[] | null): number[] {
  if (!currentRows) return [];
  const adopted = adoptOrphansFromSeenParents(rootPid, lineageRows, currentRows);
  const live = new Set(currentRows.map((row) => row.pid));
  return adopted.map((row) => row.pid).filter((pid) => pid !== rootPid && live.has(pid) && pid !== process.pid).sort((a, b) => a - b);
}

function adoptOrphansWithSeenPids(
  rootPid: number,
  lineageRows: readonly ProcessRow[],
  currentRows: readonly ProcessRow[] | null,
  seenPids: ReadonlySet<number>,
  commandStartedAt: number,
): ProcessRow[] {
  const byPid = new Map(adoptOrphansFromSeenParents(rootPid, lineageRows, currentRows).map((row) => [row.pid, row]));
  if (!currentRows?.length) return [...byPid.values()];
  const live = new Set(currentRows.map((row) => row.pid));
  for (const row of currentRows) {
    if (byPid.has(row.pid) || row.pid === process.pid || row.ppid === process.pid) continue;
    const created = Number(row.startKey);
    const recent = Number.isFinite(created) && created >= commandStartedAt - 1500;
    const parentGone = row.ppid > 0 && !live.has(row.ppid);
    if (!recent || !parentGone) continue;
    if (row.ppid === rootPid || seenPids.has(row.ppid) || seenPids.has(row.pid)) {
      byPid.set(row.pid, row);
    }
  }
  return [...byPid.values()];
}

function parsePosixProcessRows(text: string): ProcessRow[] | null {
  const rows: ProcessRow[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const withStart = trimmed.match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
    if (withStart) {
      const pid = Number(withStart[1]);
      const ppid = Number(withStart[2]);
      const pgid = Number(withStart[3]);
      const startKey = withStart[4]?.trim();
      if (Number.isSafeInteger(pid) && Number.isSafeInteger(ppid) && Number.isSafeInteger(pgid) && startKey) {
        rows.push({ pid, ppid, pgid, startKey });
        continue;
      }
    }
    const withGroup = trimmed.match(/^(\d+)\s+(\d+)\s+(\d+)$/);
    if (withGroup) {
      const pid = Number(withGroup[1]);
      const ppid = Number(withGroup[2]);
      const pgid = Number(withGroup[3]);
      if (Number.isSafeInteger(pid) && Number.isSafeInteger(ppid) && Number.isSafeInteger(pgid)) {
        rows.push({ pid, ppid, pgid });
        continue;
      }
    }
    const pair = trimmed.match(/^(\d+)\s+(\d+)$/);
    if (pair) rows.push({ pid: Number(pair[1]), ppid: Number(pair[2]) });
  }
  return rows.length ? rows : null;
}

async function enumeratePosixProcessRows(): Promise<ProcessRow[] | null> {
  for (const args of [
    ["-axo", "pid=,ppid=,pgid=,lstart="],
    ["-eo", "pid=,ppid=,pgid=,lstart="],
    ["-axo", "pid=,ppid=,pgid="],
    ["-eo", "pid=,ppid=,pgid="],
    ["-axo", "pid=,ppid="],
    ["-eo", "pid=,ppid="],
  ]) {
    const result = await runProcessCommand("ps", args, 1500);
    if (result.error || result.timedOut || result.exitCode !== 0) continue;
    const rows = parsePosixProcessRows(result.stdout);
    if (rows) return rows;
  }
  return null;
}

function mergeProcessRows(...rowsets: Array<ProcessRow[] | null>): ProcessRow[] {
  const byPid = new Map<number, ProcessRow>();
  for (const rows of rowsets) {
    if (!rows) continue;
    for (const row of rows) byPid.set(row.pid, row);
  }
  return [...byPid.values()];
}

function expandRowsWithCurrentOrphans(rootPid: number, remembered: ProcessRow[] | null, current: ProcessRow[] | null): ProcessRow[] {
  const merged = mergeProcessRows(remembered, current);
  if (!current?.length) return merged;
  const byPid = new Map(merged.map((row) => [row.pid, row]));
  const known = new Set<number>([rootPid, ...byPid.keys()]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of current) {
      if (known.has(row.pid)) continue;
      if (row.ppid === rootPid || known.has(row.ppid)) {
        known.add(row.pid);
        byPid.set(row.pid, row);
        changed = true;
      }
    }
  }
  return [...byPid.values()];
}

function descendantsFromRows(rootPid: number, rows: readonly ProcessRow[]): Set<number> {
  const children = new Map<number, number[]>();
  for (const row of rows) {
    const list = children.get(row.ppid) ?? [];
    list.push(row.pid);
    children.set(row.ppid, list);
  }
  // Only include the root when the OS snapshot still contains it. The BFS
  // still starts at the root PID so orphaned descendants whose stale
  // ParentProcessId points at it remain visible after the root has exited.
  const out = new Set<number>();
  if (rows.some((row) => row.pid === rootPid)) out.add(rootPid);
  const queue = [rootPid];
  while (queue.length) {
    const parent = queue.shift()!;
    for (const child of children.get(parent) ?? []) {
      if (out.has(child)) continue;
      out.add(child);
      queue.push(child);
    }
  }
  return out;
}

/**
 * Decide whether a candidate selected from an older snapshot/taskkill diagnostic
 * still denotes the same process, or at least a process currently inside the
 * target tree, in a fresh OS enumeration.
 *
 * Start-time equality is the strong Windows/POSIX identity check. POSIX
 * membership in the root process group is accepted as corroboration when
 * start-time data is unavailable; equality with an arbitrary shared/non-root
 * pgid is not sufficient. Non-root candidates without either identity datum
 * must be reachable through the *current* parent chain;
 * membership derived only from stale rows is never sufficient. The root cannot
 * validate itself through parentage (every fresh tree trivially starts at its
 * numeric PID), so it requires start/process-group identity evidence.
 *
 * Exported for deterministic regression tests of the PID-reuse policy.
 */
export function isRevalidatedProcessTreeKillCandidate(args: {
  pid: number;
  rootPid: number;
  initialRows: readonly ProcessRow[] | null;
  currentRows: readonly ProcessRow[] | null;
}): boolean {
  if (!Number.isSafeInteger(args.pid) || args.pid <= 0 || !args.currentRows) return false;
  const current = args.currentRows.find((row) => row.pid === args.pid);
  if (!current) return false;
  const initial = args.initialRows?.find((row) => row.pid === args.pid);

  if (initial?.startKey && current.startKey && initial.startKey === current.startKey) return true;
  if (
    initial?.pgid === args.rootPid &&
    current.pgid === args.rootPid
  ) return true;

  if (args.pid === args.rootPid) return false;
  return descendantsFromRows(args.rootPid, args.currentRows).has(args.pid);
}

export async function snapshotProcessRows(): Promise<ProcessRow[] | null> {
  return process.platform === "win32" ? enumerateWindowsProcessRows() : enumeratePosixProcessRows();
}

export function invalidateProcessRowCache(): void {
  if (process.platform === "win32") invalidateWindowsProcessRows();
}

export function mergeRememberedProcessRows(...rowsets: Array<ProcessRow[] | null>): ProcessRow[] {
  return mergeProcessRows(...rowsets);
}

/** Best-effort OS process-tree enumeration; null means the platform enumerator is unavailable. */
export async function enumerateProcessTree(rootPid: number): Promise<Set<number> | null> {
  if (!Number.isSafeInteger(rootPid) || rootPid <= 0) return null;
  const rows = process.platform === "win32"
    ? await enumerateWindowsProcessRows()
    : await enumeratePosixProcessRows();
  return rows ? descendantsFromRows(rootPid, rows) : null;
}

export function processExists(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (process.platform === "win32") {
    try {
      const result = spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 1200,
      });
      if (!result.error && typeof result.stdout === "string") {
        const row = result.stdout.split(/\r?\n/).find((line) => line.startsWith('"'));
        if (!row) {
          // A successful empty tasklist query normally means the process is
          // gone. EPERM from signal-0 still proves an inaccessible live process;
          // a bare success is not enough because terminated Windows process
          // objects can remain openable while handles survive.
          try {
            process.kill(pid, 0);
            return false;
          } catch (error) {
            return Boolean(error && typeof error === "object" && (error as { code?: unknown }).code === "EPERM");
          }
        }
        const match = row.match(/^"(?:[^"]|"")*","(\d+)"/);
        return match ? Number(match[1]) === pid : true;
      }
    } catch {
      // Fall through to the less reliable signal-0 probe below.
    }
  }
  try {
    process.kill(pid, 0);
    if (process.platform === "linux") {
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
        const state = stat.slice(stat.lastIndexOf(")") + 2).charAt(0);
        if (state === "Z") return false;
      } catch (procError) {
        // ENOENT usually means the process exited between the two probes. A
        // hidden/unreadable /proc entry must not create a false negative after
        // signal-0 already proved liveness.
        const code = procError && typeof procError === "object" ? (procError as { code?: unknown }).code : undefined;
        if (code === "ENOENT") return false;
      }
    }
    return true;
  } catch (error) {
    return Boolean(error && typeof error === "object" && (error as { code?: unknown }).code === "EPERM");
  }
}

async function runTaskkill(pid: number, tree: boolean): Promise<ProcessCommandResult> {
  const args = tree ? ["/T", "/F", "/PID", String(pid)] : ["/F", "/PID", String(pid)];
  const result = await runProcessCommand("taskkill", args, 1800);
  invalidateWindowsProcessRows();
  return result;
}

function parseTaskkillReportedPids(text: string): number[] {
  const pids = new Set<number>();
  for (const line of text.split(/\r?\n/)) {
    // taskkill lines mention both the terminated process and its parent. The
    // terminated process is normally the first PID on the line. Even so, never
    // trust a parsed ID that is the parenthetical parent or one of this agent's
    // own process/launcher IDs; diagnostics must never become a self-kill vector
    // when taskkill output is localized.
    const match = line.match(/\bPID\s+(\d+)\b/i);
    if (!match) continue;
    const pid = Number(match[1]);
    const parenthetical = line.match(/[（(][^）)]*?\bPID\s+(\d+)\b/i);
    const parentheticalPid = parenthetical ? Number(parenthetical[1]) : null;
    if (parentheticalPid === pid || pid === process.pid || pid === process.ppid) continue;
    if (Number.isSafeInteger(pid) && pid > 0) pids.add(pid);
  }
  return [...pids];
}

async function stopWindowsProcessTree(rootPid: number, rememberedRows: ProcessRow[] | null = null): Promise<ProcessTreeStopResult> {
  const errors: string[] = [];
  let fallbackUsed = false;
  let usedTaskkill = false;
  invalidateWindowsProcessRows();

  // Always take a fresh snapshot. Reusing a remembered/cached WMI result can
  // miss a Start-Process grandchild that appeared after the previous query,
  // especially when a prior PowerShell command left enumerator state behind.
  const capturedRows = await snapshotWindowsProcessRowsFresh().catch(() => null);
  const initialRows = expandRowsWithCurrentOrphans(rootPid, rememberedRows, capturedRows);

  // taskkill /T is the primary Windows mechanism. It reports every terminated
  // PID (including children); those IDs are retained for verification even
  // though post-kill WMI snapshots omit already dead processes. This primary
  // tree kill is inherently handle-less: if a caller supplies an already
  // recycled root PID, portable Node/Bun cannot make that first invocation
  // safe. The identity-revalidated fallback below therefore fails closed, and
  // executeCommand callers normally invoke this while their direct child is
  // still live/unreaped rather than holding a bare stale PID.
  const firstKill = await runTaskkill(rootPid, true);
  const haveInitialRows = Boolean((rememberedRows && rememberedRows.length) || (capturedRows && capturedRows.length));
  const initialTree = haveInitialRows ? descendantsFromRows(rootPid, initialRows) : null;
  const candidates = new Set<number>(initialTree ?? [rootPid]);
  candidates.add(rootPid);
  usedTaskkill = !firstKill.error;
  if (firstKill.error) errors.push(`taskkill tree: ${firstKill.error}`);
  for (const pid of parseTaskkillReportedPids(`${firstKill.stdout}\n${firstKill.stderr}`)) candidates.add(pid);

  // Win32_Process rows represent active processes and disappear after
  // termination even if a stale handle remains open elsewhere. The current
  // rows are therefore the liveness source, while the pre-kill rows are merged
  // in only to preserve ancestry through already-reaped intermediate parents.
  // Verify immediately after taskkill; only wait if descendants are still live.
  let verificationRows = await snapshotWindowsProcessRowsFresh();
  let livePids = verificationRows ? new Set(verificationRows.map((row) => row.pid)) : null;
  let verificationTree = verificationRows
    ? descendantsFromRows(rootPid, expandRowsWithCurrentOrphans(rootPid, initialRows, verificationRows))
    : null;
  if (verificationTree) for (const pid of verificationTree) candidates.add(pid);
  const liveCandidates = () => {
    const fromTree = verificationRows ? liveTreePids(rootPid, initialRows, verificationRows) : [];
    const currentLive = livePids;
    const fromCandidates = currentLive
      ? [...candidates].filter((pid) => pid !== rootPid && currentLive.has(pid))
      : [...candidates].filter((pid) => pid !== rootPid && processExists(pid));
    return [...new Set([...fromTree, ...fromCandidates])].sort((a, b) => a - b);
  };
  let survivors = liveCandidates();
  if (survivors.length) {
    await sleep(140);
    verificationRows = await snapshotWindowsProcessRowsFresh();
    livePids = verificationRows ? new Set(verificationRows.map((row) => row.pid)) : null;
    verificationTree = verificationRows
      ? descendantsFromRows(rootPid, expandRowsWithCurrentOrphans(rootPid, initialRows, verificationRows))
      : null;
    if (verificationTree) for (const pid of verificationTree) candidates.add(pid);
    survivors = liveCandidates();
  }
  if (survivors.length) {
    fallbackUsed = true;
    for (let round = 0; round < 3 && survivors.length; round++) {
      // Revalidate against the fresh rows for this round before every PID-
      // directed fallback kill. A PID captured in the pre-kill snapshot or in
      // taskkill's text output can have been recycled by an unrelated process;
      // stale lineage alone is never permission to kill it. This still leaves
      // a small, honestly unavoidable validation→taskkill race in portable
      // Node/Bun (a Job Object or handle-scoped tree kill would be needed to
      // close it completely), but failing closed here cannot kill the wrong
      // process merely because an old snapshot said the PID was ours.
      const killable = survivors.filter((survivor) => isRevalidatedProcessTreeKillCandidate({
        pid: survivor,
        rootPid,
        initialRows,
        currentRows: verificationRows ? expandRowsWithCurrentOrphans(rootPid, initialRows, verificationRows) : verificationRows,
      }));
      await Promise.all(killable.map(async (survivor) => {
        const killed = await runTaskkill(survivor, false);
        for (const pid of parseTaskkillReportedPids(`${killed.stdout}\n${killed.stderr}`)) candidates.add(pid);
        if (killed.error || (killed.exitCode !== 0 && processExists(survivor))) {
          try {
            process.kill(survivor, "SIGKILL");
            invalidateWindowsProcessRows();
          } catch (error) {
            errors.push(`fallback kill ${survivor}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }));
      await sleep(120);
      verificationRows = await snapshotWindowsProcessRowsFresh();
      livePids = verificationRows ? new Set(verificationRows.map((row) => row.pid)) : null;
      verificationTree = verificationRows
        ? descendantsFromRows(rootPid, expandRowsWithCurrentOrphans(rootPid, initialRows, verificationRows))
        : null;
      if (verificationTree) for (const pid of verificationTree) candidates.add(pid);
      survivors = liveCandidates();
    }
  }

  verificationRows = await snapshotWindowsProcessRowsFresh();
  livePids = verificationRows ? new Set(verificationRows.map((row) => row.pid)) : null;
  survivors = liveCandidates();
  const survivingPids = survivors.sort((a, b) => a - b);
  for (const pid of survivingPids) {
    if (!isRevalidatedProcessTreeKillCandidate({ pid, rootPid, initialRows, currentRows: verificationRows ? expandRowsWithCurrentOrphans(rootPid, initialRows, verificationRows) : verificationRows })) {
      errors.push(`withheld fallback kill ${pid}: process identity or current tree membership could not be revalidated`);
    }
  }
  const enumerationAvailable = Boolean(verificationRows);
  if (!haveInitialRows) errors.push("Windows pre-kill process enumeration unavailable; descendant lineage verification is incomplete");
  if (!enumerationAvailable) errors.push("Windows process enumeration unavailable; descendant verification is incomplete");
  if (!verificationRows) errors.push("Windows post-kill process enumeration unavailable; cleanup could not be fully verified");
  return {
    rootPid,
    verified: Boolean(verificationRows) && survivingPids.length === 0,
    enumerationAvailable,
    usedTaskkill,
    fallbackUsed,
    killedPids: [...candidates].filter((pid) => !survivingPids.includes(pid)).sort((a, b) => a - b),
    survivingPids,
    errors,
  };
}

async function stopPosixProcessTree(rootPid: number): Promise<ProcessTreeStopResult> {
  const errors: string[] = [];
  let fallbackUsed = false;
  const initialRows = await enumeratePosixProcessRows();
  const initialTree = initialRows ? descendantsFromRows(rootPid, initialRows) : null;
  const candidates = new Set<number>(initialTree ?? [rootPid]);
  // The first group-wide kill is the primary containment mechanism when the
  // caller started the tree detached. It is inherently handle-less in portable
  // Node/Bun, so a caller that passes an already-reused arbitrary PID can still
  // hit the wrong group before enumeration. The fallback path below is stricter:
  // no individually directed kill is issued from stale lineage alone.
  try {
    process.kill(-rootPid, "SIGKILL");
  } catch {
    try {
      process.kill(rootPid, "SIGKILL");
    } catch (error) {
      errors.push(`kill process group ${rootPid}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  await sleep(80);

  // Process-group kill cannot catch a grandchild that called setsid. Enumerated
  // descendants are therefore killed individually as a fallback as well.
  let verificationRows = await enumeratePosixProcessRows();
  let verificationTree = verificationRows ? descendantsFromRows(rootPid, verificationRows) : null;
  if (verificationTree) for (const pid of verificationTree) candidates.add(pid);
  let survivors = [...candidates].filter((pid) => processExists(pid));
  if (survivors.length) {
    fallbackUsed = true;
    for (let round = 0; round < 3 && survivors.length; round++) {
      // Validate start identity/process-group membership (or current parentage)
      // against this round's fresh rows before each individually directed kill.
      // This closes the common enumeration→kill PID-recycling hole. A very small
      // validation→kill race remains unavoidable without OS handles/job objects;
      // when identity cannot be proven we leave the process untouched and report
      // it as a survivor instead of gambling on a numeric PID.
      const killable = survivors.filter((survivor) => isRevalidatedProcessTreeKillCandidate({
        pid: survivor,
        rootPid,
        initialRows,
        currentRows: verificationRows ? expandRowsWithCurrentOrphans(rootPid, initialRows, verificationRows) : verificationRows,
      }));
      for (const survivor of killable) {
        try {
          process.kill(survivor, "SIGKILL");
        } catch (error) {
          errors.push(`fallback kill ${survivor}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      await sleep(80);
      verificationRows = await enumeratePosixProcessRows();
      verificationTree = verificationRows ? descendantsFromRows(rootPid, verificationRows) : null;
      if (verificationTree) for (const pid of verificationTree) candidates.add(pid);
      survivors = [...candidates].filter((pid) => processExists(pid));
    }
  }

  const survivingPids = survivors.sort((a, b) => a - b);
  for (const pid of survivingPids) {
    if (!isRevalidatedProcessTreeKillCandidate({ pid, rootPid, initialRows, currentRows: verificationRows })) {
      errors.push(`withheld fallback kill ${pid}: process identity or current tree membership could not be revalidated`);
    }
  }
  const enumerationAvailable = Boolean(initialTree || verificationTree);
  if (!enumerationAvailable) errors.push("POSIX process enumeration unavailable; descendant verification is incomplete");
  if (!verificationTree) errors.push("POSIX post-kill process enumeration unavailable; cleanup could not be fully verified");
  return {
    rootPid,
    verified: Boolean(verificationTree) && survivingPids.length === 0,
    enumerationAvailable,
    usedTaskkill: false,
    fallbackUsed,
    killedPids: [...candidates].filter((pid) => !survivingPids.includes(pid)).sort((a, b) => a - b),
    survivingPids,
    errors,
  };
}

/**
 * Force-stop a process tree and verify direct/descendant cleanup when the OS
 * exposes enough information. The return value is truthful: if tree enumeration
 * is unavailable, `verified` is false rather than claiming job-object-like
 * containment that pure Node/Bun cannot provide.
 */
export async function stopProcessTree(pid: number | undefined, rememberedRows: ProcessRow[] | null = null): Promise<ProcessTreeStopResult> {
  if (!pid || !Number.isSafeInteger(pid) || pid <= 0) {
    return {
      rootPid: pid ?? 0,
      verified: true,
      enumerationAvailable: true,
      usedTaskkill: false,
      fallbackUsed: false,
      killedPids: [],
      survivingPids: [],
      errors: [],
    };
  }
  return process.platform === "win32" ? stopWindowsProcessTree(pid, rememberedRows) : stopPosixProcessTree(pid);
}

function stopProcessTreeCatching(pid: number | undefined, rememberedRows: ProcessRow[] | null = null): Promise<ProcessTreeStopResult> {
  return stopProcessTree(pid, rememberedRows).catch((error): ProcessTreeStopResult => ({
    rootPid: pid ?? 0,
    verified: false,
    enumerationAvailable: false,
    usedTaskkill: false,
    fallbackUsed: false,
    killedPids: [],
    survivingPids: [],
    errors: [error instanceof Error ? error.message : String(error)],
  }));
}

export function buildWindowsParentDeathWatcherSpec(rootPid: number, parentPid = process.pid, executable = "powershell.exe"): { executable: string; args: string[] } {
  if (!Number.isSafeInteger(rootPid) || rootPid <= 0 || !Number.isSafeInteger(parentPid) || parentPid <= 0) {
    throw new Error("Windows parent-death watcher requires positive integer root and parent pids");
  }
  // PowerShell is deliberately used instead of process.execPath: a compiled
  // Bun/Node application binary is not a general-purpose JavaScript runtime.
  // Get-Process also avoids the signal-0 false positives caused by open Windows
  // process handles. This remains best-effort containment, not a Job Object.
  const script = [
    `$rootPid = ${rootPid}`,
    `$parentPid = ${parentPid}`,
    "function Test-WatcherProcessAlive([int]$pidValue) {",
    "  return $null -ne (Get-Process -Id $pidValue -ErrorAction SilentlyContinue)",
    "}",
    "while ($true) {",
    "  if (-not (Test-WatcherProcessAlive $rootPid)) { exit 0 }",
    "  if (-not (Test-WatcherProcessAlive $parentPid)) {",
    "    & taskkill.exe /T /F /PID $rootPid 2>$null | Out-Null",
    "    exit 0",
    "  }",
    "  Start-Sleep -Milliseconds 250",
    "}",
  ].join("; ");
  return { executable, args: ["-NoProfile", "-NonInteractive", "-Command", script] };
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

  const commandEnvironment = filterCommandEnvironment(process.env, options.env ?? {}, {
    filterSensitive: options.filterSensitiveEnv,
    ...(options.sensitiveEnvAllowlist ? { allowlist: options.sensitiveEnvAllowlist } : {}),
  });
  const spawnSpec = buildCommandSpawnSpec(invocation, {
    superviseParentDeath: options.superviseParentDeath,
    ...(options.resourceLimits ? { resourceLimits: options.resourceLimits } : {}),
    ...(options.allowLegacyProcessExecution !== undefined ? { allowLegacyProcessExecution: options.allowLegacyProcessExecution } : {}),
  });
  if (spawnSpec.sandboxError) {
    return {
      stdout: "",
      stderr: "",
      exitCode: null,
      timedOut: false,
      cancelled: false,
      spawnError: spawnSpec.sandboxError,
      sandboxFailure: spawnSpec.sandboxError,
      durationMs: Date.now() - started,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutOmittedChars: 0,
      stderrOmittedChars: 0,
      shell: invocation.display,
      filteredEnvKeys: commandEnvironment.filteredKeys,
      processIsolation: "failed-closed",
    };
  }

  return new Promise<CommandExecutionOutcome>((resolve) => {
    let child: ChildProcessByStdio<Writable | null, Readable, Readable>;
    let spawnedChildForCleanup: ChildProcessByStdio<Writable | null, Readable, Readable> | undefined;
    let parentDeathWatcher: ChildProcess | undefined;
    let parentDeathWatcherError: string | undefined;
    let processTreeStopPromise: Promise<ProcessTreeStopResult> | undefined;
    let rememberedRows: ProcessRow[] | null = null;
    const seenPids = new Set<number>();
    let treeSnapshotTimer: NodeJS.Timeout | undefined;
    let snapshotInFlight = false;
    let snapshotQueued = false;
    let latestSnapshotPromise: Promise<void> | null = null;
    const captureTreeSnapshot = () => {
      if (!child.pid) return latestSnapshotPromise;
      if (snapshotInFlight) {
        snapshotQueued = true;
        return latestSnapshotPromise;
      }
      snapshotInFlight = true;
      latestSnapshotPromise = snapshotProcessRows().then((rows) => {
        if (!rows) return;
        for (const row of rows) seenPids.add(row.pid);
        rememberedRows = adoptOrphansFromSeenParents(child.pid ?? 0, rememberedRows ?? [], rows);
      }).catch(() => undefined).finally(() => {
        snapshotInFlight = false;
        if (snapshotQueued) {
          snapshotQueued = false;
          captureTreeSnapshot();
        }
      });
      return latestSnapshotPromise;
    };
    try {
      child = spawn(spawnSpec.executable, spawnSpec.args, {
        cwd: options.cwd,
        env: commandEnvironment.env,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: [spawnSpec.requiresStdinSentinel ? "pipe" : "ignore", "pipe", "pipe"],
      }) as ChildProcessByStdio<Writable | null, Readable, Readable>;
      spawnedChildForCleanup = child;
      captureTreeSnapshot();
      const earlySnapshot = setTimeout(captureTreeSnapshot, 150);
      earlySnapshot.unref();
      const midSnapshot = setTimeout(captureTreeSnapshot, 450);
      midSnapshot.unref();
      treeSnapshotTimer = setInterval(captureTreeSnapshot, 200);
      treeSnapshotTimer.unref();
      if (spawnSpec.requiresStdinSentinel && child.stdin) {
        child.stdin.on("error", () => {
          // Sentinel pipe may already be closed if the supervisor exited early.
        });
        child.stdin.write("go\n");
      }
      if (process.platform === "win32" && options.windowsParentDeathWatcher === true && child.pid) {
        const watcherSpec = buildWindowsParentDeathWatcherSpec(child.pid, process.pid);
        try {
          parentDeathWatcher = spawn(watcherSpec.executable, watcherSpec.args, {
            env: commandEnvironment.env,
            windowsHide: true,
            stdio: "ignore",
          });
          parentDeathWatcher.unref();
          parentDeathWatcher.once("error", (error) => {
            parentDeathWatcherError = `Windows parent-death watcher failed to start: ${error.message}`;
            processTreeStopPromise ??= stopProcessTreeCatching(child.pid);
          });
        } catch (error) {
          parentDeathWatcherError = `Windows parent-death watcher failed to start: ${error instanceof Error ? error.message : String(error)}`;
          processTreeStopPromise ??= stopProcessTreeCatching(child.pid);
        }
      }
    } catch (error) {
      if (spawnedChildForCleanup?.pid) {
        try { spawnedChildForCleanup.stdin?.destroy(); } catch {}
        processTreeStopPromise ??= stopProcessTreeCatching(spawnedChildForCleanup.pid);
      }
      const failureOutcome: CommandExecutionOutcome = {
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
      };
      if (processTreeStopPromise) void processTreeStopPromise.then(() => resolve(failureOutcome));
      else resolve(failureOutcome);
      return;
    }

    let timedOut = false;
    let cancelled = false;
    let spawnError: string | undefined;
    let settled = false;
    let stdioDestroyTimer: NodeJS.Timeout | undefined;
    let exitFallbackTimer: NodeJS.Timeout | undefined;
    let forceSettleTimer: NodeJS.Timeout | undefined;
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
      if (treeSnapshotTimer) clearInterval(treeSnapshotTimer);
      if (stdioDestroyTimer) clearTimeout(stdioDestroyTimer);
      if (exitFallbackTimer) clearTimeout(exitFallbackTimer);
      if (forceSettleTimer) clearTimeout(forceSettleTimer);
      options.signal.removeEventListener("abort", onAbort);
      child.stdin?.destroy();
      if (parentDeathWatcher) {
        try { parentDeathWatcher.kill(); } catch {}
      }
      flushStdout();
      flushStderr();
      if (progressOmittedChars > 0) safeProgress(options.onProgress, `\n… [progress output truncated, ${progressOmittedChars} chars omitted]\n`);
      const stderrText = stderr.text();
      const rlimitFailureLine = stderrText
        .split(/\r?\n/)
        .find((line) => line.startsWith("sandbox failure: cannot enforce "));
      const sandboxFailure = parentDeathWatcherError ?? rlimitFailureLine;
      const finalSpawnError = spawnError ?? parentDeathWatcherError;
      const complete = (cleanupReport?: ProcessTreeStopResult) => resolve({
        stdout: stdout.text(),
        stderr: stderrText,
        exitCode,
        timedOut,
        cancelled: cancelled || options.signal.aborted,
        ...(finalSpawnError ? { spawnError: finalSpawnError } : {}),
        ...(sandboxFailure ? { sandboxFailure } : {}),
        durationMs: Date.now() - started,
        stdoutTruncated: stdout.truncated,
        stderrTruncated: stderr.truncated,
        stdoutOmittedChars: stdout.omittedChars,
        stderrOmittedChars: stderr.omittedChars,
        shell: invocation.display,
        filteredEnvKeys: commandEnvironment.filteredKeys,
        processIsolation: process.platform === "win32"
          ? (parentDeathWatcher ? "windows-taskkill-tree+parent-death-watcher" : "windows-taskkill-tree")
          : spawnSpec.wrapperKind === "posix-parent-death"
            ? "posix-parent-death-process-group"
            : spawnSpec.wrapperKind === "posix-rlimits"
              ? "posix-rlimits"
              : "legacy",
        ...(cleanupReport ? {
          processTreeCleanupVerified: cleanupReport.verified,
          ...(cleanupReport.survivingPids.length ? { processTreeSurvivingPids: cleanupReport.survivingPids } : {}),
          ...(cleanupReport.errors.length ? { processTreeCleanupErrors: cleanupReport.errors } : {}),
        } : {}),
      });
      // Timeout/abort/normal leader exit are not complete merely because the
      // leader closed: leftover descendants must be reaped and verified before
      // the caller continues. Concurrent commands keep independent trees, so
      // this cleanup is scoped to this child PID only.
      processTreeStopPromise ??= (async () => {
        const rootPid = child.pid ?? 0;
        // Keep the snapshot that started while the leader was still alive.
        // Invalidating it on exit discards the only lineage that still names
        // intermediate parents after those parents have already gone.
        if (latestSnapshotPromise) await latestSnapshotPromise;
        if (snapshotInFlight && latestSnapshotPromise) await latestSnapshotPromise;
        const latest = process.platform === "win32"
          ? await snapshotWindowsProcessRowsFresh().catch(() => null)
          : await snapshotProcessRows().catch(() => null);
        if (latest) {
          for (const row of latest) seenPids.add(row.pid);
          rememberedRows = adoptOrphansWithSeenPids(rootPid, rememberedRows ?? [], latest, seenPids, started);
        }
        const report = await stopProcessTreeCatching(child.pid, rememberedRows);
        if (process.platform === "win32" && rootPid) {
          const finalRows = await snapshotWindowsProcessRowsFresh().catch(() => null);
          if (finalRows) {
            for (const row of finalRows) seenPids.add(row.pid);
            rememberedRows = adoptOrphansWithSeenPids(rootPid, rememberedRows ?? [], finalRows, seenPids, started);
          }
          const leftover = finalRows
            ? [...new Set([
              ...liveAdoptedPids(rootPid, rememberedRows ?? [], finalRows),
              ...finalRows.filter((row) => row.pid !== process.pid && row.ppid !== process.pid && (rememberedRows ?? []).some((item) => item.pid === row.pid)).map((row) => row.pid),
            ])].filter((pid) => pid !== rootPid && processExists(pid))
            : report.survivingPids;
          if (!leftover.length && report.verified) {
            return { ...report, verified: true, survivingPids: [] };
          }
          for (const pid of leftover) {
            await stopProcessTreeCatching(pid, rememberedRows);
          }
          const verifyRows = await snapshotWindowsProcessRowsFresh().catch(() => null);
          if (verifyRows) rememberedRows = adoptOrphansWithSeenPids(rootPid, rememberedRows ?? [], verifyRows, seenPids, started);
          const stillLive = verifyRows
            ? (rememberedRows ?? []).map((row) => row.pid).filter((pid) => pid !== rootPid && pid !== process.pid && processExists(pid))
            : leftover;
          if (!verifyRows || stillLive.length) {
            return {
              ...report,
              verified: false,
              survivingPids: stillLive.length ? stillLive : report.survivingPids,
              errors: [...report.errors, !verifyRows ? "final Windows descendant scan unavailable" : `live descendants remained: ${stillLive.join(",")}`],
            };
          }
        }
        return { ...report, verified: report.verified && report.survivingPids.length === 0 };
      })();
      void processTreeStopPromise.then((report) => complete(report));
    };

    const terminateProcessTree = () => {
      processTreeStopPromise ??= stopProcessTreeCatching(child.pid, rememberedRows);
      child.stdin?.destroy();
      if (!stdioDestroyTimer) {
        stdioDestroyTimer = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
        }, 500);
        stdioDestroyTimer.unref();
      }
      if (!forceSettleTimer) {
        forceSettleTimer = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
          // Even an unkillable/unreapable process must not make the tool call
          // itself hang forever. A null exit code plus the cleanup verification
          // metadata truthfully reports that process state remained uncertain.
          finish(null);
        }, 1500);
        forceSettleTimer.unref();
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
      }, process.platform === "win32" ? 800 : 300);
      exitFallbackTimer.unref();
    });
    child.once("close", (code) => finish(code));
  });
}
