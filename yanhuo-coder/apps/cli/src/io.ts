import readline from "node:readline";

export type SigintHandler = (info?: SigintInfo) => void;

export interface SigintInfo {
  activeQuestion: boolean;
  hadText: boolean;
}

export interface ConsoleQuestionResult {
  answer: string;
  cancelled: boolean;
  closed: boolean;
  interrupted: boolean;
  hadText: boolean;
}

type Writable = {
  write(text: string): unknown;
};

interface PendingQuestion {
  finish(result: ConsoleQuestionResult): void;
  readonly hadTextAtStart: boolean;
}

export function stdinIsTTY(): boolean {
  return Boolean((process.stdin as { isTTY?: boolean }).isTTY);
}

export function stdoutIsTTY(): boolean {
  return Boolean((process.stdout as { isTTY?: boolean }).isTTY);
}

const outputClosedHandlers = new Set<() => void>();
let outputClosed = false;
let outputHandlersInstalled = false;

export function isBrokenPipeError(error: unknown): boolean {
  return Boolean(error) && typeof error === "object" && (error as { code?: unknown }).code === "EPIPE";
}

export function cliOutputClosed(): boolean {
  return outputClosed;
}

/** Register a best-effort cancellation callback for a closed downstream pipe. */
export function onCliOutputClosed(handler: () => void): () => void {
  if (outputClosed) {
    queueMicrotask(handler);
    return () => undefined;
  }
  outputClosedHandlers.add(handler);
  return () => outputClosedHandlers.delete(handler);
}

/**
 * A closed pipeline reader is normal CLI control flow, not an uncaught stream
 * failure. Other stream errors deliberately retain normal thrown-error behavior.
 */
export function installCliOutputHandlers(): void {
  if (outputHandlersInstalled) return;
  outputHandlersInstalled = true;
  const handle = (error: unknown) => {
    if (!isBrokenPipeError(error)) throw error;
    outputClosed = true;
    process.exitCode = 0;
    for (const handler of [...outputClosedHandlers]) {
      try { handler(); } catch { /* cancellation is best-effort during pipe teardown */ }
    }
  };
  process.stdout.on("error", handle);
  process.stderr.on("error", handle);
}

export async function readStdinUtf8(): Promise<string> {
  if (stdinIsTTY()) return "";
  process.stdin.setEncoding("utf8");
  let text = "";
  for await (const chunk of process.stdin) {
    text += typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
  }
  return text;
}

export type RawInputSession<T> = (
  input: NodeJS.ReadableStream,
  output: Writable,
  closeSignal: AbortSignal,
) => Promise<T>;

export class ConsolePrompter {
  private rl: readline.Interface | null = null;
  private rlSigintListener: (() => void) | null = null;
  private rlCloseListener: (() => void) | null = null;
  private savedHistory: string[] = [];
  private queue: Promise<void> = Promise.resolve();
  private readonly sigintHandlers = new Set<SigintHandler>();
  private readonly closeController = new AbortController();
  private pendingQuestion: PendingQuestion | null = null;
  private closed = false;

  constructor(
    private readonly input: NodeJS.ReadableStream = process.stdin,
    private readonly output: Writable = process.stderr,
    private readonly completer?: (line: string) => [string[], string],
  ) {}

  get isTTY(): boolean {
    return Boolean((this.input as { isTTY?: boolean }).isTTY);
  }

  get canUseRawMode(): boolean {
    if (this.closed || !this.isTTY) return false;
    const raw = this.input as NodeJS.ReadableStream & { setRawMode?: unknown; readableEnded?: boolean };
    return typeof raw.setRawMode === "function" && !raw.readableEnded;
  }

  get hasActiveQuestion(): boolean {
    return this.pendingQuestion !== null;
  }

  getHistory(): string[] {
    return [...this.savedHistory];
  }

  pushHistory(entry: string): void {
    const cleaned = entry.trim();
    if (!cleaned) return;
    if (this.savedHistory[0] === cleaned) return;
    this.savedHistory = [cleaned, ...this.savedHistory.filter((item) => item !== cleaned)].slice(0, 100);
  }

