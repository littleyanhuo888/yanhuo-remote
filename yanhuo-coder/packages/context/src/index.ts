import {
  estimateImageTokens,
  truncate,
  userContentHasImages,
  userContentText,
  type ConversationMessage,
  type UserContentPart,
} from "../../shared/src/index";

export interface ContextBudget {
  contextWindow: number | null;
  inputBudget: number;
  outputBudget: number;
  toolResultBudget: number;
  compactionThreshold: number;
  estimatedTokens: number;
  utilization: number;
}

export interface CompactionResult {
  messages: ConversationMessage[];
  summary: string;
  beforeTokens: number;
  afterTokens: number;
  removedCount: number;
}

export interface CompactionOptions {
  contextWindow?: number | null;
  keepRecentMessages?: number;
  thresholdRatio?: number;
  maxSummaryInputChars?: number;
  overheadTokens?: number;
}

function isCjkOrWideTokenCodePoint(code: number): boolean {
  return (
    (code >= 0x2e80 && code <= 0x2eff) ||
    (code >= 0x2f00 && code <= 0x2fdf) ||
    (code >= 0x3000 && code <= 0x303f) ||
    (code >= 0x3040 && code <= 0x30ff) ||
    (code >= 0x3100 && code <= 0x31ff) ||
    (code >= 0x3200 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xffef) ||
    (code >= 0x20000 && code <= 0x3ffff)
  );
}

