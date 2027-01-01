package control

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"time"

	"github.com/google/uuid"
)

type automationPromptVersionRow struct {
	ID                    string
	AutomationID          string
	OrganizationID        string
	AuthorUserID          string
	WindowBucket          int64
	Content               string
	ContentHash           string
	Source                string
	RestoredFromVersionID *string
	StartedAt             int64
	UpdatedAt             int64
}

func scanAutomationPromptVersion(scanner interface{ Scan(...any) error }) (*automationPromptVersionRow, error) {
	var row automationPromptVersionRow
	var restored sql.NullString
	if err := scanner.Scan(&row.ID, &row.AutomationID, &row.OrganizationID, &row.AuthorUserID, &row.WindowBucket, &row.Content, &row.ContentHash, &row.Source, &restored, &row.StartedAt, &row.UpdatedAt); err != nil {
		return nil, err
	}
	row.RestoredFromVersionID = nullString(restored)
	return &row, nil
}

const automationPromptVersionColumns = `id,automation_id,organization_id,author_user_id,window_bucket,content,content_hash,source,restored_from_version_id,started_at,updated_at`
const automationPromptVersionColumnsV = `v.id,v.automation_id,v.organization_id,v.author_user_id,v.window_bucket,v.content,v.content_hash,v.source,v.restored_from_version_id,v.started_at,v.updated_at`

