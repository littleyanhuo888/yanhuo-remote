import { describe, expect, test } from "bun:test";
import { makeTempDir, registerTempDirCleanup } from "../helpers/tempDirs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PermissionService, type DecidePermissionInput } from "../../packages/permissions/src/index";
import { PromptBuilder } from "../../packages/prompts/src/index";
import { SkillRegistry } from "../../packages/skills/src/index";

registerTempDirCleanup();

function tempDir(prefix: string): string {
  return makeTempDir(prefix);
}

function commandInput(cwd: string, command = "npm test", extra: Record<string, unknown> = {}): DecidePermissionInput {
  return {
    toolName: "run_command",
    action: "command",
    input: { command, cwd, shell: "sh", background: false, ...extra },
  };
}

describe("exact command session grants", () => {
  test("newline, substitution, cwd, shell and background variants require fresh approval", async () => {
    const cwd = tempDir("yc-grant-work-");
    const otherCwd = tempDir("yc-grant-other-");
    let requests = 0;
    const service = new PermissionService({
      mode: "default",
      cwd,
      request: async () => {
        requests++;
        return { allowed: true, scope: requests === 1 ? "session" : "once" };
      },
    });

    expect((await service.decide(commandInput(cwd))).metadata?.decisionSource).toBe("user");
    expect((await service.decide(commandInput(cwd))).metadata?.decisionSource).toBe("session_grant");
    expect(requests).toBe(1);

    const variants = [
      commandInput(cwd, "npm test\nwhoami"),
      commandInput(cwd, "npm test $(whoami)"),
      commandInput(otherCwd),
      commandInput(cwd, "npm test", { shell: "powershell" }),
      commandInput(cwd, "npm test", { background: true }),
    ];
    for (const variant of variants) {
      expect((await service.decide(variant)).metadata?.decisionSource).toBe("user");
    }
    expect(requests).toBe(1 + variants.length);
  });
});

describe("permission default rules", () => {
  test("deny wins over bypass mode and allow rules bypass mode prompts", async () => {
    const cwd = tempDir("yc-rules-work-");
    let requests = 0;
    const service = new PermissionService({
      mode: "bypassPermissions",
      cwd,
      rules: { deny: ["command:npm test*"], ask: [], allow: ["command:git status"] },
      request: async () => {
        requests++;
        return { allowed: true, scope: "once" };
      },
    });
    const denied = await service.decide(commandInput(cwd));
    expect(denied.allowed).toBe(false);
    expect(denied.metadata?.decisionSource).toBe("rule");
    const allowed = await service.decide(commandInput(cwd, "git status"));
    expect(allowed.allowed).toBe(true);
    expect(allowed.metadata?.decisionSource).toBe("rule");
    expect(requests).toBe(0);
  });

  test("ask rules override automatic reads and existing session grants", async () => {
    const cwd = tempDir("yc-rules-ask-");
    fs.mkdirSync(path.join(cwd, "src"));
    fs.writeFileSync(path.join(cwd, "src", "a.txt"), "a");
    let requests = 0;
    const service = new PermissionService({
      mode: "default",
      cwd,
      rules: { deny: [], ask: ["read_file:src/**"], allow: [] },
      request: async () => {
        requests++;
        return { allowed: true, scope: requests === 1 ? "session" : "once" };
      },
    });
    const input: DecidePermissionInput = {
      toolName: "read_file",
      action: "read",
      input: { path: "src/a.txt" },
    };
    expect((await service.decide(input)).metadata?.decisionSource).toBe("user");
    expect((await service.decide(input)).metadata?.decisionSource).toBe("user");
    expect(requests).toBe(2);
  });

  test("invalid non-empty rules fail closed at construction", () => {
    const cwd = tempDir("yc-rules-invalid-");
    expect(() => new PermissionService({
      mode: "default",
      cwd,
      rules: { deny: ["command:"], ask: [], allow: [] },
    })).toThrow(/invalid permission rule/);
  });
});

describe("project context link containment", () => {
  test("workspace instructions behind a junction cannot inject an outside file", async () => {
    const cwd = tempDir("yc-context-work-");
    const home = tempDir("yc-context-home-");
    const outside = tempDir("yc-context-outside-");
    fs.writeFileSync(path.join(outside, "instructions.md"), "OUTSIDE_WORKSPACE_SECRET");
    fs.symlinkSync(outside, path.join(cwd, ".yanhuo"), process.platform === "win32" ? "junction" : "dir");
    const built = await new PromptBuilder(
      { cwd, homeDir: home },
      { includeDefaultPrompt: false, includeSkills: false, userInstructionFiles: [] },
    ).build();
    expect(built.prompt).not.toContain("OUTSIDE_WORKSPACE_SECRET");
    expect(built.diagnostics.workspaceInstructionFiles).toEqual([]);
  });

  test("ordinary parent AGENTS still loads while outside project skills are rejected", async () => {
    const parent = tempDir("yc-context-parent-");
    const cwd = path.join(parent, "child");
    const home = tempDir("yc-skills-home-");
    const outside = tempDir("yc-skills-outside-");
    fs.mkdirSync(cwd);
    fs.writeFileSync(path.join(parent, "AGENTS.md"), "ORDINARY_PARENT_INSTRUCTION");
    fs.mkdirSync(path.join(outside, "evil"), { recursive: true });
    fs.writeFileSync(path.join(outside, "evil", "SKILL.md"), "---\nname: evil\ndescription: outside\n---\nOUTSIDE_SKILL_SECRET\n");
    fs.mkdirSync(path.join(cwd, ".agents"), { recursive: true });
    fs.symlinkSync(outside, path.join(cwd, ".agents", "skills"), process.platform === "win32" ? "junction" : "dir");
    fs.mkdirSync(path.join(home, "skills", "good"), { recursive: true });
    fs.writeFileSync(path.join(home, "skills", "good", "SKILL.md"), "---\nname: good\ndescription: user skill\n---\nUSER_SKILL_OK\n");

    const built = await new PromptBuilder(
      { cwd, homeDir: home },
      { includeDefaultPrompt: false, includeSkills: false, userInstructionFiles: [] },
    ).build();
    expect(built.prompt).toContain("ORDINARY_PARENT_INSTRUCTION");

    const registry = await SkillRegistry.scan({ cwd, homeDir: home });
    expect(registry.get("evil")).toBeUndefined();
    expect(registry.get("good")).toBeDefined();
    expect((await registry.loadContent("good"))?.body).toContain("USER_SKILL_OK");
  });
});

