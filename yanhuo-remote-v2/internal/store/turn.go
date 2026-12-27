package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

const (
	TurnStatusRunning     = "running"
	TurnStatusCompleted   = "completed"
	TurnStatusFailed      = "failed"
	TurnStatusCancelled   = "cancelled"
	TurnStatusInterrupted = "interrupted"
)

// StopReasonHostRestart marks turns that were still running when the host
// process stopped and were recovered as interrupted on restart.
const StopReasonHostRestart = "host_restart"

var (
	ErrTurnNotFound   = errors.New("store: turn not found")
	ErrTurnNotRunning = errors.New("store: turn is not running")
)

type Turn struct {
	ID                string   `json:"id"`
	SessionID         string   `json:"sessionId"`
	UserPromptSummary string   `json:"userPromptSummary,omitempty"`
	Status            string   `json:"status"`
	StopReason        string   `json:"stopReason,omitempty"`
	InputTokens       *int64   `json:"inputTokens,omitempty"`
	OutputTokens      *int64   `json:"outputTokens,omitempty"`
	CostUSD           *float64 `json:"costUsd,omitempty"`
	StartedAt         int64    `json:"startedAt"`
	EndedAt           int64    `json:"endedAt,omitempty"` // 0 while the turn is running
}

type StartTurnInput struct {
	ID                string // empty generates a random id
	SessionID         string // required, must reference an existing session
	UserPromptSummary string
}

func (s *Store) StartTurn(ctx context.Context, in StartTurnInput) (*Turn, error) {
	if in.SessionID == "" {
		return nil, fmt.Errorf("store: session id is required")
	}
	id := in.ID
	if id == "" {
		id = newID()
	}
	now := time.Now().UnixMilli()

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	var exists int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(1) FROM sessions WHERE id = ?`, in.SessionID).Scan(&exists); err != nil {
		return nil, err
	}
	if exists == 0 {
		return nil, ErrSessionNotFound
	}
	_, err = tx.ExecContext(ctx,
		`INSERT INTO turns(id, session_id, user_prompt_summary, status, started_at) VALUES(?,?,?,?,?)`,
		id, in.SessionID, nullString(in.UserPromptSummary), TurnStatusRunning, now)
	if err != nil {
		return nil, fmt.Errorf("store: start turn: %w", err)
	}
	if _, err := tx.ExecContext(ctx, `UPDATE sessions SET updated_at = ? WHERE id = ?`, now, in.SessionID); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return s.GetTurn(ctx, id)
}

type FinishTurnInput struct {
	Status       string // required, a terminal status such as TurnStatusCompleted
	StopReason   string
	InputTokens  *int64
	OutputTokens *int64
	CostUSD      *float64
}

// FinishTurn completes a running turn. It fails with ErrTurnNotFound when the
// turn does not exist and with ErrTurnNotRunning when it already reached a
// terminal status, so an interrupted turn cannot be finished after recovery.
func (s *Store) FinishTurn(ctx context.Context, turnID string, in FinishTurnInput) error {
	if in.Status == "" {
		return fmt.Errorf("store: status is required")
	}
	if in.Status == TurnStatusRunning {
		return fmt.Errorf("store: finish status cannot be running")
	}
	now := time.Now().UnixMilli()

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()

	var current string
	err = tx.QueryRowContext(ctx, `SELECT status FROM turns WHERE id = ?`, turnID).Scan(&current)
	if err == sql.ErrNoRows {
		return ErrTurnNotFound
	}
	if err != nil {
		return err
	}
	if current != TurnStatusRunning {
		return ErrTurnNotRunning
	}

	res, err := tx.ExecContext(ctx,
		`UPDATE turns SET status = ?, stop_reason = ?, input_tokens = ?, output_tokens = ?, cost_usd = ?, ended_at = ?
		 WHERE id = ? AND status = ?`,
		in.Status, nullString(in.StopReason), nullInt64(in.InputTokens), nullInt64(in.OutputTokens), nullFloat64(in.CostUSD),
		now, turnID, TurnStatusRunning)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err != nil {
		return err
	} else if n != 1 {
		return ErrTurnNotRunning
	}
	return tx.Commit()
}

func (s *Store) GetTurn(ctx context.Context, id string) (*Turn, error) {
	row := s.db.QueryRowContext(ctx,
		`SELECT id, session_id, user_prompt_summary, status, stop_reason, input_tokens, output_tokens, cost_usd, started_at, ended_at
		 FROM turns WHERE id = ?`, id)
	turn, err := scanTurn(row)
	if err == sql.ErrNoRows {
		return nil, ErrTurnNotFound
	}
	if err != nil {
		return nil, err
	}
	return turn, nil
}

// MarkInterruptedTurns moves every turn still marked running to the
// interrupted status. It is meant to run once at host startup: a running turn
// cannot survive a process restart, since the agent process driving it is gone.
// ended_at is set to the recovery time because the actual end time is unknown.
func (s *Store) MarkInterruptedTurns(ctx context.Context) (int, error) {
	now := time.Now().UnixMilli()
	res, err := s.db.ExecContext(ctx,
		`UPDATE turns SET status = ?, stop_reason = ?, ended_at = ? WHERE status = ?`,
		TurnStatusInterrupted, StopReasonHostRestart, now, TurnStatusRunning)
	if err != nil {
		return 0, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, err
	}
	return int(n), s.recoverJournal(ctx)
}

func scanTurn(row sessionScanner) (*Turn, error) {
	var turn Turn
	var summary, stopReason sql.NullString
	var inputTokens, outputTokens, endedAt sql.NullInt64
	var costUSD sql.NullFloat64
	err := row.Scan(&turn.ID, &turn.SessionID, &summary, &turn.Status, &stopReason,
		&inputTokens, &outputTokens, &costUSD, &turn.StartedAt, &endedAt)
	if err != nil {
		return nil, err
	}
	turn.UserPromptSummary = summary.String
	turn.StopReason = stopReason.String
	if inputTokens.Valid {
		turn.InputTokens = &inputTokens.Int64
	}
	if outputTokens.Valid {
		turn.OutputTokens = &outputTokens.Int64
	}
	if costUSD.Valid {
		turn.CostUSD = &costUSD.Float64
	}
	if endedAt.Valid {
		turn.EndedAt = endedAt.Int64
	}
	return &turn, nil
}

func nullInt64(v *int64) sql.NullInt64 {
	if v == nil {
		return sql.NullInt64{}
	}
	return sql.NullInt64{Int64: *v, Valid: true}
}

func nullFloat64(v *float64) sql.NullFloat64 {
	if v == nil {
		return sql.NullFloat64{}
	}
	return sql.NullFloat64{Float64: *v, Valid: true}
}

func (s *Store) ListTurnsForSession(ctx context.Context, sessionID string, limit int) ([]*Turn, error) {
	if limit <= 0 {
		limit = 20
	}
	rows, err := s.db.QueryContext(ctx, `SELECT id, session_id, user_prompt_summary, status, stop_reason, input_tokens, output_tokens, cost_usd, started_at, ended_at FROM turns WHERE session_id=? ORDER BY started_at DESC,id DESC LIMIT ?`, sessionID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*Turn{}
	for rows.Next() {
		turn, err := scanTurn(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, turn)
	}
	return out, rows.Err()
}
