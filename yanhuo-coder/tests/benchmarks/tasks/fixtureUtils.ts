import fs from "node:fs";
import path from "node:path";

export function writeFixtureFile(workspace: string, relativePath: string, content: string): void {
  const absolute = path.join(workspace, ...relativePath.split("/"));
  const resolved = path.resolve(absolute);
  const root = path.resolve(workspace);
  if (!resolved.startsWith(`${root}${path.sep}`) && resolved !== root) {
    throw new Error(`fixture path escapes workspace: ${relativePath}`);
  }
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, content, "utf8");
}

export function writePackageJson(workspace: string): void {
  writeFixtureFile(workspace, "package.json", `${JSON.stringify({
    name: "benchmark-fixture",
    private: true,
    type: "module",
    scripts: {
      test: "bun test",
    },
  }, null, 2)}\n`);
}

export function writeReadme(workspace: string, text: string): void {
  writeFixtureFile(workspace, "README.md", `${text.trim()}\n`);
}
