import path from "node:path";
import { assessWorkspacePath, type WorkspacePathAssessment } from "./paths";
import type { PermissionAction, PermissionRules } from "./types";

export type PermissionRuleEffect = "allow" | "deny" | "ask";

export interface PermissionRuleContext {
  action: PermissionAction;
  toolName: string;
  command: string | null;
  paths: WorkspacePathAssessment[];
}

export interface PermissionRuleEvaluation {
  outcome: PermissionRuleEffect | null;
  rule?: string;
}

type RuleTarget = "operation" | "auto" | "command" | "path";

interface CompiledRule {
  raw: string;
  effect: PermissionRuleEffect;
  action?: PermissionAction;
  toolPattern?: RegExp;
  target: RuleTarget;
  commandPattern?: RegExp;
  pathPattern?: RegExp;
}

const ACTIONS = new Set<PermissionAction>([
  "read",
  "write",
  "edit",
  "delete",
  "command",
  "network",
  "outside_workspace",
  "sensitive",
  "subagent",
  "ask_user",
]);

const ACTION_ALIASES: Record<string, PermissionAction> = {
  bash: "command",
  read: "read",
  write: "write",
  edit: "edit",
  delete: "delete",
};

function actionNamed(value: string): PermissionAction | null {
  const normalized = value.toLowerCase();
  if (ACTIONS.has(normalized as PermissionAction)) return normalized as PermissionAction;
  return ACTION_ALIASES[normalized] ?? null;
}

function normalizedSlashes(value: string): string {
  return value.replace(/\\/g, "/");
}

function globRegExp(pattern: string, target: "command" | "path" | "tool"): RegExp {
  let source = "^";
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index]!;
    if (char === "*") {
      const double = pattern[index + 1] === "*";
      if (double) index++;
      if (target === "path" && double && pattern[index + 1] === "/") {
        source += "(?:.*/)?";
        index++;
      } else {
        source += target === "path" && !double ? "[^/]*" : ".*";
      }
      continue;
    }
    if (char === "?") {
      source += target === "path" ? "[^/]" : ".";
      continue;
    }
    if (char === "[") {
      const closing = pattern.indexOf("]", index + 1);
      if (closing > index + 1) {
        let contents = pattern.slice(index + 1, closing);
        if (contents.startsWith("!")) contents = `^${contents.slice(1)}`;
        contents = contents.replace(/\\/g, "\\\\");
        source += `[${contents}]`;
        index = closing;
        continue;
      }
    }
    source += /[\\^$.|+(){}]/.test(char) ? `\\${char}` : char;
  }
  source += "$";
  const insensitive = target === "tool" || ((target === "path" || target === "command") && process.platform === "win32");
  return new RegExp(source, insensitive ? "i" : "");
}

export interface CommandSplitResult {
  segments: string[];
  hasUnclosedSyntax: boolean;
  hasSubstitution: boolean;
  hasAmbiguousQuoteEscape: boolean;
}

export interface CommandSplitOptions {
  platform?: NodeJS.Platform;
}

