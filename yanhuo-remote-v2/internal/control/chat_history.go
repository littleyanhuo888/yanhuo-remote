package control

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"
)

const (
	chatHistoryDefaultLimit = 50
	chatHistoryMaxLimit     = 1000
	chatHistoryTitleMax     = 120
	chatHistorySnippetRunes = 180
)

type chatHistorySessionRow struct {
	ID                string
	OrganizationID    string
	AgentID           string
	AgentName         string
	AgentAvatar       string
	Kind              string
	ChannelID         *string
	UserID            *string
	AgentCreatedBy    *string
	CreatedAt         int64
	LastActivityAt    int64
	HostTargetBinding string
}

func scanChatHistorySession(scanner interface{ Scan(...any) error }) (*chatHistorySessionRow, error) {
	var row chatHistorySessionRow
	var channelID, userID, agentCreatedBy sql.NullString
	var binding sql.NullString
	err := scanner.Scan(
		&row.ID, &row.OrganizationID, &row.AgentID, &row.AgentName, &row.AgentAvatar,
		&row.Kind, &channelID, &userID, &agentCreatedBy, &row.CreatedAt, &row.LastActivityAt, &binding,
	)
	if err != nil {
		return nil, err
	}
	row.ChannelID = nullString(channelID)
	row.UserID = nullString(userID)
	row.AgentCreatedBy = nullString(agentCreatedBy)
	row.HostTargetBinding = binding.String
	return &row, nil
}

const chatHistorySessionSelect = `SELECT s.id,s.organization_id,s.agent_id,a.name,a.avatar,s.kind,s.channel_id,s.user_id,a.created_by_user_id,s.created_at,s.last_activity_at,COALESCE(s.host_target_binding,'')
FROM agent_sessions s JOIN agents a ON a.id=s.agent_id`

func validateOptionalUUID(value, field string) error {
	if value == "" {
		return nil
	}
	if _, err := uuid.Parse(value); err != nil {
		return newTRPCError("BAD_REQUEST", field+" must be a UUID", 400)
	}
	return nil
}

func requireUUIDString(input map[string]any, key string) (string, error) {
	raw, exists := input[key]
	if !exists || raw == nil {
		return "", newTRPCError("BAD_REQUEST", key+" is required", 400)
	}
	value, ok := raw.(string)
	if !ok || !validZUUIDString(value) {
		return "", newTRPCError("BAD_REQUEST", key+" must be a UUID", 400)
	}
	return value, nil
}

func (s *Server) chatHistorySessionByID(ctx context.Context, sessionID string) (*chatHistorySessionRow, error) {
	row, err := scanChatHistorySession(s.auth.db.QueryRowContext(ctx, chatHistorySessionSelect+` WHERE s.id=?`, sessionID))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, newTRPCError("NOT_FOUND", "Chat session not found", 404)
	}
	return row, err
}

func decodeChatHistoryBinding(raw string) botSessionHostBinding {
	var binding botSessionHostBinding
	if strings.TrimSpace(raw) != "" {
		_ = json.Unmarshal([]byte(raw), &binding)
	}
	return binding
}

func (s *Server) requireChatHistorySessionAccess(ctx context.Context, userID string, row *chatHistorySessionRow) error {
	member, err := s.auth.IsOrganizationMember(ctx, userID, row.OrganizationID)
	if err != nil {
		return err
	}
	if !member {
		return newTRPCError("NOT_FOUND", "Chat session not found", 404)
	}
	// DMs are personal. A channel-backed bot session follows the channel's own
	// visibility rules; an internal ownerless session remains org-scoped.
	if row.Kind == "dm" && row.UserID != nil && *row.UserID != userID {
		return newTRPCError("NOT_FOUND", "Chat session not found", 404)
	}
	if row.ChannelID != nil && strings.TrimSpace(*row.ChannelID) != "" {
		if _, _, err := s.auth.requireChannelAccess(ctx, userID, *row.ChannelID); err != nil {
			var procedureErr *trpcProcedureError
			if errors.As(err, &procedureErr) && (procedureErr.code == "NOT_FOUND" || procedureErr.code == "FORBIDDEN") {
				return newTRPCError("NOT_FOUND", "Chat session not found", 404)
			}
			return err
		}
		return nil
	}
	if row.UserID != nil && *row.UserID != userID && row.Kind != "channel" {
		return newTRPCError("NOT_FOUND", "Chat session not found", 404)
	}
	return nil
}

