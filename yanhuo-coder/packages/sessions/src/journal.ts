import fs from "node:fs";
import path from "node:path";

/**
 * Journal primitives for the session event store.
 *
 * On-disk layout per session directory:
 *   events.jsonl                      active journal segment (append-only, one event per line)
 *   archive/events-upto<N>.jsonl      rotated segments covering events with seq <= N
 *
 * Rotation never renumbers events: `seq` is a stable, monotonically increasing
 * logical cursor across the whole journal lifetime, independent of which file
 * physically holds an event. This is the positioning primitive used for
 * incremental replay (daemon `events(sessionId, afterSeq)` style readers).
 */

export type StoredEventKind =
  | "session.created"
  | "session.updated"
  | "turn.started"
  | "turn.completed"
  | "turn.steered"
  | "checkpoint.started"
  | "checkpoint.completed"
  | "message.user"
  | "message.assistant"
  | "message.tool"
  | "tool.started"
  | "usage"
  | "state"
  | "compaction"
  | "permission"
  | "forked"
  | "interruption.recovered";

export interface StoredSessionEvent {
  seq: number;
  id: string;
  sessionId: string;
  at: string;
  kind: StoredEventKind;
  data: Record<string, unknown>;
}

export interface JournalSegmentInfo {
  file: string;
  /** Highest seq contained in this segment (inclusive). Segments chain: a segment covers (prevLastSeq, lastSeq]. */
  lastSeq: number;
}

export interface ReadEventsOptions {
  /** When set, only events with seq greater than this are returned. */
  afterSeq?: number;
  /** Tolerate an unparseable final line (torn tail) by ignoring it. Default true. */
  tolerateTornTail?: boolean;
}

const ARCHIVE_DIR = "archive";
const SEGMENT_PREFIX = "events-upto";
const SEGMENT_SUFFIX = ".jsonl";
/** Window used when scanning the tail of a journal file for repair/inspection. */
const TAIL_SCAN_WINDOW = 1024 * 1024;

export function archiveDir(sessionDir: string): string {
  return path.join(sessionDir, ARCHIVE_DIR);
}

export function segmentFileName(lastSeq: number): string {
  return `${SEGMENT_PREFIX}${lastSeq}${SEGMENT_SUFFIX}`;
}