function isEmojiOrPictographCodePoint(code: number): boolean {
  return code >= 0x1f000 && code <= 0x1faff;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isAsciiWhitespaceChar(char: string): boolean {
  return char === " " || char === "\t" || char === "\r" || char === "\n";
}

function splitAsciiWordForTokenEstimate(word: string): string[] {
  if (!word) return [];
  const parts: string[] = [];
  let start = 0;
  for (let index = 1; index < word.length; index++) {
    const current = word.charCodeAt(index);
    const previous = word.charCodeAt(index - 1);
    const next = index + 1 < word.length ? word.charCodeAt(index + 1) : 0;
    const currentUpper = current >= 0x41 && current <= 0x5a;
    const previousLower = previous >= 0x61 && previous <= 0x7a;
    const previousUpper = previous >= 0x41 && previous <= 0x5a;
    const nextLower = next >= 0x61 && next <= 0x7a;
    // estimateTokens / XMLHTTPRequest-style identifier boundaries are token
    // boundaries in common BPE vocabularies far more often than ordinary
    // lowercase English words are.
    if (currentUpper && (previousLower || (previousUpper && nextLower))) {
      parts.push(word.slice(start, index));
      start = index;
    }
  }
  parts.push(word.slice(start));
  return parts.filter(Boolean);
}

function estimateAsciiWordTokens(word: string): number {
  let cost = 0;
  for (const part of splitAsciiWordForTokenEstimate(word)) {
    // Common English words and camel-case identifier components are usually
    // single BPE tokens even when fairly long (for example Configuration).
    // Very long concatenated/rare strings still scale instead of being flat.
    cost += part.length <= 13 ? 1 : Math.ceil(part.length / 7);
  }
  return cost;
}

/**
 * Layered token estimator used by context budgeting.
 *
 * This is intentionally not advertised as an exact tokenizer. It approximates
 * modern BPE behaviour with separate layers for:
 * - ASCII words/camel-case identifiers (token-dense code and JSON keys),
 * - number runs, punctuation runs, ordinary spaces, newlines and indentation,
 * - CJK/wide scripts, emoji, and other non-ASCII text.
 *
 * The previous estimator charged every ASCII byte as 1/4 token and every CJK
 * codepoint as 1.5 tokens. That badly underestimated JSON punctuation and
 * short string keys while badly overestimating ordinary simplified Chinese.
 * The constants below are heuristic cl100k-style approximations validated by
 * the repository's fixture corpus and tuned to avoid systematic low bias in
 * mixed code/prose context budgeting.
 * Keep the public signature compatible with the legacy shared estimator.
 */
export function estimateTokens(value: unknown): number {
  if (value === undefined) return 0;
  // Top-level ConversationMessage metadata is local journal/session bookkeeping
  // and is not serialized into provider requests. Keep the generic object
  // behaviour unchanged, but do not charge model context budget for that
  // internal field when the input is recognizably a message array.
  let imageTokens = 0;
  const estimationInput = Array.isArray(value)
    ? value.map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return item;
      const copy = { ...(item as Record<string, unknown>) };
      if (copy.role === "system" || copy.role === "user" || copy.role === "assistant" || copy.role === "tool") delete copy.metadata;
      if (copy.role === "user" && Array.isArray(copy.content)) {
        const parts = copy.content as UserContentPart[];
        for (const part of parts) {
          if (part?.type === "image") imageTokens += estimateImageTokens(part);
        }
        copy.content = userContentText(parts);
      }
      return copy;
    })
    : value;
  const serialized = typeof estimationInput === "string" ? estimationInput : JSON.stringify(estimationInput);
  if (!serialized) return imageTokens;

  let tokens = 0;
  let index = 0;
  while (index < serialized.length) {
    const code = serialized.codePointAt(index) ?? 0;
    if (code > 0x7f) {
      tokens += isEmojiOrPictographCodePoint(code)
        ? 1.5
        : isCjkOrWideTokenCodePoint(code)
          ? 0.95
          : 0.75;
      index += code > 0xffff ? 2 : 1;
      continue;
    }

    const char = serialized[index]!;
    if (isAsciiLetter(code)) {
      let end = index + 1;
      while (end < serialized.length) {
        const nextCode = serialized.charCodeAt(end);
        if (!isAsciiLetter(nextCode)) break;
        end++;
      }
      tokens += estimateAsciiWordTokens(serialized.slice(index, end));
      index = end;
      continue;
    }

    if (isAsciiDigit(code)) {
      let end = index + 1;
      while (end < serialized.length && isAsciiDigit(serialized.charCodeAt(end))) end++;
      tokens += Math.max(1, Math.ceil((end - index) / 3));
      index = end;
      continue;
    }

    if (isAsciiWhitespaceChar(char)) {
      let end = index + 1;
      while (end < serialized.length && isAsciiWhitespaceChar(serialized[end]!)) end++;
      const run = serialized.slice(index, end);
      const newlineCount = (run.match(/\n/g) ?? []).length;
      const afterFinalNewline = newlineCount ? run.slice(run.lastIndexOf("\n") + 1) : "";
      const indentationChars = afterFinalNewline.length;
      let indentationColumns = 0;
      for (const indentChar of afterFinalNewline) indentationColumns += indentChar === "\t" ? 4 : 1;
      const ordinaryWhitespace = Math.max(0, run.length - newlineCount - indentationChars);
      // Spaces between words normally merge into the next BPE token, while
      // line-leading indentation in JSON/code is much more token-dense.
      tokens += newlineCount * 0.55 + ordinaryWhitespace * 0.025 + indentationColumns * 0.28;
      index = end;
      continue;
    }

    // Remaining ASCII is punctuation/symbol text. Runs such as `":"` often
    // merge in JSON, but isolated structural punctuation is rarely free.
    let end = index + 1;
    while (end < serialized.length) {
      const nextCode = serialized.charCodeAt(end);
      const nextChar = serialized[end]!;
      if (nextCode > 0x7f || isAsciiLetter(nextCode) || isAsciiDigit(nextCode) || isAsciiWhitespaceChar(nextChar)) break;
      end++;
    }
    tokens += Math.max(0.75, (end - index) * 0.4);
    index = end;
  }
  return Math.ceil(tokens) + imageTokens;
}

export function estimateMessageTokens(messages: ConversationMessage[]): number {
  return estimateTokens(messages);
}

export function computeContextBudget(messages: ConversationMessage[], contextWindow: number | null | undefined, outputReserve = 8192): ContextBudget {
  const estimatedTokens = estimateMessageTokens(messages);
  if (!contextWindow || contextWindow <= 0) {
    return {
      contextWindow: null,
      inputBudget: Number.POSITIVE_INFINITY,
      outputBudget: outputReserve,
      toolResultBudget: 32 * 1024,
      compactionThreshold: Number.POSITIVE_INFINITY,
      estimatedTokens,
      utilization: 0,
    };
  }
  const effectiveOutputReserve = Math.min(outputReserve, Math.max(256, Math.floor(contextWindow * 0.25)));
  const inputBudget = Math.max(512, contextWindow - effectiveOutputReserve);
  return {
    contextWindow,
    inputBudget,
    outputBudget: effectiveOutputReserve,
    toolResultBudget: Math.max(4096, Math.floor(contextWindow * 0.08)),
    compactionThreshold: Math.floor(inputBudget * 0.82),
    estimatedTokens,
    utilization: estimatedTokens / inputBudget,
  };
}

