import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { YANHUO_VERSION } from "../packages/shared/src/version";
import {
  computeSourceFingerprint,
  fileSha256,
  readGitMetadata,
  type AggregatedBuildManifest,
  type BuildManifest,
} from "./source-fingerprint";

const root = path.resolve(import.meta.dirname, "..");

let targetArg: string | undefined;
let outRootArg: string | undefined = process.env.YANHUO_BUILD_OUT_DIR?.trim() || undefined;
for (let i = 2; i < process.argv.length; i += 1) {
  const token = process.argv[i]!;
  if (token === "--out-dir") {
    outRootArg = process.argv[++i];
    if (!outRootArg) {
      console.error("--out-dir requires a directory path");
      process.exit(2);
    }
  } else if (!token.startsWith("-") && !targetArg) {
    targetArg = token;
  } else {
    console.error(`unknown build argument: ${token}`);
    process.exit(2);
  }
}

const target = targetArg ?? (
  process.platform === "win32"
    ? "windows-x64"
    : process.platform === "darwin"
      ? process.arch === "arm64" ? "darwin-arm64" : "darwin-x64"
      : process.arch === "arm64" ? "linux-arm64" : "linux-x64"
);
const distRoot = outRootArg ? path.resolve(root, outRootArg) : path.join(root, "dist");

const targets: Record<string, { bunTarget: string; outfile: string; platform: "win32" | "linux" | "darwin"; arch: "x64" | "arm64" }> = {
  "windows-x64": { bunTarget: "bun-windows-x64", outfile: "yanhuo.exe", platform: "win32", arch: "x64" },
  "linux-x64": { bunTarget: "bun-linux-x64", outfile: "yanhuo", platform: "linux", arch: "x64" },
  "linux-arm64": { bunTarget: "bun-linux-arm64", outfile: "yanhuo", platform: "linux", arch: "arm64" },
  "darwin-arm64": { bunTarget: "bun-darwin-arm64", outfile: "yanhuo", platform: "darwin", arch: "arm64" },
  "darwin-x64": { bunTarget: "bun-darwin-x64", outfile: "yanhuo", platform: "darwin", arch: "x64" },
};

const selected = targets[target];
if (!selected) {
  console.error(`unknown build target: ${target}; expected one of ${Object.keys(targets).join(", ")}`);
  process.exit(2);
}

const outdir = path.join(distRoot, target);
fs.mkdirSync(outdir, { recursive: true });
const outfile = path.join(outdir, selected.outfile);
fs.rmSync(outfile, { force: true });

const bunTarget = selected.bunTarget;
const entry = path.join(root, "apps", "cli", "src", "main.ts");
const compileEntry = path.join(root, "apps", "cli", "src", "bin.ts");
if (!fs.existsSync(entry) || !fs.existsSync(compileEntry)) {
  console.error(`CLI entry is missing: ${entry} or ${compileEntry}`);
  process.exit(1);
}

const preBuildSourceHash = computeSourceFingerprint(root);

function windowsCrossCompileHome(): { env: NodeJS.ProcessEnv; cleanup: () => void } {
  if (process.platform !== "win32" || target === "windows-x64") return { env: process.env, cleanup: () => undefined };
  const systemDrive = process.env.SystemDrive || "C:";
  const base = path.join(systemDrive + "\\", "ProgramData", "yanhuo-coder-bun-build");
  const home = path.join(base, `home-${process.pid}-${Date.now()}`);
  const cacheDir = path.join(home, ".bun", "install", "cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const version = spawnSync(process.execPath, ["--version"], { encoding: "utf8" }).stdout.trim();
  if (version) {
    const cacheName = `${bunTarget}-v${version}`;
    const userHome = process.env.USERPROFILE || process.env.HOME || "";
    const existing = userHome ? path.join(userHome, ".bun", "install", "cache", cacheName) : "";
    if (existing && fs.existsSync(existing)) fs.copyFileSync(existing, path.join(cacheDir, cacheName));
  }
  return {
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      BUN_INSTALL_CACHE_DIR: cacheDir,
    },
    cleanup: () => {
      try {
        fs.rmSync(home, { recursive: true, force: true });
      } catch {}
    },
  };
}

const crossCompileHome = windowsCrossCompileHome();
try {
  const compile = spawnSync(process.execPath, [
    "build",
    compileEntry,
    "--compile",
    `--target=${bunTarget}`,
    "--minify",
    "--sourcemap=none",
    "--outfile",
    outfile,
  ], { cwd: root, stdio: "inherit", env: crossCompileHome.env });

  if (compile.status !== 0) process.exit(compile.status ?? 1);
} finally {
  crossCompileHome.cleanup();
}

