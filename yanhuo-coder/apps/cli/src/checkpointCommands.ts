import path from "node:path";
import { errorMessage } from "../../../packages/shared/src/index";
import { CliUsageError, parseCommandArgs, type ParsedInvocation } from "./args";
import { ConsolePrompter } from "./io";
import { createCliRuntime, requireWorkspace } from "./runtime";

function print(text = ""): void {
  process.stdout.write(`${text}\n`);
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function withRuntime<T>(parsed: ParsedInvocation, task: (runtime: ReturnType<typeof createCliRuntime>) => Promise<T>): Promise<T> {
  const prompter = new ConsolePrompter();
  const runtime = createCliRuntime(prompter, parsed.options);
  try {
    return await task(runtime);
  } finally {
    await runtime.closeAsync();
    prompter.close();
  }
}

function loadSessionOrThrow(runtime: ReturnType<typeof createCliRuntime>, sessionId: string) {
  const session = runtime.core.loadSession(sessionId);
  if (!session) throw new CliUsageError(`unknown session: ${sessionId}`);
  return session;
}

export async function checkpointsCommand(parsed: ParsedInvocation): Promise<number> {
  const args = parseCommandArgs(parsed.args);
  const sessionId = args.positionals[0] ?? parsed.options.session;
  if (!sessionId || args.positionals.length > 1) throw new CliUsageError("usage: yanhuo checkpoints [session-id]");
  requireWorkspace(parsed.options.cwd);
  return withRuntime(parsed, async (runtime) => {
    const session = loadSessionOrThrow(runtime, sessionId);
    const checkpoints = runtime.core.listCheckpoints(session.id);
    if (parsed.options.json) {
      printJson({ type: "checkpoints", sessionId: session.id, count: checkpoints.length, checkpoints });
      return 0;
    }
    if (!checkpoints.length) {
      print(`No checkpoints for session ${session.id}.`);
      return 0;
    }
    print(`Checkpoints for session ${session.id}:`);
    for (const checkpoint of checkpoints) {
      const diff = checkpoint.diffSummary;
      const changes = diff ? `${diff.totalChanges} changes (+${diff.added}/~${diff.modified}/-${diff.deleted})` : "diff unavailable";
      print(`  ${checkpoint.turnId}  ${checkpoint.status.padEnd(10)}  ${checkpoint.completedAt ?? checkpoint.createdAt}  ${changes}`);
    }
    return 0;
  });
}

export async function rewindCommand(parsed: ParsedInvocation): Promise<number> {
  const args = parseCommandArgs(parsed.args, ["--dry-run", "--force", "--truncate-messages", "--no-restore-files"]);
  let sessionId = parsed.options.session;
  let turnId: string | undefined;
  if (args.positionals.length === 1) {
    if (!sessionId) throw new CliUsageError("usage: yanhuo rewind <session-id> <turn-id> [options] (or --session <session-id> rewind <turn-id>)");
    turnId = args.positionals[0];
  } else if (args.positionals.length === 2) {
    sessionId = args.positionals[0];
    turnId = args.positionals[1];
  } else {
    throw new CliUsageError("usage: yanhuo rewind <session-id> <turn-id> [--dry-run] [--force] [--truncate-messages] [--no-restore-files]");
  }
  if (!sessionId || !turnId) throw new CliUsageError("rewind requires both session id and turn id");
  const workspace = requireWorkspace(parsed.options.cwd);
  return withRuntime(parsed, async (runtime) => {
    const session = loadSessionOrThrow(runtime, sessionId);
    if (path.resolve(session.cwd) !== path.resolve(workspace) && !parsed.options.cwd) {
      // The store is authoritative. This warning matters because rewind mutates
      // the session workspace, not necessarily the shell's current directory.
      process.stderr.write(`warning: rewinding files in session workspace ${session.cwd}\n`);
    }
    const result = runtime.core.rewindToCheckpoint(session.id, turnId, {
      dryRun: args.flags.has("--dry-run"),
      force: args.flags.has("--force"),
      truncateMessages: args.flags.has("--truncate-messages"),
      restoreFiles: !args.flags.has("--no-restore-files"),
    });
    if (parsed.options.json) {
      printJson({ type: "rewind", sessionId: session.id, turnId, result });
    } else {
      const action = result.dryRun ? "Planned rewind" : result.ok ? "Rewind completed" : "Rewind failed";
      print(`${action}: ${result.status}`);
      print(`operations: ${result.operations.length}; completed: ${result.completedOperations.length}`);
      if (result.conflicts.length) {
        print("conflicts:");
        for (const conflict of result.conflicts) print(`  ${conflict.path}: ${conflict.reason} — ${conflict.detail}`);
      }
      if (result.unrestorable.length) {
        print("unrestorable entries:");
        for (const entry of result.unrestorable) print(`  ${entry.path}: ${entry.reason} — ${entry.detail}`);
      }
      for (const warning of result.warnings) print(`warning: ${warning}`);
      if (result.error) print(`error: ${result.error}`);
    }
    if (result.status === "conflict" || result.status === "failed") return 1;
    return 0;
  }).catch((error) => {
    throw new CliUsageError(errorMessage(error));
  });
}