export function parseSegmentLastSeq(fileName: string): number | null {
  if (!fileName.startsWith(SEGMENT_PREFIX) || !fileName.endsWith(SEGMENT_SUFFIX)) return null;
  const raw = fileName.slice(SEGMENT_PREFIX.length, fileName.length - SEGMENT_SUFFIX.length);
  // Plain segments are `events-upto<N>.jsonl`; collision-avoidance copies may carry
  // a `-dup<token>` suffix. They still belong to the journal: reassembly deduplicates
  // by seq, so overlapping ranges are harmless.
  const match = /^(\d+)(?:-dup[a-z0-9]+)?$/.exec(raw);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** List archive segments in chronological (chained) order. */
export function listArchiveSegments(sessionDir: string): JournalSegmentInfo[] {
  const dir = archiveDir(sessionDir);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const segments: JournalSegmentInfo[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const lastSeq = parseSegmentLastSeq(entry.name);
    if (lastSeq === null) continue;
    segments.push({ file: path.join(dir, entry.name), lastSeq });
  }
  segments.sort((a, b) => a.lastSeq - b.lastSeq);
  return segments;
}

export function looksLikeEvent(value: unknown): value is StoredSessionEvent {
  if (!value || typeof value !== "object") return false;
  const event = value as Record<string, unknown>;
  return (
    typeof event.seq === "number" &&
    Number.isSafeInteger(event.seq) &&
    event.seq > 0 &&
    typeof event.id === "string" &&
    event.id.length > 0 &&
    typeof event.sessionId === "string" &&
    event.sessionId.length > 0 &&
    typeof event.kind === "string" &&
    event.kind.length > 0 &&
    typeof event.at === "string" &&
    event.at.length > 0 &&
    !!event.data &&
    typeof event.data === "object" &&
    !Array.isArray(event.data)
  );
}

export class JournalCorruptionError extends Error {
  constructor(
    message: string,
    readonly file: string,
    readonly lineIndex: number,
  ) {
    super(message);
    this.name = "JournalCorruptionError";
  }
}

function parseLines(text: string, file: string, sessionId: string | null, tolerateTornTail: boolean): StoredSessionEvent[] {
  const out: StoredSessionEvent[] = [];
  const lines = text.split(/\r?\n/);
  // The final element is empty when the file ends with a newline; drop trailing empties only.
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (!line.trim()) {
      // Blank lines in the middle are not produced by the writer; skip them leniently only at the tail.
      if (index === lines.length - 1) break;
      throw new JournalCorruptionError(`corrupt session event log: ${file} (blank line ${index + 1})`, file, index);
    }
    let event: StoredSessionEvent;
    try {
      event = JSON.parse(line) as StoredSessionEvent;
    } catch {
      if (index === lines.length - 1 && tolerateTornTail) break;
      throw new JournalCorruptionError(`corrupt session event log: ${file} (line ${index + 1})`, file, index);
    }
    if (looksLikeEvent(event)) {
      if (!sessionId || event.sessionId === sessionId) out.push(event);
      continue;
    }
    // Syntactically valid JSON that lacks the event envelope is corruption, not
    // a torn write: a partial write cannot produce valid complete JSON. Foreign-
    // session lines remain ignorable for defensive reuse of the reader, but
    // malformed lines in the target journal must be loud rather than being
    // applied as no-op events.
    const maybeForeign = event && typeof event === "object" && typeof (event as { sessionId?: unknown }).sessionId === "string" && sessionId && (event as { sessionId?: unknown }).sessionId !== sessionId;
    if (!maybeForeign) {
      throw new JournalCorruptionError(`corrupt session event log: ${file} (invalid event envelope on line ${index + 1})`, file, index);
    }
  }
  return out;
}

/**
 * Read and parse one journal file. Events are returned in file order.
 * A non-final line that fails to parse is hard corruption and throws;
 * a torn final line (crash mid-append) is ignored when tolerated.
 */
export function readEventsFile(file: string, options: { sessionId?: string; tolerateTornTail?: boolean } = {}): StoredSessionEvent[] {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  return parseLines(text, file, options.sessionId ?? null, options.tolerateTornTail !== false);
}

/**
 * Read a journal file starting at a byte offset. The offset must land exactly
 * on a line boundary (i.e. byte offset 0, or directly after a `\n`).
 * Returns null when the file is missing, smaller than the offset, or the
 * offset is not a valid line boundary — callers must fall back to a full read.
 */
export function readEventsFileFromOffset(
  file: string,
  byteOffset: number,
  options: { sessionId?: string; tolerateTornTail?: boolean } = {},
): StoredSessionEvent[] | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size < byteOffset || byteOffset < 0) return null;
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return null;
  }
  try {
    if (byteOffset > 0) {
      // Validate the boundary: the byte before the offset must be a newline.
      const boundary = Buffer.alloc(1);
      const read = fs.readSync(fd, boundary, 0, 1, byteOffset - 1);
      if (read !== 1 || boundary[0] !== 0x0a) return null;
    }
    const length = stat.size - byteOffset;
    if (length === 0) return [];
    const buffer = Buffer.alloc(length);
    let filled = 0;
    while (filled < length) {
      const chunk = fs.readSync(fd, buffer, filled, length - filled, byteOffset + filled);
      if (chunk <= 0) break;
      filled += chunk;
    }
    if (filled !== length) return null;
    return parseLines(buffer.toString("utf8"), file, options.sessionId ?? null, options.tolerateTornTail !== false);
  } finally {
    fs.closeSync(fd);
  }
}

