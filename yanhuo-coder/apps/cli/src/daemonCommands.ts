import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { ConfigManager } from "../../../packages/config/src/index";
import {
  DaemonAlreadyRunningError,
  DaemonClient,
  daemonEndpointForHome,
  ensureDaemonToken,
  probeDaemon,
  startYanhuoDaemon,
  type YanhuoDaemon,
} from "../../../packages/daemon/src/index";
import { errorMessage, nowIso, randomId } from "../../../packages/shared/src/index";
import { CliUsageError, parseCommandArgs, type ParsedInvocation } from "./args";
import { requireWorkspace } from "./runtime";

function print(text = ""): void {
  process.stdout.write(`${text}\n`);
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function homeDirFor(parsed: ParsedInvocation): string {
  return new ConfigManager({ ...(parsed.options.home ? { homeDir: path.resolve(parsed.options.home) } : {}) }).homeDir;
}

async function connectDaemon(parsed: ParsedInvocation, timeoutMs = 3000): Promise<DaemonClient> {
  const homeDir = homeDirFor(parsed);
  const token = ensureDaemonToken(homeDir);
  return DaemonClient.connect({
    endpoint: daemonEndpointForHome(homeDir),
    token,
    clientName: "yanhuo-cli",
    timeoutMs,
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForDaemon(parsed: ParsedInvocation, online: boolean, timeoutMs: number): Promise<boolean> {
  const homeDir = homeDirFor(parsed);
  const token = ensureDaemonToken(homeDir);
  const endpoint = daemonEndpointForHome(homeDir);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const alive = await probeDaemon(endpoint, token, 500);
    if (alive === online) return true;
    await sleep(100);
  }
  return false;
}

function selfCommandPrefix(): string[] {
  const executable = path.basename(process.execPath).toLowerCase();
  if (/^yanhuo(?:\.exe)?$/.test(executable)) return [];
  const script = process.argv[1];
  if (!script) return [];
  // Bun compiled binaries expose virtual $bunfs/~BUN paths; in that case the
  // executable itself is the complete command. Source/bundle execution uses the
  // real script path as the first child argument.
  if (/[\\/](?:~BUN|\$bunfs)[\\/]/i.test(script)) return [];
  return [path.resolve(script)];
}

function spawnBackgroundDaemon(parsed: ParsedInvocation): number {
  const homeDir = homeDirFor(parsed);
  const cwd = requireWorkspace(parsed.options.cwd);
  const args = [
    ...selfCommandPrefix(),
    "--home", homeDir,
    "--cwd", cwd,
    "daemon", "start", "--foreground",
  ];
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: "ignore",
    // Keep the long-lived daemon out of the user's workspace process cwd;
    // otherwise Windows treats that directory as pinned for the daemon lifetime.
    cwd: os.tmpdir(),
    env: { ...process.env, YANHUO_CODER_HOME: homeDir },
    windowsHide: true,
  });
  child.unref();
  if (!child.pid) throw new Error("failed to spawn background daemon process");
  return child.pid;
}

function daemonStatusText(status: Record<string, unknown>): string {
  const sessions = Array.isArray(status.sessions) ? status.sessions.length : 0;
  return [
    `daemon pid ${String(status.pid)} (${status.draining === true ? "draining" : "ready"})`,
    `startedAt: ${String(status.startedAt)}`,
    `clients: ${String(status.clients)} · activeTurns: ${String(status.activeTurns)} · pendingApprovals: ${String(status.pendingApprovals)}`,
    `sessions: ${sessions}`,
  ].join("\n");
}

async function runForegroundDaemon(parsed: ParsedInvocation): Promise<number> {
  const homeDir = homeDirFor(parsed);
  const cwd = requireWorkspace(parsed.options.cwd);
  let daemon: YanhuoDaemon | null = null;
  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    process.stderr.write(`\n[daemon] ${signal} received; draining…\n`);
    void daemon?.stop({ mode: "drain" }).catch((error) => {
      process.stderr.write(`[daemon] shutdown error: ${errorMessage(error)}\n`);
    });
  };
  process.once("SIGINT", () => stop("SIGINT"));
  process.once("SIGTERM", () => stop("SIGTERM"));
  try {
    daemon = await startYanhuoDaemon({ homeDir, cwd });
  } catch (error) {
    if (error instanceof DaemonAlreadyRunningError) {
      if (parsed.options.json) printJson({ type: "daemon-start", alreadyRunning: true, error: error.message });
      else print(`Daemon is already running (${error.message}).`);
      return 2;
    }
    throw error;
  }
  if (stopping) {
    // Ctrl+C can arrive while endpoint/lock startup is still awaiting IO. The
    // signal handler cannot stop a daemon object that did not exist yet, so
    // honor that pending request immediately after startup instead of leaving
    // an orphaned foreground daemon running until a second signal.
    void daemon.stop({ mode: "drain" }).catch((error) => {
      process.stderr.write(`[daemon] shutdown error: ${errorMessage(error)}\n`);
    });
  }
  const started = {
    type: "daemon-start",
    pid: process.pid,
    endpoint: daemon.endpoint,
    homeDir,
    cwd,
    foreground: true,
  };
  if (parsed.options.json) printJson(started);
  else {
    print(`Yanhuo daemon running as pid ${process.pid}`);
    print(`endpoint: ${daemon.endpoint}`);
    print("Press Ctrl+C to drain and stop.");
  }
  while (!daemon.isStopped) await sleep(250);
  return 0;
}

