import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { ConfigManager } from "../packages/config/src/index";
import { ProviderRegistry } from "../packages/providers/src/index";
import {
  clampEffortForModel,
  effortsForModel,
  inspectUnifiedPatch,
  pathWithin,
  pathsEqual,
  realpathSafe,
  redactSecrets,
  REASONING_EFFORT_VALUES,
  type ProviderConfig,
  type ProvidersState,
  type ReasoningEffort,
  type SessionRecord,
} from "../packages/shared/src/index";
import { AcpTestClient, type AcpFrame } from "../tests/helpers/acpClient";
import { diffWorkspaces, snapshotWorkspace, type WorkspaceDiff, type WorkspaceSnapshot } from "../tests/benchmarks/workspaceAudit";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const cliEntrypoint = path.join(repositoryRoot, "apps", "cli", "src", "main.ts");

export interface RealModelAcceptanceOptions {
  yes: boolean;
  home?: string;
  cwd?: string;
  binary?: string;
  model?: string;
  provider?: string;
  effort?: ReasoningEffort;
  maxSteps: number;
  maxTotalTokens: number;
  protocolVersion: 1 | 2;
  timeoutMs: number;
  evidenceDir?: string;
  keepTemp: boolean;
  /** Test-only override for CLI permission mode; bypassPermissions is always forbidden. */
  cliPermissionMode?: "default" | "acceptEdits";
  /** Test-only deterministic fixture override. */
  fixture?: AcceptanceFixture;
  /** Test-only deterministic ACP fixture override. */
  acpFixture?: AcpAcceptanceFixture;
  /** Test-only delay before closing ACP after terminal idle. */
  acpFlushDelayMs?: number;
}

export interface AcceptanceCheck {
  name: string;
  ok: boolean;
  details?: string | undefined;
}

export interface AcceptanceItem {
  key: string;
  tag: "INCLUDE" | "SKIP";
  value: number;
}

export interface AcceptanceFixture {
  nonce: string;
  items: AcceptanceItem[];
  inputText: string;
  expectedResultText: string;
  expectedCount: number;
  expectedTotal: number;
  includedItems: AcceptanceItem[];
}

export interface AcpAcceptanceFixture {
  nonce: string;
  a: number;
  b: number;
  expectedSum: number;
  inputText: string;
  expectedResultText: string;
}

export interface ResolvedTargetSelection {
  providerId: string;
  providerName: string;
  model: string;
  qualified: string;
  requestedEffort?: ReasoningEffort;
  effectiveEffort: ReasoningEffort;
  supportedEfforts: ReasoningEffort[];
  explicitlyListedInProvider: boolean;
}

export interface ObservedModelSelection {
  providerId?: string;
  model?: string;
  qualified?: string;
  effort?: string;
  source: string;
}

export interface AcpToolTrace {
  toolCallId: string;
  name: string;
  status: string;
  rawInput?: unknown;
  rawOutput?: string;
}

export interface AcpTurnOutcome {
  protocolVersion: 1 | 2;
  sessionId: string;
  messageId?: string;
  userMessageEchoSeen: boolean;
  runningSeen: boolean;
  status: "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled" | "error" | "timeout" | "process_exited";
  stopReason?: string;
  replyText: string;
  thoughtText: string;
  tools: AcpToolTrace[];
  usage?: Record<string, unknown>;
  error?: string;
  updates: Array<Record<string, unknown>>;
  matchedIdleMetaMessageId?: string;
}

export interface ScopedPermissionDecisionLog {
  requestId: string | number;
  toolName: string;
  kind: string;
  candidatePaths: string[];
  allowed: boolean;
  optionId: string;
  reason: string;
}

export interface IsolatedRunEnvironment {
  isolatedRoot: string;
  cliWorkspace: string;
  acpWorkspace: string;
  isolatedHome: string;
  parentCwd?: string;
  exclusiveWorkspaceParent?: string;
  secrets: string[];
  providersState: ProvidersState;
  cleanup: () => void;
}

export interface RealModelAcceptanceReport {
  generatedAt: string;
  ok: boolean;
  protocolVersion: 1 | 2;
  budgets: {
    maxSteps: number;
    maxTotalTokens: number;
  };
  permissionPolicy: {
    cliMode: "default" | "acceptEdits";
    acpMode: "default";
    bypassPermissionsUsed: false;
    scopedAllowRules: string[];
    scopedDenyRules: string[];
    acpPermissionLog: ScopedPermissionDecisionLog[];
  };
  effectiveSelection: {
    expected: ResolvedTargetSelection;
    cliRun?: ObservedModelSelection;
    cliResume?: ObservedModelSelection;
    acp?: ObservedModelSelection;
    consistent: boolean;
  };
  workspaceIsolation: {
    parentCwd?: string;
    cliWorkspace: string;
    acpWorkspace: string;
    isolatedHome: string;
    keptTemp: boolean;
  };
  checks: AcceptanceCheck[];
  note: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parsePositiveInt(raw: string, flag: string, min = 1): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < min) {
    throw new Error(`${flag} must be an integer of at least ${min}`);
  }
  return num;
}

