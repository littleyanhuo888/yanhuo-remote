import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AcpTestClient } from "../tests/helpers/acpClient";
import { startMockModelServer } from "../tests/helpers/mockModelServer";

const root = path.resolve(import.meta.dirname, "..");
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "yc-debug-v1-cwd-"));
const home = fs.mkdtempSync(path.join(os.tmpdir(), "yc-debug-v1-home-"));
const server = await startMockModelServer((request) => {
  console.log("MODEL REQUEST", request.count, request.method, request.url);
  return { status: 500, json: { error: { message: "mock upstream failure" } } };
});
function config(homeDir: string) {
  fs.writeFileSync(path.join(homeDir, "config.json"), JSON.stringify({
    version: 3,
    active: { providerId: "mock", model: "m", reasoningEffort: "medium" },
    providers: [{ id: "mock", name: "Mock", protocol: "openai-chat", baseUrl: server.baseUrl, apiKey: "test", maxRetries: 0, models: [{ id: "m", supportsReasoning: true, supportsTools: true }] }],
    mcpServers: {}, permissionDefaults: { mode: "default", allow: [], deny: [], ask: [] }, hooks: [], memory: { enabled: true, projectFiles: true }, trustedProjects: [], ui: { theme: "system", showReasoning: true },
  }));
}
config(home);
const client = new AcpTestClient(process.execPath, [path.join(root, "apps/acp/src/main.ts")], { cwd: root, env: { YANHUO_CODER_HOME: home }, stderr: (line) => console.log("V2 STDERR", line) });
client.child.stdout.on("data", (chunk) => console.log("V2 RAW", JSON.stringify(String(chunk))));
try {
  await client.request("initialize", { protocolVersion: 2, clientCapabilities: { elicitation: { form: true }, fs: { readTextFile: false, writeTextFile: false }, terminal: false } }, 5000);
  const created = await client.request("session/new", { cwd, mcpServers: [] }, 5000) as { sessionId: string };
  await new Promise((resolve) => setImmediate(resolve));
  try { await client.request("session/set_config_option", { sessionId: created.sessionId, configId: "does_not_exist", value: "x" }, 5000); } catch (error) { console.log("V2 CONFIG ERROR", String(error)); }
  console.log("V2 PROMPT", await client.request("session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "hello" }] }, 5000));
  console.log("V2 IDLE", await client.waitForIdle((update) => update.stopReason === "error", 5000));
  client.validateCleanStdout();

  const v1Home = fs.mkdtempSync(path.join(os.tmpdir(), "yc-debug-v1-second-home-"));
  config(v1Home);
  const v1 = new AcpTestClient(process.execPath, [path.join(root, "apps/acp/src/main.ts")], { cwd: root, env: { YANHUO_CODER_HOME: v1Home }, stderr: (line) => console.log("V1 STDERR", line) });
  v1.child.stdout.on("data", (chunk) => console.log("V1 RAW", JSON.stringify(String(chunk))));
  try {
    await v1.request("initialize", { protocolVersion: 1, clientCapabilities: { elicitation: { form: true }, fs: { readTextFile: false, writeTextFile: false }, terminal: false } }, 5000);
    const v1Session = await v1.request("session/new", { cwd, mcpServers: [] }, 5000) as { sessionId: string };
    try { console.log("V1 PROMPT", await v1.request("session/prompt", { sessionId: v1Session.sessionId, prompt: [{ type: "text", text: "hello" }] }, 5000)); }
    catch (error) { console.log("V1 PROMPT ERROR", String(error)); }
    console.log("V1 FRAMES", JSON.stringify(v1.frames, null, 2));
  } finally { await v1.close(); }
  console.log("MODEL COUNT", server.requests.length);
} finally {
  await client.close();
  await server.close();
}
