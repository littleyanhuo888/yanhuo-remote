package control

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
)

var ErrHostForbidden = errors.New("only a host owner can report its build")

type Host struct {
	OrganizationID       string    `json:"organizationId"`
	MachineID            string    `json:"machineId"`
	Name                 string    `json:"name"`
	WakeCommand          *string   `json:"wakeCommand"`
	Version              *string   `json:"version"`
	Platform             *string   `json:"platform"`
	InstallSource        *string   `json:"installSource"`
	AllowCloudWorkspaces bool      `json:"allowCloudWorkspaces"`
	CreatedByUserID      *string   `json:"createdByUserId"`
	CreatedAt            time.Time `json:"createdAt"`
	UpdatedAt            time.Time `json:"updatedAt"`
}

type HostRegistration struct {
	OrganizationID string
	MachineID      string
	Name           string
	Version        *string
	Platform       *string
	InstallSource  *string
}

func nullableString(value *string) any {
	if value == nil {
		return nil
	}
	return *value
}

func scanHost(row interface{ Scan(...any) error }) (*Host, error) {
	var host Host
	var wakeCommand, version, platform, installSource, createdBy sql.NullString
	var allowCloudWorkspaces int
	var createdAt, updatedAt int64
	if err := row.Scan(
		&host.OrganizationID,
		&host.MachineID,
		&host.Name,
		&wakeCommand,
		&version,
		&platform,
		&installSource,
		&allowCloudWorkspaces,
		&createdBy,
		&createdAt,
		&updatedAt,
	); err != nil {
		return nil, err
	}
	if wakeCommand.Valid {
		host.WakeCommand = &wakeCommand.String
	}
	if version.Valid {
		host.Version = &version.String
	}
	if platform.Valid {
		host.Platform = &platform.String
	}
	if installSource.Valid {
		host.InstallSource = &installSource.String
	}
	if createdBy.Valid {
		host.CreatedByUserID = &createdBy.String
	}
	host.AllowCloudWorkspaces = allowCloudWorkspaces != 0
	host.CreatedAt = isoTime(createdAt)
	host.UpdatedAt = isoTime(updatedAt)
	return &host, nil
}

const hostColumns = `organization_id,machine_id,name,wake_command,version,platform,install_source,allow_cloud_workspaces,created_by_user_id,created_at,updated_at`

func scanHostRows(rows *sql.Rows) ([]Host, error) {
	defer rows.Close()
	out := make([]Host, 0)
	for rows.Next() {
		host, err := scanHost(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, *host)
	}
	return out, rows.Err()
}

func (s *AuthStore) IsOrganizationMember(ctx context.Context, userID, organizationID string) (bool, error) {
	var count int
	if err := s.db.QueryRowContext(ctx,
		`SELECT count(1) FROM organization_members WHERE user_id=? AND organization_id=?`,
		userID, organizationID).Scan(&count); err != nil {
		return false, err
	}
	return count > 0, nil
}

func (s *AuthStore) hostOwnerTx(ctx context.Context, tx *sql.Tx, organizationID, machineID, userID string) (bool, error) {
	var count int
	if err := tx.QueryRowContext(ctx,
		`SELECT count(1) FROM user_hosts WHERE organization_id=? AND host_id=? AND user_id=? AND role='owner'`,
		organizationID, machineID, userID).Scan(&count); err != nil {
		return false, err
	}
	return count > 0, nil
}

func readHostTx(ctx context.Context, tx *sql.Tx, organizationID, machineID string) (*Host, error) {
	return scanHost(tx.QueryRowContext(ctx,
		`SELECT `+hostColumns+` FROM hosts WHERE organization_id=? AND machine_id=?`,
		organizationID, machineID))
}

func (s *AuthStore) EnsureHost(ctx context.Context, input HostRegistration, userID string) (*Host, bool, error) {
	now := nowMillis()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, false, err
	}
	defer tx.Rollback()

	insertResult, err := tx.ExecContext(ctx,
		`INSERT OR IGNORE INTO hosts(organization_id,machine_id,name,wake_command,version,platform,install_source,allow_cloud_workspaces,created_by_user_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
		input.OrganizationID,
		input.MachineID,
		input.Name,
		nil,
		nullableString(input.Version),
		nullableString(input.Platform),
		nullableString(input.InstallSource),
		0,
		userID,
		now,
		now,
	)
	if err != nil {
		return nil, false, err
	}
	insertedCount, err := insertResult.RowsAffected()
	if err != nil {
		return nil, false, err
	}
	if insertedCount == 1 {
		if _, err := tx.ExecContext(ctx,
			`INSERT OR IGNORE INTO user_hosts(organization_id,user_id,host_id,role,created_at,updated_at) VALUES(?,?,?,?,?,?)`,
			input.OrganizationID, userID, input.MachineID, "owner", now, now); err != nil {
			return nil, false, err
		}
		host, err := readHostTx(ctx, tx, input.OrganizationID, input.MachineID)
		if err != nil {
			return nil, false, err
		}
		if err := tx.Commit(); err != nil {
			return nil, false, err
		}
		return host, true, nil
	}

	owner, err := s.hostOwnerTx(ctx, tx, input.OrganizationID, input.MachineID, userID)
	if err != nil {
		return nil, false, err
	}
	if !owner {
		return nil, false, ErrHostForbidden
	}

	updates := make([]string, 0, 3)
	args := make([]any, 0, 5)
	if input.Version != nil {
		updates = append(updates, "version=?")
		args = append(args, *input.Version)
	}
	if input.Platform != nil {
		updates = append(updates, "platform=?")
		args = append(args, *input.Platform)
	}
	if input.InstallSource != nil {
		updates = append(updates, "install_source=?")
		args = append(args, *input.InstallSource)
	}
	if len(updates) > 0 {
		updates = append(updates, "updated_at=?")
		args = append(args, now, input.OrganizationID, input.MachineID)
		if _, err := tx.ExecContext(ctx,
			`UPDATE hosts SET `+strings.Join(updates, ",")+` WHERE organization_id=? AND machine_id=?`,
			args...); err != nil {
			return nil, false, err
		}
	}

	host, err := readHostTx(ctx, tx, input.OrganizationID, input.MachineID)
	if err != nil {
		return nil, false, err
	}
	if err := tx.Commit(); err != nil {
		return nil, false, err
	}
	return host, false, nil
}

func (s *AuthStore) ListHostsForUser(ctx context.Context, userID, organizationID string) ([]Host, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT h.`+strings.ReplaceAll(hostColumns, ",", ",h.")+`
		 FROM hosts h JOIN user_hosts uh ON uh.organization_id=h.organization_id AND uh.host_id=h.machine_id
		 WHERE h.organization_id=? AND uh.user_id=? ORDER BY h.name,h.machine_id`,
		organizationID, userID)
	if err != nil {
		return nil, err
	}
	return scanHostRows(rows)
}

