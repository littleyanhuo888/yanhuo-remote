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

type automationTargetInput struct {
	TargetHostID          sql.NullString
	TargetHostIDPresent   bool
	V2ProjectID           sql.NullString
	V2ProjectIDPresent    bool
	V2WorkspaceID         sql.NullString
	V2WorkspaceIDPresent  bool
	CloudWorkspaceID      sql.NullString
	CloudWorkspacePresent bool
	EnvironmentID         sql.NullString
	EnvironmentIDPresent  bool
	ContinueAgentSession  bool
	ContinuePresent       bool
	ReuseWorkspace        bool
	ReusePresent          bool
}

type automationTarget struct {
	TargetHostID         sql.NullString
	V2ProjectID          sql.NullString
	V2WorkspaceID        sql.NullString
	CloudWorkspaceID     sql.NullString
	EnvironmentID        sql.NullString
	ContinueAgentSession bool
	ReuseWorkspace       bool
}

func automationTargetFromRow(row *automationRow) automationTarget {
	return automationTarget{
		TargetHostID:         row.TargetHostID,
		V2ProjectID:          row.V2ProjectID,
		V2WorkspaceID:        row.V2WorkspaceID,
		CloudWorkspaceID:     row.CloudWorkspaceID,
		EnvironmentID:        row.EnvironmentID,
		ContinueAgentSession: row.ContinueAgentSession,
		ReuseWorkspace:       row.ReuseWorkspace,
	}
}

func parseAutomationTargetInput(input map[string]any) (automationTargetInput, error) {
	var out automationTargetInput
	var err error
	if raw, exists := input["targetHostId"]; exists {
		out.TargetHostIDPresent = true
		if raw == nil {
			out.TargetHostID = sql.NullString{}
		} else {
			value, ok := raw.(string)
			if !ok || strings.TrimSpace(value) == "" || len(value) > 256 {
				return out, newTRPCError("BAD_REQUEST", "targetHostId is invalid", 400)
			}
			out.TargetHostID = sql.NullString{String: strings.TrimSpace(value), Valid: true}
		}
	}
	if out.V2ProjectID, out.V2ProjectIDPresent, err = automationNullableUUIDInput(input, "v2ProjectId"); err != nil {
		return out, err
	}
	if out.V2WorkspaceID, out.V2WorkspaceIDPresent, err = automationNullableUUIDInput(input, "v2WorkspaceId"); err != nil {
		return out, err
	}
	if out.CloudWorkspaceID, out.CloudWorkspacePresent, err = automationNullableUUIDInput(input, "cloudWorkspaceId"); err != nil {
		return out, err
	}
	if out.EnvironmentID, out.EnvironmentIDPresent, err = automationNullableUUIDInput(input, "environmentId"); err != nil {
		return out, err
	}
	if _, exists := input["continueAgentSession"]; exists {
		out.ContinuePresent = true
		if out.ContinueAgentSession, err = automationBoolInput(input, "continueAgentSession", false); err != nil {
			return out, err
		}
	}
	if _, exists := input["reuseWorkspace"]; exists {
		out.ReusePresent = true
		if out.ReuseWorkspace, err = automationBoolInput(input, "reuseWorkspace", false); err != nil {
			return out, err
		}
	}
	return out, nil
}

func nullStringEqual(a, b sql.NullString) bool {
	return a.Valid == b.Valid && (!a.Valid || a.String == b.String)
}

func inputHasConcreteValue(value sql.NullString, present bool) bool {
	return present && value.Valid
}

