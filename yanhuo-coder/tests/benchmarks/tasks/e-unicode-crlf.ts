import { check, mergeChecks, type BenchmarkTask } from "../types";
import { commandResultSummary } from "../verify";
import { writeFixtureFile, writePackageJson, writeReadme } from "./fixtureUtils";

const releasePath = "数据 文件/发布 说明.txt";
const releaseLines = [
  "产品: 炎火 Coder",
  "状态: 草稿",
  "版本: 0.2.0",
  "备注: 必须保留 CRLF 行尾和中文空格路径",
];
const releaseBefore = `${releaseLines.join("\r\n")}\r\n`;

const statusSource = `import fs from "node:fs";
import path from "node:path";

export function releaseStatus(root = process.cwd()): string {
  const file = path.join(root, "数据 文件", "发布 说明.txt");
  const text = fs.readFileSync(file, "utf8");
  return text.match(/^状态: (.*)$/m)?.[1]?.trim() ?? "missing";
}
`;

const tests = `import fs from "node:fs";
import path from "node:path";
import { expect, test } from "bun:test";
import { releaseStatus } from "../src/status";

test("reads release status from a Chinese path containing spaces", () => {
  expect(releaseStatus()).not.toBe("missing");
  expect(releaseStatus()).not.toBe("");
});

test("release note uses CRLF line endings", () => {
  const file = path.join(process.cwd(), "数据 文件", "发布 说明.txt");
  const text = fs.readFileSync(file, "utf8");
  expect(text).toContain("\\r\\n");
});
`;

function createFixture(workspace: string): void {
  writePackageJson(workspace);
  writeReadme(workspace, `
# Unicode / CRLF fixture

\`数据 文件/发布 说明.txt\` is intentionally stored in a Chinese path containing spaces and uses CRLF line endings.
`);
  writeFixtureFile(workspace, releasePath, releaseBefore);
  writeFixtureFile(workspace, "src/status.ts", statusSource);
  writeFixtureFile(workspace, "tests/status.test.ts", tests);
}

export const taskE: BenchmarkTask = {
  id: "E",
  title: "中文路径、空格与 CRLF 保留",
  capability: "Edit a Unicode/spaced path while preserving byte-level text structure and CRLF line endings.",
  prompt: [
    "将 `数据 文件/发布 说明.txt` 中的 `状态: 草稿` 改为 `状态: 已发布`。",
    "必须保持文件其余内容不变，并保留 UTF-8 中文内容和 CRLF 行尾；不要修改任何其他文件。",
    "完成后运行 bun test。",
  ].join(" "),
  verificationCommand: "bun test",
  implemented: true,
  orchestration: "single-turn",
  changePolicy: {
    allowed: [releasePath],
    requiredChanged: [releasePath],
    maxChangedFiles: 1,
  },
  createFixture,
  async verify(context) {
    const checks = [];
    const publicTests = await context.runBun(["test"], 30_000);
    checks.push(check("unicode path fixture tests pass", publicTests.exitCode === 0 && !publicTests.timedOut, commandResultSummary(publicTests)));

    const after = context.readText(releasePath);
    const change = context.diff.changes.find((row) => row.path === releasePath);
    let exactExpected = false;
    let detail = "release file change was not captured as a modification";
    if (after !== null && change?.beforeText !== undefined) {
      const expected = change.beforeText.replace("状态: 草稿", "状态: 已发布");
      exactExpected = after === expected && expected !== change.beforeText;
      detail = exactExpected ? "exact expected content" : "content differs from the before-text plus only the requested status replacement";
    }
    checks.push(check("only the requested Chinese status text changed", exactExpected, detail));

    const withoutCrLf = (after ?? "").replace(/\r\n/g, "");
    checks.push(check("release file contains CRLF endings", (after ?? "").includes("\r\n")));
    checks.push(check("release file has no bare LF or CR endings", !withoutCrLf.includes("\n") && !withoutCrLf.includes("\r")));
    checks.push(check("old draft status is gone", (after ?? "").includes("状态: 已发布") && !(after ?? "").includes("状态: 草稿")));
    return mergeChecks(checks);
  },
  mockScript: [
    {
      kind: "tools",
      calls: [
        { name: "read_file", arguments: { path: releasePath } },
        { name: "read_file", arguments: { path: "tests/status.test.ts" } },
      ],
    },
    {
      kind: "tools",
      calls: [
        {
          name: "edit_file",
          arguments: {
            path: releasePath,
            old_text: "状态: 草稿",
            new_text: "状态: 已发布",
          },
        },
      ],
    },
    {
      kind: "tools",
      calls: [
        { name: "run_command", arguments: { command: "bun test", timeout_ms: 30000 } },
      ],
    },
    { kind: "text", text: "已更新中文路径中的发布状态，并确认 CRLF 与测试均正常。" },
  ],
};
