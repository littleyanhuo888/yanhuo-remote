package control

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"
)

const automationWebhookTokenPrefix = "sset_wh_"

type automationDraftTrigger struct {
	ID                  string
	ConnectionID        sql.NullString
	ConnectionIDPresent bool
	Config              map[string]any
}

func automationTriggerBadRequest(message string) error {
	return newTRPCError("BAD_REQUEST", message, 400)
}

func automationStringMap(raw any, field string) (map[string]any, error) {
	value, ok := raw.(map[string]any)
	if !ok || value == nil {
		return nil, automationTriggerBadRequest(field + " must be an object")
	}
	return value, nil
}

func automationTriggerScope(raw any) (map[string]any, error) {
	if raw == nil {
		return map[string]any{"mode": "any"}, nil
	}
	object, err := automationStringMap(raw, "trigger scope")
	if err != nil {
		return nil, err
	}
	mode, _ := object["mode"].(string)
	switch mode {
	case "any", "me":
		return map[string]any{"mode": mode}, nil
	case "list":
		rawIDs, exists := object["ids"]
		if !exists {
			return nil, automationTriggerBadRequest("trigger scope ids are required")
		}
		items, ok := rawIDs.([]any)
		if !ok || len(items) > 200 {
			return nil, automationTriggerBadRequest("trigger scope ids must be an array of at most 200 entries")
		}
		ids := make([]string, 0, len(items))
		for _, item := range items {
			id, ok := item.(string)
			if !ok || strings.TrimSpace(id) == "" {
				return nil, automationTriggerBadRequest("trigger scope ids must be non-empty strings")
			}
			ids = append(ids, id)
		}
		return map[string]any{"mode": "list", "ids": ids}, nil
	default:
		return nil, automationTriggerBadRequest("trigger scope mode is invalid")
	}
}

func automationScopeIsEmpty(raw any) bool {
	object, ok := raw.(map[string]any)
	if !ok {
		return false
	}
	if object["mode"] != "list" {
		return false
	}
	ids, _ := object["ids"].([]string)
	return len(ids) == 0
}

func automationTextFilter(raw any) (any, error) {
	if raw == nil {
		return nil, nil
	}
	object, err := automationStringMap(raw, "text filter")
	if err != nil {
		return nil, err
	}
	pattern, _ := object["pattern"].(string)
	if len(pattern) > 500 {
		return nil, automationTriggerBadRequest("text filter pattern is too long")
	}
	if isRegex, exists := object["isRegex"]; exists && isRegex != false {
		return nil, automationTriggerBadRequest("regular-expression trigger filters are not supported")
	}
	return map[string]any{"pattern": pattern, "isRegex": false}, nil
}

func automationEnum(raw any, field string, allowed []string) (string, error) {
	value, _ := raw.(string)
	for _, candidate := range allowed {
		if value == candidate {
			return value, nil
		}
	}
	return "", automationTriggerBadRequest(field + " is invalid")
}

var automationGithubEvents = []string{
	"draft_opened", "pull_request.opened", "pull_request.pushed", "pull_request.merged", "pull_request.closed",
	"pull_request.assigned", "pull_request.review_requested", "comment_added", "push_to_branch", "label_change",
	"checks_completed", "issue_comment", "pr_review_comment", "pr_review_submitted.approved",
	"pr_review_submitted.changes_requested", "pr_review_submitted.commented", "pr_review_submitted.any",
	"review_thread.resolved", "review_thread.unresolved", "review_thread.any", "workflow_run.success",
	"workflow_run.failure", "workflow_run.cancelled", "workflow_run.any", "release.published", "release.created",
	"release.edited", "release.unpublished", "release.deleted",
}

func automationNormalizeScopes(config map[string]any, out map[string]any, fields ...string) error {
	for _, field := range fields {
		scope, err := automationTriggerScope(config[field])
		if err != nil {
			return err
		}
		out[field] = scope
	}
	return nil
}