export interface TailRepairResult {
  inspected: boolean;
  removedBytes: number;
  finalizedBytes: number;
}

/**
 * Inspect and repair the tail of an append-only journal file after a crash or
 * failed write. Three cases for bytes after the last newline:
 *   1. file ends with `\n` (or is empty)      -> clean, nothing to do
 *   2. trailing bytes parse as a full event   -> the write completed but the newline
 *      never made it; finalize by appending the newline so future appends stay aligned
 *   3. trailing bytes are partial garbage     -> truncate them so future appends
 *      do not fuse with the fragment into a permanently corrupt middle line
 *
 * Middle-of-file corruption is never rewritten here; it is a hard error at read time.
 */
export function repairTornTail(file: string): TailRepairResult {
  const result: TailRepairResult = { inspected: false, removedBytes: 0, finalizedBytes: 0 };
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return result;
  }
  if (!stat.isFile() || stat.size === 0) return result;

  let fd: number;
  try {
    fd = fs.openSync(file, "r+");
  } catch {
    return result;
  }
  try {
    // Fast path: the writer terminates every line with `\n`, so a journal ending in
    // a newline is clean. This keeps the per-append inspection cost constant.
    const lastByte = Buffer.alloc(1);
    if (fs.readSync(fd, lastByte, 0, 1, stat.size - 1) !== 1) return result;
    if (lastByte[0] === 0x0a) {
      result.inspected = true;
      return result;
    }
    result.inspected = true;

    // The file does not end with a newline: the final line is suspect. Find the
    // start of that final line by scanning backwards for the previous newline.
    const window = Math.min(stat.size, TAIL_SCAN_WINDOW);
    let buffer = Buffer.alloc(window);
    if (fs.readSync(fd, buffer, 0, window, stat.size - window) !== window) return result;
    let newlineIndex = -1;
    for (let index = buffer.length - 1; index >= 0; index--) {
      if (buffer[index] === 0x0a) {
        newlineIndex = index;
        break;
      }
    }
    if (newlineIndex < 0 && window < stat.size) {
      // No newline inside the scanned window: the final line is larger than the
      // window (e.g. a giant compaction event). Scan the entire file once.
      buffer = fs.readFileSync(file);
      for (let index = buffer.length - 1; index >= 0; index--) {
        if (buffer[index] === 0x0a) {
          newlineIndex = index;
          break;
        }
      }
    }
    const tailStart = newlineIndex + 1; // 0 when the whole file is one unterminated line
    const tail = buffer.subarray(tailStart);
    if (tail.length === 0) return result;
    const absoluteTailStart = stat.size - buffer.length + tailStart;
    let complete = false;
    let validJson = false;
    try {
      complete = looksLikeEvent(JSON.parse(tail.toString("utf8")));
      validJson = true;
    } catch {
      complete = false;
    }
    if (validJson && !complete) {
      // A proper prefix of a well-formed event object cannot itself be valid
      // JSON: the object only becomes parseable at its final closing brace. A
      // syntactically valid but malformed tail is therefore corruption/tamper
      // evidence, not a torn write, and must not be silently truncated away.
      throw new JournalCorruptionError(`corrupt session event log: ${file} (invalid final event envelope)`, file, 0);
    }
    if (complete) {
      // The event payload is intact; only the terminating newline is missing.
      fs.writeSync(fd, "\n", stat.size);
      result.finalizedBytes = tail.length;
    } else {
      fs.ftruncateSync(fd, absoluteTailStart);
      result.removedBytes = stat.size - absoluteTailStart;
    }
    return result;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Append one line to a journal file with durability, looping over short writes.
 * `fs.writeSync` is allowed to write fewer bytes than requested; the shared
 * appendLineDurable helper ignores that, so a short write would silently tear the
 * tail. This variant never reports success until every byte hit the file.
 * Returns the end-of-file position info after the append, used by the store to
 * keep its high-water cache validation metadata fresh without an extra stat.
 */
/**
 * Append failure annotated with whether any bytes from this attempt may have
 * reached the journal. Open/setup failures are unambiguous and must not force
 * the store to forget its last accepted high-water mark; write/fsync/close
 * failures are ambiguous because a partial or complete line may already exist.
 */
export class JournalAppendError extends Error {
  constructor(
    message: string,
    readonly bytesMayBeDurable: boolean,
    override readonly cause?: unknown,
  ) {
    super(message);
    this.name = "JournalAppendError";
  }
}

export function appendJournalLineDurable(filePath: string, line: string): AppendDurableResult {
  let fd: number | null = null;
  let result: AppendDurableResult | null = null;
  let failure: unknown = null;
  let bytesMayBeDurable = false;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fd = fs.openSync(filePath, "a", 0o600);
    // Windows can sometimes open a directory handle where POSIX would fail at
    // open(2). Reject non-files before flipping the write-phase ambiguity bit:
    // no journal bytes can have been written through such a descriptor.
    if (!fs.fstatSync(fd).isFile()) throw new Error(`journal append path is not a file: ${filePath}`);
    if (process.platform !== "win32") fs.fchmodSync(fd, 0o600);
    const buffer = Buffer.from(line.endsWith("\n") ? line : `${line}\n`, "utf8");
    // From the first write attempt onward a throwing write may already have
    // persisted a prefix. fsync/fstat/close failures are likewise ambiguous even
    // though the complete application-level line was handed to the filesystem.
    bytesMayBeDurable = true;
    let written = 0;
    while (written < buffer.length) {
      const chunk = fs.writeSync(fd, buffer, written, buffer.length - written, null);
      if (chunk <= 0) throw new Error(`short write appending to ${filePath}`);
      written += chunk;
    }
    fs.fsyncSync(fd);
    const stat = fs.fstatSync(fd);
    result = { endSize: stat.size, endMtimeMs: stat.mtimeMs };
  } catch (error) {
    failure = error;
  }
  if (fd !== null) {
    try {
      fs.closeSync(fd);
    } catch (error) {
      if (!failure) failure = error;
    }
  }
  if (failure) {
    const causeMessage = failure instanceof Error ? failure.message : String(failure);
    throw new JournalAppendError(`failed to append durable journal line to ${filePath}: ${causeMessage}`, bytesMayBeDurable, failure);
  }
  return result!;
}