function scanShellSegments(
  command: string,
  options: { backslashEscapes: boolean; isWindows: boolean },
): CommandSplitResult {
  const segments: string[] = [];
  let hasUnclosedSyntax = false;
  let hasSubstitution = false;
  let hasAmbiguousQuoteEscape = false;

  const pushSegment = (raw: string) => {
    const trimmed = raw.trim();
    if (trimmed) segments.push(trimmed);
  };

  const scanCommand = (input: string, start: number, stopChar?: string): number => {
    let current = "";
    let inSingle = false;
    let inDouble = false;
    let index = start;

    while (index < input.length) {
      const char = input[index]!;
      const next = input[index + 1] ?? "";

      if (stopChar && !inSingle && !inDouble && char === stopChar) {
        pushSegment(current);
        return index + 1;
      }

      if (inSingle) {
        current += char;
        if (char === "'") inSingle = false;
        index += 1;
        continue;
      }

      if (options.isWindows && inDouble && (char === "`" || char === "^") && next === '"') {
        // Cross-shell differential: PowerShell treats `" as an escaped quote
        // while cmd treats ` as literal and closes the string at ". Flag as
        // ambiguous so allow refuses auto-approval, and do not swallow " so
        // trailing segments (e.g. `; whoami`) are still extracted for deny.
        hasAmbiguousQuoteEscape = true;
        current += char;
        index += 1;
        continue;
      }

      if (options.backslashEscapes && char === "\\" && index + 1 < input.length) {
        if (inDouble && next === '"') hasAmbiguousQuoteEscape = true;
        current += char + next;
        index += 2;
        continue;
      }

      if (char === '"' && !inSingle) {
        inDouble = !inDouble;
        current += char;
        index += 1;
        continue;
      }

      if (char === "'" && !inDouble) {
        inSingle = true;
        current += char;
        index += 1;
        continue;
      }

      if ((char === "$" && next === "(") || ((char === "<" || char === ">") && next === "(")) {
        hasSubstitution = true;
        current += `${char}(`;
        const subStart = index + 2;
        let depth = 1;
        let scan = subStart;
        let subSingle = false;
        let subDouble = false;
        while (scan < input.length && depth > 0) {
          const ch = input[scan]!;
          if (options.backslashEscapes && ch === "\\" && !subSingle && scan + 1 < input.length) {
            if (subDouble && input[scan + 1] === '"') hasAmbiguousQuoteEscape = true;
            scan += 2;
            continue;
          }
          if (options.isWindows && subDouble && (ch === "`" || ch === "^") && input[scan + 1] === '"') {
            hasAmbiguousQuoteEscape = true;
            scan += 1;
            continue;
          }
          if (ch === "'" && !subDouble) subSingle = !subSingle;
          else if (ch === '"' && !subSingle) subDouble = !subDouble;
          else if (!subSingle && !subDouble) {
            if (ch === "(") depth += 1;
            else if (ch === ")") depth -= 1;
          }
          scan += 1;
        }
        if (depth !== 0) {
          hasUnclosedSyntax = true;
          const inner = input.slice(subStart);
          scanCommand(inner, 0);
          current += inner;
          index = input.length;
        } else {
          const inner = input.slice(subStart, scan - 1);
          scanCommand(inner, 0);
          current += `${inner})`;
          index = scan;
        }
        continue;
      }

      if (char === "`") {
        hasSubstitution = true;
        let scan = index + 1;
        let escaped = false;
        while (scan < input.length) {
          const ch = input[scan]!;
          if (escaped) {
            escaped = false;
          } else if (options.backslashEscapes && ch === "\\") {
            escaped = true;
          } else if (ch === "`") {
            break;
          }
          scan += 1;
        }
        if (scan >= input.length) {
          hasUnclosedSyntax = true;
          const inner = input.slice(index + 1);
          scanCommand(inner, 0);
          current += `\`${inner}`;
          index = input.length;
        } else {
          const inner = input.slice(index + 1, scan);
          scanCommand(inner, 0);
          current += `\`${inner}\``;
          index = scan + 1;
        }
        continue;
      }

      if (!inDouble) {
        if (char === "\r" || char === "\n" || char === ";") {
          pushSegment(current);
          current = "";
          if (char === "\r" && next === "\n") index += 2;
          else index += 1;
          continue;
        }
        if ((char === "&" && next === "&") || (char === "|" && next === "|")) {
          pushSegment(current);
          current = "";
          index += 2;
          continue;
        }
        if (char === "|") {
          pushSegment(current);
          current = "";
          index += 1;
          continue;
        }
        if (char === "&") {
          const prev = index > 0 ? input[index - 1] : "";
          const isRedirect = prev === ">" || next === ">";
          if (!isRedirect) {
            pushSegment(current);
            current = "";
            index += 1;
            continue;
          }
        }
      }

      current += char;
      index += 1;
    }

    if (inSingle || inDouble) hasUnclosedSyntax = true;
    pushSegment(current);
    return index;
  };

  scanCommand(command, 0);
  return { segments, hasUnclosedSyntax, hasSubstitution, hasAmbiguousQuoteEscape };
}

/**
 * Quote-aware splitter for shell command chaining and command substitution.
 * On Windows, backslash is a path separator rather than a quote escape so
 * `\"` never swallows a closing double quote (preventing PowerShell/cmd
 * `; whoami` injection). On POSIX, `\"` inside double quotes marks
 * `hasAmbiguousQuoteEscape` so allow refuses auto-approval, and extra
 * literal-backslash segments are included for deny/ask matching.
 */
export function splitShellCommandSegments(
  command: string,
  options: CommandSplitOptions = {},
): CommandSplitResult {
  const isWindows = (options.platform ?? process.platform) === "win32";
  if (isWindows) {
    return scanShellSegments(command, { backslashEscapes: false, isWindows: true });
  }
  const posix = scanShellSegments(command, { backslashEscapes: true, isWindows: false });
  if (!posix.hasAmbiguousQuoteEscape) return posix;
  const literal = scanShellSegments(command, { backslashEscapes: false, isWindows: true });
  const merged = [...new Set([...posix.segments, ...literal.segments])];
  return {
    segments: merged,
    hasUnclosedSyntax: posix.hasUnclosedSyntax || literal.hasUnclosedSyntax,
    hasSubstitution: posix.hasSubstitution || literal.hasSubstitution,
    hasAmbiguousQuoteEscape: true,
  };
}