func (s *Server) requireChatHistorySession(ctx context.Context, userID, sessionOrHostChatID string) (*chatHistorySessionRow, error) {
	row, err := s.chatHistorySessionByID(ctx, sessionOrHostChatID)
	if err == nil {
		if err := s.requireChatHistorySessionAccess(ctx, userID, row); err != nil {
			return nil, err
		}
		return row, nil
	}
	var procedureErr *trpcProcedureError
	if !errors.As(err, &procedureErr) || procedureErr.code != "NOT_FOUND" {
		return nil, err
	}

	// Stored cloud chats are addressed by the host chat-v3 session id. The
	// control-plane journal is keyed by its agent session id, so resolve the
	// durable host_target_binding tuple rather than inventing a second journal.
	rows, err := s.auth.db.QueryContext(ctx, chatHistorySessionSelect+` WHERE s.host_target_binding LIKE ? ORDER BY s.last_activity_at DESC`, "%\"chatSessionId\":\""+strings.ReplaceAll(sessionOrHostChatID, "%", "")+"\"%")
	if err != nil {
		return nil, err
	}
	candidates := []*chatHistorySessionRow{}
	for rows.Next() {
		candidate, scanErr := scanChatHistorySession(rows)
		if scanErr != nil {
			rows.Close()
			return nil, scanErr
		}
		candidates = append(candidates, candidate)
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	// SQLite is pinned to one connection; access checks perform their own
	// queries, so the candidate scan must be closed before authorization runs.
	for _, candidate := range candidates {
		binding := decodeChatHistoryBinding(candidate.HostTargetBinding)
		if binding.ChatSessionID != sessionOrHostChatID {
			continue
		}
		if accessErr := s.requireChatHistorySessionAccess(ctx, userID, candidate); accessErr != nil {
			return nil, accessErr
		}
		return candidate, nil
	}
	return nil, newTRPCError("NOT_FOUND", "Chat session not found", 404)
}

func inputNonNegativeInt(input map[string]any, key string, defaultValue, maxValue int) (int, error) {
	raw, exists := input[key]
	if !exists {
		return defaultValue, nil
	}
	if raw == nil {
		return 0, newTRPCError("BAD_REQUEST", key+" must be an integer", 400)
	}
	var value int
	rangeErr := func() error {
		return newTRPCError("BAD_REQUEST", fmt.Sprintf("%s must be between 0 and %d", key, maxValue), 400)
	}
	switch typed := raw.(type) {
	case int:
		value = typed
	case int64:
		if typed < 0 || typed > int64(maxValue) {
			return 0, rangeErr()
		}
		value = int(typed)
	case float64:
		// zod v4 number().int() is a safe-integer check. In particular it
		// rejects NaN, infinities, fractions, and values above 2^53-1 before a
		// caller-visible sequence/limit ever reaches SQL.
		if math.IsNaN(typed) || math.IsInf(typed, 0) || math.Trunc(typed) != typed {
			return 0, newTRPCError("BAD_REQUEST", key+" must be an integer", 400)
		}
		if typed < 0 || typed > float64(maxValue) {
			return 0, rangeErr()
		}
		value = int(typed)
	default:
		return 0, newTRPCError("BAD_REQUEST", key+" must be an integer", 400)
	}
	if value < 0 || value > maxValue {
		return 0, newTRPCError("BAD_REQUEST", fmt.Sprintf("%s must be between 0 and %d", key, maxValue), 400)
	}
	return value, nil
}

func chatHistoryLimit(input map[string]any, defaultValue int) (int, error) {
	limit, err := inputNonNegativeInt(input, "limit", defaultValue, chatHistoryMaxLimit)
	if err != nil {
		return 0, err
	}
	if limit < 1 {
		return 0, newTRPCError("BAD_REQUEST", fmt.Sprintf("limit must be between 1 and %d", chatHistoryMaxLimit), 400)
	}
	return limit, nil
}

func chatHistoryText(value any, depth int) string {
	if depth > 8 || value == nil {
		return ""
	}
	switch typed := value.(type) {
	case string:
		return typed
	case []any:
		parts := make([]string, 0, len(typed))
		for _, item := range typed {
			if text := strings.TrimSpace(chatHistoryText(item, depth+1)); text != "" {
				parts = append(parts, text)
			}
		}
		return strings.Join(parts, "\n")
	case map[string]any:
		// Text-bearing fields used by both control bot events and mirrored
		// host chat items. Recursing into every key would duplicate nested copies.
		keys := []string{"text", "body", "message", "input", "output", "content", "title", "error"}
		parts := []string{}
		for _, key := range keys {
			if text := strings.TrimSpace(chatHistoryText(typed[key], depth+1)); text != "" {
				parts = append(parts, text)
			}
		}
		return strings.Join(parts, "\n")
	default:
		return ""
	}
}

func compactChatHistoryText(text string, maxRunes int) string {
	text = strings.Join(strings.Fields(strings.TrimSpace(text)), " ")
	if maxRunes <= 0 || utf8.RuneCountInString(text) <= maxRunes {
		return text
	}
	runes := []rune(text)
	return string(runes[:maxRunes-1]) + "…"
}

func chatHistoryEventUserText(payload string) string {
	var event map[string]any
	if json.Unmarshal([]byte(payload), &event) != nil {
		return ""
	}
	item, _ := event["item"].(map[string]any)
	kind, _ := item["kind"].(string)
	if kind != "user_message" && kind != "userMessage" {
		return ""
	}
	return compactChatHistoryText(chatHistoryText(item["content"], 0), chatHistoryTitleMax)
}

func (s *Server) chatHistoryTitleAndPreview(ctx context.Context, sessionID string) (*string, *string, error) {
	rows, err := s.auth.db.QueryContext(ctx, `SELECT payload FROM agent_session_events WHERE session_id=? AND epoch=? ORDER BY seq ASC LIMIT 400`, sessionID, agentSessionEpoch)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	var title *string
	var preview *string
	for rows.Next() {
		var payload string
		if err := rows.Scan(&payload); err != nil {
			return nil, nil, err
		}
		userText := chatHistoryEventUserText(payload)
		if userText == "" {
			continue
		}
		if title == nil {
			copy := userText
			title = &copy
		}
		copy := userText
		preview = &copy
	}
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	if title == nil {
		var input string
		err := s.auth.db.QueryRowContext(ctx, `SELECT input_text FROM agent_turns WHERE session_id=? ORDER BY created_at ASC LIMIT 1`, sessionID).Scan(&input)
		if err == nil && strings.TrimSpace(input) != "" {
			value := compactChatHistoryText(input, chatHistoryTitleMax)
			title = &value
			preview = &value
		} else if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return nil, nil, err
		}
	}
	return title, preview, nil
}

