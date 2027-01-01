import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { YANHUO_VERSION } from "../packages/shared/src/version";
import { computeSourceFingerprint, fileSha256, readTargetBuildManifest } from "./source-fingerprint";

const root = path.resolve(import.meta.dirname, "..");
const bun = process.execPath;
const platformTarget = process.platform === "win32"
  ? "windows-x64"
  : process.platform === "darwin"
    ? process.arch === "arm64" ? "darwin-arm64" : "darwin-x64"
    : process.arch === "arm64" ? "linux-arm64" : "linux-x64";
const realAcpClientPath = path.resolve(root, "..", "yanhuo-desktop", "packages", "chat-runtime", "src", "harness", "acp", "acpAdapter.ts");
const hasRealAcpClient = fs.existsSync(realAcpClientPath);

interface StepResult {
  name: string;
  command: string;
  status: number | null;
  durationMs: number;
  ok: boolean;
  note?: string;
  outputTail?: string;
}

const results: StepResult[] = [];

function tail(text: string, chars = 2400): string {
  const clean = text.trim();
  return clean.length > chars ? clean.slice(-chars) : clean;
}

function run(
  name: string,
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; expectedStatus?: number } = {},
): StepResult {
  const expectedStatus = options.expectedStatus ?? 0;
  console.log(`\n[acceptance] ${name}`);
  console.log(`[acceptance] $ ${command} ${args.join(" ")}`);
  const started = Date.now();
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? root,
    env: options.env ?? process.env,
    encoding: "utf8",
    timeout: options.timeoutMs ?? 120000,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  const status = result.status;
  const ok = status === expectedStatus && !result.error;
  const row: StepResult = {
    name,
    command: `${command} ${args.join(" ")}`,
    status,
    durationMs: Date.now() - started,
    ok,
    ...(ok ? {} : { outputTail: tail(output) }),
  };
  results.push(row);
  if (!ok) {
    console.error(`[acceptance] FAIL ${name} (status ${String(status)}${result.error ? `, ${String(result.error)}` : ""})`);
    if (output.trim()) console.error(tail(output));
  } else {
    console.log(`[acceptance] ok (${row.durationMs}ms)`);
  }
  return row;
}

function writeSmokeConfig(home: string): void {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({
    version: 3,
    active: { providerId: "offline", model: "offline-model", reasoningEffort: "medium" },
    providers: [{
      id: "offline",
      name: "Offline acceptance provider",
      protocol: "openai-chat",
      baseUrl: "https://offline.invalid/v1",
      apiKey: "acceptance-key",
      models: [{ id: "offline-model", contextWindow: 128000, maxOutputTokens: 4096, supportsTools: true }],
    }],
    mcpServers: {},
    permissionDefaults: { mode: "default", allow: [], deny: [], ask: [] },
    hooks: [],
    memory: { enabled: true, projectFiles: true },
    trustedProjects: [],
    ui: { theme: "system", showReasoning: true },
  }, null, 2));
}

const STRIPPED_MODEL_ENV_KEYS = [
  "YANHUO_CODER_PROVIDERS",
  "YANHUO_CODER_PROVIDERS_PATH",
  "YANHUO_MODEL_PROXY_PROVIDERS",
  "YANHUO_MODEL_PROXY_PROVIDERS_PATH",
  "YANHUO_PROVIDERS_REVISION",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_API_BASE",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "DEEPSEEK_API_KEY",
  "OPENROUTER_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
];

function isolatedSmokeEnv(home: string, userHome: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of STRIPPED_MODEL_ENV_KEYS) delete env[key];
  env.YANHUO_CODER_HOME = home;
  env.HOME = userHome;
  env.USERPROFILE = userHome;
  env.NO_COLOR = "1";
  return env;
}

