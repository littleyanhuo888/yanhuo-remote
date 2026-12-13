package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path/filepath"
	"time"
)

const (
	SessionStatusActive = "active"
	SessionStatusClosed = "closed"
)

var ErrSessionNotFound = errors.New("store: session not found")

// sessionSelectColumns is the single column order consumed by scanSession.
// Keep every sessions query in this package aligned with it when columns are added.
const sessionSelectColumns = `id, workspace_id, profile_id, native_session_id, title, status, active_model, active_mode, active_effort, last_seq, created_at, updated_at, closed_at, parent_session_id, subagent_role_id, pinned, archived_at`

type Session struct {
	ID              string `json:"id"`
	WorkspaceID     string `json:"workspaceId"`
	Cwd             string `json:"cwd,omitempty"`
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
	ParentSessionID string `json:"parentSessionId,omitempty"`
	SubagentRoleID  string `json:"subagentRoleId,omitempty"`
	Pinned          bool   `json:"pinned"`
	ArchivedAt      int64  `json:"archivedAt,omitempty"` // 0 means not archived
}

type CreateSessionInput struct {
	ID              string // empty generates a random id
	WorkspaceID     string // required
	Cwd             string // informational; runtime resolves workspace records
	ProfileID       string // required
	NativeSessionID string
	Title           string
	ActiveModel     string
	ActiveMode      string
	ActiveEffort    string
	ParentSessionID string
	SubagentRoleID  string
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
		`INSERT INTO sessions(id, workspace_id, profile_id, native_session_id, title, status, active_model, active_mode, active_effort, last_seq, created_at, updated_at, parent_session_id, subagent_role_id, pinned, archived_at)
		 VALUES(?,?,?,?,?,?,?,?,?,0,?,?,?,?,0,NULL)`,
		id, in.WorkspaceID, in.ProfileID, nullString(in.NativeSessionID), nullString(in.Title),
		SessionStatusActive, nullString(in.ActiveModel), nullString(in.ActiveMode), nullString(in.ActiveEffort), now, now, nullString(in.ParentSessionID), nullString(in.SubagentRoleID))
	if err != nil {
		return nil, fmt.Errorf("store: create session: %w", err)
	}
	return s.GetSession(ctx, id)
}

func (s *Store) GetSession(ctx context.Context, id string) (*Session, error) {
	row := s.db.QueryRowContext(ctx,
		`SELECT `+sessionSelectColumns+` FROM sessions WHERE id = ?`, id)
	sess, err := scanSession(row)
	if err == sql.ErrNoRows {
		return nil, ErrSessionNotFound
	}
	if err != nil {
		return nil, err
	}
	sess.Cwd = s.workspaceCwd(ctx, sess.WorkspaceID)
	return sess, nil
}

type ListSessionsFilter struct {
	WorkspaceID     string // empty matches all workspaces
	Status          string // empty matches all statuses
	ParentSessionID string // exact parent match; empty means no parent constraint
	TopLevelOnly    bool   // true excludes all child/subagent sessions
	Limit           int    // <= 0 means no limit
}

