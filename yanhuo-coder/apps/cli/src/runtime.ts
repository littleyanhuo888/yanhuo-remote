import { runInteractivePicker } from "./picker";
import fs from "node:fs";
import path from "node:path";
import { createAgentRuntime, type AgentRuntime } from "../../../packages/runtime/src/index";
import type { PermissionRequestInput, PermissionRequestResult } from "../../../packages/permissions/src/index";
import {
  errorMessage,
  pathsEqual,
  realpathSafe,
  truncate,
  type SessionRecord,
} from "../../../packages/shared/src/index";
import { CliUsageError, type GlobalOptions } from "./args";
import { ConsolePrompter } from "./io";
import {
  createStyle,
  detectTerminalCapabilities,
  glyphsFor,
  highlightCodeLine,
  renderUnifiedDiff,
  resolveTheme,
  sanitizeTerminalOutput,
  type BadgeTone,
  type Style,
  type TerminalCapabilities,
  type ThemePreference,
} from "./render";

export function resolveWorkspace(cwd?: string): string {
  const resolved = path.resolve(cwd?.trim() || process.cwd());
  return realpathSafe(resolved) ?? resolved;
}

export function requireWorkspace(cwd?: string): string {
  const resolved = resolveWorkspace(cwd);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new CliUsageError(`working directory does not exist: ${resolved}`);
  }
  return resolved;
}

function indent(text: string, prefix = "  "): string {
  return text.replace(/\r\n/g, "\n").split("\n").map((line) => `${prefix}${line}`).join("\n");
}

function riskTagsForRequest(request: PermissionRequestInput): Array<{ label: string; tone: BadgeTone }> {
  const tags: Array<{ label: string; tone: BadgeTone }> = [];
  const seen = new Set<string>();
  const add = (label: string, tone: BadgeTone) => {
    if (seen.has(label)) return;
    seen.add(label);
    tags.push({ label, tone });
  };
  const classify = (kind: string) => {
    switch (kind) {
      case "sensitive":
      case "outside_workspace":
        add("[敏感路径]", "danger");
        break;
      case "delete":
        add("[删除]", "danger");
        break;
      case "write":
      case "edit":
        add("[写入]", "warn");
        break;
      case "command":
        add("[命令]", "warn");
        break;
      case "network":
        add("[网络]", "info");
        break;
      case "read":
        add("[读取]", "info");
        break;
      case "subagent":
        add("[子代理]", "brand");
        break;
      default:
        break;
    }
  };
  classify(request.kind);
  classify(request.action);
  if (request.toolName === "write_file" || request.toolName === "edit_file" || request.toolName === "apply_patch") {
    add("[写入]", "warn");
  } else if (request.toolName === "run_command") {
    add("[命令]", "warn");
  }
  if (!tags.length) add("[操作]", "muted");
  return tags;
}

function buildEditDiffPreview(request: PermissionRequestInput): string | null {
  const input = request.input;
  if (!input || typeof input !== "object") return null;

  if (request.toolName === "apply_patch" && typeof input.patch === "string" && input.patch.trim()) {
    return input.patch;
  }

  if (request.toolName === "edit_file") {
    const oldText =
      typeof input.old_text === "string"
        ? input.old_text
        : typeof input.old_string === "string"
          ? input.old_string
          : null;
    const newText =
      typeof input.new_text === "string"
        ? input.new_text
        : typeof input.new_string === "string"
          ? input.new_string
          : null;
    if (oldText !== null && newText !== null) {
      const target = request.path || (typeof input.path === "string" ? input.path : "file");
      const oldLines = oldText.replace(/\r\n/g, "\n").split("\n");
      const newLines = newText.replace(/\r\n/g, "\n").split("\n");
      const header = [
        `--- a/${target}`,
        `+++ b/${target}`,
        `@@ -1,${oldLines.length} +1,${newLines.length} @@`,
      ];
      return [
        ...header,
        ...oldLines.map((line) => `-${line}`),
        ...newLines.map((line) => `+${line}`),
      ].join("\n");
    }
  }

  if (request.description && (request.description.includes("\n@@") || request.description.startsWith("--- "))) {
    return request.description;
  }
  return null;
}

