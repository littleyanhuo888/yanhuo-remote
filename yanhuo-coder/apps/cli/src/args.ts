import { YANHUO_VERSION, type PermissionMode, type ReasoningEffort } from "../../../packages/shared/src/index";

export const CLI_VERSION = YANHUO_VERSION;

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

export interface GlobalOptions {
  cwd?: string;
  home?: string;
  model?: string;
  provider?: string;
  session?: string;
  permissionMode?: PermissionMode;
  effort?: ReasoningEffort;
  title?: string;
  maxSteps?: number;
  maxTotalTokens?: number;
  json: boolean;
  verbose: boolean;
  help: boolean;
  version: boolean;
}

export interface ParsedInvocation {
  command: string;
  args: string[];
  options: GlobalOptions;
}

export interface ParsedCommandArgs {
  positionals: string[];
  flags: Map<string, true>;
}

const GLOBAL_VALUE_FLAGS = new Map<string, keyof GlobalOptions>([
  ["--cwd", "cwd"],
  ["--home", "home"],
  ["--model", "model"],
  ["--provider", "provider"],
  ["--session", "session"],
  ["--permission-mode", "permissionMode"],
  ["--effort", "effort"],
  ["--title", "title"],
  ["--max-steps", "maxSteps"],
  ["--max-total-tokens", "maxTotalTokens"],
]);

const GLOBAL_BOOLEAN_FLAGS = new Map<string, keyof GlobalOptions>([
  ["--json", "json"],
  ["--verbose", "verbose"],
  ["--help", "help"],
  ["--version", "version"],
]);

const PERMISSION_MODES = new Set<PermissionMode>(["plan", "default", "acceptEdits", "bypassPermissions"]);
const EFFORTS = new Set<ReasoningEffort>(["off", "low", "medium", "high", "xhigh", "max"]);

export function parsePermissionMode(value: string): PermissionMode {
  const normalized = value.trim() as PermissionMode;
  if (!PERMISSION_MODES.has(normalized)) {
    throw new CliUsageError(`invalid permission mode "${value}"; expected plan, default, acceptEdits, or bypassPermissions`);
  }
  return normalized;
}

export function parseReasoningEffort(value: string): ReasoningEffort {
  const normalized = value.trim() as ReasoningEffort;
  if (!EFFORTS.has(normalized)) {
    throw new CliUsageError(`invalid reasoning effort "${value}"; expected off, low, medium, high, xhigh, or max`);
  }
  return normalized;
}

function readOptionValue(argv: string[], index: number, name: string, inlineValue?: string): { value: string; nextIndex: number } {
  if (inlineValue !== undefined) {
    if (!inlineValue) throw new CliUsageError(`missing value for ${name}`);
    return { value: inlineValue, nextIndex: index };
  }
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) throw new CliUsageError(`missing value for ${name}`);
  return { value, nextIndex: index + 1 };
}

function assignGlobalOption(options: GlobalOptions, key: keyof GlobalOptions, value: string | boolean): void {
  switch (key) {
    case "cwd":
    case "home":
    case "model":
    case "provider":
    case "session":
    case "title":
      options[key] = String(value);
      return;
    case "maxSteps":
    case "maxTotalTokens": {
      const numeric = Number(value);
      if (!Number.isFinite(numeric) || numeric < 1) throw new CliUsageError(`${key === "maxSteps" ? "--max-steps" : "--max-total-tokens"} must be a positive number`);
      options[key] = Math.floor(numeric);
      return;
    }
    case "permissionMode":
      options.permissionMode = parsePermissionMode(String(value));
      return;
    case "effort":
      options.effort = parseReasoningEffort(String(value));
      return;
    case "json":
    case "verbose":
    case "help":
    case "version":
      options[key] = Boolean(value);
      return;
  }
}