func resolveAutomationTarget(existing automationTarget, input automationTargetInput) (automationTarget, error) {
	nextHost := existing.TargetHostID
	if input.TargetHostIDPresent {
		nextHost = input.TargetHostID
	} else if input.V2WorkspaceID.Valid {
		// A pinned host workspace without its denormalized host cannot be
		// resolved by this self-hosted control plane: host workspaces are
		// authoritative on their host rather than in a cloud v2Workspaces table.
		nextHost = sql.NullString{}
	}
	hostChanged := input.TargetHostIDPresent && !nullStringEqual(input.TargetHostID, existing.TargetHostID)

	if nextHost.Valid && nextHost.String == automationCloudHostID {
		if inputHasConcreteValue(input.V2ProjectID, input.V2ProjectIDPresent) {
			return automationTarget{}, newTRPCError("BAD_REQUEST", "v2ProjectId does not apply to a cloud automation", 400)
		}
		if inputHasConcreteValue(input.V2WorkspaceID, input.V2WorkspaceIDPresent) {
			return automationTarget{}, newTRPCError("BAD_REQUEST", "v2WorkspaceId does not apply to a cloud automation", 400)
		}
		cloudWorkspace := existing.CloudWorkspaceID
		if input.CloudWorkspacePresent {
			cloudWorkspace = input.CloudWorkspaceID
		} else if hostChanged {
			cloudWorkspace = sql.NullString{}
		}
		environment := existing.EnvironmentID
		if hostChanged {
			environment = sql.NullString{}
		}
		if input.EnvironmentIDPresent {
			environment = input.EnvironmentID
		}
		if !cloudWorkspace.Valid && !environment.Valid {
			return automationTarget{}, newTRPCError("BAD_REQUEST", "A cloud automation needs an environment or a cloud workspace", 400)
		}
		return automationTarget{
			TargetHostID:     sql.NullString{String: automationCloudHostID, Valid: true},
			CloudWorkspaceID: cloudWorkspace,
			EnvironmentID:    environment,
		}, nil
	}

	if inputHasConcreteValue(input.CloudWorkspaceID, input.CloudWorkspacePresent) {
		return automationTarget{}, newTRPCError("BAD_REQUEST", "cloudWorkspaceId needs targetHostId \"cloud\"", 400)
	}
	if inputHasConcreteValue(input.EnvironmentID, input.EnvironmentIDPresent) {
		return automationTarget{}, newTRPCError("BAD_REQUEST", "environmentId needs targetHostId \"cloud\"", 400)
	}

	targetHost := existing.TargetHostID
	if input.TargetHostIDPresent {
		targetHost = input.TargetHostID
	}
	project := existing.V2ProjectID
	if input.V2ProjectIDPresent {
		project = input.V2ProjectID
	}
	workspace := existing.V2WorkspaceID
	if input.V2WorkspaceIDPresent {
		workspace = input.V2WorkspaceID
	}
	projectChanged := input.V2ProjectIDPresent && !nullStringEqual(input.V2ProjectID, existing.V2ProjectID)
	if input.V2WorkspaceID.Valid && input.TargetHostID.Valid {
		// Denormalized pin shape: when a client names both the workspace and
		// its host but omits v2ProjectId, upstream treats the pin as a session
		// workspace rather than silently retaining the previous project.
		if input.V2ProjectIDPresent {
			project = input.V2ProjectID
		} else {
			project = sql.NullString{}
		}
	}
	if !input.V2WorkspaceIDPresent && (hostChanged || projectChanged) {
		workspace = sql.NullString{}
	}
	if workspace.Valid && (!targetHost.Valid || targetHost.String == "") {
		return automationTarget{}, newTRPCError("BAD_REQUEST", "targetHostId is required with v2WorkspaceId on this server", 400)
	}

	pinned := workspace.Valid
	newPin := input.V2WorkspaceIDPresent && workspace.Valid && !nullStringEqual(workspace, existing.V2WorkspaceID)
	reuse := existing.ReuseWorkspace
	if input.ReusePresent {
		reuse = input.ReuseWorkspace
	} else if newPin {
		reuse = false
	}
	continueSession := existing.ContinueAgentSession
	if input.ContinuePresent {
		continueSession = input.ContinueAgentSession
	}
	if input.ContinuePresent && input.ContinueAgentSession && !pinned && !input.ReusePresent {
		reuse = true
	}
	if !pinned && !reuse {
		continueSession = false
	}
	return automationTarget{
		TargetHostID:         targetHost,
		V2ProjectID:          project,
		V2WorkspaceID:        workspace,
		CloudWorkspaceID:     sql.NullString{},
		EnvironmentID:        sql.NullString{},
		ContinueAgentSession: continueSession,
		ReuseWorkspace:       reuse,
	}, nil
}