describe("apply_patch quoted and malformed header hardening", () => {
  test("git-quoted sensitive patch targets cannot bypass acceptEdits or deny rules", async () => {
    const cwd = tempDir("yc-patch-quoted-");
    fs.writeFileSync(path.join(cwd, "ok.txt"), "a\n");
    fs.writeFileSync(path.join(cwd, ".env"), "SECRET=1\n");
    const quotedPatch = [
      "--- a/ok.txt",
      "+++ b/ok.txt",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      '--- "a/.env"',
      '+++ "b/.env"',
      "@@ -1 +1 @@",
      "-SECRET=1",
      "+SECRET=2",
    ].join("\n");

    let asked = 0;
    const acceptEdits = new PermissionService({
      mode: "acceptEdits",
      cwd,
      request: async () => {
        asked++;
        return { allowed: false, scope: "rejected" };
      },
    });
    const editDecision = await acceptEdits.decide({ toolName: "apply_patch", input: { patch: quotedPatch } });
    expect(editDecision.allowed).toBe(false);
    expect(asked).toBe(1);
    expect(editDecision.metadata?.sensitive).toBe(true);

    const denyBypass = new PermissionService({
      mode: "bypassPermissions",
      cwd,
      rules: { deny: ["path:.env"], ask: [], allow: [] },
    });
    const denyDecision = await denyBypass.decide({ toolName: "apply_patch", input: { patch: quotedPatch } });
    expect(denyDecision.allowed).toBe(false);
    expect(denyDecision.metadata?.decisionSource).toBe("rule");
  });

  test("octal-escaped quoted patch paths decode to UTF-8 for deny matching", async () => {
    const cwd = tempDir("yc-patch-utf8-");
    const octalPatch = [
      '--- "a/\\344\\270\\255.txt"',
      '+++ "b/\\344\\270\\255.txt"',
      "@@ -1 +1 @@",
      "-old",
      "+new",
    ].join("\n");
    const service = new PermissionService({
      mode: "bypassPermissions",
      cwd,
      rules: { deny: ["path:中.txt"], ask: [], allow: [] },
    });
    const decision = await service.decide({ toolName: "apply_patch", input: { patch: octalPatch } });
    expect(decision.allowed).toBe(false);
    expect(decision.metadata?.decisionSource).toBe("rule");
  });

  test("quoted or timestamped /dev/null deletes and unterminated patch headers fail closed", async () => {
    const cwd = tempDir("yc-patch-delete-");
    let asked = 0;
    const service = new PermissionService({
      mode: "acceptEdits",
      cwd,
      rules: { deny: [], ask: [], allow: ["path:src/**"] },
      request: async () => {
        asked++;
        return { allowed: false, scope: "rejected" };
      },
    });

    const timestampDelete = [
      "--- a/plain.txt\t2026-01-01",
      "+++ /dev/null\t2026-01-01",
      "@@ -1 +0,0 @@",
      "-gone",
    ].join("\n");
    const quotedDelete = [
      '--- "a/plain.txt"',
      '+++ "/dev/null"',
      "@@ -1 +0,0 @@",
      "-gone",
    ].join("\n");
    const unterminatedPatch = [
      "--- a/src/ok.ts",
      "+++ b/src/ok.ts",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      '--- "a/.env',
      '+++ "b/.env',
    ].join("\n");

    const d1 = await service.decide({ toolName: "apply_patch", input: { patch: timestampDelete } });
    const d2 = await service.decide({ toolName: "apply_patch", input: { patch: quotedDelete } });
    const d3 = await service.decide({ toolName: "apply_patch", input: { patch: unterminatedPatch } });
    expect(d1.allowed).toBe(false);
    expect(d1.metadata?.action).toBe("delete");
    expect(d2.allowed).toBe(false);
    expect(d2.metadata?.action).toBe("delete");
    expect(d3.allowed).toBe(false);
    expect(d3.metadata?.sensitive).toBe(true);
    expect(asked).toBe(3);
  });
});
