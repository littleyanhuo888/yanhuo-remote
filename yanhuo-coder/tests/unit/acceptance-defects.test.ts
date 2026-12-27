import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";
import { PermissionRuleSet, splitShellCommandSegments } from "../../packages/permissions/src/rules";

registerTempDirCleanup();

const repoRoot = path.resolve(import.meta.dirname, "../..");

function findSh(): string | null {
  const fromPath = spawnSync(process.platform === "win32" ? "where.exe" : "which", ["sh"], { encoding: "utf8" });
  if (fromPath.status === 0 && fromPath.stdout.trim()) {
    return fromPath.stdout.trim().split(/\r?\n/)[0]!;
  }
  const git = spawnSync("where.exe", ["git"], { encoding: "utf8" });
  if (git.status === 0 && git.stdout.trim()) {
    const gitExe = git.stdout.trim().split(/\r?\n/)[0]!;
    const gitRoot = path.dirname(path.dirname(gitExe));
    for (const rel of [path.join("bin", "sh.exe"), path.join("usr", "bin", "sh.exe")]) {
      const candidate = path.join(gitRoot, rel);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

describe("Defect 1: Windows PowerShell backslash-quote escape bypass", () => {
  test("git status \"C:\\dir\\\"; whoami; # hits deny and never passes allow-only", () => {
    const cwd = makeTempDir("yc-ps-esc-");
    const cmd = 'git status "C:\\dir\\"; whoami; #';

    const withDeny = new PermissionRuleSet(
      { allow: ["command:git status*"], deny: ["command:whoami*"], ask: [] },
      cwd,
    );
    expect(withDeny.evaluate({ action: "command", toolName: "run_command", command: cmd, paths: [] }).outcome).toBe("deny");

    const allowOnly = new PermissionRuleSet(
      { allow: ["command:git status*"], deny: [], ask: [] },
      cwd,
    );
    expect(allowOnly.evaluate({ action: "command", toolName: "run_command", command: cmd, paths: [] }).outcome).toBeNull();

    // Legitimate Windows trailing backslash path must still match allow
    if (process.platform === "win32") {
      expect(allowOnly.evaluate({ action: "command", toolName: "run_command", command: 'git status "C:\\dir\\"', paths: [] }).outcome).toBe("allow");
    }
  });

  test("PowerShell backtick-quote inside double quotes is treated conservatively", () => {
    const cwd = makeTempDir("yc-ps-bt-");
    const cmd = 'git status "a`"; whoami; #"';
    const withDeny = new PermissionRuleSet(
      { allow: ["command:git status*"], deny: ["command:whoami*"], ask: [] },
      cwd,
    );
    const allowOnly = new PermissionRuleSet(
      { allow: ["command:git status*"], deny: [], ask: [] },
      cwd,
    );
    expect(withDeny.evaluate({ action: "command", toolName: "run_command", command: cmd, paths: [] }).outcome).toBe("deny");
    expect(allowOnly.evaluate({ action: "command", toolName: "run_command", command: cmd, paths: [] }).outcome).toBeNull();
  });

  test("POSIX backslash-quote inside double quotes also blocks auto-allow due to cross-shell ambiguity", () => {
    const split = splitShellCommandSegments('git status "a\\"; whoami; #"', { platform: "linux" });
    expect(split.hasAmbiguousQuoteEscape).toBe(true);
  });
});

describe("Defect 2: Windows self-uninstall of running yanhuo.exe", () => {
  test("running copied yanhuo.exe uninstall removes itself and cleans up deferred .old file with EXIT=0", async () => {
    if (process.platform !== "win32") return;
    const builtExe = path.join(repoRoot, "dist", "windows-x64", "yanhuo.exe");
    expect(fs.existsSync(builtExe)).toBe(true);
    const binDir = makeTempDir("yc-self-uninst 隔离 ");
    const copiedExe = path.join(binDir, "yanhuo.exe");
    fs.copyFileSync(builtExe, copiedExe);

    const res = spawnSync(copiedExe, ["uninstall", "--bin-dir", binDir, "--no-path", "--json"], {
      encoding: "utf8",
      timeout: 15000,
    });
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout) as { ok?: boolean; removed?: boolean };
    expect(parsed.ok).toBe(true);
    expect(parsed.removed).toBe(true);
    expect(fs.existsSync(copiedExe)).toBe(false);

    const deadline = Date.now() + 6000;
    while (Date.now() < deadline && fs.readdirSync(binDir).length > 0) {
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    expect(fs.readdirSync(binDir)).toEqual([]);
  }, 15000);
});

describe("Defect 3: Node bundle HTTP_PROXY routing and clean stderr", () => {
  test("node dist/bundle/yanhuo.mjs routes models --discover through HTTP_PROXY without UNDICI-EHPA warning", async () => {
    const bundle = path.join(repoRoot, "dist", "bundle", "yanhuo.mjs");
    expect(fs.existsSync(bundle)).toBe(true);

    const hits: string[] = [];
    const proxy = http.createServer((req, res) => {
      hits.push(req.url ?? "");
      res.writeHead(200, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify({ data: [{ id: "proxied-model-1" }] }));
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const port = (proxy.address() as { port: number }).port;
    const home = makeTempDir("yc-node-proxy-home-");
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
      version: 3,
      active: { providerId: "p1", model: "m1", reasoningEffort: "medium" },
      providers: [{
        id: "p1",
        name: "Proxy Test",
        protocol: "openai-chat",
        baseUrl: "http://10.255.255.1:8080/v1",
        apiKey: "test-key",
        models: [{ id: "m1" }],
      }],
      mcpServers: {},
      permissionDefaults: { mode: "default", allow: [], deny: [], ask: [] },
      hooks: [],
      memory: { enabled: false, projectFiles: false },
      trustedProjects: [],
      ui: { theme: "system", showReasoning: false },
    }, null, 2));

    try {
      const env: NodeJS.ProcessEnv = { ...process.env };
      delete env.HTTPS_PROXY;
      delete env.https_proxy;
      delete env.NO_PROXY;
      delete env.no_proxy;
      delete env.ALL_PROXY;
      delete env.all_proxy;
      env.HTTP_PROXY = `http://127.0.0.1:${port}`;
      env.http_proxy = `http://127.0.0.1:${port}`;

      const res = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn("node", [bundle, "models", "--discover", "--provider", "p1", "--json", "--home", home], {
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk) => { stdout += chunk; });
        child.stderr.on("data", (chunk) => { stderr += chunk; });
        const timer = setTimeout(() => child.kill("SIGTERM"), 15000);
        child.on("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.on("close", (status) => {
          clearTimeout(timer);
          resolve({ status, stdout, stderr });
        });
      });
      expect(res.stderr).not.toContain("UNDICI-EHPA");
      expect(res.status).toBe(0);
      expect(hits).toEqual(["http://10.255.255.1:8080/v1/models"]);
      const parsed = JSON.parse(res.stdout) as { providers?: Array<{ models?: Array<{ id?: string }> }> };
      expect(parsed.providers?.[0]?.models?.map((m) => m.id)).toEqual(["proxied-model-1"]);
    } finally {
      proxy.closeAllConnections();
      proxy.close();
    }
  }, 20000);
});

