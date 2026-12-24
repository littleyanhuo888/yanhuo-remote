import { errorMessage, type TurnResult } from "../../../packages/shared/src/index";
import { assertNoUnknownOptions, CliUsageError, parseCommandArgs, type ParsedInvocation } from "./args";
import { ConsolePrompter, onCliOutputClosed, readStdinUtf8, stdinIsTTY } from "./io";
import { HumanEventRenderer, JsonEventRenderer } from "./render";
import { cleanupRuntime, createCliRuntime, openOrCreateSession, requireWorkspace } from "./runtime";

function exitCodeForTurn(result: TurnResult): number {
  if (result.stopReason === "cancelled") return 130;
  if (result.stopReason === "end_turn") return 0;
  return 1;
}

async function promptFromArgsOrStdin(args: string[]): Promise<string> {
  const positional = parseCommandArgs(args).positionals.join(" ").trim();
  if (positional) return positional;
  if (stdinIsTTY()) {
    throw new CliUsageError("run requires a task argument, or a prompt piped on stdin");
  }
  const piped = (await readStdinUtf8()).trim();
  if (!piped) throw new CliUsageError("run received an empty prompt on stdin");
  return piped;
}

export async function runTaskCommand(parsed: ParsedInvocation): Promise<number> {
  assertNoUnknownOptions(parsed);
  const options = parsed.options;
  const prompt = await promptFromArgsOrStdin(parsed.args);
  const cwd = requireWorkspace(options.cwd);
  const controller = new AbortController();
  const cancel = () => controller.abort(new Error("cancelled because the output pipe closed"));
  const removeOutputClosed = onCliOutputClosed(cancel);
  const prompter = new ConsolePrompter();
  let runtime: ReturnType<typeof createCliRuntime>;
  try {
    runtime = createCliRuntime(prompter, options);
  } catch (error) {
    removeOutputClosed();
    prompter.close();
    throw new Error(`could not initialize the task runtime; check the configuration: ${errorMessage(error)}`);
  }
  const human = options.json ? null : new HumanEventRenderer({ verbose: options.verbose, showTurnSummary: true });
  const json = options.json ? new JsonEventRenderer() : null;
  const writeEvent = json ?? human;
  const unsubscribe = runtime.core.onEvent((event) => writeEvent?.handle(event));
  let sessionId: string | undefined;

  try {
    const session = openOrCreateSession(runtime, cwd, options);
    sessionId = session.id;
    if (options.verbose && !options.json) {
      process.stderr.write(`[debug] session ${session.id}; model ${session.model}; mode ${session.mode}\n`);
    }
    const mcpDiscovery = await runtime.refreshMcpTools();
    if (options.verbose) {
      for (const error of mcpDiscovery.errors) process.stderr.write(`[mcp] ${error.serverName}: ${error.error}\n`);
      if (mcpDiscovery.tools.length) process.stderr.write(`[mcp] loaded ${mcpDiscovery.tools.length} tool(s)\n`);
    }

    let terminatedBySignal: "SIGINT" | "SIGTERM" | null = null;
    const cancelByUser = () => {
      if (!terminatedBySignal) terminatedBySignal = "SIGINT";
      controller.abort(new Error("cancelled by user"));
    };
    const cancelBySigterm = () => {
      terminatedBySignal = "SIGTERM";
      controller.abort(new Error("terminated by SIGTERM"));
    };
    process.on("SIGINT", cancelByUser);
    process.on("SIGTERM", cancelBySigterm);
    const removePrompterSigint = prompter.onSigint(cancelByUser);
    let result: TurnResult;
    try {
      result = await runtime.core.prompt(session.id, prompt, { signal: controller.signal });
    } finally {
      process.removeListener("SIGINT", cancelByUser);
      process.removeListener("SIGTERM", cancelBySigterm);
      removePrompterSigint();
    }

    human?.finish();
    if (json) {
      json.write({
        type: "result",
        ok: result.stopReason === "end_turn",
        sessionId: session.id,
        stopReason: result.stopReason,
        text: result.text,
        usage: result.usage,
        messageId: result.messageId,
        ...(result.error ? { error: result.error } : {}),
      });
    }
    if (terminatedBySignal === "SIGTERM" && result.stopReason === "cancelled") return 143;
    return exitCodeForTurn(result);
  } catch (error) {
    if (json) {
      json.write({
        type: "result",
        ok: false,
        ...(sessionId ? { sessionId } : {}),
        stopReason: "error",
        error: errorMessage(error),
      });
    }
    throw error;
  } finally {
    removeOutputClosed();
    unsubscribe();
    await cleanupRuntime(runtime);
    prompter.close();
  }
}