func (s *Server) chatHistorySessionStats(ctx context.Context, sessionID string) (int, bool, string, error) {
	var turnCount int
	var running int
	var latestStatus sql.NullString
	err := s.auth.db.QueryRowContext(ctx, `SELECT COUNT(*),COALESCE(SUM(CASE WHEN status IN ('queued','running') THEN 1 ELSE 0 END),0) FROM agent_turns WHERE session_id=?`, sessionID).Scan(&turnCount, &running)
	if err != nil {
		return 0, false, "", err
	}
	err = s.auth.db.QueryRowContext(ctx, `SELECT status FROM agent_turns WHERE session_id=? ORDER BY created_at DESC,id DESC LIMIT 1`, sessionID).Scan(&latestStatus)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return 0, false, "", err
	}
	return turnCount, running > 0, latestStatus.String, nil
}

func (s *Server) chatHistoryWireSession(ctx context.Context, row *chatHistorySessionRow) (map[string]any, error) {
	binding := decodeChatHistoryBinding(row.HostTargetBinding)
	title, preview, err := s.chatHistoryTitleAndPreview(ctx, row.ID)
	if err != nil {
		return nil, err
	}
	turnCount, running, latestStatus, err := s.chatHistorySessionStats(ctx, row.ID)
	if err != nil {
		return nil, err
	}
	createdBy := row.UserID
	if createdBy == nil {
		createdBy = row.AgentCreatedBy
	}
	id := row.ID
	if binding.ChatSessionID != "" {
		id = binding.ChatSessionID
	}
	status := latestStatus
	if status == "" {
		status = "stored"
	}
	var avatar any
	if strings.TrimSpace(row.AgentAvatar) != "" {
		_ = json.Unmarshal([]byte(row.AgentAvatar), &avatar)
	}
	var workspaceID any
	if binding.WorkspaceID != "" {
		workspaceID = binding.WorkspaceID
	}
	var harness any
	if binding.Harness != "" {
		harness = binding.Harness
	}
	var harnessSessionID any
	if binding.HarnessSessionID != "" {
		harnessSessionID = binding.HarnessSessionID
	}
	return map[string]any{
		"id":               id,
		"controlSessionId": row.ID,
		"organizationId":   row.OrganizationID,
		"createdBy":        createdBy,
		"workspaceId":      workspaceID,
		"v2WorkspaceId":    workspaceID,
		"title":            title,
		"preview":          preview,
		"harness":          harness,
		"harnessSessionId": harnessSessionID,
		"epoch":            agentSessionEpoch,
		"status":           status,
		"agentId":          row.AgentID,
		"agentName":        row.AgentName,
		"agentAvatar":      avatar,
		"kind":             row.Kind,
		"channelId":        row.ChannelID,
		"turnCount":        turnCount,
		"running":          running,
		"lastActiveAt":     isoTime(row.LastActivityAt),
		"createdAt":        isoTime(row.CreatedAt),
		"updatedAt":        isoTime(row.LastActivityAt),
	}, nil
}