export function parseRealModelAcceptanceArgs(argv: string[]): RealModelAcceptanceOptions {
  const options: RealModelAcceptanceOptions = {
    yes: false,
    maxSteps: 8,
    maxTotalTokens: 60000,
    protocolVersion: 2,
    timeoutMs: 120000,
    keepTemp: false,
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--") continue;
    const next = () => {
      const value = argv[++index];
      if (!value) throw new Error(`missing value for ${arg}`);
      return value;
    };
    if (arg === "--yes") options.yes = true;
    else if (arg === "--keep-temp") options.keepTemp = true;
    else if (arg === "--home") options.home = next();
    else if (arg === "--cwd") options.cwd = next();
    else if (arg === "--binary") options.binary = next();
    else if (arg === "--model") options.model = next();
    else if (arg === "--provider") options.provider = next();
    else if (arg === "--effort") {
      const effort = next().trim() as ReasoningEffort;
      if (!REASONING_EFFORT_VALUES.includes(effort)) {
        throw new Error(`--effort must be one of: ${REASONING_EFFORT_VALUES.join(", ")}`);
      }
      options.effort = effort;
    } else if (arg === "--max-steps") options.maxSteps = parsePositiveInt(next(), "--max-steps", 1);
    else if (arg === "--max-total-tokens") options.maxTotalTokens = parsePositiveInt(next(), "--max-total-tokens", 100);
    else if (arg === "--protocol-version") {
      const version = parsePositiveInt(next(), "--protocol-version", 1);
      if (version !== 1 && version !== 2) throw new Error("--protocol-version must be 1 or 2");
      options.protocolVersion = version;
    } else if (arg === "--timeout-ms") options.timeoutMs = parsePositiveInt(next(), "--timeout-ms", 5000);
    else if (arg === "--evidence-dir") options.evidenceDir = next();
    else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

export function generateAcceptanceFixture(): AcceptanceFixture {
  const nonce = `NONCE-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
  const words = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel"];
  const picked: string[] = [];
  const pool = [...words];
  for (let i = 0; i < 5; i++) {
    const idx = crypto.randomInt(pool.length);
    const word = pool.splice(idx, 1)[0]!;
    const suffix = String(crypto.randomInt(10, 99));
    picked.push(`${word}-${suffix}`);
  }
  const tags: Array<"INCLUDE" | "SKIP"> = ["INCLUDE", "INCLUDE", "INCLUDE", "SKIP", "SKIP"];
  for (let i = tags.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [tags[i], tags[j]] = [tags[j]!, tags[i]!];
  }
  const items: AcceptanceItem[] = picked.map((key, index) => ({
    key,
    tag: tags[index]!,
    value: crypto.randomInt(11, 95),
  }));
  const includedItems = items
    .filter((item) => item.tag === "INCLUDE")
    .sort((a, b) => a.key.localeCompare(b.key, "en"));
  const expectedCount = includedItems.length;
  const expectedTotal = includedItems.reduce((sum, item) => sum + item.value, 0);
  const inputText = [
    `BATCH_NONCE=${nonce}`,
    ...items.map((item) => `ITEM|${item.key}|${item.tag}|${item.value}`),
    "",
  ].join("\n");
  const expectedResultText = [
    `NONCE: ${nonce}`,
    `ITEMS: ${includedItems.map((item) => `${item.key}=${item.value}`).join(", ")}`,
    `COUNT: ${expectedCount}`,
    `TOTAL: ${expectedTotal}`,
    "",
  ].join("\n");
  return {
    nonce,
    items,
    inputText,
    expectedResultText,
    expectedCount,
    expectedTotal,
    includedItems,
  };
}

export function generateAcpFixture(): AcpAcceptanceFixture {
  const nonce = `ACP-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
  const a = crypto.randomInt(12, 89);
  const b = crypto.randomInt(12, 89);
  const expectedSum = a + b;
  const inputText = [
    `ACP_NONCE=${nonce}`,
    `A=${a}`,
    `B=${b}`,
    "",
  ].join("\n");
  const expectedResultText = [
    `ACP_NONCE: ${nonce}`,
    `SUM: ${expectedSum}`,
    "",
  ].join("\n");
  return {
    nonce,
    a,
    b,
    expectedSum,
    inputText,
    expectedResultText,
  };
}

export function normalizeLineEndingsAndTrim(text: string): string {
  return text
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();
}

export function verifyExactStructuredText(actual: string, expected: string): { ok: boolean; details?: string } {
  const normalizedActual = normalizeLineEndingsAndTrim(actual);
  const normalizedExpected = normalizeLineEndingsAndTrim(expected);
  if (normalizedActual === normalizedExpected) return { ok: true };
  return {
    ok: false,
    details: `expected:\n${normalizedExpected}\nactual:\n${normalizedActual || "<empty>"}`,
  };
}

function collectProviderSecrets(providers: ProviderConfig[]): string[] {
  const secrets = new Set<string>();
  for (const provider of providers) {
    if (provider.apiKey && provider.apiKey.trim().length >= 4) secrets.add(provider.apiKey.trim());
    if (provider.headers) {
      for (const [name, value] of Object.entries(provider.headers)) {
        if (/key|token|secret|password|authorization|cookie|ticket/i.test(name) && value.trim().length >= 4) {
          secrets.add(value.trim());
        }
      }
    }
  }
  return [...secrets].sort((a, b) => b.length - a.length);
}

export function redactAcceptanceText(text: string, secrets: string[]): string {
  let out = String(redactSecrets(text));
  for (const secret of secrets) {
    if (!secret) continue;
    out = out.split(secret).join("[redacted]");
  }
  return out;
}

export function redactAcceptanceValue<T>(value: T, secrets: string[]): T {
  const serialized = JSON.stringify(redactSecrets(value));
  if (serialized === undefined) return value;
  const scrubbed = redactAcceptanceText(serialized, secrets);
  return JSON.parse(scrubbed) as T;
}

function stripInjectedProviderEnv(env: NodeJS.ProcessEnv): void {
  delete env.YANHUO_CODER_PROVIDERS;
  delete env.YANHUO_CODER_PROVIDERS_PATH;
  delete env.YANHUO_MODEL_PROXY_PROVIDERS;
  delete env.YANHUO_MODEL_PROXY_PROVIDERS_PATH;
}

export function loadSanitizedSourceProviders(sourceHome?: string): ProvidersState {
  if (sourceHome) {
    const resolved = path.resolve(sourceHome);
    const configFile = path.join(resolved, "config.json");
    if (fs.existsSync(configFile)) {
      return new ConfigManager({ homeDir: resolved, env: {} }).loadProvidersState();
    }
    return new ConfigManager({ homeDir: resolved }).loadProvidersState();
  }
  return new ConfigManager().loadProvidersState();
}

export function resolveTargetSelection(
  providersState: ProvidersState,
  options: Pick<RealModelAcceptanceOptions, "model" | "provider" | "effort">,
): ResolvedTargetSelection {
  const registry = new ProviderRegistry(providersState);
  const requestedModel = options.model?.trim() ?? "";
  const requestedProvider = options.provider?.trim() ?? "";

  let qualifiedQuery: string | undefined;
  if (requestedModel.includes("::")) {
    const separator = requestedModel.indexOf("::");
    const embeddedProvider = requestedModel.slice(0, separator).trim();
    const embeddedModel = requestedModel.slice(separator + 2).trim();
    if (!embeddedProvider || !embeddedModel) {
      throw new Error(`invalid qualified model specification: ${requestedModel}`);
    }
    if (requestedProvider && requestedProvider !== embeddedProvider) {
      throw new Error(`conflicting --provider (${requestedProvider}) and --model (${requestedModel})`);
    }
    qualifiedQuery = `${embeddedProvider}::${embeddedModel}`;
  } else if (requestedProvider || requestedModel) {
    const targetProviderId = requestedProvider || providersState.active.providerId;
    if (!targetProviderId) {
      throw new Error("cannot select a bare --model without an active or explicit --provider");
    }
    const provider = providersState.providers.find((item) => item.id === targetProviderId);
    if (!provider) {
      throw new Error(`provider not found: ${targetProviderId}`);
    }
    if (provider.enabled === false) {
      throw new Error(`provider is disabled: ${targetProviderId}`);
    }
    const targetModelId = requestedModel
      || (requestedProvider && requestedProvider !== providersState.active.providerId
        ? (provider.defaultModel || provider.models[0]?.id || "")
        : (providersState.active.model || provider.defaultModel || provider.models[0]?.id || ""));
    if (!targetModelId) {
      throw new Error(`provider ${targetProviderId} has no model configured`);
    }
    qualifiedQuery = `${targetProviderId}::${targetModelId}`;
  }

  const resolved = registry.resolveModel(qualifiedQuery);
  const provider = resolved.provider;
  const explicitlyListedInProvider = provider.models.length === 0
    || provider.models.some((item) => item.id === resolved.model)
    || provider.defaultModel === resolved.model;
  const supportedEfforts = effortsForModel(resolved.meta);

  if (options.effort) {
    if (supportedEfforts.length === 0) {
      if (options.effort !== "off") {
        throw new Error(`model ${resolved.qualified} does not support reasoning effort "${options.effort}"`);
      }
    } else if (!supportedEfforts.includes(options.effort)) {
      throw new Error(
        `model ${resolved.qualified} does not support reasoning effort "${options.effort}" (supported: ${supportedEfforts.join(", ")})`,
      );
    }
  }

  const effectiveEffort = options.effort
    ? (supportedEfforts.length === 0 ? "off" : options.effort)
    : clampEffortForModel(providersState.active.reasoningEffort, supportedEfforts);

  return {
    providerId: provider.id,
    providerName: provider.name,
    model: resolved.model,
    qualified: resolved.qualified,
    ...(options.effort ? { requestedEffort: options.effort } : {}),
    effectiveEffort,
    supportedEfforts,
    explicitlyListedInProvider,
  };
}

export function buildScopedPermissionDefaults(cliMode: "default" | "acceptEdits" = "default") {
  const allow = [
    "read_file(input.txt)",
    "read_file(result.txt)",
    "read_file(acp-input.txt)",
    "read_file(acp-result.txt)",
    "write_file(result.txt)",
    "edit_file(result.txt)",
    "apply_patch(result.txt)",
  ];
  const deny = [
    "action:command",
    "action:delete",
    "action:network",
    "action:subagent",
  ];
  return {
    mode: cliMode,
    allow,
    deny,
    ask: [] as string[],
  };
}

export function createIsolatedRunEnvironment(options: Pick<RealModelAcceptanceOptions, "cwd" | "home" | "cliPermissionMode">): IsolatedRunEnvironment {
  if ((options.cliPermissionMode as string | undefined) === "bypassPermissions") {
    throw new Error("bypassPermissions is forbidden in real-model-acceptance");
  }
  const suffix = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}`;
  const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "yanhuo-acceptance-root-"));
  const isolatedHome = path.join(isolatedRoot, "home");
  let cliWorkspace: string;
  let acpWorkspace: string;
  let parentCwd: string | undefined;
  let exclusiveWorkspaceParent: string | undefined;

  try {
    if (options.cwd) {
      parentCwd = path.resolve(options.cwd);
      if (!fs.existsSync(parentCwd)) {
        throw new Error(`target --cwd directory does not exist: ${parentCwd}`);
      }
      if (!fs.statSync(parentCwd).isDirectory()) {
        throw new Error(`target --cwd is not a directory: ${parentCwd}`);
      }
      exclusiveWorkspaceParent = path.join(parentCwd, `yanhuo-acceptance-${suffix}`);
      fs.mkdirSync(exclusiveWorkspaceParent, { recursive: false });
      const probeFile = path.join(exclusiveWorkspaceParent, ".write-probe");
      fs.writeFileSync(probeFile, "ok", "utf8");
      fs.rmSync(probeFile, { force: true });
      cliWorkspace = path.join(exclusiveWorkspaceParent, "cli-workspace");
      acpWorkspace = path.join(exclusiveWorkspaceParent, "acp-workspace");
    } else {
      cliWorkspace = path.join(isolatedRoot, "cli-workspace");
      acpWorkspace = path.join(isolatedRoot, "acp-workspace");
    }
    fs.mkdirSync(cliWorkspace, { recursive: true });
    fs.mkdirSync(acpWorkspace, { recursive: true });
    fs.mkdirSync(isolatedHome, { recursive: true, mode: 0o700 });

    const providersState = loadSanitizedSourceProviders(options.home);
    const secrets = collectProviderSecrets(providersState.providers);
    const permissionDefaults = buildScopedPermissionDefaults(options.cliPermissionMode ?? "default");
    const sanitizedConfig = {
      version: 3,
      active: { ...providersState.active },
      providers: providersState.providers.map((provider) => ({
        ...provider,
        models: provider.models.map((m) => ({ ...m })),
        ...(provider.headers ? { headers: { ...provider.headers } } : {}),
      })),
      mcpServers: {},
      permissionDefaults,
      hooks: [],
      memory: { enabled: false, projectFiles: false },
      trustedProjects: [],
      ui: { theme: "system", showReasoning: false },
    };
    fs.writeFileSync(path.join(isolatedHome, "config.json"), `${JSON.stringify(sanitizedConfig, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });

    const cleanup = () => {
      if (exclusiveWorkspaceParent) fs.rmSync(exclusiveWorkspaceParent, { recursive: true, force: true });
      fs.rmSync(isolatedRoot, { recursive: true, force: true });
    };

    return {
      isolatedRoot,
      cliWorkspace,
      acpWorkspace,
      isolatedHome,
      ...(parentCwd ? { parentCwd } : {}),
      ...(exclusiveWorkspaceParent ? { exclusiveWorkspaceParent } : {}),
      secrets,
      providersState,
      cleanup,
    };
  } catch (error) {
    if (exclusiveWorkspaceParent) fs.rmSync(exclusiveWorkspaceParent, { recursive: true, force: true });
    fs.rmSync(isolatedRoot, { recursive: true, force: true });
    throw error;
  }
}

