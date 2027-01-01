package control

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

type automationRunRow struct {
	ID                string
	OrganizationID    string
	AutomationID      string
	AutomationName    string
	OwnerUserID       string
	Title             string
	TriggerID         sql.NullString
	TriggerKind       sql.NullString
	EventID           sql.NullString
	ScheduledFor      sql.NullInt64
	ResourceKey       sql.NullString
	HostID            sql.NullString
	V2WorkspaceID     sql.NullString
	CloudWorkspaceID  sql.NullString
	SessionKind       sql.NullString
	ChatSessionID     sql.NullString
	TerminalSessionID sql.NullString
	Status            string
	Error             sql.NullString
	ErrorCode         sql.NullString
	DispatchedAt      sql.NullInt64
	CreatedAt         int64
	UpdatedAt         int64
}

const automationRunSelect = `SELECT r.id,r.organization_id,r.automation_id,a.name,a.owner_user_id,r.title,r.trigger_id,t.kind,r.event_id,r.scheduled_for,r.resource_key,r.host_id,r.v2_workspace_id,r.cloud_workspace_id,r.session_kind,r.chat_session_id,r.terminal_session_id,r.status,r.error,r.error_code,r.dispatched_at,r.created_at,r.updated_at
FROM automation_runs r JOIN automations a ON a.id=r.automation_id LEFT JOIN automation_triggers t ON t.id=r.trigger_id`

func scanAutomationRun(scanner interface{ Scan(...any) error }) (*automationRunRow, error) {
	var row automationRunRow
	err := scanner.Scan(&row.ID, &row.OrganizationID, &row.AutomationID, &row.AutomationName, &row.OwnerUserID, &row.Title, &row.TriggerID, &row.TriggerKind, &row.EventID, &row.ScheduledFor, &row.ResourceKey, &row.HostID, &row.V2WorkspaceID, &row.CloudWorkspaceID, &row.SessionKind, &row.ChatSessionID, &row.TerminalSessionID, &row.Status, &row.Error, &row.ErrorCode, &row.DispatchedAt, &row.CreatedAt, &row.UpdatedAt)
	return &row, err
}

func automationRunWire(row *automationRunRow) map[string]any {
	return map[string]any{
		"cursorAt":          isoTime(row.CreatedAt).Format(time.RFC3339Nano),
		"eventId":           nullSQLString(row.EventID),
		"id":                row.ID,
		"automationId":      row.AutomationID,
		"automationName":    row.AutomationName,
		"ownerUserId":       row.OwnerUserID,
		"title":             row.Title,
		"status":            row.Status,
		"error":             nullSQLString(row.Error),
		"errorCode":         nullSQLString(row.ErrorCode),
		"createdAt":         isoTime(row.CreatedAt),
		"scheduledFor":      nullSQLTime(row.ScheduledFor),
		"dispatchedAt":      nullSQLTime(row.DispatchedAt),
		"hostId":            nullSQLString(row.HostID),
		"triggerKind":       nullSQLString(row.TriggerKind),
		"v2WorkspaceId":     nullSQLString(row.V2WorkspaceID),
		"cloudWorkspaceId":  nullSQLString(row.CloudWorkspaceID),
		"sessionKind":       nullSQLString(row.SessionKind),
		"chatSessionId":     nullSQLString(row.ChatSessionID),
		"terminalSessionId": nullSQLString(row.TerminalSessionID),
	}
}

func automationRunUnsuccessful(status string) bool {
	return status == "dispatch_failed" || status == "skipped_offline"
}

func automationRunCursorTime(value string) (int64, error) {
	if parsed, err := time.Parse(time.RFC3339Nano, value); err == nil {
		return parsed.UnixMilli(), nil
	}
	var millis int64
	if _, err := fmt.Sscanf(value, "%d", &millis); err == nil && millis > 0 {
		return millis, nil
	}
	return 0, newTRPCError("BAD_REQUEST", "cursor.createdAt is invalid", 400)
}

