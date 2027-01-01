import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { DaemonClient, daemonEndpointForHome, ensureDaemonToken, probeDaemon } from "../../packages/daemon/src/index";
import { AcpTestClient } from "../helpers/acpClient";
import { openAiChatTextSse, startMockModelServer } from "../helpers/mockModelServer";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";

registerTempDirCleanup();

const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

function tempDir(prefix: string): string {
  return makeTempDir(prefix);
}

function writeConfig(home: string, baseUrl: string): void {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
    version: 3,
    active: { providerId: "mock", model: "m", reasoningEffort: "medium" },
    providers: [{
      id: "mock",
      name: "Mock Provider",
      protocol: "openai-chat",
      baseUrl,
      apiKey: "test-key",
      maxRetries: 0,
      models: [{ id: "m", contextWindow: 128000, maxOutputTokens: 4096, supportsTools: true, supportsImages: true }],
    }],
    mcpServers: {},
    permissionDefaults: { mode: "bypassPermissions", allow: [], deny: [], ask: [] },
    hooks: [],
    memory: { enabled: false, projectFiles: false },
    trustedProjects: [],
    ui: { theme: "system", showReasoning: true },
  }, null, 2));
}

async function shutdownDaemonForHome(home: string): Promise<void> {
  try {
    const endpoint = daemonEndpointForHome(home);
    const token = ensureDaemonToken(home);
    if (!await probeDaemon(endpoint, token, 300)) return;
    const client = await DaemonClient.connect({ endpoint, token, clientName: "acp-image-cleanup", timeoutMs: 1000 });
    try {
      await client.request("daemon/shutdown", { mode: "now" }, 2000).catch(() => undefined);
    } finally {
      client.close();
    }
  } catch {
    // Best-effort daemon cleanup.
  }
}

function imagePayloadFromBody(body: unknown): string | undefined {
  const messages = (body as { messages?: Array<{ role?: string; content?: unknown }> })?.messages ?? [];
  for (const message of messages) {
    if (message.role !== "user" || !Array.isArray(message.content)) continue;
    for (const part of message.content as Array<Record<string, unknown>>) {
      if (part.type === "image_url" && part.image_url && typeof part.image_url === "object") {
        const url = (part.image_url as { url?: unknown }).url;
        if (typeof url === "string") return url;
      }
    }
  }
  return undefined;
}

async function initializeAndCreate(client: AcpTestClient, cwd: string): Promise<string> {
  const initialize = await client.request("initialize", {
    protocolVersion: 2,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  }) as { capabilities?: { promptCapabilities?: { image?: boolean; audio?: boolean } } };
  expect(initialize.capabilities?.promptCapabilities?.image).toBe(true);
  expect(initialize.capabilities?.promptCapabilities?.audio).toBe(false);
  const created = await client.request("session/new", { cwd, mcpServers: [] }) as { sessionId: string };
  expect(created.sessionId).toBeTruthy();
  return created.sessionId;
}

describe("ACP multimodal image prompts", () => {
  test("direct ACP image prompt reaches the mock model with the exact payload and does not end empty image turns immediately", async () => {
    const cwd = tempDir("yc-acp-image-cwd-");
    const home = tempDir("yc-acp-image-home-");
    const modelServer = await startMockModelServer((request) => {
      const payload = imagePayloadFromBody(request.body);
      expect(payload).toBe(`data:image/png;base64,${PNG_1X1}`);
      const raw = request.rawBody;
      expect(raw).toContain(PNG_1X1);
      return { sse: openAiChatTextSse("saw the image", { usage: { prompt_tokens: 120, completion_tokens: 4 } }) };
    });
    cleanup.push(modelServer.close);
    writeConfig(home, modelServer.baseUrl);
    const client = new AcpTestClient(process.execPath, [path.resolve("apps/cli/src/main.ts"), "acp"], {
      cwd,
      env: { YANHUO_CODER_HOME: home },
    });
    cleanup.push(() => client.close());
    const sessionId = await initializeAndCreate(client, cwd);

    const prompt = await client.request("session/prompt", {
      sessionId,
      prompt: [{ type: "image", data: PNG_1X1, mimeType: "image/png" }],
    }, 20000) as { messageId?: string; stopReason?: string };
    expect(typeof prompt.messageId).toBe("string");
    expect(prompt.stopReason).toBeUndefined();
    await client.waitForIdle((update) => update.stopReason === "end_turn", 20000);
    expect(modelServer.requests.length).toBeGreaterThan(0);
    expect(imagePayloadFromBody(modelServer.requests[0]?.body)).toBe(`data:image/png;base64,${PNG_1X1}`);

    const journalRoot = path.join(home, "sessions", sessionId);
    const journal = fs.readFileSync(path.join(journalRoot, "events.jsonl"), "utf8");
    expect(journal).not.toContain(PNG_1X1);
    expect(journal).toContain("image/png");
    const blobs = fs.readdirSync(path.join(journalRoot, "blobs"));
    expect(blobs.length).toBeGreaterThan(0);

    await expect(client.request("session/prompt", {
      sessionId,
      prompt: [{ type: "image", data: PNG_1X1, mimeType: "image/tiff" }],
    }, 10000)).rejects.toThrow(/MIME|unsupported/i);
    const errorFrame = [...client.frames].reverse().find((frame) => frame.error);
    expect(errorFrame?.error?.code).toBe(-32602);
    client.validateCleanStdout();
  });

  test("daemon-backed ACP forwards image content parts so the mock model receives the exact payload", async () => {
    const cwd = tempDir("yc-acp-image-daemon-cwd-");
    const home = tempDir("yc-acp-image-daemon-home-");
    cleanup.push(() => shutdownDaemonForHome(home));
    const modelServer = await startMockModelServer((request) => {
      expect(imagePayloadFromBody(request.body)).toBe(`data:image/png;base64,${PNG_1X1}`);
      return { sse: openAiChatTextSse("daemon saw the image") };
    });
    cleanup.push(modelServer.close);
    writeConfig(home, modelServer.baseUrl);
    const client = new AcpTestClient(process.execPath, [path.resolve("apps/cli/src/main.ts"), "acp", "--daemon"], {
      cwd,
      env: { YANHUO_CODER_HOME: home },
    });
    cleanup.push(() => client.close());
    const sessionId = await initializeAndCreate(client, cwd);
    const prompt = await client.request("session/prompt", {
      sessionId,
      prompt: [
        { type: "text", text: "inspect" },
        { type: "image", data: PNG_1X1, mimeType: "image/png" },
      ],
    }, 25000) as { messageId?: string };
    expect(typeof prompt.messageId).toBe("string");
    await client.waitForIdle((update) => update.stopReason === "end_turn", 25000);
    expect(modelServer.requests.length).toBeGreaterThan(0);
    const journal = fs.readFileSync(path.join(home, "sessions", sessionId, "events.jsonl"), "utf8");
    expect(journal).not.toContain(PNG_1X1);
    client.validateCleanStdout();
  });
});