func automationPromptVersionByIDTx(ctx context.Context, tx *sql.Tx, id string) (*automationPromptVersionRow, error) {
	row, err := scanAutomationPromptVersion(tx.QueryRowContext(ctx, `SELECT `+automationPromptVersionColumns+` FROM automation_prompt_versions WHERE id=?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return row, err
}

func automationPromptWindowBucket(now time.Time) int64 {
	return now.Unix() / 600
}

// recordAutomationPromptVersionDetailed mirrors the upstream ten-minute
// coalescing window: repeated edits by the same person in one window update the
// same version row, while restores always create a distinct restore row.
func recordAutomationPromptVersionDetailed(ctx context.Context, tx *sql.Tx, automationID, organizationID, authorUserID, content, source string, restoredFromVersionID string) (*automationPromptVersionRow, error) {
	if source == "" {
		source = "human"
	}
	now := nowMillis()
	sum := sha256.Sum256([]byte(content))
	hash := hex.EncodeToString(sum[:])
	bucket := automationPromptWindowBucket(time.Now())
	if source != "restore" {
		var existingID string
		err := tx.QueryRowContext(ctx, `SELECT id FROM automation_prompt_versions WHERE automation_id=? AND author_user_id=? AND window_bucket=? AND source<>'restore' ORDER BY updated_at DESC LIMIT 1`, automationID, authorUserID, bucket).Scan(&existingID)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return nil, err
		}
		if err == nil {
			if _, err := tx.ExecContext(ctx, `UPDATE automation_prompt_versions SET content=?,content_hash=?,source=?,updated_at=? WHERE id=?`, content, hash, source, now, existingID); err != nil {
				return nil, err
			}
			return automationPromptVersionByIDTx(ctx, tx, existingID)
		}
	}
	id := uuid.NewString()
	var restored any
	if restoredFromVersionID != "" {
		restored = restoredFromVersionID
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO automation_prompt_versions(id,automation_id,organization_id,author_user_id,window_bucket,content,content_hash,source,restored_from_version_id,started_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
		id, automationID, organizationID, authorUserID, bucket, content, hash, source, restored, now, now); err != nil {
		return nil, err
	}
	return automationPromptVersionByIDTx(ctx, tx, id)
}

func automationPromptVersionWire(row *automationPromptVersionRow, includeContent bool) map[string]any {
	var restoredFrom any
	if row.RestoredFromVersionID != nil {
		restoredFrom = *row.RestoredFromVersionID
	}
	out := map[string]any{
		"id":                    row.ID,
		"automationId":          row.AutomationID,
		"authorUserId":          row.AuthorUserID,
		"source":                row.Source,
		"contentHash":           row.ContentHash,
		"restoredFromVersionId": restoredFrom,
		"startedAt":             isoTime(row.StartedAt),
		"updatedAt":             isoTime(row.UpdatedAt),
	}
	if includeContent {
		out["windowBucket"] = row.WindowBucket
		out["content"] = row.Content
	}
	return out
}

func automationVersionsListAPI(s *Server, ctx context.Context, user *User, organizationID string, input map[string]any) (any, error) {
	if err := s.automationOrganization(ctx, user.ID, organizationID); err != nil {
		return nil, err
	}
	automationID, err := automationRequiredUUID(input, "automationId")
	if err != nil {
		return nil, err
	}
	if _, err := s.automationForOwner(ctx, user.ID, organizationID, automationID); err != nil {
		return nil, err
	}
	limit, err := inputNonNegativeInt(input, "limit", 100, 200)
	if err != nil {
		return nil, err
	}
	if limit < 1 {
		return nil, newTRPCError("BAD_REQUEST", "limit must be between 1 and 200", 400)
	}
	rows, err := s.auth.db.QueryContext(ctx, `SELECT `+automationPromptVersionColumnsV+`,u.name,u.image FROM automation_prompt_versions v LEFT JOIN users u ON u.id=v.author_user_id WHERE v.automation_id=? ORDER BY v.updated_at DESC,v.rowid DESC LIMIT ?`, automationID, limit)
	if err != nil {
		return nil, err
	}
	out := []map[string]any{}
	for rows.Next() {
		// SQLite does not support selecting the constant column list with a
		// table prefix inside scanAutomationPromptVersion, so scan manually here.
		var row automationPromptVersionRow
		var restored, authorName, authorImage sql.NullString
		if scanErr := rows.Scan(&row.ID, &row.AutomationID, &row.OrganizationID, &row.AuthorUserID, &row.WindowBucket, &row.Content, &row.ContentHash, &row.Source, &restored, &row.StartedAt, &row.UpdatedAt, &authorName, &authorImage); scanErr != nil {
			rows.Close()
			return nil, scanErr
		}
		row.RestoredFromVersionID = nullString(restored)
		wire := automationPromptVersionWire(&row, false)
		wire["authorName"] = nullSQLString(authorName)
		wire["authorImage"] = nullSQLString(authorImage)
		out = append(out, wire)
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	return out, rows.Err()
}

func automationVersionForOwner(ctx context.Context, s *Server, userID, organizationID, versionID string) (*automationPromptVersionRow, error) {
	row, err := scanAutomationPromptVersion(s.auth.db.QueryRowContext(ctx, `SELECT `+automationPromptVersionColumnsV+` FROM automation_prompt_versions v JOIN automations a ON a.id=v.automation_id WHERE v.id=? AND a.organization_id=? AND a.owner_user_id=?`, versionID, organizationID, userID))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, newTRPCError("NOT_FOUND", "Version not found", 404)
	}
	return row, err
}

func automationVersionsGetContentAPI(s *Server, ctx context.Context, user *User, organizationID string, input map[string]any) (any, error) {
	if err := s.automationOrganization(ctx, user.ID, organizationID); err != nil {
		return nil, err
	}
	versionID, err := automationRequiredUUID(input, "versionId")
	if err != nil {
		return nil, err
	}
	row, err := automationVersionForOwner(ctx, s, user.ID, organizationID, versionID)
	if err != nil {
		return nil, err
	}
	return map[string]any{"id": row.ID, "automationId": row.AutomationID, "content": row.Content}, nil
}

func automationVersionsRestoreAPI(s *Server, ctx context.Context, user *User, organizationID string, input map[string]any) (any, error) {
	if err := s.automationOrganization(ctx, user.ID, organizationID); err != nil {
		return nil, err
	}
	versionID, err := automationRequiredUUID(input, "versionId")
	if err != nil {
		return nil, err
	}
	version, err := automationVersionForOwner(ctx, s, user.ID, organizationID, versionID)
	if err != nil {
		return nil, err
	}
	tx, err := s.auth.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `UPDATE automations SET prompt=?,updated_at=? WHERE id=? AND organization_id=?`, version.Content, nowMillis(), version.AutomationID, organizationID); err != nil {
		return nil, err
	}
	restored, err := recordAutomationPromptVersionDetailed(ctx, tx, version.AutomationID, organizationID, user.ID, version.Content, "restore", version.ID)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return automationPromptVersionWire(restored, true), nil
}