if (!target.startsWith("windows")) {
  try {
    fs.chmodSync(outfile, 0o755);
  } catch {}
}

const bundleOut = path.join(distRoot, "bundle");
fs.mkdirSync(bundleOut, { recursive: true });
const bundleFile = path.join(bundleOut, "yanhuo.mjs");
const bundle = spawnSync(process.execPath, [
  "build",
  entry,
  "--target=node",
  "--format=esm",
  "--outfile",
  bundleFile,
], { cwd: root, stdio: "inherit", env: process.env });
if (bundle.status !== 0) process.exit(bundle.status ?? 1);

const rawBundle = fs.readFileSync(bundleFile, "utf8");
const normalizedShebang = rawBundle.startsWith("#!")
  ? rawBundle.replace(/^#![^\r\n]*/, "#!/usr/bin/env node")
  : `#!/usr/bin/env node\n${rawBundle}`;
fs.writeFileSync(bundleFile, normalizedShebang, "utf8");
try {
  fs.chmodSync(bundleFile, 0o755);
} catch {}

if (normalizedShebang.includes("__require.main")) {
  console.error("generated JS bundle contains broken __require.main check");
  process.exit(1);
}

const nodeCheck = spawnSync("node", [bundleFile, "--version"], { encoding: "utf8", timeout: 20000 });
if (nodeCheck.error && (nodeCheck.error as NodeJS.ErrnoException).code === "ENOENT") {
  console.warn("[build] warning: node not found on PATH; skipped Node.js bundle smoke check");
} else if (nodeCheck.status !== 0 || nodeCheck.stdout.trim() !== `yanhuo ${YANHUO_VERSION}`) {
  console.error(`Node.js bundle smoke check failed: status=${String(nodeCheck.status)} stdout=${JSON.stringify(nodeCheck.stdout)} stderr=${JSON.stringify(nodeCheck.stderr)}`);
  process.exit(1);
}

const stat = fs.statSync(outfile);
if (!stat.size || stat.size < 1024 * 1024) {
  console.error(`compiled binary is unexpectedly small: ${outfile} (${stat.size} bytes)`);
  process.exit(1);
}

const postBuildSourceHash = computeSourceFingerprint(root);
if (postBuildSourceHash !== preBuildSourceHash) {
  console.error(`source tree changed during build (${preBuildSourceHash} -> ${postBuildSourceHash}); re-run build on a quiet tree`);
  process.exit(1);
}

const git = readGitMetadata(root);
const manifest: BuildManifest = {
  format: 2,
  version: YANHUO_VERSION,
  target,
  platform: selected.platform,
  arch: selected.arch,
  builtAt: new Date().toISOString(),
  bunVersion: spawnSync(process.execPath, ["--version"], { encoding: "utf8" }).stdout.trim(),
  sourceHash: postBuildSourceHash,
  artifactPath: path.relative(root, outfile).replace(/\\/g, "/"),
  artifactSize: stat.size,
  artifactHash: fileSha256(outfile),
  bundlePath: path.relative(root, bundleFile).replace(/\\/g, "/"),
  bundleHash: fileSha256(bundleFile),
  gitRevision: git.gitRevision,
  gitDirty: git.gitDirty,
};

const perTargetManifestPath = path.join(outdir, "build-manifest.json");
fs.writeFileSync(perTargetManifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

const topLevelManifestPath = path.join(distRoot, "build-manifest.json");
let existingTargets: Record<string, BuildManifest> = {};
if (fs.existsSync(topLevelManifestPath)) {
  try {
    const parsed = JSON.parse(fs.readFileSync(topLevelManifestPath, "utf8")) as Partial<AggregatedBuildManifest>;
    if (parsed.targets && typeof parsed.targets === "object") existingTargets = { ...parsed.targets };
  } catch {}
}
existingTargets[target] = manifest;
const aggregated: AggregatedBuildManifest = {
  ...manifest,
  targets: existingTargets,
};
fs.writeFileSync(topLevelManifestPath, `${JSON.stringify(aggregated, null, 2)}\n`);

console.log(`built ${outfile} v${YANHUO_VERSION} (${Math.round(stat.size / 1024 / 1024)} MiB) sha256=${manifest.artifactHash}`);
console.log(`built ${bundleFile} sha256=${manifest.bundleHash}`);
console.log(`wrote ${perTargetManifestPath}`);
