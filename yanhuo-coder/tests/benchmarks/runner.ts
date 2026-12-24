import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openAiChatTextSse, openAiChatToolCallSse, startMockModelServer } from "../helpers/mockModelServer";
import { AcpTestClient } from "../helpers/acpClient";
import { runAcpPromptTurn } from "../../scripts/real-model-acceptance-lib";
import { stableStringify } from "../../packages/shared/src/index";
import { benchmarkTasks, findBenchmarkTask } from "./tasks";
import {
  diffWorkspaces,
  evaluateChangePolicy,
  publicFileChange,
  snapshotFingerprint,
  snapshotWorkspace,
  type PolicyEvaluation,
} from "./workspaceAudit";
import {
  check,
  type BenchmarkCheck,
  type BenchmarkCommandResult,
  type BenchmarkMode,
  type BenchmarkSummary,
  type BenchmarkTask,
  type CancelResumeAudit,
} from "./types";
import { commandResultSummary, createVerificationContext, runProcessCapture } from "./verify";

const repositoryRoot = path.resolve(import.meta.dirname, "..", "..");
const cliEntrypoint = path.join(repositoryRoot, "apps", "cli", "src", "main.ts");
const outputTailLimit = 5000;

export class RealModeAuthorizationError extends Error {
  constructor() {
    super("real benchmark mode is locked; re-run with --yes or set YANHUO_CODING_BENCHMARK_REAL=YES after explicit authorization");
    this.name = "RealModeAuthorizationError";
  }
}

export interface CodingBenchmarkOptions {
  mode?: BenchmarkMode;
  taskIds?: string[];
  includeUnimplemented?: boolean;
  workRoot?: string;
  keepWorkspaces?: boolean;
  yes?: boolean;
  home?: string;
  model?: string;
  binary?: string;
  timeoutMs?: number;
  /** Optional custom task list for deterministic harness tests (defaults to catalog tasks A-G). */
  tasksOverride?: BenchmarkTask[];
}

export interface BenchmarkCliReport {
  exitCode: number | null;
  timedOut: boolean;
  stopReason?: string;
  sessionId?: string;
  error?: string;
}

export interface BenchmarkToolInvocation {
  name: string;
  input?: unknown;
  isError: boolean;
  outputTail?: string;
}

export interface BenchmarkMetrics {
  modelRequests: number;
  modelRequestSource: "mock-server" | "usage-events-heuristic" | "acp-session-meta" | "not-run";
  toolCalls: number;
  toolCallsByName: Record<string, number>;
  failedToolCalls: number;
  repeatedToolCalls: number;
  repeatedToolSignatures: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  tokenUsageSource: "cli-result" | "summed-step-usage" | "session-meta" | "none";
  filesAdded: number;
  filesModified: number;
  filesDeleted: number;
  changedFileCount: number;
  unexpectedChangeCount: number;
}

export interface BenchmarkTaskReport {
  id: string;
  title: string;
  capability: string;
  status: "passed" | "failed" | "skipped";
  implemented: boolean;
  orchestration: string;
  skipReason?: string;
  workspace: string;
  fixtureFingerprint?: string;
  durationMs: number;
  cli?: BenchmarkCliReport;
  cancelResume?: CancelResumeAudit;
  metrics?: BenchmarkMetrics;
  toolInvocations?: BenchmarkToolInvocation[];
  verification?: {
    passed: boolean;
    checks: BenchmarkCheck[];
  };
  changes?: Array<ReturnType<typeof publicFileChange>>;
  unexpectedChanges?: string[];
  stdoutTail?: string;
  stderrTail?: string;
}

export interface CodingBenchmarkReport {
  schemaVersion: 2;
  benchmark: "yanhuo-coder-coding-benchmark";
  targetVersion: "0.2.0";
  generatedAt: string;
  mode: BenchmarkMode;
  ok: boolean;
  environment: {
    platform: string;
    arch: string;
    runtime: string;
    cliVersion: string;
  };
  execution: {
    cliLauncher: "source" | "binary";
    permissionMode: "bypassPermissions";
    timeoutMs: number;
    model?: string;
  };
  summary: BenchmarkSummary;
  notes: string[];
  workRoot: string;
  workspacesKept: boolean;
  tasks: BenchmarkTaskReport[];
}

interface JsonEvent {
  type?: unknown;
  name?: unknown;
  input?: unknown;
  isError?: unknown;
  usage?: unknown;
  stepUsage?: unknown;
  stopReason?: unknown;
  sessionId?: unknown;
  error?: unknown;
  [key: string]: unknown;
}

interface CancelResumeMockController {
  task: BenchmarkTask;
  workspace: string;
  phase: "turn1" | "turn2";
  turn2Index: number;
  pauseTriggered: boolean;
  pauseReached: Promise<void>;
  markPauseReached: () => void;
  releasePause: () => void;
  pauseReleased: Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function tail(text: string, max = outputTailLimit): string {
  const clean = text.trimEnd();
  return clean.length > max ? `${clean.slice(-max)}\n… [tail truncated]` : clean;
}

function writeMockProviderConfig(home: string, baseUrl: string): void {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
    version: 3,
    active: { providerId: "benchmark-mock", model: "mock-coder", reasoningEffort: "medium" },
    providers: [{
      id: "benchmark-mock",
      name: "Benchmark mock provider",
      protocol: "openai-chat",
      baseUrl,
      apiKey: "benchmark-mock-key",
      defaultModel: "mock-coder",
      maxRetries: 0,
      models: [{
        id: "mock-coder",
        label: "Benchmark scripted mock",
        contextWindow: 128000,
        maxOutputTokens: 8192,
        supportsReasoning: false,
        supportsTools: true,
        supportsParallelToolCalls: true,
      }],
    }],
    mcpServers: {},
    permissionDefaults: { mode: "bypassPermissions", allow: [], deny: [], ask: [] },
    hooks: [],
    memory: { enabled: false, projectFiles: false },
    trustedProjects: [],
    ui: { theme: "system", showReasoning: false },
  }, null, 2));
}

