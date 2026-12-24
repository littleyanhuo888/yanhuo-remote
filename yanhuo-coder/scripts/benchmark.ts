import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import readline from "node:readline";
import { dlopen, FFIType, ptr } from "bun:ffi";
import { YANHUO_VERSION } from "../packages/shared/src/version";
import { SessionStore } from "../packages/sessions/src/index";
import type { ConversationMessage, TokenUsage } from "../packages/shared/src/index";

const root = path.resolve(import.meta.dirname, "..");
const DEFAULT_STARTUP_ITERATIONS = 10;
const DEFAULT_ACP_ITERATIONS = 5;
const DEFAULT_WARMUP_ITERATIONS = 1;
const DEFAULT_SMALL_TURNS = 10;
const DEFAULT_LARGE_TURNS = 500;
const DEFAULT_TIMEOUT_MS = 30000;
const MIB = 1024 * 1024;

interface CliOptions {
  startupIterations: number;
  acpIterations: number;
  warmupIterations: number;
  smallTurns: number;
  largeTurns: number;
  outputDir: string;
  timeoutMs: number;
  mockLatencyMs: number;
  includePrompt: boolean;
  keepTemp: boolean;
}

interface StatsSummary {
  count: number;
  mean: number;
  median: number;
  p95: number;
  min: number;
  max: number;
  values: number[];
}

interface MemorySample {
  available: boolean;
  currentRssBytes: number | null;
  peakRssBytes: number | null;
  backend: string;
  error: string | null;
}

interface MemoryProbe {
  backend: string;
  sample: () => MemorySample;
  close: () => void;
}

interface ProcessMeasurement {
  durationMs: number;
  exitCode: number | null;
  signal: string | null;
  stdoutBytes: number;
  stderrBytes: number;
  peakRssBytes: number | null;
  finalRssBytes: number | null;
  memoryError: string | null;
}

interface StartupCommandReport {
  samples: ProcessMeasurement[];
  durationMs: StatsSummary;
  peakRssBytes: StatsSummary | null;
}

interface TargetSpec {
  id: string;
  label: string;
  command: string;
  argsPrefix: string[];
  exists: boolean;
}

interface FixtureInfo {
  home: string;
  cwd: string;
  providersFile: string;
  small: SessionFixtureInfo;
  large: SessionFixtureInfo;
  generationMs: number;
  temporaryFiles: number;
  temporaryBytes: number;
}

interface SessionFixtureInfo {
  sessionId: string;
  turns: number;
  messageCount: number;
  eventCount: number;
  eventLogBytes: number;
  metaBytes: number;
}

interface CloseMeasurement {
  durationMs: number;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  finalMemory: MemorySample;
}

interface AcpIterationResult {
  iteration: number;
  processReadyMs: number;
  initializeMs: number;
  sessionNewMs: number;
  sessionPromptMs: number | null;
  resumeSmallMs: number;
  resumeLargeMs: number;
  closeMs: number;
  promptStopReason: string | null;
  newSessionId: string;
  smallSessionId: string;
  largeSessionId: string;
  smallReplayFrames: number;
  largeReplayFrames: number;
  smallReplayBytes: number;
  largeReplayBytes: number;
  updateFrameCount: number;
  stdoutBytes: number;
  stderrBytes: number;
  exitCode: number | null;
  signal: string | null;
  forcedKill: boolean;
  stderrTail: string;
  updatesByKind: Record<string, number>;
  memory: {
    afterInitialize: MemorySample;
    afterNew: MemorySample;
    afterPrompt: MemorySample | null;
    afterResumeSmall: MemorySample;
    afterResumeLarge: MemorySample;
    final: MemorySample;
  };
}

interface TargetMeasurements {
  target: TargetSpec;
  startup: Record<string, ProcessMeasurement[]>;
  acpIterations: AcpIterationResult[];
}

interface TargetReport {
  id: string;
  label: string;
  command: string;
  argsPrefix: string[];
  startup: Record<string, StartupCommandReport>;
  acp: {
    iterations: AcpIterationResult[];
    timingsMs: Record<string, StatsSummary | null>;
    replayFrames: Record<string, StatsSummary | null>;
    memoryStages: Record<string, { currentRssBytes: StatsSummary | null; peakRssBytes: StatsSummary | null }>;
    protocolBytes: StatsSummary | null;
    forcedKills: number;
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function usage(): string {
  return `Yanhuo Coder performance benchmark

Usage:
  bun scripts/benchmark.ts [options]

Options:
  --iterations <n>          Set both startup and ACP measured iterations
  --startup-iterations <n>  Startup samples per target/flag (default ${DEFAULT_STARTUP_ITERATIONS})
  --acp-iterations <n>      ACP lifecycle samples per target (default ${DEFAULT_ACP_ITERATIONS})
  --warmup <n>              Warmup rounds per target (default ${DEFAULT_WARMUP_ITERATIONS})
  --small-turns <n>         Small fixture turns (default ${DEFAULT_SMALL_TURNS})
  --large-turns <n>         Large fixture turns (default ${DEFAULT_LARGE_TURNS})
  --output-dir <dir>        Report directory (default dist/benchmark)
  --timeout-ms <ms>         Per-process/per-request timeout (default ${DEFAULT_TIMEOUT_MS})
  --mock-latency-ms <ms>    Artificial mock model latency (default 0)
  --no-prompt               Skip the supplemental mock-model session/prompt measurement
  --keep-temp               Keep the temporary fixture directory for debugging
  --help                    Show this help

The compiled Windows executable is required. Build it first with:
  bun run build:windows`;
}

function parsePositiveInteger(raw: string | undefined, flag: string, minimum = 0): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || Math.floor(value) !== value || value < minimum) {
    throw new Error(`${flag} expects an integer >= ${minimum}`);
  }
  return value;
}

function parseArgs(argv: string[]): CliOptions | "help" {
  let sharedIterations: number | null = null;
  let startupIterations: number | null = null;
  let acpIterations: number | null = null;
  let warmupIterations = DEFAULT_WARMUP_ITERATIONS;
  let smallTurns = DEFAULT_SMALL_TURNS;
  let largeTurns = DEFAULT_LARGE_TURNS;
  let outputDir = path.join(root, "dist", "benchmark");
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  let mockLatencyMs = 0;
  let includePrompt = true;
  let keepTemp = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    const readValue = () => {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) throw new Error(`missing value for ${arg}`);
      index += 1;
      return value;
    };
    switch (arg) {
      case "--help":
      case "-h":
        return "help";
      case "--iterations":
        sharedIterations = parsePositiveInteger(readValue(), arg, 1);
        break;
      case "--startup-iterations":
        startupIterations = parsePositiveInteger(readValue(), arg, 1);
        break;
      case "--acp-iterations":
        acpIterations = parsePositiveInteger(readValue(), arg, 1);
        break;
      case "--warmup":
        warmupIterations = parsePositiveInteger(readValue(), arg, 0);
        break;
      case "--small-turns":
        smallTurns = parsePositiveInteger(readValue(), arg, 1);
        break;
      case "--large-turns":
        largeTurns = parsePositiveInteger(readValue(), arg, 1);
        break;
      case "--output-dir":
        outputDir = path.resolve(readValue());
        break;
      case "--timeout-ms":
        timeoutMs = parsePositiveInteger(readValue(), arg, 1000);
        break;
      case "--mock-latency-ms":
        mockLatencyMs = parsePositiveInteger(readValue(), arg, 0);
        break;
      case "--no-prompt":
        includePrompt = false;
        break;
      case "--keep-temp":
        keepTemp = true;
        break;
      default:
        throw new Error(`unknown benchmark option: ${arg}`);
    }
  }

  return {
    startupIterations: startupIterations ?? sharedIterations ?? DEFAULT_STARTUP_ITERATIONS,
    acpIterations: acpIterations ?? sharedIterations ?? DEFAULT_ACP_ITERATIONS,
    warmupIterations,
    smallTurns,
    largeTurns,
    outputDir,
    timeoutMs,
    mockLatencyMs,
    includePrompt,
    keepTemp,
  };
}