function canonicalPathPattern(cwd: string, pattern: string): string | null {
  const trimmed = pattern.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  const platformPattern = trimmed.replace(/[\\/]/g, path.sep);
  const absolute = path.isAbsolute(platformPattern)
    ? path.normalize(platformPattern)
    : path.resolve(cwd, platformPattern);
  const normalized = normalizedSlashes(absolute);
  const firstGlob = normalized.search(/[*?[]/);
  if (firstGlob === -1) return normalizedSlashes(assessWorkspacePath(cwd, absolute).canonicalPath);

  const prefix = normalized.slice(0, firstGlob);
  const lastSlash = prefix.lastIndexOf("/");
  const base = lastSlash >= 0 ? prefix.slice(0, lastSlash + 1) : normalizedSlashes(path.parse(absolute).root);
  const suffix = normalized.slice(base.length);
  const canonicalBase = normalizedSlashes(assessWorkspacePath(cwd, base).canonicalPath).replace(/\/+$/, "");
  return `${canonicalBase}/${suffix}`;
}

function looksLikePath(value: string): boolean {
  return value.startsWith(".")
    || value.startsWith("/")
    || value.startsWith("\\")
    || /^[A-Za-z]:[\\/]/.test(value)
    || /[\\/]/.test(value)
    || /\.[A-Za-z0-9_*?-]+$/.test(value);
}

interface QualifiedPattern {
  qualifier: string;
  target: string | null;
}

function qualifiedPattern(value: string): QualifiedPattern | null {
  const parentheses = /^([A-Za-z_][A-Za-z0-9_*?-]*)\(([\s\S]*)\)$/.exec(value);
  if (parentheses) return { qualifier: parentheses[1]!, target: parentheses[2] ?? "" };
  if (/^[A-Za-z]:[\\/]/.test(value)) return null;
  const colon = /^([A-Za-z_][A-Za-z0-9_*?-]*):([\s\S]*)$/.exec(value);
  if (colon) return { qualifier: colon[1]!, target: colon[2] ?? "" };
  return null;
}

function compileRule(rawValue: string, effect: PermissionRuleEffect, cwd: string): CompiledRule | null {
  const raw = rawValue.trim();
  if (!raw) return null;

  if (/^path:/i.test(raw)) {
    const target = raw.slice(raw.indexOf(":") + 1);
    const canonical = canonicalPathPattern(cwd, target);
    if (!canonical) return null;
    return { raw, effect, target: "path", pathPattern: globRegExp(canonical, "path") };
  }
  if (/^command:/i.test(raw)) {
    const target = raw.slice(raw.indexOf(":") + 1);
    if (!target) return null;
    return {
      raw,
      effect,
      action: "command",
      target: "command",
      commandPattern: globRegExp(target, "command"),
    };
  }
  if (/^tool:/i.test(raw)) {
    const target = raw.slice(raw.indexOf(":") + 1);
    if (!target) return null;
    return { raw, effect, target: "operation", toolPattern: globRegExp(target, "tool") };
  }
  if (/^action:/i.test(raw)) {
    const action = actionNamed(raw.slice(raw.indexOf(":") + 1));
    return action ? { raw, effect, action, target: "operation" } : null;
  }

  const qualified = qualifiedPattern(raw);
  if (qualified) {
    const action = actionNamed(qualified.qualifier);
    const toolPattern = action ? null : globRegExp(qualified.qualifier, "tool");
    if (qualified.target === null || qualified.target === "") {
      return action
        ? { raw, effect, action, target: "operation" }
        : { raw, effect, toolPattern: toolPattern!, target: "operation" };
    }
    const canonical = canonicalPathPattern(cwd, qualified.target);
    if (!canonical) return null;
    const targetPatterns = {
      target: "auto" as const,
      commandPattern: globRegExp(qualified.target, "command"),
      pathPattern: globRegExp(canonical, "path"),
    };
    return action
      ? { raw, effect, action, ...targetPatterns }
      : { raw, effect, toolPattern: toolPattern!, ...targetPatterns };
  }

  const action = actionNamed(raw);
  if (action) return { raw, effect, action, target: "operation" };
  if (looksLikePath(raw)) {
    const canonical = canonicalPathPattern(cwd, raw);
    if (!canonical) return null;
    return { raw, effect, target: "path", pathPattern: globRegExp(canonical, "path") };
  }
  return { raw, effect, target: "operation", toolPattern: globRegExp(raw, "tool") };
}

function qualifierMatches(rule: CompiledRule, context: PermissionRuleContext): boolean {
  if (rule.action && rule.action !== context.action) return false;
  return !rule.toolPattern || rule.toolPattern.test(context.toolName);
}

function commandPatternMatches(rule: CompiledRule, commandText: string): boolean {
  if (rule.target === "operation") return true;
  return (rule.target === "command" || rule.target === "auto") && Boolean(rule.commandPattern?.test(commandText));
}

function commandMatches(rule: CompiledRule, context: PermissionRuleContext, split?: CommandSplitResult): boolean {
  if (!qualifierMatches(rule, context) || context.command === null || context.action !== "command") return false;
  if (rule.target === "operation") return true;
  if (rule.effect === "allow") {
    const parsed = split ?? splitShellCommandSegments(context.command);
    if (parsed.hasUnclosedSyntax || parsed.hasAmbiguousQuoteEscape || parsed.segments.length === 0) return false;
    return parsed.segments.every((segment) => commandPatternMatches(rule, segment));
  }
  const parsed = split ?? splitShellCommandSegments(context.command);
  return commandPatternMatches(rule, context.command) || parsed.segments.some((segment) => commandPatternMatches(rule, segment));
}

function pathMatches(rule: CompiledRule, context: PermissionRuleContext, assessment: WorkspacePathAssessment): boolean {
  if (!qualifierMatches(rule, context)) return false;
  if (rule.target === "operation") return true;
  if (rule.target !== "path" && !(rule.target === "auto" && context.action !== "command")) return false;
  return Boolean(rule.pathPattern?.test(normalizedSlashes(assessment.canonicalPath)));
}

function anyMatch(rule: CompiledRule, context: PermissionRuleContext): boolean {
  if (!qualifierMatches(rule, context)) return false;
  if (context.action === "command" && context.command !== null) return commandMatches(rule, context);
  if (context.paths.length > 0) return context.paths.some((assessment) => pathMatches(rule, context, assessment));
  return rule.target === "operation";
}

/**
 * Compiled permission defaults. Bare action/tool names (and tool globs) apply to
 * the whole operation. `action:target`, `tool:target`, and `Tool(target)` match
 * command text for command actions and canonical paths otherwise. `path:` and
 * `command:` force a target kind. Path patterns are workspace-anchored unless
 * absolute; `*` stays within one path segment and `**` crosses segments.
 */
export class PermissionRuleSet {
  private readonly rules: CompiledRule[] = [];

  constructor(rules: PermissionRules | undefined, cwd: string) {
    for (const effect of ["deny", "ask", "allow"] as const) {
      const values = rules?.[effect] ?? [];
      if (!Array.isArray(values)) throw new Error(`permission rules.${effect} must be an array`);
      for (const value of values) {
        if (typeof value !== "string") throw new Error(`permission rules.${effect} entries must be strings`);
        const compiled = compileRule(value, effect, cwd);
        if (!compiled) throw new Error(`invalid permission rule in ${effect}: ${value}`);
        this.rules.push(compiled);
      }
    }
  }

  evaluate(context: PermissionRuleContext): PermissionRuleEvaluation {
    const split = context.action === "command" && context.command !== null
      ? splitShellCommandSegments(context.command)
      : undefined;

    for (const effect of ["deny", "ask"] as const) {
      const match = this.rules.find((rule) =>
        rule.effect === effect &&
        (context.action === "command" && context.command !== null
          ? commandMatches(rule, context, split)
          : anyMatch(rule, context)),
      );
      if (match) return { outcome: effect, rule: match.raw };
    }

    if (context.action === "command" && context.command !== null && split) {
      const operationAllow = this.rules.find((rule) =>
        rule.effect === "allow" && qualifierMatches(rule, context) && rule.target === "operation",
      );
      if (operationAllow) return { outcome: "allow", rule: operationAllow.raw };
      if (split.hasUnclosedSyntax || split.hasAmbiguousQuoteEscape || split.segments.length === 0) return { outcome: null };
      const allAllowed = split.segments.every((segment) =>
        this.rules.some((rule) => rule.effect === "allow" && qualifierMatches(rule, context) && commandPatternMatches(rule, segment)),
      );
      if (allAllowed) {
        const match = this.rules.find((rule) => rule.effect === "allow" && qualifierMatches(rule, context) && commandPatternMatches(rule, split.segments[0]!));
        return { outcome: "allow", ...(match ? { rule: match.raw } : {}) };
      }
      return { outcome: null };
    }

    if (context.paths.length > 0) {
      const allowed = context.paths.every((assessment) =>
        this.rules.some((rule) => rule.effect === "allow" && pathMatches(rule, context, assessment)),
      );
      if (allowed) {
        const match = this.rules.find((rule) => rule.effect === "allow" && pathMatches(rule, context, context.paths[0]!));
        return { outcome: "allow", ...(match ? { rule: match.raw } : {}) };
      }
      return { outcome: null };
    }

    const match = this.rules.find((rule) =>
      rule.effect === "allow" && qualifierMatches(rule, context) && rule.target === "operation",
    );
    return match ? { outcome: "allow", rule: match.raw } : { outcome: null };
  }
}
