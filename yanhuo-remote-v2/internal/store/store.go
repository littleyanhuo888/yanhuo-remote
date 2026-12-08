package store

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"time"

	_ "modernc.org/sqlite"
)

type Store struct {
	db *sql.DB
}

func Open(ctx context.Context, path string) (*Store, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	dsn := fmt.Sprintf("file:%s?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)", filepath.ToSlash(path))
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	s := &Store{db: db}
	if err := s.migrate(ctx); err != nil {
		db.Close()
		return nil, err
	}
	return s, nil
}

func (s *Store) Close() error {
	if s == nil || s.db == nil {
		return nil
	}
	return s.db.Close()
}

func (s *Store) migrate(ctx context.Context) error {
	stmts := []string{
		`CREATE TABLE IF NOT EXISTS projects (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			root_path TEXT NOT NULL,
			default_branch TEXT,
			created_at INTEGER NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS workspaces (
			id TEXT PRIMARY KEY,
			project_id TEXT NOT NULL,
			name TEXT NOT NULL,
			cwd_path TEXT NOT NULL,
			git_branch TEXT,
			is_worktree INTEGER NOT NULL DEFAULT 0,
			policy_mode TEXT NOT NULL DEFAULT 'WorkspaceAuto',
			archived_at INTEGER
		)`,
		`CREATE TABLE IF NOT EXISTS agent_profiles (
			id TEXT PRIMARY KEY,
			preset_id TEXT NOT NULL,
			label TEXT NOT NULL,
			binary_path TEXT,
			driver_tier INTEGER NOT NULL,
			default_model TEXT,
			default_effort TEXT,
			extra_env_json TEXT,
			enabled INTEGER NOT NULL DEFAULT 1
		)`,
		`CREATE TABLE IF NOT EXISTS sessions (
			id TEXT PRIMARY KEY,
			workspace_id TEXT NOT NULL,
			profile_id TEXT NOT NULL,
			native_session_id TEXT,
			title TEXT,
			status TEXT NOT NULL,
			active_model TEXT,
			active_mode TEXT,
			active_effort TEXT,
			last_seq INTEGER NOT NULL DEFAULT 0,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			closed_at INTEGER
		)`,
		`CREATE TABLE IF NOT EXISTS turns (
			id TEXT PRIMARY KEY,
			session_id TEXT NOT NULL,
			user_prompt_summary TEXT,
			status TEXT NOT NULL,
			stop_reason TEXT,
			input_tokens INTEGER,
			output_tokens INTEGER,
			cost_usd REAL,
			started_at INTEGER NOT NULL,
			ended_at INTEGER
		)`,
		`CREATE TABLE IF NOT EXISTS journal_events (
			session_id TEXT NOT NULL,
			seq INTEGER NOT NULL,
			turn_id TEXT,
			event_type TEXT NOT NULL,
			payload_json TEXT NOT NULL,
			large_blob_path TEXT,
			created_at INTEGER NOT NULL,
			PRIMARY KEY (session_id, seq)
		)`,
		`CREATE TABLE IF NOT EXISTS command_dedupe (
			command_id TEXT PRIMARY KEY,
			session_id TEXT,
			response_json TEXT NOT NULL,
			created_at INTEGER NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS bot_tasks (
			id TEXT PRIMARY KEY,
			bot_id TEXT NOT NULL,
			workspace_id TEXT,
			goal_text TEXT NOT NULL,
			status TEXT NOT NULL,
			child_session_ids_json TEXT,
			pending_approval_id TEXT,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_journal_events_session ON journal_events(session_id, seq)`,
		`CREATE INDEX IF NOT EXISTS idx_command_dedupe_created ON command_dedupe(created_at)`,
	}
	for _, stmt := range stmts {
		if _, err := s.db.ExecContext(ctx, stmt); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) RememberCommand(ctx context.Context, commandID, sessionID, responseJSON string) error {
	_, err := s.db.ExecContext(ctx,
		`INSERT OR REPLACE INTO command_dedupe(command_id, session_id, response_json, created_at) VALUES(?,?,?,?)`,
		commandID, sessionID, responseJSON, time.Now().UnixMilli())
	return err
}

func (s *Store) LookupCommand(ctx context.Context, commandID string) (string, bool, error) {
	var response string
	err := s.db.QueryRowContext(ctx,
		`SELECT response_json FROM command_dedupe WHERE command_id = ? AND created_at >= ?`,
		commandID, time.Now().Add(-24*time.Hour).UnixMilli()).Scan(&response)
	if err == sql.ErrNoRows {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	return response, true, nil
}
