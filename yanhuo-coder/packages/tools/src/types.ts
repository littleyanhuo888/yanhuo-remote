import type { ToolDefinition } from "../../shared/src/index";

export type { ToolDefinition } from "../../shared/src/index";

export interface AskUserRequest {
  question: string;
  schema?: Record<string, unknown>;
  toolCallId?: string;
  sessionId?: string;
  turnId?: string;
}

export interface AskUserResponse {
  answer?: string;
  cancelled?: boolean;
  metadata?: Record<string, unknown>;
}

export type AskUserCallback = (request: AskUserRequest) => Promise<AskUserResponse | string>;

export interface ToolExecutionContext {
  cwd: string;
  signal: AbortSignal;
  onProgress?: (text: string) => void;
  sessionId?: string;
  turnId?: string;
  toolCallId?: string;
  askUser?: AskUserCallback;
}

export interface ToolExecutionResult {
  output: string;
  diff?: string;
  isError?: boolean;
  metadata?: Record<string, unknown>;
}

export type ToolHandler = (
  input: Record<string, unknown>,
  ctx: ToolExecutionContext,
) => Promise<ToolExecutionResult>;

export interface RegisteredTool {
  name: string;
  definition: ToolDefinition;
  handler: ToolHandler;
  aliases: string[];
}