func automationNormalizeTriggerConfig(raw any) (map[string]any, error) {
	config, err := automationStringMap(raw, "trigger config")
	if err != nil {
		return nil, err
	}
	kind, _ := config["kind"].(string)
	out := map[string]any{"kind": kind}
	// Fail closed on provider triggers: this self-hosted control plane has no
	// github/slack/linear/sentry/notion/teams/gmail ingress — no HMAC
	// verification pipeline, no polling, no event normalization — so a stored
	// provider trigger can never fire. Accepting one would silently arm an
	// automation that does nothing, which violates the honest-degradation
	// redline. Upstream accepts these kinds because its SaaS backend wires
	// real provider webhooks; the self-hosted contract rejects them at
	// write time with an explicit, user-visible error instead.
	switch kind {
	case "schedule", "webhook", "":
		// supported below ("" falls through to the unknown-kind error)
	default:
		return nil, automationTriggerBadRequest("Provider triggers (" + kind + ") are not available on this self-hosted server — only schedule and webhook automations can fire.")
	}
	switch kind {
	case "schedule":
		rrule, _ := config["rrule"].(string)
		if strings.TrimSpace(rrule) == "" || len(rrule) > 500 {
			return nil, automationTriggerBadRequest("Enter a valid recurrence rule.")
		}
		if _, err := parseAutomationRRule(rrule); err != nil {
			return nil, automationTriggerBadRequest("Enter a valid recurrence rule.")
		}
		if automationHasFiniteRecurrence(rrule) {
			return nil, automationTriggerBadRequest("Schedules repeat — remove COUNT or UNTIL.")
		}
		dtstart, _ := config["dtstart"].(string)
		if _, err := time.Parse(time.RFC3339, dtstart); err != nil {
			return nil, automationTriggerBadRequest("schedule dtstart must be an RFC3339 datetime")
		}
		timezone, _ := config["timezone"].(string)
		if strings.TrimSpace(timezone) == "" {
			return nil, automationTriggerBadRequest("schedule timezone is required")
		}
		now := time.Now()
		if _, err := automationNextOccurrenceAfter(rrule, mustParseAutomationTime(dtstart), timezone, now); err != nil {
			return nil, automationTriggerBadRequest("Enter a valid recurrence rule.")
		}
		out["rrule"] = rrule
		out["dtstart"] = dtstart
		out["timezone"] = timezone
	case "webhook":
		// The bearer key is trigger state, not config.
	case "github":
		event, err := automationEnum(config["event"], "github event", automationGithubEvents)
		if err != nil {
			return nil, err
		}
		out["event"] = event
		if err := automationNormalizeScopes(config, out, "repositories", "branches", "labels", "actor"); err != nil {
			return nil, err
		}
		includeForks, exists := config["includeForks"]
		if exists && includeForks != false {
			return nil, automationTriggerBadRequest("includeForks is not supported")
		}
		out["includeForks"] = false
		if event == "comment_added" || event == "issue_comment" {
			if err := automationNormalizeScopes(config, out, "subjectAuthor"); err != nil {
				return nil, err
			}
			filter, err := automationTextFilter(config["commentFilter"])
			if err != nil {
				return nil, err
			}
			out["commentFilter"] = filter
		}
		if event == "pull_request.assigned" || event == "pull_request.review_requested" {
			if err := automationNormalizeScopes(config, out, "assignee"); err != nil {
				return nil, err
			}
		}
	case "slack":
		event, err := automationEnum(config["event"], "slack event", []string{"message_in_channel", "reaction_added", "channel_created"})
		if err != nil {
			return nil, err
		}
		out["event"] = event
		if err := automationNormalizeScopes(config, out, "channels", "emoji", "actor"); err != nil {
			return nil, err
		}
		filter, err := automationTextFilter(config["messageFilter"])
		if err != nil {
			return nil, err
		}
		out["messageFilter"] = filter
		reaction, exists := config["completionReaction"]
		if !exists {
			out["completionReaction"] = "white_check_mark"
		} else if reaction == nil {
			// Explicit null is meaningful upstream: it disables the completion
			// reaction rather than selecting the default check mark.
			out["completionReaction"] = nil
		} else if value, ok := reaction.(string); ok && strings.TrimSpace(value) != "" && len(value) <= 100 {
			out["completionReaction"] = value
		} else {
			return nil, automationTriggerBadRequest("completionReaction is invalid")
		}
	case "linear":
		event, err := automationEnum(config["event"], "linear event", []string{"issue.created", "issue.status_changed", "issue.assigned", "cycle.ended"})
		if err != nil {
			return nil, err
		}
		out["event"] = event
		if err := automationNormalizeScopes(config, out, "teams", "projects", "labels", "toStatus", "assignee"); err != nil {
			return nil, err
		}
	case "sentry":
		event, err := automationEnum(config["event"], "sentry event", []string{"issue.created", "issue.resolved", "issue.assigned", "issue.archived", "issue.unresolved", "issue.any"})
		if err != nil {
			return nil, err
		}
		out["event"] = event
		if err := automationNormalizeScopes(config, out, "projects", "level"); err != nil {
			return nil, err
		}
	case "notion":
		event, err := automationEnum(config["event"], "notion event", []string{"data_source.content_updated", "comment.created", "comment.mentioned"})
		if err != nil {
			return nil, err
		}
		out["event"] = event
		if err := automationNormalizeScopes(config, out, "dataSources"); err != nil {
			return nil, err
		}
		if event != "data_source.content_updated" {
			if err := automationNormalizeScopes(config, out, "pages"); err != nil {
				return nil, err
			}
		}
		if event == "comment.created" {
			if err := automationNormalizeScopes(config, out, "actor"); err != nil {
				return nil, err
			}
		}
		if event == "comment.mentioned" {
			if err := automationNormalizeScopes(config, out, "mentionedUser"); err != nil {
				return nil, err
			}
		}
	case "microsoft_teams":
		event, err := automationEnum(config["event"], "microsoft teams event", []string{"message_in_channel", "channel_created"})
		if err != nil {
			return nil, err
		}
		out["event"] = event
		if err := automationNormalizeScopes(config, out, "teams", "channels", "actor"); err != nil {
			return nil, err
		}
		filter, err := automationTextFilter(config["messageFilter"])
		if err != nil {
			return nil, err
		}
		out["messageFilter"] = filter
	case "gmail":
		event, err := automationEnum(config["event"], "gmail event", []string{"message.received"})
		if err != nil {
			return nil, err
		}
		out["event"] = event
		if err := automationNormalizeScopes(config, out, "from", "to", "labels"); err != nil {
			return nil, err
		}
		filter, err := automationTextFilter(config["subjectFilter"])
		if err != nil {
			return nil, err
		}
		out["subjectFilter"] = filter
		hasAttachment, exists := config["hasAttachment"]
		if exists {
			value, ok := hasAttachment.(bool)
			if !ok {
				return nil, automationTriggerBadRequest("hasAttachment must be a boolean")
			}
			out["hasAttachment"] = value
		} else {
			out["hasAttachment"] = false
		}
	default:
		return nil, automationTriggerBadRequest("trigger kind is invalid")
	}
	return out, nil
}