func automationRunsSelectAPI(s *Server, ctx context.Context, organizationID, userID string, automationID string, statusFilter, scope string, cursor *struct {
	CreatedAt string `json:"createdAt"`
	ID        string `json:"id"`
}, limit int) ([]*automationRunRow, error) {
	query := automationRunSelect + ` WHERE r.organization_id=?`
	args := []any{organizationID}
	if automationID != "" {
		query += ` AND r.automation_id=?`
		args = append(args, automationID)
	} else {
		query += ` AND a.archived_at IS NULL`
	}
	switch statusFilter {
	case "failed":
		query += ` AND r.status='dispatch_failed'`
	case "missed":
		query += ` AND r.status='skipped_offline'`
	}
	if scope == "mine" {
		query += ` AND a.owner_user_id=?`
		args = append(args, userID)
	}
	if cursor != nil {
		if !validUUID(cursor.ID) {
			return nil, newTRPCError("BAD_REQUEST", "cursor.id must be a UUID", 400)
		}
		createdAt, err := automationRunCursorTime(cursor.CreatedAt)
		if err != nil {
			return nil, err
		}
		query += ` AND (r.created_at<? OR (r.created_at=? AND r.id<?))`
		args = append(args, createdAt, createdAt, cursor.ID)
	}
	query += ` ORDER BY r.created_at DESC,r.id DESC LIMIT ?`
	args = append(args, limit)
	rows, err := s.auth.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	out := []*automationRunRow{}
	for rows.Next() {
		row, scanErr := scanAutomationRun(rows)
		if scanErr != nil {
			rows.Close()
			return nil, scanErr
		}
		out = append(out, row)
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	return out, rows.Err()
}

func automationPositiveLimit(input map[string]any, field string, defaultValue, max int) (int, error) {
	value, err := inputNonNegativeInt(input, field, defaultValue, max)
	if err != nil {
		return 0, err
	}
	if value < 1 {
		return 0, newTRPCError("BAD_REQUEST", field+" is invalid", 400)
	}
	return value, nil
}

func automationListRunsAPI(s *Server, ctx context.Context, user *User, organizationID string, input map[string]any) (any, error) {
	if err := s.automationOrganization(ctx, user.ID, organizationID); err != nil {
		return nil, err
	}
	automationID, err := requireUUIDString(input, "automationId")
	if err != nil {
		return nil, err
	}
	if _, err := s.automationForOwner(ctx, user.ID, organizationID, automationID); err != nil {
		return nil, err
	}
	limit, err := automationPositiveLimit(input, "limit", 20, 100)
	if err != nil {
		return nil, err
	}
	rows, err := automationRunsSelectAPI(s, ctx, organizationID, user.ID, automationID, "all", "all", nil, limit)
	if err != nil {
		return nil, err
	}
	out := make([]map[string]any, 0, len(rows))
	for _, row := range rows {
		wire := automationRunWire(row)
		// cursorAt is only pagination plumbing. automation.listRuns keeps
		// eventId (upstream does), but never exposes the cursor column.
		delete(wire, "cursorAt")
		out = append(out, wire)
	}
	return out, nil
}

func automationListOrgRunsAPI(s *Server, ctx context.Context, user *User, organizationID string, input map[string]any) (any, error) {
	if err := s.automationOrganization(ctx, user.ID, organizationID); err != nil {
		return nil, err
	}
	limit, err := automationPositiveLimit(input, "limit", 50, 100)
	if err != nil {
		return nil, err
	}
	automationID := ""
	if raw, exists := input["automationId"]; exists && raw != nil {
		value, ok := raw.(string)
		if !ok || !validUUID(value) {
			return nil, newTRPCError("BAD_REQUEST", "automationId must be a UUID", 400)
		}
		automationID = value
	}
	status := "all"
	if raw, exists := input["status"]; exists && raw != nil {
		value, ok := raw.(string)
		if !ok || (value != "all" && value != "failed" && value != "missed") {
			return nil, newTRPCError("BAD_REQUEST", "status is invalid", 400)
		}
		status = value
	}
	scope := "all"
	if raw, exists := input["scope"]; exists && raw != nil {
		value, ok := raw.(string)
		if !ok || (value != "all" && value != "mine") {
			return nil, newTRPCError("BAD_REQUEST", "scope is invalid", 400)
		}
		scope = value
	}
	var cursor *struct {
		CreatedAt string `json:"createdAt"`
		ID        string `json:"id"`
	}
	if raw, exists := input["cursor"]; exists && raw != nil {
		object, ok := raw.(map[string]any)
		if !ok {
			return nil, newTRPCError("BAD_REQUEST", "cursor is invalid", 400)
		}
		createdAt, _ := object["createdAt"].(string)
		id, _ := object["id"].(string)
		cursor = &struct {
			CreatedAt string `json:"createdAt"`
			ID        string `json:"id"`
		}{CreatedAt: createdAt, ID: id}
	}
	rows, err := automationRunsSelectAPI(s, ctx, organizationID, user.ID, automationID, status, scope, cursor, limit+1)
	if err != nil {
		return nil, err
	}
	hasMore := len(rows) > limit
	if hasMore {
		rows = rows[:limit]
	}
	runWires := make([]map[string]any, 0, len(rows))
	for _, row := range rows {
		wire := automationRunWire(row)
		wire["hasPayload"] = row.EventID.Valid
		wire["canRetry"] = row.OwnerUserID == user.ID && automationRunUnsuccessful(row.Status) && row.ScheduledFor.Valid
		// In the org feed eventId is represented by hasPayload; the payload
		// itself is fetched through runPayload. cursorAt likewise leaves only
		// through nextCursor.
		delete(wire, "eventId")
		delete(wire, "cursorAt")
		runWires = append(runWires, wire)
	}
	var nextCursor any
	if hasMore && len(rows) > 0 {
		last := rows[len(rows)-1]
		nextCursor = map[string]any{"createdAt": isoTime(last.CreatedAt).Format(time.RFC3339Nano), "id": last.ID}
	} else {
		nextCursor = nil
	}
	return map[string]any{"runs": runWires, "nextCursor": nextCursor}, nil
}

func automationLatestRunsAPI(s *Server, ctx context.Context, user *User, organizationID string) (any, error) {
	if err := s.automationOrganization(ctx, user.ID, organizationID); err != nil {
		return nil, err
	}
	rows, err := s.auth.db.QueryContext(ctx, automationRunSelect+` WHERE r.organization_id=? AND r.id IN (
		SELECT r2.id FROM automation_runs r2 WHERE r2.organization_id=? AND r2.automation_id=r.automation_id ORDER BY r2.created_at DESC,r2.id DESC LIMIT 1
	) ORDER BY r.automation_id`, organizationID, organizationID)
	if err != nil {
		return nil, err
	}
	latest := []*automationRunRow{}
	for rows.Next() {
		row, scanErr := scanAutomationRun(rows)
		if scanErr != nil {
			rows.Close()
			return nil, scanErr
		}
		latest = append(latest, row)
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := make([]map[string]any, 0, len(latest))
	for _, row := range latest {
		out = append(out, map[string]any{
			"automationId":      row.AutomationID,
			"status":            row.Status,
			"createdAt":         isoTime(row.CreatedAt),
			"v2WorkspaceId":     nullSQLString(row.V2WorkspaceID),
			"cloudWorkspaceId":  nullSQLString(row.CloudWorkspaceID),
			"sessionKind":       nullSQLString(row.SessionKind),
			"chatSessionId":     nullSQLString(row.ChatSessionID),
			"terminalSessionId": nullSQLString(row.TerminalSessionID),
			"ownerUserId":       row.OwnerUserID,
		})
	}
	return out, nil
}

func automationOrgRunStatsAPI(s *Server, ctx context.Context, user *User, organizationID string) (any, error) {
	if err := s.automationOrganization(ctx, user.ID, organizationID); err != nil {
		return nil, err
	}
	const bucketSeconds = int64(6 * 60 * 60)
	const bucketCount = 28
	baseBucket := time.Now().Unix()/bucketSeconds - (bucketCount - 1)
	since := baseBucket * bucketSeconds * 1000
	rows, err := s.auth.db.QueryContext(ctx, `SELECT r.created_at,r.status FROM automation_runs r JOIN automations a ON a.id=r.automation_id WHERE r.organization_id=? AND r.created_at>=? AND a.archived_at IS NULL`, organizationID, since)
	if err != nil {
		return nil, err
	}
	type statRow struct {
		created int64
		status  string
	}
	stats := []statRow{}
	for rows.Next() {
		var row statRow
		if scanErr := rows.Scan(&row.created, &row.status); scanErr != nil {
			rows.Close()
			return nil, scanErr
		}
		stats = append(stats, row)
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	succeeded, failed, missed := 0, 0, 0
	buckets := make([]int, bucketCount)
	for _, row := range stats {
		switch row.status {
		case "dispatched":
			succeeded++
		case "dispatch_failed":
			failed++
		case "skipped_offline":
			missed++
		}
		index := int((row.created/1000)/bucketSeconds - baseBucket)
		if index >= 0 && index < bucketCount {
			buckets[index]++
		}
	}
	return map[string]any{"succeeded": succeeded, "failed": failed, "missed": missed, "buckets": buckets}, nil
}

func automationRunPayloadAPI(s *Server, ctx context.Context, user *User, organizationID string, input map[string]any) (any, error) {
	if err := s.automationOrganization(ctx, user.ID, organizationID); err != nil {
		return nil, err
	}
	runID, err := requireUUIDString(input, "runId")
	if err != nil {
		return nil, err
	}
	var payloadRaw, provider string
	var received sql.NullInt64
	err = s.auth.db.QueryRowContext(ctx, `SELECT e.payload,e.provider,e.received_at FROM automation_runs r JOIN automation_events e ON e.id=r.event_id WHERE r.organization_id=? AND r.id=?`, organizationID, runID).Scan(&payloadRaw, &provider, &received)
	if errors.Is(err, sql.ErrNoRows) {
		return map[string]any{"payload": nil, "provider": nil, "receivedAt": nil}, nil
	}
	if err != nil {
		return nil, err
	}
	return map[string]any{"payload": automationJSONValue(payloadRaw), "provider": provider, "receivedAt": nullSQLTime(received)}, nil
}

func automationRunByID(ctx context.Context, db *sql.DB, id string) (*automationRunRow, error) {
	row, err := scanAutomationRun(db.QueryRowContext(ctx, automationRunSelect+` WHERE r.id=?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return row, err
}

func automationEncodeJSON(value any) string {
	encoded, _ := json.Marshal(value)
	return string(encoded)
}

func automationStringsJoin(values []string) string { return strings.Join(values, ",") }
