import { afterEach, describe, expect, test } from "bun:test";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  generateAcceptanceFixture,
  generateAcpFixture,
  parseConfigOptions,
  resolveTargetSelection,
  runAcpPromptTurn,
  runRealModelAcceptance,
} from "../../scripts/real-model-acceptance-lib";
import { AcpTestClient } from "../helpers/acpClient";
import { openAiChatTextSse, openAiChatToolCallSse, startMockModelServer, type MockModelRequest } from "../helpers/mockModelServer";

const repositoryRoot = path.resolve(import.meta.dirname, "..", "..");
const cliEntrypoint = path.join(repositoryRoot, "apps", "cli", "src", "main.ts");
const acpEntrypoint = path.join(repositoryRoot, "apps", "acp", "src", "main.ts");

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

registerTempDirCleanup();

function tempDir(prefix: string): string {
  return makeTempDir(prefix);
}

function runCliJson(args: string[], options: { cwd: string; home: string; timeoutMs?: number }): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
  events: Array<Record<string, unknown>>;
}> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NO_COLOR: "1",
      YANHUO_CODER_HOME: options.home,
    };
    delete env.YANHUO_CODER_PROVIDERS;
    delete env.YANHUO_CODER_PROVIDERS_PATH;
    delete env.YANHUO_MODEL_PROXY_PROVIDERS;
    delete env.YANHUO_MODEL_PROXY_PROVIDERS_PATH;
    const child = spawn(process.execPath, [cliEntrypoint, ...args], {
      cwd: options.cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill("SIGTERM"), options.timeoutMs ?? 25_000);
    child.once("close", (code) => {
      clearTimeout(timer);
      const events: Array<Record<string, unknown>> = [];
      for (const line of stdout.split(/\r?\n/).filter((l) => l.trim())) {
        try {
          const parsed = JSON.parse(line) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            events.push(parsed as Record<string, unknown>);
          }
        } catch {}
      }
      resolve({ code, stdout, stderr, events });
    });
  });
}

function startRecordingProvider(providerTag: string, validModels: string[]) {
  const seenModels: string[] = [];
  const seenEfforts: Array<string | undefined> = [];
  const validSet = new Set(validModels);
  return startMockModelServer((request: MockModelRequest) => {
    const body = request.body as {
      model?: string;
      reasoning_effort?: string;
      messages?: Array<{ role?: string; tool_call_id?: string; content?: unknown }>;
    };
    const model = String(body.model ?? "");
    seenModels.push(model);
    seenEfforts.push(body.reasoning_effort);
    if (!validSet.has(model)) {
      return {
        status: 404,
        json: { error: { message: `${providerTag}: model not found: ${model}` } },
      };
    }
    return {
      sse: openAiChatTextSse(`provider=${providerTag} model=${model}`, {
        usage: { prompt_tokens: 15, completion_tokens: 6 },
      }),
    };
  }).then((server) => {
    cleanup.push(server.close);
    return { ...server, seenModels, seenEfforts };
  });
}

