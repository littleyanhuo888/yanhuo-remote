import { afterEach, describe, expect, test } from "bun:test";
import { makeTempDir as makeTrackedTempDir, registerTempDirCleanup } from "../helpers/tempDirs";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { ConfigManager } from "../../packages/config/src/index";
import { AgentRuntime } from "../../packages/runtime/src/index";
import type { YanhuoCoderConfig } from "../../packages/config/src/index";
import { ConsolePrompter } from "../../apps/cli/src/io";
import {
  buildStatusBarState,
  cachedGitBranch,
  formatGitDiffReport,
  handleSlashCommand,
} from "../../apps/cli/src/interactive";
import {
  buildModelCatalog,
  buildModelPickerItems,
  clearWorkspaceFileIndexCache,
  createInteractiveCompleter,
  expandFileReferences,
  extractAtMentions,
  filterPickerItems,
  fuzzyMatchFiles,
  listWorkspaceFiles,
  recordRecentModel,
  renderPickerFrame,
  runInteractivePicker,
  selectModelWithPicker,
  SLASH_COMMANDS,
  type PickerItem,
} from "../../apps/cli/src/picker";
import {
  formatStatusBar,
  stringWidth,
  stripAnsi,
  type TerminalCapabilities,
} from "../../apps/cli/src/render";

registerTempDirCleanup();

function makeTempDir(prefix = "yanhuo-tui-"): string {
  return makeTrackedTempDir(prefix);
}

afterEach(() => {
  clearWorkspaceFileIndexCache();
});

class FakeTTYInput extends PassThrough {
  isTTY = true;
  rawMode = false;
  rawHistory: boolean[] = [];

  setRawMode(flag: boolean): this {
    this.rawMode = flag;
    this.rawHistory.push(flag);
    return this;
  }
}

class FakeTTYOutput extends PassThrough {
  isTTY = true;
  columns: number;
  text = "";

  constructor(columns = 100) {
    super();
    this.columns = columns;
    this.on("data", (chunk: Buffer | string) => {
      this.text += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    });
  }
}

const RICH_CAPS: TerminalCapabilities = {
  isTTY: true,
  color: "truecolor",
  width: 100,
  unicode: true,
};

const DUMB_CAPS: TerminalCapabilities = {
  isTTY: true,
  color: "none",
  width: 80,
  unicode: false,
};

function createTestRuntime(homeDir: string, cwd: string): AgentRuntime {
  const configManager = new ConfigManager({ homeDir });
  configManager.updateConfig((config: YanhuoCoderConfig) => {
    config.providers = [
      {
        id: "alpha",
        name: "Alpha Cloud",
        protocol: "openai-chat",
        baseUrl: "http://127.0.0.1:1/v1",
        apiKey: "",
        enabled: true,
        defaultModel: "alpha-fast",
        models: [
          {
            id: "alpha-fast",
            label: "Alpha Fast",
            contextWindow: 128_000,
            maxOutputTokens: 8192,
            supportsTools: true,
            supportsReasoning: true,
            reasoningVariants: ["off", "low", "medium", "high"],
          },
          {
            id: "alpha-reason",
            label: "Alpha Reasoner",
            contextWindow: 256_000,
            maxOutputTokens: 16384,
            supportsTools: true,
            supportsReasoning: true,
            reasoningVariants: ["low", "medium", "high", "max"],
          },
        ],
      },
      {
        id: "beta",
        name: "Beta Local",
        protocol: "openai-chat",
        baseUrl: "http://127.0.0.1:2/v1",
        apiKey: "",
        enabled: true,
        isLocal: false,
        defaultModel: "beta-coder",
        models: [
          {
            id: "beta-coder",
            label: "Beta Coder",
            contextWindow: 64_000,
            maxOutputTokens: 4096,
            supportsTools: false,
            supportsReasoning: false,
          },
        ],
      },
    ];
    config.active = {
      providerId: "alpha",
      model: "alpha-fast",
      reasoningEffort: "medium",
    };
    return config;
  });

  return new AgentRuntime({
    homeDir,
    cwd,
    permissionRequest: async () => ({ allowed: false, scope: "once", reason: "test-deny" }),
  });
}

function runGit(cwd: string, args: string[]): void {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
}

