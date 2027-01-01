package control

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
)

func automationTableColumns(ctx context.Context, db *sql.DB, table string) (map[string]bool, error) {
	rows, err := db.QueryContext(ctx, `PRAGMA table_info(`+table+`)`)
	if err != nil {
		return nil, err
	}
	columns := map[string]bool{}
	for rows.Next() {
		var cid int
		var name, typ string
		var notNull int
		var defaultValue any
		var pk int
		if err := rows.Scan(&cid, &name, &typ, &notNull, &defaultValue, &pk); err != nil {
			rows.Close()
			return nil, err
		}
		columns[name] = true
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	return columns, rows.Close()
}

func ensureAutomationColumns(ctx context.Context, db *sql.DB, table string, columns map[string]string) error {
	existing, err := automationTableColumns(ctx, db, table)
	if err != nil {
		return err
	}
	for name, definition := range columns {
		if existing[name] {
			continue
		}
		if _, err := db.ExecContext(ctx, `ALTER TABLE `+table+` ADD COLUMN `+name+` `+definition); err != nil {
			return err
		}
	}
	return nil
}

const automationPromptVersionsSchema = `CREATE TABLE IF NOT EXISTS automation_prompt_versions(
	id TEXT PRIMARY KEY,
	automation_id TEXT NOT NULL,
	organization_id TEXT NOT NULL,
	author_user_id TEXT NOT NULL,
	window_bucket INTEGER NOT NULL,
	content TEXT NOT NULL,
	content_hash TEXT NOT NULL,
	source TEXT NOT NULL CHECK(source IN ('human','agent','restore')),
	restored_from_version_id TEXT,
	started_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
)`

func createAutomationPromptVersionsTable(ctx context.Context, db sqlExecutor, prefix string) error {
	schema := automationPromptVersionsSchema
	if prefix != "" {
		schema = `CREATE TABLE IF NOT EXISTS ` + prefix + `automation_prompt_versions(
	id TEXT PRIMARY KEY,
	automation_id TEXT NOT NULL,
	organization_id TEXT NOT NULL,
	author_user_id TEXT NOT NULL,
	window_bucket INTEGER NOT NULL,
	content TEXT NOT NULL,
	content_hash TEXT NOT NULL,
	source TEXT NOT NULL CHECK(source IN ('human','agent','restore')),
	restored_from_version_id TEXT,
	started_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
)`
	}
	if _, err := db.ExecContext(ctx, schema); err != nil {
		return err
	}
	return nil
}

type sqlExecutor interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}

// migrateAutomationPromptVersions upgrades the provisional integer-versioned
// table used during self-host development into the upstream-compatible
// content-history shape. Rows are copied, not dropped: prompt history is user
// data even when it was written by an intermediate build.
func migrateAutomationPromptVersions(ctx context.Context, db *sql.DB) error {
	columns, err := automationTableColumns(ctx, db, "automation_prompt_versions")
	if err != nil {
		return err
	}
	if len(columns) > 0 && !columns["window_bucket"] {
		tx, err := db.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		if _, err := tx.ExecContext(ctx, `ALTER TABLE automation_prompt_versions RENAME TO automation_prompt_versions_legacy`); err != nil {
			return err
		}
		if err := createAutomationPromptVersionsTable(ctx, tx, ""); err != nil {
			return err
		}
		rows, err := tx.QueryContext(ctx, `SELECT id,automation_id,organization_id,created_by_user_id,prompt,created_at FROM automation_prompt_versions_legacy ORDER BY created_at,id`)
		if err != nil {
			return err
		}
		type legacyVersion struct {
			id, automationID, organizationID, authorID, content string
			createdAt                                           int64
		}
		legacy := []legacyVersion{}
		for rows.Next() {
			var row legacyVersion
			if scanErr := rows.Scan(&row.id, &row.automationID, &row.organizationID, &row.authorID, &row.content, &row.createdAt); scanErr != nil {
				rows.Close()
				return scanErr
			}
			legacy = append(legacy, row)
		}
		if err := rows.Close(); err != nil {
			return err
		}
		if err := rows.Err(); err != nil {
			return err
		}
		for _, row := range legacy {
			sum := sha256.Sum256([]byte(row.content))
			bucket := row.createdAt / 1000 / 600
			if _, err := tx.ExecContext(ctx, `INSERT INTO automation_prompt_versions(id,automation_id,organization_id,author_user_id,window_bucket,content,content_hash,source,restored_from_version_id,started_at,updated_at) VALUES(?,?,?,?,?,?,?,?,NULL,?,?)`,
				row.id, row.automationID, row.organizationID, row.authorID, bucket, row.content, hex.EncodeToString(sum[:]), "human", row.createdAt, row.createdAt); err != nil {
				return err
			}
		}
		if _, err := tx.ExecContext(ctx, `DROP TABLE automation_prompt_versions_legacy`); err != nil {
			return err
		}
		if err := tx.Commit(); err != nil {
			return err
		}
	}
	if err := createAutomationPromptVersionsTable(ctx, db, ""); err != nil {
		return err
	}
	for _, statement := range []string{
		`CREATE UNIQUE INDEX IF NOT EXISTS automation_prompt_versions_bucket_uniq ON automation_prompt_versions(automation_id,author_user_id,window_bucket) WHERE source <> 'restore'`,
		`CREATE INDEX IF NOT EXISTS idx_automation_prompt_versions_automation ON automation_prompt_versions(automation_id,updated_at DESC)`,
	} {
		if _, err := db.ExecContext(ctx, statement); err != nil {
			return err
		}
	}
	return nil
}

