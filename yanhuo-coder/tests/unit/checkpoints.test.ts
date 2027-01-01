import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  WorkspaceCheckpointManager,
  type CheckpointManifest,
  type CheckpointTurn,
} from "../../packages/checkpoints/src/index";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";

registerTempDirCleanup();

function tempDir(prefix: string): string {
  return makeTempDir(prefix);
}

function fixture(prefix: string, options: { git?: boolean } = {}) {
  const base = tempDir(prefix);
  const home = path.join(base, "home");
  const cwd = path.join(base, "work");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  if (options.git) {
    execFileSync("git", ["init"], { cwd, stdio: ["ignore", "ignore", "ignore"] });
    fs.writeFileSync(path.join(cwd, ".git", "checkpoint-test-must-not-write"), "git metadata", "utf8");
  }
  fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
  fs.writeFileSync(path.join(cwd, "src", "main.txt"), "before\n", "utf8");
  fs.writeFileSync(path.join(cwd, "delete-me.txt"), "delete-before\n", "utf8");
  fs.mkdirSync(path.join(cwd, "node_modules", "dependency"), { recursive: true });
  fs.writeFileSync(path.join(cwd, "node_modules", "dependency", "index.js"), "dependency code", "utf8");
  fs.mkdirSync(path.join(cwd, "dist"), { recursive: true });
  fs.writeFileSync(path.join(cwd, "dist", "bundle.js"), "build output", "utf8");
  return { base, home, cwd };
}

function captureTurn(
  manager: WorkspaceCheckpointManager,
  cwd: string,
  sessionId: string,
  turnId: string,
  mutate: () => void,
): { turn: CheckpointTurn; diff: ReturnType<WorkspaceCheckpointManager["completeTurn"]> } {
  const turn = manager.beginTurn({ id: sessionId, cwd }, turnId);
  mutate();
  return { turn, diff: manager.completeTurn(turn) };
}

function readManifest(turn: CheckpointTurn, phase: "baseline" | "final"): CheckpointManifest {
  return JSON.parse(fs.readFileSync(path.join(turn.checkpointDir, `${phase}-manifest.json`), "utf8")) as CheckpointManifest;
}

function expectGitAndBuildOutputsAbsent(manifest: CheckpointManifest): void {
  const paths = manifest.entries.map((entry) => entry.path);
  expect(paths.some((row) => row === ".git" || row.startsWith(".git/"))).toBe(false);
  expect(paths.some((row) => row === "node_modules" || row.startsWith("node_modules/"))).toBe(false);
  expect(paths.some((row) => row === "dist" || row.startsWith("dist/"))).toBe(false);
}