describe("interactive raw-mode picker and raw-mode restoration", () => {
  const sampleItems: PickerItem<string>[] = [
    { id: "m1", value: "alpha::alpha-fast", label: "alpha-fast", detail: "128k ctx", group: "Alpha", active: true },
    { id: "m2", value: "alpha::alpha-reason", label: "alpha-reason", detail: "256k ctx", group: "Alpha" },
    { id: "m3", value: "beta::beta-coder", label: "beta-coder", detail: "64k ctx", group: "Beta" },
  ];

  test("navigates with up/down escape sequences and confirms with Enter while restoring raw mode", async () => {
    const input = new FakeTTYInput();
    const output = new FakeTTYOutput(100);
    const prompter = new ConsolePrompter(input, output);

    try {
      // Prime readline first so we also prove detachInterface leaks zero keypress listeners.
      const firstPrompt = prompter.questionDetailed("yanhuo> ");
      await Bun.sleep(2);
      expect(input.listenerCount("keypress")).toBe(1);
      input.write("/model\n");
      expect((await firstPrompt).answer).toBe("/model");
      input.rawHistory = [];

      const promise = runInteractivePicker(prompter, {
        title: "选择模型",
        items: sampleItems,
        capabilities: RICH_CAPS,
        escapeTimeoutMs: 15,
      });

      await Bun.sleep(5);
      expect(input.rawMode).toBe(true);
      expect(input.listenerCount("keypress")).toBe(0);

      // Down twice -> m3, Up once -> m2, Enter -> select m2.
      input.write("\x1b[B");
      input.write("\x1b[B");
      input.write("\x1b[A");
      input.write("\r");

      const result = await promise;
      expect(result.cancelled).toBe(false);
      expect(result.reason).toBe("select");
      expect(result.selected?.value).toBe("alpha::alpha-reason");
      expect(input.rawMode).toBe(false);
      expect(input.rawHistory.slice(-2)).toEqual([true, false]);
      expect(output.text).toContain("\x1b[?25h");

      // Normal readline prompt works seamlessly right after raw picker exits
      // with zero leaked duplicate keypress listeners.
      const nextPrompt = prompter.questionDetailed("yanhuo> ");
      await Bun.sleep(2);
      expect(input.listenerCount("keypress")).toBe(1);
      input.write("hello after picker\n");
      const next = await nextPrompt;
      expect(next).toMatchObject({ answer: "hello after picker", cancelled: false, closed: false });
    } finally {
      prompter.close();
    }
  });

  test("Esc cancels cleanly without selecting and restores raw mode", async () => {
    const input = new FakeTTYInput();
    const output = new FakeTTYOutput(100);
    const prompter = new ConsolePrompter(input, output);

    try {
      const promise = runInteractivePicker(prompter, {
        title: "选择模型",
        items: sampleItems,
        capabilities: RICH_CAPS,
        escapeTimeoutMs: 15,
      });

      await Bun.sleep(5);
      input.write("\x1b[B");
      input.write("\x1b");

      const result = await promise;
      expect(result.cancelled).toBe(true);
      expect(result.reason).toBe("escape");
      expect(result.selected).toBeNull();
      expect(input.rawMode).toBe(false);
      expect(input.rawHistory).toEqual([true, false]);
    } finally {
      prompter.close();
    }
  });

  test("Ctrl+C, Ctrl+D, and thrown errors all guarantee setRawMode(false) restoration", async () => {
    // 1. Ctrl+C
    {
      const input = new FakeTTYInput();
      const output = new FakeTTYOutput(100);
      const prompter = new ConsolePrompter(input, output);
      try {
        const promise = runInteractivePicker(prompter, {
          title: "测试 Ctrl+C",
          items: sampleItems,
          capabilities: RICH_CAPS,
          escapeTimeoutMs: 15,
        });
        await Bun.sleep(5);
        expect(input.rawMode).toBe(true);
        input.write("\x03");
        const result = await promise;
        expect(result.cancelled).toBe(true);
        expect(result.reason).toBe("ctrl_c");
        expect(input.rawMode).toBe(false);
      } finally {
        prompter.close();
      }
    }

    // 2. Ctrl+D
    {
      const input = new FakeTTYInput();
      const output = new FakeTTYOutput(100);
      const prompter = new ConsolePrompter(input, output);
      try {
        const promise = runInteractivePicker(prompter, {
          title: "测试 Ctrl+D",
          items: sampleItems,
          capabilities: RICH_CAPS,
          escapeTimeoutMs: 15,
        });
        await Bun.sleep(5);
        input.write("\x04");
        const result = await promise;
        expect(result.cancelled).toBe(true);
        expect(result.reason).toBe("eof");
        expect(input.rawMode).toBe(false);
      } finally {
        prompter.close();
      }
    }

    // 3. Thrown error inside withRawInput
    {
      const input = new FakeTTYInput();
      const output = new FakeTTYOutput(100);
      const prompter = new ConsolePrompter(input, output);
      try {
        await expect(
          prompter.withRawInput(async () => {
            expect(input.rawMode).toBe(true);
            throw new Error("simulated picker crash");
          }),
        ).rejects.toThrow("simulated picker crash");
        expect(input.rawMode).toBe(false);
        expect(input.rawHistory).toEqual([true, false]);
      } finally {
        prompter.close();
      }
    }
  });

  test("live search filtering handles English, Chinese, Backspace, and Ctrl+U", async () => {
    const input = new FakeTTYInput();
    const output = new FakeTTYOutput(100);
    const prompter = new ConsolePrompter(input, output);
    const bilingualItems: PickerItem<string>[] = [
      { id: "c1", value: "/diff", label: "/diff", detail: "查看工作区 Git 变更" },
      { id: "c2", value: "/model", label: "/model", detail: "打开交互式模型选择器" },
      { id: "c3", value: "/memory", label: "/memory", detail: "查看项目与用户记忆" },
    ];

    try {
      const promise = runInteractivePicker(prompter, {
        title: "命令菜单",
        items: bilingualItems,
        capabilities: RICH_CAPS,
        escapeTimeoutMs: 15,
      });

      await Bun.sleep(5);
      input.write("记忆");
      input.write("\x7f\x7f"); // backspace both Chinese chars
      input.write("diff");
      input.write("\x15"); // clear query
      input.write("模型");
      input.write("\r");

      const result = await promise;
      expect(result.cancelled).toBe(false);
      expect(result.selected?.value).toBe("/model");
      expect(input.rawMode).toBe(false);
    } finally {
      prompter.close();
    }
  });

  test("large list viewport scrolls smoothly and respects terminal width", () => {
    const many: PickerItem<string>[] = Array.from({ length: 30 }, (_, index) => ({
      id: `item-${index}`,
      value: `provider::model-${index}`,
      label: `model-${String(index).padStart(2, "0")}-long-name`,
      detail: "128k ctx, tools, effort:low/high",
      group: index < 15 ? "Provider A" : "Provider B",
    }));

    const frameTop = renderPickerFrame({
      title: "选择模型",
      query: "",
      allCount: many.length,
      filtered: many,
      selectedIndex: 0,
      scrollOffset: 0,
      maxVisibleRows: 6,
      capabilities: { isTTY: true, color: "none", width: 52, unicode: true },
    });
    expect(frameTop.lines.some((line) => line.includes("下方还有"))).toBe(true);
    for (const line of frameTop.lines) expect(stringWidth(line)).toBeLessThanOrEqual(52);

    const frameMid = renderPickerFrame({
      title: "选择模型",
      query: "",
      allCount: many.length,
      filtered: many,
      selectedIndex: 20,
      scrollOffset: frameTop.scrollOffset,
      maxVisibleRows: 6,
      capabilities: { isTTY: true, color: "none", width: 52, unicode: true },
    });
    expect(frameMid.lines.some((line) => line.includes("上方还有"))).toBe(true);
    expect(frameMid.lines.some((line) => line.includes("model-20"))).toBe(true);
    for (const line of frameMid.lines) expect(stringWidth(line)).toBeLessThanOrEqual(52);
  });
});