export function parseArgv(argv: string[]): ParsedInvocation {
  const options: GlobalOptions = { json: false, verbose: false, help: false, version: false };
  const args: string[] = [];
  let command = "";
  let positionalOnly = false;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (positionalOnly) {
      if (!command) command = token;
      else args.push(token);
      continue;
    }
    if (token === "--") {
      positionalOnly = true;
      args.push(token);
      continue;
    }
    if (token === "-h") {
      options.help = true;
      continue;
    }
    if (token === "-V") {
      options.version = true;
      continue;
    }
    if (token === "-v") {
      options.verbose = true;
      continue;
    }
    if (token.startsWith("--")) {
      const equals = token.indexOf("=");
      const flag = equals >= 0 ? token.slice(0, equals) : token;
      const inlineValue = equals >= 0 ? token.slice(equals + 1) : undefined;
      const booleanKey = GLOBAL_BOOLEAN_FLAGS.get(flag);
      if (booleanKey) {
        if (inlineValue !== undefined) throw new CliUsageError(`${flag} does not accept a value`);
        assignGlobalOption(options, booleanKey, true);
        continue;
      }
      const valueKey = GLOBAL_VALUE_FLAGS.get(flag);
      if (valueKey) {
        const parsed = readOptionValue(argv, index, flag, inlineValue);
        assignGlobalOption(options, valueKey, parsed.value);
        index = parsed.nextIndex;
        continue;
      }
      if (!command) throw new CliUsageError(`unknown global option: ${flag}`);
      args.push(token);
      continue;
    }
    if (!command) command = token;
    else args.push(token);
  }
  return { command, args, options };
}

export function parseCommandArgs(argv: string[], allowedBooleanFlags: readonly string[] = []): ParsedCommandArgs {
  const allowed = new Set(allowedBooleanFlags);
  const flags = new Map<string, true>();
  const positionals: string[] = [];
  let positionalOnly = false;
  for (const token of argv) {
    if (positionalOnly) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      positionalOnly = true;
      continue;
    }
    if (token.startsWith("--")) {
      if (!allowed.has(token)) throw new CliUsageError(`unknown option for this command: ${token}`);
      flags.set(token, true);
      continue;
    }
    positionals.push(token);
  }
  return { positionals, flags };
}

export function assertNoUnknownOptions(parsed: ParsedInvocation): void {
  for (const token of parsed.args) {
    if (token === "--") return;
    if (token.startsWith("--")) throw new CliUsageError(`unknown option for ${parsed.command || "interactive"}: ${token}`);
  }
}

export function generalHelp(): string {
  return `Yanhuo Coder ${CLI_VERSION}

Usage:
  yanhuo                         Start interactive mode
  yanhuo run [options] <task>    Run one task and exit
  yanhuo resume [session-id]     Resume a session interactively
  yanhuo sessions [list]         List sessions
  yanhuo models [--discover]     List configured or discovered models
  yanhuo init                    Configure a provider and default model
  yanhuo provider add [id]       Add a provider securely
  yanhuo provider list           List configured providers
  yanhuo provider use <id>       Select a provider
  yanhuo provider remove <id>    Remove a provider
  yanhuo config get|set <key> [value]  providerId, model, reasoningEffort
  yanhuo providers               List configured providers
  yanhuo config [show|path]      Print redacted effective configuration
  yanhuo doctor                  Diagnose installation, PATH, and configuration
  yanhuo install [options]       Install binary to ~/.yanhuo-coder/bin and register PATH
  yanhuo uninstall [options]     Remove installed binary and clean PATH entry
  yanhuo acp [--daemon]           Run Agent Client Protocol over stdio (direct or daemon-backed)
  yanhuo daemon start|stop|status|restart  Manage the persistent session daemon
  yanhuo ps                      List daemon sessions
  yanhuo attach <session-id>     Attach to a live daemon session
  yanhuo checkpoints [session]   List turn workspace checkpoints
  yanhuo rewind <session> <turn> Rewind workspace files to a turn checkpoint
  yanhuo skills [list]           List discovered skills
  yanhuo mcp [list]              List configured MCP servers
  yanhuo memory [show|path|add-user|forget-user|add-project|forget-project]
  yanhuo help [command]          Show help

Global options:
  --cwd <dir>                    Workspace directory
  --home <dir>                   Config/data directory (overrides YANHUO_CODER_HOME and ~/.yanhuo-coder)
  --model <model>                Model id, alias, or provider::model
  --provider <id>                Provider id for bare model names/defaults
  --session <id>                 Resume/use an existing session
  --permission-mode <mode>       plan, default, acceptEdits, bypassPermissions
  --effort <level>               off, low, medium, high, xhigh, max
  --title <title>                Title for a newly created session
  --max-steps <n>                Maximum model/tool loop steps for one task
  --max-total-tokens <n>         Maximum cumulative session token budget
  --json                         Emit machine-readable JSON output
  --verbose                      Show diagnostic details
  -h, --help                     Show help
  -V, --version                  Show version`;
}