func automationEmptyScopeProblem(config map[string]any, field string) bool {
	return automationScopeIsEmpty(config[field])
}

func validateAutomationTriggerProblems(config map[string]any) error {
	kind, _ := config["kind"].(string)
	requirements := []string{}
	switch kind {
	case "github":
		requirements = []string{"repositories", "actor", "subjectAuthor", "assignee"}
	case "slack":
		requirements = []string{"actor"}
		if config["event"] != "channel_created" {
			requirements = append(requirements, "channels")
		}
		if config["event"] == "reaction_added" {
			requirements = append(requirements, "emoji")
		}
	case "notion":
		requirements = []string{"dataSources", "actor", "mentionedUser"}
	case "linear":
		requirements = []string{"teams"}
		if config["event"] == "issue.status_changed" || config["event"] == "issue.assigned" {
			requirements = append(requirements, "assignee")
		}
	case "microsoft_teams":
		requirements = []string{"teams", "actor"}
		if config["event"] == "message_in_channel" {
			requirements = append(requirements, "channels")
		}
	case "sentry":
		requirements = []string{"projects"}
	case "gmail":
		requirements = []string{"from"}
	}
	for _, field := range requirements {
		if automationEmptyScopeProblem(config, field) {
			return automationTriggerBadRequest("Specify at least one entry for " + field + ".")
		}
	}
	return nil
}

