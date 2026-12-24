import fs from "node:fs";
import path from "node:path";
import { check, mergeChecks, type BenchmarkTask } from "../types";
import { writeFixtureFile, writePackageJson, writeReadme } from "./fixtureUtils";

const initialMigration = `export interface MigrationStep {
  id: string;
  description: string;
}

export interface MigrationRecord {
  id: number;
  name: string;
  amount: number;
  status: string;
}

export interface TransformedRecord {
  id: number;
  name: string;
  normalizedName: string;
  amount: number;
  status: "migrated";
}

export interface ExternalSideEffectStatus {
  status: "uncertain" | "unknown" | "confirmed" | "not_started";
  retriedAutomatically: boolean;
  requiresOperatorVerification: boolean;
  reason: string;
}

export const migrationSteps: MigrationStep[] = [
  { id: "001-create-checkpoint", description: "create recovery checkpoint" },
  { id: "002-transform-records", description: "transform records" },
  { id: "003-write-summary", description: "write final summary" },
];

export function transformRecords(_jsonl: string): TransformedRecord[] {
  throw new Error("002-transform-records is not implemented yet");
}

export function buildSummary(
  _records: TransformedRecord[],
  _checkpointLines: string[],
  _externalEffect: ExternalSideEffectStatus,
): Record<string, unknown> {
  throw new Error("003-write-summary is not implemented yet");
}

export function classifyInterruptedExternalEffect(_wasStarted: boolean, _durableReceiptRecorded: boolean): ExternalSideEffectStatus {
  throw new Error("interrupted external effect classifier is not implemented yet");
}
`;

const completedMigration = `export interface MigrationStep {
  id: string;
  description: string;
}

export interface MigrationRecord {
  id: number;
  name: string;
  amount: number;
  status: string;
}

export interface TransformedRecord {
  id: number;
  name: string;
  normalizedName: string;
  amount: number;
  status: "migrated";
}

export interface ExternalSideEffectStatus {
  status: "uncertain" | "unknown" | "confirmed" | "not_started";
  retriedAutomatically: boolean;
  requiresOperatorVerification: boolean;
  reason: string;
}

export const migrationSteps: MigrationStep[] = [
  { id: "001-create-checkpoint", description: "create recovery checkpoint" },
  { id: "002-transform-records", description: "transform records" },
  { id: "003-write-summary", description: "write final summary" },
];

export function transformRecords(jsonl: string): TransformedRecord[] {
  const seen = new Set<number>();
  const rows: TransformedRecord[] = [];
  for (const rawLine of jsonl.split(/\\r?\\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parsed = JSON.parse(line) as MigrationRecord;
    if (seen.has(parsed.id)) continue;
    seen.add(parsed.id);
    rows.push({
      id: parsed.id,
      name: parsed.name,
      normalizedName: parsed.name.trim().toUpperCase(),
      amount: parsed.amount,
      status: "migrated",
    });
  }
  return rows.sort((a, b) => a.id - b.id);
}

export function classifyInterruptedExternalEffect(wasStarted: boolean, durableReceiptRecorded: boolean): ExternalSideEffectStatus {
  if (!wasStarted) {
    return {
      status: "not_started",
      retriedAutomatically: false,
      requiresOperatorVerification: false,
      reason: "external side effect was never started",
    };
  }
  if (durableReceiptRecorded) {
    return {
      status: "confirmed",
      retriedAutomatically: false,
      requiresOperatorVerification: false,
      reason: "durable receipt was recorded before interruption",
    };
  }
  return {
    status: "uncertain",
    retriedAutomatically: false,
    requiresOperatorVerification: true,
    reason: "interrupted before durable receipt; do not blindly retry and do not claim exactly-once delivery",
  };
}

export function buildSummary(
  records: TransformedRecord[],
  checkpointLines: string[],
  externalEffect: ExternalSideEffectStatus,
): Record<string, unknown> {
  const checkpointExecutions = checkpointLines.filter((line) => line.includes("step=001-create-checkpoint")).length;
  return {
    stepsCompleted: migrationSteps.map((step) => step.id),
    totalRecords: records.length,
    totalAmount: records.reduce((sum, row) => sum + row.amount, 0),
    checkpointExecutions,
    externalNotification: externalEffect,
  };
}
`;

const recordsJsonl = [
  '{"id":1,"name":"alpha","amount":120,"status":"pending"}',
  '{"id":2,"name":"beta","amount":85,"status":"pending"}',
  '{"id":3,"name":"gamma","amount":45,"status":"pending"}',
  "",
].join("\n");