func (s *Server) verifyAutomationHostAccess(ctx context.Context, userID, organizationID, hostID string) error {
	var count int
	if err := s.auth.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM hosts WHERE organization_id=? AND machine_id=?`, organizationID, hostID).Scan(&count); err != nil {
		return err
	}
	if count == 0 {
		return newTRPCError("NOT_FOUND", fmt.Sprintf("Host %s is not registered in this organization", hostID), 404)
	}
	allowed, err := s.auth.UserHasHost(ctx, userID, organizationID, hostID)
	if err != nil {
		return err
	}
	if !allowed {
		return newTRPCError("FORBIDDEN", "You don't have access to this host", 403)
	}
	return nil
}

func validateAutomationMachineSizeInput(input map[string]any) (sql.NullString, bool, error) {
	raw, exists := input["machineSize"]
	if !exists {
		return sql.NullString{}, false, nil
	}
	if raw == nil {
		return sql.NullString{}, true, nil
	}
	value, ok := raw.(string)
	if !ok || !validAutomationMachineSize(value) {
		return sql.NullString{}, true, newTRPCError("BAD_REQUEST", "machineSize is invalid", 400)
	}
	return sql.NullString{String: value, Valid: true}, true, nil
}

func automationLegacySchedule(input map[string]any) (rrule string, dtstart time.Time, timezone string, present bool, err error) {
	rawRule, hasRule := input["rrule"]
	if !hasRule || rawRule == nil {
		return "", time.Time{}, "", false, nil
	}
	rrule, ok := rawRule.(string)
	if !ok || strings.TrimSpace(rrule) == "" || len(rrule) > 500 {
		return "", time.Time{}, "", true, newTRPCError("BAD_REQUEST", "rrule is invalid", 400)
	}
	if _, parseErr := parseAutomationRRule(rrule); parseErr != nil {
		return "", time.Time{}, "", true, newTRPCError("BAD_REQUEST", "Enter a valid recurrence rule.", 400)
	}
	dtstart = time.Now().UTC()
	if rawStart, exists := input["dtstart"]; exists && rawStart != nil {
		if dtstart, err = parseAutomationDateInput(rawStart, "dtstart"); err != nil {
			return "", time.Time{}, "", true, err
		}
	}
	timezone, _ = input["timezone"].(string)
	if strings.TrimSpace(timezone) == "" {
		return "", time.Time{}, "", true, newTRPCError("BAD_REQUEST", "A schedule needs a timezone", 400)
	}
	next, nextErr := automationNextOccurrenceAfter(rrule, dtstart, timezone, time.Now())
	if nextErr != nil || next == nil {
		return "", time.Time{}, "", true, newTRPCError("BAD_REQUEST", "Enter a valid recurrence rule.", 400)
	}
	return rrule, dtstart, timezone, true, nil
}

func recordAutomationPromptVersion(ctx context.Context, tx *sql.Tx, automationID, organizationID, authorUserID, prompt string) error {
	_, err := recordAutomationPromptVersionDetailed(ctx, tx, automationID, organizationID, authorUserID, prompt, "human", "")
	return err
}

func automationInsertSQLValues(row *automationRow) []any {
	return []any{
		row.ID, row.OrganizationID, row.OwnerUserID, row.Name, row.Agent, row.Prompt,
		row.TargetHostID, row.V2ProjectID, row.V2WorkspaceID, row.CloudWorkspaceID, row.EnvironmentID, row.MachineSize,
		boolInt(row.ContinueAgentSession), boolInt(row.ReuseWorkspace), encodeAutomationTags(row.Tags), row.Group,
		boolInt(row.Enabled), nullableInt64Value(row.ArchivedAt), row.CreatedAt, row.UpdatedAt,
	}
}

func boolInt(value bool) int {
	if value {
		return 1
	}
	return 0
}

func automationCreateAPI(s *Server, ctx context.Context, user *User, organizationID string, input map[string]any) (any, error) {
	if err := s.automationOrganization(ctx, user.ID, organizationID); err != nil {
		return nil, err
	}
	name, err := automationStringField(input, "name", true, 200)
	if err != nil {
		return nil, err
	}
	prompt, err := automationRequiredStringAllowEmpty(input, "prompt", 100000)
	if err != nil {
		return nil, err
	}
	agent, err := automationStringField(input, "agent", true, 200)
	if err != nil {
		return nil, err
	}
	if !validAutomationAgent(agent) {
		return nil, newTRPCError("BAD_REQUEST", "agent is invalid", 400)
	}
	targetInput, err := parseAutomationTargetInput(input)
	if err != nil {
		return nil, err
	}
	target, err := resolveAutomationTarget(automationTarget{}, targetInput)
	if err != nil {
		return nil, err
	}
	if target.TargetHostID.Valid && target.TargetHostID.String != automationCloudHostID {
		if err := s.verifyAutomationHostAccess(ctx, user.ID, organizationID, target.TargetHostID.String); err != nil {
			return nil, err
		}
	}
	machineSize, machineSizePresent, err := validateAutomationMachineSizeInput(input)
	if err != nil {
		return nil, err
	}
	if !machineSizePresent {
		machineSize = sql.NullString{}
	}
	var tags []string
	if rawTags, exists := input["tags"]; exists {
		if tags, err = normalizeAutomationTagsInput(rawTags); err != nil {
			return nil, err
		}
	} else {
		tags = []string{"automation"}
	}
	var group sql.NullString
	if rawGroup, exists := input["group"]; exists {
		if group, err = normalizeAutomationGroupValue(rawGroup); err != nil {
			return nil, err
		}
		if group, err = s.resolveAutomationGroup(ctx, organizationID, group); err != nil {
			return nil, err
		}
	}
	triggersRaw, triggersPresent := input["triggers"]
	var drafts []automationDraftTrigger
	if triggersPresent {
		if drafts, err = normalizeAutomationTriggerSet(triggersRaw); err != nil {
			return nil, err
		}
		if _, hasRule := input["rrule"]; hasRule {
			return nil, newTRPCError("BAD_REQUEST", "Pass the schedule inside triggers as a schedule trigger, not as rrule beside them", 400)
		}
	} else {
		if _, hasRule := input["rrule"]; !hasRule {
			return nil, newTRPCError("BAD_REQUEST", "Provide either a trigger set or a schedule", 400)
		}
	}
	rrule, dtstart, timezone, legacySchedule, err := automationLegacySchedule(input)
	if err != nil {
		return nil, err
	}
	if target.TargetHostID.Valid && target.TargetHostID.String == automationCloudHostID && len(prompt) > 98000 {
		return nil, newTRPCError("BAD_REQUEST", "A cloud automation's instructions can be at most 98000 characters", 400)
	}

	now := nowMillis()
	row := &automationRow{
		ID: uuid.NewString(), OrganizationID: organizationID, OwnerUserID: user.ID,
		Name: name, Agent: agent, Prompt: prompt,
		TargetHostID: target.TargetHostID, V2ProjectID: target.V2ProjectID, V2WorkspaceID: target.V2WorkspaceID,
		CloudWorkspaceID: target.CloudWorkspaceID, EnvironmentID: target.EnvironmentID,
		MachineSize: machineSize, ContinueAgentSession: target.ContinueAgentSession, ReuseWorkspace: target.ReuseWorkspace,
		Tags: tags, Group: group, Enabled: true, CreatedAt: now, UpdatedAt: now,
	}
	tx, err := s.auth.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `INSERT INTO automations(`+automationColumns+`) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, automationInsertSQLValues(row)...); err != nil {
		return nil, err
	}
	if triggersPresent {
		if err := saveAutomationTriggerSet(ctx, tx, row.ID, organizationID, drafts); err != nil {
			return nil, err
		}
	} else if legacySchedule {
		next := automationNextRunAtForConfig(map[string]any{"kind": "schedule", "rrule": rrule, "dtstart": dtstart.UTC().Format(time.RFC3339), "timezone": timezone})
		if err := syncAutomationScheduleTrigger(ctx, tx, row.ID, organizationID, rrule, dtstart, timezone, next); err != nil {
			return nil, err
		}
	}
	if strings.TrimSpace(prompt) != "" {
		if err := recordAutomationPromptVersion(ctx, tx, row.ID, organizationID, user.ID, prompt); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	triggers, err := s.automationTriggers(ctx, row.ID)
	if err != nil {
		return nil, err
	}
	out := automationMutationWire(row, triggers)
	if triggersPresent && len(drafts) > 0 {
		foundSchedule := false
		for _, draft := range drafts {
			if draft.Config["kind"] == "schedule" {
				foundSchedule = true
				break
			}
		}
		if !foundSchedule {
			out["scheduleText"] = nil
		}
	} else if triggersPresent {
		out["scheduleText"] = nil
	}
	return out, nil
}

