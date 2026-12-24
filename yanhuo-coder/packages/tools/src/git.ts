import { execFile } from "node:child_process";
import path from "node:path";
import { pathWithin, realpathSafe, truncate } from "../../shared/src/index";
import type { Workspace } from "./workspace";

export type GitInspectOperation = "status" | "diff" | "log" | "show" | "blame";

export interface GitInspectResult {
  output: string;
  operation: GitInspectOperation;
  repositoryRoot: string;
}

function runGit(workspace: Workspace, args: string[], signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["--no-pager", "-c", "core.fsmonitor=false", "-C", workspace.root, ...args],
      {
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
        windowsHide: true,
        timeout: 30_000,
        maxBuffer: 1024 * 1024,
        signal,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(truncate((stderr || error.message).trim() || "git command failed", 16 * 1024)));
        } else {
          resolve(stdout);
        }
      },
    );
  });
}

function validRevision(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._/^~@-]{0,200}$/.test(value) && !value.includes("..") && !value.endsWith("/");
}

export async function inspectGit(workspace: Workspace, input: Record<string, unknown>, signal: AbortSignal): Promise<GitInspectResult> {
  const operation = String(input.operation || "status") as GitInspectOperation;
  if (!["status", "diff", "log", "show", "blame"].includes(operation)) {
    throw new Error(`unsupported git operation: ${operation}`);
  }
  const repoRootRaw = (await runGit(workspace, ["rev-parse", "--show-toplevel"], signal)).trim();
  const repositoryRoot = realpathSafe(repoRootRaw) ?? path.resolve(repoRootRaw);
  if (!pathWithin(repositoryRoot, workspace.root)) {
    throw new Error("workspace is not inside the git repository");
  }

  const file = typeof input.path === "string" && input.path.length > 0 ? input.path : "";
  if (operation === "blame" && !file) throw new Error("blame requires a workspace file path");
  const pathspec = file ? ["--", path.relative(workspace.root, workspace.resolve(file)).replace(/\\/g, "/") || "."] : [];

  let args: string[];
  switch (operation) {
    case "status":
      args = ["status", "--short", "--branch", ...pathspec];
      break;
    case "diff": {
      const staged = input.staged === true;
      args = ["diff", "--stat", "--no-ext-diff", "--no-textconv", ...(staged ? ["--cached"] : []), ...pathspec];
      break;
    }
    case "log": {
      const limit = Math.max(1, Math.min(Number(input.limit ?? 30) || 30, 200));
      args = ["log", "--oneline", "--no-patch", "-n", String(limit), ...pathspec];
      break;
    }
    case "show": {
      const revision = typeof input.revision === "string" && input.revision ? input.revision : "HEAD";
      if (!validRevision(revision)) throw new Error(`invalid or unsafe git revision: ${revision}`);
      args = ["show", "--stat", "--no-ext-diff", "--no-textconv", revision, ...pathspec];
      break;
    }
    case "blame":
      args = ["blame", ...pathspec];
      break;
  }

  const output = await runGit(workspace, ["--literal-pathspecs", ...args], signal);
  return {
    output: truncate(output, 48 * 1024),
    operation,
    repositoryRoot,
  };
}
