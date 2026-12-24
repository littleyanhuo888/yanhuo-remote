import { describe, expect, test } from "bun:test";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PermissionService } from "../../packages/permissions/src/index";

registerTempDirCleanup();

function tempDir(prefix: string): string {
  return makeTempDir(prefix);
}

describe("PermissionService", () => {
  test("plan mode denies writes and allows workspace reads", async () => {
    const cwd = tempDir("yc-perm-");
    const service = new PermissionService({ mode: "plan", cwd });
    const read = await service.decide({ toolName: "read_file", input: { path: "a.txt" } });
    expect(read.allowed).toBe(true);
    const write = await service.decide({ toolName: "write_file", input: { path: "a.txt", content: "x" } });
    expect(write.allowed).toBe(false);
  });

  test("acceptEdits auto-approves workspace edits but still asks for commands", async () => {
    const cwd = tempDir("yc-perm-");
    let asked = 0;
    const service = new PermissionService({
      mode: "acceptEdits",
      cwd,
      request: async () => {
        asked++;
        return { allowed: false, scope: "rejected" };
      },
    });
    const edit = await service.decide({ toolName: "edit_file", input: { path: "a.txt", old_text: "a", new_text: "b" } });
    expect(edit.allowed).toBe(true);
    const command = await service.decide({ toolName: "run_command", input: { command: "echo x" } });
    expect(command.allowed).toBe(false);
    expect(asked).toBe(1);
  });

  test("session file grants apply only to the approved file", async () => {
    const cwd = tempDir("yc-perm-");
    fs.writeFileSync(path.join(cwd, "one.txt"), "one", "utf8");
    fs.writeFileSync(path.join(cwd, "two.txt"), "two", "utf8");
    let asks = 0;
    const service = new PermissionService({
      mode: "default",
      cwd,
      request: async () => {
        asks++;
        return { allowed: asks === 1, scope: asks === 1 ? "session" : "rejected" };
      },
    });
    const first = await service.decide({ toolName: "write_file", input: { path: "one.txt", content: "x" } });
    expect(first.allowed).toBe(true);
    const repeat = await service.decide({ toolName: "write_file", input: { path: "one.txt", content: "y" } });
    expect(repeat.allowed).toBe(true);
    expect(repeat.metadata?.decisionSource).toBe("session_grant");
    const other = await service.decide({ toolName: "write_file", input: { path: "two.txt", content: "y" } });
    expect(other.allowed).toBe(false);
    expect(asks).toBe(2);
  });

  test("session-scope denial is remembered without asking again", async () => {
    const cwd = tempDir("yc-perm-");
    let asks = 0;
    const service = new PermissionService({
      mode: "default",
      cwd,
      request: async () => {
        asks++;
        return { allowed: false, scope: "session" };
      },
    });
    const first = await service.decide({ toolName: "write_file", input: { path: "denied.txt", content: "x" } });
    expect(first.allowed).toBe(false);
    expect(first.scope).toBe("session");
    const repeat = await service.decide({ toolName: "write_file", input: { path: "denied.txt", content: "y" } });
    expect(repeat.allowed).toBe(false);
    expect(repeat.scope).toBe("session");
    expect(repeat.metadata?.decisionSource).toBe("session_grant");
    expect(asks).toBe(1);
  });

  test("shell control characters prevent command prefix grant reuse", async () => {
    const cwd = tempDir("yc-perm-");
    let askCount = 0;
    const service = new PermissionService({
      mode: "default",
      cwd,
      request: async () => {
        askCount++;
        return { allowed: true, scope: askCount === 1 ? "session" : "once" };
      },
    });
    await service.decide({ toolName: "run_command", input: { command: "npm test" } });
    const chained = await service.decide({ toolName: "run_command", input: { command: "npm test; del important.txt" } });
    expect(chained.metadata?.decisionSource).not.toBe("session_grant");
    expect(askCount).toBe(2);
  });
});