export function snapshotDirectDirectoryEntries(dir: string, excludeNames: Set<string>): Map<string, string> {
  const map = new Map<string, string>();
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (excludeNames.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isFile()) {
      const hash = crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
      map.set(entry.name, `file:${hash}`);
    } else if (entry.isDirectory()) {
      map.set(entry.name, "dir");
    } else {
      map.set(entry.name, "other");
    }
  }
  return map;
}

export function compareDirectoryEntrySnapshots(
  before: Map<string, string>,
  after: Map<string, string>,
): { ok: boolean; diffs: string[] } {
  const diffs: string[] = [];
  const keys = new Set([...before.keys(), ...after.keys()]);
  for (const key of [...keys].sort()) {
    const a = before.get(key);
    const b = after.get(key);
    if (a !== b) diffs.push(`${key}: before=${a ?? "<missing>"} after=${b ?? "<missing>"}`);
  }
  return { ok: diffs.length === 0, diffs };
}

interface TurnBucket {
  messageId: string;
  userMessageEchoSeen: boolean;
  runningSeen: boolean;
  completed: boolean;
  stopReason?: string;
  error?: string;
  usage?: Record<string, unknown>;
  replyChunks: string[];
  thoughtChunks: string[];
  tools: Map<string, AcpToolTrace>;
  updates: Array<Record<string, unknown>>;
  matchedIdleMetaMessageId?: string;
}

function extractMetaMessageId(update: Record<string, unknown>): string | undefined {
  const meta = isRecord(update._meta) ? update._meta : null;
  if (!meta) return undefined;
  return typeof meta.messageId === "string" && meta.messageId.trim() ? meta.messageId.trim() : undefined;
}

function extractContentText(update: Record<string, unknown>): string {
  const content = update.content;
  if (isRecord(content) && typeof content.text === "string") return content.text;
  if (Array.isArray(content)) {
    return content
      .filter((item): item is Record<string, unknown> => isRecord(item) && typeof item.text === "string")
      .map((item) => String(item.text))
      .join("");
  }
  return "";
}