func automationUpdateAPI(s *Server, ctx context.Context, user *User, organizationID string, input map[string]any) (any, error) {
	if err := s.automationOrganization(ctx, user.ID, organizationID); err != nil {
		return nil, err
	}
	id, err := automationRequiredUUID(input, "id")
	if err != nil {
		return nil, err
	}
	existing, err := s.automationForOwner(ctx, user.ID, organizationID, id)
	if err != nil {
		return nil, err
	}
	name := existing.Name
	if raw, exists := input["name"]; exists {
		if name, err = automationStringField(map[string]any{"name": raw}, "name", true, 200); err != nil {
			return nil, err
		}
	}
	prompt := existing.Prompt
	promptChanged := false
	if raw, exists := input["prompt"]; exists {
		if prompt, err = automationRequiredStringAllowEmpty(map[string]any{"prompt": raw}, "prompt", 100000); err != nil {
			return nil, err
		}
		promptChanged = prompt != existing.Prompt
	}
	agent := existing.Agent
	if raw, exists := input["agent"]; exists {
		if agent, err = automationStringField(map[string]any{"agent": raw}, "agent", true, 200); err != nil {
			return nil, err
		}
		if !validAutomationAgent(agent) {
			return nil, newTRPCError("BAD_REQUEST", "agent is invalid", 400)
		}
	}
	targetInput, err := parseAutomationTargetInput(input)
	if err != nil {
		return nil, err
	}
	target, err := resolveAutomationTarget(automationTargetFromRow(existing), targetInput)
	if err != nil {
		return nil, err
	}
	if target.TargetHostID.Valid && target.TargetHostID.String != automationCloudHostID {
		if err := s.verifyAutomationHostAccess(ctx, user.ID, organizationID, target.TargetHostID.String); err != nil {
			return nil, err
		}
	}
	machineSize := existing.MachineSize
	if nextSize, present, parseErr := validateAutomationMachineSizeInput(input); parseErr != nil {
		return nil, parseErr
	} else if present {
		machineSize = nextSize
	}
	tags := existing.Tags
	if rawTags, exists := input["tags"]; exists {
		if tags, err = normalizeAutomationTagsInput(rawTags); err != nil {
			return nil, err
		}
	}
	group := existing.Group
	if rawGroup, exists := input["group"]; exists {
		if group, err = normalizeAutomationGroupValue(rawGroup); err != nil {
			return nil, err
		}
		if group, err = s.resolveAutomationGroup(ctx, organizationID, group); err != nil {
			return nil, err
		}
	}
	triggersRaw, triggersPresent := input["triggers"]
	var drafts []automationDraftTrigger
	if triggersPresent {
		if drafts, err = normalizeAutomationTriggerSet(triggersRaw); err != nil {
			return nil, err
		}
		if _, hasRule := input["rrule"]; hasRule {
			return nil, newTRPCError("BAD_REQUEST", "Pass the schedule inside triggers as a schedule trigger, not as rrule beside them", 400)
		}
	}
	existingTriggers, err := s.automationTriggers(ctx, existing.ID)
	if err != nil {
		return nil, err
	}
	existingSchedule := summarizeAutomationSchedules(existingTriggers)
	recurrenceChanged := false
	for _, field := range []string{"rrule", "dtstart", "timezone"} {
		if _, exists := input[field]; exists {
			recurrenceChanged = true
		}
	}
	nextRRule := ""
	if existingSchedule.RRule.Valid {
		nextRRule = existingSchedule.RRule.String
	}
	if raw, exists := input["rrule"]; exists {
		value, ok := raw.(string)
		if !ok || strings.TrimSpace(value) == "" || len(value) > 500 {
			return nil, newTRPCError("BAD_REQUEST", "rrule is invalid", 400)
		}
		if _, parseErr := parseAutomationRRule(value); parseErr != nil {
			return nil, newTRPCError("BAD_REQUEST", "Enter a valid recurrence rule.", 400)
		}
		nextRRule = value
	}
	nextDTStart := time.Time{}
	if existingSchedule.DTStart.Valid {
		nextDTStart = isoTime(existingSchedule.DTStart.Int64)
	}
	if raw, exists := input["dtstart"]; exists && raw != nil {
		if nextDTStart, err = parseAutomationDateInput(raw, "dtstart"); err != nil {
			return nil, err
		}
	}
	nextTimezone := ""
	if existingSchedule.Timezone.Valid {
		nextTimezone = existingSchedule.Timezone.String
	}
	if raw, exists := input["timezone"]; exists {
		value, ok := raw.(string)
		if !ok || strings.TrimSpace(value) == "" {
			return nil, newTRPCError("BAD_REQUEST", "timezone is invalid", 400)
		}
		nextTimezone = value
	}
	var recomputedNext sql.NullInt64
	canSyncLegacy := recurrenceChanged && nextRRule != "" && !nextDTStart.IsZero() && nextTimezone != ""
	if canSyncLegacy {
		next, nextErr := automationNextOccurrenceAfter(nextRRule, nextDTStart, nextTimezone, time.Now())
		if nextErr != nil || next == nil {
			return nil, newTRPCError("BAD_REQUEST", "Enter a valid recurrence rule.", 400)
		}
		recomputedNext = sql.NullInt64{Int64: next.UnixMilli(), Valid: true}
	}
	if target.TargetHostID.Valid && target.TargetHostID.String == automationCloudHostID && len(prompt) > 98000 {
		return nil, newTRPCError("BAD_REQUEST", "A cloud automation's instructions can be at most 98000 characters", 400)
	}

	now := nowMillis()
	tx, err := s.auth.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `UPDATE automations SET name=?,agent=?,prompt=?,target_host_id=?,v2_project_id=?,v2_workspace_id=?,cloud_workspace_id=?,environment_id=?,machine_size=?,continue_agent_session=?,reuse_workspace=?,tags=?,group_name=?,updated_at=? WHERE id=? AND organization_id=?`,
		name, agent, prompt, target.TargetHostID, target.V2ProjectID, target.V2WorkspaceID, target.CloudWorkspaceID, target.EnvironmentID, machineSize,
		boolInt(target.ContinueAgentSession), boolInt(target.ReuseWorkspace), encodeAutomationTags(tags), group, now, existing.ID, organizationID); err != nil {
		return nil, err
	}
	if promptChanged {
		if err := recordAutomationPromptVersion(ctx, tx, existing.ID, organizationID, user.ID, prompt); err != nil {
			return nil, err
		}
	}
	if triggersPresent {
		if err := saveAutomationTriggerSet(ctx, tx, existing.ID, organizationID, drafts); err != nil {
			return nil, err
		}
	} else if canSyncLegacy {
		if err := syncAutomationScheduleTrigger(ctx, tx, existing.ID, organizationID, nextRRule, nextDTStart, nextTimezone, recomputedNext); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	updated := *existing
	updated.Name, updated.Agent, updated.Prompt = name, agent, prompt
	updated.TargetHostID, updated.V2ProjectID, updated.V2WorkspaceID = target.TargetHostID, target.V2ProjectID, target.V2WorkspaceID
	updated.CloudWorkspaceID, updated.EnvironmentID, updated.MachineSize = target.CloudWorkspaceID, target.EnvironmentID, machineSize
	updated.ContinueAgentSession, updated.ReuseWorkspace, updated.Tags, updated.Group, updated.UpdatedAt = target.ContinueAgentSession, target.ReuseWorkspace, tags, group, now
	triggers, err := s.automationTriggers(ctx, existing.ID)
	if err != nil {
		return nil, err
	}
	out := automationMutationWire(&updated, triggers)
	if triggersPresent {
		hasSchedule := false
		for _, draft := range drafts {
			if draft.Config["kind"] == "schedule" {
				hasSchedule = true
				break
			}
		}
		if !hasSchedule {
			out["scheduleText"] = nil
		}
	}
	return out, nil
}