function writeDualProviderConfig(
  home: string,
  input: {
    p1BaseUrl: string;
    p2BaseUrl: string;
    disabledBaseUrl?: string;
    activeProviderId?: string;
    activeModel?: string;
  },
): void {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
    version: 3,
    active: {
      providerId: input.activeProviderId ?? "p1",
      model: input.activeModel ?? "m",
      reasoningEffort: "medium",
    },
    providers: [
      {
        id: "p1",
        name: "Provider One",
        protocol: "openai-chat",
        baseUrl: input.p1BaseUrl,
        apiKey: "key-p1",
        defaultModel: "m",
        maxRetries: 0,
        models: [
          {
            id: "m",
            label: "P1 Default",
            contextWindow: 128000,
            maxOutputTokens: 4096,
            supportsReasoning: true,
            reasoningVariants: ["low", "medium", "high"],
            supportsTools: true,
          },
          {
            id: "selected",
            label: "P1 Selected",
            contextWindow: 128000,
            maxOutputTokens: 4096,
            supportsReasoning: true,
            reasoningVariants: ["low", "medium", "high"],
            supportsTools: true,
          },
          {
            id: "shared",
            label: "P1 Shared Name",
            contextWindow: 128000,
            maxOutputTokens: 4096,
            supportsReasoning: true,
            reasoningVariants: ["low", "medium", "high"],
            supportsTools: true,
          },
          {
            id: "no-reason",
            label: "P1 No Reasoning",
            contextWindow: 64000,
            maxOutputTokens: 4096,
            supportsReasoning: false,
            supportsTools: true,
          },
        ],
      },
      {
        id: "p2",
        name: "Provider Two",
        protocol: "openai-chat",
        baseUrl: input.p2BaseUrl,
        apiKey: "key-p2",
        defaultModel: "p2-default",
        maxRetries: 0,
        models: [
          {
            id: "p2-default",
            label: "P2 Default",
            contextWindow: 128000,
            maxOutputTokens: 4096,
            supportsReasoning: true,
            reasoningVariants: ["low", "medium"],
            supportsTools: true,
          },
          {
            id: "shared",
            label: "P2 Shared Name",
            contextWindow: 128000,
            maxOutputTokens: 4096,
            supportsReasoning: true,
            reasoningVariants: ["low", "medium", "high"],
            supportsTools: true,
          },
        ],
      },
      ...(input.disabledBaseUrl ? [{
        id: "p3-disabled",
        name: "Disabled Provider",
        protocol: "openai-chat",
        baseUrl: input.disabledBaseUrl,
        apiKey: "key-p3",
        enabled: false,
        defaultModel: "m",
        maxRetries: 0,
        models: [{ id: "m", supportsTools: true }],
      }] : []),
    ],
    mcpServers: {},
    permissionDefaults: { mode: "default", allow: [], deny: [], ask: [] },
    hooks: [],
    memory: { enabled: false, projectFiles: false },
    trustedProjects: [],
    ui: { theme: "system", showReasoning: false },
  }, null, 2));
}

function startAcp(cwd: string, home: string, extraArgs: string[] = []): AcpTestClient {
  const env: Record<string, string | undefined> = {
    YANHUO_CODER_HOME: home,
    YANHUO_CODER_PROVIDERS: undefined,
    YANHUO_CODER_PROVIDERS_PATH: undefined,
    YANHUO_MODEL_PROXY_PROVIDERS: undefined,
    YANHUO_MODEL_PROXY_PROVIDERS_PATH: undefined,
  };
  const client = extraArgs.length
    ? new AcpTestClient(process.execPath, [cliEntrypoint, "acp", "--home", home, "--cwd", cwd, ...extraArgs], {
      cwd,
      env,
      permissionOption: "allow_once",
    })
    : new AcpTestClient(process.execPath, [acpEntrypoint], {
      cwd,
      env,
      permissionOption: "allow_once",
    });
  cleanup.push(() => client.close());
  return client;
}

async function expectRpcRejection(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  let caught: unknown = null;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught).not.toBeNull();
  const message = caught instanceof Error ? caught.message : String(caught);
  expect(message).toMatch(pattern);
}

