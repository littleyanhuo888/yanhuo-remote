package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

const (
	SessionStatusActive = "active"
	SessionStatusClosed = "closed"
)

var ErrSessionNotFound = errors.New("store: session not found")

type Session struct {
	ID              string `json:"id"`
	WorkspaceID     string `json:"workspaceId"`
	ProfileID       string `json:"profileId"`
	NativeSessionID string `json:"nativeSessionId,omitempty"`
	Title           string `json:"title,omitempty"`
	Status          string `json:"status"`
	ActiveModel     string `json:"activeModel,omitempty"`
	ActiveMode      string `json:"activeMode,omitempty"`
	ActiveEffort    string `json:"activeEffort,omitempty"`
	LastSeq         int64  `json:"lastSeq"`
	CreatedAt       int64  `json:"createdAt"`
	UpdatedAt       int64  `json:"updatedAt"`
	ClosedAt        int64  `json:"closedAt,omitempty"` // 0 means still open
}

type CreateSessionInput struct {
	ID              string // empty generates a random id
	WorkspaceID     string // required
	ProfileID       string // required
	NativeSessionID string
	Title           string
	ActiveModel     string
	ActiveMode      string
	ActiveEffort    string
}

func (s *Store) CreateSession(ctx context.Context, in CreateSessionInput) (*Session, error) {
	if in.WorkspaceID == "" {
		return nil, fmt.Errorf("store: workspace id is required")
	}
	if in.ProfileID == "" {
		return nil, fmt.Errorf("store: profile id is required")
	}
	id := in.ID
	if id == "" {
		id = newID()
	}
	now := time.Now().UnixMilli()
	_, err := s.db.ExecContext(ctx,
		`INSERT INTO sessions(id, workspace_id, profile_id, native_session_id, title, status, active_model, active_mode, active_effort, last_seq, created_at, updated_at)
		 VALUES(?,?,?,?,?,?,?,?,?,0,?,?)`,
		id, in.WorkspaceID, in.ProfileID, nullString(in.NativeSessionID), nullString(in.Title),
		SessionStatusActive, nullString(in.ActiveModel), nullString(in.ActiveMode), nullString(in.ActiveEffort), now, now)
	if err != nil {
		return nil, fmt.Errorf("store: create session: %w", err)
	}
	return s.GetSession(ctx, id)
}

func (s *Store) GetSession(ctx context.Context, id string) (*Session, error) {
	row := s.db.QueryRowContext(ctx,
		`SELECT id, workspace_id, profile_id, native_session_id, title, status, active_model, active_mode, active_effort, last_seq, created_at, updated_at, closed_at
		 FROM sessions WHERE id = ?`, id)
	sess, err := scanSession(row)
	if err == sql.ErrNoRows {
		return nil, ErrSessionNotFound
	}
	if err != nil {
		return nil, err
	}
	return sess, nil
}

type ListSessionsFilter struct {
	WorkspaceID string // empty matches all workspaces
	Status      string // empty matches all statuses
	Limit       int    // <= 0 means no limit
}

func (s *Store) ListSessions(ctx context.Context, filter ListSessionsFilter) ([]*Session, error) {
	query := `SELECT id, workspace_id, profile_id, native_session_id, title, status, active_model, active_mode, active_effort, last_seq, created_at, updated_at, closed_at
		FROM sessions`
	var args []any
	where := ""
	if filter.WorkspaceID != "" {
		where += " WHERE workspace_id = ?"
		args = append(args, filter.WorkspaceID)
	}
	if filter.Status != "" {
		if where == "" {
			where += " WHERE"
		} else {
			where += " AND"
		}
		where += " status = ?"
		args = append(args, filter.Status)
	}
	query += where + " ORDER BY updated_at DESC, id ASC"
	limit := filter.Limit
	if limit <= 0 {
		limit = -1
	}
	query += " LIMIT ?"
	args = append(args, limit)

	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []*Session{}
	for rows.Next() {
		sess, err := scanSession(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, sess)
	}
	return out, rows.Err()
}

func (s *Store) UpdateSessionStatus(ctx context.Context, id, status string) error {
	if status == "" {
		return fmt.Errorf("store: status is required")
	}
	now := time.Now().UnixMilli()
	var res sql.Result
	var err error
	if status == SessionStatusClosed {
		res, err = s.db.ExecContext(ctx,
			`UPDATE sessions SET status = ?, updated_at = ?, closed_at = COALESCE(closed_at, ?) WHERE id = ?`,
			status, now, now, id)
	} else {
		res, err = s.db.ExecContext(ctx,
			`UPDATE sessions SET status = ?, updated_at = ?, closed_at = NULL WHERE id = ?`,
			status, now, id)
	}
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrSessionNotFound
	}
	return nil
}

type sessionScanner interface {
	Scan(dest ...any) error
}

func scanSession(row sessionScanner) (*Session, error) {
	var sess Session
	var native, title, model, mode, effort sql.NullString
	var closedAt sql.NullInt64
	err := row.Scan(&sess.ID, &sess.WorkspaceID, &sess.ProfileID, &native, &title, &sess.Status,
		&model, &mode, &effort, &sess.LastSeq, &sess.CreatedAt, &sess.UpdatedAt, &closedAt)
	if err != nil {
		return nil, err
	}
	sess.NativeSessionID = native.String
	sess.Title = title.String
	sess.ActiveModel = model.String
	sess.ActiveMode = mode.String
	sess.ActiveEffort = effort.String
	if closedAt.Valid {
		sess.ClosedAt = closedAt.Int64
	}
	return &sess, nil
}

func nullString(v string) sql.NullString {
	if v == "" {
		return sql.NullString{}
	}
	return sql.NullString{String: v, Valid: true}
}