function round(value: number, digits = 3): number {
  return Number(value.toFixed(digits));
}

function summarize(values: number[], digits = 3): StatsSummary {
  if (!values.length) throw new Error("cannot summarize an empty sample set");
  const sorted = [...values].sort((a, b) => a - b);
  const sum = values.reduce((total, value) => total + value, 0);
  const medianIndex = (sorted.length - 1) / 2;
  const medianLow = sorted[Math.floor(medianIndex)]!;
  const medianHigh = sorted[Math.ceil(medianIndex)]!;
  const p95Index = 0.95 * (sorted.length - 1);
  const p95Low = sorted[Math.floor(p95Index)]!;
  const p95High = sorted[Math.ceil(p95Index)]!;
  const interpolate = (low: number, high: number, index: number) => {
    const fraction = index - Math.floor(index);
    return low + (high - low) * fraction;
  };
  return {
    count: values.length,
    mean: round(sum / values.length, digits),
    median: round(interpolate(medianLow, medianHigh, medianIndex), digits),
    p95: round(interpolate(p95Low, p95High, p95Index), digits),
    min: round(sorted[0]!, digits),
    max: round(sorted[sorted.length - 1]!, digits),
    values: values.map((value) => round(value, digits)),
  };
}

function summarizeNullable(values: Array<number | null>, digits = 3): StatsSummary | null {
  const present = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  return present.length ? summarize(present, digits) : null;
}

function unavailableMemorySample(backend: string, error: string): MemorySample {
  return { available: false, currentRssBytes: null, peakRssBytes: null, backend, error };
}

function loadWindowsMemoryApi() {
  const kernel32 = dlopen("kernel32.dll", {
    OpenProcess: { args: [FFIType.u32, FFIType.bool, FFIType.u32], returns: FFIType.ptr },
    CloseHandle: { args: [FFIType.ptr], returns: FFIType.bool },
  });
  const psapi = dlopen("psapi.dll", {
    GetProcessMemoryInfo: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.bool },
  });
  return { kernel32, psapi };
}

type WindowsMemoryApi = ReturnType<typeof loadWindowsMemoryApi>;
let windowsMemoryApi: WindowsMemoryApi | null = null;

function getWindowsMemoryApi(): WindowsMemoryApi {
  if (!windowsMemoryApi) windowsMemoryApi = loadWindowsMemoryApi();
  return windowsMemoryApi;
}

function createWindowsMemoryProbe(pid: number): MemoryProbe {
  const api = getWindowsMemoryApi();
  const processQueryInformation = 0x0400;
  const handle = api.kernel32.symbols.OpenProcess(processQueryInformation, false, pid);
  if (!handle) {
    return {
      backend: "windows-psapi",
      sample: () => unavailableMemorySample("windows-psapi", `OpenProcess failed for pid ${pid}`),
      close: () => undefined,
    };
  }
  let closed = false;
  return {
    backend: "windows-psapi",
    sample: () => {
      if (closed) return unavailableMemorySample("windows-psapi", "memory probe is closed");
      const buffer = new Uint8Array(72);
      const ok = api.psapi.symbols.GetProcessMemoryInfo(handle, ptr(buffer), buffer.byteLength);
      if (!ok) return unavailableMemorySample("windows-psapi", `GetProcessMemoryInfo failed for pid ${pid}`);
      const view = new DataView(buffer.buffer);
      return {
        available: true,
        currentRssBytes: Number(view.getBigUint64(16, true)),
        peakRssBytes: Number(view.getBigUint64(8, true)),
        backend: "windows-psapi",
        error: null,
      };
    },
    close: () => {
      if (closed) return;
      closed = true;
      api.kernel32.symbols.CloseHandle(handle);
    },
  };
}

function createLinuxMemoryProbe(pid: number): MemoryProbe {
  return {
    backend: "linux-proc",
    sample: () => {
      try {
        const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
        const rss = /^\s*VmRSS:\s*(\d+)\s*kB/m.exec(status);
        const peak = /^\s*VmHWM:\s*(\d+)\s*kB/m.exec(status);
        if (!rss || !peak) return unavailableMemorySample("linux-proc", `missing VmRSS/VmHWM for pid ${pid}`);
        return {
          available: true,
          currentRssBytes: Number(rss[1]) * 1024,
          peakRssBytes: Number(peak[1]) * 1024,
          backend: "linux-proc",
          error: null,
        };
      } catch (error) {
        return unavailableMemorySample("linux-proc", errorMessage(error));
      }
    },
    close: () => undefined,
  };
}

function createMemoryProbe(pid: number): MemoryProbe {
  if (process.platform === "win32") return createWindowsMemoryProbe(pid);
  if (process.platform === "linux") return createLinuxMemoryProbe(pid);
  return {
    backend: "unavailable",
    sample: () => unavailableMemorySample("unavailable", `RSS probing is not implemented on ${process.platform}`),
    close: () => undefined,
  };
}

const activeChildren = new Set<ChildProcess>();

function trackChild(child: ChildProcess): void {
  activeChildren.add(child);
  child.once("close", () => activeChildren.delete(child));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface ChildWaitResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  spawnError: string | null;
}

function waitForChildClose(child: ChildProcess, timeoutMs: number): Promise<ChildWaitResult> {
  return new Promise((resolve) => {
    let timedOut = false;
    let spawnError: string | null = null;
    const timer = setTimeout(() => {
      timedOut = true;
      // This is always a child process started by this benchmark; never a system process.
      child.kill("SIGKILL");
    }, timeoutMs);
    if (timer.unref) timer.unref();
    child.once("error", (error) => {
      spawnError = errorMessage(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ exitCode: code, signal, timedOut, spawnError });
    });
  });
}

function tail(text: string, chars = 1200): string {
  const trimmed = text.trim();
  return trimmed.length > chars ? trimmed.slice(-chars) : trimmed;
}

async function measureProcess(command: string, args: string[], options: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  expectedExitCode?: number;
}): Promise<ProcessMeasurement> {
  const started = performance.now();
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  trackChild(child);
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
  child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
  const probe = typeof child.pid === "number" ? createMemoryProbe(child.pid) : null;
  const wait = await waitForChildClose(child, options.timeoutMs);
  const durationMs = performance.now() - started;
  await delay(5);
  const memory = probe?.sample() ?? unavailableMemorySample("unavailable", "child pid was unavailable");
  probe?.close();
  const stdout = Buffer.concat(stdoutChunks).toString("utf8");
  const stderr = Buffer.concat(stderrChunks).toString("utf8");
  if (wait.timedOut) throw new Error(`command timed out after ${options.timeoutMs}ms: ${command} ${args.join(" ")}`);
  if (wait.spawnError) throw new Error(`command failed to spawn: ${wait.spawnError}`);
  const expected = options.expectedExitCode ?? 0;
  if (wait.exitCode !== expected) {
    throw new Error(`command exited with ${String(wait.exitCode)} instead of ${expected}: ${command} ${args.join(" ")}\n${tail(`${stdout}\n${stderr}`)}`);
  }
  return {
    durationMs,
    exitCode: wait.exitCode,
    signal: wait.signal,
    stdoutBytes: Buffer.byteLength(stdout),
    stderrBytes: Buffer.byteLength(stderr),
    peakRssBytes: memory.peakRssBytes,
    finalRssBytes: memory.currentRssBytes,
    memoryError: memory.error,
  };
}

