package control

import (
	"context"
	"database/sql"
)

// migrateAPIKeys creates org-scoped personal API keys. The plaintext key is
// never persisted; key_hash is the lowercase hex SHA-256 of the exact token.
func migrateAPIKeys(ctx context.Context, db *sql.DB) error {
	statements := []string{
		`CREATE TABLE IF NOT EXISTS api_keys(
			id TEXT PRIMARY KEY,
			organization_id TEXT NOT NULL,
			user_id TEXT NOT NULL,
			name TEXT,
			prefix TEXT NOT NULL,
			key_hash TEXT NOT NULL UNIQUE,
			scopes TEXT NOT NULL DEFAULT '["*"]',
			expires_at INTEGER,
			last_used_at INTEGER,
			revoked_at INTEGER,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys(organization_id,user_id,revoked_at,created_at)`,
		`CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(key_hash)`,
	}
	for _, statement := range statements {
		if _, err := db.ExecContext(ctx, statement); err != nil {
			return err
		}
	}
	return nil
}