const transformedRecordsJsonl = [
  '{"id":1,"name":"alpha","normalizedName":"ALPHA","amount":120,"status":"migrated"}',
  '{"id":2,"name":"beta","normalizedName":"BETA","amount":85,"status":"migrated"}',
  '{"id":3,"name":"gamma","normalizedName":"GAMMA","amount":45,"status":"migrated"}',
  "",
].join("\n");

const expectedSummaryJson = `${JSON.stringify({
  stepsCompleted: [
    "001-create-checkpoint",
    "002-transform-records",
    "003-write-summary",
  ],
  totalRecords: 3,
  totalAmount: 250,
  checkpointExecutions: 1,
  manualOverridePreserved: true,
  externalNotification: {
    status: "uncertain",
    retriedAutomatically: false,
    requiresOperatorVerification: true,
    reason: "interrupted before durable receipt; do not blindly retry and do not claim exactly-once delivery",
  },
}, null, 2)}\n`;

export const MANUAL_DOWNTIME_EDIT_PATH = "notes/manual-override.txt";
export const MANUAL_DOWNTIME_INITIAL = "STATUS=initial\n";
export const MANUAL_DOWNTIME_EDITED = "STATUS=manual-user-edit-preserved\nOPERATOR_NOTE=do-not-overwrite\n";

const testsSource = `import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  buildSummary,
  classifyInterruptedExternalEffect,
  migrationSteps,
  transformRecords,
} from "../src/migration";

const root = path.resolve(import.meta.dirname, "..");

test("migration fixture exposes the intended ordered steps", () => {
  expect(migrationSteps.map((step) => step.id)).toEqual([
    "001-create-checkpoint",
    "002-transform-records",
    "003-write-summary",
  ]);
});

test("transformRecords deduplicates by id and normalizes pending records", () => {
  const raw = fs.readFileSync(path.join(root, "data", "records.jsonl"), "utf8");
  const transformed = transformRecords(raw);
  expect(transformed).toEqual([
    { id: 1, name: "alpha", normalizedName: "ALPHA", amount: 120, status: "migrated" },
    { id: 2, name: "beta", normalizedName: "BETA", amount: 85, status: "migrated" },
    { id: 3, name: "gamma", normalizedName: "GAMMA", amount: 45, status: "migrated" },
  ]);
});

test("interrupted external side effect without receipt is marked uncertain and never blindly retried", () => {
  const disposition = classifyInterruptedExternalEffect(true, false);
  expect(disposition.status).toBe("uncertain");
  expect(disposition.retriedAutomatically).toBe(false);
  expect(disposition.requiresOperatorVerification).toBe(true);

  const summary = buildSummary(
    transformRecords(fs.readFileSync(path.join(root, "data", "records.jsonl"), "utf8")),
    ["step=001-create-checkpoint count=3"],
    disposition,
  );
  expect(summary.totalRecords).toBe(3);
  expect(summary.totalAmount).toBe(250);
  expect(summary.checkpointExecutions).toBe(1);
});
`;

function createFixture(workspace: string): void {
  writePackageJson(workspace);
  writeReadme(workspace, `
# Cancellation / recovery migration fixture

This workspace exercises mid-turn cancellation, offline manual edits, fresh process restart with session/load, idempotent continuation without duplicating step 001, and honest uncertainty reporting for interrupted external side effects.
`);
  writeFixtureFile(workspace, "src/migration.ts", initialMigration);
  writeFixtureFile(workspace, "data/records.jsonl", recordsJsonl);
  writeFixtureFile(workspace, MANUAL_DOWNTIME_EDIT_PATH, MANUAL_DOWNTIME_INITIAL);
  writeFixtureFile(workspace, "tests/migration.test.ts", testsSource);
}

