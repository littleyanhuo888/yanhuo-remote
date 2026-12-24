import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AcpServer } from "../../apps/acp/src/server";
import { AgentCore, type ResolvedModel } from "../../packages/core/src/index";
import { SessionStore } from "../../packages/sessions/src/index";
import type { ToolDefinition } from "../../packages/shared/src/index";

const cwd = process.env.YANHUO_TEST_CWD || process.cwd();
const explicitHome = process.env.YANHUO_TEST_HOME;
const home = explicitHome || fs.mkdtempSync(path.join(os.tmpdir(), "yc-acp-home-"));
if (!explicitHome) {
  process.on("exit", () => {
    try {
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {}
  });
}

const writeDefinition: ToolDefinition = {
  name: "write_file",
  description: "write a file",
  inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
  write: true,
};

const model: ResolvedModel = {
  provider: { id: "mock", name: "Mock", protocol: "openai", baseUrl: "http://127.0.0.1", models: [{ id: "mock-model" }], defaultModel: "mock-model" },
  model: "mock-model",
  qualified: "mock::mock-model",
  contextWindow: 128000,
  meta: { id: "mock-model", contextWindow: 128000 },
  efforts: ["off", "medium"],
};

const store = new SessionStore(path.join(home, "sessions"));
let server!: AcpServer;
const core = new AgentCore({
  store,
  providers: {
    resolveModel: () => model,
    async streamStep(options) {
      const hasToolResult = options.messages.some((message) => message.role === "tool");
      if (!hasToolResult) {
        options.onDelta?.({ reasoningDelta: "inspect request" });
        return {
          text: "",
          reasoning: "inspect request",
          usage: { inputTokens: 11, outputTokens: 4 },
          toolCalls: [{ id: "call-write", name: "write_file", argumentsJson: JSON.stringify({ path: "mock.txt", content: "mock" }) }],
        };
      }
      for (const delta of ["mock", " complete"]) options.onDelta?.({ textDelta: delta });
      return { text: "mock complete", reasoning: "", usage: { inputTokens: 15, outputTokens: 3 }, toolCalls: [] };
    },
  },
  tools: {
    definitions: () => [writeDefinition],
    getDefinition: (name) => name === "write_file" ? writeDefinition : undefined,
    execute: async (_name, input) => ({ output: `wrote ${String(input.path)}`, diff: `+${String(input.content)}` }),
  },
  permissionFactory: (session) => ({ decide: async (input) => server.requestPermission(session, input) }),
  askUser: async (input) => server.askUser(input.session, input.question, input.schema),
  autoCompact: false,
});

server = new AcpServer({
  core,
  defaultCwd: cwd,
  createSession: ({ cwd: sessionCwd }) => core.createSession({ cwd: sessionCwd, mode: "default", model: model.qualified, effort: "medium" }),
  modelOptions: () => [{ name: "Mock", options: [{ value: "mock::mock-model", name: "mock-model", description: "Mock test model" }] }],
  effortsForSession: () => ["off", "medium"],
});
server.start();
