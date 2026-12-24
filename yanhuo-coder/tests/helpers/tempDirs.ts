import { afterAll } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Test-only temp directory tracker.
 *
 * Directories are only ever created through makeTempDir() and tracked in this
 * process's set. Cleanup removes exactly those directories (never anything
 * discovered by prefix), retrying briefly because Windows can keep SQLite or
 * child-process handles alive for a moment after the test finishes.
 *
 * Call registerTempDirCleanup() once at the top level of every test file that
 * imports this helper: bun binds afterAll hooks registered from an imported
 * module to the file that imported it first, so each file must register its
 * own hook. The afterAll hook runs once after all tests in that file.
 */
const created = new Set<string>();
let exitHookInstalled = false;

function isRetryable(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EBUSY" || code === "EPERM" || code === "ENOTEMPTY" || code === "EACCES";
}

export function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  created.add(dir);
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.on("exit", () => {
      for (const pending of [...created]) {
        try {
          rmSync(pending, { recursive: true, force: true, maxRetries: 2, retryDelay: 25 });
          created.delete(pending);
        } catch {}
      }
    });
  }
  return dir;
}

export async function cleanupTempDirs(): Promise<void> {
  for (const dir of [...created]) {
    for (let attempt = 0; attempt < 12; attempt++) {
      if (!existsSync(dir)) {
        created.delete(dir);
        break;
      }
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 25 });
        created.delete(dir);
        break;
      } catch (error) {
        if (!existsSync(dir)) {
          created.delete(dir);
          break;
        }
        if (!isRetryable(error) || attempt === 11) {
          console.warn(`[tempDirs] failed to remove ${dir}: ${String(error)}`);
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(25 * (attempt + 1), 200)));
      }
    }
  }
}

export function registerTempDirCleanup(): void {
  afterAll(async () => {
    await cleanupTempDirs();
  });
}