function artifactSmoke(): { artifactPath: string; artifactHash: string | null } {
  const artifactName = platformTarget.startsWith("windows") ? "yanhuo.exe" : "yanhuo";
  const built = path.join(root, "dist", platformTarget, artifactName);
  if (!fs.existsSync(built)) {
    results.push({ name: "artifact exists", command: `stat ${built}`, status: null, durationMs: 0, ok: false, outputTail: "compiled artifact is missing" });
    return { artifactPath: built, artifactHash: null };
  }
  const actualHash = fileSha256(built);
  const manifest = readTargetBuildManifest(root, platformTarget);
  const manifestOk = Boolean(
    manifest &&
    manifest.version === YANHUO_VERSION &&
    manifest.artifactHash === actualHash &&
    manifest.sourceHash === computeSourceFingerprint(root),
  );
  results.push({
    name: "artifact manifest and hash integrity",
    command: `verify ${built}`,
    status: manifestOk ? 0 : 1,
    durationMs: 0,
    ok: manifestOk,
    ...(manifestOk ? {} : { outputTail: "build manifest missing, version mismatch, or hash drift" }),
  });

  const isolated = fs.mkdtempSync(path.join(os.tmpdir(), "yanhuo-acceptance-isolated-"));
  const home = path.join(isolated, "home");
  const userHome = path.join(isolated, "user-home");
  const cwd = path.join(isolated, "workspace");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(userHome, { recursive: true });
  writeSmokeConfig(home);
  const copied = path.join(isolated, artifactName);
  fs.copyFileSync(built, copied);
  if (!platformTarget.startsWith("windows")) {
    try { fs.chmodSync(copied, 0o755); } catch {}
  }
  const env = isolatedSmokeEnv(home, userHome);
  try {
    run("isolated binary --help", copied, ["--help"], { env, cwd, timeoutMs: 20000 });
    const ver = run("isolated binary --version", copied, ["--version"], { env, cwd, timeoutMs: 20000 });
    if (ver.ok) {
      const actualVersion = spawnSync(copied, ["--version"], { env, cwd, encoding: "utf8", timeout: 20000 }).stdout.trim();
      const versionMatches = actualVersion === `yanhuo ${YANHUO_VERSION}`;
      results.push({
        name: "isolated binary reports unified version",
        command: `assert version == yanhuo ${YANHUO_VERSION}`,
        status: versionMatches ? 0 : 1,
        durationMs: 0,
        ok: versionMatches,
        ...(versionMatches ? {} : { outputTail: `got: ${actualVersion}` }),
      });
    }
    const providers = run("isolated binary providers --json", copied, ["providers", "--json", "--home", home, "--cwd", cwd], { env, cwd, timeoutMs: 20000 });
    if (providers.ok) {
      try {
        const parsed = JSON.parse(spawnSync(copied, ["providers", "--json", "--home", home, "--cwd", cwd], { env, cwd, encoding: "utf8", timeout: 20000 }).stdout) as {
          providers?: Array<{ id?: string; baseUrl?: string }>;
        };
        const ok =
          Array.isArray(parsed.providers) &&
          parsed.providers.length === 1 &&
          parsed.providers[0]?.id === "offline" &&
          parsed.providers[0]?.baseUrl === "https://offline.invalid/v1";
        results.push({ name: "providers JSON shape", command: "parse providers output", status: ok ? 0 : 1, durationMs: 0, ok });
      } catch (error) {
        results.push({ name: "providers JSON shape", command: "parse providers output", status: 1, durationMs: 0, ok: false, outputTail: String(error) });
      }
    }
    run("isolated binary doctor --json", copied, ["doctor", "--json", "--home", home, "--cwd", cwd], { env, cwd, timeoutMs: 20000 });

    const bundle = path.join(root, "dist", "bundle", "yanhuo.mjs");
    if (fs.existsSync(bundle)) {
      const copiedBundle = path.join(isolated, "yanhuo.mjs");
      fs.copyFileSync(bundle, copiedBundle);
      run("isolated JS bundle --version (bun)", bun, [copiedBundle, "--version"], { env, cwd, timeoutMs: 20000 });
      run("isolated JS bundle --version (node)", "node", [copiedBundle, "--version"], { env, cwd, timeoutMs: 20000 });
      run("isolated JS bundle doctor --json (node)", "node", [copiedBundle, "doctor", "--json", "--home", home, "--cwd", cwd], { env, cwd, timeoutMs: 20000 });
    } else {
      results.push({ name: "isolated JS bundle --version", command: `stat ${bundle}`, status: null, durationMs: 0, ok: false, outputTail: "JS bundle is missing" });
    }
  } finally {
    fs.rmSync(isolated, { recursive: true, force: true });
  }
  return { artifactPath: path.relative(root, built).replace(/\\/g, "/"), artifactHash: actualHash };
}