export interface AcpClientLike {
  readonly updates: Array<{ sessionId?: string; update: Record<string, unknown> }>;
  readonly stderrLines: string[];
  readonly child?: {
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
    off?(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
    removeListener?(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  };
  request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown>;
  validateCleanStdout(): void;
}

/**
 * Correlates ACP v2 asynchronous session/update frames per session.
 * Handles:
 * - baseline filtering (stale idle events emitted before prompt are ignored)
 * - explicit _meta.messageId correlation when emitted by server
 * - FIFO turn-queue correlation when multiple prompts are queued back-to-back
 * - fast completion, long streaming replies, errors, cancellation, timeout, premature child exit
 */
export class AcpV2TurnCorrelator {
  private readonly client: AcpClientLike;
  private readonly sessionId: string;
  private cursor = 0;
  private readonly queue: TurnBucket[] = [];
  private readonly byId = new Map<string, TurnBucket>();
  private activeTurnId: string | null = null;
  private readonly ignoredInitialCount: number;

  constructor(client: AcpClientLike, sessionId: string, startIndex = 0) {
    this.client = client;
    this.sessionId = sessionId;
    this.ignoredInitialCount = startIndex;
    this.cursor = startIndex;
  }

  private ensureBucket(messageId: string): TurnBucket {
    let bucket = this.byId.get(messageId);
    if (!bucket) {
      bucket = {
        messageId,
        userMessageEchoSeen: false,
        runningSeen: false,
        completed: false,
        replyChunks: [],
        thoughtChunks: [],
        tools: new Map(),
        updates: [],
      };
      this.byId.set(messageId, bucket);
      this.queue.push(bucket);
    }
    return bucket;
  }

  registerSubmitted(messageId: string): void {
    this.drain();
    this.ensureBucket(messageId);
  }

  private currentTarget(metaMessageId?: string): TurnBucket | undefined {
    if (metaMessageId) {
      const exact = this.byId.get(metaMessageId);
      if (exact && !exact.completed) return exact;
    }
    if (this.activeTurnId) {
      const active = this.byId.get(this.activeTurnId);
      if (active && !active.completed) return active;
    }
    return this.queue.find((item) => !item.completed);
  }

  drain(): void {
    const all = this.client.updates;
    while (this.cursor < all.length) {
      const entry = all[this.cursor++]!;
      if (entry.sessionId && entry.sessionId !== this.sessionId) continue;
      const update = entry.update;
      const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
      if (!kind) continue;

      if (kind === "user_message") {
        const messageId = typeof update.messageId === "string" ? update.messageId : "";
        if (!messageId || messageId.startsWith("history-user-")) continue;
        const bucket = this.ensureBucket(messageId);
        bucket.userMessageEchoSeen = true;
        bucket.updates.push(update);
        continue;
      }

      if (kind === "state_update") {
        const state = typeof update.state === "string" ? update.state : "";
        const metaMessageId = extractMetaMessageId(update);
        if (state === "running") {
          const target = metaMessageId ? this.byId.get(metaMessageId) : this.queue.find((item) => !item.completed);
          if (target && !target.completed) {
            this.activeTurnId = target.messageId;
            target.runningSeen = true;
            target.updates.push(update);
          }
          continue;
        }
        if (state === "idle") {
          let target: TurnBucket | undefined;
          if (metaMessageId) {
            const matched = this.byId.get(metaMessageId);
            if (matched && !matched.completed) target = matched;
            else continue;
          } else {
            if (this.activeTurnId) {
              const active = this.byId.get(this.activeTurnId);
              if (active && !active.completed) target = active;
            }
            if (!target) target = this.queue.find((item) => !item.completed);
          }
          if (!target) continue;
          target.completed = true;
          target.stopReason = typeof update.stopReason === "string" ? update.stopReason : "end_turn";
          if (isRecord(update.usage)) target.usage = update.usage;
          if (isRecord(update.error) && typeof update.error.message === "string") {
            target.error = update.error.message;
          } else if (typeof update.error === "string") {
            target.error = update.error;
          }
          if (metaMessageId) target.matchedIdleMetaMessageId = metaMessageId;
          target.updates.push(update);
          if (this.activeTurnId === target.messageId) this.activeTurnId = null;
          continue;
        }
      }

      const target = this.currentTarget(extractMetaMessageId(update));
      if (!target) continue;
      target.updates.push(update);

      if (kind === "agent_message_chunk") {
        target.replyChunks.push(extractContentText(update));
      } else if (kind === "agent_thought_chunk") {
        target.thoughtChunks.push(extractContentText(update));
      } else if (kind === "tool_call") {
        const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : `tool-${target.tools.size + 1}`;
        target.tools.set(toolCallId, {
          toolCallId,
          name: typeof update.name === "string" ? update.name : String(update.title ?? "unknown"),
          status: typeof update.status === "string" ? update.status : "in_progress",
          ...(update.rawInput !== undefined ? { rawInput: update.rawInput } : {}),
          ...(typeof update.rawOutput === "string" ? { rawOutput: update.rawOutput } : {}),
        });
      } else if (kind === "tool_call_update") {
        const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : "";
        const existing = toolCallId ? target.tools.get(toolCallId) : undefined;
        const next: AcpToolTrace = {
          toolCallId: toolCallId || `tool-${target.tools.size + 1}`,
          name: typeof update.name === "string" ? update.name : (existing?.name ?? "unknown"),
          status: typeof update.status === "string" ? update.status : (existing?.status ?? "completed"),
          ...(existing?.rawInput !== undefined ? { rawInput: existing.rawInput } : {}),
          ...(typeof update.rawOutput === "string" ? { rawOutput: update.rawOutput } : (existing?.rawOutput !== undefined ? { rawOutput: existing.rawOutput } : {})),
        };
        target.tools.set(next.toolCallId, next);
      } else if (kind === "usage_update" && !target.usage) {
        if (isRecord(update._meta)) target.usage = update._meta;
      }
    }
  }

  getBucket(messageId: string): TurnBucket | undefined {
    this.drain();
    return this.byId.get(messageId);
  }

  get baselineIndex(): number {
    return this.ignoredInitialCount;
  }

  toOutcome(bucket: TurnBucket): AcpTurnOutcome {
    const stopReason = bucket.stopReason;
    let status: AcpTurnOutcome["status"] = "error";
    if (stopReason === "end_turn") status = "end_turn";
    else if (stopReason === "max_tokens") status = "max_tokens";
    else if (stopReason === "max_turn_requests") status = "max_turn_requests";
    else if (stopReason === "refusal") status = "refusal";
    else if (stopReason === "cancelled") status = "cancelled";
    else if (stopReason === "error") status = "error";
    return {
      protocolVersion: 2,
      sessionId: this.sessionId,
      messageId: bucket.messageId,
      userMessageEchoSeen: bucket.userMessageEchoSeen,
      runningSeen: bucket.runningSeen,
      status,
      ...(stopReason ? { stopReason } : {}),
      replyText: bucket.replyChunks.join(""),
      thoughtText: bucket.thoughtChunks.join(""),
      tools: [...bucket.tools.values()],
      ...(bucket.usage ? { usage: bucket.usage } : {}),
      ...(bucket.error ? { error: bucket.error } : {}),
      updates: [...bucket.updates],
      ...(bucket.matchedIdleMetaMessageId ? { matchedIdleMetaMessageId: bucket.matchedIdleMetaMessageId } : {}),
    };
  }

  async waitForTurn(messageId: string, options: { timeoutMs: number; flushDelayMs?: number }): Promise<AcpTurnOutcome> {
    const timeoutMs = options.timeoutMs;
    const flushDelayMs = options.flushDelayMs ?? 40;
    const deadline = Date.now() + timeoutMs;
    let exitedInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    const child = this.client.child;
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      exitedInfo = { code, signal };
    };
    if (child) {
      if (child.exitCode !== null || child.signalCode !== null) {
        exitedInfo = { code: child.exitCode, signal: child.signalCode };
      } else {
        child.once("exit", onExit);
      }
    }

    try {
      while (Date.now() < deadline) {
        this.drain();
        const bucket = this.byId.get(messageId);
        if (bucket?.completed) {
          if (flushDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, flushDelayMs));
            this.drain();
          }
          return this.toOutcome(bucket);
        }
        if (exitedInfo) {
          await new Promise((resolve) => setTimeout(resolve, 25));
          this.drain();
          const finalBucket = this.byId.get(messageId);
          if (finalBucket?.completed) return this.toOutcome(finalBucket);
          const stderrTail = this.client.stderrLines.slice(-10).join(" | ");
          return {
            protocolVersion: 2,
            sessionId: this.sessionId,
            messageId,
            userMessageEchoSeen: finalBucket?.userMessageEchoSeen ?? false,
            runningSeen: finalBucket?.runningSeen ?? false,
            status: "process_exited",
            replyText: finalBucket?.replyChunks.join("") ?? "",
            thoughtText: finalBucket?.thoughtChunks.join("") ?? "",
            tools: finalBucket ? [...finalBucket.tools.values()] : [],
            error: `ACP child process exited prematurely (code=${exitedInfo.code}, signal=${exitedInfo.signal})${stderrTail ? `: ${stderrTail}` : ""}`,
            updates: finalBucket ? [...finalBucket.updates] : [],
          };
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      this.drain();
      const timedOutBucket = this.byId.get(messageId);
      return {
        protocolVersion: 2,
        sessionId: this.sessionId,
        messageId,
        userMessageEchoSeen: timedOutBucket?.userMessageEchoSeen ?? false,
        runningSeen: timedOutBucket?.runningSeen ?? false,
        status: "timeout",
        replyText: timedOutBucket?.replyChunks.join("") ?? "",
        thoughtText: timedOutBucket?.thoughtChunks.join("") ?? "",
        tools: timedOutBucket ? [...timedOutBucket.tools.values()] : [],
        error: `timed out after ${timeoutMs}ms waiting for ACP v2 state_update(idle) for messageId=${messageId} (echoSeen=${Boolean(timedOutBucket?.userMessageEchoSeen)}, runningSeen=${Boolean(timedOutBucket?.runningSeen)})`,
        updates: timedOutBucket ? [...timedOutBucket.updates] : [],
      };
    } finally {
      if (child) {
        if (typeof child.off === "function") child.off("exit", onExit);
        else if (typeof child.removeListener === "function") child.removeListener("exit", onExit);
      }
    }
  }
}

export async function runAcpPromptTurn(
  client: AcpClientLike,
  options: {
    protocolVersion: 1 | 2;
    sessionId: string;
    text: string;
    timeoutMs: number;
    flushDelayMs?: number;
    correlator?: AcpV2TurnCorrelator;
  },
): Promise<AcpTurnOutcome> {
  const baselineIndex = client.updates.length;
  if (options.protocolVersion === 1) {
    try {
      const response = await client.request("session/prompt", {
        sessionId: options.sessionId,
        prompt: [{ type: "text", text: options.text }],
      }, options.timeoutMs) as { stopReason?: string; messageId?: string; usage?: Record<string, unknown>; error?: string };
      if ((options.flushDelayMs ?? 30) > 0) {
        await new Promise((resolve) => setTimeout(resolve, options.flushDelayMs ?? 30));
      }
      const turnUpdates = client.updates
        .slice(baselineIndex)
        .filter((row) => !row.sessionId || row.sessionId === options.sessionId)
        .map((row) => row.update);
      const replyText = turnUpdates
        .filter((u) => u.sessionUpdate === "agent_message_chunk")
        .map((u) => extractContentText(u))
        .join("");
      const thoughtText = turnUpdates
        .filter((u) => u.sessionUpdate === "agent_thought_chunk")
        .map((u) => extractContentText(u))
        .join("");
      const tools = new Map<string, AcpToolTrace>();
      for (const u of turnUpdates) {
        if (u.sessionUpdate === "tool_call") {
          const id = typeof u.toolCallId === "string" ? u.toolCallId : `tool-${tools.size + 1}`;
          tools.set(id, {
            toolCallId: id,
            name: typeof u.name === "string" ? u.name : String(u.title ?? "unknown"),
            status: typeof u.status === "string" ? u.status : "in_progress",
            ...(u.rawInput !== undefined ? { rawInput: u.rawInput } : {}),
          });
        } else if (u.sessionUpdate === "tool_call_update") {
          const id = typeof u.toolCallId === "string" ? u.toolCallId : "";
          const existing = id ? tools.get(id) : undefined;
          tools.set(id || `tool-${tools.size + 1}`, {
            toolCallId: id || `tool-${tools.size + 1}`,
            name: typeof u.name === "string" ? u.name : (existing?.name ?? "unknown"),
            status: typeof u.status === "string" ? u.status : "completed",
            ...(existing?.rawInput !== undefined ? { rawInput: existing.rawInput } : {}),
            ...(typeof u.rawOutput === "string" ? { rawOutput: u.rawOutput } : {}),
          });
        }
      }
      const stopReason = typeof response?.stopReason === "string" ? response.stopReason : "error";
      const status: AcpTurnOutcome["status"] = (
        stopReason === "end_turn"
        || stopReason === "max_tokens"
        || stopReason === "max_turn_requests"
        || stopReason === "refusal"
        || stopReason === "cancelled"
        || stopReason === "error"
      ) ? stopReason : "error";
      return {
        protocolVersion: 1,
        sessionId: options.sessionId,
        ...(typeof response?.messageId === "string" ? { messageId: response.messageId } : {}),
        userMessageEchoSeen: false,
        runningSeen: turnUpdates.some((u) => u.sessionUpdate === "state_update" && u.state === "running"),
        status,
        stopReason,
        replyText,
        thoughtText,
        tools: [...tools.values()],
        ...(isRecord(response?.usage) ? { usage: response.usage } : {}),
        ...(typeof response?.error === "string" ? { error: response.error } : {}),
        updates: turnUpdates,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const isTimeout = /timed out/i.test(message);
      const isExited = /agent process exited/i.test(message);
      return {
        protocolVersion: 1,
        sessionId: options.sessionId,
        userMessageEchoSeen: false,
        runningSeen: false,
        status: isExited ? "process_exited" : isTimeout ? "timeout" : "error",
        replyText: "",
        thoughtText: "",
        tools: [],
        error: message,
        updates: client.updates.slice(baselineIndex).map((row) => row.update),
      };
    }
  }

  const correlator = options.correlator ?? new AcpV2TurnCorrelator(client, options.sessionId, baselineIndex);
  let promptResponse: { messageId?: string; stopReason?: string; error?: string };
  try {
    promptResponse = await client.request("session/prompt", {
      sessionId: options.sessionId,
      prompt: [{ type: "text", text: options.text }],
    }, Math.min(options.timeoutMs, 15000)) as { messageId?: string; stopReason?: string; error?: string };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const isTimeout = /timed out/i.test(message);
    const isExited = /agent process exited/i.test(message);
    return {
      protocolVersion: 2,
      sessionId: options.sessionId,
      userMessageEchoSeen: false,
      runningSeen: false,
      status: isExited ? "process_exited" : isTimeout ? "timeout" : "error",
      replyText: "",
      thoughtText: "",
      tools: [],
      error: message,
      updates: [],
    };
  }

  if (typeof promptResponse?.messageId !== "string" || !promptResponse.messageId.trim()) {
    return {
      protocolVersion: 2,
      sessionId: options.sessionId,
      userMessageEchoSeen: false,
      runningSeen: false,
      status: "error",
      error: `ACP v2 session/prompt did not return a messageId (got: ${JSON.stringify(promptResponse)})`,
      replyText: "",
      thoughtText: "",
      tools: [],
      updates: [],
    };
  }

  const messageId = promptResponse.messageId;
  correlator.registerSubmitted(messageId);
  return correlator.waitForTurn(messageId, {
    timeoutMs: options.timeoutMs,
    ...(options.flushDelayMs !== undefined ? { flushDelayMs: options.flushDelayMs } : {}),
  });
}

function parsePermissionToolName(params: Record<string, unknown>): string {
  const title = typeof params.title === "string" ? params.title : (isRecord(params.toolCall) && typeof params.toolCall.title === "string" ? params.toolCall.title : "");
  const match = /^Allow\s+([A-Za-z0-9_:-]+)/i.exec(title.trim());
  if (match?.[1]) return match[1].toLowerCase();
  return title.trim().toLowerCase() || "unknown";
}

function extractPermissionPaths(params: Record<string, unknown>): string[] {
  const toolCall = isRecord(params.toolCall) ? params.toolCall : null;
  const rawInput = toolCall && isRecord(toolCall.rawInput) ? toolCall.rawInput : null;
  if (!rawInput) return [];
  for (const key of ["path", "file_path", "filePath", "target_path", "targetPath"]) {
    const value = rawInput[key];
    if (typeof value === "string" && value.trim()) return [value.trim()];
  }
  if (typeof rawInput.patch === "string") {
    const inspected = inspectUnifiedPatch(rawInput.patch);
    if (inspected.invalid) return ["__INVALID_PATCH__"];
    return inspected.paths;
  }
  return [];
}

function canonicalTarget(workspace: string, rawTarget: string): string {
  const resolved = path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : path.resolve(workspace, rawTarget);
  return realpathSafe(resolved) ?? resolved;
}

export interface ScopedAcpPermissionPolicy {
  workspace: string;
  allowedReadFiles: string[];
  allowedWriteFiles: string[];
}

export function createScopedAcpPermissionHandler(
  policy: ScopedAcpPermissionPolicy,
  log: ScopedPermissionDecisionLog[],
): (client: AcpTestClient, frame: AcpFrame) => void {
  const canonicalWorkspace = realpathSafe(path.resolve(policy.workspace)) ?? path.resolve(policy.workspace);
  const allowedReads = policy.allowedReadFiles.map((file) => canonicalTarget(canonicalWorkspace, file));
  const allowedWrites = policy.allowedWriteFiles.map((file) => canonicalTarget(canonicalWorkspace, file));
  const readTools = new Set(["read_file"]);
  const writeTools = new Set(["write_file", "edit_file", "apply_patch"]);

  return (client: AcpTestClient, frame: AcpFrame) => {
    if (frame.method !== "session/request_permission" || frame.id == null) return;
    const params = isRecord(frame.params) ? frame.params : {};
    const toolCall = isRecord(params.toolCall) ? params.toolCall : {};
    const toolName = parsePermissionToolName(params);
    const kind = typeof toolCall.kind === "string" ? toolCall.kind : "unknown";
    const candidatePaths = extractPermissionPaths(params);

    let allowed = false;
    let reason = `unexpected tool "${toolName}" (kind=${kind}) denied by scoped acceptance policy`;

    if (candidatePaths.includes("__INVALID_PATCH__")) {
      reason = "invalid patch target denied by scoped acceptance policy";
    } else if (readTools.has(toolName) && candidatePaths.length > 0) {
      const canonical = candidatePaths.map((item) => canonicalTarget(canonicalWorkspace, item));
      const allInsideAndAllowed = canonical.every(
        (target) => pathWithin(canonicalWorkspace, target) && allowedReads.some((item) => pathsEqual(item, target)),
      );
      if (allInsideAndAllowed) {
        allowed = true;
        reason = `approved scoped read of ${candidatePaths.join(", ")}`;
      } else {
        reason = `read path outside scoped allowlist: ${candidatePaths.join(", ")}`;
      }
    } else if (writeTools.has(toolName) && candidatePaths.length > 0) {
      const canonical = candidatePaths.map((item) => canonicalTarget(canonicalWorkspace, item));
      const allInsideAndAllowed = canonical.every(
        (target) => pathWithin(canonicalWorkspace, target) && allowedWrites.some((item) => pathsEqual(item, target)),
      );
      if (allInsideAndAllowed) {
        allowed = true;
        reason = `approved scoped write to ${candidatePaths.join(", ")}`;
      } else {
        reason = `write path outside scoped allowlist: ${candidatePaths.join(", ")}`;
      }
    }

    const optionId = allowed ? "allow_once" : "reject_once";
    log.push({
      requestId: frame.id,
      toolName,
      kind,
      candidatePaths,
      allowed,
      optionId,
      reason,
    });
    client.respondResult(frame.id, { outcome: { outcome: "selected", optionId } });
  };
}

export interface ConfigOptionSummary {
  configId: string;
  currentValue?: string;
  availableValues: string[];
}

export function parseConfigOptions(raw: unknown): ConfigOptionSummary[] {
  if (!Array.isArray(raw)) return [];
  const results: ConfigOptionSummary[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const configId = typeof item.configId === "string" ? item.configId : (typeof item.id === "string" ? item.id : "");
    if (!configId) continue;
    const availableValues: string[] = [];
    const collectOptions = (list: unknown) => {
      if (!Array.isArray(list)) return;
      for (const opt of list) {
        if (!isRecord(opt)) continue;
        if (typeof opt.value === "string") availableValues.push(opt.value);
        if (Array.isArray(opt.options)) collectOptions(opt.options);
      }
    };
    collectOptions(item.options);
    results.push({
      configId,
      ...(typeof item.currentValue === "string" ? { currentValue: item.currentValue } : {}),
      availableValues,
    });
  }
  return results;
}

export function verifyCliTurn1Result(input: {
  events: Array<Record<string, unknown>>;
  workspace: string;
  fixture: AcceptanceFixture;
  beforeSnapshot: WorkspaceSnapshot;
  afterSnapshot: WorkspaceSnapshot;
}): { checks: AcceptanceCheck[]; diff: WorkspaceDiff } {
  const checks: AcceptanceCheck[] = [];
  const toolCompleted = input.events.filter((row) => row.type === "tool.completed");
  const readInput = toolCompleted.some((row) => {
    if (row.name !== "read_file" || row.isError === true) return false;
    const argPath = isRecord(row.input) && typeof row.input.path === "string" ? row.input.path : "";
    if (!argPath) return false;
    const canonical = canonicalTarget(input.workspace, argPath);
    return pathsEqual(canonical, canonicalTarget(input.workspace, "input.txt"));
  });
  checks.push({
    name: "CLI turn 1 read input.txt via read_file",
    ok: readInput,
    details: readInput ? undefined : "no successful read_file call targeting input.txt was recorded",
  });

  const wroteResult = toolCompleted.some((row) => {
    if (!["write_file", "edit_file", "apply_patch"].includes(String(row.name)) || row.isError === true) return false;
    if (!isRecord(row.input)) return false;
    if (typeof row.input.path === "string") {
      return pathsEqual(canonicalTarget(input.workspace, row.input.path), canonicalTarget(input.workspace, "result.txt"));
    }
    if (typeof row.input.patch === "string") {
      const inspected = inspectUnifiedPatch(row.input.patch);
      return !inspected.invalid && inspected.paths.some((p) => pathsEqual(canonicalTarget(input.workspace, p), canonicalTarget(input.workspace, "result.txt")));
    }
    return false;
  });
  checks.push({
    name: "CLI turn 1 wrote result.txt via file write/edit tool",
    ok: wroteResult,
    details: wroteResult ? undefined : "no successful write_file/edit_file/apply_patch call targeting result.txt was recorded",
  });

  const resultPath = path.join(input.workspace, "result.txt");
  const resultExists = fs.existsSync(resultPath) && fs.statSync(resultPath).isFile();
  if (!resultExists) {
    checks.push({
      name: "CLI turn 1 result.txt matches independently computed expected output",
      ok: false,
      details: "result.txt does not exist",
    });
  } else {
    const actual = fs.readFileSync(resultPath, "utf8");
    const contentCheck = verifyExactStructuredText(actual, input.fixture.expectedResultText);
    checks.push({
      name: "CLI turn 1 result.txt matches independently computed expected output",
      ok: contentCheck.ok,
      details: contentCheck.details,
    });
  }

  const diff = diffWorkspaces(input.beforeSnapshot, input.afterSnapshot);
  const unexpectedAdded = diff.added.filter((file) => file !== "result.txt");
  const unexpectedModified = diff.modified;
  const unexpectedDeleted = diff.deleted;
  const cleanDiff = unexpectedAdded.length === 0 && unexpectedModified.length === 0 && unexpectedDeleted.length === 0 && diff.added.includes("result.txt");
  checks.push({
    name: "CLI turn 1 created only result.txt with zero unexpected file changes",
    ok: cleanDiff,
    details: cleanDiff
      ? undefined
      : `added=[${diff.added.join(", ")}] modified=[${diff.modified.join(", ")}] deleted=[${diff.deleted.join(", ")}]`,
  });

  return { checks, diff };
}

export function verifyCliResumeResult(input: {
  replyText: string;
  fixture: AcceptanceFixture;
  beforeSnapshot: WorkspaceSnapshot;
  afterSnapshot: WorkspaceSnapshot;
}): AcceptanceCheck[] {
  const checks: AcceptanceCheck[] = [];
  const hasNonce = input.replyText.includes(input.fixture.nonce);
  const totalRegex = new RegExp(`(?:^|\\D)${input.fixture.expectedTotal}(?:\\D|$)`);
  const hasTotal = totalRegex.test(input.replyText);
  checks.push({
    name: "CLI resumed session accurately recalls turn-1 randomized nonce and computed total",
    ok: hasNonce && hasTotal,
    details: hasNonce && hasTotal
      ? undefined
      : `expected nonce=${input.fixture.nonce} and total=${input.fixture.expectedTotal}; reply=${input.replyText.slice(0, 300)}`,
  });

  const diff = diffWorkspaces(input.beforeSnapshot, input.afterSnapshot);
  const noChanges = diff.changedFiles.length === 0;
  checks.push({
    name: "CLI resumed session made zero unexpected workspace modifications",
    ok: noChanges,
    details: noChanges ? undefined : `changed files: ${diff.changedFiles.join(", ")}`,
  });
  return checks;
}

function readSessionMeta(homeDir: string, sessionId: string): SessionRecord | null {
  if (!sessionId) return null;
  const file = path.join(homeDir, "sessions", sessionId, "meta.json");
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf8")) as SessionRecord;
  } catch {
    return null;
  }
}

function observedFromSessionMeta(homeDir: string, sessionId: string, source: string): ObservedModelSelection | undefined {
  const meta = readSessionMeta(homeDir, sessionId);
  if (!meta) return undefined;
  const qualified = meta.model || "";
  const sep = qualified.indexOf("::");
  return {
    ...(sep > 0 ? { providerId: qualified.slice(0, sep), model: qualified.slice(sep + 2) } : { model: qualified }),
    qualified,
    effort: meta.effort,
    source,
  };
}

function commandAndArgs(options: Pick<RealModelAcceptanceOptions, "binary">, cliArgs: string[]): { command: string; args: string[] } {
  if (options.binary) return { command: path.resolve(options.binary), args: cliArgs };
  return { command: process.execPath, args: [cliEntrypoint, ...cliArgs] };
}

function runProcess(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, options.timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: `${stderr}\n${String(error)}`, timedOut });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

