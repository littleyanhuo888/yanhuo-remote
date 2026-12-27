/**
 * Lightweight, zero-dependency in-place terminal spinner.
 *
 * Designed for TTY rich mode (unicode braille or ASCII fallback). Automatically
 * stays silent on non-TTY pipes, TERM=dumb, and NO_COLOR / color="none".
 * Timers are always unref()'d so the spinner can never keep the process alive,
 * and stopping/clearing always restores cursor visibility and erases the line.
 */

import {
  formatDurationMs,
  sanitizeTerminalOutput,
  truncateToWidth,
  type Style,
  type TerminalCapabilities,
} from "./terminal";

const UNICODE_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const ASCII_FRAMES = ["|", "/", "-", "\\"] as const;
const DEFAULT_INTERVAL_MS = 90;

export interface SpinnerOptions {
  output: NodeJS.WritableStream;
  capabilities: TerminalCapabilities;
  style: Style;
  /** Override width lookup (e.g. live TTY column resize). */
  getWidth?: () => number;
  /** Frame interval in milliseconds (default 90ms). */
  intervalMs?: number;
  /** Environment map (defaults to process.env). */
  env?: NodeJS.ProcessEnv;
  /** Explicit override to force-enable or disable animation. */
  enabled?: boolean;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
}

export class TerminalSpinner {
  private readonly output: NodeJS.WritableStream;
  private readonly capabilities: TerminalCapabilities;
  private readonly style: Style;
  private readonly getWidth: () => number;
  private readonly intervalMs: number;
  private readonly now: () => number;
  private readonly frames: readonly string[];
  private readonly isEnabled: boolean;

  private timer: ReturnType<typeof setInterval> | null = null;
  private frameIndex = 0;
  private startedAt = 0;
  private label = "";
  private detail = "";
  private hint = "";
  private reasoningLine = "";
  private visibleLines = 0;
  private cursorHidden = false;
  private active = false;

  constructor(options: SpinnerOptions) {
    this.output = options.output;
    this.capabilities = options.capabilities;
    this.style = options.style;
    this.getWidth = options.getWidth ?? (() => {
      const cols = (this.output as { columns?: number }).columns;
      if (this.capabilities.isTTY && typeof cols === "number" && Number.isFinite(cols) && cols >= 8) {
        return Math.floor(cols);
      }
      return this.capabilities.width;
    });
    this.intervalMs = Math.max(40, Math.floor(options.intervalMs ?? DEFAULT_INTERVAL_MS));
    this.now = options.now ?? (() => Date.now());
    const env = options.env ?? process.env;
    const term = (env.TERM ?? "").toLowerCase();
    const canAnimate =
      this.capabilities.isTTY &&
      this.capabilities.color !== "none" &&
      term !== "dumb";
    this.isEnabled = options.enabled !== undefined ? (options.enabled && canAnimate) : canAnimate;
    this.frames = this.capabilities.unicode ? UNICODE_FRAMES : ASCII_FRAMES;
  }

  get enabled(): boolean {
    return this.isEnabled;
  }

  get running(): boolean {
    return this.active;
  }

  /** Start or replace the spinner task label and begin in-place redraws. */
  start(label: string, options: { detail?: string; hint?: string; resetTimer?: boolean; startedAt?: number } = {}): void {
    if (!this.isEnabled) return;
    const shouldReset = options.resetTimer !== false || !this.active;
    if (shouldReset) {
      this.startedAt = options.startedAt ?? this.now();
      this.reasoningLine = "";
    }
    this.label = label;
    this.detail = options.detail ?? "";
    this.hint = options.hint ?? "";
    this.active = true;
    this.ensureTimer();
    this.render();
  }

