import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { YANHUO_VERSION } from "../../shared/src/version";
import { resolveMcpTransport, validateMcpServerConfig } from "./config";
import { McpError, mcpErrorMessage, normalizeMcpRpcError } from "./errors";
import { closeChildProcess, trackChildProcessIdentity } from "./process";
import {
  getMcpPrompt,
  listAllMcpPrompts,
  listAllMcpResources,
  listMcpPromptsPage,
  listMcpResourcesPage,
  readMcpResource,
} from "./resourceapi";
import { callMcpTool, listAllMcpTools, listMcpToolsPage, parseMcpInitializeResult } from "./toolapi";
import type {
  JsonRpcId,
  McpClientEventHandlers,
  McpClientState,
  McpCloseOptions,
  McpInitializeResult,
  McpNotification,
  McpPrompt,
  McpPromptGetResult,
  McpPromptsListPage,
  McpRequestOptions,
  McpResource,
  McpResourceReadResult,
  McpResourcesListPage,
  McpServerConfig,
  McpTool,
  McpToolCallResult,
  McpToolsListPage,
} from "./types";

const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 10 * 60_000;
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
const TAIL_CHARS = 16 * 1024;

interface PendingRequest {
  id: JsonRpcId;
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  abortListener?: () => void;
  signal?: AbortSignal;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function appendTail(current: string, chunk: string, maxChars = TAIL_CHARS): string {
  const combined = current + chunk;
  return combined.length <= maxChars ? combined : combined.slice(combined.length - maxChars);
}

function clampTimeout(value: number | undefined, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(100, Math.min(MAX_TIMEOUT_MS, Math.floor(value ?? fallback)));
}

function startsJsonObject(value: Buffer): boolean {
  for (const byte of value) {
    if (byte === 0x20 || byte === 0x09 || byte === 0x0d) continue;
    return byte === 0x7b;
  }
  return false;
}

function filteredEnvironment(): Record<string, string> {
  const output: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") output[key] = value;
  }
  return output;
}

function validateConfig(config: McpServerConfig): void {
  validateMcpServerConfig(config);
  if (resolveMcpTransport(config) !== "stdio") {
    throw new McpError(
      "config_error",
      `MCP server ${config.name} is not configured for the stdio transport; use createMcpClient to pick the right client implementation`,
    );
  }
}

function hasPathSeparator(value: string): boolean {
  return value.includes("/") || value.includes("\\");
}

function findPathExtension(command: string, env: Record<string, string>): string | null {
  if (process.platform !== "win32" || path.extname(command) || hasPathSeparator(command)) return null;
  const pathValue = env.PATH ?? env.Path ?? env.path ?? "";
  const extensions = (env.PATHEXT ?? process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean);
  for (const directory of pathValue.split(path.delimiter)) {
    if (!directory) continue;
    for (const extension of extensions) {
      const candidate = path.join(directory, `${command}${extension.toLowerCase()}`);
      const upperCandidate = path.join(directory, `${command}${extension.toUpperCase()}`);
      if (fs.existsSync(candidate) || fs.existsSync(upperCandidate)) return extension;
    }
  }
  return null;
}

function commandNeedsWindowsShell(command: string, env: Record<string, string>): boolean {
  if (process.platform !== "win32") return false;
  if (/\.(cmd|bat)$/i.test(command)) return true;
  const extension = findPathExtension(command, env);
  return extension ? /\.(cmd|bat)$/i.test(extension) : false;
}

