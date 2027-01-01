import { describe, expect, test } from "bun:test";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { parseArgv } from "../../apps/cli/src/args";
import { ConsolePrompter } from "../../apps/cli/src/io";
import { promptPermission } from "../../apps/cli/src/runtime";
import { openAiChatTextSse, openAiChatToolCallSse, startMockModelServer } from "../helpers/mockModelServer";

const root = path.resolve(import.meta.dirname, "../..");
const cliEntry = path.join(root, "apps", "cli", "src", "main.ts");

registerTempDirCleanup();

function tempDir(prefix: string): string {
  return makeTempDir(prefix);
}

function writeMockConfig(home: string, baseUrl: string): void {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "config.json"), `${JSON.stringify({
    version: 3,
    active: { providerId: "mock", model: "m", reasoningEffort: "medium" },
    providers: [{
      id: "mock",
      name: "Mock Provider",
      protocol: "openai-chat",
      baseUrl,
      apiKey: "sk-cli-test-secret",
      headers: { authorization: "Bearer sk-cli-test-secret", "x-visible-test": "visible" },
      enabled: true,
      isLocal: true,
      defaultModel: "m",
      timeoutMs: 3000,
      maxRetries: 0,
      models: [{ id: "m", contextWindow: 128000, maxOutputTokens: 4096, supportsReasoning: false, supportsTools: true }],
    }],
    mcpServers: {},
    permissionDefaults: { mode: "default", allow: [], deny: [], ask: [] },
    hooks: [],
    memory: { enabled: false, projectFiles: false },
    trustedProjects: [],
    ui: { theme: "system", showReasoning: false },
  }, null, 2)}\n`, "utf8");
}

interface CliProcessResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], input?: string): Promise<CliProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliEntry, ...args], {
      cwd: root,
      env: { ...process.env, NO_COLOR: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill("SIGTERM"), 15000);
    if (timer.unref) timer.unref();
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
    if (input !== undefined) child.stdin.write(input);
    child.stdin.end();
  });
}