function assistantToolCallIds(message: ConversationMessage): string[] {
  return message.role === "assistant" ? (message.toolCalls ?? []).map((call) => call.id) : [];
}

export function isSafeCompactionCut(messages: ConversationMessage[], cutIndex: number): boolean {
  if (cutIndex <= 0 || cutIndex > messages.length) return false;
  const assistantIndexByCall = new Map<string, number>();
  messages.forEach((message, index) => {
    for (const id of assistantToolCallIds(message)) assistantIndexByCall.set(id, index);
  });
  for (let index = cutIndex; index < messages.length; index++) {
    const message = messages[index];
    if (message?.role === "tool") {
      const assistantIndex = assistantIndexByCall.get(message.toolCallId);
      if (assistantIndex !== undefined && assistantIndex < cutIndex) return false;
    }
  }
  for (let index = 0; index < cutIndex; index++) {
    const message = messages[index];
    if (message?.role !== "assistant") continue;
    for (const call of message.toolCalls ?? []) {
      const resultIndex = messages.findIndex((item, itemIndex) => itemIndex >= index && item.role === "tool" && item.toolCallId === call.id);
      if (resultIndex >= cutIndex) return false;
    }
  }
  return true;
}

export function findSafeCompactionCut(messages: ConversationMessage[], desiredCut: number): number | null {
  const bounded = Math.max(1, Math.min(messages.length - 1, desiredCut));
  for (let cut = bounded; cut < messages.length; cut++) {
    if (isSafeCompactionCut(messages, cut)) return cut;
  }
  for (let cut = bounded - 1; cut >= 1; cut--) {
    if (isSafeCompactionCut(messages, cut)) return cut;
  }
  return null;
}

function isCompactionMessage(message: ConversationMessage): boolean {
  return message.role === "user" && (message.metadata?.compaction === true || userContentText(message.content).startsWith("[Context compacted]"));
}

function isRealUserMessage(message: ConversationMessage): boolean {
  if (message.role !== "user" || isCompactionMessage(message)) return false;
  return Boolean(userContentText(message.content).trim()) || userContentHasImages(message.content);
}

interface ContinuationState {
  originalGoal: string;
  userRequirements: string[];
  files: string[];
  commands: string[];
  errors: string[];
  latestPlan: string;
}

function boundedString(value: unknown, maxChars: number): string {
  return typeof value === "string" ? truncate(value.replace(/\s+/g, " ").trim(), maxChars) : "";
}

function boundedStringArray(value: unknown, maxItems: number, maxChars: number): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => boundedString(item, maxChars)).filter(Boolean).slice(0, maxItems);
}

function mergeBoundedStrings(groups: string[][], maxItems: number): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const group of groups) {
    for (const item of group) {
      const key = item.toLowerCase();
      if (!item || seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
      if (merged.length >= maxItems) return merged;
    }
  }
  return merged;
}

function structuredCompactionState(message: ConversationMessage | undefined): Partial<ContinuationState> {
  if (!message || !isCompactionMessage(message)) return {};
  const raw = message.metadata?.continuationState;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const row = raw as Record<string, unknown>;
  return {
    ...(typeof row.originalGoal === "string" ? { originalGoal: truncate(row.originalGoal, 4000) } : {}),
    ...(Array.isArray(row.userRequirements) ? { userRequirements: boundedStringArray(row.userRequirements, 16, 420) } : {}),
    ...(Array.isArray(row.files) ? { files: boundedStringArray(row.files, 80, 300) } : {}),
    ...(Array.isArray(row.commands) ? { commands: boundedStringArray(row.commands, 20, 240) } : {}),
    ...(Array.isArray(row.errors) ? { errors: boundedStringArray(row.errors, 10, 500) } : {}),
    ...(typeof row.latestPlan === "string" ? { latestPlan: truncate(row.latestPlan, 1000) } : {}),
  };
}