/**
 * Rotate the active journal into an archive segment. The active file is renamed
 * (atomically on POSIX, best-effort on Windows) so no byte copying is involved
 * and the operation cannot tear event lines. Returns the segment info, or null
 * when there is nothing to rotate.
 */
export function rotateJournal(sessionDir: string, activeFile: string, lastSeq: number): JournalSegmentInfo | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(activeFile);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size === 0) return null;
  const dir = archiveDir(sessionDir);
  fs.mkdirSync(dir, { recursive: true });
  let name = segmentFileName(lastSeq);
  let target = path.join(dir, name);
  // Defend against collisions (e.g. repeated rotation attempts after a crash):
  // an existing segment with the same upper bound is either identical (already
  // rotated) or a stale artifact; never overwrite it blindly.
  if (fs.existsSync(target)) {
    const suffix = `-dup${Date.now().toString(36)}`;
    name = `${SEGMENT_PREFIX}${lastSeq}${suffix}${SEGMENT_SUFFIX}`;
    target = path.join(dir, name);
  }
  fs.renameSync(activeFile, target);
  return { file: target, lastSeq };
}

function sameJournalEvent(left: StoredSessionEvent, right: StoredSessionEvent): boolean {
  // Parsed key order is part of the original JSON line for both copies. Byte-identical
  // rotation artifacts therefore compare equal here, while a same-seq event with a
  // different id/kind/timestamp/payload is still treated as conflicting history.
  return JSON.stringify(left) === JSON.stringify(right);
}