func (s *Server) listAccessibleChatHistorySessions(ctx context.Context, userID, organizationID string) ([]*chatHistorySessionRow, error) {
	member, err := s.auth.IsOrganizationMember(ctx, userID, organizationID)
	if err != nil {
		return nil, err
	}
	if !member {
		return nil, newTRPCError("FORBIDDEN", "Not a member of this organization", 403)
	}
	rows, err := s.auth.db.QueryContext(ctx, chatHistorySessionSelect+` WHERE s.organization_id=? ORDER BY s.last_activity_at DESC`, organizationID)
	if err != nil {
		return nil, err
	}
	scanned := []*chatHistorySessionRow{}
	for rows.Next() {
		row, scanErr := scanChatHistorySession(rows)
		if scanErr != nil {
			rows.Close()
			return nil, scanErr
		}
		scanned = append(scanned, row)
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := []*chatHistorySessionRow{}
	for _, row := range scanned {
		if accessErr := s.requireChatHistorySessionAccess(ctx, userID, row); accessErr == nil {
			out = append(out, row)
			continue
		} else {
			var procedureErr *trpcProcedureError
			if !errors.As(accessErr, &procedureErr) || procedureErr.code != "NOT_FOUND" {
				return nil, accessErr
			}
		}
	}
	return out, nil
}

func (s *Server) chatHistorySessionsAPI(ctx context.Context, user *User, activeOrganizationID string, input map[string]any) (any, error) {
	organizationID := strings.TrimSpace(activeOrganizationID)
	if input != nil {
		if raw := inputString(input, "organizationId"); raw != "" {
			if err := validateOptionalUUID(raw, "organizationId"); err != nil {
				return nil, err
			}
			organizationID = raw
		}
	}
	if organizationID == "" {
		return nil, newTRPCError("BAD_REQUEST", "organizationId is required when no active organization is selected", 400)
	}
	limit, err := chatHistoryLimit(input, chatHistoryDefaultLimit)
	if err != nil {
		return nil, err
	}
	sessions, err := s.listAccessibleChatHistorySessions(ctx, user.ID, organizationID)
	if err != nil {
		return nil, err
	}
	if len(sessions) > limit {
		sessions = sessions[:limit]
	}
	out := make([]map[string]any, 0, len(sessions))
	for _, row := range sessions {
		wire, err := s.chatHistoryWireSession(ctx, row)
		if err != nil {
			return nil, err
		}
		out = append(out, wire)
	}
	return out, nil
}

func (s *Server) requireChatHistoryOrgMember(ctx context.Context, userID, organizationID string) error {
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

func positiveSequenceInput(input map[string]any, key string) (*int64, error) {
	raw, exists := input[key]
	if !exists {
		return nil, nil
	}
	if raw == nil {
		return nil, newTRPCError("BAD_REQUEST", key+" must be a positive integer", 400)
	}
	value, err := inputNonNegativeInt(input, key, 0, 9007199254740991)
	if err != nil {
		return nil, err
	}
	if value <= 0 {
		return nil, newTRPCError("BAD_REQUEST", key+" must be a positive integer", 400)
	}
	if int64(value) > 2147483647 {
		return nil, newTRPCError("BAD_REQUEST", key+" must be at most 2147483647", 400)
	}
	seq := int64(value)
	return &seq, nil
}

func nonNegativeSequenceInput(input map[string]any, key string) (*int64, error) {
	raw, exists := input[key]
	if !exists {
		return nil, nil
	}
	if raw == nil {
		return nil, newTRPCError("BAD_REQUEST", key+" must be a non-negative integer", 400)
	}
	value, err := inputNonNegativeInt(input, key, 0, 9007199254740991)
	if err != nil {
		return nil, err
	}
	seq := int64(value)
	return &seq, nil
}

type chatHistoryStoredEvent struct {
	seq   int64
	event map[string]any
}

func chatHistoryEventTurnID(event map[string]any) string {
	if event["type"] != "turn" {
		return ""
	}
	turn, _ := event["turn"].(map[string]any)
	id, _ := turn["id"].(string)
	return id
}

func chatHistoryItemTurnID(event map[string]any) string {
	if event["type"] != "item" {
		return ""
	}
	id, _ := event["turnId"].(string)
	return id
}

func scanChatHistoryEventRows(rows *sql.Rows) ([]chatHistoryStoredEvent, error) {
	out := []chatHistoryStoredEvent{}
	for rows.Next() {
		var seq int64
		var payload string
		if err := rows.Scan(&seq, &payload); err != nil {
			return nil, err
		}
		var event map[string]any
		if err := json.Unmarshal([]byte(payload), &event); err != nil {
			return nil, err
		}
		out = append(out, chatHistoryStoredEvent{seq: seq, event: event})
	}
	return out, rows.Err()
}

// chatHistoryMissingTurnEvents implements the upstream page-completeness rule:
// when a latest-page boundary falls between a turn and its items, the turn is
// included even though its own sequence lies before the requested window.
func (s *Server) chatHistoryMissingTurnEvents(ctx context.Context, sessionID string, beforeSeq int64, events []chatHistoryStoredEvent) ([]chatHistoryStoredEvent, error) {
	shownTurns := map[string]bool{}
	missingTurns := map[string]bool{}
	for _, row := range events {
		if id := chatHistoryEventTurnID(row.event); id != "" {
			shownTurns[id] = true
		}
	}
	for _, row := range events {
		if id := chatHistoryItemTurnID(row.event); id != "" && !shownTurns[id] {
			missingTurns[id] = true
		}
	}
	if len(missingTurns) == 0 {
		return nil, nil
	}
	// The gap-fill scan walks backwards from the page boundary and stops at the
	// first match per missing turn, so a generous-but-bounded window is correct:
	// turn boundaries are always near their items in practice, and the cap keeps
	// a long session journal from being re-scanned on every latest-page request.
	rows, err := s.auth.db.QueryContext(ctx, `SELECT seq,payload FROM agent_session_events WHERE session_id=? AND epoch=? AND seq<? ORDER BY seq ASC LIMIT 2000`, sessionID, agentSessionEpoch, beforeSeq)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	earlier, err := scanChatHistoryEventRows(rows)
	if err != nil {
		return nil, err
	}
	out := []chatHistoryStoredEvent{}
	for _, row := range earlier {
		if id := chatHistoryEventTurnID(row.event); id != "" && missingTurns[id] {
			out = append(out, row)
			delete(missingTurns, id)
		}
	}
	return out, nil
}

func (s *Server) chatHistoryEventsAPI(ctx context.Context, user *User, activeOrganizationID string, input map[string]any) (any, error) {
	chatSessionID, err := cloudChatExactUUIDInput(input, "chatSessionId")
	if err != nil {
		return nil, err
	}
	limit, err := chatHistoryLimit(input, 500)
	if err != nil {
		return nil, err
	}
	if limit < 1 {
		return nil, newTRPCError("BAD_REQUEST", "limit must be between 1 and 1000", 400)
	}
	latest := false
	if raw, exists := input["latest"]; exists {
		value, ok := raw.(bool)
		if !ok {
			return nil, newTRPCError("BAD_REQUEST", "latest must be a boolean", 400)
		}
		latest = value
	}
	beforeSeq, err := positiveSequenceInput(input, "beforeSeq")
	if err != nil {
		return nil, err
	}
	afterSeq, err := nonNegativeSequenceInput(input, "afterSeq")
	if err != nil {
		return nil, err
	}
	organizationID := strings.TrimSpace(activeOrganizationID)
	if err := s.requireChatHistoryOrgMember(ctx, user.ID, organizationID); err != nil {
		return nil, err
	}
	if cloudSession, lookupErr := s.cloudChatSessionByID(ctx, chatSessionID); lookupErr != nil {
		return nil, lookupErr
	} else if cloudSession != nil {
		return s.cloudChatEventsAPI(ctx, user, organizationID, cloudSession, input)
	}
	row, err := s.requireChatHistorySession(ctx, user.ID, chatSessionID)
	if err != nil {
		return nil, err
	}
	// The durable journal is self-repairing for rows written before item/turn
	// mirroring existed. Repair is idempotent and dedupe-keyed.
	if err := s.ensureAgentSessionJournal(ctx, row.ID); err != nil {
		return nil, err
	}

	args := []any{row.ID, agentSessionEpoch}
	query := `SELECT seq,payload FROM agent_session_events WHERE session_id=? AND epoch=?`
	if latest {
		if beforeSeq != nil {
			query += ` AND seq<?`
			args = append(args, *beforeSeq)
		}
		query += ` ORDER BY seq DESC LIMIT ?`
	} else {
		after := int64(0)
		if afterSeq != nil {
			after = *afterSeq
		}
		query += ` AND seq>? ORDER BY seq ASC LIMIT ?`
		args = append(args, after)
	}
	args = append(args, limit)
	rows, err := s.auth.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	stored, err := scanChatHistoryEventRows(rows)
	closeErr := rows.Close()
	if err != nil {
		return nil, err
	}
	if closeErr != nil {
		return nil, closeErr
	}
	selectedWindowCount := len(stored)
	windowOldestSeq := int64(0)
	if latest {
		// SQL selected newest-first so LIMIT picks the newest page; reverse it
		// back into display order.
		for left, right := 0, len(stored)-1; left < right; left, right = left+1, right-1 {
			stored[left], stored[right] = stored[right], stored[left]
		}
		if len(stored) > 0 {
			windowOldestSeq = stored[0].seq
			missingTurns, err := s.chatHistoryMissingTurnEvents(ctx, row.ID, windowOldestSeq, stored)
			if err != nil {
				return nil, err
			}
			if len(missingTurns) > 0 {
				stored = append(missingTurns, stored...)
			}
		}
	}

	events := make([]map[string]any, 0, len(stored))
	for _, row := range stored {
		events = append(events, map[string]any{"seq": row.seq, "event": row.event})
	}
	var nextAfter any
	var nextBefore any
	if latest {
		// Upstream uses len == limit rather than a limit+1 probe; preserve that
		// exactly because clients can depend on the extra empty/short follow-up
		// page semantics at exact boundaries. Missing owner turns are display
		// context, not window rows, so they never move this cursor backwards.
		if selectedWindowCount == limit && windowOldestSeq > 0 {
			nextBefore = windowOldestSeq
		}
	} else if len(events) == limit && len(stored) > 0 {
		nextAfter = stored[len(stored)-1].seq
	}
	return map[string]any{
		"epoch":         agentSessionEpoch,
		"events":        events,
		"nextAfterSeq":  nextAfter,
		"nextBeforeSeq": nextBefore,
	}, nil
}

func (s *Server) chatHistoryOfWorkspaceAPI(ctx context.Context, user *User, activeOrganizationID string, input map[string]any) (any, error) {
	workspaceID, err := cloudChatExactUUIDInput(input, "workspaceId")
	if err != nil {
		return nil, err
	}
	organizationID := strings.TrimSpace(activeOrganizationID)
	if err := s.requireChatHistoryOrgMember(ctx, user.ID, organizationID); err != nil {
		return nil, err
	}
	if s.cloudChatWorkspaceExists(ctx, workspaceID) {
		return s.cloudChatOfWorkspaceAPI(ctx, user, organizationID, workspaceID)
	}
	sessions, err := s.listAccessibleChatHistorySessions(ctx, user.ID, organizationID)
	if err != nil {
		return nil, err
	}
	out := []map[string]any{}
	for _, row := range sessions {
		binding := decodeChatHistoryBinding(row.HostTargetBinding)
		if binding.WorkspaceID != workspaceID {
			continue
		}
		wire, err := s.chatHistoryWireSession(ctx, row)
		if err != nil {
			return nil, err
		}
		out = append(out, wire)
	}
	return out, nil
}

func escapeChatHistoryLike(query string) string {
	replacer := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return replacer.Replace(query)
}

func indexRuneSlice(haystack, needle []rune) int {
	if len(needle) == 0 {
		return 0
	}
	if len(needle) > len(haystack) {
		return -1
	}
	for i := 0; i+len(needle) <= len(haystack); i++ {
		matched := true
		for j := range needle {
			if haystack[i+j] != needle[j] {
				matched = false
				break
			}
		}
		if matched {
			return i
		}
	}
	return -1
}

func chatHistorySnippet(text, query string) string {
	text = strings.Join(strings.Fields(strings.TrimSpace(text)), " ")
	if text == "" {
		return ""
	}
	query = strings.TrimSpace(query)
	if query == "" {
		return compactChatHistoryText(text, chatHistorySnippetRunes)
	}
	textRunes := []rune(text)
	lowerTextRunes := []rune(strings.ToLower(text))
	queryRunes := []rune(strings.ToLower(query))
	match := indexRuneSlice(lowerTextRunes, queryRunes)
	if match < 0 {
		return compactChatHistoryText(text, chatHistorySnippetRunes)
	}
	start := match - 50
	if start < 0 {
		start = 0
	}
	end := start + chatHistorySnippetRunes
	if end > len(textRunes) {
		end = len(textRunes)
	}
	snippetRunes := append([]rune(nil), textRunes[start:end]...)
	relativeMatch := match - start
	if relativeMatch >= 0 && relativeMatch+len(queryRunes) <= len(snippetRunes) {
		marked := make([]rune, 0, len(snippetRunes)+2)
		marked = append(marked, snippetRunes[:relativeMatch]...)
		marked = append(marked, '«')
		marked = append(marked, snippetRunes[relativeMatch:relativeMatch+len(queryRunes)]...)
		marked = append(marked, '»')
		marked = append(marked, snippetRunes[relativeMatch+len(queryRunes):]...)
		snippetRunes = marked
	}
	snippet := string(snippetRunes)
	if start > 0 {
		snippet = "…" + snippet
	}
	if end < len(textRunes) {
		snippet += "…"
	}
	return snippet
}

func (s *Server) chatHistorySearchText(ctx context.Context, row *chatHistorySessionRow, query string) (string, error) {
	escaped := "%" + escapeChatHistoryLike(query) + "%"
	texts := []string{}
	rows, err := s.auth.db.QueryContext(ctx, `SELECT input_text,COALESCE(response_text,'') FROM agent_turns WHERE session_id=? AND (input_text LIKE ? ESCAPE '\' OR COALESCE(response_text,'') LIKE ? ESCAPE '\') ORDER BY created_at DESC LIMIT 8`, row.ID, escaped, escaped)
	if err != nil {
		return "", err
	}
	for rows.Next() {
		var input, response string
		if err := rows.Scan(&input, &response); err != nil {
			rows.Close()
			return "", err
		}
		texts = append(texts, input, response)
	}
	if err := rows.Close(); err != nil {
		return "", err
	}
	events, err := s.auth.db.QueryContext(ctx, `SELECT payload FROM agent_session_events WHERE session_id=? AND epoch=? AND payload LIKE ? ESCAPE '\' ORDER BY seq DESC LIMIT 12`, row.ID, agentSessionEpoch, escaped)
	if err != nil {
		return "", err
	}
	for events.Next() {
		var payload string
		if err := events.Scan(&payload); err != nil {
			events.Close()
			return "", err
		}
		var decoded any
		if json.Unmarshal([]byte(payload), &decoded) == nil {
			texts = append(texts, chatHistoryText(decoded, 0))
		}
	}
	if err := events.Close(); err != nil {
		return "", err
	}
	return strings.Join(texts, "\n"), nil
}

func (s *Server) chatHistorySearchAPI(ctx context.Context, user *User, activeOrganizationID string, input map[string]any) (any, error) {
	query := strings.TrimSpace(inputString(input, "query"))
	if query == "" {
		return nil, newTRPCError("BAD_REQUEST", "query is required", 400)
	}
	if cloudChatZStringLength(query) > 200 {
		return nil, newTRPCError("BAD_REQUEST", "query must be at most 200 characters", 400)
	}
	limit, err := chatHistoryLimit(input, 20)
	if err != nil {
		return nil, err
	}
	if limit > 50 {
		return nil, newTRPCError("BAD_REQUEST", "limit must be between 1 and 50", 400)
	}
	organizationID := strings.TrimSpace(activeOrganizationID)
	if raw := inputString(input, "organizationId"); raw != "" {
		if err := validateOptionalUUID(raw, "organizationId"); err != nil {
			return nil, err
		}
		organizationID = raw
	}
	if err := s.requireChatHistoryOrgMember(ctx, user.ID, organizationID); err != nil {
		return nil, err
	}
	cloudHits, err := s.cloudChatSearchAPI(ctx, user, organizationID, query, limit)
	if err != nil {
		return nil, err
	}
	out := append([]map[string]any{}, cloudHits...)
	sessions, err := s.listAccessibleChatHistorySessions(ctx, user.ID, organizationID)
	if err != nil {
		return nil, err
	}
	for _, row := range sessions {
		if len(out) >= limit {
			break
		}
		text, err := s.chatHistorySearchText(ctx, row, query)
		if err != nil {
			return nil, err
		}
		if strings.TrimSpace(text) == "" {
			continue
		}
		wire, err := s.chatHistoryWireSession(ctx, row)
		if err != nil {
			return nil, err
		}
		out = append(out, map[string]any{
			"sessionId":    wire["id"],
			"workspaceId":  wire["workspaceId"],
			"title":        wire["title"],
			"snippet":      chatHistorySnippet(text, query),
			"lastActiveAt": wire["lastActiveAt"],
		})
		if len(out) >= limit {
			break
		}
	}
	return out, nil
}

// chatHistorySearchAndFilterAPI is the additive, filterable form of search.
// The released desktop currently calls chatHistory.search; this procedure
// keeps that stable surface intact while exposing organization/session/agent
// filters for newer clients.
func (s *Server) chatHistorySearchAndFilterAPI(ctx context.Context, user *User, activeOrganizationID string, input map[string]any) (any, error) {
	query := strings.TrimSpace(inputString(input, "query"))
	if query == "" {
		// An empty query is a filtered recent-session listing, not an error.
		limit, err := chatHistoryLimit(input, chatHistoryDefaultLimit)
		if err != nil {
			return nil, err
		}
		organizationID := strings.TrimSpace(activeOrganizationID)
		if raw := inputString(input, "organizationId"); raw != "" {
			if err := validateOptionalUUID(raw, "organizationId"); err != nil {
				return nil, err
			}
			organizationID = raw
		}
		if err := requireActiveOrganizationSelected(organizationID); err != nil {
			return nil, err
		}
		sessions, err := s.listAccessibleChatHistorySessions(ctx, user.ID, organizationID)
		if err != nil {
			return nil, err
		}
		agentID := inputString(input, "agentId")
		workspaceID := inputString(input, "workspaceId")
		out := []map[string]any{}
		for _, row := range sessions {
			if agentID != "" && row.AgentID != agentID {
				continue
			}
			binding := decodeChatHistoryBinding(row.HostTargetBinding)
			if workspaceID != "" && binding.WorkspaceID != workspaceID {
				continue
			}
			wire, err := s.chatHistoryWireSession(ctx, row)
			if err != nil {
				return nil, err
			}
			wire["snippet"] = wire["preview"]
			wire["sessionId"] = wire["id"]
			out = append(out, wire)
			if len(out) >= limit {
				break
			}
		}
		return out, nil
	}

	results, err := s.chatHistorySearchAPI(ctx, user, activeOrganizationID, input)
	if err != nil {
		return nil, err
	}
	rows, _ := results.([]map[string]any)
	agentID := inputString(input, "agentId")
	workspaceID := inputString(input, "workspaceId")
	if agentID == "" && workspaceID == "" {
		return rows, nil
	}
	filtered := []map[string]any{}
	for _, result := range rows {
		if workspaceID != "" {
			if value, _ := result["workspaceId"].(string); value != workspaceID {
				continue
			}
		}
		if agentID != "" {
			// search rows are intentionally compact; resolve the session only
			// when a caller actually requested this narrower filter.
			sessionID, _ := result["sessionId"].(string)
			row, err := s.requireChatHistorySession(ctx, user.ID, sessionID)
			if err != nil || row.AgentID != agentID {
				continue
			}
		}
		filtered = append(filtered, result)
	}
	return filtered, nil
}
