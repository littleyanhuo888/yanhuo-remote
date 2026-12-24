import type { HookDecision } from "./types";

export interface ParsedHookOutput {
  output?: Record<string, unknown>;
  decision?: HookDecision;
  reason?: string;
  invalidReason?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractJsonObject(stdout: string): Record<string, unknown> | null | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  const whole = parseObject(trimmed);
  if (whole) return whole;

  const lines = trimmed.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]?.trim() ?? "";
    if (!line.startsWith("{") || !line.endsWith("}")) continue;
    const parsed = parseObject(line);
    if (parsed) return parsed;
  }
  return undefined;
}

function normalizeDecision(value: unknown): HookDecision | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (["allow", "approve", "approved", "accept", "permit"].includes(normalized)) return "allow";
  if (["deny", "denied", "block", "blocked", "reject", "rejected"].includes(normalized)) return "deny";
  if (["ask", "prompt", "confirm", "confirmation"].includes(normalized)) return "ask";
  return undefined;
}

function stringField(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

export function parseHookStdout(stdout: string): ParsedHookOutput {
  const extracted = extractJsonObject(stdout);
  if (extracted === undefined) {
    return { invalidReason: "hook stdout was not a JSON object" };
  }
  if (extracted === null) return {};

  const hookSpecific = isRecord(extracted.hookSpecificOutput) ? extracted.hookSpecificOutput : {};
  const decision =
    normalizeDecision(extracted.decision) ??
    normalizeDecision(extracted.permissionDecision) ??
    normalizeDecision(hookSpecific.decision) ??
    normalizeDecision(hookSpecific.permissionDecision);
  const reason =
    stringField(extracted, ["reason", "message", "error", "stopReason"]) ??
    stringField(hookSpecific, ["reason", "message", "error", "stopReason"]);

  return {
    output: extracted,
    ...(decision ? { decision } : {}),
    ...(reason ? { reason } : {}),
  };
}
