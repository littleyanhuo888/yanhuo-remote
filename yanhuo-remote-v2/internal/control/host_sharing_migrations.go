package control

import (
	"context"
	"database/sql"
)

// migrateHostSharing upgrades the existing user_hosts authorization table for
// the cloud-shaped sharing API. It deliberately creates no parallel ACL table:
// user_hosts is already authoritative for host registration and relay access,
// and hosts.allow_cloud_workspaces is the existing cloud-workspace switch.
func migrateHostSharing(ctx context.Context, db *sql.DB) error {
	statements := []string{
		`CREATE INDEX IF NOT EXISTS idx_user_hosts_host_role ON user_hosts(organization_id,host_id,role)`,
		`CREATE INDEX IF NOT EXISTS idx_user_hosts_org_user ON user_hosts(organization_id,user_id)`,
	}
	for _, statement := range statements {
		if _, err := db.ExecContext(ctx, statement); err != nil {
			return err
		}
	}
	return nil
}