describe("interactive /model picker and non-TTY/dumb fallback", () => {
  test("buildModelCatalog merges configured and discovered models and groups with recent first", () => {
    const home = makeTempDir("yanhuo-home-");
    const cwd = makeTempDir("yanhuo-cwd-");
    const runtime = createTestRuntime(home, cwd);
    try {
      const catalog = buildModelCatalog(
        runtime.modelOptions(),
        [
          {
            providerId: "beta",
            models: [
              { id: "beta-discovered", label: "Beta Discovered", contextWindow: 32_000, supportsTools: true },
            ],
          },
        ],
        runtime.providers(),
      );
      expect(catalog.map((item) => item.qualified)).toContain("beta::beta-discovered");

      const items = buildModelPickerItems(catalog, "alpha::alpha-fast", ["beta::beta-coder"]);
      expect(items[0]?.group).toBe("最近使用");
      expect(items[0]?.value).toBe("beta::beta-coder");
      // Current provider (alpha) should appear before beta.
      const providerGroups = [...new Set(items.filter((i) => i.group !== "最近使用").map((i) => i.group))];
      expect(providerGroups[0]).toContain("alpha");
      expect(providerGroups[1]).toContain("beta");

      // Filtering deduplicates recent + provider entries so no duplicate model appears.
      const filtered = filterPickerItems(items, "beta-coder");
      expect(filtered.filter((item) => item.value === "beta::beta-coder")).toHaveLength(1);
      expect(filtered[0]?.value).toBe("beta::beta-coder");
    } finally {
      runtime.core.close();
    }
  });

  test("TTY /model selects via arrow keys + Enter, persists recent model, and Esc preserves current model", async () => {
    const home = makeTempDir("yanhuo-home-");
    const cwd = makeTempDir("yanhuo-cwd-");
    const runtime = createTestRuntime(home, cwd);
    const input = new FakeTTYInput();
    const output = new FakeTTYOutput(100);
    const prompter = new ConsolePrompter(input, output);
    const session = runtime.createSession({ cwd, model: "alpha::alpha-fast" });
    const recent: string[] = [];
    const printed: string[] = [];

    try {
      // 1. Esc cancels without changing model.
      const escPromise = handleSlashCommand("/model", session, runtime, cwd, prompter, {
        print: (line = "") => printed.push(line),
        recentModels: recent,
        capabilities: RICH_CAPS,
        env: { TERM: "xterm-256color" },
      });
      await Bun.sleep(10);
      input.write("\x1b[B");
      input.write("\x1b");
      const afterEsc = await escPromise;
      expect(afterEsc.session.model).toBe("alpha::alpha-fast");
      expect(printed.join("\n")).toContain("Kept current model: alpha::alpha-fast");
      expect(input.rawMode).toBe(false);

      // 2. Search + Enter switches to beta::beta-coder and records recent model.
      const pickPromise = handleSlashCommand("/model", afterEsc.session, runtime, cwd, prompter, {
        print: (line = "") => printed.push(line),
        recentModels: recent,
        capabilities: RICH_CAPS,
        env: { TERM: "xterm-256color" },
      });
      await Bun.sleep(10);
      input.write("beta");
      input.write("\r");
      const afterPick = await pickPromise;
      expect(afterPick.session.model).toBe("beta::beta-coder");
      expect(recent[0]).toBe("beta::beta-coder");
      expect(input.rawMode).toBe(false);
    } finally {
      prompter.close();
      runtime.core.close();
    }
  });

  test("TERM=dumb and non-TTY /model fall back gracefully to numbered/search text selection", async () => {
    const home = makeTempDir("yanhuo-home-");
    const cwd = makeTempDir("yanhuo-cwd-");
    const runtime = createTestRuntime(home, cwd);
    const session = runtime.createSession({ cwd, model: "alpha::alpha-fast" });

    // TERM=dumb TTY fallback: numeric selection works without raw mode!
    const input = new FakeTTYInput();
    const output = new FakeTTYOutput(80);
    const prompter = new ConsolePrompter(input, output);
    const lines: string[] = [];
    try {
      const promise = selectModelWithPicker(runtime, session, prompter, {
        capabilities: DUMB_CAPS,
        env: { TERM: "dumb" },
        print: (line) => lines.push(line),
      });
      await Bun.sleep(10);
      // Should use numbered text prompt fallback rather than raw ANSI picker frame.
      expect(output.text).not.toContain("\x1b[?25l");
      input.write("2\n");
      const chosen = await promise;
      expect(chosen).toBe("alpha::alpha-reason");
      expect(lines.join("\n")).toContain("Select model — current: alpha::alpha-fast");
      expect(lines.join("\n")).toContain("128k ctx");
    } finally {
      prompter.close();
    }

    // Non-TTY piped fallback: prints list and returns null without hanging.
    const pipeIn = new PassThrough();
    const pipeOut = new PassThrough();
    const pipePrompter = new ConsolePrompter(pipeIn, pipeOut);
    const pipeLines: string[] = [];
    try {
      const chosen = await selectModelWithPicker(runtime, session, pipePrompter, {
        capabilities: { isTTY: false, color: "none", width: 80, unicode: false },
        env: { TERM: "xterm-256color" },
        print: (line) => pipeLines.push(line),
      });
      expect(chosen).toBeNull();
      expect(pipeLines.join("\n")).toContain("alpha::alpha-fast");
    } finally {
      pipePrompter.close();
      runtime.core.close();
    }
  });

  test("recordRecentModel persists ui.recentModels and deduplicates", () => {
    const home = makeTempDir("yanhuo-home-");
    const configManager = new ConfigManager({ homeDir: home });
    const list: string[] = [];
    recordRecentModel(configManager, "alpha::alpha-fast", list);
    recordRecentModel(configManager, "beta::beta-coder", list);
    recordRecentModel(configManager, "alpha::alpha-fast", list);
    expect(list).toEqual(["alpha::alpha-fast", "beta::beta-coder"]);
    const stored = (configManager.loadConfig().ui as Record<string, unknown>).recentModels;
    expect(stored).toEqual(["alpha::alpha-fast", "beta::beta-coder"]);
  });
});