describe("workspace checkpoints", () => {
  test("creates content-addressed baseline/final checkpoints and a turn diff in a non-git directory", () => {
    const { home, cwd } = fixture("yc-cp-plain-");
    const manager = new WorkspaceCheckpointManager({ homeDir: home });
    const sessionId = "sess-plain";
    const turnId = "turn-plain";
    const { turn, diff } = captureTurn(manager, cwd, sessionId, turnId, () => {
      fs.writeFileSync(path.join(cwd, "src", "main.txt"), "after\n", "utf8");
      fs.writeFileSync(path.join(cwd, "new.txt"), "new file\n", "utf8");
      fs.rmSync(path.join(cwd, "delete-me.txt"));
    });

    expect(diff.modified).toContain("src/main.txt");
    expect(diff.added).toContain("new.txt");
    expect(diff.untracked).toContain("new.txt");
    expect(diff.deleted).toContain("delete-me.txt");
    expect(diff.summary.totalChanges).toBe(3);

    const baseline = readManifest(turn, "baseline");
    const final = readManifest(turn, "final");
    expectGitAndBuildOutputsAbsent(baseline);
    expectGitAndBuildOutputsAbsent(final);
    const baselineMain = baseline.entries.find((entry) => entry.path === "src/main.txt");
    expect(baselineMain?.type).toBe("file");
    expect(baselineMain?.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(baselineMain?.object).toMatch(/^objects\/sha256\/[a-f0-9]{2}\/[a-f0-9]{64}$/);
    expect(fs.existsSync(path.join(turn.checkpointDir, ...baselineMain!.object!.split("/")))).toBe(true);

    const listed = manager.listCheckpoints(sessionId);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.status).toBe("completed");
    expect(listed[0]?.diffSummary?.totalChanges).toBe(3);
    expect(manager.diffCheckpoint(sessionId, turnId).added).toEqual(diff.added);
  });

  test("interrupted checkpoint capture is listed as in_progress and cannot be silently rewound", () => {
    const { home, cwd } = fixture("yc-cp-in-progress-");
    const manager = new WorkspaceCheckpointManager({ homeDir: home });
    manager.beginTurn({ id: "sess-interrupted", cwd }, "turn-interrupted");
    const listed = manager.listCheckpoints("sess-interrupted");
    expect(listed).toHaveLength(1);
    expect(listed[0]?.status).toBe("in_progress");
    expect(() => manager.diffCheckpoint("sess-interrupted", "turn-interrupted")).toThrow(/final manifest/);
    const rewind = manager.rewindToCheckpoint("sess-interrupted", "turn-interrupted");
    expect(rewind.status).toBe("failed");
    expect(String(rewind.error)).toMatch(/final manifest/);
  });

  test.skipIf(process.platform !== "win32")("canonicalizes Windows path casing without relying on 8.3 names for stable workspace hashes", () => {
    const { home, cwd } = fixture("yc-cp-case-");
    const mixed = path.join(cwd, "MiXeDCase");
    fs.mkdirSync(mixed, { recursive: true });
    const manager = new WorkspaceCheckpointManager({ homeDir: home });
    const canonical = manager.beginTurn({ id: "sess-case", cwd: mixed }, "turn-case-canonical");
    const lowered = manager.beginTurn({ id: "sess-case", cwd: mixed.toLowerCase() }, "turn-case-lowered");
    expect(lowered.workspaceRoot).toBe(canonical.workspaceRoot);
    expect(lowered.workspaceHash).toBe(canonical.workspaceHash);
    expect(canonical.workspaceRoot).not.toMatch(/~[1-9]/);
  });

  test("uses the same snapshot format inside a real git worktree without writing git metadata", () => {
    const { home, cwd } = fixture("yc-cp-git-", { git: true });
    const gitDir = path.join(cwd, ".git");
    const gitMarkerBefore = fs.readFileSync(path.join(gitDir, "checkpoint-test-must-not-write"), "utf8");
    const manager = new WorkspaceCheckpointManager({ homeDir: home });
    const sessionId = "sess-git";
    const turnId = "turn-git";
    const { turn, diff } = captureTurn(manager, cwd, sessionId, turnId, () => {
      fs.writeFileSync(path.join(cwd, "src", "main.txt"), "git after\n", "utf8");
    });

    expect(diff.modified).toEqual(["src/main.txt"]);
    expectGitAndBuildOutputsAbsent(readManifest(turn, "baseline"));
    expect(fs.readFileSync(path.join(gitDir, "checkpoint-test-must-not-write"), "utf8")).toBe(gitMarkerBefore);
    expect(fs.existsSync(path.join(gitDir, "objects", "sha256"))).toBe(false);
    expect(manager.listCheckpoints(sessionId)[0]?.workspaceRoot).toBe(turn.workspaceRoot);
  });

  test("dry-run reports the restore plan without mutating files, then rewind restores modified/new/deleted files", () => {
    const { home, cwd } = fixture("yc-cp-rewind-");
    const manager = new WorkspaceCheckpointManager({ homeDir: home });
    const sessionId = "sess-rewind";
    const turnId = "turn-rewind";
    captureTurn(manager, cwd, sessionId, turnId, () => {
      fs.writeFileSync(path.join(cwd, "src", "main.txt"), "turn after\n", "utf8");
      fs.writeFileSync(path.join(cwd, "created.txt"), "created during turn\n", "utf8");
      fs.rmSync(path.join(cwd, "delete-me.txt"));
    });

    const dry = manager.rewindToCheckpoint(sessionId, turnId, { dryRun: true });
    expect(dry.status).toBe("planned");
    expect(dry.ok).toBe(true);
    expect(dry.operations.some((operation) => operation.type === "write_file" && operation.path === "src/main.txt")).toBe(true);
    expect(dry.operations.some((operation) => operation.type === "remove" && operation.path === "created.txt")).toBe(true);
    expect(fs.readFileSync(path.join(cwd, "src", "main.txt"), "utf8")).toBe("turn after\n");
    expect(fs.existsSync(path.join(cwd, "created.txt"))).toBe(true);
    expect(fs.existsSync(path.join(cwd, "delete-me.txt"))).toBe(false);

    const rewound = manager.rewindToCheckpoint(sessionId, turnId, {});
    expect(rewound.status).toBe("restored");
    expect(rewound.ok).toBe(true);
    expect(fs.readFileSync(path.join(cwd, "src", "main.txt"), "utf8")).toBe("before\n");
    expect(fs.existsSync(path.join(cwd, "created.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(cwd, "delete-me.txt"), "utf8")).toBe("delete-before\n");

    const second = manager.rewindToCheckpoint(sessionId, turnId, {});
    expect(second.status).toBe("restored");
    expect(second.conflicts).toEqual([]);
  });

  test("detects exact-content renames best-effort and restores both sides", () => {
    const { home, cwd } = fixture("yc-cp-rename-");
    const manager = new WorkspaceCheckpointManager({ homeDir: home });
    const sessionId = "sess-rename";
    const turnId = "turn-rename";
    const { diff } = captureTurn(manager, cwd, sessionId, turnId, () => {
      fs.renameSync(path.join(cwd, "delete-me.txt"), path.join(cwd, "renamed.txt"));
    });
    expect(diff.renamed).toHaveLength(1);
    expect(diff.renamed[0]).toMatchObject({ from: "delete-me.txt", to: "renamed.txt", similarity: "exact-content" });
    expect(diff.changes.filter((change) => change.path === "delete-me.txt" || change.path === "renamed.txt")).toHaveLength(1);
    expect(diff.summary.totalChanges).toBe(1);
    const rewound = manager.rewindToCheckpoint(sessionId, turnId, {});
    expect(rewound.ok).toBe(true);
    expect(fs.readFileSync(path.join(cwd, "delete-me.txt"), "utf8")).toBe("delete-before\n");
    expect(fs.existsSync(path.join(cwd, "renamed.txt"))).toBe(false);
  });

  test("touch-only mtime changes are turn modifications and rewind restores the prior timestamp", () => {
    const { home, cwd } = fixture("yc-cp-touch-only-");
    const file = path.join(cwd, "src", "main.txt");
    const beforeMtime = fs.statSync(file).mtimeMs;
    const manager = new WorkspaceCheckpointManager({ homeDir: home });
    const { diff } = captureTurn(manager, cwd, "sess-touch", "turn-touch", () => {
      const later = new Date(beforeMtime + 60_000);
      fs.utimesSync(file, later, later);
    });
    expect(diff.modified).toContain("src/main.txt");
    const rewound = manager.rewindToCheckpoint("sess-touch", "turn-touch", {});
    expect(rewound.status).toBe("restored");
    expect(Math.abs(fs.statSync(file).mtimeMs - beforeMtime)).toBeLessThan(10);
  });

  test("restores file mtime best-effort alongside content", () => {
    const { home, cwd } = fixture("yc-cp-mtime-");
    const file = path.join(cwd, "src", "main.txt");
    const beforeMtime = fs.statSync(file).mtimeMs;
    const manager = new WorkspaceCheckpointManager({ homeDir: home });
    captureTurn(manager, cwd, "sess-mtime", "turn-mtime", () => {
      fs.writeFileSync(file, "mtime after\n", "utf8");
      const later = new Date(beforeMtime + 60_000);
      fs.utimesSync(file, later, later);
    });
    const rewound = manager.rewindToCheckpoint("sess-mtime", "turn-mtime", {});
    expect(rewound.status).toBe("restored");
    expect(Math.abs(fs.statSync(file).mtimeMs - beforeMtime)).toBeLessThan(10);
  });

  test("refuses rewind after external modification unless force is explicit", () => {
    const { home, cwd } = fixture("yc-cp-conflict-");
    const manager = new WorkspaceCheckpointManager({ homeDir: home });
    const sessionId = "sess-conflict";
    const turnId = "turn-conflict";
    captureTurn(manager, cwd, sessionId, turnId, () => {
      fs.writeFileSync(path.join(cwd, "src", "main.txt"), "turn after\n", "utf8");
    });
    fs.writeFileSync(path.join(cwd, "src", "main.txt"), "external user edit\n", "utf8");

    const refused = manager.rewindToCheckpoint(sessionId, turnId, {});
    expect(refused.status).toBe("conflict");
    expect(refused.ok).toBe(false);
    expect(refused.conflicts).toHaveLength(1);
    expect(refused.conflicts[0]).toMatchObject({ path: "src/main.txt", reason: "externally_modified" });
    expect(fs.readFileSync(path.join(cwd, "src", "main.txt"), "utf8")).toBe("external user edit\n");

    const forced = manager.rewindToCheckpoint(sessionId, turnId, { force: true });
    expect(forced.status).toBe("restored");
    expect(forced.ok).toBe(true);
    expect(fs.readFileSync(path.join(cwd, "src", "main.txt"), "utf8")).toBe("before\n");
  });

  test("message truncation is not applied when file rewind is blocked by a conflict", () => {
    const { home, cwd } = fixture("yc-cp-truncate-conflict-");
    const manager = new WorkspaceCheckpointManager({ homeDir: home });
    captureTurn(manager, cwd, "sess-truncate-conflict", "turn-truncate-conflict", () => {
      fs.writeFileSync(path.join(cwd, "src", "main.txt"), "turn after\n", "utf8");
    });
    fs.writeFileSync(path.join(cwd, "src", "main.txt"), "external edit\n", "utf8");
    let truncateCalls = 0;
    const result = manager.rewindToCheckpoint("sess-truncate-conflict", "turn-truncate-conflict", {
      truncateMessages: true,
      messageTruncator: () => {
        truncateCalls++;
        return { applied: true, status: "applied" };
      },
    });
    expect(result.status).toBe("conflict");
    expect(result.truncateMessagesStatus).toBe("failed");
    expect(result.warnings.some((warning) => warning.includes("message truncation was not applied"))).toBe(true);
    expect(truncateCalls).toBe(0);
    expect(fs.readFileSync(path.join(cwd, "src", "main.txt"), "utf8")).toBe("external edit\n");
  });

  test("detects unexpected nested additions before recursive rewind deletion and force overrides only explicitly", () => {
    const { home, cwd } = fixture("yc-cp-nested-conflict-");
    const manager = new WorkspaceCheckpointManager({ homeDir: home });
    captureTurn(manager, cwd, "sess-nested", "turn-nested", () => {
      fs.mkdirSync(path.join(cwd, "created-dir"), { recursive: true });
      fs.writeFileSync(path.join(cwd, "created-dir", "turn-file.txt"), "turn file", "utf8");
    });
    fs.writeFileSync(path.join(cwd, "created-dir", "external.txt"), "external nested", "utf8");

    const refused = manager.rewindToCheckpoint("sess-nested", "turn-nested", {});
    expect(refused.status).toBe("conflict");
    expect(refused.conflicts.some((conflict) => conflict.path === "created-dir/external.txt" && conflict.reason === "external_nested_change")).toBe(true);
    expect(fs.readFileSync(path.join(cwd, "created-dir", "external.txt"), "utf8")).toBe("external nested");

    const forced = manager.rewindToCheckpoint("sess-nested", "turn-nested", { force: true });
    expect(forced.status).toBe("restored");
    expect(fs.existsSync(path.join(cwd, "created-dir"))).toBe(false);
  });

  test("records file cap overflow as explicitly unrestorable and fails rewind instead of pretending content is available", () => {
    const { home, cwd } = fixture("yc-cp-cap-");
    const manager = new WorkspaceCheckpointManager({ homeDir: home, maxFileBytes: 8, maxTotalBytes: 128 });
    const sessionId = "sess-cap";
    const turnId = "turn-cap";
    const oversized = path.join(cwd, "large.bin");
    fs.writeFileSync(oversized, "0123456789abcdef", "utf8");
    const { turn } = captureTurn(manager, cwd, sessionId, turnId, () => {
      fs.writeFileSync(oversized, "abcdef0123456789", "utf8");
    });
    const baseline = readManifest(turn, "baseline");
    const row = baseline.entries.find((entry) => entry.path === "large.bin");
    expect(row?.unrestorable).toBe("too_large");
    expect(row?.object).toBeUndefined();

    const result = manager.rewindToCheckpoint(sessionId, turnId, { force: true });
    expect(result.ok).toBe(false);
    expect(result.status).toBe("conflict");
    expect(result.unrestorable.some((entry) => entry.path === "large.bin" && entry.reason === "too_large")).toBe(true);
    expect(fs.readFileSync(oversized, "utf8")).toBe("abcdef0123456789");
  });

  test("an unchanged over-cap file is unrestorable metadata but not a phantom turn modification", () => {
    const { home, cwd } = fixture("yc-cp-large-stable-");
    fs.writeFileSync(path.join(cwd, "large-stable.bin"), "0123456789abcdef", "utf8");
    const manager = new WorkspaceCheckpointManager({ homeDir: home, maxFileBytes: 8, maxTotalBytes: 128 });
    const { turn, diff } = captureTurn(manager, cwd, "sess-large-stable", "turn-large-stable", () => {});
    expect(diff.modified).not.toContain("large-stable.bin");
    expect(diff.summary.totalChanges).toBe(0);
    const row = readManifest(turn, "baseline").entries.find((entry) => entry.path === "large-stable.bin");
    expect(row?.unrestorable).toBe("too_large");
    expect(row?.sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  test.skipIf(process.platform !== "win32")("captures and rewinds workspaces beyond the legacy Windows MAX_PATH without 8.3 names", () => {
    const { home, cwd } = fixture("yc-cp-long-path-");
    let deep = cwd;
    for (let index = 0; index < 15; index++) {
      deep = path.join(deep, "very-long-checkpoint-path-segment");
      fs.mkdirSync(deep);
    }
    expect(deep.length).toBeGreaterThan(260);
    const file = path.join(deep, "deep-file.txt");
    fs.writeFileSync(file, "deep before\n", "utf8");
    const manager = new WorkspaceCheckpointManager({ homeDir: home });
    const relative = `${Array.from({ length: 15 }, () => "very-long-checkpoint-path-segment").join("/")}/deep-file.txt`;
    const { diff } = captureTurn(manager, cwd, "sess-long-path", "turn-long-path", () => {
      fs.writeFileSync(file, "deep after\n", "utf8");
    });
    expect(diff.modified).toContain(relative);
    const rewound = manager.rewindToCheckpoint("sess-long-path", "turn-long-path", {});
    expect(rewound.status).toBe("restored");
    expect(fs.readFileSync(file, "utf8")).toBe("deep before\n");
  });

  test.skipIf(process.platform !== "win32")("restores Windows read-only file content and mode without leaving it writable", () => {
    const { home, cwd } = fixture("yc-cp-readonly-");
    const file = path.join(cwd, "readonly.txt");
    fs.writeFileSync(file, "readonly before\n", "utf8");
    fs.chmodSync(file, 0o444);
    const manager = new WorkspaceCheckpointManager({ homeDir: home });
    const { diff } = captureTurn(manager, cwd, "sess-readonly", "turn-readonly", () => {
      fs.chmodSync(file, 0o666);
      fs.writeFileSync(file, "readonly after\n", "utf8");
      fs.chmodSync(file, 0o444);
    });
    expect(diff.modified).toContain("readonly.txt");
    const rewound = manager.rewindToCheckpoint("sess-readonly", "turn-readonly", {});
    expect(rewound.status).toBe("restored");
    expect(fs.readFileSync(file, "utf8")).toBe("readonly before\n");
    expect(fs.statSync(file).mode & 0o777).toBe(0o444);
    fs.chmodSync(file, 0o666);
  });

  test.skipIf(process.platform === "win32")("restores executable-bit changes as checkpoint modifications", () => {
    const { home, cwd } = fixture("yc-cp-exec-");
    const script = path.join(cwd, "run.sh");
    fs.writeFileSync(script, "#!/bin/sh\necho ok\n", "utf8");
    fs.chmodSync(script, 0o755);
    const manager = new WorkspaceCheckpointManager({ homeDir: home });
    const sessionId = "sess-exec";
    const turnId = "turn-exec";
    const { diff } = captureTurn(manager, cwd, sessionId, turnId, () => {
      fs.chmodSync(script, 0o644);
    });
    expect(diff.modified).toContain("run.sh");
    const rewound = manager.rewindToCheckpoint(sessionId, turnId, {});
    expect(rewound.ok).toBe(true);
    expect(fs.statSync(script).mode & 0o777).toBe(0o755);
  });

  test("records file count cap overflow as explicitly unrestorable metadata", () => {
    const base = tempDir("yc-cp-count-");
    const home = path.join(base, "home");
    const cwd = path.join(base, "work");
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(path.join(cwd, "one.txt"), "one", "utf8");
    fs.writeFileSync(path.join(cwd, "two.txt"), "two", "utf8");
    const manager = new WorkspaceCheckpointManager({ homeDir: home, maxFiles: 1, maxFileBytes: 1024, maxTotalBytes: 4096 });
    const { turn } = captureTurn(manager, cwd, "sess-count", "turn-count", () => {});
    const baseline = readManifest(turn, "baseline");
    expect(baseline.caps.maxFiles).toBe(1);
    expect(baseline.entries.filter((entry) => entry.unrestorable === "file_count_cap_exceeded").length).toBeGreaterThan(0);
    expect(baseline.summary.unrestorable).toBeGreaterThan(0);
  });

  test("does not copy through or delete through workspace symlinks/junctions", () => {
    const { base, home, cwd } = fixture("yc-cp-link-");
    const outside = path.join(base, "outside");
    fs.mkdirSync(outside, { recursive: true });
    const secret = path.join(outside, "secret.txt");
    fs.writeFileSync(secret, "outside-secret", "utf8");
    const manager = new WorkspaceCheckpointManager({ homeDir: home });
    const sessionId = "sess-link";
    const turnId = "turn-link";

    captureTurn(manager, cwd, sessionId, turnId, () => {
      fs.symlinkSync(outside, path.join(cwd, "outside-link"), process.platform === "win32" ? "junction" : "dir");
    });
    const listed = manager.listCheckpoints(sessionId);
    expect(listed).toHaveLength(1);
    const checkpointDir = listed[0]!.checkpointDir;
    const final = JSON.parse(fs.readFileSync(path.join(checkpointDir, "final-manifest.json"), "utf8")) as CheckpointManifest;
    const linkEntry = final.entries.find((entry) => entry.path === "outside-link");
    expect(linkEntry?.type).toBe("symlink");
    if (process.platform === "win32") expect(linkEntry?.symlinkType).toBe("junction");
    expect(linkEntry?.object).toBeUndefined();
    expect(final.entries.some((entry) => entry.path === "outside-link/secret.txt")).toBe(false);

    const rewound = manager.rewindToCheckpoint(sessionId, turnId, {});
    expect(rewound.ok).toBe(true);
    expect(fs.existsSync(path.join(cwd, "outside-link"))).toBe(false);
    expect(fs.readFileSync(secret, "utf8")).toBe("outside-secret");
  });

  test("restores a deleted workspace symlink entry itself without copying target content", () => {
    const { base, home, cwd } = fixture("yc-cp-link-restore-");
    const outside = path.join(base, "outside-restore");
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "secret.txt"), "still outside", "utf8");
    const link = path.join(cwd, "baseline-link");
    fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    const manager = new WorkspaceCheckpointManager({ homeDir: home });
    captureTurn(manager, cwd, "sess-link-restore", "turn-link-restore", () => {
      fs.rmSync(link, { force: true });
    });
    const rewound = manager.rewindToCheckpoint("sess-link-restore", "turn-link-restore", {});
    expect(rewound.ok).toBe(true);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(link)).toBe(outside);
    const objects = fs.existsSync(path.join(home, "checkpoints")) ? JSON.stringify(manager.listCheckpoints("sess-link-restore")) : "";
    expect(objects).not.toContain("still outside");
  });

  test("force never overrides symlink parent escape protection", () => {
    const { base, home, cwd } = fixture("yc-cp-escape-");
    const outside = path.join(base, "outside-escape");
    fs.mkdirSync(outside, { recursive: true });
    const outsideFile = path.join(outside, "main.txt");
    fs.writeFileSync(outsideFile, "outside must survive", "utf8");
    const manager = new WorkspaceCheckpointManager({ homeDir: home });
    const sessionId = "sess-escape";
    const turnId = "turn-escape";
    captureTurn(manager, cwd, sessionId, turnId, () => {
      fs.writeFileSync(path.join(cwd, "src", "main.txt"), "turn after\n", "utf8");
    });

    fs.rmSync(path.join(cwd, "src"), { recursive: true, force: true });
    fs.symlinkSync(outside, path.join(cwd, "src"), process.platform === "win32" ? "junction" : "dir");
    const result = manager.rewindToCheckpoint(sessionId, turnId, { force: true });
    expect(result.ok).toBe(false);
    expect(result.status).toBe("failed");
    expect(String(result.error)).toMatch(/symlink|junction|escapes|outside workspace/i);
    expect(fs.readFileSync(outsideFile, "utf8")).toBe("outside must survive");
  });

  test("missing or corrupt checkpoint objects fail before any filesystem mutation", () => {
    const { home, cwd } = fixture("yc-cp-corrupt-object-");
    const manager = new WorkspaceCheckpointManager({ homeDir: home });
    const { turn } = captureTurn(manager, cwd, "sess-corrupt", "turn-corrupt", () => {
      fs.writeFileSync(path.join(cwd, "src", "main.txt"), "after\n", "utf8");
      fs.writeFileSync(path.join(cwd, "created.txt"), "created\n", "utf8");
    });
    const baseline = readManifest(turn, "baseline");
    const row = baseline.entries.find((entry) => entry.path === "src/main.txt");
    expect(row?.object).toBeTruthy();
    fs.writeFileSync(path.join(turn.checkpointDir, ...row!.object!.split("/")), "corrupted object bytes", "utf8");

    const result = manager.rewindToCheckpoint("sess-corrupt", "turn-corrupt", { force: true });
    expect(result.ok).toBe(false);
    expect(result.status).toBe("failed");
    expect(String(result.error)).toMatch(/checksum mismatch/);
    expect(fs.readFileSync(path.join(cwd, "src", "main.txt"), "utf8")).toBe("after\n");
    expect(fs.readFileSync(path.join(cwd, "created.txt"), "utf8")).toBe("created\n");
  });

  test("rejects malicious manifest path traversal without touching files outside the workspace", () => {
    const { base, home, cwd } = fixture("yc-cp-malicious-");
    const outsideTarget = path.join(base, "evil-outside.txt");
    const manager = new WorkspaceCheckpointManager({ homeDir: home });
    const { turn } = captureTurn(manager, cwd, "sess-malicious", "turn-malicious", () => {
      fs.writeFileSync(path.join(cwd, "src", "main.txt"), "after\n", "utf8");
    });
    const baselineFile = path.join(turn.checkpointDir, "baseline-manifest.json");
    const baseline = readManifest(turn, "baseline");
    const row = baseline.entries.find((entry) => entry.path === "src/main.txt");
    expect(row).toBeTruthy();
    row!.path = "../evil-outside.txt";
    fs.writeFileSync(baselineFile, JSON.stringify(baseline), "utf8");

    const result = manager.rewindToCheckpoint("sess-malicious", "turn-malicious", { force: true });
    expect(result.ok).toBe(false);
    expect(result.conflicts.some((conflict) => conflict.reason === "path_unsafe")).toBe(true);
    expect(fs.existsSync(outsideTarget)).toBe(false);
    expect(fs.readFileSync(path.join(cwd, "src", "main.txt"), "utf8")).toBe("after\n");
  });

  test("rejects a tampered workspaceRoot instead of rewinding an arbitrary directory", () => {
    const { base, home, cwd } = fixture("yc-cp-root-tamper-");
    const arbitrary = path.join(base, "arbitrary-target");
    fs.mkdirSync(arbitrary, { recursive: true });
    fs.writeFileSync(path.join(arbitrary, "main.txt"), "must survive", "utf8");
    const manager = new WorkspaceCheckpointManager({ homeDir: home });
    const { turn } = captureTurn(manager, cwd, "sess-root-tamper", "turn-root-tamper", () => {
      fs.writeFileSync(path.join(cwd, "src", "main.txt"), "after\n", "utf8");
    });
    for (const phase of ["baseline", "final"] as const) {
      const file = path.join(turn.checkpointDir, `${phase}-manifest.json`);
      const manifest = readManifest(turn, phase);
      manifest.workspaceRoot = arbitrary;
      fs.writeFileSync(file, JSON.stringify(manifest), "utf8");
    }
    const result = manager.rewindToCheckpoint("sess-root-tamper", "turn-root-tamper", { force: true });
    expect(result.ok).toBe(false);
    expect(String(result.error)).toMatch(/workspace hash mismatch/);
    expect(fs.readFileSync(path.join(arbitrary, "main.txt"), "utf8")).toBe("must survive");
    expect(fs.readFileSync(path.join(cwd, "src", "main.txt"), "utf8")).toBe("after\n");
  });

  test("a tampered diff cannot widen the rewind affected-path set", () => {
    const { home, cwd } = fixture("yc-cp-diff-tamper-");
    const manager = new WorkspaceCheckpointManager({ homeDir: home });
    const { turn } = captureTurn(manager, cwd, "sess-diff-tamper", "turn-diff-tamper", () => {
      fs.writeFileSync(path.join(cwd, "src", "main.txt"), "after\n", "utf8");
    });
    fs.writeFileSync(path.join(cwd, "user-keep.txt"), "user data", "utf8");
    const diffFile = path.join(turn.checkpointDir, "diff.json");
    const diff = JSON.parse(fs.readFileSync(diffFile, "utf8")) as ReturnType<WorkspaceCheckpointManager["diffCheckpoint"]>;
    diff.added.push("user-keep.txt");
    diff.changes.push({ path: "user-keep.txt", status: "added", type: "file" });
    fs.writeFileSync(diffFile, JSON.stringify(diff), "utf8");
    const result = manager.rewindToCheckpoint("sess-diff-tamper", "turn-diff-tamper", { force: true });
    expect(result.ok).toBe(true);
    expect(fs.readFileSync(path.join(cwd, "user-keep.txt"), "utf8")).toBe("user data");
    expect(fs.readFileSync(path.join(cwd, "src", "main.txt"), "utf8")).toBe("before\n");
  });

  test("skips checkpoint home when it lives inside the workspace", () => {
    const base = tempDir("yc-cp-home-inside-");
    const cwd = path.join(base, "work");
    const home = path.join(cwd, ".yanhuo-coder");
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(cwd, "file.txt"), "content", "utf8");
    const manager = new WorkspaceCheckpointManager({ homeDir: home });
    const sessionId = "sess-home";
    const turnId = "turn-home";
    const { turn } = captureTurn(manager, cwd, sessionId, turnId, () => {
      fs.writeFileSync(path.join(cwd, "file.txt"), "changed", "utf8");
    });
    const baseline = readManifest(turn, "baseline");
    expect(baseline.entries.some((entry) => entry.path === ".yanhuo-coder" || entry.path.startsWith(".yanhuo-coder/"))).toBe(false);
    expect(baseline.entries.some((entry) => entry.path === "file.txt")).toBe(true);
  });
});
