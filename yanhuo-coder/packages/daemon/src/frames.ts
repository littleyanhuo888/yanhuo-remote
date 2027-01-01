import { DEFAULT_MAX_FRAME_BYTES, type DaemonFrame } from "./types";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export interface FrameDecodePushResult {
  frames: Buffer[];
  oversized: boolean;
}

/**
 * Incremental NDJSON byte splitter. Frame size accounting is deliberately done
 * in bytes before UTF-8/JSON decoding so a multibyte payload cannot bypass the
 * protocol limit.
 */
export class NdjsonFrameDecoder {
  private buffer = Buffer.alloc(0);

  constructor(readonly maxFrameBytes = DEFAULT_MAX_FRAME_BYTES) {}

  push(chunk: Buffer): FrameDecodePushResult {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : Buffer.from(chunk);
    const frames: Buffer[] = [];
    for (;;) {
      const newline = this.buffer.indexOf(0x0a);
      if (newline < 0) {
        if (this.oversizedLength(this.buffer.length)) {
          this.buffer = Buffer.alloc(0);
          return { frames, oversized: true };
        }
        return { frames, oversized: false };
      }
      const line = this.buffer.subarray(0, newline);
      this.buffer = this.buffer.subarray(newline + 1);
      if (this.oversizedLength(line.length)) {
        this.buffer = Buffer.alloc(0);
        return { frames, oversized: true };
      }
      // Empty/whitespace-only lines are outside the NDJSON framing contract.
      // Preserve them as frames so the JSON validator (and therefore the
      // connection drop path) sees the malformed input instead of silently
      // accepting a non-NDJSON stream.
      frames.push(Buffer.from(line));
    }
  }

  private oversizedLength(length: number): boolean {
    return length > this.maxFrameBytes;
  }
}

export type ParsedFrameResult =
  | { ok: true; frame: DaemonFrame }
  | { ok: false; reason: string };

const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true });

export function parseDaemonFrame(bytes: Buffer | string): ParsedFrameResult {
  let text: string;
  try {
    // NDJSON is explicitly a UTF-8 protocol. Buffer.toString() would silently
    // replace malformed byte sequences with U+FFFD and could otherwise turn an
    // invalid wire frame into a syntactically valid JSON string.
    text = Buffer.isBuffer(bytes) ? strictUtf8Decoder.decode(bytes) : bytes;
  } catch {
    return { ok: false, reason: "frame is not valid UTF-8" };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, reason: "frame is not valid JSON" };
  }
  if (!isRecord(value)) return { ok: false, reason: "frame is not a JSON object" };
  if (value.type === "request") {
    if (typeof value.id !== "string" || !value.id) return { ok: false, reason: "request id is missing" };
    if (typeof value.method !== "string" || !value.method) return { ok: false, reason: "request method is missing" };
    if (value.params !== undefined && !isRecord(value.params)) return { ok: false, reason: "request params must be an object" };
    return {
      ok: true,
      frame: {
        type: "request",
        id: value.id,
        method: value.method,
        ...(value.params !== undefined ? { params: value.params } : {}),
      },
    };
  }
  if (value.type === "response") {
    if (typeof value.id !== "string" || !value.id) return { ok: false, reason: "response id is missing" };
    if (value.error !== undefined) {
      if ("result" in value) return { ok: false, reason: "response cannot contain both result and error" };
      if (!isRecord(value.error) || typeof value.error.code !== "string" || typeof value.error.message !== "string") {
        return { ok: false, reason: "response error shape is invalid" };
      }
      return {
        ok: true,
        frame: {
          type: "response",
          id: value.id,
          error: {
            code: value.error.code,
            message: value.error.message,
            ...(isRecord(value.error.data) ? { data: value.error.data } : {}),
          },
        },
      };
    }
    if (!("result" in value)) return { ok: false, reason: "response must contain result or error" };
    return { ok: true, frame: { type: "response", id: value.id, result: value.result } };
  }
  if (value.type === "event") {
    if (typeof value.subscriptionId !== "string" || !value.subscriptionId) return { ok: false, reason: "event subscriptionId is missing" };
    if (!isRecord(value.event)) return { ok: false, reason: "event payload must be an object" };
    return { ok: true, frame: { type: "event", subscriptionId: value.subscriptionId, event: value.event } };
  }
  return { ok: false, reason: "unknown frame type" };
}

export function encodeDaemonFrame(frame: DaemonFrame, maxFrameBytes = DEFAULT_MAX_FRAME_BYTES): Buffer {
  const bytes = Buffer.from(`${JSON.stringify(frame)}\n`, "utf8");
  if (bytes.length - 1 > maxFrameBytes) throw new Error(`daemon frame exceeds ${maxFrameBytes} byte limit`);
  return bytes;
}
