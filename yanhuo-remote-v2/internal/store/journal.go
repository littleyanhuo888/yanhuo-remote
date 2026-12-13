package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"time"
	"unicode/utf8"
)

// InlinePayloadLimit is the size threshold above which an event payload should
// be written to a blob file by the caller and referenced through
// AppendEventInput.LargeBlobPath instead of being stored inline. The store
// only persists the path; it does not write blob files, and it still accepts
// oversized inline payloads so a caller without blob support never loses events.
const InlinePayloadLimit = 4096

// JournalSinceBlobInlineLimit bounds how much blob content JournalSince
// transparently hydrates into one event. Blobs at or below 64 KiB keep the
// historical behavior — the full payload comes back inline so simple polling
// clients never need a second round trip. Larger blobs would blow up a single
// RPC frame (and the relayd JSONL line budget) for every poller, so they are
// replayed as a small placeholder JSON object carrying blobPlaceholder,
// hasBlob, sizeBytes and a short rune-safe preview; the complete payload stays
// available through the chunked journal.blob accessor.
const JournalSinceBlobInlineLimit = 64 * 1024

// journalSinceBlobPreviewBytes caps the preview embedded in a large-blob
// placeholder. The preview exists so clients can show a meaningful excerpt
// without fetching the blob; it is a prefix of the raw payload text, never
// valid JSON on its own, and is cut at a rune boundary.
const journalSinceBlobPreviewBytes = 512

type JournalEvent struct {
	SessionID   string `json:"sessionId"`
	Seq         int64  `json:"seq"`
	TurnID      string `json:"turnId,omitempty"`
	EventType   string `json:"eventType"`
	PayloadJSON string `json:"payloadJson"`
	// LargeBlobPath is a host-local absolute path and must never cross the
	// RPC boundary: journal.since transparently reads the blob back into
	// PayloadJSON, and exposing the path would leak host filesystem layout.
	LargeBlobPath string `json:"-"`
	// HasBlob tells clients a payload was spilled to blob storage without
	// revealing where.
	HasBlob   bool  `json:"hasBlob,omitempty"`
	CreatedAt int64 `json:"createdAt"`
}

type AppendEventInput struct {
	SessionID     string // required
	TurnID        string // optional, empty means the event is not part of a turn
	EventType     string // required, e.g. "user_prompt", "agent_delta", "tool_call"
	PayloadJSON   string // inline payload; may be empty when LargeBlobPath carries the content
	LargeBlobPath string // path of a blob file written by the caller for oversized payloads
}

// AppendJournalEvent assigns the next strictly increasing sequence number for
// the session and inserts the event in the same transaction, so a committed
// journal never has gaps or duplicate sequence numbers. It fails with
// ErrSessionNotFound when the session does not exist.
func (s *Store) AppendJournalEvent(ctx context.Context, in AppendEventInput) (JournalEvent, error) {
	if in.SessionID == "" {
		return JournalEvent{}, fmt.Errorf("store: session id is required")
	}
	if in.EventType == "" {
		return JournalEvent{}, fmt.Errorf("store: event type is required")
	}
	if in.PayloadJSON == "" && in.LargeBlobPath == "" {
		return JournalEvent{}, fmt.Errorf("store: payload or large blob path is required")
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return JournalEvent{}, err
	}
	defer tx.Rollback()

	var lastSeq int64
	err = tx.QueryRowContext(ctx, `SELECT last_seq FROM sessions WHERE id = ?`, in.SessionID).Scan(&lastSeq)
	if err == sql.ErrNoRows {
		return JournalEvent{}, ErrSessionNotFound
	}
	if err != nil {
		return JournalEvent{}, err
	}

	newSeq := lastSeq + 1
	now := time.Now().UnixMilli()
	res, err := tx.ExecContext(ctx,
		`UPDATE sessions SET last_seq = ?, updated_at = ? WHERE id = ? AND last_seq = ?`,
		newSeq, now, in.SessionID, lastSeq)
	if err != nil {
		return JournalEvent{}, err
	}
	if n, err := res.RowsAffected(); err != nil {
		return JournalEvent{}, err
	} else if n != 1 {
		return JournalEvent{}, fmt.Errorf("store: concurrent sequence update for session %s", in.SessionID)
	}

	_, err = tx.ExecContext(ctx,
		`INSERT INTO journal_events(session_id, seq, turn_id, event_type, payload_json, large_blob_path, created_at)
		 VALUES(?,?,?,?,?,?,?)`,
		in.SessionID, newSeq, nullString(in.TurnID), in.EventType, in.PayloadJSON, nullString(in.LargeBlobPath), now)
	if err != nil {
		return JournalEvent{}, err
	}

	if err := tx.Commit(); err != nil {
		return JournalEvent{}, err
	}
	ev := JournalEvent{
		SessionID:     in.SessionID,
		Seq:           newSeq,
		TurnID:        in.TurnID,
		EventType:     in.EventType,
		PayloadJSON:   in.PayloadJSON,
		LargeBlobPath: in.LargeBlobPath,
		HasBlob:       in.LargeBlobPath != "",
		CreatedAt:     now,
	}
	// Fan-out is strictly post-commit: subscribers and notification consumers
	// must never observe an event whose journal transaction could still roll
	// back. SQLite remains the sole durable business truth source.
	s.emitJournalEventHook(ev)
	return ev, nil
}