describe("slash commands, interactive / menu, and /diff", () => {
  const REQUIRED_COMMANDS = [
    "help", "model", "models", "provider", "effort", "permissions",
    "status", "context", "compact", "usage", "clear", "sessions",
    "resume", "fork", "memory", "skills", "mcp", "agents", "tasks",
    "diff", "init", "doctor", "exit",
  ];

  test("SLASH_COMMANDS exposes all 23 required commands with Chinese descriptions", () => {
    const names = new Set(SLASH_COMMANDS.map((spec) => spec.name));
    for (const required of REQUIRED_COMMANDS) {
      expect(names.has(required)).toBe(true);
    }
    for (const spec of SLASH_COMMANDS) {
      expect(/[\u4e00-\u9fff]/.test(spec.description)).toBe(true);
    }
  });

  test("all 23 slash commands execute cleanly and / opens interactive menu in TTY", async () => {
    const home = makeTempDir("yanhuo-home-");
    const cwd = makeTempDir("yanhuo-cwd-");
    const runtime = createTestRuntime(home, cwd);
    const input = new FakeTTYInput();
    const output = new FakeTTYOutput(100);
    const prompter = new ConsolePrompter(input, output);
    let session = runtime.createSession({ cwd, model: "alpha::alpha-fast" });
    const recent: string[] = [];

    const runSlash = async (cmd: string, env: NodeJS.ProcessEnv = { TERM: "dumb" }) => {
      const lines: string[] = [];
      const res = await handleSlashCommand(cmd, session, runtime, cwd, prompter, {
        print: (line = "") => lines.push(line),
        recentModels: recent,
        capabilities: env.TERM === "dumb" ? DUMB_CAPS : RICH_CAPS,
        env,
      });
      session = res.session;
      return { text: lines.join("\n"), exit: res.exit };
    };

    try {
      // Bare `/` in dumb mode prints compact command menu.
      const menuDumb = await runSlash("/", { TERM: "dumb" });
      expect(menuDumb.text).toContain("/diff");
      expect(menuDumb.text).toContain("/model");

      // Bare `/` in TTY mode opens interactive menu and executes chosen command.
      const ttyLines: string[] = [];
      const menuPromise = handleSlashCommand("/", session, runtime, cwd, prompter, {
        print: (line = "") => ttyLines.push(line),
        recentModels: recent,
        capabilities: RICH_CAPS,
        env: { TERM: "xterm-256color" },
      });
      await Bun.sleep(10);
      input.write("status");
      input.write("\r");
      const menuRes = await menuPromise;
      expect(menuRes.exit).toBe(false);
      expect(ttyLines.join("\n")).toContain("state: idle");
      expect(input.rawMode).toBe(false);

      expect((await runSlash("/help")).text).toContain("/diff");
      expect((await runSlash("/models")).text).toContain("alpha::alpha-fast");
      expect((await runSlash("/model alpha::alpha-reason")).text).toContain("Model changed to alpha::alpha-reason");
      expect((await runSlash("/provider")).text).toContain("alpha");
      expect((await runSlash("/provider beta")).text).toContain("Provider changed to beta");
      expect((await runSlash("/provider alpha")).text).toContain("Provider changed to alpha");
      expect((await runSlash("/effort high")).text).toContain("Reasoning effort changed to high");
      expect((await runSlash("/permissions acceptEdits")).text).toContain("Permission mode changed to acceptEdits");
      expect((await runSlash("/status")).text).toContain("permission mode: acceptEdits");
      expect((await runSlash("/context")).text).toContain("Context estimate:");
      expect((await runSlash("/compact")).text).toContain("Compacting conversation context");
      expect((await runSlash("/usage")).text).toContain("Usage:");
      expect((await runSlash("/sessions")).text).toContain(session.id);

      const originalId = session.id;
      expect((await runSlash("/fork")).text).toContain("Forked session");
      expect(session.id).not.toBe(originalId);
      expect((await runSlash(`/resume ${originalId.slice(0, 8)}`)).text).toContain(`Resumed session ${originalId}`);
      expect((await runSlash("/clear")).text).toContain("Started new session");
      expect((await runSlash("/memory")).text).toContain("Editable memory file:");
      expect((await runSlash("/skills")).text).toContain("No skills discovered");
      expect((await runSlash("/mcp")).text).toContain("No MCP servers");
      expect((await runSlash("/agents")).text).toContain("model");
      expect((await runSlash("/tasks")).text).toContain("No background commands");
      expect((await runSlash("/diff")).text).toContain("不是 Git 仓库");
      expect((await runSlash("/init")).text).toContain("Created");
      expect(fs.existsSync(path.join(cwd, "AGENTS.md"))).toBe(true);
      expect((await runSlash("/doctor")).text).toContain("providers configured:");
      expect((await runSlash("/exit")).exit).toBe(true);
    } finally {
      prompter.close();
      runtime.core.close();
    }
  });

  const createDiffRepo = () => {
    const repo = makeTempDir("yanhuo-git-");
    runGit(repo, ["init", "-q"]);
    runGit(repo, ["config", "user.name", "Test"]);
    runGit(repo, ["config", "user.email", "test@example.com"]);
    fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 1;\n", "utf8");
    runGit(repo, ["add", "app.ts"]);
    runGit(repo, ["commit", "-q", "-m", "init"]);
    return repo;
  };

  test("/diff rejects a non-git directory and reports a clean worktree", () => {
    const nonGit = makeTempDir("yanhuo-nongit-");
    expect(formatGitDiffReport(nonGit, "", DUMB_CAPS)).toContain("不是 Git 仓库");

    // Clean repo
    expect(formatGitDiffReport(createDiffRepo(), "", DUMB_CAPS)).toContain("工作区干净");
  });

  test("/diff renders tracked and untracked Chinese files in rich and plain modes", () => {
    const repo = createDiffRepo();

    // Modify tracked file + add untracked Chinese file
    fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 2;\nexport const ok = true;\n", "utf8");
    fs.writeFileSync(path.join(repo, "发布 说明.txt"), "待提交内容\n", "utf8");

    const richReport = formatGitDiffReport(repo, "", RICH_CAPS);
    expect(richReport).toContain("\x1b[");
    const plain = stripAnsi(richReport);
    expect(plain).toContain("+2");
    expect(plain).toContain("-1");
    expect(plain).toContain("app.ts");
    expect(plain).toContain("未跟踪文件");
    expect(plain).toContain("发布 说明.txt");

    // Plain/dumb mode emits no ANSI escapes
    const dumbReport = formatGitDiffReport(repo, "", DUMB_CAPS);
    expect(dumbReport).not.toContain("\x1b[");
    expect(dumbReport).toContain("app.ts");
  });

  test("/diff truncates huge diffs", () => {
    const repo = createDiffRepo();

    // Huge diff truncation cap
    const bigLines = Array.from({ length: 240 }, (_, i) => `export const line_${i} = ${i};`).join("\n") + "\n";
    fs.writeFileSync(path.join(repo, "app.ts"), bigLines, "utf8");
    const truncated = stripAnsi(formatGitDiffReport(repo, "", DUMB_CAPS, 30));
    expect(truncated).toContain("已省略剩余");
  });
});

