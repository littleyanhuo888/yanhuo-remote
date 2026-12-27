import crypto from "node:crypto";
import fs from "node:fs";
import { stableStringify, writeFileAtomic, type SessionRecord } from "../../shared/src/index";

/**
 * Session snapshot/checkpoint format.
 *
 * A snapshot captures the fully materialized session state at a journal high-water
 * seq, so loading can replay only the tail events instead of scanning the whole
 * journal. Snapshots are an optimization layer ONLY: the journal (active segment
 * plus rotated archive segments) remains the source of truth, and every snapshot
 * validation failure falls back to journal replay. A corrupt snapshot must never
 * cause data loss.
 */

export const SNAPSHOT_FORMAT = "yanhuo-coder-session-snapshot-v1";
export const SNAPSHOT_FILE = "snapshot.json";

export interface SessionSnapshot {
  format: typeof SNAPSHOT_FORMAT;
  sessionId: string;
  /** Highest journal seq reflected in `state`. Events with seq <= this must be skipped during replay. */
  seq: number;
  at: string;
  /**
   * Size in bytes of the active journal file at checkpoint time. Purely a read
   * optimization hint: when it still matches a valid line boundary in the active
   * journal, tail replay can start there instead of scanning the file. Any
   * mismatch falls back to reading the (bounded) active file from the start.
   */
  byteOffset: number;
  state: SessionRecord;
  checksum: string;
}

export function snapshotChecksum(payload: Omit<SessionSnapshot, "checksum">): string {
  return crypto.createHash("sha256").update(stableStringify(payload)).digest("hex");
}

function isValidStateShape(state: unknown, sessionId: string): state is SessionRecord {
  if (!state || typeof state !== "object") return false;
  const record = state as Record<string, unknown>;
  return (
    record.id === sessionId &&
    typeof record.cwd === "string" &&
    Array.isArray(record.messages) &&
    !!record.usage &&
    typeof record.usage === "object" &&
    typeof record.status === "string" &&
    typeof record.createdAt === "string"
  );
}

export type SnapshotReadResult =
  | { status: "ok"; snapshot: SessionSnapshot }
  | { status: "missing" }
  | { status: "corrupt"; reason: string };

/** Parse and fully validate a snapshot file. Never throws. */
export function readSnapshotFile(file: string, expectedSessionId: string): SnapshotReadResult {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { status: "missing" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { status: "corrupt", reason: "snapshot is not valid JSON" };
  }
  if (!parsed || typeof parsed !== "object") return { status: "corrupt", reason: "snapshot is not an object" };
  const candidate = parsed as Record<string, unknown>;
  if (candidate.format !== SNAPSHOT_FORMAT) return { status: "corrupt", reason: `unexpected snapshot format: ${String(candidate.format)}` };
  if (candidate.sessionId !== expectedSessionId) return { status: "corrupt", reason: "snapshot session id mismatch" };
  if (typeof candidate.seq !== "number" || !Number.isSafeInteger(candidate.seq) || candidate.seq < 0) {
    return { status: "corrupt", reason: "snapshot seq is not a non-negative integer" };
  }
  if (typeof candidate.byteOffset !== "number" || !Number.isSafeInteger(candidate.byteOffset) || candidate.byteOffset < 0) {
    return { status: "corrupt", reason: "snapshot byteOffset is invalid" };
  }
  if (!isValidStateShape(candidate.state, expectedSessionId)) return { status: "corrupt", reason: "snapshot state shape is invalid" };
  if (typeof candidate.checksum !== "string" || !/^[a-f0-9]{64}$/.test(candidate.checksum)) {
    return { status: "corrupt", reason: "snapshot checksum missing or malformed" };
  }
  const { checksum, ...payload } = candidate as unknown as SessionSnapshot & Record<string, unknown>;
  const expected = snapshotChecksum(payload as Omit<SessionSnapshot, "checksum">);
  if (expected !== checksum) return { status: "corrupt", reason: "snapshot checksum mismatch" };
  return { status: "ok", snapshot: candidate as unknown as SessionSnapshot };
}

/**
 * Write a snapshot atomically: serialize to a temp file in the same directory,
 * fsync it, then rename over the target. A crash can therefore never produce a
 * partially written snapshot.json — and even theoretical storage corruption is
 * detected by the checksum at read time.
 */
export function writeSnapshotFile(file: string, payload: Omit<SessionSnapshot, "checksum">): SessionSnapshot {
  // Canonicalize through a JSON round-trip before checksumming so that undefined
  // valued keys cannot diverge between the writer's in-memory object and the
  // parsed representation a reader validates later.
  const canonical = JSON.parse(JSON.stringify(payload)) as Omit<SessionSnapshot, "checksum">;
  const snapshot: SessionSnapshot = { ...canonical, checksum: snapshotChecksum(canonical) };
  const serialized = `${JSON.stringify(snapshot)}\n`;
  writeFileAtomic(file, serialized, { mode: 0o600 });
  return snapshot;
}

/** Deep-clone a session record for snapshot storage, decoupling it from later in-memory mutation. */
export function cloneSessionState(session: SessionRecord): SessionRecord {
  return JSON.parse(JSON.stringify(session)) as SessionRecord;
}