// migrateAutomations creates the self-hosted projection of the cloud
// automation schema. JSON columns keep the upstream wire payload losslessly;
// relational columns are the fields indexed for ownership, dispatch, manual
// runs, and webhook lookup.
func migrateAutomations(ctx context.Context, db *sql.DB) error {
	statements := []string{
		`CREATE TABLE IF NOT EXISTS automations(
			id TEXT PRIMARY KEY,
			organization_id TEXT NOT NULL,
			owner_user_id TEXT NOT NULL,
			name TEXT NOT NULL,
			agent TEXT NOT NULL,
			prompt TEXT NOT NULL,
			target_host_id TEXT,
			v2_project_id TEXT,
			v2_workspace_id TEXT,
			cloud_workspace_id TEXT,
			environment_id TEXT,
			machine_size TEXT,
			continue_agent_session INTEGER NOT NULL DEFAULT 0,
			reuse_workspace INTEGER NOT NULL DEFAULT 0,
			tags TEXT NOT NULL DEFAULT '[]',
			group_name TEXT,
			enabled INTEGER NOT NULL DEFAULT 1,
			archived_at INTEGER,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_automations_org_owner ON automations(organization_id,owner_user_id,archived_at,created_at)`,
		`CREATE INDEX IF NOT EXISTS idx_automations_org_enabled ON automations(organization_id,enabled,archived_at)`,
		`CREATE TABLE IF NOT EXISTS automation_triggers(
			id TEXT PRIMARY KEY,
			automation_id TEXT NOT NULL,
			organization_id TEXT NOT NULL,
			kind TEXT NOT NULL,
			config TEXT NOT NULL,
			connection_id TEXT,
			next_run_at INTEGER,
			webhook_secret_hash TEXT,
			webhook_secret_prefix TEXT,
			secret_rotated_at INTEGER,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_automation_triggers_automation ON automation_triggers(automation_id,created_at)`,
		`CREATE INDEX IF NOT EXISTS idx_automation_triggers_schedule ON automation_triggers(kind,next_run_at) WHERE next_run_at IS NOT NULL`,
		`CREATE INDEX IF NOT EXISTS idx_automation_triggers_webhook ON automation_triggers(kind,webhook_secret_hash) WHERE webhook_secret_hash IS NOT NULL`,
		`CREATE TABLE IF NOT EXISTS automation_events(
			id TEXT PRIMARY KEY,
			organization_id TEXT NOT NULL,
			trigger_id TEXT NOT NULL,
			automation_id TEXT NOT NULL,
			event_key TEXT NOT NULL,
			provider TEXT NOT NULL DEFAULT 'webhook',
			event_type TEXT NOT NULL DEFAULT 'webhook',
			title TEXT NOT NULL DEFAULT '',
			url TEXT,
			payload TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','processing','processed','failed')),
			error TEXT,
			created_at INTEGER NOT NULL,
			received_at INTEGER,
			processed_at INTEGER,
			UNIQUE(trigger_id,event_key)
		)`,
		`CREATE INDEX IF NOT EXISTS idx_automation_events_automation ON automation_events(automation_id,created_at DESC)`,
		`CREATE INDEX IF NOT EXISTS idx_automation_events_status ON automation_events(status,created_at)`,
		`CREATE TABLE IF NOT EXISTS automation_runs(
			id TEXT PRIMARY KEY,
			organization_id TEXT NOT NULL,
			automation_id TEXT NOT NULL,
			title TEXT NOT NULL DEFAULT '',
			trigger_id TEXT,
			event_id TEXT,
			scheduled_for INTEGER,
			resource_key TEXT,
			host_id TEXT,
			v2_workspace_id TEXT,
			cloud_workspace_id TEXT,
			session_kind TEXT,
			chat_session_id TEXT,
			terminal_session_id TEXT,
			status TEXT NOT NULL,
			error TEXT,
			error_code TEXT,
			dispatched_at INTEGER,
			control_session_id TEXT,
			control_turn_id TEXT,
			dedupe_key TEXT,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_automation_runs_org_created ON automation_runs(organization_id,created_at DESC,id DESC)`,
		`CREATE INDEX IF NOT EXISTS idx_automation_runs_automation_created ON automation_runs(automation_id,created_at DESC,id DESC)`,
		`CREATE INDEX IF NOT EXISTS idx_automation_runs_status ON automation_runs(organization_id,status,created_at DESC)`,
		`DROP INDEX IF EXISTS idx_automation_runs_schedule_dedupe`,
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_automation_runs_schedule_dedupe ON automation_runs(automation_id,scheduled_for) WHERE scheduled_for IS NOT NULL`,
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_automation_runs_event_dedupe ON automation_runs(trigger_id,event_id) WHERE event_id IS NOT NULL`,
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_automation_runs_dedupe ON automation_runs(dedupe_key) WHERE dedupe_key IS NOT NULL`,
		`UPDATE automation_runs SET status='dispatch_failed',error='superseded by a newer run for the same resource',error_code='resource_lock_stale',updated_at=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE resource_key IS NOT NULL AND status IN ('dispatching','dispatched') AND id NOT IN (SELECT id FROM (SELECT id,ROW_NUMBER() OVER (PARTITION BY organization_id,resource_key ORDER BY created_at DESC,id DESC) AS rn FROM automation_runs WHERE resource_key IS NOT NULL AND status IN ('dispatching','dispatched')) WHERE rn=1)`,
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_automation_runs_resource_lock ON automation_runs(organization_id,resource_key) WHERE resource_key IS NOT NULL AND status IN ('dispatching','dispatched')`,
	}
	for _, statement := range statements {
		if _, err := db.ExecContext(ctx, statement); err != nil {
			return err
		}
	}
	if err := ensureAutomationColumns(ctx, db, "automation_events", map[string]string{
		"provider":            "TEXT NOT NULL DEFAULT 'webhook'",
		"event_type":          "TEXT NOT NULL DEFAULT 'webhook'",
		"title":               "TEXT NOT NULL DEFAULT ''",
		"url":                 "TEXT",
		"received_at":         "INTEGER",
		"dispatch_started_at": "INTEGER",
	}); err != nil {
		return err
	}
	if err := ensureAutomationColumns(ctx, db, "automation_runs", map[string]string{
		"title":               "TEXT NOT NULL DEFAULT ''",
		"scheduled_for":       "INTEGER",
		"resource_key":        "TEXT",
		"host_id":             "TEXT",
		"v2_workspace_id":     "TEXT",
		"cloud_workspace_id":  "TEXT",
		"session_kind":        "TEXT",
		"terminal_session_id": "TEXT",
		"error_code":          "TEXT",
		"dispatched_at":       "INTEGER",
	}); err != nil {
		return err
	}
	return migrateAutomationPromptVersions(ctx, db)
}