  onSigint(handler: SigintHandler): () => void {
    this.sigintHandlers.add(handler);
    return () => this.sigintHandlers.delete(handler);
  }

  private captureHistory(rl: readline.Interface): void {
    try {
      const mutable = rl as readline.Interface & { history?: unknown };
      if (Array.isArray(mutable.history)) {
        this.savedHistory = mutable.history.filter((entry): entry is string => typeof entry === "string").slice(0, 100);
      }
    } catch {
      // Ignore read-only readline internals.
    }
  }

  private detachInterface(): void {
    const rl = this.rl;
    if (!rl) return;
    this.captureHistory(rl);
    const onSigint = this.rlSigintListener;
    const onClose = this.rlCloseListener;
    this.rl = null;
    this.rlSigintListener = null;
    this.rlCloseListener = null;
    try {
      // Remove only our own listeners so readline's internal close listener
      // still detaches keypress/data handlers from the input stream cleanly.
      if (onSigint) rl.off("SIGINT", onSigint);
      if (onClose) rl.off("close", onClose);
      rl.close();
    } catch {
      // Detaching readline is best-effort.
    }
  }

  private restoreRawMode(): void {
    const raw = this.input as NodeJS.ReadableStream & { setRawMode?: (mode: boolean) => void };
    if (this.isTTY && typeof raw.setRawMode === "function") {
      try {
        raw.setRawMode(false);
      } catch {
        // The stream may already be destroyed; terminal restoration is best-effort here.
      }
    }
  }

  private ensureInterface(): readline.Interface {
    if (this.rl) return this.rl;
    const rl = readline.createInterface({
      input: this.input,
      output: this.output as NodeJS.WritableStream,
      terminal: this.isTTY,
      crlfDelay: Infinity,
      historySize: 100,
      ...(this.completer ? { completer: this.completer } : {}),
    });
    if (this.savedHistory.length) {
      try {
        const mutable = rl as readline.Interface & { history?: string[] };
        if (Array.isArray(mutable.history)) mutable.history = [...this.savedHistory];
      } catch {
        // Ignore read-only readline internals.
      }
    }
    const onSigint = () => this.handleSigint();
    const onClose = () => this.finishPending({
      answer: "",
      cancelled: true,
      closed: true,
      interrupted: false,
      hadText: this.currentLineHasText(),
    });
    this.rlSigintListener = onSigint;
    this.rlCloseListener = onClose;
    rl.on("SIGINT", onSigint);
    rl.on("close", onClose);
    this.rl = rl;
    return rl;
  }

  private currentLineHasText(): boolean {
    return Boolean(this.rl?.line?.length);
  }

  private clearCurrentLine(): void {
    const rl = this.rl;
    if (!rl) return;
    try {
      const mutable = rl as readline.Interface & { line?: string; cursor?: number };
      if (mutable.line) mutable.line = "";
      if (typeof mutable.cursor === "number") mutable.cursor = 0;
    } catch {
      // Some readline implementations expose read-only internals; cancellation still proceeds.
    }
  }

  private finishPending(result: ConsoleQuestionResult): void {
    const pending = this.pendingQuestion;
    if (!pending) return;
    this.pendingQuestion = null;
    pending.finish(result);
  }

  private handleSigint(): void {
    const hadText = this.currentLineHasText();
    const info: SigintInfo = { activeQuestion: this.pendingQuestion !== null, hadText };
    for (const handler of [...this.sigintHandlers]) {
      try {
        handler(info);
      } catch {
        // A signal handler must never prevent the remaining handlers from running.
      }
    }
    if (this.pendingQuestion) {
      this.clearCurrentLine();
      this.finishPending({
        answer: "",
        cancelled: true,
        closed: false,
        interrupted: true,
        hadText,
      });
    }
  }

  question(prompt: string): Promise<string> {
    return this.questionDetailed(prompt).then((result) => result.answer);
  }

  private pipedLines?: AsyncIterableIterator<string>;

