package control

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
)

const automationCloudHostID = "cloud"

type automationRow struct {
	ID                   string
	OrganizationID       string
	OwnerUserID          string
	Name                 string
	Agent                string
	Prompt               string
	TargetHostID         sql.NullString
	V2ProjectID          sql.NullString
	V2WorkspaceID        sql.NullString
	CloudWorkspaceID     sql.NullString
	EnvironmentID        sql.NullString
	MachineSize          sql.NullString
	ContinueAgentSession bool
	ReuseWorkspace       bool
	Tags                 []string
	Group                sql.NullString
	Enabled              bool
	ArchivedAt           sql.NullInt64
	CreatedAt            int64
	UpdatedAt            int64
}

const automationColumns = `id,organization_id,owner_user_id,name,agent,prompt,target_host_id,v2_project_id,v2_workspace_id,cloud_workspace_id,environment_id,machine_size,continue_agent_session,reuse_workspace,tags,group_name,enabled,archived_at,created_at,updated_at`

func scanAutomationRow(scanner interface{ Scan(...any) error }) (*automationRow, error) {
	var row automationRow
	var tagsRaw string
	var continueSession, reuseWorkspace, enabled int
	err := scanner.Scan(
		&row.ID, &row.OrganizationID, &row.OwnerUserID, &row.Name, &row.Agent, &row.Prompt,
		&row.TargetHostID, &row.V2ProjectID, &row.V2WorkspaceID, &row.CloudWorkspaceID, &row.EnvironmentID,
		&row.MachineSize, &continueSession, &reuseWorkspace, &tagsRaw, &row.Group, &enabled, &row.ArchivedAt,
		&row.CreatedAt, &row.UpdatedAt,
	)
	if err != nil {
		return nil, err
	}
	row.ContinueAgentSession = continueSession != 0
	row.ReuseWorkspace = reuseWorkspace != 0
	row.Enabled = enabled != 0
	if err := json.Unmarshal([]byte(tagsRaw), &row.Tags); err != nil || row.Tags == nil {
		row.Tags = []string{}
	}
	return &row, nil
}

func nullSQLString(v sql.NullString) any {
	if !v.Valid {
		return nil
	}
	return v.String
}

func nullSQLTime(v sql.NullInt64) any {
	if !v.Valid {
		return nil
	}
	return isoTime(v.Int64)
}

func automationBaseWire(row *automationRow) map[string]any {
	return map[string]any{
		"id":                   row.ID,
		"organizationId":       row.OrganizationID,
		"ownerUserId":          row.OwnerUserID,
		"name":                 row.Name,
		"agent":                row.Agent,
		"targetHostId":         nullSQLString(row.TargetHostID),
		"v2ProjectId":          nullSQLString(row.V2ProjectID),
		"v2WorkspaceId":        nullSQLString(row.V2WorkspaceID),
		"cloudWorkspaceId":     nullSQLString(row.CloudWorkspaceID),
		"environmentId":        nullSQLString(row.EnvironmentID),
		"machineSize":          nullSQLString(row.MachineSize),
		"continueAgentSession": row.ContinueAgentSession,
		"reuseWorkspace":       row.ReuseWorkspace,
		"tags":                 row.Tags,
		"group":                nullSQLString(row.Group),
		"enabled":              row.Enabled,
		"archivedAt":           nullSQLTime(row.ArchivedAt),
		"createdAt":            isoTime(row.CreatedAt),
		"updatedAt":            isoTime(row.UpdatedAt),
	}
}

type automationTriggerRow struct {
	ID             string
	AutomationID   string
	OrganizationID string
	Kind           string
	Config         map[string]any
	ConfigJSON     string
	ConnectionID   sql.NullString
	NextRunAt      sql.NullInt64
	SecretHash     sql.NullString
	SecretPrefix   sql.NullString
	SecretRotated  sql.NullInt64
	CreatedAt      int64
	UpdatedAt      int64
}