describe("ACP and CLI dual-provider / dual-model consistency", () => {
  test("same provider, two models (default m vs selected): both CLI and ACP send selected and never fall back to m", async () => {
    const cwd = tempDir("yc-cons-same-prov-cwd-");
    const home = tempDir("yc-cons-same-prov-home-");
    const p1 = await startRecordingProvider("p1", ["m", "selected", "shared"]);
    const p2 = await startRecordingProvider("p2", ["p2-default", "shared"]);
    writeDualProviderConfig(home, { p1BaseUrl: p1.baseUrl, p2BaseUrl: p2.baseUrl, activeProviderId: "p1", activeModel: "m" });

    const cli = await runCliJson(["run", "hello", "--home", home, "--cwd", cwd, "--model", "p1::selected", "--json"], { cwd, home });
    expect(cli.code).toBe(0);
    expect(p1.seenModels).toEqual(["selected"]);
    expect(p2.seenModels).toEqual([]);

    const acp = startAcp(cwd, home);
    await acp.request("initialize", { protocolVersion: 2, clientCapabilities: { elicitation: { form: true } } });
    const created = await acp.request("session/new", { cwd, mcpServers: [] }) as { sessionId: string };
    const setRes = await acp.request("session/set_config_option", {
      sessionId: created.sessionId,
      configId: "model",
      value: "p1::selected",
    }) as { configOptions: unknown };
    expect(parseConfigOptions(setRes.configOptions).find((o) => o.configId === "model")?.currentValue).toBe("p1::selected");

    const turn = await runAcpPromptTurn(acp, {
      protocolVersion: 2,
      sessionId: created.sessionId,
      text: "hello from acp",
      timeoutMs: 15_000,
    });
    expect(turn.status).toBe("end_turn");
    expect(turn.replyText).toContain("provider=p1 model=selected");
    expect(p1.seenModels).toEqual(["selected", "selected"]);
    expect(p1.seenModels).not.toContain("m");
    expect(p2.seenModels).toEqual([]);
    acp.validateCleanStdout();
  }, 30_000);

  test("two providers sharing the SAME bare model name (p1::shared vs p2::shared): selecting p2::shared hits ONLY p2 in both CLI and ACP", async () => {
    const cwd = tempDir("yc-cons-shared-name-cwd-");
    const home = tempDir("yc-cons-shared-name-home-");
    const p1 = await startRecordingProvider("p1", ["m", "selected", "shared"]);
    const p2 = await startRecordingProvider("p2", ["p2-default", "shared"]);
    writeDualProviderConfig(home, { p1BaseUrl: p1.baseUrl, p2BaseUrl: p2.baseUrl, activeProviderId: "p1", activeModel: "shared" });

    const cli = await runCliJson(["run", "use p2 shared", "--home", home, "--cwd", cwd, "--model", "p2::shared", "--json"], { cwd, home });
    expect(cli.code).toBe(0);
    expect(p1.seenModels).toEqual([]);
    expect(p2.seenModels).toEqual(["shared"]);

    const acp = startAcp(cwd, home);
    await acp.request("initialize", { protocolVersion: 2, clientCapabilities: { elicitation: { form: true } } });
    const created = await acp.request("session/new", { cwd, mcpServers: [] }) as { sessionId: string };
    await acp.request("session/set_config_option", {
      sessionId: created.sessionId,
      configId: "model",
      value: "p2::shared",
    });
    const opts = await acp.request("session/options", { sessionId: created.sessionId }) as { configOptions: unknown };
    expect(parseConfigOptions(opts.configOptions).find((o) => o.configId === "model")?.currentValue).toBe("p2::shared");

    const turn = await runAcpPromptTurn(acp, {
      protocolVersion: 2,
      sessionId: created.sessionId,
      text: "hello p2 shared",
      timeoutMs: 15_000,
    });
    expect(turn.status).toBe("end_turn");
    expect(turn.replyText).toContain("provider=p2 model=shared");
    expect(p1.seenModels).toEqual([]);
    expect(p2.seenModels).toEqual(["shared", "shared"]);
    acp.validateCleanStdout();
  }, 30_000);

  test("switch model then resume session retains switched model across CLI and ACP process restarts", async () => {
    const cwd = tempDir("yc-cons-resume-cwd-");
    const home = tempDir("yc-cons-resume-home-");
    const p1 = await startRecordingProvider("p1", ["m", "selected", "shared"]);
    const p2 = await startRecordingProvider("p2", ["p2-default", "shared"]);
    writeDualProviderConfig(home, { p1BaseUrl: p1.baseUrl, p2BaseUrl: p2.baseUrl, activeProviderId: "p1", activeModel: "m" });

    // CLI create with p1::selected, then resume WITHOUT --model flag -> must retain p1::selected, not revert to active p1::m!
    const firstCli = await runCliJson(["run", "turn 1", "--home", home, "--cwd", cwd, "--model", "p1::selected", "--json"], { cwd, home });
    expect(firstCli.code).toBe(0);
    const sessionId = String(firstCli.events.find((e) => e.type === "result")?.sessionId ?? "");
    expect(sessionId).toMatch(/^yc-/);

    const resumedCli = await runCliJson(["run", "turn 2", "--home", home, "--cwd", cwd, "--session", sessionId, "--json"], { cwd, home });
    expect(resumedCli.code).toBe(0);
    expect(p1.seenModels).toEqual(["selected", "selected"]);

    // ACP switch to p2::shared, close process, restart fresh ACP process, session/resume -> must retain p2::shared!
    const acp1 = startAcp(cwd, home);
    await acp1.request("initialize", { protocolVersion: 2, clientCapabilities: { elicitation: { form: true } } });
    const created = await acp1.request("session/new", { cwd, mcpServers: [] }) as { sessionId: string };
    await acp1.request("session/set_config_option", {
      sessionId: created.sessionId,
      configId: "model",
      value: "p2::shared",
    });
    const t1 = await runAcpPromptTurn(acp1, { protocolVersion: 2, sessionId: created.sessionId, text: "acp turn 1", timeoutMs: 15_000 });
    expect(t1.status).toBe("end_turn");
    expect(p2.seenModels).toEqual(["shared"]);
    await acp1.close();

    const acp2 = startAcp(cwd, home);
    await acp2.request("initialize", { protocolVersion: 2, clientCapabilities: { elicitation: { form: true } } });
    const resumed = await acp2.request("session/resume", { sessionId: created.sessionId, cwd }) as {
      sessionId: string;
      configOptions: unknown;
    };
    expect(parseConfigOptions(resumed.configOptions).find((o) => o.configId === "model")?.currentValue).toBe("p2::shared");
    const t2 = await runAcpPromptTurn(acp2, { protocolVersion: 2, sessionId: created.sessionId, text: "acp turn 2 after restart", timeoutMs: 15_000 });
    expect(t2.status).toBe("end_turn");
    expect(t2.replyText).toContain("provider=p2 model=shared");
    expect(p2.seenModels).toEqual(["shared", "shared"]);
    expect(p1.seenModels).not.toContain("m");
    acp2.validateCleanStdout();
  }, 30_000);

  test("unavailable provider (missing or disabled) fails explicitly with zero fallback to healthy provider", async () => {
    const cwd = tempDir("yc-cons-unavail-cwd-");
    const home = tempDir("yc-cons-unavail-home-");
    const p1 = await startRecordingProvider("p1", ["m", "selected"]);
    const p2 = await startRecordingProvider("p2", ["p2-default"]);
    writeDualProviderConfig(home, {
      p1BaseUrl: p1.baseUrl,
      p2BaseUrl: p2.baseUrl,
      disabledBaseUrl: "http://127.0.0.1:1/v1",
      activeProviderId: "p1",
      activeModel: "m",
    });

    // CLI unknown provider
    const cliUnknown = await runCliJson(["run", "hi", "--home", home, "--cwd", cwd, "--model", "ghost-provider::m", "--json"], { cwd, home });
    expect(cliUnknown.code).not.toBe(0);
    expect(p1.seenModels).toEqual([]);
    expect(p2.seenModels).toEqual([]);

    // CLI disabled provider
    const cliDisabled = await runCliJson(["run", "hi", "--home", home, "--cwd", cwd, "--model", "p3-disabled::m", "--json"], { cwd, home });
    expect(cliDisabled.code).not.toBe(0);
    expect(p1.seenModels).toEqual([]);
    expect(p2.seenModels).toEqual([]);

    // ACP unknown & disabled provider via session/set_config_option
    const acp = startAcp(cwd, home);
    await acp.request("initialize", { protocolVersion: 2, clientCapabilities: { elicitation: { form: true } } });
    const created = await acp.request("session/new", { cwd, mcpServers: [] }) as { sessionId: string };
    await expectRpcRejection(acp.request("session/set_config_option", {
      sessionId: created.sessionId,
      configId: "model",
      value: "ghost-provider::m",
    }), /provider not found/i);
    await expectRpcRejection(acp.request("session/set_config_option", {
      sessionId: created.sessionId,
      configId: "model",
      value: "p3-disabled::m",
    }), /disabled/i);

    // Neither healthy provider was ever called as a fallback
    expect(p1.seenModels).toEqual([]);
    expect(p2.seenModels).toEqual([]);
    acp.validateCleanStdout();
  }, 30_000);

  test("nonexistent model ID fails explicitly with zero silent fallback to default model", async () => {
    const cwd = tempDir("yc-cons-nomodel-cwd-");
    const home = tempDir("yc-cons-nomodel-home-");
    const p1 = await startRecordingProvider("p1", ["m", "selected"]);
    const p2 = await startRecordingProvider("p2", ["p2-default"]);
    writeDualProviderConfig(home, { p1BaseUrl: p1.baseUrl, p2BaseUrl: p2.baseUrl, activeProviderId: "p1", activeModel: "m" });

    // CLI requesting nonexistent model on p1 must fail explicitly and never send "m"
    const cli = await runCliJson(["run", "hi", "--home", home, "--cwd", cwd, "--model", "p1::does-not-exist", "--json"], { cwd, home });
    expect(cli.code).not.toBe(0);
    expect(p1.seenModels).not.toContain("m");
    expect(p2.seenModels).toEqual([]);

    // ACP requesting nonexistent model on p1 must reject explicitly via session/set_config_option (or fail turn without falling back to "m")
    const acp = startAcp(cwd, home);
    await acp.request("initialize", { protocolVersion: 2, clientCapabilities: { elicitation: { form: true } } });
    const created = await acp.request("session/new", { cwd, mcpServers: [] }) as { sessionId: string };
    let setRejected = false;
    try {
      await acp.request("session/set_config_option", {
        sessionId: created.sessionId,
        configId: "model",
        value: "p1::does-not-exist",
      });
    } catch (error) {
      setRejected = true;
      expect(String(error)).toMatch(/not found|catalog|model/i);
    }
    if (!setRejected) {
      const turn = await runAcpPromptTurn(acp, { protocolVersion: 2, sessionId: created.sessionId, text: "hi", timeoutMs: 15_000 });
      expect(turn.status).toBe("error");
    }
    expect(p1.seenModels).not.toContain("m");
    expect(p2.seenModels).toEqual([]);
    acp.validateCleanStdout();
  }, 30_000);

  test("unsupported reasoning effort is rejected explicitly without silent fallback", async () => {
    const cwd = tempDir("yc-cons-effort-cwd-");
    const home = tempDir("yc-cons-effort-home-");
    const p1 = await startRecordingProvider("p1", ["m", "selected", "no-reason"]);
    const p2 = await startRecordingProvider("p2", ["p2-default", "shared"]);
    writeDualProviderConfig(home, { p1BaseUrl: p1.baseUrl, p2BaseUrl: p2.baseUrl, activeProviderId: "p1", activeModel: "m" });

    // 1. Target resolver in real-model-acceptance-lib rejects unsupported effort for p1::no-reason and p2::p2-default (only low/medium)
    const state = JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8"));
    expect(() => resolveTargetSelection(state, { model: "p1::no-reason", effort: "high" })).toThrow(/does not support reasoning effort/i);
    expect(() => resolveTargetSelection(state, { model: "p2::p2-default", effort: "xhigh" })).toThrow(/does not support reasoning effort/i);

    // 2. ACP session/set_config_option rejects unsupported reasoning_effort explicitly
    const acp = startAcp(cwd, home);
    await acp.request("initialize", { protocolVersion: 2, clientCapabilities: { elicitation: { form: true } } });
    const created = await acp.request("session/new", { cwd, mcpServers: [] }) as { sessionId: string };
    await acp.request("session/set_config_option", { sessionId: created.sessionId, configId: "model", value: "p1::no-reason" });
    await expectRpcRejection(acp.request("session/set_config_option", {
      sessionId: created.sessionId,
      configId: "reasoning_effort",
      value: "high",
    }), /reasoning effort|not supported/i);

    await acp.request("session/set_config_option", { sessionId: created.sessionId, configId: "model", value: "p2::p2-default" });
    await expectRpcRejection(acp.request("session/set_config_option", {
      sessionId: created.sessionId,
      configId: "reasoning_effort",
      value: "xhigh",
    }), /unsupported reasoning effort|not supported/i);
    acp.validateCleanStdout();
  }, 30_000);

  test("end-to-end real-model acceptance enforces dual-provider CLI vs ACP consistency when default provider/model differs", async () => {
    const sourceHome = tempDir("yc-cons-e2e-home-");
    const fixture = generateAcceptanceFixture();
    const acpFixture = generateAcpFixture();

    const p1Requests: string[] = [];
    const p1 = await startMockModelServer((req) => {
      p1Requests.push(String((req.body as { model?: string }).model ?? ""));
      return { status: 500, json: { error: { message: "p1 must never be called when p2::shared is requested" } } };
    });
    cleanup.push(p1.close);

    const p2Requests: string[] = [];
    const p2 = await startMockModelServer((req) => {
      const body = req.body as {
        model?: string;
        messages?: Array<{ role?: string; tool_call_id?: string; content?: unknown }>;
      };
      p2Requests.push(String(body.model ?? ""));
      const messages = body.messages ?? [];
      const userMessages = messages.filter((m) => m.role === "user" && typeof m.content === "string" && !String(m.content).includes("Current task state"));
      const lastUser = String(userMessages.at(-1)?.content ?? "");
      const tools = messages.filter((m) => m.role === "tool");
      if (lastUser.includes("acp-input.txt")) {
        if (!tools.some((t) => String(t.tool_call_id ?? "").startsWith("ar-"))) {
          return { sse: openAiChatToolCallSse([{ id: `ar-${req.count}`, name: "read_file", arguments: { path: "acp-input.txt" } }]) };
        }
        if (!tools.some((t) => String(t.tool_call_id ?? "").startsWith("aw-"))) {
          return { sse: openAiChatToolCallSse([{ id: `aw-${req.count}`, name: "write_file", arguments: { path: "acp-result.txt", content: acpFixture.expectedResultText } }]) };
        }
        return { sse: openAiChatTextSse(`ACP_NONCE ${acpFixture.nonce} SUM ${acpFixture.expectedSum}`) };
      }
      if (lastUser.includes("previous turn")) {
        return { sse: openAiChatTextSse(`BATCH_NONCE ${fixture.nonce} TOTAL ${fixture.expectedTotal}`) };
      }
      if (!tools.some((t) => String(t.tool_call_id ?? "").startsWith("cr-"))) {
        return { sse: openAiChatToolCallSse([{ id: `cr-${req.count}`, name: "read_file", arguments: { path: "input.txt" } }]) };
      }
      if (!tools.some((t) => String(t.tool_call_id ?? "").startsWith("cw-"))) {
        return { sse: openAiChatToolCallSse([{ id: `cw-${req.count}`, name: "write_file", arguments: { path: "result.txt", content: fixture.expectedResultText } }]) };
      }
      return { sse: openAiChatTextSse("CLI turn 1 done.") };
    });
    cleanup.push(p2.close);

    // Active default is p1::m, requested target is p2::shared!
    writeDualProviderConfig(sourceHome, {
      p1BaseUrl: p1.baseUrl,
      p2BaseUrl: p2.baseUrl,
      activeProviderId: "p1",
      activeModel: "m",
    });

    const report = await runRealModelAcceptance({
      yes: true,
      home: sourceHome,
      provider: "p2",
      model: "shared",
      effort: "high",
      maxSteps: 8,
      maxTotalTokens: 60000,
      protocolVersion: 2,
      timeoutMs: 30_000,
      keepTemp: false,
      fixture,
      acpFixture,
    });

    expect(report.ok).toBe(true);
    expect(report.effectiveSelection.consistent).toBe(true);
    expect(report.effectiveSelection.expected.qualified).toBe("p2::shared");
    expect(report.effectiveSelection.cliRun?.qualified).toBe("p2::shared");
    expect(report.effectiveSelection.cliResume?.qualified).toBe("p2::shared");
    expect(report.effectiveSelection.acp?.qualified).toBe("p2::shared");
    expect(p1Requests).toEqual([]);
    expect(p2Requests.length).toBeGreaterThanOrEqual(6);
    expect(p2Requests.every((model) => model === "shared")).toBe(true);
  }, 45_000);
});