export async function daemonCommand(parsed: ParsedInvocation): Promise<number> {
  const args = parseCommandArgs(parsed.args, ["--foreground", "--background"]);
  const action = args.positionals[0] ?? "status";
  if (!["start", "stop", "status", "restart"].includes(action) || args.positionals.length > 1) {
    throw new CliUsageError("usage: yanhuo daemon start|stop|status|restart [--foreground|--background]");
  }

  if (action === "start") {
    const background = args.flags.has("--background") && !args.flags.has("--foreground");
    if (!background) return runForegroundDaemon(parsed);
    // Preserve the singleton contract in the parent command too. Otherwise a
    // background start would spawn a child that exits 2 while the user-facing
    // command itself reported a generic spawn/probe failure (1).
    const homeDir = homeDirFor(parsed);
    if (await probeDaemon(daemonEndpointForHome(homeDir), ensureDaemonToken(homeDir), 500)) {
      const already = { type: "daemon-start", background: true, alreadyRunning: true };
      if (parsed.options.json) printJson(already);
      else print("Daemon is already running.");
      return 2;
    }
    const pid = spawnBackgroundDaemon(parsed);
    const online = await waitForDaemon(parsed, true, 8000);
    const result = { type: "daemon-start", background: true, pid, online };
    if (parsed.options.json) printJson(result);
    else print(online ? `Daemon started in background (pid ${pid}).` : `Daemon process spawned (pid ${pid}) but did not answer ping within 8s.`);
    return online ? 0 : 1;
  }

  if (action === "restart") {
    let wasRunning = false;
    try {
      const client = await connectDaemon(parsed, 1000);
      await client.request("daemon/shutdown", { mode: "drain", timeoutMs: 5000 }, 3000);
      client.close();
      wasRunning = true;
    } catch {
      wasRunning = false;
    }
    if (wasRunning) await waitForDaemon(parsed, false, 8000);
    const background = args.flags.has("--background") && !args.flags.has("--foreground");
    if (!background) return runForegroundDaemon(parsed);
    const pid = spawnBackgroundDaemon(parsed);
    const online = await waitForDaemon(parsed, true, 8000);
    const result = { type: "daemon-restart", background: true, pid, online, wasRunning };
    if (parsed.options.json) printJson(result);
    else print(online ? `Daemon restarted in background (pid ${pid}).` : `Daemon restart spawned (pid ${pid}) but did not answer ping within 8s.`);
    return online ? 0 : 1;
  }

  const client = await connectDaemon(parsed).catch((error) => {
    throw new CliUsageError(`daemon is not reachable: ${errorMessage(error)}`);
  });
  try {
    if (action === "status") {
      const status = await client.request("daemon/status") as Record<string, unknown>;
      if (parsed.options.json) printJson({ type: "daemon-status", ...status });
      else print(daemonStatusText(status));
      return 0;
    }
    const timeoutMs = 10_000;
    const response = await client.request("daemon/shutdown", { mode: "drain", timeoutMs }, 3000) as Record<string, unknown>;
    client.close();
    const offline = await waitForDaemon(parsed, false, timeoutMs + 3000);
    if (parsed.options.json) printJson({ type: "daemon-stop", response, offline });
    else print(offline ? "Daemon stopped." : "Daemon accepted shutdown but is still draining; check daemon status shortly.");
    return offline ? 0 : 1;
  } finally {
    client.close();
  }
}

function formatDaemonEvent(event: Record<string, unknown>): string {
  const kind = typeof event.kind === "string" ? event.kind : "event";
  const data = event.data && typeof event.data === "object" ? event.data as Record<string, unknown> : {};
  const seq = event.journalSeq === null || event.journalSeq === undefined ? `stream ${String(event.streamSeq)}` : `seq ${String(event.journalSeq)}`;
  if (kind === "message.delta") {
    return String(data.delta ?? "");
  }
  if (kind === "approval.requested") {
    const request = data.request && typeof data.request === "object" ? data.request as Record<string, unknown> : {};
    return `\n[approval ${String(data.requestId)}] ${String(request.title ?? request.toolName ?? "permission requested")}\n  approve: /allow ${String(data.requestId)} once|session\n  deny:    /deny ${String(data.requestId)}`;
  }
  if (kind === "approval.resolved") {
    return `[approval resolved] ${JSON.stringify(data)}`;
  }
  if (kind === "turn.completed") {
    return `\n[turn completed] ${String(data.stopReason ?? "")}`;
  }
  if (kind === "session.snapshot") {
    return `[session snapshot] ${String(data.reason ?? "resync")}`;
  }
  return `[${seq}] ${kind} ${JSON.stringify(data)}`;
}