  async readAnswer(prompt: string): Promise<ConsoleQuestionResult> {
    if (this.isTTY) return this.questionDetailed(prompt);
    if (this.closed) throw new Error("input is closed");
    if (!this.pipedLines) {
      this.rl = readline.createInterface({
        input: this.input,
        terminal: false,
        crlfDelay: Infinity,
      });
      this.pipedLines = this.rl[Symbol.asyncIterator]();
    }
    const { value, done } = await this.pipedLines.next();
    return {
      answer: value ?? "",
      cancelled: Boolean(done),
      closed: Boolean(done),
      interrupted: false,
      hadText: Boolean(value),
    };
  }

  questionDetailed(prompt: string): Promise<ConsoleQuestionResult> {
    if (this.closed) return Promise.reject(new Error("input is closed"));
    if (!this.isTTY) return Promise.reject(new Error("interactive input requires a TTY"));
    const result = this.queue.then(() => this.questionNow(prompt));
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private questionNow(prompt: string): Promise<ConsoleQuestionResult> {
    if (this.closed) return Promise.reject(new Error("input is closed"));
    const rl = this.ensureInterface();
    return new Promise<ConsoleQuestionResult>((resolve) => {
      let settled = false;
      const finish = (result: ConsoleQuestionResult) => {
        if (settled) return;
        settled = true;
        rl.off("line", onLine);
        resolve(result);
      };
      const onLine = (answer: string) => {
        const inputEnded = Boolean((this.input as { readableEnded?: boolean }).readableEnded);
        if (inputEnded) {
          finish({
            answer: "",
            cancelled: true,
            closed: true,
            interrupted: false,
            hadText: answer.length > 0,
          });
          return;
        }
        finish({
          answer,
          cancelled: false,
          closed: false,
          interrupted: false,
          hadText: answer.length > 0,
        });
      };

      this.pendingQuestion = {
        hadTextAtStart: false,
        finish,
      };
      rl.on("line", onLine);
      rl.setPrompt(prompt);
      rl.prompt();
    });
  }

  /**
   * Capture cooked-terminal lines while no foreground question is active.
   *
   * The interactive executor uses this while a model turn is running. A normal
   * readline question cannot be active at that point, but a stale readline
   * interface may still own stdin; detach it first so mid-turn lines are not
   * accidentally preserved as the next prompt's initial text. The terminal
   * remains in cooked mode, so the OS/terminal provides normal echo, backspace,
   * and Enter handling without taking over the renderer.
   */
  captureBackgroundLines(onLine: (line: string) => void): () => void {
    if (this.closed || !this.isTTY) return () => undefined;
    this.detachInterface();
    let buffer = "";
    const input = this.input as NodeJS.ReadableStream & { pause?: () => void; resume?: () => void };
    const onData = (chunk: string | Buffer) => {
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      for (;;) {
        const match = buffer.match(/\r?\n/);
        if (!match || match.index === undefined) break;
        const line = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        try {
          onLine(line);
        } catch {
          // Interactive command handlers report their own errors; a bad line
          // must never break the running model turn or terminal input capture.
        }
      }
    };
    input.on("data", onData);
    input.resume?.();
    return () => {
      input.off("data", onData);
      buffer = "";
      try {
        input.pause?.();
      } catch {
        // The stream may already be closed; foreground input setup will handle it.
      }
    };
  }

  /**
   * Run a temporary raw-mode interactive widget (such as a picker) while
   * cleanly detaching readline and guaranteeing raw-mode restoration on exit.
   */
  withRawInput<T>(session: RawInputSession<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error("input is closed"));
    if (!this.canUseRawMode) return Promise.reject(new Error("raw interactive input requires a TTY"));
    const result = this.queue.then(async () => {
      if (this.closed) throw new Error("input is closed");
      this.detachInterface();
      const raw = this.input as NodeJS.ReadableStream & { setRawMode?: (mode: boolean) => void };
      try {
        raw.setRawMode?.(true);
        this.input.resume();
        return await session(this.input, this.output, this.closeController.signal);
      } finally {
        this.restoreRawMode();
        try {
          this.input.pause();
        } catch {
          // Stream may already be ended/destroyed.
        }
      }
    });
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.closeController.abort();
    this.finishPending({
      answer: "",
      cancelled: true,
      closed: true,
      interrupted: false,
      hadText: this.currentLineHasText(),
    });
    this.detachInterface();
    this.restoreRawMode();
  }
}