func (s *AuthStore) UsersForHost(ctx context.Context, organizationID, machineID string) ([]string, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT DISTINCT uh.user_id FROM user_hosts uh
		 JOIN organization_members om ON om.organization_id=uh.organization_id AND om.user_id=uh.user_id
		 WHERE uh.organization_id=? AND uh.host_id=?`,
		organizationID, machineID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	users := make([]string, 0)
	for rows.Next() {
		var userID string
		if err := rows.Scan(&userID); err != nil {
			return nil, err
		}
		users = append(users, userID)
	}
	return users, rows.Err()
}

func (s *AuthStore) UserHasHost(ctx context.Context, userID, organizationID, machineID string) (bool, error) {
	var count int
	if err := s.db.QueryRowContext(ctx,
		`SELECT count(1) FROM user_hosts WHERE user_id=? AND organization_id=? AND host_id=?`,
		userID, organizationID, machineID).Scan(&count); err != nil {
		return false, err
	}
	return count > 0, nil
}

func (s *AuthStore) UserOwnsHost(ctx context.Context, userID, organizationID, machineID string) (bool, error) {
	var count int
	if err := s.db.QueryRowContext(ctx,
		`SELECT count(1) FROM user_hosts WHERE user_id=? AND organization_id=? AND host_id=? AND role='owner'`,
		userID, organizationID, machineID).Scan(&count); err != nil {
		return false, err
	}
	return count > 0, nil
}

func (s *AuthStore) RenameHost(ctx context.Context, userID, organizationID, machineID, name string) (bool, error) {
	owner, err := s.UserOwnsHost(ctx, userID, organizationID, machineID)
	if err != nil || !owner {
		return false, err
	}
	result, err := s.db.ExecContext(ctx,
		`UPDATE hosts SET name=?,updated_at=? WHERE organization_id=? AND machine_id=?`,
		name, nowMillis(), organizationID, machineID)
	if err != nil {
		return false, err
	}
	affected, err := result.RowsAffected()
	return affected > 0, err
}

// UnbindHost removes exactly the caller's binding. The host row itself is
// removed only when no account can reach it any more; either way the caller
// must not retain a reverse tunnel or subsequent access through that binding.
func (s *AuthStore) UnbindHost(ctx context.Context, userID, organizationID, machineID string) (bool, error) {
	owner, err := s.UserOwnsHost(ctx, userID, organizationID, machineID)
	if err != nil || !owner {
		return false, err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	result, err := tx.ExecContext(ctx,
		`DELETE FROM user_hosts WHERE organization_id=? AND host_id=? AND user_id=?`,
		organizationID, machineID, userID)
	if err != nil {
		return false, err
	}
	affected, err := result.RowsAffected()
	if err != nil || affected == 0 {
		return false, err
	}
	var remaining int
	if err := tx.QueryRowContext(ctx,
		`SELECT count(1) FROM user_hosts WHERE organization_id=? AND host_id=?`,
		organizationID, machineID).Scan(&remaining); err != nil {
		return false, err
	}
	if remaining == 0 {
		if _, err := tx.ExecContext(ctx,
			`DELETE FROM hosts WHERE organization_id=? AND machine_id=?`,
			organizationID, machineID); err != nil {
			return false, err
		}
	}
	return true, tx.Commit()
}

func requiredString(input map[string]any, key string) (string, error) {
	value, ok := input[key].(string)
	if !ok || value == "" {
		return "", fmt.Errorf("%s is required", key)
	}
	return value, nil
}

func optionalString(input map[string]any, key string, maxLength int) (*string, error) {
	raw, exists := input[key]
	if !exists || raw == nil {
		return nil, nil
	}
	value, ok := raw.(string)
	if !ok || value == "" || len(value) > maxLength {
		return nil, fmt.Errorf("%s must be a non-empty string of at most %d characters", key, maxLength)
	}
	return &value, nil
}

func validUUID(value string) bool {
	_, err := uuid.Parse(value)
	return err == nil
}

func validMachineID(value string) bool {
	if value == "" || len(value) > 128 {
		return false
	}
	for _, r := range value {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' || r == '.' {
			continue
		}
		return false
	}
	return true
}