/**
 * Read every event of a session journal in seq order: all archive segments
 * (chained) followed by the active journal. Identical duplicate seqs are deduped:
 * they can occur when a crash/manual repair leaves the same already-rotated prefix
 * at the front of the active file. Conflicting duplicates still indicate overlapping
 * writers or journal tampering and are rejected instead of silently choosing a winner.
 */
export function readAllJournalEvents(
  sessionDir: string,
  activeFile: string,
  options: { sessionId?: string; afterSeq?: number; tolerateTornTail?: boolean } = {},
): StoredSessionEvent[] {
  const afterSeq = options.afterSeq ?? 0;
  const out: StoredSessionEvent[] = [];
  const seen = new Map<number, StoredSessionEvent>();
  const push = (events: StoredSessionEvent[]) => {
    for (const event of events) {
      if (event.seq <= afterSeq) continue;
      const existing = seen.get(event.seq);
      if (existing) {
        if (sameJournalEvent(existing, event)) continue;
        throw new Error(`conflicting duplicate journal sequence ${event.seq}${options.sessionId ? ` in session ${options.sessionId}` : ""}`);
      }
      seen.set(event.seq, event);
      out.push(event);
    }
  };
  for (const segment of listArchiveSegments(sessionDir)) {
    // Segments chain contiguously; a segment cannot contain anything newer than its upper bound.
    if (segment.lastSeq <= afterSeq) continue;
    push(readEventsFile(segment.file, { ...(options.sessionId ? { sessionId: options.sessionId } : {}), tolerateTornTail: false }));
  }
  push(readEventsFile(activeFile, { ...(options.sessionId ? { sessionId: options.sessionId } : {}), tolerateTornTail: options.tolerateTornTail !== false }));
  out.sort((a, b) => a.seq - b.seq);
  return out;
}

/** Scan a buffer backwards line by line for the highest parseable event seq. */
function maxSeqScanningBackwards(buffer: Buffer, coversWholeFile: boolean): number | "rescan-full" {
  let end = buffer.length;
  if (end > 0 && buffer[end - 1] === 0x0a) end--;
  while (end > 0) {
    let start = end - 1;
    while (start >= 0 && buffer[start] !== 0x0a) start--;
    const hitStart = start < 0;
    if (hitStart && !coversWholeFile) {
      // The line at the buffer boundary may be truncated mid-line; its content can
      // never be trusted, and the answer may hide further back than the window reaches.
      return "rescan-full";
    }
    const line = hitStart ? buffer.subarray(0, end) : buffer.subarray(start + 1, end);
    end = start;
    if (line.length > 0) {
      try {
        const event = JSON.parse(line.toString("utf8")) as { seq?: unknown };
        if (typeof event.seq === "number" && Number.isSafeInteger(event.seq) && event.seq > 0) return event.seq;
      } catch {
        // unparseable line: keep scanning backwards
      }
    }
    if (hitStart) return 0; // scanned the whole file, nothing parseable
  }
  return 0;
}

/**
 * Highest seq stored in a journal file, or 0 when empty/missing/unreadable.
 * Reads only the tail window in the common case; unparseable trailing fragments
 * (torn tail) are skipped. Falls back to a full read only when the final line is
 * larger than the window (e.g. a giant compaction event).
 */
export function journalFileMaxSeq(file: string): number {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return 0;
  }
  if (!stat.isFile() || stat.size === 0) return 0;
  const window = Math.min(stat.size, 256 * 1024);
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return 0;
  }
  try {
    const buffer = Buffer.alloc(window);
    if (fs.readSync(fd, buffer, 0, window, stat.size - window) !== window) return 0;
    const found = maxSeqScanningBackwards(buffer, window === stat.size);
    if (found === "rescan-full") return maxSeqScanningBackwards(fs.readFileSync(file), true) as number;
    return found;
  } finally {
    fs.closeSync(fd);
  }
}

export interface AppendDurableResult {
  endSize: number;
  endMtimeMs: number;
}
