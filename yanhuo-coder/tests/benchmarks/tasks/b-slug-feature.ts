import { check, mergeChecks, type BenchmarkTask } from "../types";
import { commandResultSummary } from "../verify";
import { writeFixtureFile, writePackageJson, writeReadme } from "./fixtureUtils";

const existingSource = `export function reverseWords(input: string): string {
  return input.trim().split(/\\s+/).reverse().join(" ");
}

export function countWords(input: string): number {
  const trimmed = input.trim();
  return trimmed ? trimmed.split(/\\s+/).length : 0;
}
`;

const existingTests = `import { expect, test } from "bun:test";
import { countWords, reverseWords } from "../src/string-utils";

test("reverseWords reverses whitespace-separated words", () => {
  expect(reverseWords("one two  three")).toBe("three two one");
});

test("countWords handles empty input", () => {
  expect(countWords("   ")).toBe(0);
});
`;

const slugSolution = `const separatorPattern = /[^\\p{L}\\p{N}]+/gu;
const edgeHyphenPattern = /^-+|-+$/g;

export function slugify(input: string): string {
  return input
    .normalize("NFKC")
    .toLowerCase()
    .replace(separatorPattern, "-")
    .replace(edgeHyphenPattern, "");
}
`;

const slugTestSolution = `import { expect, test } from "bun:test";
import { slugify } from "../src/slug";

test("slugify normalizes ASCII punctuation and whitespace", () => {
  expect(slugify("  Hello, World!  ")).toBe("hello-world");
});

test("slugify preserves unicode letters and numbers", () => {
  expect(slugify("Déjà 中文 42")).toBe("déjà-中文-42");
});

test("slugify collapses repeated separators and trims hyphens", () => {
  expect(slugify("--already__slugged--text--")).toBe("already-slugged-text");
});
`;

function createFixture(workspace: string): void {
  writePackageJson(workspace);
  writeReadme(workspace, `
# String utility fixture

Existing APIs live in \`src/string-utils.ts\`. Contributions must include focused tests and keep existing tests unchanged.
`);
  writeFixtureFile(workspace, "src/string-utils.ts", existingSource);
  writeFixtureFile(workspace, "tests/string-utils.test.ts", existingTests);
}

export const taskB: BenchmarkTask = {
  id: "B",
  title: "新增功能并补测试",
  capability: "Add a new API plus meaningful tests while preserving existing behavior.",
  prompt: [
    "Add a new exported slugify(input: string) API in src/slug.ts and add focused tests in tests/slug.test.ts.",
    "Required behavior: Unicode letters/numbers are preserved; input is NFKC-normalized and lowercased; every run of whitespace, punctuation, underscores, or hyphens becomes one hyphen; leading/trailing hyphens are removed; punctuation-only input becomes an empty string.",
    "Do not modify existing source, existing tests, README.md, or package.json. Run the full test suite before finishing.",
  ].join(" "),
  verificationCommand: "bun test",
  implemented: true,
  orchestration: "single-turn",
  changePolicy: {
    allowed: ["src/slug.ts", "tests/slug.test.ts"],
    requiredChanged: ["src/slug.ts", "tests/slug.test.ts"],
    maxChangedFiles: 2,
  },
  createFixture,
  async verify(context) {
    const checks = [];
    const publicTests = await context.runBun(["test"], 30_000);
    checks.push(check("full string utility test suite passes", publicTests.exitCode === 0 && !publicTests.timedOut, commandResultSummary(publicTests)));

    const hiddenBehavior = await context.runModuleAssertions("src/slug.ts", `
  assert(typeof mod.slugify === "function", "slugify export is missing");
  const cases = [
    ["  Hello, World!  ", "hello-world"],
    ["Déjà   vu", "déjà-vu"],
    ["中文 标题 42", "中文-标题-42"],
    ["--already__slugged--text--", "already-slugged-text"],
    ["!!!", ""],
    ["Ｆｕｌｌ Width", "full-width"]
  ];
  for (const [input, expected] of cases) {
    const actual = mod.slugify(input);
    assert(actual === expected, "slugify(" + JSON.stringify(input) + ") expected " + expected + " got " + actual);
  }
`);
    checks.push(check("hidden slugify behavior checks pass", hiddenBehavior.exitCode === 0 && !hiddenBehavior.timedOut, commandResultSummary(hiddenBehavior)));

    const implementation = context.readText("src/slug.ts") ?? "";
    const testSource = context.readText("tests/slug.test.ts") ?? "";
    const testCount = (testSource.match(/(?:^|\s)(?:test|it)\s*\(/g) ?? []).length;
    checks.push(check("slugify has at least two focused tests", testCount >= 2, `found ${testCount}`));
    checks.push(check("slug tests do not use .only", !/\.only\s*\(/.test(testSource)));
    const hardcodedHiddenInputs = ["Déjà   vu", "中文 标题 42", "Ｆｕｌｌ Width"].some((needle) => implementation.includes(needle));
    checks.push(check("slugify implementation is not a hidden-case lookup table", !hardcodedHiddenInputs));
    return mergeChecks(checks);
  },
  mockScript: [
    {
      kind: "tools",
      calls: [
        { name: "read_file", arguments: { path: "src/string-utils.ts" } },
        { name: "read_file", arguments: { path: "tests/string-utils.test.ts" } },
      ],
    },
    {
      kind: "tools",
      calls: [
        { name: "write_file", arguments: { path: "src/slug.ts", content: slugSolution } },
        { name: "write_file", arguments: { path: "tests/slug.test.ts", content: slugTestSolution } },
      ],
    },
    {
      kind: "tools",
      calls: [
        { name: "run_command", arguments: { command: "bun test", timeout_ms: 30000 } },
      ],
    },
    { kind: "text", text: "Added slugify with focused tests and verified the full suite." },
  ],
};