function jsonLines(stdout: string): Array<Record<string, unknown>> {
  return stdout.split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("CLI argument parsing", () => {
  test("parses global options before and after the command", () => {
    const parsed = parseArgv(["--cwd", "workspace", "run", "hello world", "--json", "--model", "mock::m"]);
    expect(parsed.command).toBe("run");
    expect(parsed.args).toEqual(["hello world"]);
    expect(parsed.options.cwd).toBe("workspace");
    expect(parsed.options.model).toBe("mock::m");
    expect(parsed.options.json).toBe(true);
  });

  test("preserves prompt words after the end-of-options marker", () => {
    const parsed = parseArgv(["run", "--json", "--", "--not-an-option", "task"]);
    expect(parsed.command).toBe("run");
    expect(parsed.args).toEqual(["--", "--not-an-option", "task"]);
    expect(parsed.options.json).toBe(true);
  });

  test("rejects a value option when the next token is another long option", () => {
    expect(() => parseArgv(["run", "--model", "--json", "task"])).toThrow("missing value for --model");
  });
});

describe("ConsolePrompter", () => {
  function ttyPrompter() {
    const rawModes: boolean[] = [];
    const input = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode(mode: boolean): void };
    input.isTTY = true;
    input.setRawMode = (mode: boolean) => { rawModes.push(mode); };
    const output = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
    const prompter = new ConsolePrompter(input, output);
    return { input, output, prompter, rawModes };
  }

  async function destroy(input: PassThrough, prompter: ConsolePrompter): Promise<void> {
    prompter.close();
    input.destroy();
  }

  test("runs SIGINT handlers before resolving an interrupted question", async () => {
    const { input, prompter } = ttyPrompter();
    const events: string[] = [];
    const removeSigint = prompter.onSigint(() => events.push("handler"));
    try {
      const answerPromise = prompter.question("q? ").then((answer) => {
        events.push(`resolved:${JSON.stringify(answer)}`);
        return answer;
      });
      await new Promise((resolve) => setImmediate(resolve));
      input.write("\x03");
      const answer = await answerPromise;
      expect(answer).toBe("");
      expect(events).toEqual(["handler", "resolved:\"\""]);
    } finally {
      removeSigint();
      await destroy(input, prompter);
    }
  });

  test("cancels a partial Chinese input without contaminating the next prompt", async () => {
    const { input, prompter } = ttyPrompter();
    try {
      const firstPromise = prompter.questionDetailed("first> ");
      await new Promise((resolve) => setImmediate(resolve));
      input.write("中文未提交");
      input.write("\x03");
      const first = await firstPromise;
      expect(first).toMatchObject({ answer: "", cancelled: true, closed: false, interrupted: true, hadText: true });

      const secondPromise = prompter.questionDetailed("second> ");
      await new Promise((resolve) => setImmediate(resolve));
      input.write("next\n");
      const second = await secondPromise;
      expect(second.answer).toBe("next");
      expect(second.cancelled).toBe(false);
    } finally {
      await destroy(input, prompter);
    }
  });

  test("captures cooked mid-turn lines without leaking stale readline text into the next prompt", async () => {
    const { input, prompter } = ttyPrompter();
    try {
      const firstPromise = prompter.questionDetailed("first> ");
      await new Promise((resolve) => setImmediate(resolve));
      input.write("first\n");
      expect((await firstPromise).answer).toBe("first");

      // Readline remains attached between foreground questions. Simulate bytes
      // typed just before the turn runner installs its background capture; the
      // capture must detach that stale interface rather than reuse the partial line.
      input.write("stale-prefix");
      const lines: string[] = [];
      const stopCapture = prompter.captureBackgroundLines((line) => lines.push(line));
      input.write("/steer adjust course\r\n/truncated");
      await new Promise((resolve) => setImmediate(resolve));
      expect(lines).toEqual(["/steer adjust course"]);
      stopCapture();

      const nextPromise = prompter.questionDetailed("next> ");
      await new Promise((resolve) => setImmediate(resolve));
      input.write("next\n");
      const next = await nextPromise;
      expect(next).toMatchObject({ answer: "next", cancelled: false, closed: false });
    } finally {
      await destroy(input, prompter);
    }
  });

  test("settles a pending question only once across repeated SIGINT and a later enter key", async () => {
    const { input, prompter } = ttyPrompter();
    try {
      const resultPromise = prompter.questionDetailed("q? ");
      await new Promise((resolve) => setImmediate(resolve));
      input.write("half");
      input.write("\x03");
      input.write("\x03");
      input.write("\n");
      const result = await resultPromise;
      expect(result).toMatchObject({ answer: "", cancelled: true, interrupted: true, hadText: true });

      const nextPromise = prompter.questionDetailed("next? ");
      await new Promise((resolve) => setImmediate(resolve));
      input.write("fresh\n");
      expect((await nextPromise).answer).toBe("fresh");
    } finally {
      await destroy(input, prompter);
    }
  });

  test("stdin EOF resolves the pending question as closed rather than submitting it", async () => {
    const { input, prompter } = ttyPrompter();
    try {
      const resultPromise = prompter.questionDetailed("q? ");
      await new Promise((resolve) => setImmediate(resolve));
      input.write("unsent");
      input.end();
      const result = await resultPromise;
      expect(result.answer).toBe("");
      expect(result.cancelled).toBe(true);
      expect(result.closed).toBe(true);
    } finally {
      await destroy(input, prompter);
    }
  });

  test("close is idempotent, settles pending input, and restores raw mode", async () => {
    const { input, prompter, rawModes } = ttyPrompter();
    const resultPromise = prompter.questionDetailed("q? ");
    await new Promise((resolve) => setImmediate(resolve));
    prompter.close();
    prompter.close();
    const result = await resultPromise;
    expect(result.closed).toBe(true);
    expect(result.cancelled).toBe(true);
    expect(rawModes.at(-1)).toBe(false);
    input.destroy();
  });

  test("SIGINT during a permission question is a cancellation, never an approval", async () => {
    const { input, prompter } = ttyPrompter();
    try {
      const decisionPromise = promptPermission(prompter, {
        kind: "write",
        action: "write",
        title: "Allow write_file?",
        description: "write target.txt",
        toolName: "write_file",
        input: { path: "target.txt" },
        timeoutMs: 600000,
      });
      await new Promise((resolve) => setImmediate(resolve));
      input.write("\x03");
      const decision = await decisionPromise;
      expect(decision).toEqual({ allowed: false, scope: "cancelled" });
    } finally {
      await destroy(input, prompter);
    }
  });
});

