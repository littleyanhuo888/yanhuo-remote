import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { BenchmarkCommandResult, VerificationContext } from "./types";

function truncate(text: string, max = 4000): string {
  const clean = text.trim();
  return clean.length > max ? `${clean.slice(0, max)}\n… [truncated]` : clean;
}

export function commandResultSummary(result: BenchmarkCommandResult): string {
  const sections = [
    `exit=${result.exitCode === null ? "null" : result.exitCode}${result.timedOut ? " timed-out" : ""}`,
  ];
  if (result.spawnError) sections.push(`spawn error: ${result.spawnError}`);
  if (result.stdout.trim()) sections.push(`stdout:\n${truncate(result.stdout, 1800)}`);
  if (result.stderr.trim()) sections.push(`stderr:\n${truncate(result.stderr, 1800)}`);
  return sections.join("\n");
}

export async function runProcessCapture(
  command: string,
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<BenchmarkCommandResult> {
  const started = Date.now();
  const timeoutMs = options.timeoutMs ?? 30_000;
  return await new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let finished = false;
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let forceTimer: NodeJS.Timeout | undefined;
    const finish = (patch: Partial<BenchmarkCommandResult>): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      resolve({
        command,
        args,
        exitCode: null,
        stdout,
        stderr,
        durationMs: Date.now() - started,
        timedOut,
        ...patch,
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
      forceTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
        finish({ exitCode: null });
      }, 2000);
      if (forceTimer.unref) forceTimer.unref();
    }, timeoutMs);
    if (timer.unref) timer.unref();
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", (error) => {
      finish({ exitCode: 1, spawnError: error.message });
    });
    child.once("close", (code) => {
      finish({ exitCode: code });
    });
  });
}

async function runBunInWorkspace(workspace: string, args: string[], timeoutMs = 30_000): Promise<BenchmarkCommandResult> {
  return runProcessCapture(process.execPath, args, { cwd: workspace, timeoutMs });
}

async function runModuleAssertions(
  workspace: string,
  relativeModulePath: string,
  assertionsSource: string,
  timeoutMs = 30_000,
): Promise<BenchmarkCommandResult> {
  const moduleUrl = pathToFileURL(path.join(workspace, relativeModulePath)).href;
  const source = `(async () => {
  const mod = await import(${JSON.stringify(moduleUrl)});
  const assert = (condition, message) => {
    if (!condition) throw new Error(message);
  };
  const nearlyEqual = (actual, expected, epsilon = 1e-9) => Math.abs(actual - expected) <= epsilon;
${assertionsSource}
})().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});`;
  return runBunInWorkspace(workspace, ["-e", source], timeoutMs);
}

function readText(workspace: string, relativePath: string): string | null {
  try {
    const absolute = path.join(workspace, relativePath);
    if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) return null;
    return fs.readFileSync(absolute, "utf8");
  } catch {
    return null;
  }
}

export function createVerificationContext(
  workspace: string,
  diff: VerificationContext["diff"],
): VerificationContext {
  return {
    workspace,
    diff,
    fileExists: (relativePath) => {
      try {
        return fs.statSync(path.join(workspace, relativePath)).isFile();
      } catch {
        return false;
      }
    },
    readText: (relativePath) => readText(workspace, relativePath),
    runBun: (args, timeoutMs) => runBunInWorkspace(workspace, args, timeoutMs),
    runModuleAssertions: (relativeModulePath, assertionsSource, timeoutMs) =>
      runModuleAssertions(workspace, relativeModulePath, assertionsSource, timeoutMs),
  };
}