describe("Defect 4: install.sh and install.ps1 hardening", () => {
  test("install.ps1 emits valid UTF-8 JSON for Chinese/space paths under PowerShell 5.1", () => {
    if (process.platform !== "win32") return;
    const base = makeTempDir("yc-ps-utf8 中文目录 ");
    const binDir = path.join(base, "目标 目录");
    const res = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(repoRoot, "scripts", "install.ps1"), "-BinDir", binDir, "-DryRun", "-Json"],
      { encoding: "utf8", timeout: 15000 },
    );
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout) as { binDir?: string; ok?: boolean };
    expect(parsed.ok).toBe(true);
    expect(parsed.binDir).toBe(binDir);
  });

  test("install.sh --uninstall does not create missing .bashrc and install --json includes source and absolute binDir", () => {
    const sh = findSh();
    if (!sh) return;
    const fakeHome = makeTempDir("yc-sh-home-");
    const relRoot = makeTempDir("yc-sh-rel-");
    const fakeSrc = path.join(relRoot, "yanhuo-bin");
    fs.writeFileSync(fakeSrc, "#!/bin/sh\necho ok\n", { mode: 0o755 });

    const env = { ...process.env, HOME: fakeHome, SHELL: "/bin/bash" };
    const uninst = spawnSync(sh, [path.join(repoRoot, "scripts", "install.sh"), "--uninstall", "--json"], {
      cwd: relRoot,
      env,
      encoding: "utf8",
      timeout: 15000,
    });
    expect(uninst.status).toBe(0);
    const uninstJson = JSON.parse(uninst.stdout) as { pathUpdated?: boolean; ok?: boolean };
    expect(uninstJson.ok).toBe(true);
    expect(uninstJson.pathUpdated).toBe(false);
    expect(fs.existsSync(path.join(fakeHome, ".bashrc"))).toBe(false);

    const inst = spawnSync(
      sh,
      [path.join(repoRoot, "scripts", "install.sh"), "--bin-dir", "custom-bin", "--source", fakeSrc, "--json"],
      { cwd: relRoot, env, encoding: "utf8", timeout: 15000 },
    );
    expect(inst.status).toBe(0);
    const instJson = JSON.parse(inst.stdout) as { source?: string; binDir?: string; pathUpdated?: boolean };
    expect(instJson.source).toBeTruthy();
    expect(path.posix.isAbsolute((instJson.binDir ?? "").replace(/\\/g, "/")) || /^[A-Za-z]:\//.test((instJson.binDir ?? "").replace(/\\/g, "/"))).toBe(true);
    expect(instJson.pathUpdated).toBe(true);
    const bashrc = fs.readFileSync(path.join(fakeHome, ".bashrc"), "utf8");
    expect(bashrc).toContain("custom-bin");
    expect(bashrc).not.toContain(':"custom-bin"');

    // Second install is idempotent (pathUpdated: false)
    const inst2 = spawnSync(
      sh,
      [path.join(repoRoot, "scripts", "install.sh"), "--bin-dir", "custom-bin", "--source", fakeSrc, "--json"],
      { cwd: relRoot, env, encoding: "utf8", timeout: 15000 },
    );
    expect(inst2.status).toBe(0);
    expect((JSON.parse(inst2.stdout) as { pathUpdated?: boolean }).pathUpdated).toBe(false);
  }, 20000);

  test("install.ps1 and install.ts preserve REG_EXPAND_SZ via RegistryKey DoNotExpandEnvironmentNames", () => {
    const installTs = fs.readFileSync(path.join(repoRoot, "apps", "cli", "src", "install.ts"), "utf8");
    const installPs1 = fs.readFileSync(path.join(repoRoot, "scripts", "install.ps1"), "utf8");
    for (const content of [installTs, installPs1]) {
      expect(content).toContain("DoNotExpandEnvironmentNames");
      expect(content).toContain("OpenSubKey");
      expect(content).toContain("GetValueKind");
      expect(content).toContain("SetValue");
    }
  });
});