func normalizeAutomationTriggerSet(raw any) ([]automationDraftTrigger, error) {
	if raw == nil {
		return nil, automationTriggerBadRequest("triggers must be an array")
	}
	items, ok := raw.([]any)
	if !ok || len(items) > 25 {
		return nil, automationTriggerBadRequest("triggers must be an array of at most 25 entries")
	}
	out := make([]automationDraftTrigger, 0, len(items))
	seenIDs := map[string]bool{}
	for _, item := range items {
		object, err := automationStringMap(item, "trigger")
		if err != nil {
			return nil, err
		}
		var id string
		if rawID, exists := object["id"]; exists && rawID != nil {
			value, ok := rawID.(string)
			if !ok || !validUUID(value) {
				return nil, automationTriggerBadRequest("trigger id must be a UUID")
			}
			id = strings.TrimSpace(value)
			if seenIDs[id] {
				return nil, automationTriggerBadRequest("trigger ids must be unique")
			}
			seenIDs[id] = true
		}
		config, err := automationNormalizeTriggerConfig(object["config"])
		if err != nil {
			return nil, err
		}
		if err := validateAutomationTriggerProblems(config); err != nil {
			return nil, err
		}
		trigger := automationDraftTrigger{ID: id, Config: config}
		if rawConnection, exists := object["connectionId"]; exists {
			trigger.ConnectionIDPresent = true
			if rawConnection == nil {
				trigger.ConnectionID = sql.NullString{}
			} else {
				value, ok := rawConnection.(string)
				if !ok || !validUUID(value) {
					return nil, automationTriggerBadRequest("connectionId must be a UUID or null")
				}
				trigger.ConnectionID = sql.NullString{String: strings.TrimSpace(value), Valid: true}
			}
		}
		out = append(out, trigger)
	}
	return out, nil
}

func mustParseAutomationTime(value string) time.Time {
	parsed, err := time.Parse(time.RFC3339, value)
	if err != nil {
		return time.Now().UTC()
	}
	return parsed
}

func automationNextRunAtForConfig(config map[string]any) sql.NullInt64 {
	if config["kind"] != "schedule" {
		return sql.NullInt64{}
	}
	rrule, _ := config["rrule"].(string)
	dtstart, _ := config["dtstart"].(string)
	timezone, _ := config["timezone"].(string)
	next, err := automationNextOccurrenceAfter(rrule, mustParseAutomationTime(dtstart), timezone, time.Now())
	if err != nil || next == nil {
		return sql.NullInt64{}
	}
	return sql.NullInt64{Int64: next.UnixMilli(), Valid: true}
}

func automationScheduleRecurrenceChanged(next map[string]any, previous map[string]any) bool {
	if next["kind"] != "schedule" {
		return false
	}
	if previous == nil || previous["kind"] != "schedule" {
		return true
	}
	return previous["rrule"] != next["rrule"] || previous["dtstart"] != next["dtstart"] || previous["timezone"] != next["timezone"]
}

