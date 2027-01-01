export type ReasoningEffort = "off" | "low" | "medium" | "high" | "xhigh" | "max";
export type PermissionMode = "plan" | "default" | "acceptEdits" | "bypassPermissions";
export type ProviderProtocol = "openai" | "openai-chat" | "openai-compatible" | "openai-responses" | "anthropic" | "ollama";

export interface ModelMeta {
  id: string;
  label?: string;
  contextWindow?: number | null;
  maxOutputTokens?: number | null;
  supportsReasoning?: boolean;
  reasoningVariants?: ReasoningEffort[];
  supportsTools?: boolean;
  supportsParallelToolCalls?: boolean;
  supportsImages?: boolean;
  supportsStreaming?: boolean;
}

export interface ProviderConfig {
  id: string;
  name: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKey?: string;
  enabled?: boolean;
  isLocal?: boolean;
  defaultModel?: string;
  models: ModelMeta[];
  headers?: Record<string, string>;
  authType?: "auto" | "x-api-key" | "bearer" | "both";
  source?: "manual" | "llm-json" | "zcode" | "local-probe" | "model-proxy" | "config" | "env";
  timeoutMs?: number;
  maxRetries?: number;
  /** Set to false to disable Anthropic ephemeral prompt caching for this provider. */
  promptCache?: boolean;
}

export interface ProvidersState {
  version: number;
  active: {
    providerId: string;
    model: string;
    reasoningEffort: ReasoningEffort;
  };
  providers: ProviderConfig[];
}

export interface ToolCall {
  id: string;
  name: string;
  argumentsJson: string;
}

export type UserContentPart =
  | { type: "text"; text: string }
  | {
      type: "image";
      mimeType: string;
      sha256: string;
      byteLength: number;
      blobRef: string;
      width?: number;
      height?: number;
    };

export type UserMessageContent = string | UserContentPart[];

export type ConversationMessage =
  | { role: "system"; content: string; metadata?: Record<string, unknown> }
  | { role: "user"; content: UserMessageContent; metadata?: Record<string, unknown> }
  | {
      role: "assistant";
      content: string;
      reasoning?: string;
      thinkingSignature?: string;
      toolCalls?: ToolCall[];
      metadata?: Record<string, unknown>;
    }
  | {
      role: "tool";
      toolCallId: string;
      name: string;
      content: string;
      isError?: boolean;
      metadata?: Record<string, unknown>;
    };

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  totalTokens?: number;
}

export interface ModelStreamDelta {
  textDelta?: string;
  reasoningDelta?: string;
}

export interface ModelStepResult {
  text: string;
  reasoning: string;
  toolCalls: ToolCall[];
  thinkingSignature?: string;
  usage: TokenUsage;
  finishReason?: string;
  raw?: unknown;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly?: boolean;
  write?: boolean;
  command?: boolean;
  destructive?: boolean;
  network?: boolean;
  timeoutMs?: number;
  aliases?: string[];
}

export type AgentState =
  | "idle"
  | "running"
  | "thinking"
  | "executing_tool"
  | "waiting_permission"
  | "waiting_user"
  | "compacting"
  | "completed"
  | "cancelled"
  | "interrupted"
  | "failed";