export function formatPermissionCard(
  request: PermissionRequestInput,
  capabilities: TerminalCapabilities,
  style?: Style,
): string {
  const activeStyle = style ?? createStyle(capabilities.color, capabilities.theme ?? "dark");
  const glyphs = glyphsFor(capabilities.unicode);
  const tags = riskTagsForRequest(request)
    .map((tag) => activeStyle.badge(tag.label, tag.tone))
    .join(" ");
  const lines: string[] = [
    `${tags} ${activeStyle.bold(sanitizeTerminalOutput(request.title || `确认操作: ${request.toolName}`))}`,
    `  ${activeStyle.dim("工具:")} ${activeStyle.brand(sanitizeTerminalOutput(request.toolName))} ${activeStyle.dim(`(${request.action})`)}`,
  ];
  if (request.path) {
    lines.push(`  ${activeStyle.dim("路径:")} ${sanitizeTerminalOutput(request.path)}`);
  }
  if (request.command) {
    const shellLang = process.platform === "win32" ? "powershell" : "bash";
    const highlighted = highlightCodeLine(sanitizeTerminalOutput(request.command), shellLang, activeStyle);
    lines.push(`  ${activeStyle.dim("命令:")} ${highlighted}`);
  }
  const diffPreview = buildEditDiffPreview(request);
  if (diffPreview) {
    const rendered = renderUnifiedDiff(diffPreview, {
      width: Math.max(24, capabilities.width),
      style: activeStyle,
      glyphs,
      maxLines: 10,
      indent: "  ",
    });
    if (rendered.lines.length) {
      lines.push(`  ${activeStyle.dim("变更预览:")}`);
      lines.push(...rendered.lines);
      if (rendered.hiddenLines > 0) {
        lines.push(`  ${activeStyle.dim(`${glyphs.ellipsis} 剩余 ${rendered.hiddenLines} 行变更已省略`)}`);
      }
    }
  } else if (request.description && request.description.trim() && !request.command) {
    lines.push(`  ${activeStyle.dim("说明:")} ${truncate(sanitizeTerminalOutput(request.description).replace(/\r?\n/g, " "), 240)}`);
  }
  return lines.join("\n");
}

function permissionPromptText(request: PermissionRequestInput): string {
  const tags = riskTagsForRequest(request).map((tag) => tag.label).join(" ");
  const lines = [
    "",
    `[permission required] ${tags}`,
    `tool: ${request.toolName}`,
    `action: ${request.action}`,
  ];
  if (request.path) lines.push(`path: ${request.path}`);
  if (request.command) lines.push(`command: ${request.command}`);
  lines.push("description:", indent(truncate(request.description, 1600)));
  lines.push("", "Choose: allow once / allow session / deny", "permission choice [deny]> ");
  return lines.join("\n");
}

function parsePermissionChoice(answer: string): PermissionRequestResult {
  const normalized = answer.trim().toLowerCase().replace(/[\s_-]+/g, " ");
  if (["1", "once", "allow once", "allow", "yes", "y", "o"].includes(normalized)) {
    return { allowed: true, scope: "once" };
  }
  if (["2", "session", "allow session", "allow for this session", "always", "s"].includes(normalized)) {
    return { allowed: true, scope: "session" };
  }
  return { allowed: false, scope: "rejected" };
}

function isDumbTerm(): boolean {
  return (process.env.TERM ?? "").trim().toLowerCase() === "dumb";
}

export async function promptPermission(
  prompter: ConsolePrompter,
  request: PermissionRequestInput,
  hooks: {
    onCancelTurn?: () => void;
    onBeforePrompt?: () => void;
    getTheme?: () => ThemePreference;
    capabilities?: TerminalCapabilities;
  } = {},
): Promise<PermissionRequestResult> {
  hooks.onBeforePrompt?.();
  if (prompter.canUseRawMode && !isDumbTerm()) {
    const baseCaps = hooks.capabilities ?? detectTerminalCapabilities(process.stderr, process.env);
    const theme = resolveTheme(hooks.getTheme?.() ?? baseCaps.theme ?? "system", process.env);
    const caps: TerminalCapabilities = { ...baseCaps, theme };
    const context = formatPermissionCard(request, caps);
    const result = await runInteractivePicker(prompter, {
      title: "权限确认",
      context,
      capabilities: caps,
      items: [
        { id: "deny", value: "deny", label: "拒绝 (Deny)" },
        { id: "once", value: "once", label: "本次允许 (Allow once)" },
        { id: "session", value: "session", label: "本会话允许 (Allow for session)" },
      ],
    });
    if (result.selected) return parsePermissionChoice(result.selected.value);
    if (result.reason === "ctrl_c") hooks.onCancelTurn?.();
    return { allowed: false, scope: "cancelled" };
  }
  const answer = await prompter.readAnswer(permissionPromptText(request));
  if (answer.cancelled || answer.closed) {
    if (answer.interrupted) hooks.onCancelTurn?.();
    return { allowed: false, scope: "cancelled" };
  }
  return parsePermissionChoice(answer.answer);
}

function schemaHint(schema?: Record<string, unknown>): string {
  if (!schema || typeof schema !== "object") return "";
  const properties = schema.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return "";
  const names = Object.keys(properties as Record<string, unknown>).slice(0, 8);
  return names.length ? `\nfields: ${names.join(", ")}` : "";
}

