import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface BuildManifest {
  format: 2;
  version: string;
  target: string;
  platform: "win32" | "linux" | "darwin";
  arch: "x64" | "arm64";
  builtAt: string;
  bunVersion: string;
  sourceHash: string;
  artifactPath: string;
  artifactSize: number;
  artifactHash: string;
  bundlePath: string;
  bundleHash: string;
  gitRevision: string | null;
  gitDirty: boolean | null;
}

export interface AggregatedBuildManifest extends BuildManifest {
  targets: Record<string, BuildManifest>;
}

function sourceFiles(root: string): string[] {
  const files: string[] = [];
  const visit = (directory: string) => {
    const entries = fs.readdirSync(directory, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile() && file.endsWith(".ts")) files.push(file);
    }
  };
  for (const directory of ["apps", "packages", "scripts"]) visit(path.join(root, directory));
  for (const file of ["package.json", "bun.lock", "tsconfig.json"]) {
    const absolute = path.join(root, file);
    if (fs.existsSync(absolute)) files.push(absolute);
  }
  return files.sort((a, b) => a.localeCompare(b));
}

export function computeSourceFingerprint(root: string): string {
  const hash = crypto.createHash("sha256");
  for (const file of sourceFiles(root)) {
    hash.update(path.relative(root, file).replace(/\\/g, "/"));
    hash.update("\0");
    hash.update(fs.readFileSync(file));
    hash.update("\0");
  }
  return hash.digest("hex");
}

export function fileSha256(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

export function readGitMetadata(root: string): { gitRevision: string | null; gitDirty: boolean | null } {
  try {
    const rev = spawnSync("git", ["rev-parse", "--short=12", "HEAD"], { cwd: root, encoding: "utf8", timeout: 5000 });
    if (rev.status !== 0) return { gitRevision: null, gitDirty: null };
    const status = spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8", timeout: 5000 });
    const gitRevision = rev.stdout.trim() || null;
    const gitDirty = status.status === 0 ? status.stdout.trim().length > 0 : null;
    return { gitRevision, gitDirty };
  } catch {
    return { gitRevision: null, gitDirty: null };
  }
}

export function readTargetBuildManifest(root: string, target: string): BuildManifest | null {
  const perTargetPath = path.join(root, "dist", target, "build-manifest.json");
  if (fs.existsSync(perTargetPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(perTargetPath, "utf8")) as BuildManifest;
      if (parsed && parsed.target === target) return parsed;
    } catch {}
  }
  const topLevelPath = path.join(root, "dist", "build-manifest.json");
  if (fs.existsSync(topLevelPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(topLevelPath, "utf8")) as Partial<AggregatedBuildManifest>;
      if (parsed.targets?.[target]) return parsed.targets[target]!;
      if (parsed.target === target) return parsed as BuildManifest;
    } catch {}
  }
  return null;
}