function sseFrame(data: unknown): string {
  return `data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;
}

function mockTextSse(text: string): string {
  return [
    sseFrame({ choices: [{ delta: { content: text } }] }),
    sseFrame({ choices: [{ delta: {} }], usage: { prompt_tokens: 37, completion_tokens: 7 } }),
    "data: [DONE]\n\n",
  ].join("");
}

interface MockModelServer {
  baseUrl: string;
  requestCount: number;
  requestBytes: number;
  close: () => Promise<void>;
}

async function startMockModel(latencyMs: number): Promise<MockModelServer> {
  let requestCount = 0;
  let requestBytes = 0;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      void (async () => {
        requestCount += 1;
        requestBytes += Buffer.byteLength(raw);
        if (latencyMs) await delay(latencyMs);
        if (!req.url?.includes("/chat/completions")) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: `unexpected benchmark mock path: ${req.url ?? ""}` }));
          return;
        }
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        res.end(mockTextSse(`benchmark mock response ${requestCount}`));
      })().catch((error) => {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: errorMessage(error) }));
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    get requestCount() {
      return requestCount;
    },
    get requestBytes() {
      return requestBytes;
    },
    close: async () => {
      const maybeCloseConnections = server as http.Server & { closeAllConnections?: () => void };
      maybeCloseConnections.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function repeatToLength(text: string, length: number): string {
  let out = "";
  while (out.length < length) out += text;
  return out.slice(0, length);
}

function addUsage(base: TokenUsage, delta: Partial<TokenUsage>): TokenUsage {
  const inputTokens = Math.max(0, (base.inputTokens ?? 0) + (delta.inputTokens ?? 0));
  const outputTokens = Math.max(0, (base.outputTokens ?? 0) + (delta.outputTokens ?? 0));
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
}

function appendFixtureMessage(store: SessionStore, session: { id: string; messages: ConversationMessage[] }, message: ConversationMessage): void {
  session.messages.push(message);
  if (message.role === "user") store.append(session.id, "message.user", { message });
  else if (message.role === "assistant") store.append(session.id, "message.assistant", { message });
  else if (message.role === "tool") store.append(session.id, "message.tool", { message });
  else store.append(session.id, "session.updated", { patch: { messages: session.messages } });
}

function createSessionFixture(home: string, cwd: string, label: string, turns: number): SessionFixtureInfo {
  // Generate a deliberately unsnapshotted legacy journal. The runtime is allowed
  // to checkpoint its per-iteration copy, but every measured iteration starts
  // from this complete cold journal rather than from a snapshot fast path.
  const store = new SessionStore(path.join(home, "sessions"), { snapshots: false });
  const session = store.create({
    cwd,
    title: `benchmark ${label} session`,
    model: "mock::mock-model",
    effort: "off",
    contextWindow: 128000,
    metadata: { benchmark: true, fixtureTurns: turns },
  });
  let usage: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

  for (let turn = 0; turn < turns; turn += 1) {
    const turnId = `bench-${label}-turn-${turn}`;
    const toolCallId = `bench-${label}-call-${turn}`;
    const relativePath = `src/file-${turn % 20}.ts`;
    store.append(session.id, "turn.started", { turnId, prompt: `benchmark turn ${turn}` });
    appendFixtureMessage(store, session, {
      role: "user",
      content: repeatToLength(`Turn ${turn}: inspect ${relativePath}, compare it with the previous edit, and report the smallest safe follow-up. `, 150),
      metadata: { benchmarkTurn: turn },
    });
    store.append(session.id, "state", { status: "running", activeTurnId: turnId });

    const stepUsage = { inputTokens: 96 + (turn % 17), outputTokens: 18 + (turn % 5), totalTokens: 0 };
    stepUsage.totalTokens = stepUsage.inputTokens + stepUsage.outputTokens;
    usage = addUsage(usage, stepUsage);
    store.append(session.id, "usage", { delta: stepUsage, usage });
    appendFixtureMessage(store, session, {
      role: "assistant",
      content: "",
      reasoning: repeatToLength(`Need to inspect ${relativePath} before answering turn ${turn}. `, 92),
      toolCalls: [{
        id: toolCallId,
        name: "read_file",
        argumentsJson: JSON.stringify({ path: relativePath, offset: 0, limit: 240 }),
      }],
      metadata: { messageId: `bench-${label}-assistant-tool-${turn}` },
    });
    store.append(session.id, "tool.started", {
      turnId,
      toolCallId,
      name: "read_file",
      input: { path: relativePath, offset: 0, limit: 240 },
    });
    appendFixtureMessage(store, session, {
      role: "tool",
      toolCallId,
      name: "read_file",
      content: repeatToLength(`export const fixture${turn} = ${turn};\n// deterministic benchmark source line used as realistic read_file output\n`, 280),
    });

    const finalUsage = { inputTokens: 34 + (turn % 11), outputTokens: 28 + (turn % 7), totalTokens: 0 };
    finalUsage.totalTokens = finalUsage.inputTokens + finalUsage.outputTokens;
    usage = addUsage(usage, finalUsage);
    store.append(session.id, "usage", { delta: finalUsage, usage });
    appendFixtureMessage(store, session, {
      role: "assistant",
      content: repeatToLength(`Turn ${turn} result: ${relativePath} is internally consistent; no production change is needed. `, 175),
      metadata: { messageId: `bench-${label}-assistant-final-${turn}` },
    });
    store.append(session.id, "turn.completed", { turnId, stopReason: "end_turn", usage: addUsage(stepUsage, finalUsage) });
    store.append(session.id, "state", { status: "idle", activeTurnId: null });
  }

  session.usage = usage;
  store.saveMeta(session);
  const reconstructed = store.peek(session.id);
  if (!reconstructed) throw new Error(`failed to reconstruct generated ${label} session fixture`);
  const expectedMessages = turns * 4;
  if (reconstructed.messages.length !== expectedMessages) {
    throw new Error(`generated ${label} fixture has ${reconstructed.messages.length} messages instead of ${expectedMessages}`);
  }
  const eventLogBytes = fs.statSync(store.eventsFile(session.id)).size;
  const metaBytes = fs.statSync(store.metaFile(session.id)).size;
  const eventCount = fs.readFileSync(store.eventsFile(session.id), "utf8").split(/\r?\n/).filter((line) => line.trim()).length;
  return {
    sessionId: session.id,
    turns,
    messageCount: reconstructed.messages.length,
    eventCount,
    eventLogBytes,
    metaBytes,
  };
}

function directoryStats(dir: string): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  if (!fs.existsSync(dir)) return { files, bytes };
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop()!;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) {
        files += 1;
        bytes += fs.statSync(full).size;
      }
    }
  }
  return { files, bytes };
}

