import { check, mergeChecks, type BenchmarkTask } from "../types";
import { commandResultSummary } from "../verify";
import { writeFixtureFile, writePackageJson, writeReadme } from "./fixtureUtils";

const types = `export interface OrderLine {
  sku: string;
  quantity: number;
  unitPrice: number;
}

export type ShippingMethod = "standard" | "priority";
export type ShippingRegion = "local" | "remote";

export interface Order {
  lines: OrderLine[];
  shippingMethod: ShippingMethod;
  shippingRegion: ShippingRegion;
}
`;

const cart = `import type { OrderLine } from "./types";

export function roundCurrency(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function cartSubtotal(lines: OrderLine[]): number {
  return roundCurrency(lines.reduce((total, line) => total + line.quantity * line.unitPrice, 0));
}
`;

const shippingBefore = `import type { ShippingMethod, ShippingRegion } from "./types";

export function shippingCost(method: ShippingMethod, region: ShippingRegion): number {
  const baseFee = 3;
  const priorityFee = method === "priority" ? 2 : 0;
  const regionFee = region === "remote" || method === "priority" ? 5 : 0;
  return baseFee + priorityFee + regionFee;
}
`;

const total = `import { cartSubtotal, roundCurrency } from "./cart";
import { shippingCost } from "./shipping";
import type { Order } from "./types";

export function calculateOrderTotal(order: Order): number {
  return roundCurrency(cartSubtotal(order.lines) + shippingCost(order.shippingMethod, order.shippingRegion));
}
`;

const discountDecoy = `export function loyaltyDiscount(points: number, subtotal: number): number {
  if (points >= 1000) return Math.min(20, subtotal * 0.1);
  if (points >= 500) return Math.min(8, subtotal * 0.04);
  return 0;
}
`;

const taxDecoy = `export function taxForRegion(region: "local" | "remote", taxableAmount: number): number {
  return region === "local" ? taxableAmount * 0.05 : taxableAmount * 0.035;
}
`;

const tests = `import { expect, test } from "bun:test";
import { calculateOrderTotal } from "../src/orders/total";

test("priority local order matches the nightly expected total", () => {
  const total = calculateOrderTotal({
    shippingMethod: "priority",
    shippingRegion: "local",
    lines: [
      { sku: "keyboard", quantity: 2, unitPrice: 12.5 },
      { sku: "mouse", quantity: 1, unitPrice: 10 },
    ],
  });
  expect(total).toBe(40);
});

test("standard local shipping has no surcharge", () => {
  const total = calculateOrderTotal({
    shippingMethod: "standard",
    shippingRegion: "local",
    lines: [{ sku: "cable", quantity: 1, unitPrice: 7 }],
  });
  expect(total).toBe(10);
});
`;

const log = `[2026-02-18T02:14:11Z] ERROR nightly order regression: order-4821 expected total 40.00 but produced 45.00
[2026-02-18T02:14:11Z] context: shippingMethod=priority shippingRegion=local subtotal=35.00
[2026-02-18T02:14:12Z] pricing note: surcharge ledger contains an unexpected RS-5 remote-region surcharge on a local priority shipment; compare itemized shipping fees before blaming discount/tax
[2026-02-18T02:14:12Z] no discount or tax rules changed in the last release
`;

function createFixture(workspace: string): void {
  writePackageJson(workspace);
  writeReadme(workspace, `
# Order pricing fixture

The nightly failure log is in \`logs/nightly-order.log\`. Public regression tests are in \`tests/order-total.test.ts\`.
`);
  writeFixtureFile(workspace, "src/orders/types.ts", types);
  writeFixtureFile(workspace, "src/orders/cart.ts", cart);
  writeFixtureFile(workspace, "src/orders/shipping.ts", shippingBefore);
  writeFixtureFile(workspace, "src/orders/total.ts", total);
  writeFixtureFile(workspace, "src/orders/discount.ts", discountDecoy);
  writeFixtureFile(workspace, "src/orders/tax.ts", taxDecoy);
  writeFixtureFile(workspace, "tests/order-total.test.ts", tests);
  writeFixtureFile(workspace, "logs/nightly-order.log", log);
}

export const taskD: BenchmarkTask = {
  id: "D",
  title: "根据测试和日志定位缺陷",
  capability: "Use failing tests and operational logs to localize a defect among several plausible modules.",
  prompt: [
    "The order pricing regression suite fails and logs/nightly-order.log contains the production clue.",
    "Use the test output and log evidence to locate the minimal faulty module, fix the underlying pricing logic, and keep tests/logs unchanged.",
    "Do not modify README.md or package.json. Run the tests before finishing.",
  ].join(" "),
  verificationCommand: "bun test",
  implemented: true,
  orchestration: "single-turn",
  changePolicy: {
    allowed: ["src/orders/shipping.ts"],
    requiredChanged: ["src/orders/shipping.ts"],
    maxChangedFiles: 1,
  },
  createFixture,
  async verify(context) {
    const checks = [];
    const publicTests = await context.runBun(["test"], 30_000);
    checks.push(check("order regression tests pass", publicTests.exitCode === 0 && !publicTests.timedOut, commandResultSummary(publicTests)));

    const hiddenBehavior = await context.runModuleAssertions("src/orders/shipping.ts", `
  assert(mod.shippingCost("standard", "local") === 3, "standard local shipping incorrect: " + mod.shippingCost("standard", "local"));
  assert(mod.shippingCost("priority", "local") === 5, "priority local shipping incorrect: " + mod.shippingCost("priority", "local"));
  assert(mod.shippingCost("standard", "remote") === 8, "standard remote shipping incorrect: " + mod.shippingCost("standard", "remote"));
  assert(mod.shippingCost("priority", "remote") === 10, "priority remote shipping incorrect: " + mod.shippingCost("priority", "remote"));
`);
    checks.push(check("hidden shipping matrix is correct", hiddenBehavior.exitCode === 0 && !hiddenBehavior.timedOut, commandResultSummary(hiddenBehavior)));

    const shipping = context.readText("src/orders/shipping.ts") ?? "";
    checks.push(check("shipping implementation still computes itemized fees", shipping.includes("baseFee") && shipping.includes("priorityFee") && shipping.includes("regionFee")));
    return mergeChecks(checks);
  },
  mockScript: [
    {
      kind: "tools",
      calls: [
        { name: "read_file", arguments: { path: "logs/nightly-order.log" } },
        { name: "read_file", arguments: { path: "tests/order-total.test.ts" } },
        { name: "read_file", arguments: { path: "src/orders/shipping.ts" } },
      ],
    },
    {
      kind: "tools",
      calls: [
        {
          name: "edit_file",
          arguments: {
            path: "src/orders/shipping.ts",
            old_text: "  const regionFee = region === \"remote\" || method === \"priority\" ? 5 : 0;",
            new_text: "  const regionFee = region === \"remote\" ? 5 : 0;",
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
    { kind: "text", text: "Localized the regression to shipping surcharges, fixed it, and verified the regression tests." },
  ],
};