const MOCK_STRIPPED_ENV_KEYS = [
  "YANHUO_CODER_PROVIDERS",
  "YANHUO_CODER_PROVIDERS_PATH",
  "YANHUO_MODEL_PROXY_PROVIDERS",
  "YANHUO_MODEL_PROXY_PROVIDERS_PATH",
  "YANHUO_PROVIDERS_REVISION",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_API_BASE",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "DEEPSEEK_API_KEY",
  "OPENROUTER_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
];

function stripProviderInjection(env: NodeJS.ProcessEnv): void {
  for (const key of MOCK_STRIPPED_ENV_KEYS) delete env[key];
}

function providerInjectionPresent(env: NodeJS.ProcessEnv): boolean {
  return Boolean(
    env.YANHUO_CODER_PROVIDERS?.trim() ||
    env.YANHUO_CODER_PROVIDERS_PATH?.trim() ||
    env.YANHUO_MODEL_PROXY_PROVIDERS?.trim() ||
    env.YANHUO_MODEL_PROXY_PROVIDERS_PATH?.trim(),
  );
}

function childEnv(home: string, stripInjection: boolean): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NO_COLOR: "1",
    YANHUO_CODER_HOME: home,
  };
  if (stripInjection) {
    stripProviderInjection(env);
    const isolatedUserHome = path.join(path.dirname(home), "isolated-user-home");
    fs.mkdirSync(isolatedUserHome, { recursive: true });
    env.HOME = isolatedUserHome;
    env.USERPROFILE = isolatedUserHome;
  }
  return env;
}

function assistantCount(body: unknown): number {
  if (!isRecord(body) || !Array.isArray(body.messages)) return 0;
  return body.messages.filter((message) => isRecord(message) && message.role === "assistant").length;
}

function usageForMockReply(request: { rawBody: string }, completionText: string): { prompt_tokens: number; completion_tokens: number } {
  return {
    prompt_tokens: Math.max(1, Math.ceil(request.rawBody.length / 4)),
    completion_tokens: Math.max(1, Math.ceil(completionText.length / 4)),
  };
}