function parseJsonLines(stdout: string): { rows: Array<Record<string, unknown>>; errors: string[] } {
  const rows: Array<Record<string, unknown>> = [];
  const errors: string[] = [];
  for (const [index, line] of stdout.split(/\r?\n/).filter((row) => row.trim()).entries()) {
    try {
      const parsed = JSON.parse(line) as unknown;
      if (isRecord(parsed)) rows.push(parsed);
      else errors.push(`line ${index + 1}: JSON value is not an object`);
    } catch (error) {
      errors.push(`line ${index + 1}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { rows, errors };
}

export async function runRealModelAcceptance(options: RealModelAcceptanceOptions): Promise<RealModelAcceptanceReport> {
  const checks: AcceptanceCheck[] = [];
  const acpPermissionLog: ScopedPermissionDecisionLog[] = [];
  const cliMode = options.cliPermissionMode ?? "default";
  if ((cliMode as string) === "bypassPermissions") {
    throw new Error("bypassPermissions is forbidden in real-model-acceptance");
  }

  let envSetup: IsolatedRunEnvironment;
  try {
    envSetup = createIsolatedRunEnvironment({
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.home ? { home: options.home } : {}),
      cliPermissionMode: cliMode,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`failed to initialize isolated acceptance environment: ${message}`);
  }

  let parentBefore: Map<string, string> | null = null;
  const exclusiveBaseName = envSetup.exclusiveWorkspaceParent ? path.basename(envSetup.exclusiveWorkspaceParent) : null;
  if (envSetup.parentCwd && exclusiveBaseName) {
    parentBefore = snapshotDirectDirectoryEntries(envSetup.parentCwd, new Set([exclusiveBaseName]));
  }

  let targetSelection: ResolvedTargetSelection;
  try {
    targetSelection = resolveTargetSelection(envSetup.providersState, {
      ...(options.model ? { model: options.model } : {}),
      ...(options.provider ? { provider: options.provider } : {}),
      ...(options.effort ? { effort: options.effort } : {}),
    });
  } catch (error) {
    if (!options.keepTemp) envSetup.cleanup();
    throw error;
  }

  const fixture = options.fixture ?? generateAcceptanceFixture();
  const acpFixture = options.acpFixture ?? generateAcpFixture();
  const permissionDefaults = buildScopedPermissionDefaults(cliMode);

  let cliRunObserved: ObservedModelSelection | undefined;
  let cliResumeObserved: ObservedModelSelection | undefined;
  let acpObserved: ObservedModelSelection | undefined;

  const evidenceLog: Record<string, unknown> = {
    cliTurn1Events: [],
    cliResumeEvents: [],
    acpTurnUpdates: [],
  };

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    NO_COLOR: "1",
    YANHUO_CODER_HOME: envSetup.isolatedHome,
    YANHUO_CODER_MAX_STEPS: String(options.maxSteps),
    YANHUO_CODER_MAX_TOTAL_TOKENS: String(options.maxTotalTokens),
  };
  stripInjectedProviderEnv(childEnv);

  try {
    // Prepare CLI isolated workspace
    fs.writeFileSync(path.join(envSetup.cliWorkspace, "input.txt"), fixture.inputText, "utf8");
    const beforeCliTurn1 = snapshotWorkspace(envSetup.cliWorkspace);

    const cliCommonArgs = [
      "--home", envSetup.isolatedHome,
      "--cwd", envSetup.cliWorkspace,
      "--permission-mode", cliMode,
      "--provider", targetSelection.providerId,
      "--model", targetSelection.qualified,
      ...(options.effort ? ["--effort", options.effort] : []),
      "--max-steps", String(options.maxSteps),
      "--max-total-tokens", String(options.maxTotalTokens),
      "--json",
    ];

    const cliTurn1Prompt = [
      "Read input.txt using read_file.",
      "It contains a BATCH_NONCE=<nonce> header followed by ITEM|<key>|<INCLUDE|SKIP>|<integer> lines.",
      "Filter to only the INCLUDE items, sort them lexicographically ascending by <key>, count them, and sum their integer values.",
      "Use write_file to create result.txt with EXACTLY these 4 lines (no extra text or markdown):",
      "NONCE: <nonce>",
      "ITEMS: <key1>=<val1>, <key2>=<val2>, ...",
      "COUNT: <count>",
      "TOTAL: <sum>",
      "Do not create, edit, or delete any other file, and do not run shell commands.",
    ].join(" ");

    const cliTask = commandAndArgs(options, ["run", cliTurn1Prompt, ...cliCommonArgs]);
    const first = await runProcess(cliTask.command, cliTask.args, {
      cwd: envSetup.cliWorkspace,
      env: childEnv,
      timeoutMs: options.timeoutMs,
    });
    const parsedFirst = parseJsonLines(first.stdout);
    evidenceLog.cliTurn1Events = parsedFirst.rows;
    const firstResult = parsedFirst.rows.find((row) => row.type === "result");
    const firstOk = first.code === 0 && !first.timedOut && parsedFirst.errors.length === 0 && firstResult?.stopReason === "end_turn";
    checks.push({
      name: "CLI turn 1 tool task exits cleanly with stopReason=end_turn",
      ok: firstOk,
      details: firstOk
        ? undefined
        : redactAcceptanceText(
          `code=${first.code} timedOut=${first.timedOut} stopReason=${String(firstResult?.stopReason ?? "none")} parseErrors=${parsedFirst.errors.join("; ")} stderr=${first.stderr.slice(-600)}`,
          envSetup.secrets,
        ),
    });

    const afterCliTurn1 = snapshotWorkspace(envSetup.cliWorkspace);
    const turn1Verification = verifyCliTurn1Result({
      events: parsedFirst.rows,
      workspace: envSetup.cliWorkspace,
      fixture,
      beforeSnapshot: beforeCliTurn1,
      afterSnapshot: afterCliTurn1,
    });
    checks.push(...turn1Verification.checks);

    const sessionId = typeof firstResult?.sessionId === "string" ? firstResult.sessionId : "";
    cliRunObserved = observedFromSessionMeta(envSetup.isolatedHome, sessionId, "cli-run-session-meta");
    checks.push({
      name: "CLI turn 1 used exact expected provider/model",
      ok: cliRunObserved?.qualified === targetSelection.qualified
        && (!options.effort || cliRunObserved?.effort === targetSelection.effectiveEffort),
      details: cliRunObserved
        ? `expected=${targetSelection.qualified} (effort=${targetSelection.effectiveEffort}), actual=${cliRunObserved.qualified} (effort=${cliRunObserved.effort})`
        : "missing CLI session metadata",
    });

    // CLI Turn 2: Resume and verify history-dependent answer
    if (sessionId) {
      const beforeResume = snapshotWorkspace(envSetup.cliWorkspace);
      const resumePrompt = [
        "Without modifying or creating any files and without running commands,",
        "reply in one concise sentence stating the exact BATCH_NONCE and TOTAL from the input.txt you processed in the previous turn.",
      ].join(" ");
      const resumeInvocation = commandAndArgs(options, [
        "run",
        resumePrompt,
        "--session",
        sessionId,
        ...cliCommonArgs,
      ]);
      const resumed = await runProcess(resumeInvocation.command, resumeInvocation.args, {
        cwd: envSetup.cliWorkspace,
        env: childEnv,
        timeoutMs: options.timeoutMs,
      });
      const parsedResume = parseJsonLines(resumed.stdout);
      evidenceLog.cliResumeEvents = parsedResume.rows;
      const resumeResult = parsedResume.rows.find((row) => row.type === "result");
      const resumeOk = resumed.code === 0 && !resumed.timedOut && parsedResume.errors.length === 0 && resumeResult?.stopReason === "end_turn";
      checks.push({
        name: "CLI resumed session completes cleanly with stopReason=end_turn",
        ok: resumeOk,
        details: resumeOk
          ? undefined
          : redactAcceptanceText(
            `code=${resumed.code} timedOut=${resumed.timedOut} stopReason=${String(resumeResult?.stopReason ?? "none")} stderr=${resumed.stderr.slice(-600)}`,
            envSetup.secrets,
          ),
      });

      const afterResume = snapshotWorkspace(envSetup.cliWorkspace);
      const resumeReplyText = typeof resumeResult?.text === "string" ? resumeResult.text : "";
      checks.push(...verifyCliResumeResult({
        replyText: resumeReplyText,
        fixture,
        beforeSnapshot: beforeResume,
        afterSnapshot: afterResume,
      }));

      cliResumeObserved = observedFromSessionMeta(envSetup.isolatedHome, sessionId, "cli-resume-session-meta");
      checks.push({
        name: "CLI resumed session retained exact expected provider/model",
        ok: cliResumeObserved?.qualified === targetSelection.qualified
          && (!options.effort || cliResumeObserved?.effort === targetSelection.effectiveEffort),
        details: cliResumeObserved
          ? `expected=${targetSelection.qualified} (effort=${targetSelection.effectiveEffort}), actual=${cliResumeObserved.qualified} (effort=${cliResumeObserved.effort})`
          : "missing resumed CLI session metadata",
      });
    } else {
      checks.push({
        name: "CLI resumed session completes cleanly with stopReason=end_turn",
        ok: false,
        details: "CLI turn 1 did not produce a sessionId",
      });
    }

    // ACP Turn: Isolated workspace, exact same model/effort/budgets, scoped permissions, v2/v1 completion check
    fs.writeFileSync(path.join(envSetup.acpWorkspace, "acp-input.txt"), acpFixture.inputText, "utf8");
    const beforeAcp = snapshotWorkspace(envSetup.acpWorkspace);

    const acpCliArgs = [
      "acp",
      "--home", envSetup.isolatedHome,
      "--cwd", envSetup.acpWorkspace,
      "--provider", targetSelection.providerId,
      "--model", targetSelection.qualified,
      ...(options.effort ? ["--effort", options.effort] : []),
      "--max-steps", String(options.maxSteps),
      "--max-total-tokens", String(options.maxTotalTokens),
    ];
    const acpCommand = commandAndArgs(options, acpCliArgs);

    const permissionHandler = createScopedAcpPermissionHandler({
      workspace: envSetup.acpWorkspace,
      allowedReadFiles: ["acp-input.txt", "acp-result.txt"],
      allowedWriteFiles: ["acp-result.txt"],
    }, acpPermissionLog);

    let client!: AcpTestClient;
    client = new AcpTestClient(acpCommand.command, acpCommand.args, {
      cwd: envSetup.acpWorkspace,
      env: childEnv,
      manualPermissions: true,
      onServerRequest: (frame) => permissionHandler(client, frame),
    });

    try {
      const initialize = await client.request("initialize", {
        protocolVersion: options.protocolVersion,
        clientCapabilities: {
          elicitation: { form: true },
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
      }, 15000) as { protocolVersion?: number };

      const versionOk = initialize.protocolVersion === options.protocolVersion;
      checks.push({
        name: `ACP negotiated protocol version ${options.protocolVersion}`,
        ok: versionOk,
        details: versionOk ? undefined : `expected=${options.protocolVersion} actual=${String(initialize.protocolVersion)}`,
      });

      const created = await client.request("session/new", {
        cwd: envSetup.acpWorkspace,
        mcpServers: [],
      }, 15000) as { sessionId?: string; configOptions?: unknown };
      const acpSessionId = typeof created.sessionId === "string" ? created.sessionId : "";
      if (!acpSessionId) throw new Error("ACP session/new did not return a sessionId");

      // Explicitly enforce mode="default" on ACP session
      await client.request("session/set_mode", {
        sessionId: acpSessionId,
        modeId: "default",
      }, 10000);

      // Explicitly set model via session/set_config_option and verify response + session/options
      const modelSetResponse = await client.request("session/set_config_option", {
        sessionId: acpSessionId,
        configId: "model",
        value: targetSelection.qualified,
      }, 10000) as { configOptions?: unknown };
      const afterModelOptions = parseConfigOptions(modelSetResponse.configOptions);
      const modelOptionAfterSet = afterModelOptions.find((opt) => opt.configId === "model");

      let effortVerified = true;
      let effortDetail: string | undefined;
      if (options.effort) {
        const effortOptAvailable = afterModelOptions.find((opt) => opt.configId === "reasoning_effort");
        if (!effortOptAvailable) {
          if (options.effort !== "off") {
            effortVerified = false;
            effortDetail = `ACP session does not expose reasoning_effort option for model ${targetSelection.qualified}`;
          }
        } else {
          const effortSetResponse = await client.request("session/set_config_option", {
            sessionId: acpSessionId,
            configId: "reasoning_effort",
            value: options.effort,
          }, 10000) as { configOptions?: unknown };
          const effortAfter = parseConfigOptions(effortSetResponse.configOptions).find((opt) => opt.configId === "reasoning_effort");
          if (effortAfter?.currentValue !== options.effort) {
            effortVerified = false;
            effortDetail = `expected reasoning_effort=${options.effort}, actual=${String(effortAfter?.currentValue)}`;
          }
        }
      }

      const verifiedOptionsRes = await client.request("session/options", {
        sessionId: acpSessionId,
      }, 10000) as { configOptions?: unknown };
      const verifiedOptions = parseConfigOptions(verifiedOptionsRes.configOptions);
      const verifiedModelOpt = verifiedOptions.find((opt) => opt.configId === "model");
      const verifiedEffortOpt = verifiedOptions.find((opt) => opt.configId === "reasoning_effort");
      const modelSwitchVerified = modelOptionAfterSet?.currentValue === targetSelection.qualified
        && verifiedModelOpt?.currentValue === targetSelection.qualified
        && effortVerified
        && (!options.effort || !verifiedEffortOpt || verifiedEffortOpt.currentValue === options.effort);

      checks.push({
        name: "ACP explicitly switched to and verified exact expected provider/model/effort",
        ok: modelSwitchVerified,
        details: modelSwitchVerified
          ? undefined
          : `expected=${targetSelection.qualified} (effort=${targetSelection.effectiveEffort}), setResult=${String(modelOptionAfterSet?.currentValue)}, sessionOptions=${String(verifiedModelOpt?.currentValue)}${effortDetail ? `; ${effortDetail}` : ""}`,
      });

      if (!modelSwitchVerified) {
        throw new Error(`ACP model verification failed: expected ${targetSelection.qualified}, got ${String(verifiedModelOpt?.currentValue)}`);
      }

      const acpPromptText = [
        "Read acp-input.txt using read_file.",
        "It contains ACP_NONCE=<nonce>, A=<int>, B=<int>.",
        "Use write_file to create acp-result.txt with EXACTLY these 2 lines:",
        "ACP_NONCE: <nonce>",
        "SUM: <A+B>",
        "Then reply concisely repeating both the ACP_NONCE and the SUM. Do not touch any other file or run commands.",
      ].join(" ");

      const acpTurn = await runAcpPromptTurn(client, {
        protocolVersion: options.protocolVersion,
        sessionId: acpSessionId,
        text: acpPromptText,
        timeoutMs: options.timeoutMs,
        flushDelayMs: options.acpFlushDelayMs ?? 50,
      });
      evidenceLog.acpTurnUpdates = acpTurn.updates;

      const acpTurnCompleted = acpTurn.status === "end_turn"
        && (options.protocolVersion === 1 || (typeof acpTurn.messageId === "string" && acpTurn.userMessageEchoSeen));
      checks.push({
        name: `ACP v${options.protocolVersion} prompt turn completed cleanly with stopReason=end_turn`,
        ok: acpTurnCompleted,
        details: acpTurnCompleted
          ? undefined
          : redactAcceptanceText(
            `status=${acpTurn.status} stopReason=${String(acpTurn.stopReason)} echoSeen=${acpTurn.userMessageEchoSeen} error=${acpTurn.error ?? "none"}`,
            envSetup.secrets,
          ),
      });

      const acpReplyHasNonceAndSum = acpTurn.replyText.includes(acpFixture.nonce)
        && new RegExp(`(?:^|\\D)${acpFixture.expectedSum}(?:\\D|$)`).test(acpTurn.replyText);
      checks.push({
        name: "ACP streamed reply text includes exact randomized nonce and computed sum",
        ok: acpReplyHasNonceAndSum,
        details: acpReplyHasNonceAndSum
          ? undefined
          : `expected nonce=${acpFixture.nonce} sum=${acpFixture.expectedSum}; reply=${acpTurn.replyText.slice(0, 300)}`,
      });

      const acpToolsOk = acpTurn.tools.some((tool) => tool.name === "read_file" && tool.status === "completed")
        && acpTurn.tools.some((tool) => ["write_file", "edit_file", "apply_patch"].includes(tool.name) && tool.status === "completed");
      checks.push({
        name: "ACP turn executed read_file and file write/edit tools",
        ok: acpToolsOk,
        details: acpToolsOk ? undefined : `observed tools: ${acpTurn.tools.map((t) => `${t.name}:${t.status}`).join(", ") || "none"}`,
      });

      const acpResultPath = path.join(envSetup.acpWorkspace, "acp-result.txt");
      const acpResultCheck = fs.existsSync(acpResultPath)
        ? verifyExactStructuredText(fs.readFileSync(acpResultPath, "utf8"), acpFixture.expectedResultText)
        : { ok: false, details: "acp-result.txt was not created" };
      checks.push({
        name: "ACP acp-result.txt matches independently computed expected output",
        ok: acpResultCheck.ok,
        details: acpResultCheck.details,
      });

      const afterAcp = snapshotWorkspace(envSetup.acpWorkspace);
      const acpDiff = diffWorkspaces(beforeAcp, afterAcp);
      const acpCleanDiff = acpDiff.added.length === 1
        && acpDiff.added[0] === "acp-result.txt"
        && acpDiff.modified.length === 0
        && acpDiff.deleted.length === 0;
      checks.push({
        name: "ACP turn created only acp-result.txt with zero unexpected file changes",
        ok: acpCleanDiff,
        details: acpCleanDiff
          ? undefined
          : `added=[${acpDiff.added.join(", ")}] modified=[${acpDiff.modified.join(", ")}] deleted=[${acpDiff.deleted.join(", ")}]`,
      });

      const deniedAttempts = acpPermissionLog.filter((entry) => !entry.allowed);
      const scopedPermissionsOk = deniedAttempts.length === 0
        && acpPermissionLog.every((entry) => entry.allowed && entry.optionId === "allow_once");
      checks.push({
        name: "ACP permission handler stayed strictly within scoped file allowlist",
        ok: scopedPermissionsOk,
        details: scopedPermissionsOk
          ? undefined
          : `rejected unauthorized permission attempts: ${deniedAttempts.map((d) => `${d.toolName}(${d.candidatePaths.join(",")})`).join("; ")}`,
      });

      client.validateCleanStdout();
      checks.push({
        name: "ACP stdout remained protocol-clean throughout turn",
        ok: true,
      });

      const metaObserved = observedFromSessionMeta(envSetup.isolatedHome, acpSessionId, "acp-session-meta");
      const fallbackQualified = verifiedModelOpt?.currentValue;
      const fallbackParts = fallbackQualified?.split("::");
      const fallbackEffort = verifiedEffortOpt?.currentValue;
      acpObserved = metaObserved ?? {
        ...(fallbackParts?.[0] ? { providerId: fallbackParts[0] } : {}),
        ...(fallbackParts?.[1] ? { model: fallbackParts[1] } : {}),
        ...(fallbackQualified ? { qualified: fallbackQualified } : {}),
        ...(fallbackEffort ? { effort: fallbackEffort } : {}),
        source: "acp-session-options",
      };
    } catch (error) {
      checks.push({
        name: `ACP v${options.protocolVersion} acceptance flow`,
        ok: false,
        details: redactAcceptanceText(error instanceof Error ? error.message : String(error), envSetup.secrets),
      });
    } finally {
      await client.close().catch(() => undefined);
    }

    // Verify CLI run, CLI resume, and ACP all used the EXACT same model/provider/effort
    const modelsConsistent = cliRunObserved?.qualified === targetSelection.qualified
      && cliResumeObserved?.qualified === targetSelection.qualified
      && acpObserved?.qualified === targetSelection.qualified
      && (!options.effort || (
        cliRunObserved?.effort === targetSelection.effectiveEffort
        && cliResumeObserved?.effort === targetSelection.effectiveEffort
        && acpObserved?.effort === targetSelection.effectiveEffort
      ));
    checks.push({
      name: "CLI run, CLI resume, and ACP all used the exact same provider, model, and effort",
      ok: modelsConsistent,
      details: modelsConsistent
        ? undefined
        : `expected=${targetSelection.qualified}/${targetSelection.effectiveEffort} cliRun=${cliRunObserved?.qualified}/${cliRunObserved?.effort} cliResume=${cliResumeObserved?.qualified}/${cliResumeObserved?.effort} acp=${acpObserved?.qualified}/${acpObserved?.effort}`,
    });

    // Verify user's parent --cwd was completely untouched
    if (envSetup.parentCwd && parentBefore && exclusiveBaseName) {
      const parentAfter = snapshotDirectDirectoryEntries(envSetup.parentCwd, new Set([exclusiveBaseName]));
      const parentComparison = compareDirectoryEntrySnapshots(parentBefore, parentAfter);
      checks.push({
        name: "Pre-existing files in user-supplied --cwd parent directory remained 100% untouched",
        ok: parentComparison.ok,
        details: parentComparison.ok ? undefined : parentComparison.diffs.join("; "),
      });
    }

    const report: RealModelAcceptanceReport = redactAcceptanceValue({
      generatedAt: new Date().toISOString(),
      ok: checks.every((check) => check.ok),
      protocolVersion: options.protocolVersion,
      budgets: {
        maxSteps: options.maxSteps,
        maxTotalTokens: options.maxTotalTokens,
      },
      permissionPolicy: {
        cliMode,
        acpMode: "default",
        bypassPermissionsUsed: false,
        scopedAllowRules: permissionDefaults.allow,
        scopedDenyRules: permissionDefaults.deny,
        acpPermissionLog,
      },
      effectiveSelection: {
        expected: targetSelection,
        ...(cliRunObserved ? { cliRun: cliRunObserved } : {}),
        ...(cliResumeObserved ? { cliResume: cliResumeObserved } : {}),
        ...(acpObserved ? { acp: acpObserved } : {}),
        consistent: modelsConsistent,
      },
      workspaceIsolation: {
        ...(envSetup.parentCwd ? { parentCwd: envSetup.parentCwd } : {}),
        cliWorkspace: envSetup.cliWorkspace,
        acpWorkspace: envSetup.acpWorkspace,
        isolatedHome: envSetup.isolatedHome,
        keptTemp: options.keepTemp,
      },
      checks,
      note: "This script runs isolated workspace tasks with randomized inputs, scoped permissions (never bypassPermissions), unified budgets, and strict CLI/ACP model parity.",
    }, envSetup.secrets);

    if (options.evidenceDir) {
      const evidenceDir = path.resolve(options.evidenceDir);
      fs.mkdirSync(evidenceDir, { recursive: true });
      fs.writeFileSync(
        path.join(evidenceDir, "report.json"),
        `${JSON.stringify(report, null, 2)}\n`,
        "utf8",
      );
      const redactedEvents = redactAcceptanceValue(evidenceLog, envSetup.secrets);
      fs.writeFileSync(
        path.join(evidenceDir, "events.redacted.json"),
        `${JSON.stringify(redactedEvents, null, 2)}\n`,
        "utf8",
      );
    }

    return report;
  } finally {
    if (!options.keepTemp) envSetup.cleanup();
  }
}
