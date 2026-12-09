package store

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"time"
)

// InlinePayloadLimit is the size threshold above which an event payload should
// be written to a blob file by the caller and referenced through
// AppendEventInput.LargeBlobPath instead of being stored inline. The store
// only persists the path; it does not write blob files, and it still accepts
// oversized inline payloads so a caller without blob support never loses events.
const InlinePayloadLimit = 4096

type JournalEvent struct {
	SessionID     string `json:"sessionId"`
	Seq           int64  `json:"seq"`
	TurnID        string `json:"turnId,omitempty"`
	EventType     string `json:"eventType"`
	PayloadJSON   string `json:"payloadJson"`
	LargeBlobPath string `json:"largeBlobPath,omitempty"`
	CreatedAt     int64  `json:"createdAt"`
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
	return JournalEvent{
		SessionID:     in.SessionID,
		Seq:           newSeq,
		TurnID:        in.TurnID,
		EventType:     in.EventType,
		PayloadJSON:   in.PayloadJSON,
		LargeBlobPath: in.LargeBlobPath,
		CreatedAt:     now,
	}, nil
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
		if ev.PayloadJSON == "" && ev.LargeBlobPath != "" {
			if data, readErr := os.ReadFile(ev.LargeBlobPath); readErr == nil {
				ev.PayloadJSON = string(data)
			}
		}
		out = append(out, ev)
	}
	return out, rows.Err()
}
