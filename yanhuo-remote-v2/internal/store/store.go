package store

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"

	_ "modernc.org/sqlite"
)

type Store struct {
	db      *sql.DB
	blobDir string

	eventHookMu sync.RWMutex
	eventHook   func(JournalEvent)
}

// SetEventHook installs the single post-commit journal event hook used by
// hostd's fan-out composition root. Passing nil clears the hook. The hook is
// invoked only after AppendJournalEvent's transaction has committed; it is
// process-local infrastructure and does not change any query or migration
// semantics. Implementations must be non-blocking and must not treat the hook
// as the durable source of truth — SQLite remains that source.
func (s *Store) SetEventHook(hook func(JournalEvent)) {
	s.eventHookMu.Lock()
	s.eventHook = hook
	s.eventHookMu.Unlock()
}

func (s *Store) journalEventHook() func(JournalEvent) {
	if s == nil {
		return nil
	}
	s.eventHookMu.RLock()
	defer s.eventHookMu.RUnlock()
	return s.eventHook
}

func (s *Store) emitJournalEventHook(ev JournalEvent) {
	hook := s.journalEventHook()
	if hook == nil {
		return
	}
	// A notification/fan-out hook is observability infrastructure and must not
	// be able to crash the database writer after a successful commit.
	defer func() { _ = recover() }()
	hook(ev)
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
	s := &Store{db: db, blobDir: filepath.Join(filepath.Dir(path), "blobs")}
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
			closed_at INTEGER,
			pinned INTEGER NOT NULL DEFAULT 0,
			archived_at INTEGER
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
		`CREATE INDEX IF NOT EXISTS turns_recovery ON turns(status,stop_reason)`,
		`CREATE INDEX IF NOT EXISTS journal_terminal ON journal_events(session_id,turn_id) WHERE event_type IN ('turn_failed','turn_completed','turn_cancelled')`,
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
		`CREATE TABLE IF NOT EXISTS subagent_roles (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			description TEXT NOT NULL,
			system_prompt TEXT NOT NULL,
			default_model TEXT,
			default_effort TEXT,
			tool_policy TEXT NOT NULL,
			allowed_tools_json TEXT,
			max_steps INTEGER NOT NULL DEFAULT 20,
			builtin INTEGER NOT NULL DEFAULT 0,
			enabled INTEGER NOT NULL DEFAULT 1,
			updated_at INTEGER NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS app_meta (
			key TEXT PRIMARY KEY,
			value TEXT NOT NULL,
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
	if err := s.ensureSessionColumn(ctx, "parent_session_id", "parent_session_id TEXT"); err != nil {
		return err
	}
	if err := s.ensureSessionColumn(ctx, "subagent_role_id", "subagent_role_id TEXT"); err != nil {
		return err
	}
	if err := s.ensureSessionColumn(ctx, "pinned", "pinned INTEGER NOT NULL DEFAULT 0"); err != nil {
		return err
	}
	if err := s.ensureSessionColumn(ctx, "archived_at", "archived_at INTEGER"); err != nil {
		return err
	}
	if _, err := s.db.ExecContext(ctx, `CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_session_id)`); err != nil {
		return err
	}
	return s.seedBuiltinSubagentRoles(ctx)
}

func (s *Store) ensureSessionColumn(ctx context.Context, name, definition string) error {
	rows, err := s.db.QueryContext(ctx, `PRAGMA table_info(sessions)`)
	if err != nil {
		return err
	}
	defer rows.Close()
	found := false
	for rows.Next() {
		var cid int
		var colName, colType string
		var notNull int
		var defaultValue any
		var pk int
		if err := rows.Scan(&cid, &colName, &colType, &notNull, &defaultValue, &pk); err != nil {
			return err
		}
		if colName == name {
			found = true
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if found {
		return nil
	}
	_, err = s.db.ExecContext(ctx, `ALTER TABLE sessions ADD COLUMN `+definition)
	return err
}

func (s *Store) RememberCommand(ctx context.Context, commandID, sessionID, responseJSON string) error {
	_, err := s.db.ExecContext(ctx,
		`INSERT OR REPLACE INTO command_dedupe(command_id, session_id, response_json, created_at) VALUES(?,?,?,?)`,
		commandID, sessionID, responseJSON, time.Now().UnixMilli())
	return err
}

func (s *Store) LookupCommand(ctx context.Context, commandID, sessionID string) (string, bool, error) {
	var response string
	var storedSessionID sql.NullString
	err := s.db.QueryRowContext(ctx,
		`SELECT session_id,response_json FROM command_dedupe WHERE command_id = ? AND created_at >= ?`,
		commandID, time.Now().Add(-24*time.Hour).UnixMilli()).Scan(&storedSessionID, &response)
	if err == sql.ErrNoRows {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	if storedSessionID.Valid && storedSessionID.String != "" && sessionID != "" && storedSessionID.String != sessionID {
		return "", false, fmt.Errorf("command id %q was already used for a different session", commandID)
	}
	return response, true, nil
}
