import fs from "node:fs";
import path from "node:path";
import type { Workspace } from "./workspace";

export const DEFAULT_SKIP_DIRECTORIES = new Set([".git", "node_modules", ".turbo", ".next", "dist", "release"]);

export function normalizeGlobPattern(pattern: string): string {
  let normalized = pattern.replace(/\\/g, "/");
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  return normalized || "**/*";
}

export function globToRegExp(pattern: string): RegExp {
  const normalized = normalizeGlobPattern(pattern);
  let source = "";
  for (let index = 0; index < normalized.length; index++) {
    const char = normalized[index]!;
    if (char === "*") {
      if (normalized[index + 1] === "*") {
        if (normalized[index + 2] === "/") {
          source += "(?:.*/)?";
          index += 2;
        } else {
          source += ".*";
          index += 1;
        }
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else if ("\\.+^$(){}|[]".includes(char)) {
      source += `\\${char}`;
    } else {
      source += char;
    }
  }
  return new RegExp(`^${source}$`);
}

export interface WalkEntry {
  absolutePath: string;
  relativePath: string;
  matchPath: string;
  type: "file" | "directory";
}

export interface WalkResult {
  entries: WalkEntry[];
  truncated: boolean;
}

export interface WalkOptions {
  includeDirectories?: boolean;
  includeIgnored?: boolean;
  maxEntries?: number;
  maxDirectories?: number;
}

export function walkWorkspace(workspace: Workspace, startPath: string, options: WalkOptions = {}): WalkResult {
  const start = workspace.existingDirectory(startPath);
  const includeDirectories = options.includeDirectories === true;
  const includeIgnored = options.includeIgnored === true;
  const maxEntries = Math.max(1, Math.min(options.maxEntries ?? 20_000, 100_000));
  const maxDirectories = Math.max(1, Math.min(options.maxDirectories ?? 10_000, 100_000));
  const entries: WalkEntry[] = [];
  const stack: Array<{ absolutePath: string; relativeToBase: string }> = [{ absolutePath: start, relativeToBase: "" }];
  let visitedDirectories = 0;
  let truncated = false;

  while (stack.length > 0) {
    if (entries.length >= maxEntries || visitedDirectories >= maxDirectories) {
      truncated = true;
      break;
    }
    const current = stack.pop()!;
    visitedDirectories++;
    let children: fs.Dirent[];
    try {
      children = fs.readdirSync(current.absolutePath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      continue;
    }

    const directoriesToVisit: Array<{ absolutePath: string; relativeToBase: string }> = [];
    for (const child of children) {
      if (!includeIgnored && child.isDirectory() && DEFAULT_SKIP_DIRECTORIES.has(child.name)) continue;
      const absolutePath = path.join(current.absolutePath, child.name);
      if (child.isSymbolicLink()) continue;
      const matchPath = current.relativeToBase ? `${current.relativeToBase}/${child.name}` : child.name;
      const relativePath = workspace.relative(absolutePath);
      if (child.isFile()) {
        entries.push({ absolutePath, relativePath, matchPath, type: "file" });
      } else if (child.isDirectory()) {
        if (includeDirectories) entries.push({ absolutePath, relativePath, matchPath, type: "directory" });
        directoriesToVisit.push({ absolutePath, relativeToBase: matchPath });
      }
      if (entries.length >= maxEntries) {
        truncated = true;
        break;
      }
    }
    for (let index = directoriesToVisit.length - 1; index >= 0; index--) stack.push(directoriesToVisit[index]!);
  }

  return { entries, truncated };
}
