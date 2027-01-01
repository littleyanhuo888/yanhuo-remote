package control

import (
	"context"
	"database/sql"
	"time"
)

type OrganizationMemberRow struct {
	ID        string    `json:"id"`
	Role      string    `json:"role"`
	CreatedAt time.Time `json:"createdAt"`
	UserID    string    `json:"userId"`
	User      *User     `json:"user"`
}

type HostMemberRow struct {
	HostID    string    `json:"hostId"`
	UserID    string    `json:"userId"`
	Role      string    `json:"role"`
	CreatedAt time.Time `json:"createdAt"`
}

func (s *AuthStore) ListOrganizationMembers(ctx context.Context, organizationID string) ([]OrganizationMemberRow, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT m.organization_id,m.user_id,m.role,m.created_at,
			u.id,u.email,u.name,u.image,u.email_verified,u.onboarded_at,u.deletion_requested_at,u.created_at,u.updated_at
		 FROM organization_members m JOIN users u ON u.id=m.user_id
		 WHERE m.organization_id=? ORDER BY u.name,u.email`, organizationID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]OrganizationMemberRow, 0)
	for rows.Next() {
		var member OrganizationMemberRow
		var organizationID string
		var user User
		var image sql.NullString
		var emailVerified int
		var onboardedAt, deletionRequestedAt sql.NullInt64
		var memberCreatedAt, userCreatedAt, userUpdatedAt int64
		if err := rows.Scan(
			&organizationID, &member.UserID, &member.Role, &memberCreatedAt,
			&user.ID, &user.Email, &user.Name, &image, &emailVerified,
			&onboardedAt, &deletionRequestedAt, &userCreatedAt, &userUpdatedAt,
		); err != nil {
			return nil, err
		}
		member.ID = organizationMemberID(organizationID, member.UserID)
		member.CreatedAt = isoTime(memberCreatedAt)
		if image.Valid {
			user.Image = &image.String
		}
		user.EmailVerified = emailVerified != 0
		user.OnboardedAt = timeFromMillis(onboardedAt)
		user.DeletionRequestedAt = timeFromMillis(deletionRequestedAt)
		user.CreatedAt = isoTime(userCreatedAt)
		user.UpdatedAt = isoTime(userUpdatedAt)
		member.User = &user
		out = append(out, member)
	}
	return out, rows.Err()
}

func (s *AuthStore) ListHostMembers(ctx context.Context, organizationID string) ([]HostMemberRow, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT host_id,user_id,role,created_at FROM user_hosts WHERE organization_id=? ORDER BY host_id,user_id`, organizationID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]HostMemberRow, 0)
	for rows.Next() {
		var row HostMemberRow
		var createdAt int64
		if err := rows.Scan(&row.HostID, &row.UserID, &row.Role, &createdAt); err != nil {
			return nil, err
		}
		row.CreatedAt = isoTime(createdAt)
		out = append(out, row)
	}
	return out, rows.Err()
}

func (s *AuthStore) UserSettings(ctx context.Context, userID string) (map[string]any, error) {
	var experimentalChat int
	err := s.db.QueryRowContext(ctx,
		`SELECT experimental_chat FROM user_settings WHERE user_id=?`, userID).Scan(&experimentalChat)
	if err == sql.ErrNoRows {
		return map[string]any{"experimentalChat": true}, nil
	}
	if err != nil {
		return nil, err
	}
	return map[string]any{"experimentalChat": experimentalChat != 0}, nil
}

func (s *AuthStore) UpdateUserSettings(ctx context.Context, userID string, experimentalChat *bool) (map[string]any, error) {
	if experimentalChat != nil {
		value := 0
		if *experimentalChat {
			value = 1
		}
		if _, err := s.db.ExecContext(ctx,
			`INSERT INTO user_settings(user_id,experimental_chat,updated_at) VALUES(?,?,?)
			 ON CONFLICT(user_id) DO UPDATE SET experimental_chat=excluded.experimental_chat,updated_at=excluded.updated_at`,
			userID, value, nowMillis()); err != nil {
			return nil, err
		}
	}
	return s.UserSettings(ctx, userID)
}
