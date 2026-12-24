import fs from "node:fs";
import path from "node:path";
import { pathWithin, realpathSafe } from "../../shared/src/index";

export interface ResolvedWorkspacePath {
  absolutePath: string;
  relativePath: string;
  existed: boolean;
  nearestExistingAncestor: string;
}

function hasNullByte(value: string): boolean {
  return value.includes("\0");
}

function lexicalExists(value: string): boolean {
  try {
    fs.lstatSync(value);
    return true;
  } catch {
    return false;
  }
}

function nearestExisting(value: string): { ancestor: string; missing: string[] } {
  let cursor = value;
  const missing: string[] = [];
  while (!lexicalExists(cursor)) {
    missing.push(path.basename(cursor));
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return { ancestor: cursor, missing: missing.reverse() };
}

export class Workspace {
  readonly root: string;

  constructor(cwd: string) {
    if (typeof cwd !== "string" || cwd.length === 0) throw new Error("workspace cwd is required");
    if (hasNullByte(cwd)) throw new Error("workspace cwd contains a null byte");
    const resolved = path.resolve(cwd);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved);
    } catch {
      throw new Error(`working directory does not exist: ${cwd}`);
    }
    if (!stat.isDirectory()) throw new Error(`working directory is not a directory: ${cwd}`);
    const real = realpathSafe(resolved);
    if (!real) throw new Error(`could not resolve working directory realpath: ${cwd}`);
    this.root = real;
  }

  resolve(inputPath: string): string {
    return this.resolveDetailed(inputPath).absolutePath;
  }

  resolveDetailed(inputPath: string): ResolvedWorkspacePath {
    if (typeof inputPath !== "string" || inputPath.length === 0) throw new Error("path is required");
    if (hasNullByte(inputPath)) throw new Error("path contains a null byte");
    const absolute = path.resolve(this.root, inputPath);
    const { ancestor, missing } = nearestExisting(absolute);
    const realAncestor = realpathSafe(ancestor);
    if (!realAncestor) {
      throw new Error(`path uses an unresolvable or dangling symlink: ${inputPath}`);
    }
    if (!pathWithin(this.root, realAncestor)) {
      throw new Error(`path escapes workspace: ${inputPath}`);
    }
    const rebuilt = missing.length > 0 ? path.join(realAncestor, ...missing) : realAncestor;
    if (!pathWithin(this.root, rebuilt)) {
      throw new Error(`path escapes workspace: ${inputPath}`);
    }
    return {
      absolutePath: rebuilt,
      relativePath: this.relative(rebuilt),
      existed: lexicalExists(absolute),
      nearestExistingAncestor: realAncestor,
    };
  }

  relative(absolutePath: string): string {
    const rel = path.relative(this.root, absolutePath);
    return rel === "" ? "." : rel.replace(/\\/g, "/");
  }

  isWithin(absolutePath: string): boolean {
    return pathWithin(this.root, absolutePath);
  }

  existingDirectory(inputPath = "."): string {
    const absolute = this.resolve(inputPath);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(absolute);
    } catch {
      throw new Error(`directory does not exist: ${inputPath}`);
    }
    if (!stat.isDirectory()) throw new Error(`not a directory: ${inputPath}`);
    return absolute;
  }

  existingFile(inputPath: string): string {
    const absolute = this.resolve(inputPath);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(absolute);
    } catch {
      throw new Error(`file does not exist: ${inputPath}`);
    }
    if (!stat.isFile()) throw new Error(`not a file: ${inputPath}`);
    return absolute;
  }
}