function createFixtures(tempRoot: string, smallTurns: number, largeTurns: number, mockBaseUrl: string): FixtureInfo {
  const home = path.join(tempRoot, "home");
  const cwd = path.join(tempRoot, "workspace");
  fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  for (let index = 0; index < 20; index += 1) {
    fs.writeFileSync(
      path.join(cwd, "src", `file-${index}.ts`),
      `export const fixture${index} = ${index};\n// benchmark workspace fixture\n`,
      "utf8",
    );
  }
  const generationStarted = performance.now();
  const small = createSessionFixture(home, cwd, "small", smallTurns);
  const large = createSessionFixture(home, cwd, "large", largeTurns);
  const generationMs = performance.now() - generationStarted;
  const providersFile = path.join(tempRoot, "providers.json");
  fs.writeFileSync(providersFile, JSON.stringify({
    version: 3,
    active: { providerId: "mock", model: "mock-model", reasoningEffort: "off" },
    providers: [{
      id: "mock",
      name: "Benchmark mock provider",
      protocol: "openai-chat",
      baseUrl: mockBaseUrl,
      apiKey: "benchmark-key",
      defaultModel: "mock-model",
      isLocal: true,
      models: [{
        id: "mock-model",
        label: "Benchmark mock model",
        contextWindow: 128000,
        maxOutputTokens: 4096,
        supportsTools: true,
        supportsParallelToolCalls: true,
        supportsReasoning: true,
        reasoningVariants: ["off", "medium"],
      }],
    }],
  }, null, 2), "utf8");
  const stats = directoryStats(tempRoot);
  return { home, cwd, providersFile, small, large, generationMs, temporaryFiles: stats.files, temporaryBytes: stats.bytes };
}

function warmFilesIntoOsCache(dir: string): void {
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop()!;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) fs.readFileSync(full);
    }
  }
}

function copyFixtureHomeForIteration(fixture: FixtureInfo, targetId: string, iteration: number): string {
  const tempRoot = path.dirname(fixture.home);
  const label = iteration < 0 ? `warmup-${Math.abs(iteration)}` : `iteration-${iteration + 1}`;
  const copy = path.join(tempRoot, "iteration-homes", `${targetId}-${label}`);
  fs.rmSync(copy, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.cpSync(fixture.home, copy, { recursive: true });
  // Copying is outside the measured process lifetime. Read the copy once here so
  // repeated iterations compare warm-cache protocol/session work rather than
  // first-touch filesystem or Windows Defender noise introduced by the copy itself.
  warmFilesIntoOsCache(copy);
  return copy;
}

const BENCHMARK_STRIPPED_ENV_KEYS = [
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

function controlledEnv(providersFile: string): NodeJS.ProcessEnv {
  const env = { ...process.env } as NodeJS.ProcessEnv;
  for (const key of BENCHMARK_STRIPPED_ENV_KEYS) delete env[key];
  const isolatedUserHome = path.join(path.dirname(providersFile), "isolated-user-home");
  fs.mkdirSync(isolatedUserHome, { recursive: true });
  env.HOME = isolatedUserHome;
  env.USERPROFILE = isolatedUserHome;
  env.YANHUO_CODER_PROVIDERS_PATH = providersFile;
  return env;
}

interface PendingAcpRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
}

class AcpBenchmarkClient {
  readonly child: ChildProcess;
  readonly probe: MemoryProbe;
  stdoutBytes = 0;
  stderrBytes = 0;
  updateFrameCount = 0;
  readonly updatesByKind = new Map<string, number>();
  private readonly pending = new Map<string | number, PendingAcpRequest>();
  private readonly stderrLines: string[] = [];
  private readonly stdoutNoise: string[] = [];
  private nextId = 1;
  private closed = false;
  private readyResolve!: () => void;
  private readyReject!: (error: Error) => void;
  private readonly readyPromise: Promise<void>;
  private readonly spawnedAt: number;

  constructor(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) {
    this.readyPromise = new Promise((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    this.spawnedAt = performance.now();
    this.child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    trackChild(this.child);
    this.probe = typeof this.child.pid === "number"
      ? createMemoryProbe(this.child.pid)
      : {
          backend: "unavailable",
          sample: () => unavailableMemorySample("unavailable", "child pid was unavailable"),
          close: () => undefined,
        };

    const stdoutLines = readline.createInterface({ input: this.child.stdout!, crlfDelay: Infinity });
    stdoutLines.on("line", (line) => this.handleStdoutLine(line));
    const stderrLines = readline.createInterface({ input: this.child.stderr!, crlfDelay: Infinity });
    stderrLines.on("line", (line) => {
      this.stderrBytes += Buffer.byteLength(line) + 1;
      this.stderrLines.push(line);
      if (line.includes("[yanhuo-acp] ready")) this.readyResolve();
    });
    this.child.on("exit", (code, signal) => {
      this.readyReject(new Error(`agent process exited before ACP ready (code ${String(code)}, signal ${String(signal)})`));
      for (const [id, pending] of this.pending) {
        this.pending.delete(id);
        clearTimeout(pending.timer);
        pending.reject(new Error(`agent process exited while ${pending.method} was pending`));
      }
      for (const notify of [...this.updateWaiters]) notify();
    });
  }

  private readonly updateWaiters = new Set<() => void>();
  readonly updateHistory: Array<{ sessionId: string; update: Record<string, unknown> }> = [];

  private handleStdoutLine(line: string): void {
    this.stdoutBytes += Buffer.byteLength(line) + 1;
    let frame: {
      id?: string | number;
      method?: string;
      params?: unknown;
      result?: unknown;
      error?: { code?: number; message?: string };
    };
    try {
      frame = JSON.parse(line) as typeof frame;
    } catch {
      this.stdoutNoise.push(line);
      return;
    }
    if (frame.id !== undefined && !frame.method && this.pending.has(frame.id)) {
      const pending = this.pending.get(frame.id)!;
      this.pending.delete(frame.id);
      clearTimeout(pending.timer);
      if (frame.error) pending.reject(new Error(frame.error.message ?? "JSON-RPC error"));
      else pending.resolve(frame.result);
      return;
    }
    if (frame.method === "session/update") {
      this.updateFrameCount += 1;
      const params = frame.params as { sessionId?: string; update?: Record<string, unknown> } | undefined;
      const update = params?.update ?? {};
      const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "unknown";
      this.updatesByKind.set(kind, (this.updatesByKind.get(kind) ?? 0) + 1);
      this.updateHistory.push({ sessionId: String(params?.sessionId ?? ""), update });
      for (const notify of [...this.updateWaiters]) notify();
      return;
    }
    if (frame.method === "session/request_permission" && frame.id !== undefined) {
      const params = frame.params as { options?: Array<{ optionId?: string }> } | undefined;
      const optionId = params?.options?.find((option) => option.optionId === "allow_once")?.optionId
        ?? params?.options?.[0]?.optionId
        ?? "allow_once";
      this.respond(frame.id, { outcome: { outcome: "selected", optionId } });
      return;
    }
    if (frame.method === "elicitation/create" && frame.id !== undefined) {
      this.respond(frame.id, { action: "accept", content: { answer: "benchmark answer" } });
      return;
    }
    if (frame.method && frame.id !== undefined) {
      this.send({ jsonrpc: "2.0", id: frame.id, error: { code: -32601, message: `benchmark client does not implement ${frame.method}` } });
    }
  }

  private send(frame: unknown): void {
    if (this.closed) throw new Error("agent process is closed");
    this.child.stdin!.write(`${JSON.stringify(frame)}\n`);
  }

  private respond(id: string | number, result: unknown): void {
    this.send({ jsonrpc: "2.0", id, result });
  }

  async waitReady(timeoutMs: number): Promise<number> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.readyPromise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`ACP ready notification timed out after ${timeoutMs}ms`)), timeoutMs);
          if (timer.unref) timer.unref();
        }),
      ]);
      return performance.now() - this.spawnedAt;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  requestTimed(method: string, params: unknown, timeoutMs: number): Promise<{ result: unknown; durationMs: number }> {
    const id = this.nextId;
    this.nextId += 1;
    const started = performance.now();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      if (timer.unref) timer.unref();
      this.pending.set(id, {
        method,
        timer,
        resolve: (result) => resolve({ result, durationMs: performance.now() - started }),
        reject,
      });
      try {
        this.send({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(errorMessage(error)));
      }
    });
  }

  waitForTurnIdle(sessionId: string, messageId: string, baseline: number, timeoutMs: number): Promise<string> {
    return new Promise((resolve, reject) => {
      const check = (): boolean => {
        for (let i = baseline; i < this.updateHistory.length; i += 1) {
          const entry = this.updateHistory[i]!;
          if (entry.sessionId !== sessionId) continue;
          const u = entry.update;
          if (u.sessionUpdate !== "state_update" || u.state !== "idle") continue;
          const meta = (u._meta && typeof u._meta === "object" ? u._meta : null) as { messageId?: string } | null;
          if (meta?.messageId && meta.messageId !== messageId) continue;
          cleanup();
          resolve(typeof u.stopReason === "string" ? u.stopReason : "end_turn");
          return true;
        }
        if (this.child.exitCode !== null || this.child.signalCode !== null) {
          cleanup();
          reject(new Error(`agent process exited before session ${sessionId} reached idle`));
          return true;
        }
        return false;
      };
      const cleanup = () => {
        clearTimeout(timer);
        this.updateWaiters.delete(onNotify);
      };
      const onNotify = () => {
        check();
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`timed out waiting for ACP v2 idle notification after ${timeoutMs}ms`));
      }, timeoutMs);
      if (timer.unref) timer.unref();
      this.updateWaiters.add(onNotify);
      check();
    });
  }

  memorySample(): MemorySample {
    return this.probe.sample();
  }

  stderrTail(): string {
    return tail(this.stderrLines.join("\n"), 1000);
  }

  validateCleanProtocol(): void {
    if (this.stdoutNoise.length) throw new Error(`ACP stdout contained non-protocol output: ${this.stdoutNoise.join("\\n")}`);
    const unexpected = this.stderrLines.filter((line) => !line.includes("[yanhuo-acp] ready"));
    if (unexpected.length) throw new Error(`ACP stderr contained unexpected diagnostics: ${unexpected.join("\\n")}`);
  }

  async close(graceMs: number): Promise<CloseMeasurement> {
    if (this.closed) {
      const finalMemory = this.memorySample();
      return { durationMs: 0, exitCode: null, signal: null, timedOut: false, finalMemory };
    }
    this.closed = true;
    const started = performance.now();
    try {
      this.child.stdin!.end();
    } catch {
      // The process may already have exited; waitForChildClose reports the actual state.
    }
    const wait = await waitForChildClose(this.child, graceMs);
    const durationMs = performance.now() - started;
    await delay(5);
    const finalMemory = this.memorySample();
    this.probe.close();
    return {
      durationMs,
      exitCode: wait.exitCode,
      signal: wait.signal,
      timedOut: wait.timedOut,
      finalMemory,
    };
  }
}

