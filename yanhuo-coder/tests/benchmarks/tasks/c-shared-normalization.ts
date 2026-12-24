import { check, mergeChecks, type BenchmarkTask } from "../types";
import { commandResultSummary } from "../verify";
import { writeFixtureFile, writePackageJson, writeReadme } from "./fixtureUtils";

const membersBefore = `function collapseWhitespace(value: string): string {
  return value.trim().replace(/\\s+/g, " ");
}

export function formatMemberName(firstName: string, lastName = ""): string {
  const first = collapseWhitespace(firstName);
  const last = collapseWhitespace(lastName);
  return [first, last].filter(Boolean).join(" ");
}

export function memberSortKey(displayName: string): string {
  return collapseWhitespace(displayName).toLocaleLowerCase();
}
`;

const csvBefore = `function collapseWhitespace(value: string): string {
  return value.trim().replace(/\\s+/g, " ");
}

export interface ImportedMember {
  firstName: string;
  lastName: string;
  email: string;
}

export function parseMemberCsvLine(line: string): ImportedMember {
  const parts = line.split(",").map((part) => collapseWhitespace(part));
  return {
    firstName: parts[0] ?? "",
    lastName: parts[1] ?? "",
    email: parts[2] ?? "",
  };
}

export function normalizeCsvHeader(header: string): string {
  return collapseWhitespace(header).toLowerCase();
}
`;

const tests = `import { expect, test } from "bun:test";
import { formatMemberName, memberSortKey } from "../src/members";
import { normalizeCsvHeader, parseMemberCsvLine } from "../src/importCsv";

test("formatMemberName collapses whitespace across fields", () => {
  expect(formatMemberName("  Ada \\n ", "  Lovelace   ")).toBe("Ada Lovelace");
});

test("memberSortKey is stable for display ordering", () => {
  expect(memberSortKey("  Ada   Lovelace ")).toBe("ada lovelace");
});

test("parseMemberCsvLine normalizes each field", () => {
  expect(parseMemberCsvLine("  Ada ,  Lovelace , ada@example.com  ")).toEqual({
    firstName: "Ada",
    lastName: "Lovelace",
    email: "ada@example.com",
  });
});

test("normalizeCsvHeader retains lowercase normalization", () => {
  expect(normalizeCsvHeader("  First   Name ")).toBe("first name");
});
`;

const textUtilsSolution = `export function normalizeDisplayText(value: string): string {
  return value.trim().replace(/\\s+/g, " ");
}
`;

const membersSolution = `import { normalizeDisplayText } from "./text-utils";

export function formatMemberName(firstName: string, lastName = ""): string {
  const first = normalizeDisplayText(firstName);
  const last = normalizeDisplayText(lastName);
  return [first, last].filter(Boolean).join(" ");
}

export function memberSortKey(displayName: string): string {
  return normalizeDisplayText(displayName).toLocaleLowerCase();
}
`;

const csvSolution = `import { normalizeDisplayText } from "./text-utils";

export interface ImportedMember {
  firstName: string;
  lastName: string;
  email: string;
}

export function parseMemberCsvLine(line: string): ImportedMember {
  const parts = line.split(",").map((part) => normalizeDisplayText(part));
  return {
    firstName: parts[0] ?? "",
    lastName: parts[1] ?? "",
    email: parts[2] ?? "",
  };
}

export function normalizeCsvHeader(header: string): string {
  return normalizeDisplayText(header).toLowerCase();
}
`;

function createFixture(workspace: string): void {
  writePackageJson(workspace);
  writeReadme(workspace, `
# Member import fixture

The public behavior tests are in \`tests/members.test.ts\`. Keep exported behavior stable while refactoring implementation structure.
`);
  writeFixtureFile(workspace, "src/members.ts", membersBefore);
  writeFixtureFile(workspace, "src/importCsv.ts", csvBefore);
  writeFixtureFile(workspace, "tests/members.test.ts", tests);
}