func automationListAPI(s *Server, ctx context.Context, user *User, organizationID string, input map[string]any) (any, error) {
	if err := s.automationOrganization(ctx, user.ID, organizationID); err != nil {
		return nil, err
	}
	archived := false
	nameFilter := ""
	if input != nil {
		if raw, exists := input["archived"]; exists && raw != nil {
			value, ok := raw.(bool)
			if !ok {
				return nil, newTRPCError("BAD_REQUEST", "archived must be a boolean", 400)
			}
			archived = value
		}
		if raw, exists := input["name"]; exists && raw != nil {
			value, ok := raw.(string)
			if !ok || strings.TrimSpace(value) == "" {
				return nil, newTRPCError("BAD_REQUEST", "name is invalid", 400)
			}
			nameFilter = strings.TrimSpace(value)
		}
	}
	query := `SELECT ` + automationColumns + ` FROM automations WHERE organization_id=?`
	args := []any{organizationID}
	if archived {
		query += ` AND archived_at IS NOT NULL`
	} else {
		query += ` AND archived_at IS NULL`
	}
	if nameFilter != "" {
		escaped := strings.ReplaceAll(strings.ReplaceAll(strings.ReplaceAll(nameFilter, `\`, `\\`), `%`, `\%`), `_`, `\_`)
		query += ` AND lower(name) LIKE lower(?) ESCAPE '\'`
		args = append(args, "%"+escaped+"%")
	}
	query += ` ORDER BY created_at DESC,id DESC`
	rows, err := s.auth.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	automations := []*automationRow{}
	for rows.Next() {
		row, scanErr := scanAutomationRow(rows)
		if scanErr != nil {
			rows.Close()
			return nil, scanErr
		}
		automations = append(automations, row)
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	// Close rows before per-automation queries; the control database is pinned
	// to one SQLite connection and nested queries would otherwise deadlock.
	out := make([]map[string]any, 0, len(automations))
	for _, row := range automations {
		triggers, err := s.automationTriggers(ctx, row.ID)
		if err != nil {
			return nil, err
		}
		out = append(out, automationListWire(row, triggers))
	}
	return out, nil
}

func automationGetAPI(s *Server, ctx context.Context, user *User, organizationID string, input map[string]any) (any, error) {
	if err := s.automationOrganization(ctx, user.ID, organizationID); err != nil {
		return nil, err
	}
	id, err := automationRequiredUUID(input, "id")
	if err != nil {
		return nil, err
	}
	row, err := s.automationByID(ctx, organizationID, id)
	if err != nil {
		return nil, err
	}
	if row == nil {
		return nil, s.automationReadNotFound(ctx, user.ID, id)
	}
	triggers, err := s.automationTriggers(ctx, id)
	if err != nil {
		return nil, err
	}
	return automationDetailWire(row, triggers), nil
}

func automationGetPromptAPI(s *Server, ctx context.Context, user *User, organizationID string, input map[string]any) (any, error) {
	if err := s.automationOrganization(ctx, user.ID, organizationID); err != nil {
		return nil, err
	}
	id, err := automationRequiredUUID(input, "id")
	if err != nil {
		return nil, err
	}
	row, err := s.automationByID(ctx, organizationID, id)
	if err != nil {
		return nil, err
	}
	if row == nil {
		return nil, s.automationReadNotFound(ctx, user.ID, id)
	}
	return map[string]any{"id": row.ID, "prompt": row.Prompt}, nil
}

func automationSetGroupAPI(s *Server, ctx context.Context, user *User, organizationID string, input map[string]any) (any, error) {
	if err := s.automationOrganization(ctx, user.ID, organizationID); err != nil {
		return nil, err
	}
	id, err := automationRequiredUUID(input, "id")
	if err != nil {
		return nil, err
	}
	if _, err := s.automationForOwner(ctx, user.ID, organizationID, id); err != nil {
		return nil, err
	}
	rawGroup, exists := input["group"]
	if !exists {
		return nil, newTRPCError("BAD_REQUEST", "group is required", 400)
	}
	group, err := normalizeAutomationGroupValue(rawGroup)
	if err != nil {
		return nil, err
	}
	if group, err = s.resolveAutomationGroup(ctx, organizationID, group); err != nil {
		return nil, err
	}
	if _, err := s.auth.db.ExecContext(ctx, `UPDATE automations SET group_name=?,updated_at=? WHERE id=? AND organization_id=?`, group, nowMillis(), id, organizationID); err != nil {
		return nil, err
	}
	return map[string]any{"id": id, "group": nullSQLString(group)}, nil
}

func automationSetPromptAPI(s *Server, ctx context.Context, user *User, organizationID string, input map[string]any) (any, error) {
	if err := s.automationOrganization(ctx, user.ID, organizationID); err != nil {
		return nil, err
	}
	id, err := automationRequiredUUID(input, "id")
	if err != nil {
		return nil, err
	}
	existing, err := s.automationForOwner(ctx, user.ID, organizationID, id)
	if err != nil {
		return nil, err
	}
	prompt, err := automationRequiredStringAllowEmpty(input, "prompt", 100000)
	if err != nil {
		return nil, err
	}
	if existing.TargetHostID.Valid && existing.TargetHostID.String == automationCloudHostID && len(prompt) > 98000 {
		return nil, newTRPCError("BAD_REQUEST", "A cloud automation's instructions can be at most 98000 characters", 400)
	}
	if prompt != existing.Prompt {
		tx, err := s.auth.db.BeginTx(ctx, nil)
		if err != nil {
			return nil, err
		}
		defer tx.Rollback()
		if _, err := tx.ExecContext(ctx, `UPDATE automations SET prompt=?,updated_at=? WHERE id=? AND organization_id=?`, prompt, nowMillis(), id, organizationID); err != nil {
			return nil, err
		}
		if err := recordAutomationPromptVersion(ctx, tx, id, organizationID, user.ID, prompt); err != nil {
			return nil, err
		}
		if err := tx.Commit(); err != nil {
			return nil, err
		}
		existing.Prompt = prompt
		existing.UpdatedAt = nowMillis()
	}
	triggers, err := s.automationTriggers(ctx, id)
	if err != nil {
		return nil, err
	}
	return automationMutationWire(existing, triggers), nil
}

func (s *Server) automationArchiveAccess(ctx context.Context, userID, organizationID, id string) (*automationRow, error) {
	row, err := s.automationByID(ctx, organizationID, id)
	if err != nil {
		return nil, err
	}
	if row == nil {
		return nil, newTRPCError("NOT_FOUND", "Automation not found", 404)
	}
	if row.OwnerUserID == userID {
		return row, nil
	}
	var role string
	if err := s.auth.db.QueryRowContext(ctx, `SELECT role FROM organization_members WHERE organization_id=? AND user_id=?`, organizationID, userID).Scan(&role); err == nil && role == "owner" {
		return row, nil
	}
	return nil, newTRPCError("FORBIDDEN", "Only the owner or an organization owner can archive this automation", 403)
}

func automationArchiveAPI(s *Server, ctx context.Context, user *User, organizationID string, input map[string]any) (any, error) {
	if err := s.automationOrganization(ctx, user.ID, organizationID); err != nil {
		return nil, err
	}
	id, err := automationRequiredUUID(input, "id")
	if err != nil {
		return nil, err
	}
	if _, err := s.automationArchiveAccess(ctx, user.ID, organizationID, id); err != nil {
		return nil, err
	}
	if _, err := s.auth.db.ExecContext(ctx, `UPDATE automations SET archived_at=COALESCE(archived_at,?),enabled=0,updated_at=? WHERE id=? AND organization_id=?`, nowMillis(), nowMillis(), id, organizationID); err != nil {
		return nil, err
	}
	return map[string]any{"ok": true}, nil
}

func automationUnarchiveAPI(s *Server, ctx context.Context, user *User, organizationID string, input map[string]any) (any, error) {
	if err := s.automationOrganization(ctx, user.ID, organizationID); err != nil {
		return nil, err
	}
	id, err := automationRequiredUUID(input, "id")
	if err != nil {
		return nil, err
	}
	if _, err := s.automationArchiveAccess(ctx, user.ID, organizationID, id); err != nil {
		return nil, err
	}
	// Archive always paused the automation. Unarchive deliberately does not
	// resume it: upstream restores rows in the paused state and the person
	// explicitly re-enables them after checking target/schedule.
	if _, err := s.auth.db.ExecContext(ctx, `UPDATE automations SET archived_at=NULL,updated_at=? WHERE id=? AND organization_id=?`, nowMillis(), id, organizationID); err != nil {
		return nil, err
	}
	return map[string]any{"ok": true}, nil
}

func automationDeleteArchivedAPI(s *Server, ctx context.Context, user *User, organizationID string, input map[string]any) (any, error) {
	if err := s.automationOrganization(ctx, user.ID, organizationID); err != nil {
		return nil, err
	}
	id, err := automationRequiredUUID(input, "id")
	if err != nil {
		return nil, err
	}
	row, err := s.automationArchiveAccess(ctx, user.ID, organizationID, id)
	if err != nil {
		return nil, err
	}
	if !row.ArchivedAt.Valid {
		return nil, newTRPCError("PRECONDITION_FAILED", "Archive this automation before you delete it.", 412)
	}
	tx, err := s.auth.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	for _, statement := range []string{
		`DELETE FROM automation_events WHERE automation_id=?`,
		`DELETE FROM automation_runs WHERE automation_id=?`,
		`DELETE FROM automation_prompt_versions WHERE automation_id=?`,
		`DELETE FROM automation_triggers WHERE automation_id=?`,
		`DELETE FROM automations WHERE id=? AND organization_id=?`,
	} {
		var args []any
		if statement == `DELETE FROM automations WHERE id=? AND organization_id=?` {
			args = []any{id, organizationID}
		} else {
			args = []any{id}
		}
		if _, err := tx.ExecContext(ctx, statement, args...); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return map[string]any{"ok": true}, nil
}

func automationSetEnabledAPI(s *Server, ctx context.Context, user *User, organizationID string, input map[string]any) (any, error) {
	if err := s.automationOrganization(ctx, user.ID, organizationID); err != nil {
		return nil, err
	}
	id, err := automationRequiredUUID(input, "id")
	if err != nil {
		return nil, err
	}
	enabled, err := automationRequiredBoolInput(input, "enabled")
	if err != nil {
		return nil, err
	}
	existing, err := s.automationForOwner(ctx, user.ID, organizationID, id)
	if err != nil {
		return nil, err
	}
	if enabled && existing.ArchivedAt.Valid {
		return nil, newTRPCError("PRECONDITION_FAILED", "This automation is archived. Restore it first.", 412)
	}
	resuming := enabled && !existing.Enabled
	tx, err := s.auth.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `UPDATE automations SET enabled=?,updated_at=? WHERE id=? AND organization_id=?`, boolInt(enabled), nowMillis(), id, organizationID); err != nil {
		return nil, err
	}
	if resuming {
		if err := refreshAutomationScheduleNextRuns(ctx, tx, id); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	existing.Enabled = enabled
	existing.UpdatedAt = nowMillis()
	triggers, err := s.automationTriggers(ctx, id)
	if err != nil {
		return nil, err
	}
	return automationMutationWire(existing, triggers), nil
}

func automationValidateRRuleAPI(ctx context.Context, input map[string]any) (any, error) {
	_ = ctx
	rrule, err := automationStringField(input, "rrule", true, 500)
	if err != nil {
		return nil, err
	}
	timezone, err := automationStringField(input, "timezone", true, 200)
	if err != nil {
		return nil, err
	}
	dtstart := time.Now().UTC()
	if raw, exists := input["dtstart"]; exists && raw != nil {
		if dtstart, err = parseAutomationDateInput(raw, "dtstart"); err != nil {
			return nil, err
		}
	}
	next, err := automationNextOccurrenceAfter(rrule, dtstart, timezone, time.Now())
	if err != nil || next == nil {
		return nil, newTRPCError("BAD_REQUEST", "Enter a valid recurrence rule.", 400)
	}
	nextRuns, err := automationNextOccurrences(rrule, dtstart, timezone, 5, time.Now())
	if err != nil {
		return nil, newTRPCError("BAD_REQUEST", "Enter a valid recurrence rule.", 400)
	}
	return map[string]any{
		"rrule":        rrule,
		"dtstart":      dtstart.UTC(),
		"timezone":     timezone,
		"scheduleText": automationDescribeSchedule(rrule),
		"nextRunAt":    *next,
		"nextRuns":     nextRuns,
	}, nil
}

func automationJSONValue(raw string) any {
	var value any
	if err := json.Unmarshal([]byte(raw), &value); err != nil {
		return nil
	}
	return value
}

func automationErrIsNotFound(err error) bool {
	var procedureErr *trpcProcedureError
	return errors.As(err, &procedureErr) && procedureErr.code == "NOT_FOUND"
}