func (s *Store) ListSessions(ctx context.Context, filter ListSessionsFilter) ([]*Session, error) {
	query := `SELECT ` + sessionSelectColumns + ` FROM sessions`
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
	if filter.ParentSessionID != "" {
		if where == "" {
			where += " WHERE"
		} else {
			where += " AND"
		}
		where += " parent_session_id = ?"
		args = append(args, filter.ParentSessionID)
	}
	if filter.TopLevelOnly {
		if where == "" {
			where += " WHERE"
		} else {
			where += " AND"
		}
		where += " parent_session_id IS NULL"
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
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	for _, sess := range out {
		sess.Cwd = s.workspaceCwd(ctx, sess.WorkspaceID)
	}
	return out, nil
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

func (s *Store) workspaceCwd(ctx context.Context, workspaceID string) string {
	var cwd string
	if err := s.db.QueryRowContext(ctx, `SELECT cwd_path FROM workspaces WHERE id=?`, workspaceID).Scan(&cwd); err != nil {
		return ""
	}
	return cwd
}

// EnsureWorkspace returns the workspace representing cwd, creating the local
// default project/workspace rows when needed. The caller owns cwd validation.
func (s *Store) EnsureWorkspace(ctx context.Context, cwd string) (string, error) {
	if cwd == "" {
		return "", fmt.Errorf("store: cwd is required")
	}
	var id string
	err := s.db.QueryRowContext(ctx, `SELECT id FROM workspaces WHERE cwd_path=? ORDER BY id LIMIT 1`, cwd).Scan(&id)
	if err == nil {
		return id, nil
	}
	if err != sql.ErrNoRows {
		return "", err
	}
	now := time.Now().UnixMilli()
	if _, err := s.db.ExecContext(ctx, `INSERT OR IGNORE INTO projects(id,name,root_path,created_at) VALUES('project-local','Local Projects',?,?)`, cwd, now); err != nil {
		return "", err
	}
	id = newID()
	name := filepath.Base(cwd)
	if name == "." || name == string(filepath.Separator) || name == "" {
		name = cwd
	}
	if _, err := s.db.ExecContext(ctx, `INSERT INTO workspaces(id,project_id,name,cwd_path) VALUES(?,?,?,?)`, id, "project-local", name, cwd); err != nil {
		return "", err
	}
	return id, nil
}

func (s *Store) UpdateSessionNativeID(ctx context.Context, id, nativeID string) error {
	res, err := s.db.ExecContext(ctx, `UPDATE sessions SET native_session_id=?,updated_at=? WHERE id=?`, nullString(nativeID), time.Now().UnixMilli(), id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrSessionNotFound
	}
	return nil
}

func (s *Store) UpdateSessionConfig(ctx context.Context, id, model, mode, effort string) error {
	res, err := s.db.ExecContext(ctx, `UPDATE sessions SET active_model=NULLIF(?,''),active_mode=NULLIF(?,''),active_effort=NULLIF(?,''),updated_at=? WHERE id=?`, model, mode, effort, time.Now().UnixMilli(), id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrSessionNotFound
	}
	return nil
}

type sessionScanner interface {
	Scan(dest ...any) error
}

func scanSession(row sessionScanner) (*Session, error) {
	var sess Session
	var native, title, model, mode, effort, parentID, roleID sql.NullString
	var closedAt, archivedAt sql.NullInt64
	var pinned int
	err := row.Scan(&sess.ID, &sess.WorkspaceID, &sess.ProfileID, &native, &title, &sess.Status,
		&model, &mode, &effort, &sess.LastSeq, &sess.CreatedAt, &sess.UpdatedAt, &closedAt, &parentID, &roleID, &pinned, &archivedAt)
	if err != nil {
		return nil, err
	}
	sess.NativeSessionID = native.String
	sess.Title = title.String
	sess.ActiveModel = model.String
	sess.ActiveMode = mode.String
	sess.ActiveEffort = effort.String
	sess.ParentSessionID = parentID.String
	sess.SubagentRoleID = roleID.String
	sess.Pinned = pinned != 0
	if closedAt.Valid {
		sess.ClosedAt = closedAt.Int64
	}
	if archivedAt.Valid {
		sess.ArchivedAt = archivedAt.Int64
	}
	return &sess, nil
}

func nullString(v string) sql.NullString {
	if v == "" {
		return sql.NullString{}
	}
	return sql.NullString{String: v, Valid: true}
}

// DeleteSession removes a session together with its journal events, turns and
// dedupe rows. It is used to roll back sessions whose process never started,
// so a failed spawn never leaves a ghost active row behind.
func (s *Store) DeleteSession(ctx context.Context, id string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, stmt := range []string{
		`DELETE FROM journal_events WHERE session_id = ?`,
		`DELETE FROM turns WHERE session_id = ?`,
		`DELETE FROM command_dedupe WHERE session_id = ?`,
	} {
		if _, err := tx.ExecContext(ctx, stmt, id); err != nil {
			return err
		}
	}
	res, err := tx.ExecContext(ctx, `DELETE FROM sessions WHERE id = ?`, id)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err != nil {
		return err
	} else if n == 0 {
		return ErrSessionNotFound
	}
	return tx.Commit()
}