// JournalSince replays the events of a session with seq greater than sinceSeq,
// ordered by ascending seq. A limit <= 0 replays everything remaining.
func (s *Store) JournalSince(ctx context.Context, sessionID string, sinceSeq int64, limit int) ([]JournalEvent, error) {
	if limit <= 0 {
		limit = -1 // SQLite treats a negative LIMIT as unlimited
	}
	rows, err := s.db.QueryContext(ctx,
		`SELECT session_id, seq, turn_id, event_type, payload_json, large_blob_path, created_at
		 FROM journal_events WHERE session_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
		sessionID, sinceSeq, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []JournalEvent{}
	for rows.Next() {
		var ev JournalEvent
		var turnID, blobPath sql.NullString
		if err := rows.Scan(&ev.SessionID, &ev.Seq, &turnID, &ev.EventType, &ev.PayloadJSON, &blobPath, &ev.CreatedAt); err != nil {
			return nil, err
		}
		ev.TurnID = turnID.String
		ev.LargeBlobPath = blobPath.String
		ev.HasBlob = blobPath.String != ""
		if ev.PayloadJSON == "" && ev.LargeBlobPath != "" {
			ev.PayloadJSON = hydrateBlobForSinceReplay(ev.LargeBlobPath, ev.EventType)
		}
		out = append(out, ev)
	}
	return out, rows.Err()
}

// hydrateBlobForSinceReplay reads blob content for transparent journal.since
// replay. Blobs up to JournalSinceBlobInlineLimit come back whole; larger
// blobs return a small placeholder JSON document instead of the full content
// so one replay frame can never carry a multi-megabyte inline payload. A
// missing/unreadable blob yields an empty string, preserving the historical
// silent-skip behavior — the row still replays with hasBlob=true so a client
// can surface the gap instead of the event vanishing.
func hydrateBlobForSinceReplay(path, eventType string) string {
	file, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return ""
	}
	size := info.Size()
	if size <= JournalSinceBlobInlineLimit {
		data, err := io.ReadAll(file)
		if err != nil {
			return ""
		}
		return string(data)
	}
	preview := make([]byte, journalSinceBlobPreviewBytes)
	n, _ := file.Read(preview)
	preview = preview[:n]
	// Never end the preview in the middle of a multi-byte rune.
	for len(preview) > 0 && !utf8.Valid(preview) {
		preview = preview[:len(preview)-1]
	}
	placeholder := map[string]any{
		"kind":            eventType,
		"blobPlaceholder": true,
		"hasBlob":         true,
		"sizeBytes":       size,
	}
	if len(preview) > 0 {
		placeholder["preview"] = string(preview)
	}
	encoded, err := json.Marshal(placeholder)
	if err != nil {
		return ""
	}
	return string(encoded)
}
