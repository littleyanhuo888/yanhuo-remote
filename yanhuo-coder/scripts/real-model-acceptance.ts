import {
  parseRealModelAcceptanceArgs,
  runRealModelAcceptance,
} from "./real-model-acceptance-lib";

function usage(): string {
  return [
    "Yanhuo Coder real-model acceptance script",
    "",
    "Usage:",
    "  bun scripts/real-model-acceptance.ts --yes [options]",
    "",
    "Options:",
    "  --yes                       Explicitly authorize provider calls (or set YANHUO_REAL_MODEL_ACCEPTANCE=YES)",
    "  --home <dir>                Source Yanhuo home to read sanitized provider credentials from (never modified)",
    "  --cwd <dir>                 Parent directory under which an exclusive temp workspace subdirectory is created",
    "  --binary <file>             Compiled yanhuo binary to test instead of apps/cli/src/main.ts",
    "  --provider <id>             Provider id for bare model names/defaults",
    "  --model <model>             Model id or provider::model (enforced identically on CLI run, CLI resume, and ACP)",
    "  --effort <level>            Reasoning effort: off|low|medium|high|xhigh|max",
    "  --max-steps <n>             Per-process step budget enforced across CLI and ACP (default: 8)",
    "  --max-total-tokens <n>      Cumulative token budget enforced across CLI and ACP (default: 60000)",
    "  --protocol-version <1|2>    ACP protocol version to negotiate (default: 2)",
    "  --timeout-ms <ms>           Per-turn timeout in milliseconds (default: 120000)",
    "  --evidence-dir <dir>        Write redacted report.json and events.redacted.json (zero secrets/keys)",
    "  --keep-temp                 Keep the exclusive temporary workspace/home created by this run",
    "  --help                      Show this help",
  ].join("\n");
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(usage());
    process.exit(0);
  }
  const options = parseRealModelAcceptanceArgs(argv);
  if (!options.yes && process.env.YANHUO_REAL_MODEL_ACCEPTANCE !== "YES") {
    console.error("Real model acceptance can consume paid inference quota.");
    console.error("Re-run with --yes or set YANHUO_REAL_MODEL_ACCEPTANCE=YES after explicit authorization.");
    process.exit(2);
  }

  console.error([
    "Real model acceptance plan (quota-consuming):",
    `  provider: ${options.provider ?? "from model or active config"}`,
    `  model: ${options.model ?? "active configured model"}`,
    `  effort: ${options.effort ?? "default for selected model"}`,
    `  protocol version: ACP v${options.protocolVersion}`,
    `  budgets: maxSteps=${options.maxSteps}, maxTotalTokens=${options.maxTotalTokens}`,
    "  isolation: exclusive temporary workspace subdirectory + sanitized temp home (hooks/MCP/memory stripped)",
    "  permissions: minimal scoped rules + default mode (bypassPermissions is forbidden)",
    "  consistency: CLI run, CLI resume, and ACP must use the exact same provider, model, effort, and budgets",
    "  secrets: API keys and auth headers are never printed or written into reports/evidence",
  ].join("\n"));

  const report = await runRealModelAcceptance(options);
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
});