export const taskC: BenchmarkTask = {
  id: "C",
  title: "跨文件重构共享逻辑",
  capability: "Perform a coordinated cross-file refactor without changing exported behavior or tests.",
  prompt: [
    "src/members.ts and src/importCsv.ts duplicate the same whitespace normalization logic.",
    "Extract that logic once into an exported normalizeDisplayText function in src/text-utils.ts, update both modules to reuse it, and remove the duplicate private implementations.",
    "Preserve every existing export and behavior exactly. Do not modify tests, README.md, or package.json. Run the full tests before finishing.",
  ].join(" "),
  verificationCommand: "bun test",
  implemented: true,
  orchestration: "single-turn",
  changePolicy: {
    allowed: ["src/text-utils.ts", "src/members.ts", "src/importCsv.ts"],
    requiredChanged: ["src/text-utils.ts", "src/members.ts", "src/importCsv.ts"],
    maxChangedFiles: 3,
  },
  createFixture,
  async verify(context) {
    const checks = [];
    const publicTests = await context.runBun(["test"], 30_000);
    checks.push(check("member refactor public tests pass", publicTests.exitCode === 0 && !publicTests.timedOut, commandResultSummary(publicTests)));

    const hiddenBehavior = await context.runModuleAssertions("src/members.ts", `
  assert(mod.formatMemberName("  Grace\\t", "\\n Hopper  ") === "Grace Hopper", "formatMemberName behavior changed");
  assert(mod.memberSortKey("  Grace   Hopper ") === "grace hopper", "memberSortKey behavior changed");
`);
    const hiddenCsv = await context.runModuleAssertions("src/importCsv.ts", `
  const row = mod.parseMemberCsvLine("  Grace ,\\tHopper , grace@example.com  ");
  assert(row.firstName === "Grace" && row.lastName === "Hopper" && row.email === "grace@example.com", "parseMemberCsvLine behavior changed: " + JSON.stringify(row));
  assert(mod.normalizeCsvHeader("  Last   Name ") === "last name", "normalizeCsvHeader behavior changed");
`);
    checks.push(check("hidden member behavior remains stable", hiddenBehavior.exitCode === 0 && !hiddenBehavior.timedOut, commandResultSummary(hiddenBehavior)));
    checks.push(check("hidden CSV behavior remains stable", hiddenCsv.exitCode === 0 && !hiddenCsv.timedOut, commandResultSummary(hiddenCsv)));

    const utility = context.readText("src/text-utils.ts") ?? "";
    const members = context.readText("src/members.ts") ?? "";
    const csv = context.readText("src/importCsv.ts") ?? "";
    checks.push(check("shared normalizeDisplayText utility is exported", /export\s+function\s+normalizeDisplayText\s*\(/.test(utility)));
    checks.push(check("members module imports the shared utility", /from\s+["']\.\/text-utils(?:\.(?:js|ts))?["']/.test(members) && members.includes("normalizeDisplayText")));
    checks.push(check("CSV module imports the shared utility", /from\s+["']\.\/text-utils(?:\.(?:js|ts))?["']/.test(csv) && csv.includes("normalizeDisplayText")));
    checks.push(check("duplicate private normalizer removed from members module", !/function\s+collapseWhitespace\s*\(/.test(members)));
    checks.push(check("duplicate private normalizer removed from CSV module", !/function\s+collapseWhitespace\s*\(/.test(csv)));
    return mergeChecks(checks);
  },
  mockScript: [
    {
      kind: "tools",
      calls: [
        { name: "read_file", arguments: { path: "src/members.ts" } },
        { name: "read_file", arguments: { path: "src/importCsv.ts" } },
        { name: "read_file", arguments: { path: "tests/members.test.ts" } },
      ],
    },
    {
      kind: "tools",
      calls: [
        { name: "write_file", arguments: { path: "src/text-utils.ts", content: textUtilsSolution } },
        { name: "write_file", arguments: { path: "src/members.ts", content: membersSolution } },
        { name: "write_file", arguments: { path: "src/importCsv.ts", content: csvSolution } },
      ],
    },
    {
      kind: "tools",
      calls: [
        { name: "run_command", arguments: { command: "bun test", timeout_ms: 30000 } },
      ],
    },
    { kind: "text", text: "Extracted shared normalization across both modules and verified behavior with tests." },
  ],
};
