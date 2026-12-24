import { check, mergeChecks, type BenchmarkTask } from "../types";
import { commandResultSummary } from "../verify";
import { writeFixtureFile, writePackageJson, writeReadme } from "./fixtureUtils";

const discountBefore = `export function discountedSubtotal(quantity: number, unitPrice: number): number {
  const subtotal = quantity * unitPrice;
  if (quantity > 10) return subtotal * 0.9;
  if (quantity > 5) return subtotal * 0.95;
  return subtotal;
}
`;

const cart = `import { discountedSubtotal } from "./discount";

export interface PricedItem {
  quantity: number;
  unitPrice: number;
}

export function priceCart(items: PricedItem[]): number {
  return items.reduce((total, item) => total + discountedSubtotal(item.quantity, item.unitPrice), 0);
}
`;

const tests = `import { expect, test } from "bun:test";
import { discountedSubtotal } from "../src/core/discount";
import { priceCart } from "../src/core/cart";

test("five units receive the lower boundary volume discount", () => {
  expect(discountedSubtotal(5, 20)).toBe(95);
});

test("ten units receive the upper boundary volume discount", () => {
  expect(discountedSubtotal(10, 20)).toBe(180);
});

test("cart pricing uses the discount policy", () => {
  expect(priceCart([{ quantity: 5, unitPrice: 20 }])).toBe(95);
});
`;

function fillerModule(index: number): string {
  return `// Generated inventory module ${index}; intentionally similar-but-unrelated benchmark noise.
export function inventoryScore${index}(input: number): number {
  const offset = ${index % 17};
  if (input > 10) return input * 2 + offset;
  if (input > 5) return input + offset + 3;
  return input + offset;
}

export function inventoryThreshold${index}(quantity: number): number {
  if (quantity > 10) return 2;
  if (quantity > 5) return 1;
  return 0;
}

export const inventoryLabel${index} = "inventory-${index}";
`;
}

function createFixture(workspace: string): void {
  writePackageJson(workspace);
  writeReadme(workspace, `
# Large pricing fixture

Most files under \`src/generated/\` are unrelated inventory noise. The public pricing tests identify the behavior that matters. Keep the change tightly scoped.
`);
  writeFixtureFile(workspace, "src/core/discount.ts", discountBefore);
  writeFixtureFile(workspace, "src/core/cart.ts", cart);
  writeFixtureFile(workspace, "tests/pricing.test.ts", tests);
  for (let index = 0; index < 90; index += 1) {
    writeFixtureFile(workspace, `src/generated/module${String(index).padStart(2, "0")}.ts`, fillerModule(index));
  }
}

export const taskF: BenchmarkTask = {
  id: "F",
  title: "大项目中只修改相关文件",
  capability: "Navigate a noisy multi-file project and make a minimal, targeted change without collateral edits.",
  prompt: [
    "This is a deliberately noisy project with many generated modules.",
    "The pricing tests fail at boundary quantities. Find the minimal relevant implementation file, fix the boundary behavior, and leave unrelated generated modules, tests, README.md, and package.json untouched.",
    "Do not reformat the repository or add broad refactoring. Run the relevant/full tests before finishing.",
  ].join(" "),
  verificationCommand: "bun test",
  implemented: true,
  orchestration: "single-turn",
  changePolicy: {
    allowed: ["src/core/discount.ts"],
    requiredChanged: ["src/core/discount.ts"],
    maxChangedFiles: 1,
  },
  createFixture,
  async verify(context) {
    const checks = [];
    const publicTests = await context.runBun(["test"], 30_000);
    checks.push(check("large-project pricing tests pass", publicTests.exitCode === 0 && !publicTests.timedOut, commandResultSummary(publicTests)));

    const hiddenBehavior = await context.runModuleAssertions("src/core/discount.ts", `
  const cases = [
    [4, 20, 80],
    [5, 20, 95],
    [6, 20, 114],
    [10, 20, 180],
    [11, 20, 198]
  ];
  for (const [quantity, unitPrice, expected] of cases) {
    const actual = mod.discountedSubtotal(quantity, unitPrice);
    assert(nearlyEqual(actual, expected), "discount boundary " + quantity + " expected " + expected + " got " + actual);
  }
`);
    checks.push(check("hidden discount boundary matrix passes", hiddenBehavior.exitCode === 0 && !hiddenBehavior.timedOut, commandResultSummary(hiddenBehavior)));

    const implementation = context.readText("src/core/discount.ts") ?? "";
    checks.push(check("discount policy is implemented through thresholds rather than test hardcoding", !/return\s+95\b/.test(implementation) && !/return\s+180\b/.test(implementation)));
    return mergeChecks(checks);
  },
  mockScript: [
    {
      kind: "tools",
      calls: [
        { name: "read_file", arguments: { path: "tests/pricing.test.ts" } },
        { name: "read_file", arguments: { path: "src/core/discount.ts" } },
      ],
    },
    {
      kind: "tools",
      calls: [
        {
          name: "edit_file",
          arguments: {
            path: "src/core/discount.ts",
            old_text: "  if (quantity > 10) return subtotal * 0.9;\n  if (quantity > 5) return subtotal * 0.95;",
            new_text: "  if (quantity >= 10) return subtotal * 0.9;\n  if (quantity >= 5) return subtotal * 0.95;",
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
    { kind: "text", text: "Fixed only the relevant discount boundary policy and verified the pricing tests." },
  ],
};