const COMMAND_HELP: Record<string, string> = {
  run: `yanhuo run [options] <task>

Run one agent turn/task non-interactively. If no task argument is present, the prompt is read from piped stdin.
Useful options: --cwd, --model, --provider, --session, --permission-mode, --effort, --json, --verbose.
Exit codes: 0 success, 1 error/max-step failure, 2 usage error, 130 cancelled.`,
  resume: `yanhuo resume [session-id] [options]

Open interactive mode with an existing session. Without a session id, the newest session for --cwd is selected.`,
  sessions: `yanhuo sessions [list] [--json]

List sessions belonging to the selected workspace.`,
  models: `yanhuo models [--discover] [--provider <id>] [--json]

List configured models. --discover queries provider model endpoints when supported; discovery failures are explicit.`,
  providers: `yanhuo providers [--json]

List configured providers with credentials and header values redacted.`,
  init: "yanhuo init [id] [baseUrl] [model] [protocol] (API key via masked prompt or YANHUO_INIT_API_KEY)",
  provider: "yanhuo provider add [id] [baseUrl] [model] [protocol] | list | use <id> | remove <id>",
  config: `yanhuo config [get|set|show|path] [--json]

Print the redacted effective configuration or the configuration file path.`,
  doctor: `yanhuo doctor [--cwd <dir>] [--home <dir>] [--json]

Check workspace, config/session directories (existing vs first-run initialized), PATH registration, provider selection, session store, and local provider reachability.
Config directory precedence: --home > YANHUO_CODER_HOME > ~/.yanhuo-coder.`,
  install: `yanhuo install [--bin-dir <dir>] [--no-path] [--dry-run] [--json]

Install the compiled yanhuo binary to ~/.yanhuo-coder/bin (default) and register it on PATH.
Windows: idempotently updates User PATH and broadcasts WM_SETTINGCHANGE.
Linux/macOS: idempotently updates ~/.zshrc, ~/.bashrc, or ~/.profile based on $SHELL.
Standalone scripts are also available at scripts/install.ps1 and scripts/install.sh.`,
  uninstall: `yanhuo uninstall [--bin-dir <dir>] [--no-path] [--dry-run] [--json]

Remove the installed yanhuo binary from ~/.yanhuo-coder/bin (or --bin-dir) and clean the PATH entry.`,
  daemon: `yanhuo daemon start|stop|status|restart [--foreground|--background]

Manage the persistent local session daemon. start defaults to foreground; use --background for a detached local process.`,
  ps: `yanhuo ps [--json]

List sessions known to the running daemon.`,
  attach: `yanhuo attach <session-id> [--no-live] [--json]

Attach to a daemon session, replay events, send prompts, steer, and answer approvals.`,
  checkpoints: `yanhuo checkpoints [session-id] [--json]

List turn-level workspace checkpoints for a session.`,
  rewind: `yanhuo rewind <session-id> <turn-id> [--dry-run] [--force] [--truncate-messages] [--no-restore-files]

Rewind workspace files to the checkpoint captured before a turn. Conflicting external modifications refuse the rewind unless --force is explicit.`,
  acp: `yanhuo acp [--cwd <dir>]

Run the native Agent Client Protocol JSON-RPC server on stdin/stdout. Diagnostics go to stderr only.`,
  skills: `yanhuo skills [list] [--json]

List user and project skills discovered from SKILL.md roots.`,
  mcp: `yanhuo mcp [list] [--json]

List configured MCP servers with secret env/header values redacted.`,
  memory: `yanhuo memory [show|path] [--json]
       yanhuo memory add-user <preference text>
       yanhuo memory forget-user <preference text>
       yanhuo memory add-project <fact|decision|preference> <text>
       yanhuo memory forget-project <fact|decision|preference> <text>

Show memory contents, print the editable Markdown memory path, or add/delete structured memory entries.`,
  interactive: `yanhuo [options]

Start interactive mode. Commands: /help /model /models /clear /compact /context /usage /sessions /resume /permissions /status /exit.`,
};

export function commandHelp(command: string): string {
  if (!command) return generalHelp();
  const normalized = command.trim().toLowerCase();
  if (normalized === "help") return generalHelp();
  return COMMAND_HELP[normalized] ?? `${generalHelp()}\n\nNo detailed help is available for unknown command: ${command}`;
}