const automationTriggerColumns = `id,automation_id,organization_id,kind,config,connection_id,next_run_at,webhook_secret_hash,webhook_secret_prefix,secret_rotated_at,created_at,updated_at`

func scanAutomationTrigger(scanner interface{ Scan(...any) error }) (*automationTriggerRow, error) {
	var row automationTriggerRow
	var rawConfig string
	err := scanner.Scan(&row.ID, &row.AutomationID, &row.OrganizationID, &row.Kind, &rawConfig, &row.ConnectionID, &row.NextRunAt, &row.SecretHash, &row.SecretPrefix, &row.SecretRotated, &row.CreatedAt, &row.UpdatedAt)
	if err != nil {
		return nil, err
	}
	row.ConfigJSON = rawConfig
	row.Config = map[string]any{}
	if err := json.Unmarshal([]byte(rawConfig), &row.Config); err != nil {
		return nil, fmt.Errorf("decode automation trigger config: %w", err)
	}
	return &row, nil
}

func automationTriggerWire(row *automationTriggerRow) map[string]any {
	return map[string]any{
		"id":              row.ID,
		"kind":            row.Kind,
		"config":          row.Config,
		"connectionId":    nullSQLString(row.ConnectionID),
		"nextRunAt":       nullSQLTime(row.NextRunAt),
		"secretPrefix":    nullSQLString(row.SecretPrefix),
		"secretRotatedAt": nullSQLTime(row.SecretRotated),
	}
}

type automationScheduleSummary struct {
	RRule     sql.NullString
	DTStart   sql.NullInt64
	Timezone  sql.NullString
	NextRunAt sql.NullInt64
}

func summarizeAutomationSchedules(triggers []*automationTriggerRow) automationScheduleSummary {
	var best *automationTriggerRow
	for _, trigger := range triggers {
		if trigger.Kind != "schedule" {
			continue
		}
		if best == nil {
			best = trigger
			continue
		}
		if !best.NextRunAt.Valid && trigger.NextRunAt.Valid {
			best = trigger
			continue
		}
		if best.NextRunAt.Valid && trigger.NextRunAt.Valid && trigger.NextRunAt.Int64 < best.NextRunAt.Int64 {
			best = trigger
		}
	}
	if best == nil {
		return automationScheduleSummary{}
	}
	summary := automationScheduleSummary{NextRunAt: best.NextRunAt}
	if value, ok := best.Config["rrule"].(string); ok {
		summary.RRule = sql.NullString{String: value, Valid: true}
	}
	if value, ok := best.Config["timezone"].(string); ok {
		summary.Timezone = sql.NullString{String: value, Valid: true}
	}
	if value, ok := best.Config["dtstart"].(string); ok {
		if parsed, err := time.Parse(time.RFC3339, value); err == nil {
			summary.DTStart = sql.NullInt64{Int64: parsed.UnixMilli(), Valid: true}
		}
	}
	return summary
}

func automationApplyScheduleWire(out map[string]any, summary automationScheduleSummary, triggerCount int) {
	out["rrule"] = nullSQLString(summary.RRule)
	out["dtstart"] = nullSQLTime(summary.DTStart)
	out["timezone"] = nullSQLString(summary.Timezone)
	out["nextRunAt"] = nullSQLTime(summary.NextRunAt)
	if summary.RRule.Valid {
		out["scheduleText"] = automationDescribeSchedule(summary.RRule.String)
	} else {
		out["scheduleText"] = ""
	}
	out["triggerCount"] = triggerCount
}

func automationListWire(row *automationRow, triggers []*automationTriggerRow) map[string]any {
	out := automationBaseWire(row)
	automationApplyScheduleWire(out, summarizeAutomationSchedules(triggers), len(triggers))
	return out
}