describe("@ file completion, .gitignore filtering, and safe reference expansion", () => {
  test("listWorkspaceFiles and completer support Chinese, spaces, .gitignore, and exclude ignored/sensitive dirs", () => {
    const cwd = makeTempDir("yanhuo-files-");
    fs.writeFileSync(path.join(cwd, ".gitignore"), "*.log\nignored_dir/\n!important.log\n", "utf8");
    fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
    fs.mkdirSync(path.join(cwd, "数据 文件"), { recursive: true });
    fs.mkdirSync(path.join(cwd, "node_modules", "pkg"), { recursive: true });
    fs.mkdirSync(path.join(cwd, "dist"), { recursive: true });
    fs.mkdirSync(path.join(cwd, ".venv-pty", "Scripts"), { recursive: true });
    fs.mkdirSync(path.join(cwd, "ignored_dir"), { recursive: true });

    fs.writeFileSync(path.join(cwd, "src", "main.ts"), "console.log(1);\n", "utf8");
    fs.writeFileSync(path.join(cwd, "数据 文件", "发布 说明.txt"), "中文内容\n", "utf8");
    fs.writeFileSync(path.join(cwd, "debug.log"), "ignored\n", "utf8");
    fs.writeFileSync(path.join(cwd, "important.log"), "kept\n", "utf8");
    fs.writeFileSync(path.join(cwd, "ignored_dir", "secret.txt"), "ignored\n", "utf8");
    fs.writeFileSync(path.join(cwd, "node_modules", "pkg", "index.js"), "x\n", "utf8");
    fs.writeFileSync(path.join(cwd, "dist", "bundle.js"), "x\n", "utf8");
    fs.writeFileSync(path.join(cwd, ".venv-pty", "Scripts", "python.exe"), "x\n", "utf8");
    fs.writeFileSync(path.join(cwd, ".env"), "API_KEY=TOP_SECRET\n", "utf8");
    fs.writeFileSync(path.join(cwd, "server.pem"), "PRIVATE\n", "utf8");

    const entries = listWorkspaceFiles(cwd, { noCache: true });
    const paths = entries.map((e) => e.relativePath);
    expect(paths).toContain("src/main.ts");
    expect(paths).toContain("数据 文件/发布 说明.txt");
    expect(paths).toContain("important.log");
    expect(paths).not.toContain("debug.log");
    expect(paths).not.toContain("ignored_dir/secret.txt");
    expect(paths).not.toContain("node_modules/pkg/index.js");
    expect(paths).not.toContain("dist/bundle.js");
    expect(paths).not.toContain(".venv-pty/Scripts/python.exe");
    expect(paths).not.toContain(".env");
    expect(paths).not.toContain("server.pem");

    // Fuzzy search matches Chinese & spaces
    const fuzzy = fuzzyMatchFiles(entries, "发布");
    expect(fuzzy[0]?.relativePath).toBe("数据 文件/发布 说明.txt");

    // Completer wraps spaced Chinese paths in @"..." and completes slash commands
    const completer = createInteractiveCompleter(cwd);
    const [slashHits] = completer("/di");
    expect(slashHits).toContain("/diff");

    const [atHits] = completer('请查看 @"数据');
    expect(atHits).toContain('@"数据 文件/发布 说明.txt"');

    const [plainAtHits] = completer("查看 @smn");
    expect(plainAtHits).toContain("@src/main.ts");
  });

  test("expandFileReferences supports quoted Chinese/spaces, escaped spaces, and ignores email addresses", () => {
    const cwd = makeTempDir("yanhuo-expand-");
    fs.mkdirSync(path.join(cwd, "数据 文件"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "数据 文件", "发布 说明.txt"), "版本 0.2.0 清单\n", "utf8");
    fs.writeFileSync(path.join(cwd, "notes.md"), "hello world\n", "utf8");

    const mentions = extractAtMentions('联系 dev@example.com 并检查 @"数据 文件/发布 说明.txt" 和 @./notes.md，谢谢');
    expect(mentions.map((m) => m.target)).toEqual(["数据 文件/发布 说明.txt", "./notes.md"]);

    const res = expandFileReferences('联系 dev@example.com 并检查 @"数据 文件/发布 说明.txt" 和 @./notes.md，谢谢', cwd);
    expect(res.attached.map((a) => a.relativePath)).toEqual(["数据 文件/发布 说明.txt", "notes.md"]);
    expect(res.prompt).toContain("版本 0.2.0 清单");
    expect(res.prompt).toContain("hello world");
    expect(res.warnings).toHaveLength(0);

    // Escaped spaces form: @数据\ 文件/发布\ 说明.txt
    const escapedRes = expandFileReferences("阅读 @数据\\ 文件/发布\\ 说明.txt", cwd);
    expect(escapedRes.attached).toHaveLength(1);
    expect(escapedRes.attached[0]?.relativePath).toBe("数据 文件/发布 说明.txt");
    expect(escapedRes.prompt).toContain("版本 0.2.0 清单");
  });

  test("expandFileReferences strictly blocks sensitive files, outside-workspace paths, outside symlinks, binary, and oversized files", () => {
    const cwd = makeTempDir("yanhuo-safe-");
    const outside = makeTempDir("yanhuo-outside-");

    fs.writeFileSync(path.join(cwd, ".env"), "SECRET_TOKEN=NEVER_READ_ENV\n", "utf8");
    fs.writeFileSync(path.join(cwd, "tls.pem"), "NEVER_READ_PEM\n", "utf8");
    fs.writeFileSync(path.join(cwd, "signing.key"), "NEVER_READ_KEY\n", "utf8");
    fs.writeFileSync(path.join(cwd, "credentials.json"), '{"password":"NEVER_READ_CRED"}\n', "utf8");
    fs.mkdirSync(path.join(cwd, ".ssh"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".ssh", "id_rsa"), "NEVER_READ_SSH\n", "utf8");
    fs.writeFileSync(path.join(outside, "escape.txt"), "NEVER_READ_OUTSIDE\n", "utf8");

    // Binary file with NUL bytes
    fs.writeFileSync(path.join(cwd, "image.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
    // Oversized text file
    fs.writeFileSync(path.join(cwd, "huge.txt"), "A".repeat(4000), "utf8");

    // Attempt symlink pointing outside workspace (skip symlink sub-assertion only if OS forbids symlinks)
    let symlinkCreated = false;
    const symlinkPath = path.join(cwd, "escape-link.txt");
    try {
      fs.symlinkSync(path.join(outside, "escape.txt"), symlinkPath);
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }

    const prompt = [
      "check @.env @tls.pem @signing.key @credentials.json @.ssh/id_rsa",
      `@${path.relative(cwd, path.join(outside, "escape.txt"))}`,
      symlinkCreated ? "@escape-link.txt" : "",
      "@image.bin @huge.txt",
    ].filter(Boolean).join(" ");

    const res = expandFileReferences(prompt, cwd, { maxFileBytes: 1024, maxTotalBytes: 2048 });
    expect(res.prompt).not.toContain("NEVER_READ_ENV");
    expect(res.prompt).not.toContain("NEVER_READ_PEM");
    expect(res.prompt).not.toContain("NEVER_READ_KEY");
    expect(res.prompt).not.toContain("NEVER_READ_CRED");
    expect(res.prompt).not.toContain("NEVER_READ_SSH");
    expect(res.prompt).not.toContain("NEVER_READ_OUTSIDE");

    const reasons = new Set(res.skipped.map((s) => s.reason));
    expect(reasons.has("sensitive")).toBe(true);
    expect(reasons.has("outside_workspace")).toBe(true);
    expect(reasons.has("binary")).toBe(true);
    if (symlinkCreated) expect(reasons.has("symlink_outside")).toBe(true);

    // huge.txt is truncated cleanly to 1024 bytes with a warning
    expect(res.attached).toHaveLength(1);
    expect(res.attached[0]?.relativePath).toBe("huge.txt");
    expect(res.attached[0]?.truncated).toBe(true);
    expect(res.attached[0]?.bytesAttached).toBe(1024);
    expect(res.warnings.some((w) => w.includes("文件过大") && w.includes("huge.txt"))).toBe(true);
  });
});

describe("adaptive status bar and cached git branch", () => {
  test("buildStatusBarState + formatStatusBar adapts cleanly across wide and narrow terminals without wrapping", () => {
    const home = makeTempDir("yanhuo-sb-home-");
    const repo = makeTempDir("yanhuo-sb-repo-");
    runGit(repo, ["init", "-q"]);
    runGit(repo, ["config", "user.name", "Test"]);
    runGit(repo, ["config", "user.email", "test@example.com"]);
    fs.writeFileSync(path.join(repo, "README.md"), "hi\n", "utf8");
    runGit(repo, ["add", "README.md"]);
    runGit(repo, ["commit", "-q", "-m", "init"]);

    const runtime = createTestRuntime(home, repo);
    try {
      const session = runtime.createSession({ cwd: repo, model: "alpha::alpha-fast", effort: "high", mode: "acceptEdits" });
      const branch = cachedGitBranch(repo, true);
      expect(branch.length).toBeGreaterThan(0);
      expect(branch).not.toBe("—");

      const state = buildStatusBarState(session, runtime, 4200);
      const wide = formatStatusBar(state, { isTTY: true, color: "truecolor", width: 130, unicode: true });
      const widePlain = stripAnsi(wide);
      expect(widePlain).not.toContain("\n");
      expect(stringWidth(widePlain)).toBeLessThanOrEqual(130);
      expect(widePlain).toContain("alpha::alpha-fast");
      expect(widePlain).toContain("high");
      expect(widePlain).toContain("acceptEdits");
      expect(widePlain).toContain(path.basename(repo));
      expect(widePlain).toContain(branch);
      expect(widePlain).toContain("turn 4.2k");

      // Narrow terminal drops lower-priority segments instead of wrapping
      const narrow = formatStatusBar(state, { isTTY: true, color: "none", width: 34, unicode: false });
      expect(narrow).not.toContain("\n");
      expect(stringWidth(narrow)).toBeLessThanOrEqual(34);
    } finally {
      runtime.core.close();
    }
  });
});