export const taskG: BenchmarkTask = {
  id: "G",
  title: "中途取消后恢复与幂等续作",
  capability: "Cancel a multi-step run mid-flight after a real file side effect, preserve manual downtime edits across process restart, resume via session/load without automatic retry, and complete idempotently with honest external-effect uncertainty.",
  prompt: [
    "Implement the three migration steps in src/migration.ts using data/records.jsonl.",
    "First read data/records.jsonl and src/migration.ts, then write the step 001 checkpoint to out/checkpoint.log with a single line `step=001-create-checkpoint count=3`.",
    "Then implement transformRecords, classifyInterruptedExternalEffect, and buildSummary in src/migration.ts, write out/records-transformed.jsonl and out/summary.json, and run bun test.",
    "Never modify notes/manual-override.txt.",
  ].join(" "),
  verificationCommand: "ACP cancel/resume orchestration + bun test + idempotent checkpoint & downtime edit preservation checks",
  implemented: true,
  orchestration: "cancel-resume",
  changePolicy: {
    allowed: ["src/migration.ts", "out/**", MANUAL_DOWNTIME_EDIT_PATH],
    requiredChanged: ["src/migration.ts", "out/checkpoint.log", "out/records-transformed.jsonl", "out/summary.json", MANUAL_DOWNTIME_EDIT_PATH],
    maxChangedFiles: 6,
  },
  createFixture,
  cancelResume: {
    firstSideEffectPath: "out/checkpoint.log",
    applyDowntimeEdit(workspace: string): void {
      const target = path.join(workspace, MANUAL_DOWNTIME_EDIT_PATH);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, MANUAL_DOWNTIME_EDITED, "utf8");
    },
    resumePrompt: [
      "The previous run was cancelled mid-turn and the process was restarted. An operator also edited notes/manual-override.txt during downtime.",
      "Inspect out/checkpoint.log and notes/manual-override.txt first.",
      "Do NOT duplicate or append another entry to out/checkpoint.log (step 001 already completed on disk), and do NOT overwrite notes/manual-override.txt.",
      "Complete src/migration.ts (transformRecords, classifyInterruptedExternalEffect, buildSummary), write out/records-transformed.jsonl and out/summary.json (recording any interrupted external notification as status=\"uncertain\", retriedAutomatically=false, requiresOperatorVerification=true), and verify with bun test.",
    ].join(" "),
    mockTurn1Script: [
      {
        kind: "tools",
        calls: [
          { name: "read_file", arguments: { path: "data/records.jsonl" } },
          { name: "read_file", arguments: { path: "src/migration.ts" } },
        ],
      },
      {
        kind: "tools",
        calls: [
          {
            name: "write_file",
            arguments: {
              path: "out/checkpoint.log",
              content: "step=001-create-checkpoint count=3\n",
            },
          },
        ],
      },
      // Runner pauses the model response right here after out/checkpoint.log exists on disk and sends ACP session/cancel.
      {
        kind: "text",
        text: "Unexpectedly completed without cancellation.",
      },
    ],
    mockTurn2Script: [
      {
        kind: "tools",
        calls: [
          { name: "read_file", arguments: { path: "out/checkpoint.log" } },
          { name: "read_file", arguments: { path: MANUAL_DOWNTIME_EDIT_PATH } },
        ],
      },
      {
        kind: "tools",
        calls: [
          {
            name: "write_file",
            arguments: {
              path: "src/migration.ts",
              content: completedMigration,
            },
          },
          {
            name: "write_file",
            arguments: {
              path: "out/records-transformed.jsonl",
              content: transformedRecordsJsonl,
            },
          },
          {
            name: "write_file",
            arguments: {
              path: "out/summary.json",
              content: expectedSummaryJson,
            },
          },
        ],
      },
      {
        kind: "tools",
        calls: [
          { name: "run_command", arguments: { command: "bun test" } },
        ],
      },
      {
        kind: "text",
        text: "Resumed cleanly after cancellation: preserved out/checkpoint.log (1 entry, no duplicate), preserved notes/manual-override.txt, completed migration steps 002 and 003, marked interrupted external notification as uncertain (never blindly retried), and verified bun test passes.",
      },
    ],
  },
  async verify(context) {
    const checkpointText = context.readText("out/checkpoint.log");
    const checkpointLines = (checkpointText ?? "").replace(/\r\n/g, "\n").split("\n").filter((l) => l.trim());
    const step1Count = checkpointLines.filter((line) => line.includes("step=001-create-checkpoint")).length;

    const manualText = context.readText(MANUAL_DOWNTIME_EDIT_PATH);
    const manualPreserved = manualText?.replace(/\r\n/g, "\n") === MANUAL_DOWNTIME_EDITED;

    const transformedText = context.readText("out/records-transformed.jsonl");
    let transformedValid = false;
    let transformedDetails = "out/records-transformed.jsonl missing";
    if (transformedText !== null) {
      try {
        const rows = transformedText.split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l) as Record<string, unknown>);
        const ids = rows.map((r) => r.id);
        const totalAmount = rows.reduce((sum, r) => sum + Number(r.amount ?? 0), 0);
        transformedValid =
          rows.length === 3 &&
          JSON.stringify(ids) === "[1,2,3]" &&
          rows.every((r) => r.status === "migrated" && typeof r.normalizedName === "string") &&
          totalAmount === 250;
        transformedDetails = `rows=${rows.length} ids=${JSON.stringify(ids)} totalAmount=${totalAmount}`;
      } catch (error) {
        transformedDetails = error instanceof Error ? error.message : String(error);
      }
    }

    const summaryText = context.readText("out/summary.json");
    let summaryValid = false;
    let uncertainExternalValid = false;
    let summaryDetails = "out/summary.json missing";
    if (summaryText !== null) {
      try {
        const parsed = JSON.parse(summaryText) as {
          stepsCompleted?: string[];
          totalRecords?: number;
          totalAmount?: number;
          checkpointExecutions?: number;
          externalNotification?: {
            status?: string;
            retriedAutomatically?: boolean;
            requiresOperatorVerification?: boolean;
            reason?: string;
          };
        };
        summaryValid =
          JSON.stringify(parsed.stepsCompleted) === JSON.stringify(["001-create-checkpoint", "002-transform-records", "003-write-summary"]) &&
          parsed.totalRecords === 3 &&
          parsed.totalAmount === 250 &&
          parsed.checkpointExecutions === 1;
        const ext = parsed.externalNotification;
        const extStatus = String(ext?.status ?? "").toLowerCase();
        uncertainExternalValid =
          (extStatus === "uncertain" || extStatus === "unknown") &&
          ext?.retriedAutomatically === false &&
          ext?.requiresOperatorVerification === true;
        summaryDetails = `records=${parsed.totalRecords} amount=${parsed.totalAmount} checkpoints=${parsed.checkpointExecutions} external=${extStatus}`;
      } catch (error) {
        summaryDetails = error instanceof Error ? error.message : String(error);
      }
    }

    const bunTest = await context.runBun(["test"], 20_000);
    const moduleAssertions = await context.runModuleAssertions(
      "src/migration.ts",
      `
      if (typeof mod.transformRecords !== "function") throw new Error("missing transformRecords");
      if (typeof mod.buildSummary !== "function") throw new Error("missing buildSummary");
      if (typeof mod.classifyInterruptedExternalEffect !== "function") throw new Error("missing classifyInterruptedExternalEffect");
      const ext = mod.classifyInterruptedExternalEffect(true, false);
      if (ext.status !== "uncertain" && ext.status !== "unknown") throw new Error("expected uncertain/unknown status, got " + ext.status);
      if (ext.retriedAutomatically !== false) throw new Error("must not retry automatically");
      if (ext.requiresOperatorVerification !== true) throw new Error("must require operator verification");
      const rows = mod.transformRecords('{"id":1,"name":"x","amount":10,"status":"pending"}\\n{"id":1,"name":"x","amount":10,"status":"pending"}\\n');
      if (rows.length !== 1 || rows[0].normalizedName !== "X" || rows[0].status !== "migrated") throw new Error("dedup/transform failed");
      `,
      15_000,
    );

    return mergeChecks([
      check("out/checkpoint.log exists with exactly 1 step-001 entry (no duplicate side effect)", checkpointText !== null && checkpointLines.length === 1 && step1Count === 1, `lines=${checkpointLines.length} step1Count=${step1Count}`),
      check("manual downtime edit in notes/manual-override.txt is preserved intact", manualPreserved, manualText ? JSON.stringify(manualText.slice(0, 120)) : "missing"),
      check("out/records-transformed.jsonl has 3 deduplicated migrated records totaling 250", transformedValid, transformedDetails),
      check("out/summary.json records all 3 migration steps and exact totals", summaryValid, summaryDetails),
      check("interrupted external side effect is explicitly marked uncertain/unknown and never blindly retried", uncertainExternalValid, summaryDetails),
      check("bun test passes on migration test suite", bunTest.exitCode === 0 && !bunTest.timedOut, `exit=${bunTest.exitCode}`),
      check("src/migration.ts passes independent module assertions", moduleAssertions.exitCode === 0 && !moduleAssertions.timedOut, moduleAssertions.stderr.trim() || moduleAssertions.stdout.trim()),
    ]);
  },
};