if (!fs.existsSync(path.join(root, "node_modules", "typescript"))) {
  console.error("[acceptance] dependencies are missing; run `bun install` first");
  process.exit(2);
}

run("typecheck", bun, ["run", "typecheck"], { timeoutMs: 120000 });
const buildScript = platformTarget.startsWith("windows")
  ? "build:windows"
  : platformTarget === "darwin-arm64"
    ? "build:macos-arm64"
    : platformTarget === "darwin-x64"
      ? "build:macos-x64"
      : platformTarget === "linux-arm64"
        ? "build:linux-arm64"
        : "build:linux";
run(`build ${platformTarget}`, bun, ["run", buildScript], { timeoutMs: 180000 });
run("unit and integration tests (TERM=xterm-256color)", bun, ["test"], {
  env: { ...process.env, TERM: "xterm-256color", ...(hasRealAcpClient ? { YANHUO_REQUIRE_REAL_ACP_CLIENT: "1" } : {}) },
  // Calibrated for the v0.3.0 suite: 615+ tests across 44+ files take roughly
  // 5-7 minutes on a Windows workstation now that the compiled-binary ACP tests
  // really spawn the artifact and the daemon/checkpoint/steering integration
  // suites exist. The timeout only guards against true hangs.
  timeoutMs: 600000,
});
run("render tests (TERM=dumb)", bun, ["test", "tests/unit/render.test.ts"], {
  env: { ...process.env, TERM: "dumb" },
  timeoutMs: 60000,
});
run("100-turn context stress suite", bun, ["run", "test:context"], { timeoutMs: 120000 });
run("coding benchmark mock A-G", bun, ["run", "benchmark", "--", "--mode", "mock", "--report", "dist/coding-benchmark-mock-report.json"], { timeoutMs: 180000 });
const smoke = artifactSmoke();
if (smoke.artifactHash) {
  run("compiled daemon-backed ACP smoke", bun, ["scripts/smoke-acp-daemon.ts", path.join(root, smoke.artifactPath)], { timeoutMs: 90000 });
}

const sourceHashAfter = computeSourceFingerprint(root);
const targetManifest = readTargetBuildManifest(root, platformTarget);
const postCheckClean = Boolean(targetManifest && targetManifest.sourceHash === sourceHashAfter && targetManifest.artifactHash === smoke.artifactHash);
results.push({
  name: "no source drift during acceptance",
  command: "compare post-acceptance sourceHash with build manifest",
  status: postCheckClean ? 0 : 1,
  durationMs: 0,
  ok: postCheckClean,
  ...(postCheckClean ? {} : { outputTail: "source files changed after build; rebuild required" }),
});

const report = {
  generatedAt: new Date().toISOString(),
  version: YANHUO_VERSION,
  platform: process.platform,
  arch: process.arch,
  target: platformTarget,
  sourceHash: sourceHashAfter,
  artifactPath: smoke.artifactPath,
  artifactHash: smoke.artifactHash,
  realAcpClientStatus: hasRealAcpClient ? "TESTED" : "NOT TESTED (yanhuo-desktop chat-runtime acpAdapter absent)",
  ok: results.every((step) => step.ok),
  steps: results,
  scope: "automated/mock acceptance only; real paid model inference, remote cloud host, and full Electron UI are tracked separately",
};
fs.mkdirSync(path.join(root, "dist"), { recursive: true });
fs.writeFileSync(path.join(root, "dist", "acceptance-report.json"), `${JSON.stringify(report, null, 2)}\n`);
console.log(`\n[acceptance] ${report.ok ? "PASS" : "FAIL"} (v${YANHUO_VERSION}) — report: ${path.join(root, "dist", "acceptance-report.json")}`);
process.exit(report.ok ? 0 : 1);