function createTargets(): TargetSpec[] {
  const exe = path.join(root, "dist", "windows-x64", "yanhuo.exe");
  if (!fs.existsSync(exe)) {
    throw new Error(`compiled executable is missing: ${exe}\nBuild it first with \`bun run build:windows\`, then rerun the benchmark.`);
  }
  const targets: TargetSpec[] = [{
    id: "windows-exe",
    label: "compiled windows-x64 executable",
    command: exe,
    argsPrefix: [],
    exists: true,
  }];
  const sourceEntry = path.join(root, "apps", "cli", "src", "main.ts");
  if (fs.existsSync(sourceEntry)) {
    targets.push({
      id: "source-bun",
      label: "source TypeScript entry under Bun",
      command: process.execPath,
      argsPrefix: [sourceEntry],
      exists: true,
    });
  } else {
    console.log(`[benchmark] source entry not found at ${sourceEntry}; source target will be omitted`);
  }
  return targets;
}

function commandArgs(target: TargetSpec, args: string[]): string[] {
  return [...target.argsPrefix, ...args];
}

async function measureAcpIteration(target: TargetSpec, fixture: FixtureInfo, env: NodeJS.ProcessEnv, iteration: number, options: CliOptions): Promise<AcpIterationResult> {
  const iterationHome = copyFixtureHomeForIteration(fixture, target.id, iteration);
  const client = new AcpBenchmarkClient(target.command, commandArgs(target, [
    "acp",
    "--home", iterationHome,
    "--cwd", fixture.cwd,
  ]), { cwd: fixture.cwd, env });

  let close: CloseMeasurement | null = null;
  try {
    const processReadyMs = await client.waitReady(options.timeoutMs);
    const initialize = await client.requestTimed("initialize", {
      protocolVersion: 2,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        elicitation: { form: true },
      },
      clientInfo: { name: "yanhuo-coder-benchmark", version: YANHUO_VERSION },
    }, options.timeoutMs);
    const initializeResult = initialize.result as { protocolVersion?: number };
    if (initializeResult.protocolVersion !== 2) throw new Error(`unexpected ACP protocol version: ${String(initializeResult.protocolVersion)}`);
    const afterInitialize = client.memorySample();

    const created = await client.requestTimed("session/new", { cwd: fixture.cwd, mcpServers: [] }, options.timeoutMs);
    const createdResult = created.result as { sessionId?: string };
    if (!createdResult.sessionId) throw new Error("session/new did not return a sessionId");
    const afterNew = client.memorySample();

    let sessionPromptMs: number | null = null;
    let promptStopReason: string | null = null;
    let afterPrompt: MemorySample | null = null;
    if (options.includePrompt) {
      const baseline = client.updateHistory.length;
      const promptStarted = performance.now();
      const prompt = await client.requestTimed("session/prompt", {
        sessionId: createdResult.sessionId,
        prompt: [{ type: "text", text: "Reply with the benchmark mock response only." }],
      }, options.timeoutMs);
      const promptResult = prompt.result as { stopReason?: string; messageId?: string };
      let stopReason: string | undefined;
      if (typeof promptResult.stopReason === "string") {
        stopReason = promptResult.stopReason;
        sessionPromptMs = prompt.durationMs;
      } else {
        if (typeof promptResult.messageId !== "string" || !promptResult.messageId) {
          throw new Error(`ACP v2 session/prompt did not return a messageId: ${JSON.stringify(promptResult)}`);
        }
        stopReason = await client.waitForTurnIdle(createdResult.sessionId, promptResult.messageId, baseline, options.timeoutMs);
        sessionPromptMs = performance.now() - promptStarted;
      }
      if (stopReason !== "end_turn") throw new Error(`session/prompt returned unexpected stopReason ${String(stopReason)}`);
      promptStopReason = stopReason;
      afterPrompt = client.memorySample();
    }

    const framesBeforeSmall = client.updateFrameCount;
    const bytesBeforeSmall = client.stdoutBytes;
    const resumedSmall = await client.requestTimed("session/resume", {
      sessionId: fixture.small.sessionId,
      cwd: fixture.cwd,
      mcpServers: [],
    }, options.timeoutMs);
    const smallResult = resumedSmall.result as { sessionId?: string };
    if (smallResult.sessionId !== fixture.small.sessionId) throw new Error("session/resume small returned the wrong sessionId");
    const smallReplayFrames = client.updateFrameCount - framesBeforeSmall;
    const smallReplayBytes = client.stdoutBytes - bytesBeforeSmall;
    const afterResumeSmall = client.memorySample();

    const framesBeforeLarge = client.updateFrameCount;
    const bytesBeforeLarge = client.stdoutBytes;
    const resumedLarge = await client.requestTimed("session/resume", {
      sessionId: fixture.large.sessionId,
      cwd: fixture.cwd,
      mcpServers: [],
    }, options.timeoutMs);
    const largeResult = resumedLarge.result as { sessionId?: string };
    if (largeResult.sessionId !== fixture.large.sessionId) throw new Error("session/resume large returned the wrong sessionId");
    const largeReplayFrames = client.updateFrameCount - framesBeforeLarge;
    const largeReplayBytes = client.stdoutBytes - bytesBeforeLarge;
    const afterResumeLarge = client.memorySample();

    client.validateCleanProtocol();
    close = await client.close(Math.min(options.timeoutMs, 8000));
    return {
      iteration,
      processReadyMs,
      initializeMs: initialize.durationMs,
      sessionNewMs: created.durationMs,
      sessionPromptMs,
      resumeSmallMs: resumedSmall.durationMs,
      resumeLargeMs: resumedLarge.durationMs,
      closeMs: close.durationMs,
      promptStopReason,
      newSessionId: createdResult.sessionId,
      smallSessionId: fixture.small.sessionId,
      largeSessionId: fixture.large.sessionId,
      smallReplayFrames,
      largeReplayFrames,
      smallReplayBytes,
      largeReplayBytes,
      updateFrameCount: client.updateFrameCount,
      stdoutBytes: client.stdoutBytes,
      stderrBytes: client.stderrBytes,
      exitCode: close.exitCode,
      signal: close.signal,
      forcedKill: close.timedOut,
      stderrTail: client.stderrTail(),
      updatesByKind: Object.fromEntries([...client.updatesByKind.entries()].sort(([a], [b]) => a.localeCompare(b))),
      memory: {
        afterInitialize,
        afterNew,
        afterPrompt,
        afterResumeSmall,
        afterResumeLarge,
        final: close.finalMemory,
      },
    };
  } finally {
    if (!close) await client.close(Math.min(options.timeoutMs, 8000));
    if (!options.keepTemp) fs.rmSync(iterationHome, { recursive: true, force: true });
  }
}