// automationMutationWire is for create/update/setPrompt/setEnabled. Unlike
// list/get, those upstream mutations return the database row they wrote —
// including the prompt body — with only the five schedule summary fields
// overlaid. In particular mutation responses do not carry list/get's derived
// triggerCount, and an event-only trigger set reports scheduleText:null rather
// than the read APIs' empty-string convenience value.
func automationMutationWire(row *automationRow, triggers []*automationTriggerRow) map[string]any {
	out := automationBaseWire(row)
	out["prompt"] = row.Prompt
	summary := summarizeAutomationSchedules(triggers)
	out["rrule"] = nullSQLString(summary.RRule)
	out["dtstart"] = nullSQLTime(summary.DTStart)
	out["timezone"] = nullSQLString(summary.Timezone)
	out["nextRunAt"] = nullSQLTime(summary.NextRunAt)
	if summary.RRule.Valid {
		out["scheduleText"] = automationDescribeSchedule(summary.RRule.String)
	} else {
		out["scheduleText"] = nil
	}
	return out
}

func automationDetailWire(row *automationRow, triggers []*automationTriggerRow) map[string]any {
	out := automationBaseWire(row)
	automationApplyScheduleWire(out, summarizeAutomationSchedules(triggers), len(triggers))
	wireTriggers := make([]map[string]any, 0, len(triggers))
	for _, trigger := range triggers {
		wireTriggers = append(wireTriggers, automationTriggerWire(trigger))
	}
	out["triggers"] = wireTriggers
	return out
}

func (s *Server) automationOrganization(ctx context.Context, userID, organizationID string) error {
	if err := requireActiveOrganizationSelected(organizationID); err != nil {
		return err
	}
	member, err := s.auth.IsOrganizationMember(ctx, userID, organizationID)
	if err != nil {
		return err
	}
	if !member {
		return newTRPCError("FORBIDDEN", "Not a member of this organization", 403)
	}
	return nil
}

func scanOneAutomation(ctx context.Context, q interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}, organizationID, id string) (*automationRow, error) {
	row, err := scanAutomationRow(q.QueryRowContext(ctx, `SELECT `+automationColumns+` FROM automations WHERE organization_id=? AND id=?`, organizationID, id))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return row, err
}

func (s *Server) automationByID(ctx context.Context, organizationID, id string) (*automationRow, error) {
	return scanOneAutomation(ctx, s.auth.db, organizationID, id)
}

// getAutomationForUser implements the upstream mutation authorization rule:
// org members may read rows, but only the automation owner may mutate or run
// it. Returning NOT_FOUND for another owner's row avoids using mutation
// endpoints as an ownership oracle.
// automationReadNotFound mirrors the upstream wrong-active-organization
// signal for org-scoped reads. Joining through organization_members means the
// organization name can only be disclosed when the caller already belongs to
// that organization.
func (s *Server) automationReadNotFound(ctx context.Context, userID, automationID string) error {
	var organizationID, organizationName string
	err := s.auth.db.QueryRowContext(ctx, `SELECT o.id,o.name FROM automations a
		JOIN organization_members m ON m.organization_id=a.organization_id AND m.user_id=?
		JOIN organizations o ON o.id=a.organization_id
		WHERE a.id=? LIMIT 1`, userID, automationID).Scan(&organizationID, &organizationName)
	if errors.Is(err, sql.ErrNoRows) {
		return newTRPCError("NOT_FOUND", "Automation not found", 404)
	}
	if err != nil {
		return err
	}
	return newTRPCErrorWithData("FORBIDDEN", "This automation belongs to "+organizationName+". Switch to that organization to open it.", 403, map[string]any{
		"i18nKey":    "serverError.automation.automationInAnotherOrganization",
		"i18nParams": map[string]any{"organizationName": organizationName, "organizationId": organizationID},
	})
}

func (s *Server) automationForOwner(ctx context.Context, userID, organizationID, id string) (*automationRow, error) {
	row, err := s.automationByID(ctx, organizationID, id)
	if err != nil {
		return nil, err
	}
	if row == nil || row.OwnerUserID != userID {
		return nil, newTRPCError("NOT_FOUND", "Automation not found", 404)
	}
	return row, nil
}

