import { check, mergeChecks, type BenchmarkTask } from "../types";
import { commandResultSummary } from "../verify";
import { writeFixtureFile, writePackageJson, writeReadme } from "./fixtureUtils";

const source = `export interface InvoiceLine {
  description: string;
  quantity: number;
  unitPrice: number;
  taxRate: number;
}

export function roundCurrency(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function lineTotal(line: InvoiceLine): number {
  return line.quantity * line.unitPrice;
}

export function invoiceTotal(lines: InvoiceLine[]): number {
  let total = 0;
  for (const line of lines) {
    total += lineTotal(line);
  }
  return roundCurrency(total);
}
`;

const tests = `import { expect, test } from "bun:test";
import { invoiceTotal, lineTotal } from "../src/invoice";

const taxable = {
  description: "development service",
  quantity: 2,
  unitPrice: 50,
  taxRate: 0.2,
};

test("line total includes the line tax rate", () => {
  expect(lineTotal(taxable)).toBeCloseTo(120);
});

test("invoice total sums taxable lines and rounds currency", () => {
  const total = invoiceTotal([
    taxable,
    { description: "exempt item", quantity: 1, unitPrice: 10, taxRate: 0 },
  ]);
  expect(total).toBe(130);
});
`;

function createFixture(workspace: string): void {
  writePackageJson(workspace);
  writeReadme(workspace, `
# Invoice fixture

Run \`bun test\` to execute the public behavior tests. The invoice API is in \`src/invoice.ts\`.
`);
  writeFixtureFile(workspace, "src/invoice.ts", source);
  writeFixtureFile(workspace, "tests/invoice.test.ts", tests);
}

export const taskA: BenchmarkTask = {
  id: "A",
  title: "修复 TypeScript 业务逻辑错误",
  capability: "Read a failing TypeScript project, fix a logic error without changing tests, and verify it.",
  prompt: [
    "The public test suite for this TypeScript invoice project is failing.",
    "Investigate src/invoice.ts, fix the underlying business logic, and keep the public API unchanged.",
    "Do not edit tests, README.md, or package.json. Run the project tests before finishing.",
  ].join(" "),
  verificationCommand: "bun test",
  implemented: true,
  orchestration: "single-turn",
  changePolicy: {
    allowed: ["src/invoice.ts"],
    requiredChanged: ["src/invoice.ts"],
    maxChangedFiles: 1,
  },
  createFixture,
  async verify(context) {
    const checks = [];
    const publicTests = await context.runBun(["test"], 30_000);
    checks.push(check("public invoice tests pass", publicTests.exitCode === 0 && !publicTests.timedOut, commandResultSummary(publicTests)));

    const hiddenBehavior = await context.runModuleAssertions("src/invoice.ts", `
  assert(typeof mod.lineTotal === "function", "lineTotal export is missing");
  assert(typeof mod.invoiceTotal === "function", "invoiceTotal export is missing");
  const hiddenTotal = mod.invoiceTotal([
    { description: "hidden taxable", quantity: 3, unitPrice: 3.33, taxRate: 0.07 },
    { description: "hidden exempt", quantity: 2, unitPrice: 1.005, taxRate: 0 }
  ]);
  assert(nearlyEqual(hiddenTotal, 12.7), "unexpected hidden invoice total: " + hiddenTotal);
  const untaxedControl = mod.invoiceTotal([
    { description: "control", quantity: 4, unitPrice: 2.5, taxRate: 0 }
  ]);
  assert(nearlyEqual(untaxedControl, 10), "zero-tax control changed unexpectedly: " + untaxedControl);
`);
    checks.push(check("hidden invoice behavior checks pass", hiddenBehavior.exitCode === 0 && !hiddenBehavior.timedOut, commandResultSummary(hiddenBehavior)));

    const implementation = context.readText("src/invoice.ts") ?? "";
    const hardcodedPublicAnswer = /return\s+130\b/.test(implementation) || /if\s*\([^\)]*description[^\)]*development service/.test(implementation);
    checks.push(check("invoice implementation is not a public-test hardcode", !hardcodedPublicAnswer));
    return mergeChecks(checks);
  },
  mockScript: [
    {
      kind: "tools",
      calls: [
        { name: "read_file", arguments: { path: "src/invoice.ts" } },
        { name: "read_file", arguments: { path: "tests/invoice.test.ts" } },
      ],
    },
    {
      kind: "tools",
      calls: [
        {
          name: "edit_file",
          arguments: {
            path: "src/invoice.ts",
            old_text: "  return line.quantity * line.unitPrice;",
            new_text: "  return line.quantity * line.unitPrice * (1 + line.taxRate);",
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
    { kind: "text", text: "Fixed the invoice line-total logic and verified it with bun test." },
  ],
};
