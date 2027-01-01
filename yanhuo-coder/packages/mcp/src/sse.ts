/**
 * Incremental Server-Sent Events (SSE) parser following the WHATWG event stream
 * interpretation rules, as required by the MCP Streamable HTTP transport.
 *
 * Lenient by design: a partial line or a pending (unterminated) event at end of
 * stream is still processed, because MCP servers sometimes close the POST
 * response stream immediately after the final `data:` block.
 */

export interface SseEvent {
  /** Event type; defaults to "message" when the server omits the `event:` field. */
  type: string;
  /** Event data with multi-line `data:` fields joined by "\n" (trailing newline removed). */
  data: string;
  /** Last seen event id (`id:` field), if any. */
  id?: string;
}

export interface SseParserOptions {
  /** Maximum characters accumulated for a single event's data before failing. */
  maxDataChars?: number;
  /** Maximum characters of a single line before failing. */
  maxLineChars?: number;
}

const DEFAULT_MAX_DATA_CHARS = 8 * 1024 * 1024;
const DEFAULT_MAX_LINE_CHARS = 8 * 1024 * 1024;

export class SseParserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SseParserError";
  }
}

export class SseParser {
  private buffer = "";
  private scanOffset = 0;
  private dataBuffer = "";
  private eventTypeBuffer = "";
  private lastEventIdValue: string | undefined;
  private readonly maxDataChars: number;
  private readonly maxLineChars: number;

  constructor(options: SseParserOptions = {}) {
    this.maxDataChars = Math.max(1024, Math.floor(options.maxDataChars ?? DEFAULT_MAX_DATA_CHARS));
    this.maxLineChars = Math.max(1024, Math.floor(options.maxLineChars ?? DEFAULT_MAX_LINE_CHARS));
  }

  get lastEventId(): string | undefined {
    return this.lastEventIdValue;
  }

  /** Feed a chunk of text; returns all events completed by this chunk. */
  feed(text: string): SseEvent[] {
    this.buffer += text;
    return this.processLines(false);
  }

  /** Flush at end of stream; returns any events completed by the trailing bytes. */
  end(): SseEvent[] {
    const events = this.processLines(true);
    if (this.buffer.length > 0) {
      const line = this.buffer;
      this.buffer = "";
      this.scanOffset = 0;
      this.processLine(line, events);
    }
    const pending = this.dispatchEvent();
    if (pending) events.push(pending);
    return events;
  }

  private findLineTerminator(flush: boolean): { index: number; terminatorLength: number } | null {
    let index = Math.min(this.scanOffset, this.buffer.length);
    while (index < this.buffer.length) {
      const char = this.buffer[index];
      if (char === "\n") return { index, terminatorLength: 1 };
      if (char === "\r") {
        if (index + 1 >= this.buffer.length && !flush) {
          // A trailing CR might be half of a CRLF pair split across chunks.
          // Leave the offset on the CR so it is reconsidered with the next
          // chunk without rescanning the already verified prefix.
          this.scanOffset = index;
          return null;
        }
        return { index, terminatorLength: this.buffer[index + 1] === "\n" ? 2 : 1 };
      }
      index += 1;
    }
    // Everything currently buffered was scanned once and contains no line
    // terminator. Subsequent feed() calls only need to scan newly appended
    // text, avoiding quadratic rescans of a long fragmented line.
    this.scanOffset = index;
    return null;
  }

  private processLines(flush: boolean): SseEvent[] {
    const events: SseEvent[] = [];
    for (;;) {
      const terminator = this.findLineTerminator(flush);
      if (!terminator) break;
      const { index, terminatorLength } = terminator;
      if (index > this.maxLineChars) {
        throw new SseParserError(`SSE line exceeded the ${this.maxLineChars} character limit`);
      }
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + terminatorLength);
      // Characters after a terminator have not been scanned yet. Resetting the
      // offset is still linear overall: every character is scanned at most once
      // before the terminator that completes its line.
      this.scanOffset = 0;
      this.processLine(line, events);
    }
    if (!flush && this.buffer.length > this.maxLineChars && !this.buffer.includes("\n") && !this.buffer.includes("\r")) {
      throw new SseParserError(`SSE line exceeded the ${this.maxLineChars} character limit`);
    }
    return events;
  }

  private processLine(line: string, events: SseEvent[]): void {
    if (line.length === 0) {
      const event = this.dispatchEvent();
      if (event) events.push(event);
      return;
    }
    if (line.startsWith(":")) return; // comment / keepalive

    let field: string;
    let value: string;
    const colon = line.indexOf(":");
    if (colon === -1) {
      field = line;
      value = "";
    } else {
      field = line.slice(0, colon);
      value = line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
    }

    switch (field) {
      case "data":
        this.dataBuffer += value;
        this.dataBuffer += "\n";
        if (this.dataBuffer.length > this.maxDataChars) {
          throw new SseParserError(`SSE event data exceeded the ${this.maxDataChars} character limit`);
        }
        break;
      case "event":
        this.eventTypeBuffer = value;
        break;
      case "id":
        if (!value.includes("\u0000")) this.lastEventIdValue = value;
        break;
      default:
        // "retry" and unknown fields are ignored. Reconnection policy belongs
        // to the transport client, which also decides whether to trust and
        // apply server-supplied retry timing.
        break;
    }
  }

  private dispatchEvent(): SseEvent | null {
    const data = this.dataBuffer;
    const type = this.eventTypeBuffer;
    this.dataBuffer = "";
    this.eventTypeBuffer = "";
    if (!data) return null; // events without data are not dispatched
    const event: SseEvent = {
      type: type || "message",
      data: data.endsWith("\n") ? data.slice(0, -1) : data,
    };
    if (this.lastEventIdValue !== undefined) event.id = this.lastEventIdValue;
    return event;
  }
}
