import type { McpErrorKind } from "./types";

export interface McpErrorOptions {
  rpcCode?: number;
  data?: unknown;
  stderrTail?: string;
  httpStatus?: number;
  cause?: unknown;
}

export class McpError extends Error {
  readonly kind: McpErrorKind;
  readonly rpcCode?: number;
  readonly data?: unknown;
  readonly stderrTail?: string;
  readonly httpStatus?: number;

  constructor(kind: McpErrorKind, message: string, options: McpErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "McpError";
    this.kind = kind;
    if (options.rpcCode !== undefined) this.rpcCode = options.rpcCode;
    if (options.data !== undefined) this.data = options.data;
    if (options.stderrTail !== undefined) this.stderrTail = options.stderrTail;
    if (options.httpStatus !== undefined) this.httpStatus = options.httpStatus;
  }
}

export function isMcpError(error: unknown): error is McpError {
  return error instanceof McpError;
}

export function mcpErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Redact common credential shapes before server/proxy text is retained in diagnostics. */
export function redactMcpDiagnosticSecrets(text: string): string {
  return text
    .replace(/bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(
      /((?:api[-_]?key|access[-_]?token|refresh[-_]?token|authorization|token|secret|password)\s*[=:]\s*)[^\s&,"']+/gi,
      "$1[redacted]",
    )
    .replace(/(sk-[A-Za-z0-9_\-]{8})[A-Za-z0-9_\-]+/g, "$1…[redacted]");
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Normalize a JSON-RPC error object into an McpError of kind server_error. */
export function normalizeMcpRpcError(error: unknown, stderrTail = ""): McpError {
  if (isRecordValue(error)) {
    const code = typeof error.code === "number" ? error.code : -32000;
    const message = typeof error.message === "string" ? error.message : "MCP server returned an error";
    return new McpError("server_error", message, {
      rpcCode: code,
      ...(error.data !== undefined ? { data: error.data } : {}),
      ...(stderrTail ? { stderrTail } : {}),
    });
  }
  return new McpError("protocol_error", "MCP server returned a malformed error object", {
    ...(stderrTail ? { stderrTail } : {}),
  });
}