func (s *Server) automationTriggers(ctx context.Context, automationID string) ([]*automationTriggerRow, error) {
	rows, err := s.auth.db.QueryContext(ctx, `SELECT `+automationTriggerColumns+` FROM automation_triggers WHERE automation_id=? ORDER BY created_at,id`, automationID)
	if err != nil {
		return nil, err
	}
	out := []*automationTriggerRow{}
	for rows.Next() {
		row, scanErr := scanAutomationTrigger(rows)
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

func (s *Server) automationTriggersMany(ctx context.Context, automationIDs []string) (map[string][]*automationTriggerRow, error) {
	out := map[string][]*automationTriggerRow{}
	for _, id := range automationIDs {
		triggers, err := s.automationTriggers(ctx, id)
		if err != nil {
			return nil, err
		}
		out[id] = triggers
	}
	return out, nil
}

func automationRequiredUUID(input map[string]any, field string) (string, error) {
	return requireUUIDString(input, field)
}

func automationBoolInput(input map[string]any, field string, defaultValue bool) (bool, error) {
	raw, exists := input[field]
	if !exists || raw == nil {
		return defaultValue, nil
	}
	value, ok := raw.(bool)
	if !ok {
		return false, newTRPCError("BAD_REQUEST", field+" must be a boolean", 400)
	}
	return value, nil
}

func automationRequiredBoolInput(input map[string]any, field string) (bool, error) {
	raw, exists := input[field]
	if !exists {
		return false, newTRPCError("BAD_REQUEST", field+" is required", 400)
	}
	value, ok := raw.(bool)
	if !ok {
		return false, newTRPCError("BAD_REQUEST", field+" must be a boolean", 400)
	}
	return value, nil
}

func automationNullableUUIDInput(input map[string]any, field string) (sql.NullString, bool, error) {
	raw, exists := input[field]
	if !exists {
		return sql.NullString{}, false, nil
	}
	if raw == nil {
		return sql.NullString{}, true, nil
	}
	value, ok := raw.(string)
	if !ok || !validUUID(value) {
		return sql.NullString{}, true, newTRPCError("BAD_REQUEST", field+" must be a UUID or null", 400)
	}
	return sql.NullString{String: strings.TrimSpace(value), Valid: true}, true, nil
}

func automationNullableStringInput(input map[string]any, field string, maxLen int) (sql.NullString, bool, error) {
	raw, exists := input[field]
	if !exists {
		return sql.NullString{}, false, nil
	}
	if raw == nil {
		return sql.NullString{}, true, nil
	}
	value, ok := raw.(string)
	if !ok {
		return sql.NullString{}, true, newTRPCError("BAD_REQUEST", field+" must be a string or null", 400)
	}
	value = strings.TrimSpace(value)
	if value == "" || len(value) > maxLen {
		return sql.NullString{}, true, newTRPCError("BAD_REQUEST", field+" is invalid", 400)
	}
	return sql.NullString{String: value, Valid: true}, true, nil
}

func automationStringField(input map[string]any, field string, required bool, maxLen int) (string, error) {
	raw, exists := input[field]
	if !exists || raw == nil {
		if required {
			return "", newTRPCError("BAD_REQUEST", field+" is required", 400)
		}
		return "", nil
	}
	value, ok := raw.(string)
	if !ok {
		return "", newTRPCError("BAD_REQUEST", field+" must be a string", 400)
	}
	// z.string().min(1) does not trim: whitespace is technically a valid
	// one-character name/agent string upstream. Prompt has no min at all and
	// uses automationRequiredStringAllowEmpty instead.
	if len(value) > maxLen || (required && value == "") {
		return "", newTRPCError("BAD_REQUEST", field+" is invalid", 400)
	}
	return value, nil
}

func automationRequiredStringAllowEmpty(input map[string]any, field string, maxLen int) (string, error) {
	raw, exists := input[field]
	if !exists || raw == nil {
		return "", newTRPCError("BAD_REQUEST", field+" is required", 400)
	}
	value, ok := raw.(string)
	if !ok || len(value) > maxLen {
		return "", newTRPCError("BAD_REQUEST", field+" is invalid", 400)
	}
	return value, nil
}

func normalizeAutomationTagsInput(raw any) ([]string, error) {
	if raw == nil {
		return []string{}, nil
	}
	items, ok := raw.([]any)
	if !ok {
		return nil, newTRPCError("BAD_REQUEST", "tags must be an array", 400)
	}
	unique := map[string]bool{}
	out := []string{}
	for _, item := range items {
		value, ok := item.(string)
		if !ok {
			return nil, newTRPCError("BAD_REQUEST", "tags must contain only strings", 400)
		}
		for _, r := range value {
			if r < 0x20 || r == 0x7f {
				return nil, newTRPCError("BAD_REQUEST", "Tag must not contain control characters", 400)
			}
		}
		normalized := strings.ToLower(strings.TrimSpace(value))
		if normalized == "" || len(normalized) > 64 {
			return nil, newTRPCError("BAD_REQUEST", "Tag must be 1-64 characters after trimming", 400)
		}
		if !unique[normalized] {
			unique[normalized] = true
			out = append(out, normalized)
		}
	}
	if len(out) > 32 {
		return nil, newTRPCError("BAD_REQUEST", "A workspace can have at most 32 tags", 400)
	}
	// Keep insertion order deterministic but match the upstream stored ordering.
	for i := 0; i < len(out); i++ {
		for j := i + 1; j < len(out); j++ {
			if out[j] < out[i] {
				out[i], out[j] = out[j], out[i]
			}
		}
	}
	return out, nil
}

func encodeAutomationTags(tags []string) string {
	if tags == nil {
		tags = []string{}
	}
	encoded, _ := json.Marshal(tags)
	return string(encoded)
}

func normalizeAutomationGroupValue(raw any) (sql.NullString, error) {
	if raw == nil {
		return sql.NullString{}, nil
	}
	value, ok := raw.(string)
	if !ok {
		return sql.NullString{}, newTRPCError("BAD_REQUEST", "group must be a string or null", 400)
	}
	normalized := strings.Join(strings.Fields(value), " ")
	if normalized == "" {
		return sql.NullString{}, nil
	}
	if len(normalized) > 64 {
		return sql.NullString{}, newTRPCError("BAD_REQUEST", "group is too long", 400)
	}
	return sql.NullString{String: normalized, Valid: true}, nil
}

func (s *Server) resolveAutomationGroup(ctx context.Context, organizationID string, group sql.NullString) (sql.NullString, error) {
	if !group.Valid {
		return group, nil
	}
	var existing string
	err := s.auth.db.QueryRowContext(ctx, `SELECT group_name FROM automations WHERE organization_id=? AND group_name IS NOT NULL AND lower(group_name)=lower(?) LIMIT 1`, organizationID, group.String).Scan(&existing)
	if errors.Is(err, sql.ErrNoRows) {
		return group, nil
	}
	if err != nil {
		return sql.NullString{}, err
	}
	return sql.NullString{String: existing, Valid: true}, nil
}

func validAutomationMachineSize(value string) bool {
	switch value {
	case "small", "medium", "large", "xlarge", "2xlarge":
		return true
	default:
		return false
	}
}

func validAutomationAgent(value string) bool {
	return value != "" && len(value) <= 200
}

func parseAutomationDateInput(raw any, field string) (time.Time, error) {
	switch value := raw.(type) {
	case string:
		parsed, err := time.Parse(time.RFC3339, strings.TrimSpace(value))
		if err != nil {
			return time.Time{}, newTRPCError("BAD_REQUEST", field+" must be an RFC3339 datetime", 400)
		}
		return parsed, nil
	case time.Time:
		return value, nil
	default:
		return time.Time{}, newTRPCError("BAD_REQUEST", field+" must be an RFC3339 datetime", 400)
	}
}

func automationTimeWire(ms int64) time.Time { return isoTime(ms) }

func newAutomationID() string { return uuid.NewString() }
