import path from "node:path";
import { benchmarkTasks } from "../tests/benchmarks/tasks";
import {
  RealModeAuthorizationError,
  renderBenchmarkSummary,
  runCodingBenchmark,
  writeBenchmarkReport,
  type CodingBenchmarkOptions,
} from "../tests/benchmarks/runner";

interface CliOptions extends CodingBenchmarkOptions {
  report?: string;
  list?: boolean;
  help?: boolean;
}

function usage(): string {
  return `Yanhuo Coder coding benchmark harness (draft target 0.2.0)

Usage:
  bun scripts/coding-benchmark.ts [options]
  bun run benchmark -- [options]

Options:
  --mode <mock|real>          Execution mode (default: mock)
  --tasks <A,B,...>           Task IDs to run (default: full suite A-G)
  --task <id>                 Add one task ID; may be repeated
  --include-unimplemented     Include any unimplemented tasks as skipped rows (default: true; any skipped required task sets overallPass=false)
  --report <file>             JSON report path (default: dist/coding-benchmark-<mode>-report.json)
  --work-root <dir>           Parent directory for generated temporary projects
  --keep-workspaces           Keep generated workspaces and homes after the run
  --timeout-ms <ms>           Per-task timeout in ms (default: 60000 mock, 180000 real)
  --binary <file>             Use a compiled yanhuo binary instead of apps/cli/src/main.ts
  --list                      List the task catalog and exit
  --help                      Show this help

Real mode only (locked by default):
  --yes                       Explicitly authorize real provider calls/quota use
  --home <dir>                Use a prepared Yanhuo home containing provider config
  --model <provider::model>   Override the model passed to the CLI/ACP

Real mode refuses to run unless --yes is present or YANHUO_CODING_BENCHMARK_REAL=YES.
Without --home, real mode requires provider injection through YANHUO_CODER_PROVIDERS,
YANHUO_CODER_PROVIDERS_PATH, YANHUO_MODEL_PROXY_PROVIDERS, or YANHUO_MODEL_PROXY_PROVIDERS_PATH.

Mock mode is a harness/self-test mode. Its scripted responses must never be reported as real model scores.
Reports record coverageRate, executedSuccessRate, and overallPass separately; overallPass is false whenever any required task is skipped or failed.`;
}

function valueAfter(argv: string[], index: number, flag: string): { value: string; nextIndex: number } {
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`missing value for ${flag}`);
  return { value, nextIndex: index + 1 };
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {};
  const taskIds: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--") continue;
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--list") options.list = true;
    else if (arg === "--yes") options.yes = true;
    else if (arg === "--keep-workspaces") options.keepWorkspaces = true;
    else if (arg === "--include-unimplemented") options.includeUnimplemented = true;
    else if (arg === "--mode") {
      const parsed = valueAfter(argv, index, arg);
      if (parsed.value !== "mock" && parsed.value !== "real") throw new Error("--mode must be mock or real");
      options.mode = parsed.value;
      index = parsed.nextIndex;
    } else if (arg === "--tasks") {
      const parsed = valueAfter(argv, index, arg);
      taskIds.push(...parsed.value.split(",").map((row) => row.trim()).filter(Boolean));
      index = parsed.nextIndex;
    } else if (arg === "--task") {
      const parsed = valueAfter(argv, index, arg);
      taskIds.push(parsed.value);
      index = parsed.nextIndex;
    } else if (arg === "--report") {
      const parsed = valueAfter(argv, index, arg);
      options.report = parsed.value;
      index = parsed.nextIndex;
    } else if (arg === "--work-root") {
      const parsed = valueAfter(argv, index, arg);
      options.workRoot = parsed.value;
      index = parsed.nextIndex;
    } else if (arg === "--home") {
      const parsed = valueAfter(argv, index, arg);
      options.home = parsed.value;
      index = parsed.nextIndex;
    } else if (arg === "--model") {
      const parsed = valueAfter(argv, index, arg);
      options.model = parsed.value;
      index = parsed.nextIndex;
    } else if (arg === "--binary") {
      const parsed = valueAfter(argv, index, arg);
      options.binary = parsed.value;
      index = parsed.nextIndex;
    } else if (arg === "--timeout-ms") {
      const parsed = valueAfter(argv, index, arg);
      options.timeoutMs = Number(parsed.value);
      index = parsed.nextIndex;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (taskIds.length) options.taskIds = taskIds;
  if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 5000)) {
    throw new Error("--timeout-ms must be a number of at least 5000");
  }
  return options;
}

function printCatalog(): void {
  for (const task of benchmarkTasks) {
    const state = task.implemented ? "implemented" : "placeholder/skipped";
    console.log(`${task.id}  ${state.padEnd(20)} ${task.title}`);
    console.log(`   ${task.capability}`);
    if (task.implementationNote) console.log(`   note: ${task.implementationNote}`);
  }
}

async function main(): Promise<number> {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log(usage());
      return 0;
    }
    if (options.list) {
      printCatalog();
      return 0;
    }
    const mode = options.mode ?? "mock";
    const reportPath = path.resolve(options.report ?? path.join("dist", `coding-benchmark-${mode}-report.json`));
    const report = await runCodingBenchmark(options);
    writeBenchmarkReport(report, reportPath);
    console.log(renderBenchmarkSummary(report));
    console.log(`report: ${reportPath}`);
    if (!report.ok || !report.summary.overallPass) {
      console.error("benchmark did not pass overall (failed or skipped required tasks); inspect summary, verification.checks, unexpectedChanges, stdoutTail, and stderrTail in the JSON report");
      return 1;
    }
    return 0;
  } catch (error) {
    if (error instanceof RealModeAuthorizationError) {
      console.error(error.message);
      return 2;
    }
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    console.error("run with --help for usage");
    return 2;
  }
}

if (import.meta.main) {
  main().then((code) => {
    process.exitCode = code;
  }, (error) => {
    console.error(`fatal: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  });
}