  /** Update label/detail without resetting the elapsed timer. */
  update(patch: { label?: string; detail?: string; hint?: string; startedAt?: number }): void {
    if (!this.isEnabled) return;
    if (!this.active) {
      this.start(patch.label ?? "", {
        ...(patch.detail !== undefined ? { detail: patch.detail } : {}),
        ...(patch.hint !== undefined ? { hint: patch.hint } : {}),
        ...(patch.startedAt !== undefined ? { startedAt: patch.startedAt } : {}),
      });
      return;
    }
    if (patch.label !== undefined) this.label = patch.label;
    if (patch.detail !== undefined) this.detail = patch.detail;
    if (patch.hint !== undefined) this.hint = patch.hint;
    if (patch.startedAt !== undefined) this.startedAt = patch.startedAt;
    this.render();
  }

  /** Show a folded single-line dim preview of the latest reasoning text. */
  setReasoning(text: string): void {
    if (!this.isEnabled) return;
    const clean = sanitizeTerminalOutput(text)
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((line) => line.replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .at(-1) ?? "";
    if (!clean) return;
    this.reasoningLine = clean;
    if (this.active) this.render();
  }

  /** Format the current primary spinner line (exposed for deterministic inspection). */
  formatLine(): string {
    const frame = this.frames[this.frameIndex % this.frames.length]!;
    const elapsedMs = Math.max(0, this.now() - this.startedAt);
    const elapsed = formatDurationMs(elapsedMs < 1000 ? elapsedMs : Math.floor(elapsedMs / 100) * 100);
    const dot = this.capabilities.unicode ? "·" : "|";
    const ellipsis = this.capabilities.unicode ? "…" : "...";
    const parts: string[] = [this.style.brand(frame), sanitizeTerminalOutput(this.label)];
    let line = `${parts[0]} ${parts[1]}`;
    if (this.detail) line += this.style.dim(` ${dot} ${sanitizeTerminalOutput(this.detail)}`);
    line += this.style.dim(` ${dot} ${elapsed}`);
    if (this.hint) line += this.style.dim(` (${sanitizeTerminalOutput(this.hint)})`);
    return truncateToWidth(line, Math.max(8, this.getWidth()), ellipsis);
  }

  /** Stop the timer, erase all active spinner lines, and restore cursor visibility. */
  clear(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.active = false;
    this.eraseVisible();
    this.restoreCursor();
  }

  /** Stop and clear the spinner completely (alias for clear, resetting reasoning preview). */
  stop(): void {
    this.reasoningLine = "";
    this.label = "";
    this.detail = "";
    this.hint = "";
    this.clear();
  }

  dispose(): void {
    this.stop();
  }

  private ensureTimer(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (!this.active) return;
      this.frameIndex = (this.frameIndex + 1) % this.frames.length;
      this.render();
    }, this.intervalMs);
    this.timer.unref?.();
  }

  private hideCursor(): void {
    if (this.cursorHidden) return;
    try {
      this.output.write("\x1b[?25l");
      this.cursorHidden = true;
    } catch {
      // Ignore write failures on closed streams.
    }
  }

  private restoreCursor(): void {
    if (!this.cursorHidden) return;
    this.cursorHidden = false;
    try {
      this.output.write("\x1b[?25h");
    } catch {
      // Ignore write failures on closed streams.
    }
  }

  private eraseVisible(): void {
    if (this.visibleLines <= 0) return;
    const count = this.visibleLines;
    this.visibleLines = 0;
    try {
      // Move up to the top spinner line and clear everything below it.
      if (count > 1) this.output.write(`\x1b[${count - 1}A`);
      this.output.write("\r\x1b[J");
    } catch {
      // Ignore write failures on closed streams.
    }
  }

  private render(): void {
    if (!this.isEnabled || !this.active) return;
    this.hideCursor();
    const primary = this.formatLine();
    const lines = [primary];
    if (this.reasoningLine) {
      const ellipsis = this.capabilities.unicode ? "…" : "...";
      const width = Math.max(8, this.getWidth());
      const preview = truncateToWidth(`  ${this.style.dim(this.reasoningLine)}`, width, ellipsis);
      lines.push(preview);
    }
    try {
      if (this.visibleLines > 1) this.output.write(`\x1b[${this.visibleLines - 1}A`);
      this.output.write(`\r\x1b[J${lines.join("\n")}`);
      this.visibleLines = lines.length;
    } catch {
      this.clear();
    }
  }
}
