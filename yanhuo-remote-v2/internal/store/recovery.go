package store

import (
	"context"
	"encoding/json"
)

// Startup is exclusive. Advance cursors only after all repairs commit.
// On a crash the next replay observes any already committed terminal events.
func (s *Store) recoverJournal(ctx context.Context) error {
	if _, err := s.db.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS recovery_cursor(session_id TEXT PRIMARY KEY, seq INTEGER NOT NULL)`); err != nil {
		return err
	}
	type key struct{ session, id string }
	pending := map[key]AppendEventInput{}
	interrupted := map[key]bool{}
	rows, err := s.db.QueryContext(ctx, `SELECT s.id,coalesce(j.turn_id,''),j.event_type,j.payload_json,coalesce(j.large_blob_path,'')
 FROM sessions s LEFT JOIN recovery_cursor c ON c.session_id=s.id
 CROSS JOIN journal_events j WHERE j.session_id=s.id AND j.seq>coalesce(c.seq,0)
 AND j.event_type IN ('permission_request','permission_cancelled','permission_resolved','server_request_cancelled')
 ORDER BY s.id,j.seq`)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var session, turn, kind, blob string
		var data []byte
		if err := rows.Scan(&session, &turn, &kind, &data, &blob); err != nil {
			return err
		}
		if len(data) == 0 && blob != "" {
			data, err = readJournalBlobWithinDir(s.blobDir, blob, MaxJournalBlobBytes)
			if err != nil {
				continue
			}
		}
		var p struct {
			ApprovalID                    string
			Permission, Raw               struct{ RequestID json.RawMessage }
			RequestID, CancelledRequestID json.RawMessage
		}
		if json.Unmarshal(data, &p) != nil {
			continue
		}
		raw := p.Permission.RequestID
		if len(raw) == 0 {
			raw = p.Raw.RequestID
		}
		if len(raw) == 0 {
			raw = p.RequestID
		}
		if len(raw) == 0 {
			raw = p.CancelledRequestID
		}
		id := p.ApprovalID
		if id == "" {
			id = string(raw)
			// Older subagent terminals stored only a plain string requestId.
			var plain string
			if json.Unmarshal(raw, &plain) == nil {
				if _, ok := pending[key{session, plain}]; ok {
					id = plain
				}
			}
		}
		k := key{session, id}
		if kind != "permission_request" {
			delete(pending, k)
			continue
		}
		payload, err := json.Marshal(map[string]any{"kind": "permission_cancelled", "approvalId": id, "raw": map[string]any{"requestId": raw, "approvalId": id, "reason": "host_restart"}})
		if err != nil {
			return err
		}
		pending[k] = AppendEventInput{SessionID: session, TurnID: turn, EventType: "permission_cancelled", PayloadJSON: string(payload)}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	// Include newly interrupted turns even when the process died before its first event.
	rows, err = s.db.QueryContext(ctx, `SELECT session_id,id FROM turns WHERE status=? AND stop_reason=? AND NOT EXISTS (SELECT 1 FROM journal_events j WHERE j.session_id=turns.session_id AND j.turn_id=turns.id AND j.event_type IN ('turn_failed','turn_completed','turn_cancelled'))`, TurnStatusInterrupted, StopReasonHostRestart)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var k key
		if err := rows.Scan(&k.session, &k.id); err != nil {
			return err
		}
		interrupted[k] = true
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for _, in := range pending {
		if _, err := s.AppendJournalEvent(ctx, in); err != nil {
			return err
		}
	}
	for k := range interrupted {
		if _, err := s.AppendJournalEvent(ctx, AppendEventInput{SessionID: k.session, TurnID: k.id, EventType: "turn_failed", PayloadJSON: `{"kind":"turn_failed","raw":{"reason":"host_restart","error":"host_restart"}}`}); err != nil {
			return err
		}
	}
	_, err = s.db.ExecContext(ctx, `INSERT OR REPLACE INTO recovery_cursor SELECT id,last_seq FROM sessions`)
	return err
}