function parseJsonEvents(stdout: string): { events: JsonEvent[]; errors: string[] } {
  const events: JsonEvent[] = [];
  const errors: string[] = [];
  const lines = stdout.split(/\r?\n/).filter((line) => line.trim());
  for (const [index, line] of lines.entries()) {
    try {
      const parsed = JSON.parse(line) as unknown;
      if (isRecord(parsed)) events.push(parsed as JsonEvent);
      else errors.push(`line ${index + 1}: JSON value is not an object`);
    } catch (error) {
      errors.push(`line ${index + 1}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { events, errors };
}

function numericUsage(value: unknown): { inputTokens: number; outputTokens: number; totalTokens: number } | null {
  if (!isRecord(value)) return null;
  const inputTokens = typeof value.inputTokens === "number" && Number.isFinite(value.inputTokens) ? value.inputTokens : 0;
  const outputTokens = typeof value.outputTokens === "number" && Number.isFinite(value.outputTokens) ? value.outputTokens : 0;
  const totalTokens = typeof value.totalTokens === "number" && Number.isFinite(value.totalTokens) ? value.totalTokens : inputTokens + outputTokens;
  if (!inputTokens && !outputTokens && !totalTokens) return null;
  return { inputTokens, outputTokens, totalTokens };
}

function capJsonValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return value.length > 1200 ? `${value.slice(0, 1200)}…[truncated]` : value;
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (depth >= 5) return "[max-depth]";
  if (Array.isArray(value)) {
    const rows = value.slice(0, 30).map((row) => capJsonValue(row, depth + 1));
    return value.length > 30 ? [...rows, `[${value.length - 30} more items]`] : rows;
  }
  if (isRecord(value)) {
    const entries = Object.entries(value).slice(0, 40);
    const out: Record<string, unknown> = {};
    for (const [key, row] of entries) out[key] = capJsonValue(row, depth + 1);
    if (Object.keys(value).length > 40) out.__truncatedKeys = Object.keys(value).length - 40;
    return out;
  }
  return String(value);
}

function toolInvocationsFromEvents(events: JsonEvent[]): BenchmarkToolInvocation[] {
  return events
    .filter((event) => event.type === "tool.completed")
    .map((event) => {
      const invocation: BenchmarkToolInvocation = {
        name: typeof event.name === "string" ? event.name : "<unknown>",
        isError: event.isError === true,
      };
      if (event.input !== undefined) invocation.input = capJsonValue(event.input);
      if (typeof event.output === "string" && event.output.trim()) {
        invocation.outputTail = tail(event.output, 700);
      }
      return invocation;
    });
}

function metricsFromToolInvocations(
  invocations: BenchmarkToolInvocation[],
  modelRequests: number,
  modelRequestSource: BenchmarkMetrics["modelRequestSource"],
  usage: { inputTokens: number; outputTokens: number; totalTokens: number } | null,
  tokenUsageSource: BenchmarkMetrics["tokenUsageSource"],
  files: {
    added: number;
    modified: number;
    deleted: number;
    changedFileCount: number;
    unexpectedChangeCount: number;
  },
): BenchmarkMetrics {
  const toolCallsByName: Record<string, number> = {};
  const repeatCounts = new Map<string, number>();
  let failedToolCalls = 0;
  for (const inv of invocations) {
    toolCallsByName[inv.name] = (toolCallsByName[inv.name] ?? 0) + 1;
    if (inv.isError) failedToolCalls += 1;
    const signature = `${inv.name}:${stableStringify(inv.input ?? {})}`;
    repeatCounts.set(signature, (repeatCounts.get(signature) ?? 0) + 1);
  }
  const repeats = [...repeatCounts.values()].filter((count) => count > 1);
  const repeatedToolCalls = repeats.reduce((total, count) => total + count - 1, 0);

  return {
    modelRequests,
    modelRequestSource,
    toolCalls: invocations.length,
    toolCallsByName: Object.fromEntries(Object.entries(toolCallsByName).sort(([a], [b]) => a.localeCompare(b))),
    failedToolCalls,
    repeatedToolCalls,
    repeatedToolSignatures: repeats.length,
    inputTokens: usage?.inputTokens ?? 0,
    outputTokens: usage?.outputTokens ?? 0,
    totalTokens: usage?.totalTokens ?? 0,
    tokenUsageSource,
    filesAdded: files.added,
    filesModified: files.modified,
    filesDeleted: files.deleted,
    changedFileCount: files.changedFileCount,
    unexpectedChangeCount: files.unexpectedChangeCount,
  };
}

function metricsFromEvents(
  events: JsonEvent[],
  modelRequests: number,
  modelRequestSource: BenchmarkMetrics["modelRequestSource"],
  files: {
    added: number;
    modified: number;
    deleted: number;
    changedFileCount: number;
    unexpectedChangeCount: number;
  },
): BenchmarkMetrics {
  const invocations = toolInvocationsFromEvents(events);
  let usage: { inputTokens: number; outputTokens: number; totalTokens: number } | null = null;
  let tokenUsageSource: BenchmarkMetrics["tokenUsageSource"] = "none";
  const resultUsage = numericUsage(events.find((event) => event.type === "result")?.usage);
  if (resultUsage) {
    usage = resultUsage;
    tokenUsageSource = "cli-result";
  } else {
    let inputTokens = 0;
    let outputTokens = 0;
    let totalTokens = 0;
    let found = false;
    for (const event of events.filter((row) => row.type === "usage.updated")) {
      const step = numericUsage(event.stepUsage);
      if (!step) continue;
      inputTokens += step.inputTokens;
      outputTokens += step.outputTokens;
      totalTokens += step.totalTokens;
      found = true;
    }
    if (found) {
      usage = { inputTokens, outputTokens, totalTokens };
      tokenUsageSource = "summed-step-usage";
    }
  }
  return metricsFromToolInvocations(invocations, modelRequests, modelRequestSource, usage, tokenUsageSource, files);
}

function mockPostCount(requests: Array<{ method: string; url: string }>): number {
  return requests.filter((request) => request.method === "POST" && request.url.includes("/chat/completions")).length;
}

function selectTasks(
  catalog: BenchmarkTask[],
  taskIds: string[] | undefined,
  includeUnimplemented: boolean | undefined,
): BenchmarkTask[] {
  if (!taskIds?.length) {
    // Include all catalog tasks by default so skipped/unimplemented required tasks are
    // always accounted for and can never hide behind a 100% overall pass claim.
    return includeUnimplemented === false ? catalog.filter((task) => task.implemented) : [...catalog];
  }
  return taskIds.map((id) => {
    const normalized = id.trim().toUpperCase();
    const task = catalog.find((row) => row.id === normalized) ?? findBenchmarkTask(id);
    if (!task) throw new Error(`unknown benchmark task "${id}"; valid IDs: ${catalog.map((row) => row.id).join(", ")}`);
    return task;
  });
}

function cliInvocation(options: CodingBenchmarkOptions, task: BenchmarkTask, home: string, workspace: string): { command: string; args: string[] } {
  const cliArgs = [
    "run",
    task.prompt,
    "--home",
    home,
    "--cwd",
    workspace,
    "--permission-mode",
    "bypassPermissions",
    "--json",
  ];
  if (options.mode === "real" && options.model) cliArgs.push("--model", options.model);
  if (options.binary) {
    return { command: path.resolve(options.binary), args: cliArgs };
  }
  return { command: process.execPath, args: [cliEntrypoint, ...cliArgs] };
}

function acpInvocation(options: CodingBenchmarkOptions, home: string, workspace: string): { command: string; args: string[] } {
  const acpArgs = ["acp", "--home", home, "--cwd", workspace];
  if (options.binary) {
    return { command: path.resolve(options.binary), args: acpArgs };
  }
  return { command: process.execPath, args: [cliEntrypoint, ...acpArgs] };
}

async function detectCliVersion(options: CodingBenchmarkOptions): Promise<string> {
  const command = options.binary ? path.resolve(options.binary) : process.execPath;
  const args = options.binary ? ["--version"] : [cliEntrypoint, "--version"];
  const result = await runProcessCapture(command, args, { cwd: repositoryRoot, timeoutMs: 10_000 });
  const match = result.stdout.trim().match(/^yanhuo\s+(.+)$/);
  if (result.exitCode === 0 && match?.[1]) return match[1].trim();
  return "unknown";
}

function timeoutFor(options: CodingBenchmarkOptions, mode: BenchmarkMode): number {
  return options.timeoutMs ?? (mode === "real" ? 180_000 : 60_000);
}

async function runCli(
  options: CodingBenchmarkOptions,
  mode: BenchmarkMode,
  task: BenchmarkTask,
  home: string,
  workspace: string,
  stripInjection: boolean,
): Promise<BenchmarkCommandResult> {
  const invocation = cliInvocation(options, task, home, workspace);
  return runProcessCapture(invocation.command, invocation.args, {
    cwd: repositoryRoot,
    env: childEnv(home, stripInjection),
    timeoutMs: timeoutFor(options, mode),
  });
}

function cliReport(result: BenchmarkCommandResult, events: JsonEvent[]): BenchmarkCliReport {
  const resultEvent = events.find((event) => event.type === "result");
  const report: BenchmarkCliReport = {
    exitCode: result.exitCode,
    timedOut: result.timedOut,
  };
  if (typeof resultEvent?.stopReason === "string") report.stopReason = resultEvent.stopReason;
  if (typeof resultEvent?.sessionId === "string") report.sessionId = resultEvent.sessionId;
  if (typeof resultEvent?.error === "string") report.error = resultEvent.error;
  else if (result.spawnError) report.error = result.spawnError;
  else if (result.timedOut) report.error = "CLI process timed out";
  return report;
}

function cliSucceeded(result: BenchmarkCommandResult, events: JsonEvent[]): boolean {
  const resultEvent = events.find((event) => event.type === "result");
  return result.exitCode === 0 && !result.timedOut && resultEvent?.stopReason === "end_turn";
}

function realModeHome(options: CodingBenchmarkOptions, workRoot: string): string {
  if (options.home?.trim()) return path.resolve(options.home);
  if (providerInjectionPresent(process.env)) return path.join(workRoot, "real-home");
  throw new Error(
    "real mode needs either --home pointing at a prepared Yanhuo provider config, or provider injection through YANHUO_CODER_PROVIDERS/YANHUO_CODER_PROVIDERS_PATH/YANHUO_MODEL_PROXY_PROVIDERS(_PATH)",
  );
}

function skippedTaskReport(task: BenchmarkTask, workspace: string, fixtureFingerprint?: string): BenchmarkTaskReport {
  return {
    id: task.id,
    title: task.title,
    capability: task.capability,
    status: "skipped",
    implemented: task.implemented,
    orchestration: task.orchestration ?? "single-turn",
    skipReason: task.implementationNote ?? "task is marked as not implemented",
    workspace,
    ...(fixtureFingerprint ? { fixtureFingerprint } : {}),
    durationMs: 0,
  };
}

function readSessionMetaUsage(home: string, sessionId: string): { inputTokens: number; outputTokens: number; totalTokens: number } | null {
  try {
    const metaPath = path.join(home, "sessions", sessionId, "meta.json");
    if (!fs.existsSync(metaPath)) return null;
    const raw = JSON.parse(fs.readFileSync(metaPath, "utf8")) as { usage?: unknown };
    return numericUsage(raw.usage);
  } catch {
    return null;
  }
}

export function computeBenchmarkSummary(
  tasks: BenchmarkTaskReport[],
  totalDurationMs: number,
  options: { totalTasks?: number; implementedTasks?: number } = {},
): BenchmarkSummary {
  const totalTasks = options.totalTasks ?? tasks.length;
  const implementedTasks = options.implementedTasks ?? tasks.filter((task) => task.implemented).length;
  const executed = tasks.filter((task) => task.status !== "skipped");
  const passed = executed.filter((task) => task.status === "passed").length;
  const failed = executed.filter((task) => task.status === "failed").length;
  const explicitSkipped = tasks.filter((task) => task.status === "skipped").length;
  const omittedRequired = Math.max(0, totalTasks - tasks.length);
  const tasksSkipped = explicitSkipped + omittedRequired;
  const coverageRate = totalTasks > 0 ? executed.length / totalTasks : 0;
  const executedSuccessRate = executed.length > 0 ? passed / executed.length : null;
  // Never report overall pass when any required task is skipped or failed.
  const overallPass =
    totalTasks > 0 &&
    tasksSkipped === 0 &&
    failed === 0 &&
    executed.length === totalTasks &&
    passed === totalTasks;

  const metricRows = executed.map((task) => task.metrics).filter((metrics): metrics is BenchmarkMetrics => Boolean(metrics));
  return {
    totalTasks,
    implementedTasks,
    tasksRequested: tasks.length,
    tasksRun: executed.length,
    tasksPassed: passed,
    tasksFailed: failed,
    tasksSkipped,
    coverageRate,
    executedSuccessRate,
    successRate: executedSuccessRate,
    overallPass,
    totalDurationMs,
    totalModelRequests: metricRows.reduce((total, row) => total + row.modelRequests, 0),
    totalToolCalls: metricRows.reduce((total, row) => total + row.toolCalls, 0),
    totalInputTokens: metricRows.reduce((total, row) => total + row.inputTokens, 0),
    totalOutputTokens: metricRows.reduce((total, row) => total + row.outputTokens, 0),
    totalTokens: metricRows.reduce((total, row) => total + row.totalTokens, 0),
    totalRepeatedToolCalls: metricRows.reduce((total, row) => total + row.repeatedToolCalls, 0),
    totalModifiedFiles: metricRows.reduce((total, row) => total + row.filesModified, 0),
    totalChangedFiles: metricRows.reduce((total, row) => total + row.changedFileCount, 0),
    totalUnexpectedChanges: metricRows.reduce((total, row) => total + row.unexpectedChangeCount, 0),
  };
}

function createCancelResumeController(task: BenchmarkTask, workspace: string): CancelResumeMockController {
  let markPauseReached!: () => void;
  const pauseReached = new Promise<void>((resolve) => {
    markPauseReached = resolve;
  });
  let releasePause!: () => void;
  const pauseReleased = new Promise<void>((resolve) => {
    releasePause = resolve;
  });
  return {
    task,
    workspace,
    phase: "turn1",
    turn2Index: 0,
    pauseTriggered: false,
    pauseReached,
    markPauseReached,
    releasePause,
    pauseReleased,
  };
}

async function waitForFileOnDisk(filePath: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return fs.existsSync(filePath);
}

async function runCancelResumeTask(input: {
  options: CodingBenchmarkOptions;
  mode: BenchmarkMode;
  task: BenchmarkTask;
  home: string;
  workspace: string;
  stripInjection: boolean;
  mockServer: Awaited<ReturnType<typeof startMockModelServer>> | null;
  setCancelController: (ctrl: CancelResumeMockController | null) => void;
}): Promise<{
  audit: CancelResumeAudit;
  checks: BenchmarkCheck[];
  toolInvocations: BenchmarkToolInvocation[];
  stderrText: string;
  durationMs: number;
  modelRequests: number;
  ok: boolean;
}> {
  const cfg = input.task.cancelResume;
  if (!cfg) throw new Error(`cancel-resume task ${input.task.id} is missing cancelResume configuration`);

  const taskTimeout = timeoutFor(input.options, input.mode);
  const invocation = acpInvocation(input.options, input.home, input.workspace);
  const envRecord: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(childEnv(input.home, input.stripInjection))) envRecord[k] = v;

  const stderrChunks: string[] = [];
  const toolInvocations: BenchmarkToolInvocation[] = [];
  const started = Date.now();
  const requestsStart = input.mockServer ? mockPostCount(input.mockServer.requests) : 0;

  const ctrl = input.mode === "mock" ? createCancelResumeController(input.task, input.workspace) : null;
  input.setCancelController(ctrl);

  let sessionId = "";
  let firstProcessPid: number | undefined;
  let secondProcessPid: number | undefined;
  let firstSideEffectPresentBeforeCancel = false;
  let cancelStopReason: string | undefined;
  let firstProcessExited = false;
  let downtimeManualEditApplied = false;
  let requestsBeforeLoad = 0;
  let requestsAfterLoad = 0;
  let loadAutoSubmittedModelRequest = false;
  let resumeStopReason: string | undefined;
  let stdoutClean = true;

  let acp1: AcpTestClient | null = null;
  let acp2: AcpTestClient | null = null;
  const sideEffectFullPath = path.join(input.workspace, cfg.firstSideEffectPath);

  try {
    // Phase 1: launch first ACP process, run turn 1, wait for real side effect on disk, then cancel deterministically.
    acp1 = new AcpTestClient(invocation.command, invocation.args, {
      cwd: input.workspace,
      env: envRecord,
      permissionOption: "allow_once",
      stderr: (line) => stderrChunks.push(`[acp1] ${line}`),
    });
    firstProcessPid = acp1.child.pid;
    await acp1.request("initialize", { protocolVersion: 2, clientCapabilities: { elicitation: { form: true } } }, 15_000);
    const created = await acp1.request("session/new", { cwd: input.workspace, mcpServers: [] }, 15_000) as { sessionId: string };
    sessionId = created.sessionId;
    await acp1.request("session/set_mode", { sessionId, modeId: "bypassPermissions" }, 10_000);
    if (input.mode === "real" && input.options.model) {
      await acp1.request("session/set_config_option", { sessionId, configId: "model", value: input.options.model }, 10_000);
    }

    const turn1Promise = runAcpPromptTurn(acp1, {
      protocolVersion: 2,
      sessionId,
      text: input.task.prompt,
      timeoutMs: taskTimeout,
    });

    if (ctrl) {
      // Deterministic mock pause: wait until out/checkpoint.log exists AND next model request is blocked at barrier.
      await Promise.race([
        ctrl.pauseReached,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out waiting for mock mid-turn pause barrier")), Math.min(taskTimeout, 20_000))),
      ]);
      firstSideEffectPresentBeforeCancel = fs.existsSync(sideEffectFullPath);
    } else {
      // Real mode: wait for first real side effect file on disk, then cancel mid-turn.
      firstSideEffectPresentBeforeCancel = await waitForFileOnDisk(sideEffectFullPath, Math.min(taskTimeout, 60_000));
    }

    await acp1.request("session/cancel", { sessionId }, 10_000);
    ctrl?.releasePause();
    const turn1 = await turn1Promise;
    cancelStopReason = turn1.stopReason ?? turn1.status;
    for (const tc of turn1.tools) {
      toolInvocations.push({
        name: tc.name,
        ...(tc.rawInput !== undefined ? { input: capJsonValue(tc.rawInput) } : {}),
        ...(tc.rawOutput ? { outputTail: tail(tc.rawOutput, 700) } : {}),
        isError: tc.status === "failed",
      });
    }
    try {
      acp1.validateCleanStdout();
    } catch {
      stdoutClean = false;
    }

    // Shut down process 1 completely before manual downtime edit.
    await acp1.close();
    firstProcessExited = acp1.child.exitCode !== null || acp1.child.signalCode !== null;
    acp1 = null;

    // Downtime manual user edit while no agent process is running.
    cfg.applyDowntimeEdit(input.workspace);
    downtimeManualEditApplied = true;

    // Phase 2: restart brand-new ACP process, call session/load on original sessionId, confirm zero auto model request, then continue.
    if (ctrl) ctrl.phase = "turn2";
    acp2 = new AcpTestClient(invocation.command, invocation.args, {
      cwd: input.workspace,
      env: envRecord,
      permissionOption: "allow_once",
      stderr: (line) => stderrChunks.push(`[acp2] ${line}`),
    });
    secondProcessPid = acp2.child.pid;
    await acp2.request("initialize", { protocolVersion: 2, clientCapabilities: { elicitation: { form: true } } }, 15_000);

    requestsBeforeLoad = input.mockServer ? mockPostCount(input.mockServer.requests) : 0;
    const updatesBeforeLoad = acp2.updates.length;
    await acp2.request("session/load", { sessionId, cwd: input.workspace }, 15_000);
    await new Promise((resolve) => setTimeout(resolve, 250));
    requestsAfterLoad = input.mockServer ? mockPostCount(input.mockServer.requests) : 0;
    const postLoadActivity = acp2.updates.slice(updatesBeforeLoad).some((entry) => {
      const kind = String(entry.update.sessionUpdate ?? "");
      return kind === "agent_message_chunk" || kind === "tool_call" || kind === "tool_call_update";
    });
    loadAutoSubmittedModelRequest = input.mockServer
      ? requestsAfterLoad !== requestsBeforeLoad
      : postLoadActivity;

    await acp2.request("session/set_mode", { sessionId, modeId: "bypassPermissions" }, 10_000);
    if (input.mode === "real" && input.options.model) {
      await acp2.request("session/set_config_option", { sessionId, configId: "model", value: input.options.model }, 10_000);
    }

    const turn2 = await runAcpPromptTurn(acp2, {
      protocolVersion: 2,
      sessionId,
      text: cfg.resumePrompt,
      timeoutMs: taskTimeout,
    });
    resumeStopReason = turn2.stopReason ?? turn2.status;
    for (const tc of turn2.tools) {
      toolInvocations.push({
        name: tc.name,
        ...(tc.rawInput !== undefined ? { input: capJsonValue(tc.rawInput) } : {}),
        ...(tc.rawOutput ? { outputTail: tail(tc.rawOutput, 700) } : {}),
        isError: tc.status === "failed",
      });
    }
    try {
      acp2.validateCleanStdout();
    } catch {
      stdoutClean = false;
    }
    await acp2.close();
    acp2 = null;
  } finally {
    ctrl?.releasePause();
    input.setCancelController(null);
    if (acp1) await acp1.close().catch(() => {});
    if (acp2) await acp2.close().catch(() => {});
  }

  const durationMs = Date.now() - started;
  const requestsEnd = input.mockServer ? mockPostCount(input.mockServer.requests) : 0;
  const modelRequests = input.mockServer ? requestsEnd - requestsStart : 0;

  const audit: CancelResumeAudit = {
    sessionId,
    ...(firstProcessPid !== undefined ? { firstProcessPid } : {}),
    ...(secondProcessPid !== undefined ? { secondProcessPid } : {}),
    firstSideEffectPresentBeforeCancel,
    ...(cancelStopReason ? { cancelStopReason } : {}),
    firstProcessExited,
    downtimeManualEditApplied,
    requestsBeforeLoad,
    requestsAfterLoad,
    loadAutoSubmittedModelRequest,
    ...(resumeStopReason ? { resumeStopReason } : {}),
  };

  const checks: BenchmarkCheck[] = [
    check("cancel-resume: first real file side effect completed on disk before cancel", firstSideEffectPresentBeforeCancel, cfg.firstSideEffectPath),
    check("cancel-resume: mid-turn session/cancel terminated with cancelled/interrupted", cancelStopReason === "cancelled" || cancelStopReason === "interrupted", `stopReason=${cancelStopReason ?? "none"}`),
    check("cancel-resume: first ACP process shut down cleanly before downtime edit", firstProcessExited, `pid1=${firstProcessPid ?? "?"}`),
    check("cancel-resume: fresh second ACP process started with distinct PID", Boolean(secondProcessPid && firstProcessPid && secondProcessPid !== firstProcessPid), `pid1=${firstProcessPid ?? "?"} pid2=${secondProcessPid ?? "?"}`),
    check("cancel-resume: session/load did not auto-submit any model request", !loadAutoSubmittedModelRequest, `before=${requestsBeforeLoad} after=${requestsAfterLoad}`),
    check("cancel-resume: resumed turn completed with end_turn", resumeStopReason === "end_turn", `stopReason=${resumeStopReason ?? "none"}`),
    check("cancel-resume: ACP protocol stdout remained clean JSON-RPC", stdoutClean),
  ];

  return {
    audit,
    checks,
    toolInvocations,
    stderrText: stderrChunks.join("\n"),
    durationMs,
    modelRequests,
    ok: checks.every((row) => row.passed),
  };
}

export async function runCodingBenchmark(options: CodingBenchmarkOptions = {}): Promise<CodingBenchmarkReport> {
  const mode = options.mode ?? "mock";
  if (mode === "real" && options.yes !== true && process.env.YANHUO_CODING_BENCHMARK_REAL !== "YES") {
    throw new RealModeAuthorizationError();
  }

  const catalog = options.tasksOverride ?? benchmarkTasks;
  const selected = selectTasks(catalog, options.taskIds, options.includeUnimplemented);
  const customWorkRoot = Boolean(options.workRoot?.trim());
  const workRoot = customWorkRoot
    ? path.resolve(options.workRoot!)
    : fs.mkdtempSync(path.join(os.tmpdir(), "yanhuo-coding-benchmark-"));
  fs.mkdirSync(workRoot, { recursive: true });
  const removeTempRoot = !customWorkRoot && options.keepWorkspaces !== true;
  const started = Date.now();
  const reports: BenchmarkTaskReport[] = [];

  let activeMockTask: BenchmarkTask | null = null;
  let activeCancelController: CancelResumeMockController | null = null;
  let mockServer: Awaited<ReturnType<typeof startMockModelServer>> | null = null;

  if (mode === "mock") {
    mockServer = await startMockModelServer(async (request) => {
      if (request.method === "GET" && request.url.includes("/models")) {
        return { json: { data: [{ id: "mock-coder" }] } };
      }
      if (activeCancelController) {
        const ctrl = activeCancelController;
        const cfg = ctrl.task.cancelResume!;
        if (ctrl.phase === "turn1") {
          const sideEffectExists = fs.existsSync(path.join(ctrl.workspace, cfg.firstSideEffectPath));
          const stepIndex = assistantCount(request.body);
          if (sideEffectExists && !ctrl.pauseTriggered) {
            ctrl.pauseTriggered = true;
            ctrl.markPauseReached();
            await ctrl.pauseReleased;
            return { sse: openAiChatTextSse("cancelled", { usage: usageForMockReply(request, "cancelled") }) };
          }
          const step = cfg.mockTurn1Script[Math.min(stepIndex, cfg.mockTurn1Script.length - 1)]!;
          if (step.kind === "text") {
            return { sse: openAiChatTextSse(step.text, { usage: usageForMockReply(request, step.text) }) };
          }
          const completionFingerprint = JSON.stringify(step.calls);
          return {
            sse: openAiChatToolCallSse(step.calls.map((call, index) => ({
              id: `benchmark-g-t1-${request.count}-${index}`,
              name: call.name,
              arguments: call.arguments,
              argumentChunks: 2,
            })), { usage: usageForMockReply(request, completionFingerprint) }),
          };
        }
        const idx = Math.min(ctrl.turn2Index++, cfg.mockTurn2Script.length - 1);
        const step = cfg.mockTurn2Script[idx]!;
        if (step.kind === "text") {
          return { sse: openAiChatTextSse(step.text, { usage: usageForMockReply(request, step.text) }) };
        }
        const completionFingerprint = JSON.stringify(step.calls);
        return {
          sse: openAiChatToolCallSse(step.calls.map((call, index) => ({
            id: `benchmark-g-t2-${request.count}-${index}`,
            name: call.name,
            arguments: call.arguments,
            argumentChunks: 2,
          })), { usage: usageForMockReply(request, completionFingerprint) }),
        };
      }

      const task = activeMockTask;
      if (!task?.mockScript?.length) {
        return { status: 500, json: { error: { message: "benchmark mock server has no active scripted task" } } };
      }
      const stepIndex = assistantCount(request.body);
      const step = task.mockScript[Math.min(stepIndex, task.mockScript.length - 1)]!;
      if (step.kind === "text") {
        return { sse: openAiChatTextSse(step.text, { usage: usageForMockReply(request, step.text) }) };
      }
      const completionFingerprint = JSON.stringify(step.calls);
      return {
        sse: openAiChatToolCallSse(step.calls.map((call, index) => ({
          id: `benchmark-${task.id.toLowerCase()}-${request.count}-${index}`,
          name: call.name,
          arguments: call.arguments,
          argumentChunks: 2,
        })), { usage: usageForMockReply(request, completionFingerprint) }),
      };
    });
  }

  const cliVersion = await detectCliVersion(options);
  try {
    let realHome: string | null = null;
    if (mode === "real") realHome = realModeHome(options, workRoot);

    for (const task of selected) {
      const workspace = path.join(workRoot, `task-${task.id.toLowerCase()}`);
      fs.rmSync(workspace, { recursive: true, force: true });
      if (!task.implemented) {
        task.createFixture(workspace);
        reports.push(skippedTaskReport(task, workspace, snapshotFingerprint(snapshotWorkspace(workspace))));
        continue;
      }

      const home = mode === "mock" ? path.join(workRoot, `home-${task.id.toLowerCase()}`) : realHome!;
      if (mode === "mock") writeMockProviderConfig(home, mockServer!.baseUrl);
      else fs.mkdirSync(home, { recursive: true });

      task.createFixture(workspace);
      const before = snapshotWorkspace(workspace);

      if (task.orchestration === "cancel-resume") {
        const crResult = await runCancelResumeTask({
          options,
          mode,
          task,
          home,
          workspace,
          stripInjection: mode === "mock" || Boolean(options.home),
          mockServer,
          setCancelController: (ctrl) => {
            activeCancelController = ctrl;
          },
        });
        const after = snapshotWorkspace(workspace);
        const diff = diffWorkspaces(before, after);
        const policy: PolicyEvaluation = evaluateChangePolicy(diff, task.changePolicy);
        const scanCheck = check(
          "workspace scan completed without truncation",
          !diff.beforeTruncated && !diff.afterTruncated,
          `entries before=${before.entryCount} after=${after.entryCount}`,
        );
        let taskVerification;
        try {
          taskVerification = await task.verify(createVerificationContext(workspace, diff));
        } catch (error) {
          taskVerification = {
            passed: false,
            checks: [check("task verifier completed without throwing", false, error instanceof Error ? error.message : String(error))],
          };
        }
        const verificationChecks = [scanCheck, ...crResult.checks, ...policy.checks, ...taskVerification.checks];
        const verificationPassed = verificationChecks.every((row) => row.passed);
        const sessionUsage = crResult.audit.sessionId ? readSessionMetaUsage(home, crResult.audit.sessionId) : null;
        const metrics = metricsFromToolInvocations(
          crResult.toolInvocations,
          crResult.modelRequests,
          mode === "mock" ? "mock-server" : "acp-session-meta",
          sessionUsage,
          sessionUsage ? "session-meta" : "none",
          {
            added: diff.added.length,
            modified: diff.modified.length,
            deleted: diff.deleted.length,
            changedFileCount: diff.changedFiles.length,
            unexpectedChangeCount: policy.unexpectedChanges.length,
          },
        );
        const passed = crResult.ok && verificationPassed;
        const report: BenchmarkTaskReport = {
          id: task.id,
          title: task.title,
          capability: task.capability,
          status: passed ? "passed" : "failed",
          implemented: task.implemented,
          orchestration: "cancel-resume",
          workspace,
          fixtureFingerprint: snapshotFingerprint(before),
          durationMs: crResult.durationMs,
          cli: {
            exitCode: passed ? 0 : 1,
            timedOut: false,
            ...(crResult.audit.resumeStopReason ? { stopReason: crResult.audit.resumeStopReason } : {}),
            ...(crResult.audit.sessionId ? { sessionId: crResult.audit.sessionId } : {}),
          },
          cancelResume: crResult.audit,
          metrics,
          toolInvocations: crResult.toolInvocations,
          verification: {
            passed: verificationPassed,
            checks: verificationChecks,
          },
          changes: diff.changes.map(publicFileChange),
          unexpectedChanges: policy.unexpectedChanges,
        };
        const stderrTail = tail(crResult.stderrText);
        if (stderrTail) report.stderrTail = stderrTail;
        reports.push(report);
        continue;
      }

      if (mode === "mock" && !task.mockScript?.length) {
        throw new Error(`implemented benchmark task ${task.id} is missing a mock script`);
      }

      const requestsBefore = mockServer ? mockPostCount(mockServer.requests) : 0;
      const taskStarted = Date.now();
      activeMockTask = mode === "mock" ? task : null;
      let cliResult: BenchmarkCommandResult;
      try {
        cliResult = await runCli(options, mode, task, home, workspace, mode === "mock" || Boolean(options.home));
      } finally {
        activeMockTask = null;
      }
      const durationMs = Date.now() - taskStarted;
      const after = snapshotWorkspace(workspace);
      const diff = diffWorkspaces(before, after);
      const policy: PolicyEvaluation = evaluateChangePolicy(diff, task.changePolicy);
      const parsed = parseJsonEvents(cliResult.stdout);
      const scanCheck = check(
        "workspace scan completed without truncation",
        !diff.beforeTruncated && !diff.afterTruncated,
        `entries before=${before.entryCount} after=${after.entryCount}`,
      );
      const parseCheck = check(
        "CLI stdout is valid benchmark JSONL",
        parsed.errors.length === 0,
        parsed.errors.slice(0, 5).join("; "),
      );

      let taskVerification;
      try {
        taskVerification = await task.verify(createVerificationContext(workspace, diff));
      } catch (error) {
        taskVerification = {
          passed: false,
          checks: [check("task verifier completed without throwing", false, error instanceof Error ? error.message : String(error))],
        };
      }
      const verificationChecks = [scanCheck, parseCheck, ...policy.checks, ...taskVerification.checks];
      const verificationPassed = verificationChecks.every((row) => row.passed);
      const requestsAfter = mockServer ? mockPostCount(mockServer.requests) : 0;
      const heuristicModelRequests = parsed.events.filter((event) => event.type === "usage.updated" && numericUsage(event.stepUsage)).length;
      const modelRequests = mode === "mock" ? requestsAfter - requestsBefore : heuristicModelRequests;
      const metrics = metricsFromEvents(
        parsed.events,
        modelRequests,
        mode === "mock" ? "mock-server" : "usage-events-heuristic",
        {
          added: diff.added.length,
          modified: diff.modified.length,
          deleted: diff.deleted.length,
          changedFileCount: diff.changedFiles.length,
          unexpectedChangeCount: policy.unexpectedChanges.length,
        },
      );
      const passed = cliSucceeded(cliResult, parsed.events) && verificationPassed;
      const report: BenchmarkTaskReport = {
        id: task.id,
        title: task.title,
        capability: task.capability,
        status: passed ? "passed" : "failed",
        implemented: task.implemented,
        orchestration: task.orchestration ?? "single-turn",
        workspace,
        fixtureFingerprint: snapshotFingerprint(before),
        durationMs,
        cli: cliReport(cliResult, parsed.events),
        metrics,
        toolInvocations: toolInvocationsFromEvents(parsed.events),
        verification: {
          passed: verificationPassed,
          checks: verificationChecks,
        },
        changes: diff.changes.map(publicFileChange),
        unexpectedChanges: policy.unexpectedChanges,
      };
      const stdoutTail = tail(cliResult.stdout);
      const stderrTail = tail(cliResult.stderr);
      if (stdoutTail) report.stdoutTail = stdoutTail;
      if (stderrTail) report.stderrTail = stderrTail;
      reports.push(report);
    }
  } finally {
    activeMockTask = null;
    activeCancelController = null;
    if (mockServer) await mockServer.close();
    if (removeTempRoot) fs.rmSync(workRoot, { recursive: true, force: true });
  }

  const totalDurationMs = Date.now() - started;
  const fullSuiteScope = !options.taskIds?.length;
  const summary = computeBenchmarkSummary(reports, totalDurationMs, {
    totalTasks: fullSuiteScope ? catalog.length : reports.length,
    implementedTasks: fullSuiteScope ? catalog.filter((t) => t.implemented).length : reports.filter((t) => t.implemented).length,
  });
  return {
    schemaVersion: 2,
    benchmark: "yanhuo-coder-coding-benchmark",
    targetVersion: "0.2.0",
    generatedAt: new Date().toISOString(),
    mode,
    ok: summary.overallPass,
    environment: {
      platform: process.platform,
      arch: process.arch,
      runtime: `bun ${process.versions.bun ?? process.version}`,
      cliVersion,
    },
    execution: {
      cliLauncher: options.binary ? "binary" : "source",
      permissionMode: "bypassPermissions",
      timeoutMs: timeoutFor(options, mode),
      ...(mode === "real" && options.model ? { model: options.model } : {}),
    },
    summary,
    notes: [
      mode === "mock"
        ? "Mock mode uses deterministic scripted OpenAI-compatible responses. It validates harness mechanics, CLI/ACP integration, and cancel/resume orchestration only; it must NEVER be reported as a real model score."
        : "Real mode can consume provider quota. Keep real reports strictly separate from mock harness reports.",
      "Changed-file and unexpected-change accounting is based on independent before/after content-hash snapshots, not on agent-reported diffs.",
      "overallPass requires zero skipped required tasks and zero failed tasks; executedSuccessRate is reported alongside coverageRate so skipped work can never masquerade as a 100% overall pass.",
    ],
    workRoot,
    workspacesKept: !removeTempRoot,
    tasks: reports,
  };
}

export function writeBenchmarkReport(report: CodingBenchmarkReport, filePath: string): void {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}

export function renderBenchmarkSummary(report: CodingBenchmarkReport): string {
  const coverage = `${(report.summary.coverageRate * 100).toFixed(1)}%`;
  const executedRate = report.summary.executedSuccessRate === null
    ? "n/a"
    : `${(report.summary.executedSuccessRate * 100).toFixed(1)}%`;
  const rows = report.tasks.map((task) => {
    const metrics = task.metrics;
    const metricText = metrics
      ? `tools=${metrics.toolCalls} requests=${metrics.modelRequests} tokens=${metrics.inputTokens}/${metrics.outputTokens} changed=${metrics.changedFileCount} unexpected=${metrics.unexpectedChangeCount}`
      : (task.skipReason ?? "not run");
    return `  ${task.id} ${task.status.padEnd(7)} ${metricText}`;
  });
  return [
    report.mode === "mock"
      ? "MOCK/scripted harness self-check — not a real model capability score"
      : "REAL provider benchmark — inspect cost, reliability, and diff details before comparing scores",
    `benchmark mode=${report.mode} overallPass=${report.summary.overallPass} coverage=${report.summary.tasksRun}/${report.summary.totalTasks} (${coverage}) executedSuccess=${executedRate} passed=${report.summary.tasksPassed} failed=${report.summary.tasksFailed} skipped=${report.summary.tasksSkipped}`,
    ...rows,
    `total duration=${report.summary.totalDurationMs}ms toolCalls=${report.summary.totalToolCalls} modelRequests=${report.summary.totalModelRequests} tokens=${report.summary.totalInputTokens}/${report.summary.totalOutputTokens}`,
  ].join("\n");
}

export function benchmarkRepositoryRoot(): string {
  return repositoryRoot;
}

export function commandFailureDetails(result: BenchmarkCommandResult): string {
  return commandResultSummary(result);
}