export type AgentEvent =
  | { type: "session.created"; sessionId: string; at: string; data?: Record<string, unknown> }
  | { type: "session.updated"; sessionId: string; at: string; data?: Record<string, unknown> }
  | { type: "turn.started"; sessionId: string; turnId: string; at: string; data?: Record<string, unknown> }
  | { type: "state.changed"; sessionId: string; turnId?: string; state: AgentState; at: string; data?: Record<string, unknown> }
  | { type: "message.delta"; sessionId: string; turnId: string; messageId: string; delta: string; kind: "text" | "reasoning"; at: string }
  | { type: "message.completed"; sessionId: string; turnId: string; messageId: string; text: string; reasoning?: string; at: string }
  | { type: "tool.started"; sessionId: string; turnId: string; toolCallId: string; name: string; input: unknown; at: string }
  | { type: "tool.progress"; sessionId: string; turnId: string; toolCallId: string; name: string; output: string; at: string }
  | { type: "tool.completed"; sessionId: string; turnId: string; toolCallId: string; name: string; input: unknown; output: string; diff?: string; isError?: boolean; at: string }
  | { type: "permission.requested"; sessionId: string; turnId: string; permissionId: string; toolCallId: string; name: string; kind: string; title: string; description: string; input: unknown; at: string }
  | { type: "permission.resolved"; sessionId: string; turnId: string; permissionId: string; toolCallId: string; allowed: boolean; scope: "once" | "session" | "rejected" | "cancelled"; at: string }
  | { type: "user_input.requested"; sessionId: string; turnId: string; requestId: string; toolCallId: string; question: string; schema?: Record<string, unknown>; at: string }
  | { type: "user_input.resolved"; sessionId: string; turnId: string; requestId: string; answer?: string; cancelled: boolean; at: string }
  | { type: "context.compacted"; sessionId: string; turnId?: string; compactionId: string; status: "in_progress" | "completed" | "failed"; beforeTokens?: number; afterTokens?: number; error?: string; at: string }
  | { type: "usage.updated"; sessionId: string; turnId?: string; usage: TokenUsage; stepUsage?: TokenUsage; contextTokens?: number; contextWindow?: number | null; at: string }
  | { type: "plan.updated"; sessionId: string; turnId?: string; entries: Array<{ content: string; status: string; priority?: string }>; at: string }
  | { type: "subagent.updated"; sessionId: string; subagentSessionId: string; parentToolCallId?: string; state: "running" | "idle" | "failed" | "cancelled"; title?: string; model?: string; error?: string; at: string }
  | { type: "turn.steered"; sessionId: string; turnId: string; injectionId: string; text: string; step: number; at: string }
  | { type: "checkpoint.started"; sessionId: string; turnId: string; at: string; data: Record<string, unknown> }
  | { type: "checkpoint.completed"; sessionId: string; turnId: string; at: string; data: Record<string, unknown> }
  | { type: "turn.completed"; sessionId: string; turnId: string; stopReason: "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled" | "error"; text: string; usage: TokenUsage; at: string }
  | { type: "turn.failed"; sessionId: string; turnId: string; error: string; usage: TokenUsage; at: string }
  | { type: "turn.cancelled"; sessionId: string; turnId: string; usage: TokenUsage; at: string };

export type EventListener = (event: AgentEvent) => void;

export interface SessionRecord {
  id: string;
  cwd: string;
  title: string;
  mode: PermissionMode;
  model: string;
  effort: ReasoningEffort;
  effortByModel: Record<string, ReasoningEffort>;
  messages: ConversationMessage[];
  todos: Array<{ content: string; status: "pending" | "in_progress" | "completed"; priority?: string }>;
  usage: TokenUsage;
  contextWindow: number | null;
  status: AgentState;
  createdAt: string;
  updatedAt: string;
  parentSessionId?: string;
  agentId?: string;
  workspace?: string;
  activeTurnId?: string;
  compactionCount?: number;
  metadata?: Record<string, unknown>;
}

export interface TurnResult {
  stopReason: "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled" | "error";
  text: string;
  usage: TokenUsage;
  messageId: string;
  error?: string;
}

export const REASONING_EFFORT_VALUES: readonly ReasoningEffort[] = ["off", "low", "medium", "high", "xhigh", "max"];

export function effortsForModel(meta?: Pick<ModelMeta, "supportsReasoning" | "reasoningVariants"> | null): ReasoningEffort[] {
  if (meta?.supportsReasoning === false) return [];
  if (meta?.reasoningVariants?.length) {
    const allowed = new Set(REASONING_EFFORT_VALUES);
    return meta.reasoningVariants.filter((item, index, arr) => allowed.has(item) && arr.indexOf(item) === index);
  }
  return [...REASONING_EFFORT_VALUES];
}

export function clampEffortForModel(effort: ReasoningEffort | null | undefined, allowed: readonly ReasoningEffort[]): ReasoningEffort {
  if (allowed.length === 0) return "off";
  if (effort && allowed.includes(effort)) return effort;
  if (allowed.includes("medium")) return "medium";
  if (allowed.includes("high")) return "high";
  if (allowed.includes("low")) return "low";
  return allowed[0] ?? "off";
}

export function reasoningBudgetTokens(effort: ReasoningEffort): number {
  switch (effort) {
    case "off": return 0;
    case "low": return 2048;
    case "medium": return 8192;
    case "high": return 16384;
    case "xhigh": return 24576;
    case "max": return 31999;
  }
}

export function toOpenAiReasoningEffort(effort: ReasoningEffort): "low" | "medium" | "high" | undefined {
  switch (effort) {
    case "off": return undefined;
    case "low": return "low";
    case "medium": return "medium";
    case "high":
    case "xhigh":
    case "max": return "high";
  }
}