export async function promptAskUser(
  prompter: ConsolePrompter,
  question: string,
  schema?: Record<string, unknown>,
): Promise<string> {
  const choices = schema?.enum ?? schema?.options;
  if (
    prompter.canUseRawMode &&
    !isDumbTerm() &&
    Array.isArray(choices) &&
    choices.length > 0 &&
    choices.every((choice) => typeof choice === "string")
  ) {
    const result = await runInteractivePicker(prompter, {
      title: "Choose an option",
      context: question,
      items: choices.map((label, index) => ({
        id: String(index),
        label,
        value: label,
      })),
    });
    if (!result.selected) {
      throw new Error("user input was cancelled");
    }
    return result.selected.value;
  }
  const prompt = `\n[user input required]\n${question}${schemaHint(schema)}\nanswer> `;
  const answer = await prompter.readAnswer(prompt);
  if (answer.cancelled || answer.closed) throw new Error("user input was cancelled");
  return answer.answer;
}

export function createCliRuntime(
  prompter: ConsolePrompter,
  options: Pick<GlobalOptions, "home" | "maxSteps" | "maxTotalTokens"> & {
    onCancelTurn?: () => void;
    onBeforePrompt?: () => void;
    getTheme?: () => ThemePreference;
  } = {},
): AgentRuntime {
  return createAgentRuntime({
    ...(options.home ? { homeDir: path.resolve(options.home) } : {}),
    ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
    ...(options.maxTotalTokens !== undefined ? { maxTotalTokens: options.maxTotalTokens } : {}),
    permissionRequest: async (_session, request) => {
      if (!prompter.isTTY) return { allowed: false, scope: "rejected" };
      try {
        return await promptPermission(prompter, request, {
          ...(options.onCancelTurn ? { onCancelTurn: options.onCancelTurn } : {}),
          ...(options.onBeforePrompt ? { onBeforePrompt: options.onBeforePrompt } : {}),
          ...(options.getTheme ? { getTheme: options.getTheme } : {}),
        });
      } catch (error) {
        process.stderr.write(`[permission] request failed; denying: ${errorMessage(error)}\n`);
        return { allowed: false, scope: "rejected" };
      }
    },
    askUser: async ({ question, schema }) => {
      if (!prompter.isTTY) throw new Error("ask_user requires an interactive TTY");
      options.onBeforePrompt?.();
      return promptAskUser(prompter, question, schema);
    },
  });
}

export function requestedQualifiedModel(runtime: AgentRuntime, options: Pick<GlobalOptions, "model" | "provider">): string | undefined {
  const model = options.model?.trim() ?? "";
  const providerOption = options.provider?.trim() ?? "";
  if (!model && !providerOption) return undefined;
  if (model.includes("::")) return model;

  const state = runtime.providerState();
  const providerId = providerOption || state.active.providerId;
  if (!providerId) throw new Error("cannot use a bare model name before selecting a provider");
  if (model) return `${providerId}::${model}`;

  const provider = state.providers.find((item) => item.id === providerId);
  if (!provider) throw new Error(`provider not found: ${providerId}`);
  const defaultModel = provider.defaultModel || provider.models[0]?.id || "";
  if (!defaultModel) throw new Error(`provider ${providerId} has no configured or default model`);
  return `${providerId}::${defaultModel}`;
}

export function applySessionOverrides(runtime: AgentRuntime, session: SessionRecord, options: GlobalOptions): SessionRecord {
  let current = session;
  const model = requestedQualifiedModel(runtime, options);
  if (model) runtime.qualifyModel(model);
  if (options.permissionMode && current.mode !== options.permissionMode) {
    current = runtime.core.setMode(current.id, options.permissionMode);
  }
  if (model && current.model !== model) {
    current = runtime.core.setModel(current.id, model);
  }
  if (options.effort && current.effort !== options.effort) {
    current = runtime.core.setEffort(current.id, options.effort);
  }
  return current;
}

export function openOrCreateSession(
  runtime: AgentRuntime,
  cwd: string,
  options: GlobalOptions,
  resumeSessionId?: string,
): SessionRecord {
  const sessionId = resumeSessionId ?? options.session;
  if (sessionId) {
    const loaded = runtime.core.loadSession(sessionId);
    if (!loaded) throw new Error(`session not found: ${sessionId}`);
    if (!pathsEqual(loaded.cwd, cwd)) {
      throw new Error(`session ${sessionId} belongs to ${loaded.cwd}; run again with --cwd "${loaded.cwd}"`);
    }
    return applySessionOverrides(runtime, loaded, options);
  }

  const input: Parameters<AgentRuntime["createSession"]>[0] = {
    cwd,
    metadata: { source: "cli" },
  };
  if (options.permissionMode) input.mode = options.permissionMode;
  if (options.effort) input.effort = options.effort;
  if (options.title) input.title = options.title;
  const model = requestedQualifiedModel(runtime, options);
  if (model) input.model = model;
  return runtime.createSession(input);
}

export function latestSessionForCwd(runtime: AgentRuntime, cwd: string): string | null {
  return runtime.core.listSessions(cwd)[0]?.sessionId ?? null;
}

export async function cleanupRuntime(runtime: AgentRuntime): Promise<void> {
  await runtime.closeAsync();
}