function orderedTargetsForRound(targets: TargetSpec[], round: number): TargetSpec[] {
  return round % 2 === 0 ? targets : [...targets].reverse();
}

async function measureAll(targets: TargetSpec[], fixture: FixtureInfo, env: NodeJS.ProcessEnv, options: CliOptions): Promise<TargetMeasurements[]> {
  const measurements = new Map<string, TargetMeasurements>();
  for (const target of targets) {
    measurements.set(target.id, {
      target,
      startup: { "--version": [], "--help": [] },
      acpIterations: [],
    });
  }

  console.log(`[benchmark] startup: ${options.startupIterations} measured iteration(s), ${options.warmupIterations} warmup round(s)`);
  for (let round = 0; round < options.warmupIterations; round += 1) {
    for (const target of orderedTargetsForRound(targets, round)) {
      for (const flag of ["--version", "--help"]) {
        await measureProcess(target.command, commandArgs(target, [flag]), {
          cwd: fixture.cwd,
          env,
          timeoutMs: options.timeoutMs,
        });
      }
    }
  }
  for (let iteration = 0; iteration < options.startupIterations; iteration += 1) {
    for (const target of orderedTargetsForRound(targets, iteration)) {
      for (const flag of ["--version", "--help"]) {
        const sample = await measureProcess(target.command, commandArgs(target, [flag]), {
          cwd: fixture.cwd,
          env,
          timeoutMs: options.timeoutMs,
        });
        measurements.get(target.id)!.startup[flag]!.push(sample);
      }
    }
  }

  console.log(`[benchmark] ACP: ${options.acpIterations} measured iteration(s), ${options.warmupIterations} warmup round(s)`);
  for (let round = 0; round < options.warmupIterations; round += 1) {
    for (const target of orderedTargetsForRound(targets, round + 1)) {
      await measureAcpIteration(target, fixture, env, -1 - round, options);
    }
  }
  for (let iteration = 0; iteration < options.acpIterations; iteration += 1) {
    for (const target of orderedTargetsForRound(targets, iteration)) {
      const sample = await measureAcpIteration(target, fixture, env, iteration, options);
      measurements.get(target.id)!.acpIterations.push(sample);
    }
  }

  return targets.map((target) => measurements.get(target.id)!);
}

function memoryAt(iteration: AcpIterationResult, stage: keyof AcpIterationResult["memory"]): MemorySample | null {
  return iteration.memory[stage];
}

function validateMemoryCoverage(measurements: TargetMeasurements[]): void {
  const missing: string[] = [];
  for (const measurement of measurements) {
    for (const [flag, samples] of Object.entries(measurement.startup)) {
      samples.forEach((sample, index) => {
        if (sample.peakRssBytes === null) missing.push(`${measurement.target.id} startup ${flag} sample ${index + 1}${sample.memoryError ? ` (${sample.memoryError})` : ""}`);
      });
    }
    for (const sample of measurement.acpIterations) {
      if (sample.memory.final.peakRssBytes === null) missing.push(`${measurement.target.id} ACP iteration ${sample.iteration + 1}${sample.memory.final.error ? ` (${sample.memory.final.error})` : ""}`);
    }
  }
  if (missing.length) {
    throw new Error(`RSS measurement was required but unavailable for ${missing.length} sample(s): ${missing.slice(0, 6).join("; ")}${missing.length > 6 ? "; ..." : ""}`);
  }
}

