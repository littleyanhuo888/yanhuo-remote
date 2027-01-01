package control

import (
	"context"
	"database/sql"
)

// migrateOrganizationProcedures adds team tables. Organization rows and
// organization_members already exist in the base auth schema; no copy or
// migration of those rows is needed.
func migrateOrganizationProcedures(ctx context.Context, db *sql.DB) error {
	statements := []string{
		`CREATE TABLE IF NOT EXISTS teams(
			id TEXT PRIMARY KEY,
			organization_id TEXT NOT NULL,
			name TEXT NOT NULL,
			slug TEXT NOT NULL,
			created_at INTEGER NOT NULL,
			updated_at INTEGER,
			UNIQUE(organization_id,slug)
		)`,
		`CREATE INDEX IF NOT EXISTS idx_teams_org ON teams(organization_id,name)`,
		`CREATE TABLE IF NOT EXISTS team_members(
			id TEXT PRIMARY KEY,
			team_id TEXT NOT NULL,
			organization_id TEXT NOT NULL,
			user_id TEXT NOT NULL,
			created_at INTEGER,
			UNIQUE(team_id,user_id)
		)`,
		`CREATE INDEX IF NOT EXISTS idx_team_members_org_user ON team_members(organization_id,user_id)`,
		`CREATE INDEX IF NOT EXISTS idx_team_members_team ON team_members(team_id)`,
		`CREATE TABLE IF NOT EXISTS task_sequences(
			team_id TEXT PRIMARY KEY,
			organization_id TEXT NOT NULL,
			key TEXT NOT NULL,
			last_number INTEGER NOT NULL DEFAULT 0,
			UNIQUE(organization_id,key)
		)`,
		`CREATE INDEX IF NOT EXISTS idx_task_sequences_org ON task_sequences(organization_id)`,
	}
	for _, statement := range statements {
		if _, err := db.ExecContext(ctx, statement); err != nil {
			return err
		}
	}
	return nil
}