export async function psCommand(parsed: ParsedInvocation): Promise<number> {
  parseCommandArgs(parsed.args);
  const client = await connectDaemon(parsed).catch((error) => {
    throw new CliUsageError(`daemon is not reachable: ${errorMessage(error)}`);
  });
  try {
    const result = await client.request("session/list", {}) as { sessions?: Array<Record<string, unknown>> };
    const sessions = Array.isArray(result.sessions) ? result.sessions : [];
    if (parsed.options.json) {
      printJson({ type: "daemon-ps", count: sessions.length, sessions });
      return 0;
    }
    if (!sessions.length) {
      print("No daemon sessions.");
      return 0;
    }
    print("Daemon sessions:");
    for (const session of sessions) {
      print(`  ${String(session.sessionId ?? session.id)}  ${String(session.status ?? "unknown").padEnd(11)}  ${String(session.updatedAt ?? "")}`);
      print(`    ${String(session.title ?? "(untitled)")} · ${String(session.cwd ?? "")}`);
    }
    return 0;
  } finally {
    client.close();
  }
}

export async function attachCommand(parsed: ParsedInvocation): Promise<number> {
  const args = parseCommandArgs(parsed.args, ["--no-live"]);
  const sessionId = args.positionals[0];
  if (!sessionId || args.positionals.length !== 1) throw new CliUsageError("usage: yanhuo attach <sessionId>");
  const client = await connectDaemon(parsed).catch((error) => {
    throw new CliUsageError(`daemon is not reachable: ${errorMessage(error)}`);
  });
  let subscriptionId = "";
  let closed = false;
  const closeClient = () => {
    if (closed) return;
    closed = true;
    client.close();
  };
  try {
    client.onEvent((event, subId) => {
      if (subId !== subscriptionId) return;
      if (parsed.options.json) print(JSON.stringify(event));
      else {
        const formatted = formatDaemonEvent(event);
        if (formatted) print(formatted);
      }
    });
    client.onClose(() => {
      if (!closed) process.stderr.write("\n[daemon] connection closed\n");
      closeClient();
    });
    const attached = await client.request("session/attach", {
      sessionId,
      includeLive: !args.flags.has("--no-live"),
    }) as { subscriptionId?: string; cursor?: unknown; replayComplete?: boolean };
    subscriptionId = String(attached.subscriptionId ?? "");
    if (!subscriptionId) throw new Error("daemon did not return a subscriptionId");
    if (parsed.options.json) printJson({ type: "daemon-attached", sessionId, subscriptionId, cursor: attached.cursor, replayComplete: attached.replayComplete });
    else {
      print(`Attached to ${sessionId}. Type prompts, /steer <text>, /allow <id> [once|session], /deny <id>, or /quit.`);
    }

    const rl = readline.createInterface({ input: process.stdin, terminal: process.stdin.isTTY === true });
    try {
      for await (const line of rl) {
        const input = line.trim();
        if (!input) continue;
        if (input === "/quit" || input === "/exit") break;
        try {
          if (input.startsWith("/steer ")) {
            const result = await client.request("session/steer", { sessionId, text: input.slice("/steer ".length) });
            if (!parsed.options.json) print(`steer queued: ${JSON.stringify(result)}`);
            continue;
          }
          const approvalMatch = /^\/(allow|deny)\s+(\S+)(?:\s+(once|session))?\s*$/.exec(input);
          if (approvalMatch) {
            const allowed = approvalMatch[1] === "allow";
            const scope = allowed ? (approvalMatch[3] === "session" ? "session" : "once") : "rejected";
            const result = await client.request("approval/respond", {
              requestId: approvalMatch[2],
              decision: { allowed, scope },
            });
            if (!parsed.options.json) print(`approval response: ${JSON.stringify(result)}`);
            continue;
          }
          // session/prompt answers only when the turn durably starts, which can
          // outlast any short deadline behind queued predecessor turns. A fixed
          // operational timeout is a false failure — the turn still executes
          // daemon-side while the user is told otherwise. The user is attached
          // to the live event stream, so waiting is visible; daemon death
          // propagates through the socket on its own. The generous cap exists
          // only to surface a truly deadlocked daemon.
          await client.request("session/prompt", {
            sessionId,
            text: input,
            idempotencyKey: `cli-attach-${nowIso()}-${randomId("prompt", 4)}`,
          }, 24 * 60 * 60 * 1000);
        } catch (error) {
          const timedOut = error instanceof Error && /timed out/.test(error.message);
          process.stderr.write(timedOut
            ? `request failed: the daemon stopped answering; the prompt may still be queued or executing — check the event stream before retrying (${errorMessage(error)})\n`
            : `request failed: ${errorMessage(error)}\n`);
        }
      }
    } finally {
      rl.close();
    }
    if (subscriptionId) await client.request("session/detach", { subscriptionId }, 3000).catch(() => undefined);
    return 0;
  } finally {
    closeClient();
  }
}
