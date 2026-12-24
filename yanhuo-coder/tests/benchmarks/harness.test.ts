import { afterEach, describe, expect, test } from "bun:test";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createAgentRuntime } from "../../packages/runtime/src/index";
import { SessionStore } from "../../packages/sessions/src/index";
import { validateToolMessagePairing } from "../../packages/context/src/index";
import { runAcpPromptTurn } from "../../scripts/real-model-acceptance-lib";
import { AcpTestClient } from "../helpers/acpClient";
import { openAiChatTextSse, openAiChatToolCallSse, startMockModelServer, type MockModelRequest } from "../helpers/mockModelServer";
import {
  computeBenchmarkSummary,
  RealModeAuthorizationError,
  renderBenchmarkSummary,
  runCodingBenchmark,
  type BenchmarkTaskReport,
} from "./runner";
import { benchmarkTasks, taskA, taskB, taskF, taskG } from "./tasks";
import type { BenchmarkTask } from "./types";
import { createVerificationContext } from "./verify";
import { diffWorkspaces, evaluateChangePolicy, snapshotWorkspace } from "./workspaceAudit";

const repositoryRoot = path.resolve(import.meta.dirname, "..", "..");
const cliEntrypoint = path.join(repositoryRoot, "apps", "cli", "src", "main.ts");

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

registerTempDirCleanup();

function tempDir(prefix: string): string {
  return makeTempDir(prefix);
}

function writeMockHomeConfig(
  home: string,
  baseUrl: string,
  options: { permissionMode?: "default" | "bypassPermissions"; contextWindow?: number } = {},
): void {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
    version: 3,
    active: { providerId: "mock", model: "m", reasoningEffort: "medium" },
    providers: [{
      id: "mock",
      name: "Mock Provider",
      protocol: "openai-chat",
      baseUrl,
      apiKey: "mock-key",
      defaultModel: "m",
      maxRetries: 0,
      models: [{
        id: "m",
        label: "Mock Model",
        contextWindow: options.contextWindow ?? 128000,
        maxOutputTokens: 2048,
        supportsReasoning: false,
        supportsTools: true,
        supportsParallelToolCalls: true,
      }],
    }],
    mcpServers: {},
    permissionDefaults: { mode: options.permissionMode ?? "bypassPermissions", allow: [], deny: [], ask: [] },
    hooks: [],
    memory: { enabled: false, projectFiles: false },
    trustedProjects: [],
    ui: { theme: "system", showReasoning: false },
  }, null, 2));
}

function startAcpClient(
  home: string,
  cwd: string,
  options: { manualPermissions?: boolean; permissionOption?: string; onServerRequest?: (frame: Record<string, unknown>) => void } = {},
): AcpTestClient {
  const client = new AcpTestClient(process.execPath, [cliEntrypoint, "acp", "--home", home, "--cwd", cwd], {
    cwd,
    env: {
      NO_COLOR: "1",
      YANHUO_CODER_HOME: home,
      YANHUO_CODER_PROVIDERS: undefined,
      YANHUO_CODER_PROVIDERS_PATH: undefined,
      YANHUO_MODEL_PROXY_PROVIDERS: undefined,
      YANHUO_MODEL_PROXY_PROVIDERS_PATH: undefined,
    },
    ...(options.manualPermissions !== undefined ? { manualPermissions: options.manualPermissions } : {}),
    permissionOption: options.permissionOption ?? "allow_once",
    ...(options.onServerRequest ? { onServerRequest: (frame) => options.onServerRequest!(frame as unknown as Record<string, unknown>) } : {}),
  });
  cleanup.push(() => client.close());
  return client;
}