function latestStructuredCompactionState(messages: ConversationMessage[]): Partial<ContinuationState> {
  const latest = [...messages].reverse().find((message) => isCompactionMessage(message) && message.metadata?.continuationState);
  return structuredCompactionState(latest);
}

function collectContinuationState(messages: ConversationMessage[]): ContinuationState {
  const prior = latestStructuredCompactionState(messages);
  const userRows = messages.filter(isRealUserMessage).map((message) => truncate(userContentText(message.role === "user" ? message.content : "").replace(/\s+/g, " ").trim() || "[image]", 420));
  const firstDirect = userRows[0] ?? "";
  const constraintPattern = /\b(?:never|must|required|do not|don't|only use|must not)\b|禁止|不得|必须|只能|不要/i;
  const priorRequirements = prior.userRequirements ?? [];
  const priorPinned = priorRequirements.filter((row) => constraintPattern.test(row));
  const priorOther = priorRequirements.filter((row) => !constraintPattern.test(row));
  const nonInitialUsers = prior.originalGoal ? userRows : userRows.slice(1);
  const newPinned = nonInitialUsers.filter((row) => constraintPattern.test(row));
  const allPinned = mergeBoundedStrings([newPinned.slice().reverse(), priorPinned.slice().reverse()], 10).reverse();
  const pinnedSet = new Set(allPinned.map((row) => row.toLowerCase()));
  const newRecent = nonInitialUsers.filter((row) => !pinnedSet.has(row.toLowerCase())).slice(-8);
  const recentFill = mergeBoundedStrings(
    [newRecent.slice().reverse(), priorOther.slice().reverse()],
    Math.max(0, 16 - allPinned.length),
  ).reverse();
  const mergedRequirements = mergeBoundedStrings([allPinned, recentFill], 16);

  const files: string[] = [];
  const commands: string[] = [];
  const errors: string[] = [];
  const todos: string[] = [];
  for (const message of messages) {
    if (message.role === "assistant") {
      for (const call of message.toolCalls ?? []) {
        try {
          const input = JSON.parse(call.argumentsJson || "{}") as Record<string, unknown>;
          if (typeof input.path === "string") files.push(boundedString(input.path, 300));
          if (call.name === "run_command" && typeof input.command === "string") commands.push(boundedString(input.command, 240));
        } catch {}
      }
    }
    if (message.role === "tool") {
      if (message.isError || /^error:/i.test(message.content)) errors.push(`${message.name}: ${truncate(message.content.replace(/\s+/g, " "), 500)}`);
      if (message.name === "todo" || message.name === "todo_write") todos.push(truncate(message.content, 1000));
    }
  }

  return {
    originalGoal: prior.originalGoal || firstDirect,
    userRequirements: mergedRequirements,
    files: mergeBoundedStrings([files.filter(Boolean).reverse(), (prior.files ?? []).slice().reverse()], 80).reverse(),
    commands: mergeBoundedStrings([commands.filter(Boolean).slice(-20).reverse(), (prior.commands ?? []).slice().reverse()], 20).reverse(),
    errors: mergeBoundedStrings([errors.filter(Boolean).slice(-10).reverse(), (prior.errors ?? []).slice().reverse()], 10).reverse(),
    latestPlan: todos.at(-1) ?? prior.latestPlan ?? "",
  };
}

function firstUserGoal(messages: ConversationMessage[]): string {
  return collectContinuationState(messages).originalGoal;
}

function latestUserRequest(messages: ConversationMessage[]): string {
  const latest = [...messages].reverse().find(isRealUserMessage);
  return latest?.role === "user" ? truncate(userContentText(latest.content).trim() || (userContentHasImages(latest.content) ? "[image]" : ""), 4000) : "";
}

function userRequirementDigest(state: ContinuationState, latestRequest: string): string {
  const lines: string[] = [];
  if (state.originalGoal) lines.push(`1. Initial goal: ${truncate(state.originalGoal, 420)}`);
  state.userRequirements.slice(0, 12).forEach((row) => lines.push(`${lines.length + 1}. User requirement or correction: ${truncate(row, 220)}`));
  if (latestRequest && latestRequest !== state.originalGoal) lines.push(`${lines.length + 1}. Latest request: ${truncate(latestRequest, 1200)}`);
  return truncate(lines.join("\n"), 3600);
}

export function deterministicContinuationFacts(messages: ConversationMessage[], _options: { includePriorCompaction?: boolean } = {}): string {
  const state = collectContinuationState(messages);
  const requirements = userRequirementDigest(state, latestUserRequest(messages));
  return truncate([
    "Deterministic task state:",
    requirements ? `User requirements and constraints:\n${requirements}` : "",
    state.files.length ? `Files mentioned or modified: ${state.files.join(", ")}` : "",
    state.commands.length ? `Commands run: ${state.commands.join(" | ")}` : "",
    state.errors.length ? `Important errors: ${state.errors.join(" | ")}` : "",
    state.latestPlan ? `Latest plan state: ${state.latestPlan}` : "",
  ].filter(Boolean).join("\n"), 14000);
}

export function deterministicConversationSummary(messages: ConversationMessage[]): string {
  return [
    "Deterministic continuation summary (model summarization unavailable):",
    firstUserGoal(messages) ? `Original goal: ${firstUserGoal(messages)}` : "",
    latestUserRequest(messages) ? `Latest user request: ${latestUserRequest(messages)}` : "",
    deterministicContinuationFacts(messages),
    "Continue from the preserved recent messages without repeating completed side-effecting tool calls.",
  ].filter(Boolean).join("\n");
}

export function buildCompactionReplacement(args: {
  messages: ConversationMessage[];
  summary: string;
  keepRecentMessages?: number;
}): { messages: ConversationMessage[]; removedCount: number; cutIndex: number } | null {
  const keepRecent = Math.max(4, args.keepRecentMessages ?? 14);
  if (args.messages.length <= keepRecent + 4) return null;
  const desiredCut = args.messages.length - keepRecent;
  const cutIndex = findSafeCompactionCut(args.messages, desiredCut);
  if (!cutIndex) return null;
  const compacted = args.messages.slice(0, cutIndex);
  const continuationState = collectContinuationState(compacted);
  const originalGoal = continuationState.originalGoal;
  const latest = latestUserRequest(args.messages);
  const facts = deterministicContinuationFacts(compacted);
  const summaryContent = truncate([
    "[Context compacted]",
    originalGoal ? `Original user goal:\n${originalGoal}` : "",
    latest ? `Latest user request:\n${latest}` : "",
    facts,
    "Summary of earlier work:",
    truncate(args.summary.trim() || "Earlier context was compacted.", 24000),
    "Tool calls and results before this point were already completed; do not repeat their side effects unless the user asks or verification shows they did not happen.",
  ].filter(Boolean).join("\n\n"), 36000);
  return {
    messages: [{
      role: "user",
      content: summaryContent,
      metadata: {
        compaction: true,
        continuationState: {
          originalGoal: continuationState.originalGoal,
          userRequirements: continuationState.userRequirements,
          files: continuationState.files,
          commands: continuationState.commands,
          errors: continuationState.errors,
          latestPlan: continuationState.latestPlan,
        },
      },
    }, ...args.messages.slice(cutIndex)],
    removedCount: cutIndex,
    cutIndex,
  };
}

export function foldLargeToolOutputs(messages: ConversationMessage[], options: { maxChars?: number; protectLastMessages?: number } = {}): { messages: ConversationMessage[]; foldedCount: number } {
  const maxChars = Math.max(1200, options.maxChars ?? 8000);
  const protectLast = Math.max(0, options.protectLastMessages ?? 2);
  const protectedStart = Math.max(0, messages.length - protectLast);
  let foldedCount = 0;
  const folded = messages.map((message, index) => {
    if (message.role !== "tool" || index >= protectedStart || message.content.length <= maxChars) return message;
    const head = truncate(message.content, Math.floor(maxChars * 0.35));
    const tail = message.content.slice(-Math.floor(maxChars * 0.35));
    foldedCount += 1;
    return {
      ...message,
      content: [
        `[large tool output folded for context budget; toolCallId=${message.toolCallId}; original ${message.content.length} chars]`,
        "--- output head ---",
        head,
        "--- output tail ---",
        tail,
        "Re-read the relevant source file or rerun a safe read-only command if more detail is required. Do not repeat side-effecting commands merely to recover this output.",
      ].join("\n"),
    };
  });
  return { messages: folded, foldedCount };
}

export function buildTaskStateContext(messages: ConversationMessage[], todos?: Array<{ content: string; status: string; priority?: string }>): string {
  const facts = deterministicContinuationFacts(messages, { includePriorCompaction: false });
  const todoText = todos?.length
    ? `Current plan:\n${todos.slice(0, 30).map((todo, index) => `${index + 1}. [${todo.status}] ${truncate(todo.content, 240)}`).join("\n")}`
    : "";
  return truncate([
    "[Yanhuo task state - ephemeral runtime context]",
    "This is runtime state generated by the harness, not a new user instruction or requirement.",
    facts,
    todoText,
    "Use this state to avoid repeating completed work. It is not hidden chain-of-thought and must not be treated as a substitute for reading current files.",
  ].filter(Boolean).join("\n\n"), 12000);
}

export class ContextManager {
  shouldCompact(messages: ConversationMessage[], options: CompactionOptions = {}): boolean {
    const window = options.contextWindow ?? null;
    if (!window || messages.length < 8) return false;
    const budget = computeContextBudget(messages, window);
    const estimatedTokens = budget.estimatedTokens + Math.max(0, options.overheadTokens ?? 0);
    return estimatedTokens >= Math.floor(budget.inputBudget * (options.thresholdRatio ?? 0.82));
  }

  async compact(args: {
    messages: ConversationMessage[];
    contextWindow?: number | null;
    keepRecentMessages?: number;
    summarize: (text: string) => Promise<string>;
    maxSummaryInputChars?: number;
  }): Promise<CompactionResult | null> {
    const beforeTokens = estimateMessageTokens(args.messages);
    const keepRecent = Math.max(4, args.keepRecentMessages ?? 14);
    // The fold threshold must sit meaningfully below the hard tool-result storage
    // cap (core truncates stored outputs at toolResultBudget*4 chars, itself capped
    // at 32 KiB). The previous `contextWindow * 2` char budget exceeded that cap for
    // every realistic window, so no stored output could ever grow large enough to be
    // folded and folding was dead code in production. Half the per-tool budget keeps
    // one aged output from dominating the post-compaction context while the two most
    // recent messages stay fully intact.
    const foldToolResultTokens = args.contextWindow ? Math.max(4096, Math.floor(args.contextWindow * 0.08)) : 4096;
    const foldToolResultCharCap = Math.min(32 * 1024, Math.max(1200, foldToolResultTokens * 4));
    const initialFold = foldLargeToolOutputs(args.messages, {
      maxChars: Math.max(2400, Math.floor(foldToolResultCharCap / 2)),
      protectLastMessages: 2,
    });
    const workingMessages = initialFold.messages;
    if (workingMessages.length <= 8) {
      const afterTokens = estimateMessageTokens(workingMessages);
      if (!initialFold.foldedCount || afterTokens >= beforeTokens) return null;
      return {
        messages: workingMessages,
        summary: "Large tool outputs were folded because the conversation was too short for boundary compaction.",
        beforeTokens,
        afterTokens,
        removedCount: 0,
      };
    }
    const cut = findSafeCompactionCut(workingMessages, workingMessages.length - keepRecent);
    if (!cut) {
      const afterTokens = estimateMessageTokens(workingMessages);
      if (!initialFold.foldedCount || afterTokens >= beforeTokens) return null;
      return {
        messages: workingMessages,
        summary: "Large tool outputs were folded because no safe compaction boundary existed.",
        beforeTokens,
        afterTokens,
        removedCount: 0,
      };
    }

    const source = workingMessages.slice(0, cut);
    const targetTokens = args.contextWindow && args.contextWindow > 0
      ? Math.floor(computeContextBudget([], args.contextWindow).inputBudget * 0.72)
      : Number.POSITIVE_INFINITY;
    const keepCandidates = [...new Set([
      keepRecent,
      Math.max(4, Math.floor(keepRecent * 0.75)),
      Math.max(4, Math.floor(keepRecent * 0.5)),
      4,
    ])];
    const applyFreePressurePasses = (messages: ConversationMessage[]): ConversationMessage[] => {
      let compacted = messages;
      if (args.contextWindow && args.contextWindow > 0) {
        for (const maxChars of [6000, 3000, 1200]) {
          if (estimateMessageTokens(compacted) <= targetTokens) break;
          compacted = foldLargeToolOutputs(compacted, { maxChars, protectLastMessages: 0 }).messages;
        }
        if (estimateMessageTokens(compacted) > targetTokens && compacted[0]?.metadata?.compaction === true) {
          const summaryCap = Math.max(2400, Math.floor(targetTokens * 3));
          compacted = [{ ...compacted[0], content: truncate(userContentText(compacted[0].content), summaryCap) }, ...compacted.slice(1)];
        }
      }
      return compacted;
    };

    // Economically important pre-check before the paid summarize call. Build
    // the cheapest honest replacement (empty model summary plus the mandatory
    // deterministic continuation/boilerplate) and apply every free folding or
    // truncation pass that the real path can apply. A model summary can only
    // add tokens to that floor; it cannot make a below-floor replacement free.
    // If even that floor is not smaller than the input, summarization is
    // guaranteed to be pure cost with zero possible token progress, so do not
    // invoke it. compact() is deliberately stateless and cannot remember this
    // decision per session: callers must treat null as stable until the message
    // input changes. Borderline summaries can still disprove profitability only
    // after one call; the authoritative afterTokens check below prevents that
    // result from being applied.
    let paidSummaryCanPlausiblyProfit = false;
    for (const candidateKeep of keepCandidates) {
      const minimumCostCandidate = buildCompactionReplacement({
        messages: workingMessages,
        summary: "",
        keepRecentMessages: candidateKeep,
      });
      if (!minimumCostCandidate) continue;
      if (estimateMessageTokens(applyFreePressurePasses(minimumCostCandidate.messages)) < beforeTokens) {
        paidSummaryCanPlausiblyProfit = true;
        break;
      }
    }
    if (!paidSummaryCanPlausiblyProfit) return null;

    let summary: string;
    const scaledSummaryInput = args.contextWindow
      ? Math.min(args.maxSummaryInputChars ?? 60000, Math.max(12000, Math.floor(args.contextWindow * 2.5)))
      : (args.maxSummaryInputChars ?? 60000);
    try {
      summary = await args.summarize(truncate(JSON.stringify(source), scaledSummaryInput));
      if (!summary.trim()) throw new Error("empty summary");
    } catch {
      summary = deterministicConversationSummary(source);
    }
    let replacement: { messages: ConversationMessage[]; removedCount: number; cutIndex: number } | null = null;
    let bestReplacement: { messages: ConversationMessage[]; removedCount: number; cutIndex: number } | null = null;
    let bestTokens = Number.POSITIVE_INFINITY;
    for (const candidateKeep of keepCandidates) {
      const candidate = buildCompactionReplacement({
        messages: workingMessages,
        summary,
        keepRecentMessages: candidateKeep,
      });
      if (!candidate) continue;
      const tokens = estimateMessageTokens(candidate.messages);
      if (tokens < bestTokens) {
        bestTokens = tokens;
        bestReplacement = candidate;
      }
      if (tokens <= targetTokens) {
        replacement = candidate;
        break;
      }
    }
    replacement ??= bestReplacement;
    if (!replacement) return null;

    const compactedMessages = applyFreePressurePasses(replacement.messages);
    const afterTokens = estimateMessageTokens(compactedMessages);
    // Compaction is only worth applying when it makes real token progress.
    // Returning a zero/negative-progress replacement would cause the caller to
    // retry this same paid operation on every subsequent step of the turn.
    if (afterTokens >= beforeTokens) return null;

    return {
      messages: compactedMessages,
      summary,
      beforeTokens,
      afterTokens,
      removedCount: replacement.removedCount,
    };
  }
}

export function validateToolMessagePairing(messages: ConversationMessage[]): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  const pending = new Map<string, string>();
  messages.forEach((message, index) => {
    if (message.role === "assistant") {
      for (const call of message.toolCalls ?? []) pending.set(call.id, `${call.name} at assistant message ${index}`);
    } else if (message.role === "tool") {
      if (!pending.has(message.toolCallId)) errors.push(`orphan tool result ${message.toolCallId} at message ${index}`);
      else pending.delete(message.toolCallId);
    }
  });
  for (const [id, where] of pending) errors.push(`missing tool result for ${id} (${where})`);
  return { ok: errors.length === 0, errors };
}