describe("CLI process behavior", () => {
  test("providers --json never emits API keys or sensitive header values", async () => {
    const home = tempDir("yc-cli-home-");
    const cwd = tempDir("yc-cli-cwd-");
    writeMockConfig(home, "http://user:url-password@127.0.0.1:9/v1?api_key=sk-url-secret&ok=1");
    const result = await runCli(["providers", "--home", home, "--cwd", cwd, "--json"]);
    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain("sk-cli-test-secret");
    expect(result.stdout).not.toContain("sk-url-secret");
    expect(result.stdout).not.toContain("url-password");
    const parsed = JSON.parse(result.stdout) as { providers?: Array<{ hasKey?: boolean; apiKey?: string }> };
    expect(parsed.providers?.[0]?.hasKey).toBe(true);
    expect(parsed.providers?.[0]?.apiKey).toBeUndefined();
  });

  test("run --json emits parseable JSONL events and a final result", async () => {
    const server = await startMockModelServer(() => ({
      sse: openAiChatTextSse("hello from mock", { usage: { prompt_tokens: 11, completion_tokens: 4 }, chunks: 2 }),
    }));
    try {
      const home = tempDir("yc-cli-home-");
      const cwd = tempDir("yc-cli-cwd-");
      writeMockConfig(home, server.baseUrl);
      const result = await runCli(["run", "--home", home, "--cwd", cwd, "--json", "say hello"]);
      expect(result.status).toBe(0);
      expect(result.stderr).toBe("");
      const events = jsonLines(result.stdout);
      expect(events.length).toBeGreaterThan(2);
      expect(events.some((event) => event.type === "message.delta")).toBe(true);
      expect(events.some((event) => event.type === "tool.started")).toBe(false);
      const final = events.at(-1);
      expect(final?.type).toBe("result");
      expect(final?.ok).toBe(true);
      expect(final?.text).toBe("hello from mock");
      expect(final?.stopReason).toBe("end_turn");
    } finally {
      await server.close();
    }
  });

  test("non-TTY permission callback denies a write unless a mode auto-allows it", async () => {
    const server = await startMockModelServer((request) => {
      if (request.count === 1) {
        return { sse: openAiChatToolCallSse([{ id: "call-write", name: "write_file", arguments: { path: "denied.txt", content: "no" } }]) };
      }
      return { sse: openAiChatTextSse("permission handled", { usage: { prompt_tokens: 9, completion_tokens: 3 } }) };
    });
    try {
      const home = tempDir("yc-cli-home-");
      const cwd = tempDir("yc-cli-cwd-");
      writeMockConfig(home, server.baseUrl);
      const result = await runCli(["run", "--home", home, "--cwd", cwd, "--json", "write the file"]);
      expect(result.status).toBe(0);
      const events = jsonLines(result.stdout);
      const permission = events.find((event) => event.type === "permission.resolved");
      expect(permission?.allowed).toBe(false);
      expect(fs.existsSync(path.join(cwd, "denied.txt"))).toBe(false);
      expect(events.at(-1)?.type).toBe("result");
    } finally {
      await server.close();
    }
  });

  test("human run output shows tool lifecycle, diff, final text, and usage", async () => {
    const server = await startMockModelServer((request) => {
      if (request.count === 1) {
        return { sse: openAiChatToolCallSse([{ id: "call-write", name: "write_file", arguments: { path: "hello.txt", content: "hello\n" } }]) };
      }
      return { sse: openAiChatTextSse("created hello.txt", { usage: { prompt_tokens: 12, completion_tokens: 4 } }) };
    });
    try {
      const home = tempDir("yc-cli-home-");
      const cwd = tempDir("yc-cli-cwd-");
      writeMockConfig(home, server.baseUrl);
      const result = await runCli(["run", "--home", home, "--cwd", cwd, "--permission-mode", "bypassPermissions", "create hello.txt"]);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("[tool] write_file started");
      expect(result.stdout).toContain("[tool] write_file completed");
      expect(result.stdout).toContain("diff:");
      expect(result.stdout).toContain("created hello.txt");
      expect(result.stdout).toContain("[usage] input ");
      expect(fs.readFileSync(path.join(cwd, "hello.txt"), "utf8")).toBe("hello\n");
    } finally {
      await server.close();
    }
  });

  test("run reads the prompt from piped stdin when no task argument exists", async () => {
    const server = await startMockModelServer(() => ({
      sse: openAiChatTextSse("stdin answer", { usage: { prompt_tokens: 5, completion_tokens: 2 } }),
    }));
    try {
      const home = tempDir("yc-cli-home-");
      const cwd = tempDir("yc-cli-cwd-");
      writeMockConfig(home, server.baseUrl);
      const result = await runCli(["run", "--home", home, "--cwd", cwd, "--json"], "piped task\n");
      expect(result.status).toBe(0);
      expect(server.requests[0]?.rawBody).toContain("piped task");
      expect(jsonLines(result.stdout).at(-1)?.text).toBe("stdin answer");
    } finally {
      await server.close();
    }
  });

  test("run treats words after the end-of-options marker as prompt text", async () => {
    const server = await startMockModelServer(() => ({
      sse: openAiChatTextSse("literal answer", { usage: { prompt_tokens: 5, completion_tokens: 2 } }),
    }));
    try {
      const home = tempDir("yc-cli-home-");
      const cwd = tempDir("yc-cli-cwd-");
      writeMockConfig(home, server.baseUrl);
      const result = await runCli(["run", "--home", home, "--cwd", cwd, "--json", "--", "--not-an-option", "task"]);
      expect(result.status).toBe(0);
      expect(server.requests[0]?.rawBody).toContain("--not-an-option task");
      expect(jsonLines(result.stdout).at(-1)?.text).toBe("literal answer");
    } finally {
      await server.close();
    }
  });

  test("--provider selects that provider's default model", async () => {
    const server = await startMockModelServer(() => ({
      sse: openAiChatTextSse("provider answer", { usage: { prompt_tokens: 5, completion_tokens: 2 } }),
    }));
    try {
      const home = tempDir("yc-cli-home-");
      const cwd = tempDir("yc-cli-cwd-");
      writeMockConfig(home, server.baseUrl);
      const configFile = path.join(home, "config.json");
      const config = JSON.parse(fs.readFileSync(configFile, "utf8")) as { providers?: Array<Record<string, unknown>> };
      config.providers?.push({
        id: "other",
        name: "Other Provider",
        protocol: "openai-chat",
        baseUrl: server.baseUrl,
        enabled: true,
        isLocal: true,
        defaultModel: "other-model",
        timeoutMs: 3000,
        maxRetries: 0,
        models: [{ id: "other-model", contextWindow: 64000, supportsReasoning: false, supportsTools: true }],
      });
      fs.writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`, "utf8");
      const result = await runCli(["run", "--home", home, "--cwd", cwd, "--json", "--provider", "other", "use other"]);
      expect(result.status).toBe(0);
      const created = jsonLines(result.stdout).find((event) => event.type === "session.created");
      expect((created?.data as Record<string, unknown> | undefined)?.model).toBe("other::other-model");
    } finally {
      await server.close();
    }
  });

  test("sessions lists a run and --session resumes the same session", async () => {
    const replies = ["first reply", "second reply"];
    const server = await startMockModelServer((request) => ({
      sse: openAiChatTextSse(replies[Math.min(request.count - 1, replies.length - 1)]!, { usage: { prompt_tokens: 8, completion_tokens: 2 } }),
    }));
    try {
      const home = tempDir("yc-cli-home-");
      const cwd = tempDir("yc-cli-cwd-");
      writeMockConfig(home, server.baseUrl);
      const first = await runCli(["run", "--home", home, "--cwd", cwd, "--json", "first prompt"]);
      expect(first.status).toBe(0);
      const sessionId = jsonLines(first.stdout).at(-1)?.sessionId;
      expect(typeof sessionId).toBe("string");

      const sessions = await runCli(["sessions", "--home", home, "--cwd", cwd, "--json"]);
      expect(sessions.status).toBe(0);
      const sessionList = JSON.parse(sessions.stdout) as { sessions?: Array<{ sessionId?: string }> };
      expect(sessionList.sessions?.some((session) => session.sessionId === sessionId)).toBe(true);

      const second = await runCli(["run", "--home", home, "--cwd", cwd, "--json", "--session", String(sessionId), "second prompt"]);
      expect(second.status).toBe(0);
      expect(jsonLines(second.stdout).at(-1)?.sessionId).toBe(sessionId);
      expect(server.requests.length).toBe(2);
      expect(server.requests[1]?.rawBody).toContain("first prompt");
      expect(server.requests[1]?.rawBody).toContain("second prompt");
    } finally {
      await server.close();
    }
  });

  test("models --discover returns discovered models as structured JSON", async () => {
    const server = await startMockModelServer((request) => {
      if (request.method === "GET" && request.url.endsWith("/models")) {
        return { json: { data: [{ id: "discovered-model", display_name: "Discovered Model", context_window: 8192, max_output_tokens: 1024 }] } };
      }
      return { status: 404, json: { error: "unexpected request" } };
    });
    try {
      const home = tempDir("yc-cli-home-");
      const cwd = tempDir("yc-cli-cwd-");
      writeMockConfig(home, server.baseUrl);
      const result = await runCli(["models", "--home", home, "--cwd", cwd, "--json", "--discover"]);
      expect(result.status).toBe(0);
      const parsed = JSON.parse(result.stdout) as { providers?: Array<{ models?: Array<{ id?: string; contextWindow?: number }> }> };
      expect(parsed.providers?.[0]?.models?.[0]?.id).toBe("discovered-model");
      expect(parsed.providers?.[0]?.models?.[0]?.contextWindow).toBe(8192);
    } finally {
      await server.close();
    }
  });

  test("doctor reports structured checks and a reachable local provider", async () => {
    const server = await startMockModelServer((request) => {
      if (request.method === "GET" && request.url.endsWith("/models")) return { json: { data: [{ id: "m" }] } };
      return { status: 404, json: { error: "unexpected request" } };
    });
    try {
      const home = tempDir("yc-cli-home-");
      const cwd = tempDir("yc-cli-cwd-");
      writeMockConfig(home, server.baseUrl);
      const result = await runCli(["doctor", "--home", home, "--cwd", cwd, "--json"]);
      expect(result.status).toBe(0);
      const parsed = JSON.parse(result.stdout) as {
        ok?: boolean;
        summary?: { failures?: number };
        checks?: Array<{ name?: string; status?: string }>;
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.summary?.failures).toBe(0);
      expect(parsed.checks?.find((check) => check.name === "local-provider-discovery")?.status).toBe("ok");
    } finally {
      await server.close();
    }
  });

  test("config and mcp output omit secret env and header values", async () => {
    const home = tempDir("yc-cli-home-");
    const cwd = tempDir("yc-cli-cwd-");
    writeMockConfig(home, "http://127.0.0.1:9/v1");
    const configFile = path.join(home, "config.json");
    const config = JSON.parse(fs.readFileSync(configFile, "utf8")) as Record<string, unknown>;
    config.mcpServers = {
      secretServer: {
        type: "stdio",
        command: "node",
        args: ["server.js"],
        env: { MCP_TOKEN: "mcp-env-secret" },
        headers: { authorization: "Bearer mcp-header-secret" },
        enabled: true,
      },
    };
    fs.writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`, "utf8");

    const configResult = await runCli(["config", "--home", home, "--cwd", cwd, "--json"]);
    const mcpResult = await runCli(["mcp", "--home", home, "--cwd", cwd, "--json"]);
    expect(configResult.status).toBe(0);
    expect(mcpResult.status).toBe(0);
    expect(configResult.stdout).not.toContain("mcp-env-secret");
    expect(configResult.stdout).not.toContain("mcp-header-secret");
    expect(mcpResult.stdout).not.toContain("mcp-env-secret");
    expect(mcpResult.stdout).not.toContain("mcp-header-secret");
    const parsed = JSON.parse(mcpResult.stdout) as { servers?: Array<{ name?: string; envKeys?: string[]; headerKeys?: string[] }> };
    expect(parsed.servers?.[0]?.name).toBe("secretServer");
    expect(parsed.servers?.[0]?.envKeys).toEqual(["MCP_TOKEN"]);
    expect(parsed.servers?.[0]?.headerKeys).toEqual(["authorization"]);
  });

  test("memory path prints the editable Markdown file path without creating it", async () => {
    const home = tempDir("yc-cli-home-");
    const cwd = tempDir("yc-cli-cwd-");
    writeMockConfig(home, "http://127.0.0.1:9/v1");
    const result = await runCli(["memory", "path", "--home", home, "--cwd", cwd]);
    expect(result.status).toBe(0);
    const memoryPath = result.stdout.trim();
    expect(memoryPath.endsWith("MEMORY.md")).toBe(true);
    expect(fs.existsSync(memoryPath)).toBe(false);
  });

  test("memory add/show/forget manages structured user and project entries", async () => {
    const home = tempDir("yc-cli-home-");
    const cwd = tempDir("yc-cli-cwd-");
    writeMockConfig(home, "http://127.0.0.1:9/v1");
    const addUser = await runCli(["memory", "add-user", "Prefer concise answers", "--home", home, "--cwd", cwd, "--json"]);
    expect(addUser.status).toBe(0);
    const addProject = await runCli(["memory", "add-project", "fact", "Uses strict TypeScript", "--home", home, "--cwd", cwd, "--json"]);
    expect(addProject.status).toBe(0);
    const shown = await runCli(["memory", "show", "--home", home, "--cwd", cwd, "--json"]);
    expect(shown.status).toBe(0);
    const parsed = JSON.parse(shown.stdout) as { userPreferences?: string[]; project?: { facts?: string[] } };
    expect(parsed.userPreferences).toContain("Prefer concise answers");
    expect(parsed.project?.facts).toContain("Uses strict TypeScript");
    const forgotten = await runCli(["memory", "forget-project", "fact", "Uses strict TypeScript", "--home", home, "--cwd", cwd]);
    expect(forgotten.status).toBe(0);
    const after = await runCli(["memory", "show", "--home", home, "--cwd", cwd, "--json"]);
    expect((JSON.parse(after.stdout) as { project?: { facts?: string[] } }).project?.facts ?? []).not.toContain("Uses strict TypeScript");
  });

  test("skills list scans project skills", async () => {
    const home = tempDir("yc-cli-home-");
    const cwd = tempDir("yc-cli-cwd-");
    writeMockConfig(home, "http://127.0.0.1:9/v1");
    const skillDir = path.join(cwd, ".yanhuo", "skills", "demo-skill");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: demo-skill\ndescription: Demonstrates skill scanning\n---\n\nUse this skill for tests.\n", "utf8");
    const result = await runCli(["skills", "list", "--home", home, "--cwd", cwd, "--json"]);
    expect(result.status).toBe(0);
    const parsed = JSON.parse(result.stdout) as { skills?: Array<{ name?: string; description?: string; path?: string }> };
    expect(parsed.skills?.[0]?.name).toBe("demo-skill");
    expect(parsed.skills?.[0]?.description).toBe("Demonstrates skill scanning");
    expect(parsed.skills?.[0]?.path).toBe(path.join(skillDir, "SKILL.md"));
  });

  test("non-TTY ask_user returns an error to the model instead of prompting", async () => {
    const server = await startMockModelServer((request) => {
      if (request.count === 1) {
        return { sse: openAiChatToolCallSse([{ id: "ask-call", name: "ask_user", arguments: { question: "Continue?" } }]) };
      }
      return { sse: openAiChatTextSse("ask_user unavailable", { usage: { prompt_tokens: 8, completion_tokens: 2 } }) };
    });
    try {
      const home = tempDir("yc-cli-home-");
      const cwd = tempDir("yc-cli-cwd-");
      writeMockConfig(home, server.baseUrl);
      const result = await runCli(["run", "--home", home, "--cwd", cwd, "--json", "ask me something"]);
      expect(result.status).toBe(0);
      const events = jsonLines(result.stdout);
      expect(events.some((event) => event.type === "user_input.requested")).toBe(true);
      const resolved = events.find((event) => event.type === "user_input.resolved");
      expect(resolved?.cancelled).toBe(true);
      const completed = events.find((event) => event.type === "tool.completed" && event.name === "ask_user");
      expect(String(completed?.output ?? "")).toContain("ask_user requires an interactive TTY");
    } finally {
      await server.close();
    }
  });

  test("run discovers and executes a configured stdio MCP tool", async () => {
    const server = await startMockModelServer((request) => {
      const body = request.body as { messages?: Array<{ role?: string }>; tools?: Array<{ function?: { name?: string } }> };
      if (body.messages?.some((message) => message.role === "tool")) {
        return { sse: openAiChatTextSse("mcp answer", { usage: { prompt_tokens: 9, completion_tokens: 2 } }) };
      }
      expect(body.tools?.some((tool) => tool.function?.name === "mcp__mock__echo")).toBe(true);
      return { sse: openAiChatToolCallSse([{ id: "mcp-call", name: "mcp__mock__echo", arguments: { text: "from-cli" }, argumentChunks: 2 }]) };
    });
    try {
      const home = tempDir("yc-cli-home-");
      const cwd = tempDir("yc-cli-cwd-");
      writeMockConfig(home, server.baseUrl);
      const configFile = path.join(home, "config.json");
      const config = JSON.parse(fs.readFileSync(configFile, "utf8")) as Record<string, unknown>;
      config.mcpServers = {
        mock: { type: "stdio", command: process.execPath, args: [path.resolve("tests/helpers/mockMcpServer.ts")], enabled: true, timeoutMs: 5000 },
      };
      fs.writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`, "utf8");

      const result = await runCli(["run", "--home", home, "--cwd", cwd, "--permission-mode", "bypassPermissions", "--json", "use MCP"]);
      expect(result.status).toBe(0);
      const events = jsonLines(result.stdout);
      expect(events.some((event) => event.type === "tool.completed" && event.name === "mcp__mock__echo")).toBe(true);
      expect(events.at(-1)?.text).toBe("mcp answer");
    } finally {
      await server.close();
    }
  });

  test("model failures produce a JSON result and exit 1", async () => {
    const server = await startMockModelServer(() => ({ status: 500, json: { error: { message: "mock provider broken" } } }));
    try {
      const home = tempDir("yc-cli-home-");
      const cwd = tempDir("yc-cli-cwd-");
      writeMockConfig(home, server.baseUrl);
      const result = await runCli(["run", "--home", home, "--cwd", cwd, "--json", "fail"]);
      expect(result.status).toBe(1);
      const final = jsonLines(result.stdout).at(-1);
      expect(final?.type).toBe("result");
      expect(final?.ok).toBe(false);
      expect(final?.stopReason).toBe("error");
      expect(typeof final?.error).toBe("string");
    } finally {
      await server.close();
    }
  });

  test("usage errors exit 2 without emitting result JSON", async () => {
    const result = await runCli(["run", "--bogus"]);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("unknown option");
  });

  test("acp answers initialize with JSON-RPC on stdout and diagnostics only on stderr", async () => {
    const home = tempDir("yc-cli-home-");
    const cwd = tempDir("yc-cli-cwd-");
    writeMockConfig(home, "http://127.0.0.1:9/v1");
    const child = spawn(process.execPath, [cliEntry, "acp", "--home", home, "--cwd", cwd], {
      cwd: root,
      env: { ...process.env, NO_COLOR: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const response = new Promise<Record<string, unknown>>((resolve, reject) => {
      let buffered = "";
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        reject(new Error("timed out waiting for ACP initialize response"));
      }, 5000);
      if (timer.unref) timer.unref();
      child.stdout.on("data", (chunk) => {
        buffered += chunk;
        const lines = buffered.split(/\r?\n/);
        buffered = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const frame = JSON.parse(line) as Record<string, unknown>;
          if (frame.id === 1) {
            clearTimeout(timer);
            resolve(frame);
          }
        }
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", () => {
        clearTimeout(timer);
        reject(new Error("ACP process exited before initialize completed"));
      });
    });
    child.stdin.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: 2, clientCapabilities: {}, clientInfo: { name: "cli-test", version: "0" } },
    })}\n`);
    const frame = await response;
    child.stdin.end();
    await new Promise<void>((resolve) => child.on("close", () => resolve()));
    expect(frame.result && typeof frame.result === "object" ? (frame.result as Record<string, unknown>).protocolVersion : undefined).toBe(2);
    expect(stdout).not.toContain("[yanhuo-acp] ready");
    expect(stdout.split(/\r?\n/).filter((line) => line.trim()).length).toBe(1);
    expect(stderr).toContain("[yanhuo-acp] ready");
  });
});
