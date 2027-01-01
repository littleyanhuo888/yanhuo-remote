#!/usr/bin/env bun

import path from "node:path";
import { fileURLToPath } from "node:url";
import { errorMessage, pathsEqual, realpathSafe } from "../../../packages/shared/src/index";
import { CLI_VERSION, CliUsageError, commandHelp, parseArgv, parseCommandArgs } from "./args";
import {
  acpCommand,
  configCommand,
  doctorCommand,
  installCommand,
  mcpCommand,
  memoryCommand,
  providerCommand,
  modelsCommand,
  providersCommand,
  sessionsCommand,
  skillsCommand,
  uninstallCommand,
} from "./commands";
import { checkpointsCommand, rewindCommand } from "./checkpointCommands";
import { attachCommand, daemonCommand, psCommand } from "./daemonCommands";
import { interactiveCommand } from "./interactive";
import { cliOutputClosed, installCliOutputHandlers } from "./io";
import { runTaskCommand } from "./run";

installCliOutputHandlers();

function printStdout(text: string): void {
  process.stdout.write(`${text}\n`);
}

function printStderr(text: string): void {
  process.stderr.write(`${text}\n`);
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  try {
    const parsed = parseArgv(argv);
    if (parsed.options.version) {
      printStdout(`yanhuo ${CLI_VERSION}`);
      return 0;
    }

    if (parsed.command === "help") {
      const positionals = parseCommandArgs(parsed.args).positionals;
      if (positionals.length > 1) throw new CliUsageError("help accepts at most one command");
      printStdout(commandHelp(positionals[0] ?? ""));
      return 0;
    }

    if (parsed.options.help) {
      printStdout(commandHelp(parsed.command));
      return 0;
    }

    switch (parsed.command) {
      case "":
        return await interactiveCommand(parsed, false);
      case "run":
        return await runTaskCommand(parsed);
      case "resume": {
        const positionals = parseCommandArgs(parsed.args).positionals;
        if (positionals.length > 1) throw new CliUsageError("resume accepts at most one session id");
        return await interactiveCommand({ ...parsed, args: positionals }, true);
      }
      case "sessions":
        return await sessionsCommand(parsed);
      case "models":
        return await modelsCommand(parsed);
      case "init":
      case "provider":
        return await providerCommand(parsed);
      case "providers":
        return await providersCommand(parsed);
      case "config":
        return await configCommand(parsed);
      case "doctor":
        return await doctorCommand(parsed);
      case "install":
        return await installCommand(parsed);
      case "uninstall":
        return await uninstallCommand(parsed);
      case "acp":
        return await acpCommand(parsed);
      case "daemon":
        return await daemonCommand(parsed);
      case "ps":
        return await psCommand(parsed);
      case "attach":
        return await attachCommand(parsed);
      case "checkpoints":
        return await checkpointsCommand(parsed);
      case "rewind":
        return await rewindCommand(parsed);
      case "skills":
        return await skillsCommand(parsed);
      case "mcp":
        return await mcpCommand(parsed);
      case "memory":
        return await memoryCommand(parsed);
      default:
        throw new CliUsageError(`unknown command: ${parsed.command}`);
    }
  } catch (error) {
    const usage = error instanceof CliUsageError;
    printStderr(`error: ${errorMessage(error)}`);
    if (usage) printStderr("Run 'yanhuo --help' for usage.");
    return usage ? 2 : 1;
  }
}

let cliStarted = false;

export function runCli(argv: string[] = process.argv.slice(2)): void {
  if (cliStarted) return;
  cliStarted = true;
  main(argv).then(
    (code) => {
      process.exitCode = cliOutputClosed() ? 0 : code;
    },
    (error) => {
      printStderr(`fatal: ${errorMessage(error)}`);
      process.exitCode = 1;
    },
  );
}

function isDirectEntry(): boolean {
  const invoked = process.argv[1];
  if (!invoked) return false;
  try {
    const currentFile = fileURLToPath(import.meta.url);
    if (/[\\/](?:~BUN|\$bunfs)[\\/]/i.test(currentFile)) return false;
    const resolvedInvoked = path.resolve(invoked);
    if (pathsEqual(resolvedInvoked, currentFile)) return true;
    const realInvoked = realpathSafe(resolvedInvoked);
    const realCurrent = realpathSafe(currentFile);
    return Boolean(realInvoked && realCurrent && pathsEqual(realInvoked, realCurrent));
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  runCli();
}