function buildTargetReport(measurement: TargetMeasurements): TargetReport {
  const startup: Record<string, StartupCommandReport> = {};
  for (const [flag, samples] of Object.entries(measurement.startup)) {
    startup[flag] = {
      samples,
      durationMs: summarize(samples.map((sample) => sample.durationMs)),
      peakRssBytes: summarizeNullable(samples.map((sample) => sample.peakRssBytes), 0),
    };
  }

  const iterations = measurement.acpIterations;
  const timingValues: Record<string, Array<number | null>> = {
    processReadyMs: iterations.map((sample) => sample.processReadyMs),
    initializeMs: iterations.map((sample) => sample.initializeMs),
    sessionNewMs: iterations.map((sample) => sample.sessionNewMs),
    sessionPromptMs: iterations.map((sample) => sample.sessionPromptMs),
    resumeSmallMs: iterations.map((sample) => sample.resumeSmallMs),
    resumeLargeMs: iterations.map((sample) => sample.resumeLargeMs),
    closeMs: iterations.map((sample) => sample.closeMs),
  };
  const timingsMs: Record<string, StatsSummary | null> = {};
  for (const [key, values] of Object.entries(timingValues)) timingsMs[key] = summarizeNullable(values);

  const replayValues: Record<string, Array<number | null>> = {
    smallReplayFrames: iterations.map((sample) => sample.smallReplayFrames),
    largeReplayFrames: iterations.map((sample) => sample.largeReplayFrames),
    smallReplayBytes: iterations.map((sample) => sample.smallReplayBytes),
    largeReplayBytes: iterations.map((sample) => sample.largeReplayBytes),
    updateFrameCount: iterations.map((sample) => sample.updateFrameCount),
  };
  const replayFrames: Record<string, StatsSummary | null> = {};
  for (const [key, values] of Object.entries(replayValues)) replayFrames[key] = summarizeNullable(values, key.endsWith("Bytes") ? 0 : 1);

  const memoryStages: Record<string, { currentRssBytes: StatsSummary | null; peakRssBytes: StatsSummary | null }> = {};
  for (const stage of ["afterInitialize", "afterNew", "afterPrompt", "afterResumeSmall", "afterResumeLarge", "final"] as const) {
    const samples = iterations.map((sample) => memoryAt(sample, stage)).filter((sample): sample is MemorySample => sample !== null);
    memoryStages[stage] = {
      currentRssBytes: summarizeNullable(samples.map((sample) => sample.currentRssBytes), 0),
      peakRssBytes: summarizeNullable(samples.map((sample) => sample.peakRssBytes), 0),
    };
  }

  return {
    id: measurement.target.id,
    label: measurement.target.label,
    command: measurement.target.command,
    argsPrefix: measurement.target.argsPrefix,
    startup,
    acp: {
      iterations,
      timingsMs,
      replayFrames,
      memoryStages,
      protocolBytes: summarizeNullable(iterations.map((sample) => sample.stdoutBytes), 0),
      forcedKills: iterations.filter((sample) => sample.forcedKill).length,
    },
  };
}

function formatMs(value: number | null | undefined): string {
  return typeof value === "number" ? `${value.toFixed(1)} ms` : "n/a";
}

function formatBytes(value: number | null | undefined): string {
  if (typeof value !== "number") return "n/a";
  if (Math.abs(value) < MIB) return `${(value / 1024).toFixed(1)} KiB`;
  return `${(value / MIB).toFixed(2)} MiB`;
}

function statsCells(stats: StatsSummary | null, formatter: (value: number) => string): string {
  if (!stats) return "n/a | n/a | n/a | n/a";
  return `${formatter(stats.mean)} | ${formatter(stats.median)} | ${formatter(stats.p95)} | ${formatter(stats.max)}`;
}

function markdownReport(report: {
  generatedAt: string;
  environment: Record<string, unknown>;
  options: CliOptions;
  fixture: FixtureInfo;
  targets: TargetReport[];
  mockModel: { requestCount: number; requestBytes: number };
  cleanup: Record<string, unknown>;
  observations: string[];
}): string {
  const lines: string[] = [];
  lines.push("# Yanhuo Coder performance benchmark summary", "");
  lines.push(`Generated: ${report.generatedAt}`);
  lines.push(`Host: ${String(report.environment.platform)} ${String(report.environment.release)} (${String(report.environment.arch)}), Bun ${String(report.environment.bunVersion)}, CPUs ${String(report.environment.cpuCount)} × ${String(report.environment.cpuModel)}`);
  lines.push(`Iterations: startup ${report.options.startupIterations}, ACP ${report.options.acpIterations}, warmup rounds ${report.options.warmupIterations}. Mock model latency: ${report.options.mockLatencyMs} ms.`);
  lines.push("");
  lines.push("## Fixtures", "");
  lines.push("| fixture | turns | messages | events | events.jsonl | meta.json |");
  lines.push("|---|---:|---:|---:|---:|---:|");
  for (const fixture of [report.fixture.small, report.fixture.large]) {
    const name = fixture === report.fixture.small ? "small" : "large";
    lines.push(`| ${name} | ${fixture.turns} | ${fixture.messageCount} | ${fixture.eventCount} | ${formatBytes(fixture.eventLogBytes)} | ${formatBytes(fixture.metaBytes)} |`);
  }
  lines.push("");
  lines.push(`Fixture generation through SessionStore durable event appends took ${report.fixture.generationMs.toFixed(1)} ms.`);
  lines.push("");
  lines.push("## Startup latency and peak RSS", "");
  lines.push("| target | command | mean | median | p95 | max | mean peak RSS |");
  lines.push("|---|---|---:|---:|---:|---:|---:|");
  for (const target of report.targets) {
    for (const flag of ["--version", "--help"]) {
      const row = target.startup[flag];
      if (!row) continue;
      lines.push(`| ${target.id} | \`${flag}\` | ${formatMs(row.durationMs.mean)} | ${formatMs(row.durationMs.median)} | ${formatMs(row.durationMs.p95)} | ${formatMs(row.durationMs.max)} | ${formatBytes(row.peakRssBytes?.mean ?? null)} |`);
    }
  }
  lines.push("");
  lines.push("## ACP lifecycle timings", "");
  lines.push("| target | metric | mean | median | p95 | max |");
  lines.push("|---|---|---:|---:|---:|---:|");
  const metricLabels: Array<[string, string]> = [
    ["processReadyMs", "process ready"],
    ["initializeMs", "initialize"],
    ["sessionNewMs", "session/new"],
    ["sessionPromptMs", "session/prompt (mock model)"],
    ["resumeSmallMs", "session/resume small"],
    ["resumeLargeMs", "session/resume large"],
    ["closeMs", "close"],
  ];
  for (const target of report.targets) {
    for (const [key, label] of metricLabels) {
      lines.push(`| ${target.id} | ${label} | ${statsCells(target.acp.timingsMs[key] ?? null, (value) => `${value.toFixed(1)} ms`)} |`);
    }
  }
  lines.push("");
  lines.push("## ACP RSS", "");
  lines.push("| target | stage | mean current RSS | mean peak RSS | max peak RSS |");
  lines.push("|---|---|---:|---:|---:|");
  for (const target of report.targets) {
    for (const stage of ["afterInitialize", "afterNew", "afterPrompt", "afterResumeSmall", "afterResumeLarge", "final"]) {
      const stats = target.acp.memoryStages[stage];
      if (!stats) continue;
      const label = stage === "final" ? "final (after process exit)" : stage;
      const current = stage === "final" ? null : stats.currentRssBytes?.mean ?? null;
      lines.push(`| ${target.id} | ${label} | ${formatBytes(current)} | ${formatBytes(stats.peakRssBytes?.mean ?? null)} | ${formatBytes(stats.peakRssBytes?.max ?? null)} |`);
    }
  }
  lines.push("");
  lines.push("## Replay volume", "");
  lines.push("| target | metric | mean | median | p95 | max |");
  lines.push("|---|---|---:|---:|---:|---:|");
  for (const target of report.targets) {
    for (const key of ["smallReplayFrames", "largeReplayFrames", "smallReplayBytes", "largeReplayBytes"]) {
      const stats = target.acp.replayFrames[key] ?? null;
      const bytes = key.endsWith("Bytes");
      lines.push(`| ${target.id} | ${key} | ${statsCells(stats, (value) => bytes ? formatBytes(value) : value.toFixed(0))} |`);
    }
  }
  lines.push("");
  lines.push("## Cleanup and mock model", "");
  lines.push(`- Mock model requests: ${report.mockModel.requestCount} (${report.mockModel.requestBytes} bytes received)`);
  lines.push(`- Temporary files before cleanup: ${String(report.cleanup.tempFilesBeforeCleanup)} files, ${formatBytes(typeof report.cleanup.tempBytesBeforeCleanup === "number" ? report.cleanup.tempBytesBeforeCleanup : null)}`);
  lines.push(`- Active benchmark child processes after close: ${String(report.cleanup.activeChildPidsCount)}`);
  lines.push(`- Temporary root removed: ${String(report.cleanup.tempRootRemoved)}`);
  lines.push(`- Forced benchmark-child kills: ${report.targets.reduce((total, target) => total + target.acp.forcedKills, 0)}`);
  lines.push("");
  lines.push("## Automated observations", "");
  for (const observation of report.observations) lines.push(`- ${observation}`);
  lines.push("");
  return `${lines.join("\n")}\n`;
}

