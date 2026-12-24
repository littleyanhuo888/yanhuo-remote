import { describe, expect, test } from "bun:test";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildCommandSpawnSpec, createWorkspaceToolRegistry, POSIX_PARENT_DEATH_SUPERVISOR } from "../../packages/tools/src/index";

registerTempDirCleanup();

function tempDir(prefix: string): string {
  return makeTempDir(prefix);
}

function ctx(cwd: string) {
  return { cwd, signal: new AbortController().signal };
}

describe("workspace tools", () => {
  test("writes, reads, and locally edits Chinese paths while preserving CRLF", async () => {
    const cwd = tempDir("yc-tools-中文-");
    const registry = createWorkspaceToolRegistry();
    const file = "目录 空格/测试 文件.txt";
    const written = await registry.execute("write_file", { path: file, content: "第一行\nsecond\n" }, ctx(cwd));
    expect(written.isError).not.toBe(true);

    const read = await registry.execute("read_file", { path: file }, ctx(cwd));
    expect(read.output).toContain("第一行");
    expect(read.output).toContain("1\t");

    const edited = await registry.execute("edit_file", { path: file, old_text: "second", new_text: "第二行" }, ctx(cwd));
    expect(edited.isError).not.toBe(true);
    expect(edited.diff).toContain("-second");
    expect(edited.diff).toContain("+第二行");
    expect(fs.readFileSync(path.join(cwd, file), "utf8")).toContain("第二行");
  });

  test("preserves dominant CRLF through edit_file", async () => {
    const cwd = tempDir("yc-tools-crlf-");
    fs.writeFileSync(path.join(cwd, "crlf.txt"), "a\r\nb\r\n", "utf8");
    const registry = createWorkspaceToolRegistry();
    const result = await registry.execute("edit_file", { path: "crlf.txt", old_text: "b", new_text: "c" }, ctx(cwd));
    expect(result.isError).not.toBe(true);
    expect(fs.readFileSync(path.join(cwd, "crlf.txt"), "utf8")).toBe("a\r\nc\r\n");
  });

  test("rejects ambiguous exact edits and workspace escapes", async () => {
    const cwd = tempDir("yc-tools-conflict-");
    fs.writeFileSync(path.join(cwd, "dup.txt"), "same\nsame\n", "utf8");
    const registry = createWorkspaceToolRegistry();
    const ambiguous = await registry.execute("edit_file", { path: "dup.txt", old_text: "same", new_text: "different" }, ctx(cwd));
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.output).toContain("matches 2 times");

    const escaped = await registry.execute("read_file", { path: "../outside.txt" }, ctx(cwd));
    expect(escaped.isError).toBe(true);
    expect(escaped.output).toContain("escapes workspace");
  });

  test("detects expected hash conflicts", async () => {
    const cwd = tempDir("yc-tools-hash-");
    fs.writeFileSync(path.join(cwd, "hash.txt"), "before", "utf8");
    const registry = createWorkspaceToolRegistry();
    const result = await registry.execute("edit_file", { path: "hash.txt", old_text: "before", new_text: "after", expected_hash: "wrong" }, ctx(cwd));
    expect(result.isError).toBe(true);
    expect(result.output).toContain("edit conflict");
  });

  test("rejects binary files for text editing", async () => {
    const cwd = tempDir("yc-tools-bin-");
    fs.writeFileSync(path.join(cwd, "bin.dat"), Buffer.from([0, 1, 2, 3, 0, 255]));
    const registry = createWorkspaceToolRegistry();
    const result = await registry.execute("read_file", { path: "bin.dat" }, ctx(cwd));
    expect(result.isError).toBe(true);
    expect(result.output).toContain("binary");
  });

  test("runs commands in the requested cwd and reports exit codes", async () => {
    const cwd = tempDir("yc-tools-cmd-");
    fs.mkdirSync(path.join(cwd, "sub"));
    const registry = createWorkspaceToolRegistry();
    const command = process.platform === "win32" ? "Write-Output $PWD.Path" : "pwd";
    const result = await registry.execute("run_command", { command, cwd: "sub", timeout_ms: 10000 }, ctx(cwd));
    expect(result.isError).not.toBe(true);
    expect(result.metadata?.exitCode).toBe(0);
    expect(String(result.metadata?.stdout ?? result.output).replace(/\\/g, "/")).toContain("sub");
  });

  test("does not hang when a background grandchild keeps command pipes open", async () => {
    if (process.platform === "win32" && !process.env.MSYSTEM) return;
    const cwd = tempDir("yc-tools-grandchild-");
    const registry = createWorkspaceToolRegistry();
    const started = Date.now();
    const result = await registry.execute("run_command", { command: "(sleep 5) &", shell: "sh", timeout_ms: 5000 }, ctx(cwd));
    expect(Date.now() - started).toBeLessThan(2500);
    expect(result.metadata?.exitCode).toBe(0);
  });

  test("starts, reads, owns, and stops background commands", async () => {
    const cwd = tempDir("yc-tools-background-");
    const registry = createWorkspaceToolRegistry();
    const sessionId = `test-session-${Date.now()}`;
    const sessionCtx = { ...ctx(cwd), sessionId };
    const command = process.platform === "win32"
      ? "Write-Output 'background-ready'; Start-Sleep -Seconds 30"
      : "printf 'background-ready\\n'; sleep 30";
    const started = await registry.execute("run_command", {
      command,
      shell: process.platform === "win32" ? "powershell" : "sh",
      background: true,
      label: "acceptance sleeper",
      timeout_ms: 30000,
    }, sessionCtx);
    expect(started.isError).not.toBe(true);
    const taskId = String((started.metadata?.task as { id?: string } | undefined)?.id ?? "");
    expect(taskId).toMatch(/^bg-/);

    let read = await registry.execute("background_tasks", { operation: "read", task_id: taskId }, sessionCtx);
    for (let attempt = 0; attempt < 30 && !read.output.includes("background-ready"); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      read = await registry.execute("background_tasks", { operation: "read", task_id: taskId }, sessionCtx);
    }
    expect(read.output).toContain("background-ready");
    expect(read.output).toContain("acceptance sleeper");

    const foreign = await registry.execute("background_tasks", { operation: "read", task_id: taskId }, { ...ctx(cwd), sessionId: "another-session" });
    expect(foreign.isError).toBe(true);
    expect(foreign.output).toContain("belongs to a different session");

    const stopped = await registry.execute("background_tasks", { operation: "stop", task_id: taskId }, sessionCtx);
    expect(stopped.isError).not.toBe(true);
    expect(stopped.output).toMatch(/cancelled|stopping/);
    const listed = await registry.execute("background_tasks", { operation: "list" }, sessionCtx);
    expect(listed.output).toContain(taskId);
  });

  test("wraps ordinary Linux commands with the parent-death process-group supervisor while preserving Windows and opt-out", () => {
    const invocation = {
      executable: "/bin/sh",
      args: ["-c", "echo '中文 $HOME' && exit 7"],
      display: "/bin/sh -c",
    };

    const linuxDefault = buildCommandSpawnSpec(invocation, { platform: "linux", hasPosixSh: true });
    expect(linuxDefault.supervised).toBe(true);
    expect(linuxDefault.executable).toBe("/bin/sh");
    expect(linuxDefault.args).toEqual([
      "-c",
      POSIX_PARENT_DEATH_SUPERVISOR,
      "yanhuo-cmd-supervisor",
      invocation.executable,
      ...invocation.args,
    ]);

    const linuxOptOut = buildCommandSpawnSpec(invocation, { platform: "linux", hasPosixSh: true, superviseParentDeath: false });
    expect(linuxOptOut.supervised).toBe(false);
    expect(linuxOptOut.executable).toBe(invocation.executable);
    expect(linuxOptOut.args).toEqual(invocation.args);

    const linuxNoSh = buildCommandSpawnSpec(invocation, { platform: "linux", hasPosixSh: false });
    expect(linuxNoSh.supervised).toBe(false);

    const winDefault = buildCommandSpawnSpec(invocation, { platform: "win32", hasPosixSh: true });
    expect(winDefault.supervised).toBe(false);
    expect(winDefault.executable).toBe(invocation.executable);
  });
});
