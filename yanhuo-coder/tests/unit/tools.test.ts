import { describe, expect, test } from "bun:test";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildCommandSpawnSpec,
  buildPosixParentDeathSupervisor,
  buildWindowsParentDeathWatcherSpec,
  createWorkspaceToolRegistry,
  enumerateProcessTree,
  executeCommand,
  filterCommandEnvironment,
  isRevalidatedProcessTreeKillCandidate,
  POSIX_PARENT_DEATH_SUPERVISOR,
  processExists,
  stopProcessTree,
} from "../../packages/tools/src/index";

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
  }, 15000);

  test("does not hang when a background grandchild keeps command pipes open", async () => {
    const cwd = tempDir("yc-tools-grandchild-");
    const registry = createWorkspaceToolRegistry();
    const grandchildPidFile = path.join(cwd, "grandchild.pid");
    let command: string;
    let shell: "cmd" | "powershell" | "sh";
    if (process.platform === "win32") {
      // The leader exits immediately while a grandchild keeps inherited pipes
      // open. Cleanup must both return promptly and leave no grandchild PID.
      fs.writeFileSync(path.join(cwd, "hold-pipes.ps1"), [
        "$g = Start-Process powershell.exe -ArgumentList @('-NoProfile','-Command','Start-Sleep -Seconds 30') -PassThru",
        "[System.IO.File]::WriteAllText((Join-Path $PWD 'grandchild.pid'), [string]$g.Id)",
        "exit 0",
      ].join("\n"), "utf8");
      command = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\\hold-pipes.ps1";
      shell = "powershell";
    } else {
      command = "(sleep 30 & echo $! > grandchild.pid)";
      shell = "sh";
    }
    const started = Date.now();
    const result = await registry.execute("run_command", { command, shell, timeout_ms: 8000 }, ctx(cwd));
    // Windows WMI snapshots cost ~1.2s each. A correct reap of a pipe-holding
    // grandchild is therefore slower than the old no-cleanup hang check, but it
    // must still finish well below the 30s sleeper and leave no live PID.
    expect(Date.now() - started).toBeLessThan(12000);
    expect(result.metadata?.timedOut).not.toBe(true);
    expect(result.metadata?.exitCode).toBe(0);
    const grandchildPid = Number(fs.readFileSync(grandchildPidFile, "utf8").trim());
    expect(Number.isSafeInteger(grandchildPid) && grandchildPid > 0).toBe(true);
    expect(processExists(grandchildPid)).toBe(false);
  }, 20000);

  test("prior PowerShell command does not hide a later Start-Process grandchild", async () => {
    const cwd = tempDir("yc-tools-grandchild-after-ps-");
    const registry = createWorkspaceToolRegistry();
    const warmup = await registry.execute("run_command", {
      command: process.platform === "win32" ? "Write-Output warmup" : "printf 'warmup\\n'",
      shell: process.platform === "win32" ? "powershell" : "sh",
      timeout_ms: 10000,
    }, ctx(cwd));
    expect(warmup.isError).not.toBe(true);
    expect(warmup.metadata?.exitCode).toBe(0);

    const grandchildPidFile = path.join(cwd, "grandchild.pid");
    let command: string;
    let shell: "powershell" | "sh";
    if (process.platform === "win32") {
      fs.writeFileSync(path.join(cwd, "hold-pipes.ps1"), [
        "$g = Start-Process powershell.exe -ArgumentList @('-NoProfile','-Command','Start-Sleep -Seconds 30') -PassThru",
        "[System.IO.File]::WriteAllText((Join-Path $PWD 'grandchild.pid'), [string]$g.Id)",
        "exit 0",
      ].join("\n"), "utf8");
      command = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\\hold-pipes.ps1";
      shell = "powershell";
    } else {
      command = "(sleep 30 & echo $! > grandchild.pid)";
      shell = "sh";
    }
    const result = await registry.execute("run_command", { command, shell, timeout_ms: 8000 }, ctx(cwd));
    expect(result.metadata?.timedOut).not.toBe(true);
    expect(result.metadata?.exitCode).toBe(0);
    const grandchildPid = Number(fs.readFileSync(grandchildPidFile, "utf8").trim());
    expect(Number.isSafeInteger(grandchildPid) && grandchildPid > 0).toBe(true);
    expect(processExists(grandchildPid)).toBe(false);
    if (result.metadata?.processTreeCleanupVerified === true) {
      expect(processExists(grandchildPid)).toBe(false);
    }
  }, 20000);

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
  }, 15000);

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
    expect(linuxNoSh.sandboxError).toContain("command was not started");

    const linuxNoShExplicitLegacy = buildCommandSpawnSpec(invocation, {
      platform: "linux",
      hasPosixSh: false,
      allowLegacyProcessExecution: true,
    });
    expect(linuxNoShExplicitLegacy.supervised).toBe(false);
    expect(linuxNoShExplicitLegacy.sandboxError).toBeUndefined();

    const winDefault = buildCommandSpawnSpec(invocation, { platform: "win32", hasPosixSh: true });
    expect(winDefault.supervised).toBe(false);
    expect(winDefault.executable).toBe(invocation.executable);
  });

  test("builds fail-closed POSIX rlimit wrappers and rejects unenforceable limits", () => {
    const invocation = { executable: "/bin/sh", args: ["-c", "echo ok"], display: "/bin/sh -c" };
    const limits = { maxFileDescriptors: 64, maxMemoryMb: 64, maxCpuSeconds: 5 };
    const wrapped = buildCommandSpawnSpec(invocation, { platform: "linux", hasPosixSh: true, resourceLimits: limits });
    expect(wrapped.sandboxError).toBeUndefined();
    expect(wrapped.supervised).toBe(true);
    expect(wrapped.requiresStdinSentinel).toBe(true);
    expect(wrapped.resourceLimits).toEqual(limits);
    const supervisedScript = String(wrapped.args[1]);
    expect(supervisedScript).toContain("ulimit -n 64");
    expect(supervisedScript).toContain("ulimit -v 65536");
    expect(supervisedScript).toContain("ulimit -t 5");
    expect(supervisedScript).toContain("sandbox failure:");
    expect(buildPosixParentDeathSupervisor(limits).indexOf("ulimit -n 64")).toBeLessThan(buildPosixParentDeathSupervisor(limits).indexOf("\"$@\" </dev/null"));

    const rlimitOnly = buildCommandSpawnSpec(invocation, {
      platform: "linux",
      hasPosixSh: true,
      superviseParentDeath: false,
      resourceLimits: limits,
    });
    expect(rlimitOnly.sandboxError).toBeUndefined();
    expect(rlimitOnly.supervised).toBe(true);
    expect(rlimitOnly.requiresStdinSentinel).toBe(false);
    expect(String(rlimitOnly.args[1])).toContain('exec "$@" </dev/null');
    expect(String(rlimitOnly.args[1])).not.toContain('kill -KILL -"$pgid"');

    const invalid = buildCommandSpawnSpec(invocation, {
      platform: "linux",
      hasPosixSh: true,
      resourceLimits: { maxFileDescriptors: 3 },
    });
    expect(invalid.sandboxError).toContain("maxFileDescriptors");

    const noShWithLimits = buildCommandSpawnSpec(invocation, {
      platform: "linux",
      hasPosixSh: false,
      resourceLimits: limits,
    });
    expect(noShWithLimits.sandboxError).toContain("command was not started");

    const noShWithLimitsAndLegacyOptOut = buildCommandSpawnSpec(invocation, {
      platform: "linux",
      hasPosixSh: false,
      resourceLimits: limits,
      allowLegacyProcessExecution: true,
    });
    expect(noShWithLimitsAndLegacyOptOut.sandboxError).toBeUndefined();
    expect(noShWithLimitsAndLegacyOptOut.resourceLimits).toBeUndefined();
    expect(noShWithLimitsAndLegacyOptOut.supervised).toBe(false);

    const windowsUnenforceable = buildCommandSpawnSpec(invocation, { platform: "win32", resourceLimits: limits });
    expect(windowsUnenforceable.sandboxError).toContain("cannot be enforced on Windows");
    const windowsExplicitLegacy = buildCommandSpawnSpec(invocation, {
      platform: "win32",
      resourceLimits: limits,
      allowLegacyProcessExecution: true,
    });
    expect(windowsExplicitLegacy.sandboxError).toBeUndefined();
    expect(windowsExplicitLegacy.resourceLimits).toBeUndefined();
  });

  test("requested POSIX resource limits either enforce or fail closed, never silently run unisolated", async () => {
    const cwd = tempDir("yc-tools-rlimit-failclosed-");
    const registry = createWorkspaceToolRegistry();
    const marker = path.join(cwd, "should-not-exist.txt");
    const command = process.platform === "win32"
      ? `New-Item -ItemType File -Path '${marker.replaceAll("'", "''")}' -Force | Out-Null`
      : "echo rlimit-ok";
    const result = await registry.execute("run_command", {
      command,
      shell: process.platform === "win32" ? "powershell" : "sh",
      timeout_ms: 10000,
      resource_limits: { max_file_descriptors: 64 },
    }, ctx(cwd));
    if (process.platform === "win32") {
      expect(result.isError).toBe(true);
      expect(String(result.metadata?.sandboxFailure)).toContain("cannot be enforced on Windows");
      expect(fs.existsSync(marker)).toBe(false);
    } else {
      expect(result.isError).not.toBe(true);
      expect(result.metadata?.exitCode).toBe(0);
      expect(String(result.metadata?.stdout)).toContain("rlimit-ok");
      expect(result.metadata?.processIsolation).toBe("posix-parent-death-process-group");
    }
  });

  test("filters sensitive environment keys while preserving explicit allowlisted entries", async () => {
    const filtered = filterCommandEnvironment(
      { PATH: "bin", OPENAI_API_KEY: "secret", GITHUB_TOKEN: "token", NORMAL_VALUE: "visible" },
      { CUSTOM_SECRET: "override", ALLOWED_TOKEN: "allowed" },
      { allowlist: ["ALLOWED_TOKEN"] },
    );
    expect(filtered.env.PATH).toBe("bin");
    expect(filtered.env.NORMAL_VALUE).toBe("visible");
    expect(filtered.env.ALLOWED_TOKEN).toBe("allowed");
    expect(filtered.env.OPENAI_API_KEY).toBeUndefined();
    expect(filtered.env.GITHUB_TOKEN).toBeUndefined();
    expect(filtered.env.CUSTOM_SECRET).toBeUndefined();
    expect(filtered.filteredKeys).toEqual(expect.arrayContaining(["OPENAI_API_KEY", "GITHUB_TOKEN", "CUSTOM_SECRET"]));

    const composite = filterCommandEnvironment({
      PATH: "bin",
      HOME: "home",
      X_authToken: "registry-secret",
      accessToken: "access-secret",
      clientSecret: "client-secret",
      sessionToken: "session-secret",
      "npm_config_//registry.npmjs.org/:_authToken": "npm-secret",
      ACCESSTOKEN: "uppercase-composite-secret",
      TOKENIZERS_PARALLELISM: "false",
      MONKEY: "benign",
    });
    for (const key of [
      "X_authToken",
      "accessToken",
      "clientSecret",
      "sessionToken",
      "npm_config_//registry.npmjs.org/:_authToken",
      "ACCESSTOKEN",
    ]) {
      expect(composite.env[key]).toBeUndefined();
      expect(composite.filteredKeys).toContain(key);
    }
    expect(composite.env.PATH).toBe("bin");
    expect(composite.env.HOME).toBe("home");
    expect(composite.env.TOKENIZERS_PARALLELISM).toBe("false");
    expect(composite.env.MONKEY).toBe("benign");

    process.env.YANHUO_TOOLS_TEST_API_KEY = "secret";
    process.env.YANHUO_TOOLS_TEST_NORMAL = "visible";
    try {
      const cwd = tempDir("yc-tools-env-filter-");
      const registry = createWorkspaceToolRegistry();
      const command = process.platform === "win32"
        ? "if ($env:YANHUO_TOOLS_TEST_API_KEY) { 'secret-present' } else { 'secret-absent' }; if ($env:YANHUO_TOOLS_TEST_NORMAL) { 'normal-present' } else { 'normal-absent' }"
        : "if [ -n \"$YANHUO_TOOLS_TEST_API_KEY\" ]; then echo secret-present; else echo secret-absent; fi; if [ -n \"$YANHUO_TOOLS_TEST_NORMAL\" ]; then echo normal-present; else echo normal-absent; fi";
      const result = await registry.execute("run_command", {
        command,
        shell: process.platform === "win32" ? "powershell" : "sh",
        timeout_ms: 10000,
      }, ctx(cwd));
      expect(result.isError).not.toBe(true);
      expect(String(result.metadata?.stdout)).toContain("secret-absent");
      expect(String(result.metadata?.stdout)).toContain("normal-present");
      expect(result.metadata?.filteredEnvKeys).toEqual(expect.arrayContaining(["YANHUO_TOOLS_TEST_API_KEY"]));
    } finally {
      delete process.env.YANHUO_TOOLS_TEST_API_KEY;
      delete process.env.YANHUO_TOOLS_TEST_NORMAL;
    }
  }, 15000);

  test("does not expose sensitive-env or legacy-isolation bypasses to model-controlled tool input", async () => {
    const cwd = tempDir("yc-tools-env-schema-");
    const registry = createWorkspaceToolRegistry();
    const result = await registry.execute("run_command", {
      command: "echo bypass-attempt",
      filter_sensitive_env: false,
    }, ctx(cwd));
    expect(result.isError).toBe(true);
    expect(result.output).toContain("filter_sensitive_env");
    expect(result.output).toContain("not an allowed property");
  });

  test("builds a Windows parent-death watcher spec without claiming job-object containment", () => {
    const spec = buildWindowsParentDeathWatcherSpec(4321, 1234);
    expect(spec.executable).toBe("powershell.exe");
    expect(spec.args.slice(0, 3)).toEqual(["-NoProfile", "-NonInteractive", "-Command"]);
    expect(spec.args[3]).toContain("$rootPid = 4321");
    expect(spec.args[3]).toContain("$parentPid = 1234");
    expect(spec.args[3]).toContain("taskkill.exe /T /F /PID");
    expect(spec.args[3]).not.toContain("process.execPath");
  });

  test("Windows parent-death watcher kills its target when the watched parent exits", async () => {
    if (process.platform !== "win32") return;
    const sleeper = () => spawn("powershell.exe", ["-NoProfile", "-Command", "Start-Sleep -Seconds 30"], {
      stdio: "ignore",
      windowsHide: true,
    });
    const target = sleeper();
    const watchedParent = sleeper();
    let watcher: ReturnType<typeof spawn> | undefined;
    const cleanup = () => {
      for (const child of [target, watchedParent, watcher]) {
        try { if (child?.pid && processExists(child.pid)) child.kill(); } catch {}
      }
    };
    try {
      for (let attempt = 0; attempt < 30 && (!target.pid || !watchedParent.pid); attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(target.pid).toBeTruthy();
      expect(watchedParent.pid).toBeTruthy();
      const spec = buildWindowsParentDeathWatcherSpec(target.pid!, watchedParent.pid!);
      watcher = spawn(spec.executable, spec.args, { stdio: "ignore", windowsHide: true });
      expect(watcher.pid).toBeTruthy();
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(processExists(target.pid!)).toBe(true);
      watchedParent.kill();
      for (let attempt = 0; attempt < 50 && processExists(target.pid!); attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(processExists(target.pid!)).toBe(false);
    } finally {
      cleanup();
    }
  });

  test("revalidates stale tree-kill candidate identity before allowing PID-directed fallback kills", () => {
    const rootStart = { pid: 100, ppid: 10, startKey: "root-start", pgid: 100 };
    const childStart = { pid: 200, ppid: 100, startKey: "child-start", pgid: 100 };
    expect(isRevalidatedProcessTreeKillCandidate({
      pid: 200,
      rootPid: 100,
      initialRows: [rootStart, childStart],
      // Even though the numeric PID now sits outside the old tree, matching
      // creation identity proves it is still the original descendant.
      currentRows: [{ pid: 200, ppid: 999, startKey: "child-start", pgid: 100 }],
    })).toBe(true);

    // The classic PID-reuse case: the original descendant is gone and an
    // unrelated process recycled its PID. Neither creation time, process
    // group, nor the fresh parent chain corroborate the stale snapshot.
    expect(isRevalidatedProcessTreeKillCandidate({
      pid: 200,
      rootPid: 100,
      initialRows: [rootStart, childStart],
      currentRows: [
        { pid: 999, ppid: 1, startKey: "unrelated-parent", pgid: 999 },
        { pid: 200, ppid: 999, startKey: "recycled-start", pgid: 999 },
      ],
    })).toBe(false);

    // A pid known only from stale text/snapshot output must reappear in the
    // current parent chain when there is no captured start identity.
    expect(isRevalidatedProcessTreeKillCandidate({
      pid: 300,
      rootPid: 100,
      initialRows: [rootStart, { pid: 300, ppid: 100 }],
      currentRows: [{ pid: 300, ppid: 999 }],
    })).toBe(false);
    expect(isRevalidatedProcessTreeKillCandidate({
      pid: 300,
      rootPid: 100,
      initialRows: [rootStart],
      currentRows: [{ pid: 100, ppid: 10 }, { pid: 300, ppid: 100 }],
    })).toBe(true);

    // The root is trivially "in" every tree rooted at its numeric pid, so
    // parentage alone cannot revalidate it; creation/process-group evidence
    // is required for a root fallback kill.
    expect(isRevalidatedProcessTreeKillCandidate({
      pid: 100,
      rootPid: 100,
      initialRows: [{ pid: 100, ppid: 10 }],
      currentRows: [{ pid: 100, ppid: 10 }],
    })).toBe(false);
    expect(isRevalidatedProcessTreeKillCandidate({
      pid: 100,
      rootPid: 100,
      initialRows: [rootStart],
      currentRows: [{ pid: 100, ppid: 10, startKey: "root-start", pgid: 100 }],
    })).toBe(true);
  });

  test("force-kills direct child and grandchild trees, then verifies no survivors", async () => {
    const cwd = tempDir("yc-tools-tree-kill-");
    const childPidFile = path.join(cwd, "child.pid");
    const grandchildPidFile = path.join(cwd, "grandchild.pid");
    const waitForPidFile = async (file: string): Promise<number> => {
      for (let attempt = 0; attempt < 200; attempt++) {
        if (fs.existsSync(file)) {
          const value = Number(fs.readFileSync(file, "utf8").trim());
          if (Number.isSafeInteger(value) && value > 0) return value;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(`timed out waiting for pid file ${file}`);
    };
    const waitUntilGone = async (pids: number[]) => {
      for (let attempt = 0; attempt < 50; attempt++) {
        if (pids.every((pid) => !processExists(pid))) return;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(pids.map((pid) => [pid, processExists(pid)])).toEqual(pids.map((pid) => [pid, false]));
    };

    if (process.platform === "win32") {
      const childScript = path.join(cwd, "child.ps1");
      const rootScript = path.join(cwd, "root.ps1");
      fs.writeFileSync(childScript, [
        "$g = Start-Process powershell.exe -ArgumentList @('-NoProfile','-Command','Start-Sleep -Seconds 60') -PassThru",
        "[System.IO.File]::WriteAllText((Join-Path $env:YANHUO_TREE_TEST_DIR 'grandchild.pid'), [string]$g.Id)",
        "Start-Sleep -Seconds 60",
      ].join("\n"), "utf8");
      fs.writeFileSync(rootScript, [
        "$childScript = Join-Path $env:YANHUO_TREE_TEST_DIR 'child.ps1'",
        "$c = Start-Process powershell.exe -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File',$childScript) -PassThru",
        "[System.IO.File]::WriteAllText((Join-Path $env:YANHUO_TREE_TEST_DIR 'child.pid'), [string]$c.Id)",
        "Start-Sleep -Seconds 60",
      ].join("\n"), "utf8");

      const direct = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", rootScript], {
        env: { ...process.env, YANHUO_TREE_TEST_DIR: cwd },
        stdio: "ignore",
        windowsHide: true,
      });
      let directStopped = false;
      try {
        const childPid = await waitForPidFile(childPidFile);
        const grandchildPid = await waitForPidFile(grandchildPidFile);
        expect(processExists(direct.pid ?? 0)).toBe(true);
        expect(processExists(childPid)).toBe(true);
        expect(processExists(grandchildPid)).toBe(true);
        const tree = await enumerateProcessTree(direct.pid ?? 0);
        expect(tree?.has(childPid)).toBe(true);
        expect(tree?.has(grandchildPid)).toBe(true);

        const report = await stopProcessTree(direct.pid);
        directStopped = true;
        expect(report.enumerationAvailable).toBe(true);
        expect(report.verified).toBe(true);
        expect(report.survivingPids).toEqual([]);
        expect(report.killedPids).toEqual(expect.arrayContaining([childPid, grandchildPid]));
        await waitUntilGone([direct.pid ?? 0, childPid, grandchildPid]);
      } finally {
        if (!directStopped) await stopProcessTree(direct.pid);
      }

      fs.rmSync(childPidFile, { force: true });
      fs.rmSync(grandchildPidFile, { force: true });
      const quotedRoot = `'${rootScript.replaceAll("'", "''")}'`;
      const controller = new AbortController();
      const outcomePromise = executeCommand({
        command: `& powershell.exe -NoProfile -ExecutionPolicy Bypass -File ${quotedRoot}`,
        cwd,
        shell: "powershell",
        signal: controller.signal,
        timeoutMs: 10000,
        env: { YANHUO_TREE_TEST_DIR: cwd },
      });
      const childPid = await waitForPidFile(childPidFile);
      const grandchildPid = await waitForPidFile(grandchildPidFile);
      controller.abort();
      const outcome = await outcomePromise;
      expect(outcome.cancelled).toBe(true);
      expect(outcome.processTreeCleanupVerified).toBe(true);
      expect(outcome.processTreeSurvivingPids).toBeUndefined();
      await waitUntilGone([childPid, grandchildPid]);
      return;
    }

    // POSIX coverage uses the same direct+executeCommand shape on Linux/macOS.
    const childScript = path.join(cwd, "child.sh");
    const rootScript = path.join(cwd, "root.sh");
    fs.writeFileSync(childScript, "sleep 60 &\necho $! > \"$YANHUO_TREE_TEST_DIR/grandchild.pid\"\nwait\n", "utf8");
    fs.writeFileSync(rootScript, "/bin/sh \"$YANHUO_TREE_TEST_DIR/child.sh\" &\necho $! > \"$YANHUO_TREE_TEST_DIR/child.pid\"\nsleep 60\n", "utf8");
    const direct = spawn("/bin/sh", [rootScript], {
      env: { ...process.env, YANHUO_TREE_TEST_DIR: cwd },
      stdio: "ignore",
      detached: true,
    });
    try {
      const childPid = await waitForPidFile(childPidFile);
      const grandchildPid = await waitForPidFile(grandchildPidFile);
      const tree = await enumerateProcessTree(direct.pid ?? 0);
      expect(tree?.has(childPid)).toBe(true);
      expect(tree?.has(grandchildPid)).toBe(true);
      const report = await stopProcessTree(direct.pid);
      expect(report.verified).toBe(true);
      expect(report.survivingPids).toEqual([]);
      await waitUntilGone([direct.pid ?? 0, childPid, grandchildPid]);
    } finally {
      await stopProcessTree(direct.pid);
    }
  }, 20000);

  test("times out a live child+grandchild tree and leaves zero residual PIDs", async () => {
    const cwd = tempDir("yc-tools-timeout-tree-");
    const childPidFile = path.join(cwd, "child.pid");
    const grandchildPidFile = path.join(cwd, "grandchild.pid");
    const waitForPidFile = async (file: string): Promise<number> => {
      for (let attempt = 0; attempt < 200; attempt++) {
        if (fs.existsSync(file)) {
          const value = Number(fs.readFileSync(file, "utf8").trim());
          if (Number.isSafeInteger(value) && value > 0) return value;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(`timed out waiting for pid file ${file}`);
    };
    if (process.platform === "win32") {
      fs.writeFileSync(path.join(cwd, "tree.ps1"), [
        "$g = Start-Process powershell.exe -ArgumentList @('-NoProfile','-Command','Start-Sleep -Seconds 60') -PassThru",
        "[System.IO.File]::WriteAllText((Join-Path $env:YANHUO_TREE_TEST_DIR 'grandchild.pid'), [string]$g.Id)",
        "[System.IO.File]::WriteAllText((Join-Path $env:YANHUO_TREE_TEST_DIR 'child.pid'), [string]$PID)",
        "Start-Sleep -Seconds 60",
      ].join("\n"), "utf8");
      const outcomePromise = executeCommand({
        command: "powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\\tree.ps1",
        cwd,
        shell: "powershell",
        signal: new AbortController().signal,
        timeoutMs: 2500,
        env: { YANHUO_TREE_TEST_DIR: cwd },
      });
      const childPid = await waitForPidFile(childPidFile);
      const grandchildPid = await waitForPidFile(grandchildPidFile);
      expect(processExists(childPid)).toBe(true);
      expect(processExists(grandchildPid)).toBe(true);
      const outcome = await outcomePromise;
      expect(outcome.timedOut).toBe(true);
      expect(outcome.processTreeCleanupVerified).toBe(true);
      expect(processExists(childPid)).toBe(false);
      expect(processExists(grandchildPid)).toBe(false);
      return;
    }
    fs.writeFileSync(path.join(cwd, "tree.sh"), "sleep 60 &\necho $! > grandchild.pid\necho $$ > child.pid\nwait\n", "utf8");
    const outcomePromise = executeCommand({
      command: "/bin/sh ./tree.sh",
      cwd,
      shell: "sh",
      signal: new AbortController().signal,
      timeoutMs: 2500,
    });
    const childPid = await waitForPidFile(childPidFile);
    const grandchildPid = await waitForPidFile(grandchildPidFile);
    const outcome = await outcomePromise;
    expect(outcome.timedOut).toBe(true);
    expect(processExists(childPid)).toBe(false);
    expect(processExists(grandchildPid)).toBe(false);
  }, 20000);

  test("concurrent command trees isolate cancel cleanup to the targeted tree", async () => {
    const cwdA = tempDir("yc-tools-conc-a-");
    const cwdB = tempDir("yc-tools-conc-b-");
    const waitForPidFile = async (file: string): Promise<number> => {
      for (let attempt = 0; attempt < 200; attempt++) {
        if (fs.existsSync(file)) {
          const value = Number(fs.readFileSync(file, "utf8").trim());
          if (Number.isSafeInteger(value) && value > 0) return value;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(`timed out waiting for pid file ${file}`);
    };
    const writeTree = (cwd: string) => {
      if (process.platform === "win32") {
        fs.writeFileSync(path.join(cwd, "tree.ps1"), [
          "$g = Start-Process powershell.exe -ArgumentList @('-NoProfile','-Command','Start-Sleep -Seconds 60') -PassThru",
          "[System.IO.File]::WriteAllText((Join-Path $env:YANHUO_TREE_TEST_DIR 'grandchild.pid'), [string]$g.Id)",
          "[System.IO.File]::WriteAllText((Join-Path $env:YANHUO_TREE_TEST_DIR 'child.pid'), [string]$PID)",
          "Start-Sleep -Seconds 60",
        ].join("\n"), "utf8");
        return {
          command: "powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\\tree.ps1",
          shell: "powershell" as const,
        };
      }
      fs.writeFileSync(path.join(cwd, "tree.sh"), "sleep 60 &\necho $! > grandchild.pid\necho $$ > child.pid\nwait\n", "utf8");
      return { command: "/bin/sh ./tree.sh", shell: "sh" as const };
    };
    const specA = writeTree(cwdA);
    const specB = writeTree(cwdB);
    const controllerA = new AbortController();
    const controllerB = new AbortController();
    const runA = executeCommand({
      command: specA.command,
      cwd: cwdA,
      shell: specA.shell,
      signal: controllerA.signal,
      timeoutMs: 20000,
      env: { YANHUO_TREE_TEST_DIR: cwdA },
    });
    const runB = executeCommand({
      command: specB.command,
      cwd: cwdB,
      shell: specB.shell,
      signal: controllerB.signal,
      timeoutMs: 20000,
      env: { YANHUO_TREE_TEST_DIR: cwdB },
    });
    try {
      const childA = await waitForPidFile(path.join(cwdA, "child.pid"));
      const grandA = await waitForPidFile(path.join(cwdA, "grandchild.pid"));
      const childB = await waitForPidFile(path.join(cwdB, "child.pid"));
      const grandB = await waitForPidFile(path.join(cwdB, "grandchild.pid"));
      controllerA.abort();
      const outcomeA = await runA;
      expect(outcomeA.cancelled).toBe(true);
      expect(processExists(childA)).toBe(false);
      expect(processExists(grandA)).toBe(false);
      expect(processExists(childB)).toBe(true);
      expect(processExists(grandB)).toBe(true);
      controllerB.abort();
      const outcomeB = await runB;
      expect(outcomeB.cancelled).toBe(true);
      expect(processExists(childB)).toBe(false);
      expect(processExists(grandB)).toBe(false);
    } finally {
      controllerA.abort();
      controllerB.abort();
      await Promise.allSettled([runA, runB]);
    }
  }, 30000);

  test("concurrent background tasks cancel only their own child+grandchild tree", async () => {
    const cwdA = tempDir("yc-tools-bg-a-");
    const cwdB = tempDir("yc-tools-bg-b-");
    const { BackgroundTaskManager } = await import("../../packages/tools/src/background");
    const manager = new BackgroundTaskManager();
    const waitForPidFile = async (file: string): Promise<number> => {
      for (let attempt = 0; attempt < 200; attempt++) {
        if (fs.existsSync(file)) {
          const value = Number(fs.readFileSync(file, "utf8").trim());
          if (Number.isSafeInteger(value) && value > 0) return value;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(`timed out waiting for pid file ${file}`);
    };
    const startTree = (cwd: string, sessionId: string) => {
      if (process.platform === "win32") {
        fs.writeFileSync(path.join(cwd, "tree.ps1"), [
          "$g = Start-Process powershell.exe -ArgumentList @('-NoProfile','-Command','Start-Sleep -Seconds 60') -PassThru",
          "[System.IO.File]::WriteAllText((Join-Path (Get-Location) 'grandchild.pid'), [string]$g.Id)",
          "[System.IO.File]::WriteAllText((Join-Path (Get-Location) 'child.pid'), [string]$PID)",
          "Start-Sleep -Seconds 60",
        ].join("\n"), "utf8");
        return manager.start({
          command: "powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\\tree.ps1",
          cwd,
          shell: "powershell",
          timeoutMs: 30000,
          sessionId,
        });
      }
      fs.writeFileSync(path.join(cwd, "tree.sh"), "sleep 60 &\necho $! > grandchild.pid\necho $$ > child.pid\nwait\n", "utf8");
      return manager.start({
        command: "/bin/sh ./tree.sh",
        cwd,
        shell: "sh",
        timeoutMs: 30000,
        sessionId,
      });
    };
    const taskA = startTree(cwdA, "session-a");
    const taskB = startTree(cwdB, "session-b");
    try {
      const childA = await waitForPidFile(path.join(cwdA, "child.pid"));
      const grandA = await waitForPidFile(path.join(cwdA, "grandchild.pid"));
      const childB = await waitForPidFile(path.join(cwdB, "child.pid"));
      const grandB = await waitForPidFile(path.join(cwdB, "grandchild.pid"));
      const stoppedA = await manager.stop(taskA.id, "session-a");
      expect(["cancelled", "stopping", "failed"].includes(stoppedA.status) || stoppedA.cancelled).toBe(true);
      expect(processExists(childA)).toBe(false);
      expect(processExists(grandA)).toBe(false);
      expect(processExists(childB)).toBe(true);
      expect(processExists(grandB)).toBe(true);
      await manager.stop(taskB.id, "session-b");
      expect(processExists(childB)).toBe(false);
      expect(processExists(grandB)).toBe(false);
    } finally {
      await manager.stop(taskA.id, "session-a").catch(() => undefined);
      await manager.stop(taskB.id, "session-b").catch(() => undefined);
    }
  }, 30000);
});