function buildObservations(targets: TargetReport[]): string[] {
  const observations: string[] = [];
  const exe = targets.find((target) => target.id === "windows-exe");
  const source = targets.find((target) => target.id === "source-bun");
  if (exe && source) {
    for (const flag of ["--version", "--help"]) {
      const exeMean = exe.startup[flag]?.durationMs.mean;
      const sourceMean = source.startup[flag]?.durationMs.mean;
      if (exeMean && sourceMean) {
        const ratio = sourceMean / exeMean;
        observations.push(`${flag}: source/Bun mean is ${ratio.toFixed(2)}× the compiled executable mean (${sourceMean.toFixed(1)} ms vs ${exeMean.toFixed(1)} ms).`);
      }
    }
  }
  for (const target of targets) {
    const small = target.acp.timingsMs.resumeSmallMs?.mean;
    const large = target.acp.timingsMs.resumeLargeMs?.mean;
    if (small && large) {
      observations.push(`${target.id}: large-session resume mean is ${(large / small).toFixed(2)}× small-session resume mean (${large.toFixed(1)} ms vs ${small.toFixed(1)} ms).`);
    }
    const finalPeak = target.acp.memoryStages.final?.peakRssBytes;
    if (finalPeak) observations.push(`${target.id}: ACP process peak RSS averaged ${(finalPeak.mean / MIB).toFixed(2)} MiB and reached at most ${(finalPeak.max / MIB).toFixed(2)} MiB.`);
  }
  return observations;
}

async function closeMockServer(server: MockModelServer | null): Promise<void> {
  if (!server) return;
  await server.close().catch((error) => {
    console.error(`[benchmark] warning: failed to close mock model server cleanly: ${errorMessage(error)}`);
  });
}

async function run(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed === "help") {
    console.log(usage());
    return;
  }
  const options = parsed;
  if (process.platform !== "win32") {
    throw new Error(`this benchmark targets dist/windows-x64/yanhuo.exe and must run on a Windows host; current platform is ${process.platform}`);
  }
  try {
    getWindowsMemoryApi();
  } catch (error) {
    throw new Error(`Windows RSS measurement is unavailable through bun:ffi/psapi: ${errorMessage(error)}`);
  }

  const targets = createTargets();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "yanhuo-coder-benchmark-"));
  let mock: MockModelServer | null = null;
  let fixture: FixtureInfo | null = null;
  let measurements: TargetMeasurements[] | null = null;
  let failure: unknown = null;

  try {
    mock = await startMockModel(options.mockLatencyMs);
    fixture = createFixtures(tempRoot, options.smallTurns, options.largeTurns, mock.baseUrl);
    const env = controlledEnv(fixture.providersFile);
    console.log(`[benchmark] temp root: ${tempRoot}`);
    console.log(`[benchmark] fixtures: small ${fixture.small.messageCount} messages/${formatBytes(fixture.small.eventLogBytes)}, large ${fixture.large.messageCount} messages/${formatBytes(fixture.large.eventLogBytes)}`);
    measurements = await measureAll(targets, fixture, env, options);
    validateMemoryCoverage(measurements);
    if (options.includePrompt && mock.requestCount === 0) {
      throw new Error("mock model did not receive any request; the ACP prompt measurement did not exercise the provider path");
    }
  } catch (error) {
    failure = error;
  }

  await closeMockServer(mock);
  const beforeCleanup = fixture ? directoryStats(tempRoot) : { files: 0, bytes: 0 };
  if (!options.keepTemp) fs.rmSync(tempRoot, { recursive: true, force: true });
  await delay(25);
  const leakedChildPids = [...activeChildren].map((child) => child.pid).filter((pid): pid is number => typeof pid === "number");
  const cleanup = {
    scopedToBenchmarkChildrenOnly: true,
    activeChildPidsCount: leakedChildPids.length,
    activeChildPids: leakedChildPids,
    tempRoot,
    tempRootRemoved: !fs.existsSync(tempRoot),
    keepTemp: options.keepTemp,
    tempFilesBeforeCleanup: beforeCleanup.files,
    tempBytesBeforeCleanup: beforeCleanup.bytes,
  };

  if (failure) throw failure;
  if (!fixture || !measurements || !mock) throw new Error("benchmark did not complete measurement collection");
  if (leakedChildPids.length) throw new Error(`benchmark child processes are still active: ${leakedChildPids.join(", ")}`);
  if (!options.keepTemp && fs.existsSync(tempRoot)) throw new Error(`temporary benchmark directory was not removed: ${tempRoot}`);

  const targetReports = measurements.map(buildTargetReport);
  const generatedAt = new Date().toISOString();
  const cpu = os.cpus()[0];
  const environment = {
    platform: process.platform,
    release: os.release(),
    arch: process.arch,
    bunVersion: Bun.version,
    nodeVersions: process.versions,
    cpuModel: cpu?.model ?? "unknown",
    cpuCount: os.cpus().length,
    totalMemoryBytes: os.totalmem(),
    root,
    executable: path.join(root, "dist", "windows-x64", "yanhuo.exe"),
    executableBytes: fs.statSync(path.join(root, "dist", "windows-x64", "yanhuo.exe")).size,
  };
  const observations = buildObservations(targetReports);
  const report = {
    schemaVersion: 1,
    generatedAt,
    scope: "measurement-only benchmark; no production code optimization or real model quota",
    environment,
    options: {
      ...options,
      outputDir: path.resolve(options.outputDir),
    },
    fixture: {
      home: fixture.home,
      cwd: fixture.cwd,
      providersFile: fixture.providersFile,
      small: fixture.small,
      large: fixture.large,
      generationMs: fixture.generationMs,
      temporaryFiles: fixture.temporaryFiles,
      temporaryBytes: fixture.temporaryBytes,
    },
    mockModel: {
      baseUrl: mock.baseUrl,
      requestCount: mock.requestCount,
      requestBytes: mock.requestBytes,
      latencyMs: options.mockLatencyMs,
    },
    targets: targetReports,
    cleanup,
    observations,
  };

  fs.mkdirSync(options.outputDir, { recursive: true });
  const jsonPath = path.join(options.outputDir, "performance-benchmark.json");
  const markdownPath = path.join(options.outputDir, "performance-benchmark.md");
  fs.writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  fs.writeFileSync(markdownPath, markdownReport({
    generatedAt,
    environment,
    options: report.options,
    fixture: report.fixture,
    targets: targetReports,
    mockModel: report.mockModel,
    cleanup,
    observations,
  }), "utf8");

  console.log(`[benchmark] complete — JSON: ${jsonPath}`);
  console.log(`[benchmark] complete — Markdown: ${markdownPath}`);
  for (const observation of observations) console.log(`[benchmark] ${observation}`);
}

run().catch((error) => {
  console.error(`[benchmark] FAIL: ${errorMessage(error)}`);
  console.error("[benchmark] If the executable is missing or stale, run `bun run build:windows` first.");
  process.exitCode = 1;
});