function quoteWindowsShellArg(value: string): string {
  if (!value) return '""';
  if (!/[\s&|<>^"%]/.test(value)) return value;
  let output = '"';
  for (const char of value) {
    if (char === "%") output += '"^%"';
    else if (char === '"') output += '""';
    else output += char;
  }
  return `${output}"`;
}

function windowsShellCommandLine(command: string, args: string[]): string {
  return [command, ...args].map(quoteWindowsShellArg).join(" ");
}

export class McpClient {
  readonly serverName: string;
  private readonly config: McpServerConfig;
  private readonly command: string;
  private readonly handlers: McpClientEventHandlers;
  private stateValue: McpClientState = "disconnected";
  private child: ChildProcess | null = null;
  private stderrDecoder = new StringDecoder("utf8");
  private stdoutBuffer: Buffer = Buffer.alloc(0);
  private stderrTail = "";
  private stdoutNoiseTail = "";
  private readonly pending = new Map<JsonRpcId, PendingRequest>();
  private nextRequestId = 1;
  private connectPromise: Promise<McpInitializeResult> | null = null;
  private closePromise: Promise<void> | null = null;
  private initializeResultValue: McpInitializeResult | null = null;
  private intentionallyClosed = false;
  private lastErrorValue: string | null = null;
  private stdoutProtocolError: McpError | null = null;

  constructor(config: McpServerConfig, handlers: McpClientEventHandlers = {}) {
    validateConfig(config);
    this.config = {
      ...config,
      args: [...(config.args ?? [])],
      ...(config.env ? { env: { ...config.env } } : {}),
    };
    // Validated as a non-empty string by validateConfig for stdio transports.
    this.command = config.command as string;
    this.serverName = config.name;
    this.handlers = handlers;
  }

  get state(): McpClientState {
    return this.stateValue;
  }

  get initializeResult(): McpInitializeResult | null {
    return this.initializeResultValue;
  }

  get serverCapabilities(): Record<string, unknown> {
    return this.initializeResultValue?.capabilities ?? {};
  }

  get lastError(): string | null {
    return this.lastErrorValue;
  }

  getStderrTail(): string {
    return this.stderrTail;
  }

  getStdoutNoiseTail(): string {
    return this.stdoutNoiseTail;
  }

  private setState(state: McpClientState): void {
    if (this.stateValue === state) return;
    this.stateValue = state;
    try {
      this.handlers.onStateChange?.(state);
    } catch {}
  }

  private transportError(message: string): McpError {
    return new McpError("transport_closed", message, {
      ...(this.stderrTail ? { stderrTail: this.stderrTail } : {}),
    });
  }

  private writeMessage(message: Record<string, unknown>): void {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      throw this.transportError(`MCP server ${this.serverName} stdin is not writable`);
    }
    stdin.write(`${JSON.stringify(message)}\n`, "utf8");
  }

  private sendNotification(method: string, params?: unknown): void {
    this.writeMessage({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    });
  }

  private sendCancellation(id: JsonRpcId, reason: string): void {
    if (this.stateValue !== "starting" && this.stateValue !== "ready") return;
    try {
      this.sendNotification("notifications/cancelled", { requestId: id, reason });
    } catch {}
  }

  private cleanupPending(entry: PendingRequest): void {
    clearTimeout(entry.timer);
    if (entry.signal && entry.abortListener) entry.signal.removeEventListener("abort", entry.abortListener);
  }

  private rejectPending(entry: PendingRequest, error: unknown, notifyCancelled: boolean, reason = "cancelled"): void {
    if (!this.pending.delete(entry.id)) return;
    this.cleanupPending(entry);
    if (notifyCancelled) this.sendCancellation(entry.id, reason);
    entry.reject(error);
  }

  private rejectAllPending(error: unknown): void {
    for (const entry of [...this.pending.values()]) this.rejectPending(entry, error, false);
  }

  private allocateRequestId(): number {
    const id = this.nextRequestId;
    this.nextRequestId += 1;
    if (this.nextRequestId >= Number.MAX_SAFE_INTEGER) this.nextRequestId = 1;
    return id;
  }

  private sendRequest<T>(method: string, params: unknown, options: McpRequestOptions = {}): Promise<T> {
    if (this.stateValue !== "starting" && this.stateValue !== "ready") {
      return Promise.reject(new McpError("not_connected", `MCP server ${this.serverName} is not connected`));
    }
    if (options.signal?.aborted) {
      return Promise.reject(new McpError("request_cancelled", `MCP request ${method} was cancelled before it was sent`));
    }

    return new Promise<T>((resolve, reject) => {
      const id = this.allocateRequestId();
      const timeoutMs = clampTimeout(options.timeoutMs, this.config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
      let entry: PendingRequest;
      const fail = (error: unknown, reason: string) => {
        this.rejectPending(entry, error, true, reason);
      };
      entry = {
        id,
        method,
        resolve: (value) => resolve(value as T),
        reject,
        timer: setTimeout(() => {
          fail(new McpError("request_timeout", `MCP request ${method} timed out after ${timeoutMs}ms`, {
            ...(this.stderrTail ? { stderrTail: this.stderrTail } : {}),
          }), "timeout");
        }, timeoutMs),
        ...(options.signal ? { signal: options.signal } : {}),
      };
      this.pending.set(id, entry);
      if (options.signal) {
        entry.abortListener = () => {
          fail(new McpError("request_cancelled", `MCP request ${method} was cancelled`), "cancelled by caller");
        };
        options.signal.addEventListener("abort", entry.abortListener, { once: true });
        if (options.signal.aborted) {
          entry.abortListener();
          return;
        }
      }
      try {
        this.writeMessage({
          jsonrpc: "2.0",
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        });
      } catch (error) {
        this.rejectPending(entry, error, false);
      }
    });
  }

  private handleResponse(message: Record<string, unknown>): void {
    const id = message.id;
    if (typeof id !== "string" && typeof id !== "number") return;
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (entry.signal && entry.abortListener) entry.signal.removeEventListener("abort", entry.abortListener);
    if (Object.hasOwn(message, "error")) {
      entry.reject(normalizeMcpRpcError(message.error, this.stderrTail));
    } else {
      entry.resolve(message.result);
    }
  }

  private handleServerRequest(id: JsonRpcId, method: string): void {
    try {
      if (method === "ping") {
        this.writeMessage({ jsonrpc: "2.0", id, result: {} });
      } else {
        this.writeMessage({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `method not supported by this MCP client: ${method}` },
        });
      }
    } catch {}
  }

  private handleProtocolMessage(message: Record<string, unknown>): void {
    const method = message.method;
    const id = message.id;
    const hasId = typeof id === "string" || typeof id === "number";
    if (hasId && typeof method !== "string" && (Object.hasOwn(message, "result") || Object.hasOwn(message, "error"))) {
      this.handleResponse(message);
      return;
    }
    if (hasId && typeof method === "string") {
      this.handleServerRequest(id as JsonRpcId, method);
      return;
    }
    if (!hasId && typeof method === "string") {
      const notification: McpNotification = {
        method,
        ...(message.params !== undefined ? { params: message.params } : {}),
        raw: message,
      };
      try {
        this.handlers.onNotification?.(notification);
      } catch {}
    }
  }

  private handleStdoutLine(line: string): void {
    if (!line.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.stdoutNoiseTail = appendTail(this.stdoutNoiseTail, `${line}\n`);
      try {
        this.handlers.onStdoutNoise?.(line);
      } catch {}
      return;
    }
    if (!isRecord(parsed)) {
      this.stdoutNoiseTail = appendTail(this.stdoutNoiseTail, `${line}\n`);
      try {
        this.handlers.onStdoutNoise?.(line);
      } catch {}
      return;
    }
    this.handleProtocolMessage(parsed);
  }

  private failOversizedStdoutMessage(): void {
    if (this.stdoutProtocolError) return;
    const error = new McpError("protocol_error", `MCP server ${this.serverName} sent a message larger than ${MAX_MESSAGE_BYTES} bytes`);
    this.stdoutProtocolError = error;
    this.stdoutBuffer = Buffer.alloc(0);
    this.lastErrorValue = error.message;
    this.intentionallyClosed = true;
    this.setState("failed");
    this.rejectAllPending(error);

    const child = this.child;
    if (!child || this.closePromise) return;
    try {
      child.stdout?.pause();
    } catch {}
    const closing = closeChildProcess(child, { stdinGraceMs: 50, termGraceMs: 100, killGraceMs: 100 })
      .catch(() => undefined)
      .finally(() => {
        if (this.child === child) this.child = null;
      });
    this.closePromise = closing;
    void closing.finally(() => {
      if (this.closePromise === closing) this.closePromise = null;
    });
  }

  private handleStdoutData(chunk: Buffer | string): void {
    if (this.stdoutProtocolError) return;
    const data = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    if (!data.length) return;
    this.stdoutBuffer = this.stdoutBuffer.length ? Buffer.concat([this.stdoutBuffer, data]) : data;
    for (;;) {
      const newline = this.stdoutBuffer.indexOf(0x0a);
      if (newline === -1) break;
      let line = this.stdoutBuffer.subarray(0, newline);
      if (line.length && line[line.length - 1] === 0x0d) line = line.subarray(0, -1);
      this.stdoutBuffer = this.stdoutBuffer.subarray(newline + 1);
      if (line.length > MAX_MESSAGE_BYTES && startsJsonObject(line)) {
        this.failOversizedStdoutMessage();
        return;
      }
      this.handleStdoutLine(line.toString("utf8"));
    }
    if (this.stdoutBuffer.length > MAX_MESSAGE_BYTES) {
      if (!startsJsonObject(this.stdoutBuffer)) {
        this.stdoutNoiseTail = appendTail(this.stdoutNoiseTail, this.stdoutBuffer.toString("utf8"));
        this.stdoutBuffer = Buffer.alloc(0);
      } else {
        this.failOversizedStdoutMessage();
      }
    }
  }

  private flushDecoders(): void {
    if (!this.stdoutProtocolError && this.stdoutBuffer.length) {
      const line = this.stdoutBuffer[this.stdoutBuffer.length - 1] === 0x0d
        ? this.stdoutBuffer.subarray(0, -1)
        : this.stdoutBuffer;
      this.handleStdoutLine(line.toString("utf8"));
      this.stdoutBuffer = Buffer.alloc(0);
    }
    const stderrRest = this.stderrDecoder.end();
    if (stderrRest) {
      this.stderrTail = appendTail(this.stderrTail, stderrRest);
      try {
        this.handlers.onStderr?.(stderrRest);
      } catch {}
    }
  }

  private handleChildError(error: Error): void {
    this.lastErrorValue = error.message;
    this.rejectAllPending(new McpError("spawn_failed", `failed to start MCP server ${this.serverName}: ${error.message}`, {
      cause: error,
      ...(this.stderrTail ? { stderrTail: this.stderrTail } : {}),
    }));
    if (this.stateValue === "starting") this.setState("failed");
  }

  private handleChildClose(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.child !== child) return;
    this.flushDecoders();
    const intentional = this.intentionallyClosed || this.stateValue === "closing";
    const detail = `MCP server ${this.serverName} exited${code === null ? "" : ` with code ${code}`}${signal ? ` signal ${signal}` : ""}`;
    if (!intentional) this.lastErrorValue = detail;
    this.rejectAllPending(intentional
      ? new McpError("transport_closed", detail)
      : this.transportError(detail));
    this.child = null;
    if (this.stateValue !== "closing") this.setState(this.stdoutProtocolError ? "failed" : intentional ? "closed" : "failed");
  }

  private spawnProcess(): void {
    this.stderrDecoder = new StringDecoder("utf8");
    this.stdoutBuffer = Buffer.alloc(0);
    this.stdoutProtocolError = null;
    const env = { ...filteredEnvironment(), ...(this.config.env ?? {}) };
    const args = [...(this.config.args ?? [])];
    const useWindowsShell = commandNeedsWindowsShell(this.command, env);
    const command = useWindowsShell ? windowsShellCommandLine(this.command, args) : this.command;
    const commandArgs = useWindowsShell ? [] : args;

    let child: ChildProcess;
    try {
      child = spawn(command, commandArgs, {
        ...(this.config.cwd ? { cwd: this.config.cwd } : {}),
        env,
        shell: useWindowsShell,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
      });
    } catch (error) {
      throw new McpError("spawn_failed", `failed to start MCP server ${this.serverName}: ${mcpErrorMessage(error)}`, {
        cause: error,
      });
    }

    trackChildProcessIdentity(child);
    this.child = child;
    child.stdout?.on("data", (chunk: Buffer | string) => {
      this.handleStdoutData(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : this.stderrDecoder.write(chunk);
      if (!text) return;
      this.stderrTail = appendTail(this.stderrTail, text);
      try {
        this.handlers.onStderr?.(text);
      } catch {}
    });
    child.stdin?.on("error", () => undefined);
    child.once("error", (error) => this.handleChildError(error));
    child.once("close", (code, signal) => this.handleChildClose(child, code, signal));
  }

  private parseInitializeResult(raw: unknown): McpInitializeResult {
    return parseMcpInitializeResult(raw, this.serverName, this.config.protocolVersion ?? DEFAULT_PROTOCOL_VERSION);
  }

  private async performConnect(): Promise<McpInitializeResult> {
    this.spawnProcess();
    const requestedVersion = this.config.protocolVersion ?? DEFAULT_PROTOCOL_VERSION;
    try {
      const raw = await this.sendRequest<unknown>("initialize", {
        protocolVersion: requestedVersion,
        capabilities: this.config.capabilities ?? {},
        clientInfo: this.config.clientInfo ?? { name: "yanhuo-coder", version: YANHUO_VERSION },
      }, {
        timeoutMs: clampTimeout(this.config.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS),
      });
      const initializeResult = this.parseInitializeResult(raw);
      this.sendNotification("notifications/initialized");
      this.initializeResultValue = initializeResult;
      this.setState("ready");
      return initializeResult;
    } catch (error) {
      this.lastErrorValue = mcpErrorMessage(error);
      this.intentionallyClosed = true;
      const child = this.child;
      if (child) await closeChildProcess(child, { stdinGraceMs: 150, termGraceMs: 250, killGraceMs: 250 });
      this.child = null;
      this.setState("failed");
      throw error;
    }
  }

  connect(): Promise<McpInitializeResult> {
    if (this.stateValue === "ready" && this.initializeResultValue) return Promise.resolve(this.initializeResultValue);
    if (this.connectPromise) return this.connectPromise;
    if (this.closePromise) {
      return this.closePromise.then(() => this.connect());
    }
    this.intentionallyClosed = false;
    this.lastErrorValue = null;
    this.initializeResultValue = null;
    this.setState("starting");
    this.connectPromise = this.performConnect().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  private async performClose(options: McpCloseOptions): Promise<void> {
    this.intentionallyClosed = true;
    if (this.stateValue !== "closed" && this.stateValue !== "disconnected") this.setState("closing");
    this.rejectAllPending(new McpError("transport_closed", `MCP server ${this.serverName} is closing`));
    const child = this.child;
    if (child) await closeChildProcess(child, options);
    this.child = null;
    this.setState("closed");
  }

  close(options: McpCloseOptions = {}): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = this.performClose(options).finally(() => {
      this.closePromise = null;
    });
    return this.closePromise;
  }

  async request<T = unknown>(method: string, params?: unknown, options: McpRequestOptions = {}): Promise<T> {
    if (this.stateValue !== "ready") throw new McpError("not_connected", `MCP server ${this.serverName} is not ready`);
    return this.sendRequest<T>(method, params, options);
  }

  async ping(options: McpRequestOptions = {}): Promise<void> {
    await this.request("ping", {}, options);
  }

  async listToolsPage(cursor?: string, options: McpRequestOptions = {}): Promise<McpToolsListPage> {
    return listMcpToolsPage((method, params, requestOptions) => this.request(method, params, requestOptions), this.serverName, cursor, options);
  }

  async listTools(options: McpRequestOptions & { maxPages?: number } = {}): Promise<McpTool[]> {
    return listAllMcpTools((method, params, requestOptions) => this.request(method, params, requestOptions), this.serverName, options);
  }

  async callTool(name: string, args: Record<string, unknown> = {}, options: McpRequestOptions = {}): Promise<McpToolCallResult> {
    return callMcpTool((method, params, requestOptions) => this.request(method, params, requestOptions), this.serverName, name, args, options);
  }

  async listResourcesPage(cursor?: string, options: McpRequestOptions = {}): Promise<McpResourcesListPage> {
    return listMcpResourcesPage((method, params, requestOptions) => this.request(method, params, requestOptions), this.serverName, cursor, options);
  }

  async listResources(options: McpRequestOptions & { maxPages?: number } = {}): Promise<McpResource[]> {
    return listAllMcpResources((method, params, requestOptions) => this.request(method, params, requestOptions), this.serverName, options);
  }

  async readResource(uri: string, options: McpRequestOptions = {}): Promise<McpResourceReadResult> {
    return readMcpResource((method, params, requestOptions) => this.request(method, params, requestOptions), this.serverName, uri, options);
  }

  async listPromptsPage(cursor?: string, options: McpRequestOptions = {}): Promise<McpPromptsListPage> {
    return listMcpPromptsPage((method, params, requestOptions) => this.request(method, params, requestOptions), this.serverName, cursor, options);
  }

  async listPrompts(options: McpRequestOptions & { maxPages?: number } = {}): Promise<McpPrompt[]> {
    return listAllMcpPrompts((method, params, requestOptions) => this.request(method, params, requestOptions), this.serverName, options);
  }

  async getPrompt(name: string, args: Record<string, unknown> = {}, options: McpRequestOptions = {}): Promise<McpPromptGetResult> {
    return getMcpPrompt((method, params, requestOptions) => this.request(method, params, requestOptions), this.serverName, name, args, options);
  }
}