function createGate(): { promise: Promise<void>; open: () => void; isOpen: () => boolean } {
  let opened = false;
  let openFn!: () => void;
  const promise = new Promise<void>((resolve) => {
    openFn = () => {
      if (!opened) {
        opened = true;
        resolve();
      }
    };
  });
  return { promise, open: openFn, isOpen: () => opened };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function waitForChildExit(client: AcpTestClient, timeoutMs = 5_000): Promise<void> {
  if (client.child.exitCode !== null || client.child.signalCode !== null) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for child process exit")), timeoutMs);
    client.child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

describe("coding benchmark harness foundations", () => {
  test("workspace audit independently detects add/modify/delete and policy violations", () => {
    const workspace = tempDir("yc-benchmark-audit-");
    fs.writeFileSync(path.join(workspace, "keep.txt"), "same\n", "utf8");
    fs.writeFileSync(path.join(workspace, "modify.txt"), "before\n", "utf8");
    fs.writeFileSync(path.join(workspace, "delete.txt"), "delete\n", "utf8");
    const before = snapshotWorkspace(workspace);

    fs.writeFileSync(path.join(workspace, "modify.txt"), "after\n", "utf8");
    fs.rmSync(path.join(workspace, "delete.txt"));
    fs.writeFileSync(path.join(workspace, "added.txt"), "added\n", "utf8");
    const after = snapshotWorkspace(workspace);
    const diff = diffWorkspaces(before, after);

    expect(diff.modified).toEqual(["modify.txt"]);
    expect(diff.deleted).toEqual(["delete.txt"]);
    expect(diff.added).toEqual(["added.txt"]);
    expect(diff.changedFiles.sort()).toEqual(["added.txt", "delete.txt", "modify.txt"]);
    expect(diff.changes.find((change) => change.path === "modify.txt")?.diff).toContain("-before");
    expect(diff.changes.find((change) => change.path === "modify.txt")?.diff).toContain("+after");

    const policy = evaluateChangePolicy(diff, {
      allowed: ["modify.txt"],
      requiredChanged: ["modify.txt"],
      maxChangedFiles: 1,
    });
    expect(policy.passed).toBe(false);
    expect(policy.unexpectedChanges).toEqual(["added:added.txt", "deleted:delete.txt"]);
  });

  test("fixtures do not pre-create the answer files they ask the agent to produce and task G is implemented", () => {
    const workspaceB = tempDir("yc-benchmark-fixture-b-");
    taskB.createFixture(workspaceB);
    expect(fs.existsSync(path.join(workspaceB, "src", "slug.ts"))).toBe(false);
    expect(fs.existsSync(path.join(workspaceB, "tests", "slug.test.ts"))).toBe(false);

    const workspaceF = tempDir("yc-benchmark-fixture-f-");
    taskF.createFixture(workspaceF);
    const generated = fs.readdirSync(path.join(workspaceF, "src", "generated")).filter((name) => name.endsWith(".ts"));
    expect(generated.length).toBeGreaterThanOrEqual(90);

    expect(benchmarkTasks.find((task) => task.id === "G")?.implemented).toBe(true);
    const workspaceG = tempDir("yc-benchmark-fixture-g-");
    taskG.createFixture(workspaceG);
    expect(fs.existsSync(path.join(workspaceG, "src", "migration.ts"))).toBe(true);
    expect(fs.existsSync(path.join(workspaceG, "data", "records.jsonl"))).toBe(true);
    expect(fs.existsSync(path.join(workspaceG, "tests", "migration.test.ts"))).toBe(true);
    expect(fs.existsSync(path.join(workspaceG, "out", "checkpoint.log"))).toBe(false);
    expect(fs.existsSync(path.join(workspaceG, "out", "summary.json"))).toBe(false);
  });

  test("implemented task fixtures do not pass their independent verifiers before modification", async () => {
    const emptyDiff = {
      added: [],
      modified: [],
      deleted: [],
      changedFiles: [],
      changes: [],
      beforeTruncated: false,
      afterTruncated: false,
    };
    for (const task of benchmarkTasks.filter((row) => row.implemented)) {
      const workspace = tempDir(`yc-benchmark-negative-${task.id.toLowerCase()}-`);
      task.createFixture(workspace);
      const verification = await task.verify(createVerificationContext(workspace, emptyDiff));
      expect(verification.passed).toBe(false);
    }
  }, 30_000);

  test("real mode is locked unless explicitly authorized", async () => {
    const previous = process.env.YANHUO_CODING_BENCHMARK_REAL;
    delete process.env.YANHUO_CODING_BENCHMARK_REAL;
    try {
      let error: unknown = null;
      try {
        await runCodingBenchmark({ mode: "real", taskIds: ["A"] });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(RealModeAuthorizationError);
    } finally {
      if (previous === undefined) delete process.env.YANHUO_CODING_BENCHMARK_REAL;
      else process.env.YANHUO_CODING_BENCHMARK_REAL = previous;
    }
  });

  test("mock mode executes task A end-to-end through the real CLI harness", async () => {
    const report = await runCodingBenchmark({ mode: "mock", taskIds: ["A"], timeoutMs: 30_000 });
    const task = report.tasks[0];
    expect(report.ok).toBe(true);
    expect(report.summary.overallPass).toBe(true);
    expect(report.summary.coverageRate).toBe(1);
    expect(report.summary.executedSuccessRate).toBe(1);
    expect(task?.status).toBe("passed");
    expect(task?.metrics?.modelRequests).toBeGreaterThanOrEqual(3);
    expect(task?.metrics?.toolCalls).toBeGreaterThanOrEqual(3);
    expect(task?.metrics?.inputTokens).toBeGreaterThan(0);
    expect(task?.metrics?.outputTokens).toBeGreaterThan(0);
    expect(task?.metrics?.changedFileCount).toBe(1);
    expect(task?.metrics?.unexpectedChangeCount).toBe(0);
    expect(task?.verification?.checks.every((row) => row.passed)).toBe(true);
  }, 45_000);
});

describe("benchmark statistics, coverage, and overallPass enforcement", () => {
  test("computeBenchmarkSummary marks overallPass=false whenever any required task is skipped (never 100% overall pass)", () => {
    const makeRow = (id: string, status: "passed" | "failed" | "skipped", implemented = true): BenchmarkTaskReport => ({
      id,
      title: `Task ${id}`,
      capability: "test",
      status,
      implemented,
      orchestration: "single-turn",
      workspace: `/tmp/${id}`,
      durationMs: status === "skipped" ? 0 : 100,
    });
    const rows = [
      makeRow("A", "passed"),
      makeRow("B", "passed"),
      makeRow("C", "passed"),
      makeRow("D", "passed"),
      makeRow("E", "passed"),
      makeRow("F", "passed"),
      makeRow("G", "skipped", false),
    ];
    const summary = computeBenchmarkSummary(rows, 600);
    expect(summary.totalTasks).toBe(7);
    expect(summary.implementedTasks).toBe(6);
    expect(summary.tasksRun).toBe(6);
    expect(summary.tasksPassed).toBe(6);
    expect(summary.tasksFailed).toBe(0);
    expect(summary.tasksSkipped).toBe(1);
    expect(summary.coverageRate).toBeCloseTo(6 / 7, 5);
    expect(summary.executedSuccessRate).toBe(1);
    expect(summary.overallPass).toBe(false);
  });

  test("runCodingBenchmark returns ok=false and overallPass=false when a required task is unimplemented/skipped", async () => {
    const skippedPlaceholder: BenchmarkTask = {
      ...taskG,
      implemented: false,
      implementationNote: "simulated skipped required task",
    };
    const report = await runCodingBenchmark({
      mode: "mock",
      tasksOverride: [taskA, skippedPlaceholder],
      timeoutMs: 30_000,
    });
    expect(report.mode).toBe("mock");
    expect(report.ok).toBe(false);
    expect(report.summary.totalTasks).toBe(2);
    expect(report.summary.implementedTasks).toBe(1);
    expect(report.summary.tasksRun).toBe(1);
    expect(report.summary.tasksPassed).toBe(1);
    expect(report.summary.tasksFailed).toBe(0);
    expect(report.summary.tasksSkipped).toBe(1);
    expect(report.summary.coverageRate).toBe(0.5);
    expect(report.summary.executedSuccessRate).toBe(1);
    expect(report.summary.overallPass).toBe(false);

    const rendered = renderBenchmarkSummary(report);
    expect(rendered).toContain("MOCK/scripted harness self-check");
    expect(rendered).toContain("overallPass=false");
    expect(rendered).toContain("coverage=1/2 (50.0%)");
    expect(rendered).toContain("skipped=1");
  }, 45_000);

  test("full mock suite A-G runs all 7 implemented tasks with 100% coverage and overallPass=true", async () => {
    const report = await runCodingBenchmark({ mode: "mock", timeoutMs: 45_000 });
    expect(report.mode).toBe("mock");
    expect(report.ok).toBe(true);
    expect(report.summary.totalTasks).toBe(7);
    expect(report.summary.implementedTasks).toBe(7);
    expect(report.summary.tasksRun).toBe(7);
    expect(report.summary.tasksPassed).toBe(7);
    expect(report.summary.tasksFailed).toBe(0);
    expect(report.summary.tasksSkipped).toBe(0);
    expect(report.summary.coverageRate).toBe(1);
    expect(report.summary.executedSuccessRate).toBe(1);
    expect(report.summary.overallPass).toBe(true);
    expect(report.tasks.map((t) => `${t.id}:${t.status}`)).toEqual([
      "A:passed",
      "B:passed",
      "C:passed",
      "D:passed",
      "E:passed",
      "F:passed",
      "G:passed",
    ]);
  }, 90_000);
});

describe("Task G and comprehensive cancel / crash / lock / idempotency / uncertain-side-effect recovery", () => {
  test("1. normal cancel: Task G executes mid-turn cancel, process restart, session/load without auto-retry, preserves manual edit, and avoids duplicate checkpoint", async () => {
    const report = await runCodingBenchmark({ mode: "mock", taskIds: ["G"], timeoutMs: 45_000 });
    expect(report.ok).toBe(true);
    expect(report.summary.overallPass).toBe(true);
    const task = report.tasks[0]!;
    expect(task.status).toBe("passed");
    expect(task.orchestration).toBe("cancel-resume");
    const cr = task.cancelResume;
    expect(cr).toBeDefined();
    if (!cr) throw new Error("expected cancelResume audit");
    expect(cr.firstSideEffectPresentBeforeCancel).toBe(true);
    expect(cr.cancelStopReason).toBe("cancelled");
    expect(cr.firstProcessExited).toBe(true);
    expect(cr.firstProcessPid).toBeDefined();
    expect(cr.secondProcessPid).toBeDefined();
    expect(cr.firstProcessPid !== cr.secondProcessPid).toBe(true);
    expect(cr.downtimeManualEditApplied).toBe(true);
    expect(cr.loadAutoSubmittedModelRequest).toBe(false);
    expect(cr.requestsBeforeLoad).toBe(cr.requestsAfterLoad);
    expect(cr.resumeStopReason).toBe("end_turn");
    expect(task.metrics?.unexpectedChangeCount).toBe(0);
    expect(task.verification?.checks.every((row) => row.passed)).toBe(true);
  }, 60_000);

  test("2. forced process termination (SIGKILL): reclaims stale writer lock, recovers interrupted session without auto-retry, and finishes idempotently", async () => {
    const home = tempDir("yc-cr-sigkill-home-");
    const cwd = tempDir("yc-cr-sigkill-cwd-");
    const barrierReached = createGate();
    const barrierRelease = createGate();
    let phase: "crash" | "resume" = "crash";
    let resumeStep = 0;

    const server = await startMockModelServer(async (req: MockModelRequest) => {
      if (phase === "crash") {
        const body = req.body as { messages?: Array<{ role?: string }> };
        const toolCount = (body.messages ?? []).filter((m) => m.role === "tool").length;
        if (toolCount === 0) {
          return {
            sse: openAiChatToolCallSse([{ id: "kill-step1", name: "write_file", arguments: { path: "out/step1.log", content: "step1-once\n" } }]),
          };
        }
        // Step 1 wrote to disk; now block inside model step 2 so SIGKILL hits mid-turn while lock is held.
        barrierReached.open();
        await barrierRelease.promise;
        return { sse: openAiChatTextSse("never reached") };
      }
      if (resumeStep++ === 0) {
        return {
          sse: openAiChatToolCallSse([{ id: "kill-step2", name: "write_file", arguments: { path: "out/step2.log", content: "step2-after-sigkill\n" } }]),
        };
      }
      return { sse: openAiChatTextSse("Recovered after SIGKILL without duplicating step 1.") };
    });
    cleanup.push(() => {
      barrierRelease.open();
      return server.close();
    });
    writeMockHomeConfig(home, server.baseUrl);

    const acp1 = startAcpClient(home, cwd);
    await acp1.request("initialize", { protocolVersion: 2 });
    const created = await acp1.request("session/new", { cwd, mcpServers: [] }) as { sessionId: string };
    const sessionId = created.sessionId;
    await acp1.request("session/set_mode", { sessionId, modeId: "bypassPermissions" });

    const turn1 = runAcpPromptTurn(acp1, { protocolVersion: 2, sessionId, text: "do step1 then step2", timeoutMs: 15_000 });
    await barrierReached.promise;
    expect(fs.existsSync(path.join(cwd, "out", "step1.log"))).toBe(true);

    // Brutal crash: SIGKILL leaves writer lock and active running state on disk.
    acp1.child.kill("SIGKILL");
    await waitForChildExit(acp1);
    const turn1Outcome = await turn1;
    expect(turn1Outcome.status).toBe("process_exited");
    barrierRelease.open();

    // Fresh process 2 must reclaim dead PID's stale lock cleanly on session/load and NOT auto-submit model request.
    phase = "resume";
    const requestsBeforeLoad = server.requests.filter((r) => r.method === "POST").length;
    const acp2 = startAcpClient(home, cwd);
    await acp2.request("initialize", { protocolVersion: 2 });
    await acp2.request("session/load", { sessionId, cwd });
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(server.requests.filter((r) => r.method === "POST").length).toBe(requestsBeforeLoad);

    await acp2.request("session/set_mode", { sessionId, modeId: "bypassPermissions" });
    const turn2 = await runAcpPromptTurn(acp2, { protocolVersion: 2, sessionId, text: "continue step 2 without duplicating step 1", timeoutMs: 15_000 });
    expect(turn2.status).toBe("end_turn");
    expect(fs.readFileSync(path.join(cwd, "out", "step1.log"), "utf8")).toBe("step1-once\n");
    expect(fs.readFileSync(path.join(cwd, "out", "step2.log"), "utf8")).toBe("step2-after-sigkill\n");
    acp2.validateCleanStdout();
  }, 45_000);

  test("3. tool completed on disk before durable tool result reached model: recovery marks interrupted tool without blind retry", async () => {
    const home = tempDir("yc-cr-disk-before-result-home-");
    const cwd = tempDir("yc-cr-disk-before-result-cwd-");
    const store = new SessionStore(path.join(home, "sessions"));
    const session = store.create({ cwd, model: "mock::m", mode: "bypassPermissions" });

    // Simulate exact crash boundary: tool wrote side effect to disk & tool.started was journaled,
    // then process died BEFORE message.tool reached journal or model.
    fs.mkdirSync(path.join(cwd, "out"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "out", "disk-effect.log"), "committed-on-disk-once\n", "utf8");
    store.append(session.id, "message.user", { message: { role: "user", content: "write disk-effect.log then finalize" } });
    store.append(session.id, "message.assistant", {
      message: {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "tc-disk-1", name: "write_file", argumentsJson: JSON.stringify({ path: "out/disk-effect.log", content: "committed-on-disk-once\n" }) }],
      },
    });
    store.append(session.id, "tool.started", { toolCallId: "tc-disk-1", name: "write_file", input: { path: "out/disk-effect.log" } });
    store.recordState(session, "executing_tool", "turn-crashed");
    store.releaseLock(session.id);

    // Reopen via fresh SessionStore: recovery MUST inject synthetic error tool message (no blind auto-retry).
    const recoveredStore = new SessionStore(path.join(home, "sessions"));
    const recovered = recoveredStore.open(session.id, { cwd, lock: true });
    expect(recovered).not.toBeNull();
    if (!recovered) throw new Error("expected recovered session");
    expect(recovered.status).toBe("interrupted");
    const recoveredToolMsg = recovered.messages.find(
      (m): m is Extract<(typeof recovered.messages)[number], { role: "tool" }> => m.role === "tool" && m.toolCallId === "tc-disk-1",
    );
    expect(recoveredToolMsg?.isError).toBe(true);
    expect(recoveredToolMsg?.content).toContain("not retried automatically");
    expect(recoveredToolMsg?.content).toContain("Verify workspace state");
    expect(validateToolMessagePairing(recovered!.messages).ok).toBe(true);
    recoveredStore.releaseLock(session.id);

    // Resume via fresh ACP process: inspect disk state first, do NOT overwrite/duplicate disk-effect.log, then finalize.
    let modelStep = 0;
    let sawRecoveryWarningInModelRequest = false;
    const server = await startMockModelServer((req) => {
      if (req.rawBody.includes("not retried automatically")) sawRecoveryWarningInModelRequest = true;
      if (modelStep++ === 0) {
        return { sse: openAiChatToolCallSse([{ id: "tc-verify-1", name: "read_file", arguments: { path: "out/disk-effect.log" } }]) };
      }
      if (modelStep === 2) {
        return { sse: openAiChatToolCallSse([{ id: "tc-final-1", name: "write_file", arguments: { path: "out/finalized.txt", content: "verified-existing-disk-effect\n" } }]) };
      }
      return { sse: openAiChatTextSse("Verified disk-effect.log was already written; finalized without duplicating it.") };
    });
    cleanup.push(server.close);
    writeMockHomeConfig(home, server.baseUrl);

    const acp = startAcpClient(home, cwd);
    await acp.request("initialize", { protocolVersion: 2 });
    const reqsBefore = server.requests.length;
    await acp.request("session/load", { sessionId: session.id, cwd });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(server.requests.length).toBe(reqsBefore);

    const turn = await runAcpPromptTurn(acp, { protocolVersion: 2, sessionId: session.id, text: "verify disk state and finalize", timeoutMs: 15_000 });
    expect(turn.status).toBe("end_turn");
    expect(sawRecoveryWarningInModelRequest).toBe(true);
    expect(fs.readFileSync(path.join(cwd, "out", "disk-effect.log"), "utf8")).toBe("committed-on-disk-once\n");
    expect(fs.readFileSync(path.join(cwd, "out", "finalized.txt"), "utf8")).toBe("verified-existing-disk-effect\n");
    acp.validateCleanStdout();
  }, 45_000);

  test("4. interruption while waiting for permission: pending tool never executes before approval, and resume executes once after approval", async () => {
    const home = tempDir("yc-cr-perm-home-");
    const cwd = tempDir("yc-cr-perm-cwd-");
    let step = 0;
    const server = await startMockModelServer((req) => {
      const body = req.body as { messages?: Array<{ role?: string; isError?: boolean; content?: string }> };
      const succeededWrite = (body.messages ?? []).some((m) => m.role === "tool" && typeof m.content === "string" && !m.content.startsWith("error:"));
      if (!succeededWrite) {
        step += 1;
        return {
          sse: openAiChatToolCallSse([{ id: `perm-write-${step}`, name: "write_file", arguments: { path: "out/guarded.txt", content: "approved-once\n" } }]),
        };
      }
      return { sse: openAiChatTextSse("Guarded file written once after permission approval.") };
    });
    cleanup.push(server.close);
    writeMockHomeConfig(home, server.baseUrl, { permissionMode: "default" });

    let permRequestReceived = false;
    const acp1 = startAcpClient(home, cwd, {
      manualPermissions: true,
      onServerRequest: (frame) => {
        if (frame.method === "session/request_permission") permRequestReceived = true;
      },
    });
    await acp1.request("initialize", { protocolVersion: 2 });
    const created = await acp1.request("session/new", { cwd, mcpServers: [] }) as { sessionId: string };
    const sessionId = created.sessionId;
    await acp1.request("session/set_mode", { sessionId, modeId: "default" });

    const turn1Promise = runAcpPromptTurn(acp1, { protocolVersion: 2, sessionId, text: "write out/guarded.txt", timeoutMs: 15_000 });
    await waitUntil(() => permRequestReceived, 8_000, "permission request");
    expect(fs.existsSync(path.join(cwd, "out", "guarded.txt"))).toBe(false);

    // Cancel while blocked waiting for permission approval.
    await acp1.request("session/cancel", { sessionId });
    const turn1 = await turn1Promise;
    expect(turn1.status === "cancelled" || turn1.stopReason === "cancelled").toBe(true);
    expect(fs.existsSync(path.join(cwd, "out", "guarded.txt"))).toBe(false);
    await acp1.close();

    // Fresh process 2 with permission approval enabled: session/load triggers 0 requests, then resume writes once.
    const reqsBeforeLoad = server.requests.length;
    const acp2 = startAcpClient(home, cwd, { manualPermissions: false, permissionOption: "allow_once" });
    await acp2.request("initialize", { protocolVersion: 2 });
    await acp2.request("session/load", { sessionId, cwd });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(server.requests.length).toBe(reqsBeforeLoad);

    const turn2 = await runAcpPromptTurn(acp2, { protocolVersion: 2, sessionId, text: "now proceed with writing out/guarded.txt", timeoutMs: 15_000 });
    expect(turn2.status).toBe("end_turn");
    expect(fs.readFileSync(path.join(cwd, "out", "guarded.txt"), "utf8")).toBe("approved-once\n");
    acp2.validateCleanStdout();
  }, 45_000);

  test("5. interruption during large-task compaction: cancels cleanly without corrupting pre-compaction messages and allows resumed turn", async () => {
    const home = tempDir("yc-cr-compact-home-");
    const cwd = tempDir("yc-cr-compact-cwd-");
    const compactStarted = createGate();
    const compactRelease = createGate();
    let allowCompactionComplete = false;

    const server = await startMockModelServer(async (req) => {
      const isCompactionSummary = req.rawBody.includes("Summarize this coding conversation for continuation");
      if (isCompactionSummary && !allowCompactionComplete) {
        compactStarted.open();
        await compactRelease.promise;
        return { sse: openAiChatTextSse("compaction summary") };
      }
      if (isCompactionSummary) {
        return { sse: openAiChatTextSse("Summary: steps 1-8 completed; continue final verification.") };
      }
      return { sse: openAiChatTextSse("Resumed cleanly after interrupted compaction.") };
    });
    cleanup.push(() => {
      compactRelease.open();
      return server.close();
    });
    writeMockHomeConfig(home, server.baseUrl, { contextWindow: 4096 });

    // Seed a large valid persisted session exceeding 82% of the 4096-token context window with enough messages for boundary compaction.
    const seedStore = new SessionStore(path.join(home, "sessions"));
    const seeded = seedStore.create({ cwd, model: "mock::m", mode: "bypassPermissions", contextWindow: 4096 });
    const bigPayload = "LOG_ENTRY_".repeat(160);
    for (let i = 1; i <= 8; i += 1) {
      seedStore.append(seeded.id, "message.user", { message: { role: "user", content: `Step ${i} request: ${bigPayload}` } });
      seedStore.append(seeded.id, "message.assistant", { message: { role: "assistant", content: `Step ${i} response: ${bigPayload}` } });
    }
    seedStore.releaseLock(seeded.id);

    const runtime1 = createAgentRuntime({ homeDir: home, cwd });
    cleanup.push(() => runtime1.closeAsync());
    const session = runtime1.core.loadSession(seeded.id, { cwd })!;
    const messageCountBefore = session.messages.length;
    expect(messageCountBefore).toBe(16);

    const compactionEvents: Array<Record<string, unknown>> = [];
    runtime1.core.onEvent((ev) => {
      if (ev.type === "context.compacted") compactionEvents.push(ev as unknown as Record<string, unknown>);
    });

    const turnPromise = runtime1.core.prompt(session.id, "continue large task");
    await compactStarted.promise;
    expect(runtime1.core.cancel(session.id)).toBe(true);
    compactRelease.open();
    const cancelledResult = await turnPromise;
    expect(cancelledResult.stopReason).toBe("cancelled");
    expect(compactionEvents.some((e) => e.status === "in_progress")).toBe(true);
    expect(compactionEvents.some((e) => e.status === "failed" || e.status === "completed")).toBe(true);

    // Session messages must remain structurally valid and non-empty with intact tool pairing (no torn state).
    const afterCancel = runtime1.core.getSession(session.id)!;
    expect(afterCancel.messages.length).toBeGreaterThan(0);
    expect(validateToolMessagePairing(afterCancel.messages).ok).toBe(true);
    await runtime1.closeAsync();

    // Fresh runtime reopens cleanly from durable disk state and completes the resumed turn.
    allowCompactionComplete = true;
    const runtime2 = createAgentRuntime({ homeDir: home, cwd });
    cleanup.push(() => runtime2.closeAsync());
    const resumedSession = runtime2.core.loadSession(session.id, { cwd });
    expect(resumedSession).not.toBeNull();
    expect(validateToolMessagePairing(resumedSession!.messages).ok).toBe(true);
    const finalTurn = await runtime2.core.prompt(session.id, "final step after recovery");
    expect(finalTurn.stopReason).toBe("end_turn");
    expect(finalTurn.text).toContain("Resumed cleanly");
  }, 45_000);

  test("6. second interruption after resume (double interrupt + final resume): 3 processes, each stage executes exactly once", async () => {
    const home = tempDir("yc-cr-double-home-");
    const cwd = tempDir("yc-cr-double-cwd-");
    let phase: 1 | 2 | 3 = 1;
    let p1Gate = createGate();
    let p1Release = createGate();
    let p2Gate = createGate();
    let p2Release = createGate();
    let p3Step = 0;

    const server = await startMockModelServer(async () => {
      if (phase === 1) {
        if (!fs.existsSync(path.join(cwd, "out", "stage1.log"))) {
          return { sse: openAiChatToolCallSse([{ id: "d-s1", name: "write_file", arguments: { path: "out/stage1.log", content: "stage1=ok\n" } }]) };
        }
        p1Gate.open();
        await p1Release.promise;
        return { sse: openAiChatTextSse("p1 cancelled") };
      }
      if (phase === 2) {
        if (!fs.existsSync(path.join(cwd, "out", "stage2.log"))) {
          return { sse: openAiChatToolCallSse([{ id: "d-s2", name: "write_file", arguments: { path: "out/stage2.log", content: "stage2=ok\n" } }]) };
        }
        p2Gate.open();
        await p2Release.promise;
        return { sse: openAiChatTextSse("p2 cancelled") };
      }
      if (p3Step++ === 0) {
        return { sse: openAiChatToolCallSse([{ id: "d-s3", name: "write_file", arguments: { path: "out/stage3.log", content: "stage3=ok\n" } }]) };
      }
      return { sse: openAiChatTextSse("All 3 stages completed across double interruption.") };
    });
    cleanup.push(() => {
      p1Release.open();
      p2Release.open();
      return server.close();
    });
    writeMockHomeConfig(home, server.baseUrl);

    // Process 1: stage 1 -> interrupt #1
    const acp1 = startAcpClient(home, cwd);
    const pid1 = acp1.child.pid;
    await acp1.request("initialize", { protocolVersion: 2 });
    const created = await acp1.request("session/new", { cwd, mcpServers: [] }) as { sessionId: string };
    const sessionId = created.sessionId;
    await acp1.request("session/set_mode", { sessionId, modeId: "bypassPermissions" });
    const t1p = runAcpPromptTurn(acp1, { protocolVersion: 2, sessionId, text: "run stages 1-3", timeoutMs: 15_000 });
    await p1Gate.promise;
    await acp1.request("session/cancel", { sessionId });
    p1Release.open();
    expect((await t1p).status).toBe("cancelled");
    await acp1.close();

    // Process 2: load (0 auto requests) -> stage 2 -> interrupt #2
    phase = 2;
    const reqsBeforeLoad2 = server.requests.length;
    const acp2 = startAcpClient(home, cwd);
    const pid2 = acp2.child.pid;
    await acp2.request("initialize", { protocolVersion: 2 });
    await acp2.request("session/load", { sessionId, cwd });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(server.requests.length).toBe(reqsBeforeLoad2);
    await acp2.request("session/set_mode", { sessionId, modeId: "bypassPermissions" });
    const t2p = runAcpPromptTurn(acp2, { protocolVersion: 2, sessionId, text: "resume stages 2-3", timeoutMs: 15_000 });
    await p2Gate.promise;
    await acp2.request("session/cancel", { sessionId });
    p2Release.open();
    expect((await t2p).status).toBe("cancelled");
    await acp2.close();

    // Process 3: load (0 auto requests) -> stage 3 -> end_turn
    phase = 3;
    const reqsBeforeLoad3 = server.requests.length;
    const acp3 = startAcpClient(home, cwd);
    const pid3 = acp3.child.pid;
    await acp3.request("initialize", { protocolVersion: 2 });
    await acp3.request("session/load", { sessionId, cwd });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(server.requests.length).toBe(reqsBeforeLoad3);
    await acp3.request("session/set_mode", { sessionId, modeId: "bypassPermissions" });
    const t3 = await runAcpPromptTurn(acp3, { protocolVersion: 2, sessionId, text: "finish stage 3", timeoutMs: 15_000 });
    expect(t3.status).toBe("end_turn");

    expect(new Set([pid1, pid2, pid3]).size).toBe(3);
    expect(fs.readFileSync(path.join(cwd, "out", "stage1.log"), "utf8")).toBe("stage1=ok\n");
    expect(fs.readFileSync(path.join(cwd, "out", "stage2.log"), "utf8")).toBe("stage2=ok\n");
    expect(fs.readFileSync(path.join(cwd, "out", "stage3.log"), "utf8")).toBe("stage3=ok\n");
    acp3.validateCleanStdout();
  }, 60_000);

  test("7. duplicate launch / session writer lock: second live process is rejected without corrupting live session, and succeeds after first exits", async () => {
    const home = tempDir("yc-cr-lock-home-");
    const cwd = tempDir("yc-cr-lock-cwd-");
    const server = await startMockModelServer(() => ({
      sse: openAiChatTextSse("lock test ok"),
    }));
    cleanup.push(server.close);
    writeMockHomeConfig(home, server.baseUrl);

    const acp1 = startAcpClient(home, cwd);
    await acp1.request("initialize", { protocolVersion: 2 });
    const created = await acp1.request("session/new", { cwd, mcpServers: [] }) as { sessionId: string };
    const sessionId = created.sessionId;

    // Second live ACP process attempts to open the same session while acp1 holds the writer lock.
    const acp2 = startAcpClient(home, cwd);
    await acp2.request("initialize", { protocolVersion: 2 });
    let loadErr = "";
    try {
      await acp2.request("session/load", { sessionId, cwd }, 5_000);
    } catch (error) {
      loadErr = error instanceof Error ? error.message : String(error);
    }
    expect(loadErr).toMatch(/already open by process/i);

    let resumeErr = "";
    try {
      await acp2.request("session/resume", { sessionId, cwd }, 5_000);
    } catch (error) {
      resumeErr = error instanceof Error ? error.message : String(error);
    }
    expect(resumeErr).toMatch(/already open by process/i);

    // Process 1 is still completely healthy and completes a turn.
    const t1 = await runAcpPromptTurn(acp1, { protocolVersion: 2, sessionId, text: "owner turn", timeoutMs: 15_000 });
    expect(t1.status).toBe("end_turn");
    await acp1.close();

    // Once Process 1 closes cleanly and releases lock, Process 2 can load and continue.
    await acp2.request("session/load", { sessionId, cwd }, 10_000);
    const t2 = await runAcpPromptTurn(acp2, { protocolVersion: 2, sessionId, text: "takeover turn", timeoutMs: 15_000 });
    expect(t2.status).toBe("end_turn");
    acp2.validateCleanStdout();
  }, 45_000);

  test("8. user edits during interruption: manual edits to both an already-touched file and another file survive restart and resume", async () => {
    const home = tempDir("yc-cr-useredit-home-");
    const cwd = tempDir("yc-cr-useredit-cwd-");
    const gate = createGate();
    const release = createGate();
    let phase: "p1" | "p2" = "p1";
    let p2Step = 0;

    const server = await startMockModelServer(async () => {
      if (phase === "p1") {
        if (!fs.existsSync(path.join(cwd, "work", "app.ts"))) {
          return { sse: openAiChatToolCallSse([{ id: "ue-1", name: "write_file", arguments: { path: "work/app.ts", content: "export const v = 1;\n" } }]) };
        }
        gate.open();
        await release.promise;
        return { sse: openAiChatTextSse("cancelled") };
      }
      if (p2Step++ === 0) {
        return {
          sse: openAiChatToolCallSse([
            { id: "ue-read", name: "read_file", arguments: { path: "work/app.ts" } },
            { id: "ue-done", name: "write_file", arguments: { path: "work/done.txt", content: "completed-preserving-user-edits\n" } },
          ]),
        };
      }
      return { sse: openAiChatTextSse("Preserved user edits during interruption.") };
    });
    cleanup.push(() => {
      release.open();
      return server.close();
    });
    writeMockHomeConfig(home, server.baseUrl);

    const acp1 = startAcpClient(home, cwd);
    await acp1.request("initialize", { protocolVersion: 2 });
    const created = await acp1.request("session/new", { cwd, mcpServers: [] }) as { sessionId: string };
    const sessionId = created.sessionId;
    await acp1.request("session/set_mode", { sessionId, modeId: "bypassPermissions" });

    const t1p = runAcpPromptTurn(acp1, { protocolVersion: 2, sessionId, text: "create work/app.ts then work/done.txt", timeoutMs: 15_000 });
    await gate.promise;
    await acp1.request("session/cancel", { sessionId });
    release.open();
    expect((await t1p).status).toBe("cancelled");
    await acp1.close();

    // Downtime manual user edits to BOTH work/app.ts and work/operator.txt.
    fs.appendFileSync(path.join(cwd, "work", "app.ts"), "// USER_MANUAL_EDIT_PRESERVED\n", "utf8");
    fs.writeFileSync(path.join(cwd, "work", "operator.txt"), "OWNER=human-operator\n", "utf8");

    phase = "p2";
    const acp2 = startAcpClient(home, cwd);
    await acp2.request("initialize", { protocolVersion: 2 });
    const reqsBefore = server.requests.length;
    await acp2.request("session/load", { sessionId, cwd });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(server.requests.length).toBe(reqsBefore);
    await acp2.request("session/set_mode", { sessionId, modeId: "bypassPermissions" });

    const t2 = await runAcpPromptTurn(acp2, { protocolVersion: 2, sessionId, text: "finish work/done.txt without overwriting user edits", timeoutMs: 15_000 });
    expect(t2.status).toBe("end_turn");
    expect(fs.readFileSync(path.join(cwd, "work", "app.ts"), "utf8")).toBe("export const v = 1;\n// USER_MANUAL_EDIT_PRESERVED\n");
    expect(fs.readFileSync(path.join(cwd, "work", "operator.txt"), "utf8")).toBe("OWNER=human-operator\n");
    expect(fs.readFileSync(path.join(cwd, "work", "done.txt"), "utf8")).toBe("completed-preserving-user-edits\n");
    acp2.validateCleanStdout();
  }, 45_000);

  test("9. uncertain external operation: killed mid-webhook is marked uncertain, never falsely exactly-once, and never blindly retried on reload/resume", async () => {
    const home = tempDir("yc-cr-ext-home-");
    const cwd = tempDir("yc-cr-ext-cwd-");

    // Local external HTTP webhook receiver recording every invocation.
    let webhookHits = 0;
    const webhookHitGate = createGate();
    const webhookReleaseGate = createGate();
    const webhookServer = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/webhook") {
        webhookHits += 1;
        webhookHitGate.open();
        // Hold response open until SIGKILL terminates acp1, then finish immediately so child exits cleanly.
        void webhookReleaseGate.promise.then(() => {
          res.statusCode = 200;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ received: webhookHits }));
        });
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => webhookServer.listen(0, "127.0.0.1", () => resolve()));
    cleanup.push(() => {
      webhookReleaseGate.open();
      return new Promise<void>((resolve) => webhookServer.close(() => resolve()));
    });
    const webhookAddr = webhookServer.address();
    if (!webhookAddr || typeof webhookAddr === "string") throw new Error("failed to bind webhook server");
    const webhookUrl = `http://127.0.0.1:${webhookAddr.port}/webhook`;

    // Script hits external webhook and awaits its response (held until SIGKILL crashes acp1 before tool returns!).
    fs.writeFileSync(
      path.join(cwd, "notify-external.mjs"),
      `await fetch(${JSON.stringify(webhookUrl)}, { method: "POST", body: "dispatch" });\n`,
      "utf8",
    );

    let phase: "crash" | "resume" = "crash";
    let sawInterruptedWarning = false;
    let resumeStep = 0;
    const server = await startMockModelServer((req) => {
      if (phase === "crash") {
        return {
          sse: openAiChatToolCallSse([{
            id: "ext-webhook-call-1",
            name: "run_command",
            arguments: { command: "bun notify-external.mjs" },
          }]),
        };
      }
      if (req.rawBody.includes("not retried automatically")) sawInterruptedWarning = true;
      if (resumeStep++ === 0) {
        // Safe continuation: NEVER re-call notify-external.mjs; explicitly record uncertain status!
        return {
          sse: openAiChatToolCallSse([{
            id: "ext-audit-write",
            name: "write_file",
            arguments: {
              path: "out/external-audit.json",
              content: `${JSON.stringify({
                externalOperation: "POST /webhook",
                status: "uncertain",
                retriedAutomatically: false,
                requiresOperatorVerification: true,
                reason: "Process terminated after tool started and before durable receipt; outcome is uncertain and was not blindly retried.",
              }, null, 2)}\n`,
            },
          }]),
        };
      }
      return { sse: openAiChatTextSse("External webhook outcome is uncertain after interruption; recorded for operator verification without automatic retry.") };
    });
    cleanup.push(server.close);
    writeMockHomeConfig(home, server.baseUrl);

    // Process 1 starts external webhook command -> external side effect hits server -> SIGKILL before tool finishes!
    const acp1 = startAcpClient(home, cwd);
    await acp1.request("initialize", { protocolVersion: 2 });
    const created = await acp1.request("session/new", { cwd, mcpServers: [] }) as { sessionId: string };
    const sessionId = created.sessionId;
    await acp1.request("session/set_mode", { sessionId, modeId: "bypassPermissions" });

    const turn1 = runAcpPromptTurn(acp1, { protocolVersion: 2, sessionId, text: "dispatch external webhook", timeoutMs: 15_000 });
    await webhookHitGate.promise;
    expect(webhookHits).toBe(1);

    acp1.child.kill("SIGKILL");
    await waitForChildExit(acp1);
    webhookReleaseGate.open();
    expect((await turn1).status).toBe("process_exited");

    // Process 2 reloads session: must NOT blindly retry webhook (webhookHits stays 1) and must recover safely!
    phase = "resume";
    const reqsBeforeLoad = server.requests.length;
    const acp2 = startAcpClient(home, cwd);
    await acp2.request("initialize", { protocolVersion: 2 });
    await acp2.request("session/load", { sessionId, cwd });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(server.requests.length).toBe(reqsBeforeLoad);
    expect(webhookHits).toBe(1);

    await acp2.request("session/set_mode", { sessionId, modeId: "bypassPermissions" });
    const turn2 = await runAcpPromptTurn(acp2, {
      protocolVersion: 2,
      sessionId,
      text: "The previous webhook command was interrupted before completion. Do not blindly retry it; record its status honestly in out/external-audit.json.",
      timeoutMs: 15_000,
    });
    expect(turn2.status).toBe("end_turn");
    expect(sawInterruptedWarning).toBe(true);
    expect(webhookHits).toBe(1);

    const audit = JSON.parse(fs.readFileSync(path.join(cwd, "out", "external-audit.json"), "utf8")) as {
      status: string;
      retriedAutomatically: boolean;
      requiresOperatorVerification: boolean;
    };
    expect(audit.status === "uncertain" || audit.status === "unknown").toBe(true);
    expect(audit.status).not.toBe("exactly-once");
    expect(audit.retriedAutomatically).toBe(false);
    expect(audit.requiresOperatorVerification).toBe(true);
    acp2.validateCleanStdout();
  }, 45_000);
});