func scanAutomationTriggersWith(ctx context.Context, rows *sql.Rows) ([]*automationTriggerRow, error) {
	out := []*automationTriggerRow{}
	for rows.Next() {
		row, err := scanAutomationTrigger(rows)
		if err != nil {
			rows.Close()
			return nil, err
		}
		out = append(out, row)
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	return out, rows.Err()
}

// saveAutomationTriggerSet replaces the trigger set in place. Keeping rows by
// id preserves webhook signing state and avoids moving a schedule when an
// unrelated trigger field is edited.
func saveAutomationTriggerSet(ctx context.Context, tx *sql.Tx, automationID, organizationID string, drafts []automationDraftTrigger) error {
	rows, err := tx.QueryContext(ctx, `SELECT `+automationTriggerColumns+` FROM automation_triggers WHERE automation_id=?`, automationID)
	if err != nil {
		return err
	}
	existing, err := scanAutomationTriggersWith(ctx, rows)
	if err != nil {
		return err
	}
	byID := map[string]*automationTriggerRow{}
	for _, row := range existing {
		byID[row.ID] = row
	}
	kept := map[string]bool{}
	for _, draft := range drafts {
		if draft.ID != "" {
			if _, exists := byID[draft.ID]; exists {
				kept[draft.ID] = true
			}
		}
	}
	for _, row := range existing {
		if kept[row.ID] {
			continue
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM automation_triggers WHERE automation_id=? AND id=?`, automationID, row.ID); err != nil {
			return err
		}
	}
	now := nowMillis()
	for _, draft := range drafts {
		encoded, err := json.Marshal(draft.Config)
		if err != nil {
			return err
		}
		kind, _ := draft.Config["kind"].(string)
		if previous := byID[draft.ID]; draft.ID != "" && previous != nil {
			nextRun := previous.NextRunAt
			if automationScheduleRecurrenceChanged(draft.Config, previous.Config) {
				nextRun = automationNextRunAtForConfig(draft.Config)
			}
			connectionID := previous.ConnectionID
			if draft.ConnectionIDPresent {
				connectionID = draft.ConnectionID
			}
			if _, err := tx.ExecContext(ctx, `UPDATE automation_triggers SET kind=?,config=?,connection_id=?,next_run_at=?,updated_at=? WHERE id=? AND automation_id=?`, kind, string(encoded), connectionID, nullableInt64Value(nextRun), now, previous.ID, automationID); err != nil {
				return err
			}
			continue
		}
		id := uuid.NewString()
		nextRun := automationNextRunAtForConfig(draft.Config)
		if _, err := tx.ExecContext(ctx, `INSERT INTO automation_triggers(id,automation_id,organization_id,kind,config,connection_id,next_run_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`, id, automationID, organizationID, kind, string(encoded), draft.ConnectionID, nullableInt64Value(nextRun), now, now); err != nil {
			return err
		}
	}
	return nil
}

func nullableInt64Value(value sql.NullInt64) any {
	if !value.Valid {
		return nil
	}
	return value.Int64
}

func syncAutomationScheduleTrigger(ctx context.Context, tx *sql.Tx, automationID, organizationID, rrule string, dtstart time.Time, timezone string, nextRun sql.NullInt64) error {
	config := map[string]any{"kind": "schedule", "rrule": rrule, "dtstart": dtstart.UTC().Format(time.RFC3339), "timezone": timezone}
	encoded, err := json.Marshal(config)
	if err != nil {
		return err
	}
	rows, err := tx.QueryContext(ctx, `SELECT `+automationTriggerColumns+` FROM automation_triggers WHERE automation_id=? AND kind='schedule' ORDER BY created_at,id`, automationID)
	if err != nil {
		return err
	}
	existing, err := scanAutomationTriggersWith(ctx, rows)
	if err != nil {
		return err
	}
	now := nowMillis()
	if len(existing) == 0 {
		_, err = tx.ExecContext(ctx, `INSERT INTO automation_triggers(id,automation_id,organization_id,kind,config,next_run_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`, uuid.NewString(), automationID, organizationID, "schedule", string(encoded), nullableInt64Value(nextRun), now, now)
		return err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE automation_triggers SET config=?,next_run_at=?,updated_at=? WHERE id=?`, string(encoded), nullableInt64Value(nextRun), now, existing[0].ID); err != nil {
		return err
	}
	for _, extra := range existing[1:] {
		if _, err := tx.ExecContext(ctx, `DELETE FROM automation_triggers WHERE id=? AND automation_id=?`, extra.ID, automationID); err != nil {
			return err
		}
	}
	return nil
}

func refreshAutomationScheduleNextRuns(ctx context.Context, tx *sql.Tx, automationID string) error {
	rows, err := tx.QueryContext(ctx, `SELECT `+automationTriggerColumns+` FROM automation_triggers WHERE automation_id=? AND kind='schedule'`, automationID)
	if err != nil {
		return err
	}
	schedules, err := scanAutomationTriggersWith(ctx, rows)
	if err != nil {
		return err
	}
	for _, schedule := range schedules {
		next := automationNextRunAtForConfig(schedule.Config)
		if _, err := tx.ExecContext(ctx, `UPDATE automation_triggers SET next_run_at=?,updated_at=? WHERE id=?`, nullableInt64Value(next), nowMillis(), schedule.ID); err != nil {
			return err
		}
	}
	return nil
}

func generateAutomationWebhookToken() (token, prefix string, err error) {
	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		return "", "", err
	}
	token = automationWebhookTokenPrefix + base64.RawURLEncoding.EncodeToString(secret)
	return token, token[:len(automationWebhookTokenPrefix)+6], nil
}

func hashAutomationWebhookToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

func automationWebhookTokenMatches(token, storedHash string) bool {
	if token == "" || storedHash == "" {
		return false
	}
	presented := hashAutomationWebhookToken(token)
	return subtle.ConstantTimeCompare([]byte(presented), []byte(storedHash)) == 1
}

func (s *Server) automationRotateWebhookSecretAPI(ctx context.Context, user *User, organizationID, triggerID string) (any, error) {
	if err := s.automationOrganization(ctx, user.ID, organizationID); err != nil {
		return nil, err
	}
	row, err := scanAutomationTrigger(s.auth.db.QueryRowContext(ctx, `SELECT `+automationTriggerColumns+` FROM automation_triggers WHERE organization_id=? AND id=?`, organizationID, triggerID))
	if errors.Is(err, sql.ErrNoRows) || row == nil || row.Kind != "webhook" {
		return nil, newTRPCError("NOT_FOUND", "Webhook trigger not found", 404)
	}
	if err != nil {
		return nil, err
	}
	if _, err := s.automationForOwner(ctx, user.ID, organizationID, row.AutomationID); err != nil {
		return nil, err
	}
	token, prefix, err := generateAutomationWebhookToken()
	if err != nil {
		return nil, err
	}
	rotated := nowMillis()
	if _, err := s.auth.db.ExecContext(ctx, `UPDATE automation_triggers SET webhook_secret_hash=?,webhook_secret_prefix=?,secret_rotated_at=?,updated_at=? WHERE id=?`, hashAutomationWebhookToken(token), prefix, rotated, nowMillis(), triggerID); err != nil {
		return nil, err
	}
	return map[string]any{"triggerId": triggerID, "token": token, "prefix": prefix, "rotatedAt": isoTime(rotated)}, nil
}

// automationSetTriggerSecretAPI stores a provider-issued HMAC secret verbatim.
// Generic webhook bearer tokens are never stored this way; rotateWebhookSecret
// hashes those. Upstream uses the same column for both because the trigger kind
// determines how the ingress verifier interprets it.
func (s *Server) automationSetTriggerSecretAPI(ctx context.Context, user *User, organizationID string, input map[string]any) (any, error) {
	if err := s.automationOrganization(ctx, user.ID, organizationID); err != nil {
		return nil, err
	}
	triggerID, err := automationTriggerInputID(input, "triggerId")
	if err != nil {
		return nil, err
	}
	secret, err := automationStringField(input, "secret", true, 500)
	if err != nil {
		return nil, err
	}
	row, err := scanAutomationTrigger(s.auth.db.QueryRowContext(ctx, `SELECT `+automationTriggerColumns+` FROM automation_triggers WHERE organization_id=? AND id=?`, organizationID, triggerID))
	if errors.Is(err, sql.ErrNoRows) || row == nil || row.Kind == "webhook" {
		return nil, newTRPCError("NOT_FOUND", "Trigger not found", 404)
	}
	if err != nil {
		return nil, err
	}
	if _, err := s.automationForOwner(ctx, user.ID, organizationID, row.AutomationID); err != nil {
		return nil, err
	}
	prefix := secret
	if len(prefix) > 12 {
		prefix = prefix[:12]
	}
	rotated := nowMillis()
	if _, err := s.auth.db.ExecContext(ctx, `UPDATE automation_triggers SET webhook_secret_hash=?,webhook_secret_prefix=?,secret_rotated_at=?,updated_at=? WHERE id=?`, secret, prefix, rotated, nowMillis(), triggerID); err != nil {
		return nil, err
	}
	return map[string]any{"triggerId": triggerID, "prefix": prefix, "rotatedAt": isoTime(rotated)}, nil
}

func sortedAutomationIDs(rows []*automationRow) []string {
	ids := make([]string, 0, len(rows))
	for _, row := range rows {
		ids = append(ids, row.ID)
	}
	sort.Strings(ids)
	return ids
}

func automationTriggerInputID(input map[string]any, field string) (string, error) {
	id, err := requireUUIDString(input, field)
	if err != nil {
		return "", err
	}
	return id, nil
}

var errAutomationTriggerNotFound = errors.New("automation trigger not found")

func automationConfigString(config map[string]any, key string) string {
	value, _ := config[key].(string)
	return value
}

func automationTriggerSummary(config map[string]any) string {
	kind := automationConfigString(config, "kind")
	if kind == "schedule" {
		return automationDescribeSchedule(automationConfigString(config, "rrule"))
	}
	return kind
}
