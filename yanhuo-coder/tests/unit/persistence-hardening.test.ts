import { describe, expect, test } from "bun:test";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ConfigManager } from "../../packages/config/src/index";
import { MemoryStore } from "../../packages/memory/src/index";
import { SessionStore } from "../../packages/sessions/src/index";
import { readAllJournalEvents } from "../../packages/sessions/src/journal";
import { writeFileAtomic, type ProvidersState } from "../../packages/shared/src/index";

registerTempDirCleanup();

function tempDir(prefix: string): string {
  return makeTempDir(prefix);
}

const configModuleUrl = pathToFileURL(path.resolve(import.meta.dirname, "../../packages/config/src/index.ts")).href;
const memoryModuleUrl = pathToFileURL(path.resolve(import.meta.dirname, "../../packages/memory/src/index.ts")).href;

async function runBun(script: string): Promise<{ code: number; stderr: string }> {
  const child = Bun.spawn({
    cmd: [process.execPath, "-e", script],
    cwd: path.resolve(import.meta.dirname, "../.."),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  return { code, stderr };
}

describe("authoritative config and public secret handling", () => {
  test("malformed config remains an error instead of falling back to defaults", () => {
    const home = tempDir("yc-config-bad-");
    fs.writeFileSync(path.join(home, "config.json"), "{not-json\n");
    const manager = new ConfigManager({ homeDir: home, env: {} });
    expect(() => manager.loadConfig()).toThrow(/invalid JSON/);
    expect(() => manager.loadProvidersState()).toThrow(/invalid JSON/);
  });

  test("public providers omit unknown and nested credentials", () => {
    const manager = new ConfigManager({ homeDir: tempDir("yc-config-public-"), env: {} });
    const state = {
      version: 1,
      active: { providerId: "p", model: "m", reasoningEffort: "medium" },
      providers: [{
        id: "p",
        name: "Provider",
        protocol: "openai",
        baseUrl: "https://example.invalid/v1",
        models: [{ id: "m", accessToken: "model-secret" }],
        apiKey: "top-secret",
        accessToken: "access-secret",
        options: { clientSecret: "nested-secret", ticket: "ticket-secret" },
        headers: { "x-custom-secret": "header-secret", "x-safe": "visible" },
      }],
    } as unknown as ProvidersState;
    const publicState = manager.publicProvidersState(state);
    const serialized = JSON.stringify(publicState);
    expect(serialized).not.toContain("top-secret");
    expect(serialized).not.toContain("access-secret");
    expect(serialized).not.toContain("nested-secret");
    expect(serialized).not.toContain("ticket-secret");
    expect(serialized).not.toContain("model-secret");
    expect(serialized).not.toContain("header-secret");
    expect(publicState.providers[0]?.hasKey).toBe(true);
    expect(publicState.providers[0]?.headers?.["x-safe"]).toBe("visible");
  });
});

describe("cross-process read-modify-write transactions", () => {
  test("concurrent MCP additions both survive", async () => {
    const home = tempDir("yc-config-race-");
    const makeScript = (name: string) => `
      import { ConfigManager } from ${JSON.stringify(configModuleUrl)};
      const manager = new ConfigManager({ homeDir: ${JSON.stringify(home)}, env: {} });
      manager.addMcpServer(${JSON.stringify(name)}, { type: "stdio", command: ${JSON.stringify(`${name}-command`)} });
    `;
    const results = await Promise.all([runBun(makeScript("alpha")), runBun(makeScript("beta"))]);
    for (const result of results) expect(result.stderr).toBe("");
    expect(results.map((result) => result.code)).toEqual([0, 0]);
    const config = new ConfigManager({ homeDir: home, env: {} }).loadConfig();
    expect(Object.keys(config.mcpServers).sort()).toEqual(["alpha", "beta"]);
  });

  test("concurrent memories are merged rather than overwritten", async () => {
    const file = path.join(tempDir("yc-memory-race-"), "memory.json");
    const makeScript = (value: string) => `
      import { MemoryStore } from ${JSON.stringify(memoryModuleUrl)};
      new MemoryStore(${JSON.stringify(file)}).rememberUserPreference(${JSON.stringify(value)});
    `;
    const results = await Promise.all([runBun(makeScript("alpha")), runBun(makeScript("beta"))]);
    for (const result of results) expect(result.stderr).toBe("");
    expect(results.map((result) => result.code)).toEqual([0, 0]);
    const memory = new MemoryStore(file).load();
    expect(memory.userPreferences).toContain("alpha");
    expect(memory.userPreferences).toContain("beta");
  });
});

describe("session writer and journal invariants", () => {
  test("a real path and its junction alias cannot both hold the writer lock", () => {
    const parent = tempDir("yc-session-alias-");
    const root = path.join(parent, "sessions");
    const alias = path.join(parent, "sessions-alias");
    const cwd = tempDir("yc-session-alias-work-");
    const first = new SessionStore(root);
    const created = first.create({ cwd, model: "mock::model" });
    expect(first.open(created.id)).not.toBeNull();
    fs.symlinkSync(root, alias, process.platform === "win32" ? "junction" : "dir");
    const second = new SessionStore(alias);
    expect(() => second.open(created.id)).toThrow(/already open/);
    first.closeAll();
  });

  test("duplicate journal sequence numbers are rejected", () => {
    const sessionDir = tempDir("yc-journal-dupe-");
    const activeFile = path.join(sessionDir, "events.jsonl");
    const event = {
      seq: 1,
      id: "evt-one",
      sessionId: "yc-deadbeef",
      at: new Date().toISOString(),
      kind: "message.user",
      data: { message: { role: "user", content: "first" } },
    };
    const duplicate = { ...event, id: "evt-two", data: { message: { role: "user", content: "second" } } };
    fs.writeFileSync(activeFile, `${JSON.stringify(event)}\n${JSON.stringify(duplicate)}\n`);
    expect(() => readAllJournalEvents(sessionDir, activeFile, { sessionId: "yc-deadbeef" })).toThrow(/duplicate journal sequence 1/);
  });
});

describe("atomic mode preservation", () => {
  test("ordinary replacement preserves executable mode and sensitive writes enforce 0600", () => {
    const root = tempDir("yc-atomic-mode-");
    const file = path.join(root, "script.sh");
    fs.writeFileSync(file, "before\n", { mode: 0o755 });
    writeFileAtomic(file, "after\n");
    expect(fs.readFileSync(file, "utf8")).toBe("after\n");
    const sensitive = path.join(root, "secret.json");
    fs.writeFileSync(sensitive, "{}\n", { mode: 0o644 });
    writeFileAtomic(sensitive, "{}\n", { mode: 0o600 });
    if (process.platform !== "win32") {
      expect(fs.statSync(file).mode & 0o777).toBe(0o755);
      expect(fs.statSync(sensitive).mode & 0o777).toBe(0o600);
    }
  });
});
